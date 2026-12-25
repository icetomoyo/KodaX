import { HOST_TOOL_IMAGE_TYPES, HostProtocolError, MAX_HOST_TOOL_IMAGE_BYTES } from '../host-protocol/codec.js';
import { ephemeralBlobIdForSha256 } from '../runtime-daemon/host-blobs.js';
import { currentProductExecution, productExecutionIntentKey, resolveProductExecution, withProductExecution } from '../product-execution-authorization.js';
import { sameRequester } from '../requester-identity.js';
import { readRuntimeVisualInputReceipt, runtimeVisualRebindingRecords } from '../runtime-visual-input.js';
import { inputIntentDigest } from '../session-input-queue.js';
import { applySessionPolicy, parseRunOptions, parseSessionPolicy } from '../session-policy.js';
import { isSideId, sideRequester } from '../side-chat.js';
import { createRuntimeConflictError, RuntimeContinuationStaleError } from './errors.js';
import { normalizeSkillTarget } from './skill-resolution-evidence.js';
import type { RuntimeRunServiceInternal, RuntimeTrustedStartRunInput, RuntimeTrustedSubmitInput } from './internal-types.js';
import { isActiveRunPhase, isTerminalRunPhase, runtimeRunStopReceipt, sessionStopConflict } from './run-state.js';
import type { RuntimeEphemeralBlobResolver, RuntimeKodaXOptions, RuntimeRunHandle, RuntimeRunStopReceipt } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import { createSessionVisualObservationOwner, type KodaXEphemeralImageMediaType, type KodaXSessionData } from '@kodax-ai/coding';
import type { ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunProductInput } from './run-product-input.js';
import type { createRunAccess } from './run-access.js';
import type { createRunSuggestions } from './run-suggestions.js';
import type { createRunInterruptDelivery } from './run-interrupt-delivery.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunAdmission } from './run-admission.js';
import type { createRunStop } from './run-stop.js';
import type { createRunQueue } from './run-queue.js';

interface InputCommandsDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly productInputs: ReturnType<typeof createRunProductInput>;
  readonly access: ReturnType<typeof createRunAccess>;
  readonly suggestions: ReturnType<typeof createRunSuggestions>;
  readonly interrupts: ReturnType<typeof createRunInterruptDelivery>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly admission: ReturnType<typeof createRunAdmission>;
  readonly stop: ReturnType<typeof createRunStop>;
  readonly queue: ReturnType<typeof createRunQueue>;
}

export function createRunInputCommands(deps: Pick<RuntimeRunServiceDeps,
  'activeCompactions' | 'ensureOpen' | 'isClosed' | 'persistence' | 'sessionAdmission' | 'sessionManager' | 'sessionOperations'
>, owners: InputCommandsDependencies): Pick<RuntimeRunServiceInternal,
  'queuedInputs' | 'acceptInput' | 'getInput' | 'acceptedRun' | 'withdrawInput' | 'cancelSession'
  | 'submitInput'
> {
  const {
    activeRunBySession,
    assertSessionNotCompacting,
    productQueue,
    releaseUnusedEphemeralBlobs,
    sessionStopGate,
    stoppingSessions,
  } = owners.inputState;
  const {
    assertEphemeralMediaSupported,
    assertProductExecutionMode,
    commitVisualWithdrawal,
    drainProductInputs,
    prepareExactSkillInput,
    prepareSkillInput,
    releaseSteerInput,
    resolveSkillInput,
    stagePendingVisualInput,
    withdrawPendingVisualInput,
  } = owners.productInputs;

  const resolveEphemeralPromptImages = async (
    target: ClientSubmitInput,
    resolver: RuntimeEphemeralBlobResolver | undefined,
  ): Promise<ClientSubmitInput> => {
    const ephemeral = target.runOptions?.prompt?.ephemeral;
    if (!ephemeral || !ephemeral.some((entry) => (entry.images?.length ?? 0) > 0) || resolver === undefined) {
      return target;
    }
    const resolvedEntries = await Promise.all(ephemeral.map(async (entry) => {
      if (!entry.images || entry.images.length === 0) return entry;
      const resolvedImages = await Promise.all(entry.images.map(async (image) => {
        if (!image.sha256) return image;
        const blobId = ephemeralBlobIdForSha256(image.sha256);
        const resolved = await resolver(blobId);
        if (!resolved.ephemeral) {
          throw new HostProtocolError('invalid_params', 'Ephemeral prompt images require blobs created with blob.begin({ ephemeral: true }).', {
            reason: 'ephemeral_blob_mismatch',
          });
        }
        if (!HOST_TOOL_IMAGE_TYPES.some((type) => type === resolved.mediaType)) {
          throw new HostProtocolError('invalid_params', `The blob ${blobId} is ${resolved.mediaType}; ephemeral prompt images support ${HOST_TOOL_IMAGE_TYPES.join(', ')} only.`, {
            reason: 'attachment_not_image',
          });
        }
        if (resolved.byteLength > MAX_HOST_TOOL_IMAGE_BYTES) {
          throw new HostProtocolError('limit_exceeded', `An ephemeral image may hold at most ${MAX_HOST_TOOL_IMAGE_BYTES} bytes.`, {
            reason: 'blob_too_large',
          });
        }
        return {
          path: resolved.path,
          mediaType: resolved.mediaType as KodaXEphemeralImageMediaType,
          sha256: resolved.sha256,
          ...(image.name !== undefined ? { name: image.name } : {}),
        };
      }));
      return { ...entry, images: resolvedImages };
    }));
    return {
      ...target,
      runOptions: {
        ...target.runOptions,
        prompt: {
          ...target.runOptions!.prompt,
          ephemeral: resolvedEntries,
        },
      },
    };
  };
  const { assertRunRecordAccess, findAcceptedInput } = owners.access;
  const { clearSessionSuggestion } = owners.suggestions;
  const { acceptRedirectInput, acceptSteerInput, submitInterruptInput } = owners.interrupts;
  const { getRecord } = owners.ownership;
  const { start, startRun } = owners.admission;
  const { prepareSessionStop } = owners.stop;
  const { drainNext } = owners.queue;
  return {
    queuedInputs: (sessionId) => productQueue.list(sessionId),

    async acceptInput(input) {
      deps.ensureOpen();
      const deliveries = ["immediate", "after_turn", "steer", "redirect"] as const;
      const hasSkill = input.skill !== undefined;
      const rawText = input.text ?? "";
      if (hasSkill) {
        if (
          typeof input.sessionId !== "string" || !input.sessionId.trim()
          || typeof input.inputId !== "string" || !input.inputId.trim()
          || typeof rawText !== "string"
        ) {
          throw Object.assign(
            new Error("Skill input requires a session ID, input ID, and string arguments."),
            { code: "invalid_params" as const },
          );
        }
        if (input.delivery !== undefined && input.delivery !== "immediate") {
          throw Object.assign(
            new Error("Skill submissions only support immediate delivery."),
            { code: "invalid_params" as const },
          );
        }
        if (input.targetRunId !== undefined) {
          throw Object.assign(
            new Error("Skill submissions cannot specify targetRunId."),
            { code: "invalid_params" as const },
          );
        }
        if (
          typeof input.skill.evidence !== "string"
          || input.skill.evidence.length < 1
          || input.skill.evidence.length > 256
        ) {
          throw Object.assign(
            new Error("Skill submission requires a non-empty evidence token (1..256 chars)."),
            { code: "invalid_params" as const },
          );
        }
      } else if (
        typeof input.sessionId !== "string" || !input.sessionId.trim()
        || typeof input.inputId !== "string" || !input.inputId.trim()
        || typeof input.text !== "string" || !input.text.trim()
        || (input.delivery !== undefined && !deliveries.includes(input.delivery))
        || ((input.delivery === "steer" || input.delivery === "redirect")
          && (typeof input.targetRunId !== "string" || !input.targetRunId.trim()))
      ) {
        const needsTarget = input.delivery === "steer" || input.delivery === "redirect";
        throw createRuntimeConflictError(needsTarget
          ? "Steer or redirect input requires a session ID, input ID, non-empty text and a target Run."
          : "Input requires a session ID, input ID and non-empty text.",
          0,
        );
      }
      const normalizedSkill = input.skill === undefined
        ? undefined
        : {
            target: normalizeSkillTarget(input.skill.target),
            evidence: input.skill.evidence,
          };
      const runOptions = parseRunOptions(input.runOptions);
      if (runOptions !== undefined && input.delivery === "steer") {
        throw Object.assign(new Error("A steer input joins a Run that is already working, so it cannot carry Run options."),
          { code: "invalid_params" as const });
      }
      const productInput: ClientSubmitInput = {
        sessionId: input.sessionId, inputId: input.inputId, text: rawText,
        ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        ...(input.targetRunId !== undefined ? { targetRunId: input.targetRunId } : {}),
        ...(runOptions !== undefined ? { runOptions } : {}),
        ...(normalizedSkill !== undefined ? { skill: normalizedSkill } : {}),
        ...(input.inputArtifacts !== undefined && input.inputArtifacts.length > 0
          ? { inputArtifacts: input.inputArtifacts }
          : {}),
      };
      return deps.sessionOperations.run(input.sessionId, async () => {
        deps.ensureOpen();
        const savedVisual = productInput.inputArtifacts?.some(artifact => artifact.kind === 'image')
          ? await deps.sessionAdmission.loadExecutable(input.sessionId) : undefined;
        let loadedExecutable = savedVisual;
        const getLoadedExecutable = async (): Promise<KodaXSessionData> => {
          loadedExecutable ??= await deps.sessionAdmission.loadExecutable(input.sessionId);
          return loadedExecutable;
        };
        const visualReceipt = savedVisual ? readRuntimeVisualInputReceipt(savedVisual, input.sessionId, input.inputId) : undefined;
        // The queue answers durable withdrawals itself (owner and intent checked); the receipt covers older withdrawals it no longer remembers.
        const duplicate = productQueue.rebind(productInput);
        if (!duplicate && visualReceipt?.data.withdrawn === true) {
          throw createRuntimeConflictError('Visual input was withdrawn.', 0);
        }
        if (duplicate) {
          if (savedVisual && duplicate.state === 'queued' && productQueue.snapshot(input.sessionId).some(value => value.input.inputId === input.inputId)) {
            const rebound = runtimeVisualRebindingRecords(savedVisual, input.sessionId, input.inputId, inputIntentDigest(productInput, currentProductExecution()?.key));
            if (rebound.length && !await deps.sessionManager.storage.appendSessionRecords?.(input.sessionId, rebound)) {
              throw new Error('Visual pending input authorization could not be rebound.');
            }
          }
          // Start outside the current Session operation; the queue preserves ordering and principal boundaries.
          void drainProductInputs(input.sessionId).catch(error => emitKodaXDiagnostic({ source: 'runtime.input-rebind', level: 'warn', message: String(error) }));
          return duplicate;
        }
        const accepted = findAcceptedInput(productInput.sessionId, productInput.inputId);
        if (accepted !== undefined) {
          const requester = currentProductExecution() ?? sideRequester.getStore();
          if (
            !sameRequester(accepted.origin, requester)
            || accepted.productInput?.digest !== inputIntentDigest(productInput, productExecutionIntentKey(currentProductExecution()))
          ) {
            throw Object.assign(
              createRuntimeConflictError("Input ID already belongs to a different intent.", 0),
              { data: { reason: "request_id_reused" } },
            );
          }
          return { sessionId: accepted.sessionId, inputId: productInput.inputId, runId: accepted.runId, state: "submitted" as const };
        }
        if (productInput.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
          const data = visualReceipt?.data;
          if (data && typeof data.runId === 'string') {
            if (data.productIntentDigest !== inputIntentDigest(productInput, currentProductExecution()?.key)) {
              throw Object.assign(
                createRuntimeConflictError('Input ID already belongs to a different intent.', 0),
                { data: { reason: 'request_id_reused' } },
              );
            }
            const owner = createSessionVisualObservationOwner(deps.sessionManager.storage, input.sessionId,
              sessionVisualMediaDirectory(deps.sessionManager.storage.getSessionsDir(), input.sessionId));
            if (!(await owner.list()).some(observation => observation.originEntryId === `input:${productInput.inputId}`)) {
              throw createRuntimeConflictError('Visual input is unavailable in the active lineage.', 0);
            }
            if (deps.persistence.loadRunStatus(data.runId)?.status.sessionId === input.sessionId) {
              return { sessionId: input.sessionId, inputId: productInput.inputId, runId: data.runId, state: 'submitted' as const };
            }
          }
        }
        // New requestId: resolve ephemeral blob files only AFTER idempotency/conflict checks above
        // so retries after ephemeral blob cleanup still return the existing acceptance receipt.
        const resolvedProductInput = await resolveEphemeralPromptImages(productInput, input.resolveEphemeralBlob);
        if (normalizedSkill !== undefined) {
          if (isSideId(input.sessionId)) {
            throw Object.assign(
              new Error('Side chat sessions do not support exact skill execution.'),
              { code: 'skill_unsupported_in_scope' as const },
            );
          }
          deps.persistence.assertPendingInputsReadable(input.sessionId);
          if (
            deps.activeCompactions.has(input.sessionId)
            || activeRunBySession.has(input.sessionId)
            || productQueue.list(input.sessionId).length > 0
          ) {
            throw Object.assign(
              createRuntimeConflictError(
                'Session is busy; exact skill invocation requires an idle session.',
                0,
              ),
              { data: { reason: 'session_busy' } },
            );
          }
          await assertProductExecutionMode(input.sessionId, currentProductExecution());
          clearSessionSuggestion(input.sessionId, resolvedProductInput.text);
          if (runOptions !== undefined) {
            const policy = (await getLoadedExecutable()).runtimeInfo?.policy;
            applySessionPolicy(applySessionPolicy({}, resolvedProductInput.runOptions), parseSessionPolicy(policy));
          }
          const execution = await resolveProductExecution(resolvedProductInput, currentProductExecution());
          return withProductExecution(execution, async () => {
            const preparedSkill = await prepareExactSkillInput(input.sessionId, normalizedSkill, resolvedProductInput.text);
            await assertEphemeralMediaSupported(input.sessionId, resolvedProductInput, preparedSkill.model);
            const handle = await startRun({
              sessionId: resolvedProductInput.sessionId,
              prompt: preparedSkill.prompt,
              options: {
                ...(preparedSkill.model !== undefined ? { model: preparedSkill.model } : {}),
                context: {
                  ...(resolvedProductInput.inputArtifacts !== undefined ? { inputArtifacts: resolvedProductInput.inputArtifacts } : {}),
                  rawUserInput: resolvedProductInput.text,
                  skillInvocation: preparedSkill.skillInvocation,
                },
              } as RuntimeKodaXOptions,
              productInput: resolvedProductInput,
              permissionBroker: "runtime",
              prepare: preparedSkill.prepare,
              ...(loadedExecutable !== undefined ? { preloadedExecutable: loadedExecutable } : {}),
            } as RuntimeTrustedStartRunInput, "runtime.runs.start");
            return { sessionId: handle.sessionId, inputId: resolvedProductInput.inputId, runId: handle.runId, state: "submitted" as const };
          });
        }
        assertSessionNotCompacting(input.sessionId);
        await assertProductExecutionMode(input.sessionId, currentProductExecution());
        clearSessionSuggestion(input.sessionId, resolvedProductInput.text);
        if (runOptions !== undefined) {
          // Refused now, not when a queued input reaches its turn: the policy of the Session does not change under it.
          const policy = (await getLoadedExecutable()).runtimeInfo?.policy;
          applySessionPolicy(applySessionPolicy({}, resolvedProductInput.runOptions), parseSessionPolicy(policy));
        }
        await assertEphemeralMediaSupported(input.sessionId, resolvedProductInput);
        if (resolvedProductInput.delivery === "steer") {
          return acceptSteerInput(resolvedProductInput);
        }
        if (resolvedProductInput.delivery === "redirect") {
          return acceptRedirectInput(resolvedProductInput);
        }
        if ((resolvedProductInput.delivery === "after_turn" && activeRunBySession.has(input.sessionId)) || productQueue.list(input.sessionId).length > 0) {
          await getLoadedExecutable();
          await stagePendingVisualInput(resolvedProductInput);
          const activeId = activeRunBySession.get(input.sessionId);
          const activeMethod = currentProductExecution()?.resolve !== undefined && activeId !== undefined
            && getRecord(activeId).executionBinding?.defaultSkill !== undefined;
          const explicit = await resolveSkillInput(input.sessionId, resolvedProductInput.text);
          return productQueue.enqueue(resolvedProductInput, activeMethod || currentProductExecution()?.defaultSkill !== undefined
            || explicit !== undefined, explicit?.skill.name);
        }
        const execution = await resolveProductExecution(resolvedProductInput, currentProductExecution());
        return withProductExecution(execution, async () => {
          const preparedSkill = await prepareSkillInput(input.sessionId, resolvedProductInput.text);
          if (preparedSkill?.model !== undefined) {
            await assertEphemeralMediaSupported(input.sessionId, resolvedProductInput, preparedSkill.model);
          }
          const handle = await startRun({
          sessionId: resolvedProductInput.sessionId, prompt: preparedSkill?.prompt ?? resolvedProductInput.text,
          ...(preparedSkill !== undefined || resolvedProductInput.inputArtifacts !== undefined
            ? { options: { ...(preparedSkill?.model !== undefined ? { model: preparedSkill.model } : {}), context: {
              inputArtifacts: resolvedProductInput.inputArtifacts,
              rawUserInput: resolvedProductInput.text,
              ...(preparedSkill ? { skillInvocation: preparedSkill.skillInvocation } : {}),
            } } as RuntimeKodaXOptions }
            : {}),
          productInput: resolvedProductInput, permissionBroker: "runtime",
          ...(preparedSkill ? { prepare: preparedSkill.prepare } : {}),
          ...(loadedExecutable !== undefined ? { preloadedExecutable: loadedExecutable } : {}),
        } as RuntimeTrustedStartRunInput, "runtime.runs.start");
          return { sessionId: handle.sessionId, inputId: resolvedProductInput.inputId, runId: handle.runId, state: "submitted" as const };
        });
      });
    },

    async getInput(sessionId, inputId) {
      deps.ensureOpen();
      deps.persistence.assertPendingInputsReadable(sessionId);
      const queued = productQueue.read(sessionId, inputId);
      if (queued) return queued;
      const record = findAcceptedInput(sessionId, inputId);
      return record === undefined ? null : { sessionId, inputId, runId: record.runId, state: "submitted" };
    },

    async acceptedRun(input) {
      deps.ensureOpen();
      const record = findAcceptedInput(input.sessionId, input.inputId);
      if (record === undefined) return undefined;
      const requester = currentProductExecution() ?? sideRequester.getStore();
      if (
        !sameRequester(record.origin, requester)
        || record.productInput?.digest !== inputIntentDigest(input, productExecutionIntentKey(currentProductExecution()))
      ) {
        throw createRuntimeConflictError('Input ID already belongs to a different intent.', 0);
      }
      return record.runId;
    },

    async withdrawInput(sessionId, inputId) {
      deps.ensureOpen();
      deps.persistence.assertPendingInputsReadable(sessionId);
      return deps.sessionOperations.run(sessionId, async () => {
        await deps.sessionAdmission.assertRunAccess(sessionId);
        await withdrawPendingVisualInput(sessionId, inputId);
        const beforeEphemeralBlobIds = [...productQueue.referencedEphemeralBlobIds(sessionId)];
        const original = productQueue.withdraw(sessionId, inputId, undefined,
          runId => releaseSteerInput(sessionId, runId, inputId));
        releaseUnusedEphemeralBlobs(sessionId, beforeEphemeralBlobIds);
        // A steer image was staged for its Run; retrying withdrawal re-commits this idempotently.
        if (original.delivery === 'steer' && original.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
          await commitVisualWithdrawal(sessionId, inputId);
        }
        return original;
      });
    },

    cancelSession(this: RuntimeRunServiceInternal, input) {
      return sessionStopGate.run(input.sessionId, async () => {
        deps.ensureOpen();
        const requests = stoppingSessions.get(input.sessionId) ?? new Set<string>();
        const alreadyRequested = requests.has(input.requestId);
        let recorded = false;
        let completed = false;
        requests.add(input.requestId);
        stoppingSessions.set(input.sessionId, requests);
        try {
          const record = await prepareSessionStop(input);
          recorded = true;
          const targets = record.runIds.map((runId) => {
            const entry = deps.persistence.loadRunStatus(runId);
            if (entry === undefined || entry.status.sessionId !== input.sessionId || entry.status.sessionOrder === undefined
              || entry.status.sessionOrder > record.frontier) {
              throw sessionStopConflict("Session Stop control history is inconsistent", "control_record");
            }
            return entry;
          });
          const receipts: RuntimeRunStopReceipt[] = [];
          for (const entry of targets) {
            // abort owns the live/dead owner checks and verified checkpoint takeover.
            receipts.push(isTerminalRunPhase(entry.status.phase)
              ? runtimeRunStopReceipt({ ...entry, accepted: false, effectDeliveryAllowed: false })
              : await this.abort(entry.status.runId));
          }
          completed = true;
          return { ...input, frontier: record.frontier, receipts };
        } finally {
          // A partially delivered durable Stop must not launch its remaining
          // targets. Replaying the same request repairs it and releases the fence.
          if (completed || (!recorded && !alreadyRequested)) requests.delete(input.requestId);
          if (requests.size === 0) {
            stoppingSessions.delete(input.sessionId);
            if (!deps.isClosed()) drainNext(input.sessionId);
          }
        }
      });
    },

    async submitInput(input) {
      deps.ensureOpen();
      const trusted = input as RuntimeTrustedSubmitInput;
      trusted.assertAdmission?.();
      const afterRun = getRecord(input.afterRunId);
      if (afterRun.sessionId !== input.sessionId) {
        throw new Error(
          `Runtime continuation target ${input.afterRunId} does not belong to session ${input.sessionId}`,
        );
      }
      await assertRunRecordAccess(afterRun, true);
      if (input.delivery === "interrupt") {
        return submitInterruptInput(input, afterRun);
      }

      const queuesBehindSettlement =
        afterRun.phase === "unknown"
        && !afterRun.terminalEmitted;
      if (
        !isActiveRunPhase(afterRun.phase)
        && afterRun.phase !== "queued"
        && !queuesBehindSettlement
      ) {
        return {
          accepted: false,
          delivery: input.delivery,
          sessionId: input.sessionId,
          afterRunId: input.afterRunId,
          reason: "stale_run",
        };
      }

      let handle: RuntimeRunHandle;
      try {
        handle = await start(
          {
            sessionId: input.sessionId,
            input: input.input,
            ...(trusted.options !== undefined
              ? { options: trusted.options }
              : {}),
            ...(trusted.providerCredential !== undefined
              ? { providerCredential: trusted.providerCredential }
              : {}),
            ...(trusted.providerCredentialProvider !== undefined
              ? {
                  providerCredentialProvider:
                    trusted.providerCredentialProvider,
                }
              : {}),
            ...(trusted.providerCredentialAccess !== undefined
              ? { providerCredentialAccess: trusted.providerCredentialAccess }
              : {}),
            ...(trusted.origin !== undefined ? { origin: trusted.origin } : {}),
            ...(trusted.trustedRunId !== undefined
              ? { trustedRunId: trusted.trustedRunId }
              : {}),
            requiredAfterRunId: input.afterRunId,
            assertAdmission: trusted.assertAdmission,
          } as RuntimeTrustedStartRunInput,
          "runtime.runs.submitInput",
        );
      } catch (error: unknown) {
        if (!(error instanceof RuntimeContinuationStaleError)) throw error;
        return {
          accepted: false,
          delivery: input.delivery,
          sessionId: input.sessionId,
          afterRunId: input.afterRunId,
          reason: "stale_run",
        };
      }
      const sessionOrder = getRecord(handle.runId).sessionOrder;
      return {
        accepted: true,
        delivery: input.delivery,
        runId: handle.runId,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        sessionOrder,
      };
    },
  };
}
