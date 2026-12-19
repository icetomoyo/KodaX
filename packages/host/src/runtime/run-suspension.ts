import type { RuntimeHandoffRequest } from '../client-interactions.js';
import { createExecutionToolPolicy, intersectExecutionToolCeilings } from '../execution-profile.js';
import { currentProductExecution } from '../product-execution-authorization.js';
import { sameRequester } from '../requester-identity.js';
import { inspectRuntimeActorOwner } from '../runtime-actor-owner-liveness.js';
import { rebindGenerationOptions, resolveGenerationRecoveryModes, stripEphemeralPromptSpec } from '../runtime-generation-recovery.js';
import { prepareRuntimeVisualInput } from '../runtime-visual-input.js';
import { createRuntimeConflictError, createRuntimeCredentialUnavailableError } from './errors.js';
import type { RuntimeRunRecord, RuntimeRunServiceInternal, RuntimeTrustedStartRunInput } from './internal-types.js';
import { assertGenerationOutsideSessionStops, hasPersistedBlockingShellCleanups, isTerminalRunPhase } from './run-state.js';
import type { RuntimeKodaXOptions, RuntimeRecoverRunInput, RuntimeRunHandle } from './types.js';
import { buildPromptMessageContent, type KodaXInputArtifact, type KodaXMessage } from '@kodax-ai/coding';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunAdmission } from './run-admission.js';

interface SuspensionDependencies {
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly admission: ReturnType<typeof createRunAdmission>;
}

export function createRunSuspension(deps: Pick<RuntimeRunServiceDeps,
  'ensureOpen' | 'persistence' | 'runs' | 'sessionAdmission' | 'sessionManager' | 'sessionOperations'
>, owners: SuspensionDependencies) {
  const { getRecord } = owners.ownership;
  const { activeRunBySession } = owners.inputState;
  const { startRun } = owners.admission;

  const completedResumeReceipts = new Map<string, { readonly digest: string; readonly handle: RuntimeRunHandle }>();

  const prepareSuspensionMessage = async (params: {
    readonly sessionId: string;
    readonly runId: string;
    readonly inputId: string;
    readonly text: string;
    readonly inputArtifacts?: readonly KodaXInputArtifact[];
    readonly source: 'run-resume' | 'handoff-response';
  }): Promise<KodaXMessage> => {
    const hasArtifacts = (params.inputArtifacts?.length ?? 0) > 0;
    let content: KodaXMessage['content'] = hasArtifacts
      ? buildPromptMessageContent(params.text, params.inputArtifacts)
      : params.text;
    if (params.inputArtifacts?.some(artifact => artifact.kind === 'image')) {
      const session = await deps.sessionAdmission.loadExecutable(params.sessionId);
      const visualInput = await prepareRuntimeVisualInput({
        sessionId: params.sessionId,
        inputId: params.inputId,
        sessionsDir: deps.sessionManager.storage.getSessionsDir(),
        content,
        session,
        runId: params.runId,
      });
      if (visualInput.records.length > 0) {
        const appended = await deps.sessionManager.storage.appendSessionRecords?.(params.sessionId, visualInput.records);
        if (!appended) throw new Error('Visual observation records could not be committed.');
      }
      content = visualInput.content;
    }
    return {
      role: 'user',
      content,
      _synthetic: true,
      _source: params.source,
      timestamp: new Date().toISOString(),
    };
  };

  const recoverGenerationRun = async (
    input: RuntimeRecoverRunInput,
    options: {
      readonly expectedSuspensionKind: 'context' | 'paused' | 'handoff';
      readonly expectedInteractionId?: string;
      readonly prepareMessages?: (sessionId: string) => Promise<readonly KodaXMessage[]>;
    },
  ): Promise<RuntimeRunHandle> => {
    deps.ensureOpen();
    const record = getRecord(input.runId);
    return deps.sessionOperations.run(record.sessionId, async () => {
      await deps.sessionAdmission.assertRunAccess(record.sessionId);
      const persisted = deps.persistence.loadRunStatus(input.runId);
      const checkpoint = persisted?.status.contextRecovery?.checkpoint;
      if (!persisted || persisted.status.phase !== 'recovering' || !checkpoint || persisted.status.stop || persisted.actor !== undefined
        || activeRunBySession.has(record.sessionId) || hasPersistedBlockingShellCleanups(persisted)) {
        throw createRuntimeConflictError('Run is not at an available generation recovery boundary.', persisted?.revision ?? 0);
      }
      const actualKind = persisted.status.contextRecovery?.suspensionKind ?? 'context';
      if (actualKind !== options.expectedSuspensionKind) {
        throw createRuntimeConflictError(
          `Run is suspended with kind '${actualKind}', not '${options.expectedSuspensionKind}'.`,
          persisted.revision,
        );
      }
      if (
        options.expectedInteractionId !== undefined
        && persisted.status.contextRecovery?.handoff?.interactionId !== options.expectedInteractionId
      ) {
        throw createRuntimeConflictError('Handoff interaction is no longer pending on this Run.', persisted.revision);
      }
      assertGenerationOutsideSessionStops(deps.persistence.runtimeDir, record.sessionId, [input.runId]);
      if (!persisted.owner || await inspectRuntimeActorOwner(persisted.owner) !== 'dead') {
        throw createRuntimeConflictError('Generation recovery owner has not been confirmed stopped.', persisted.revision);
      }
      const recovery = deps.persistence.loadGenerationRecovery(input.runId);
      if (!recovery || !isDeepStrictEqual(recovery.checkpoint, checkpoint)
        || recovery.start.options.executionWorkMode !== persisted.status.requiredWorkMode
        || !isDeepStrictEqual(recovery.start.options.executionBinding, persisted.status.executionBinding)) {
        throw new Error('Generation recovery instructions do not match the checkpoint.');
      }
      const session = await deps.sessionAdmission.loadExecutable(record.sessionId);
      if (checkpoint.sessionId !== record.sessionId || session.lineage?.activeEntryId !== checkpoint.activeEntryId
        || createHash('sha256').update(JSON.stringify(session.messages)).digest('hex') !== checkpoint.messagesDigest) {
        throw createRuntimeConflictError('Generation recovery history changed.', persisted.revision);
      }
      const trusted = input as RuntimeRecoverRunInput & Partial<RuntimeTrustedStartRunInput>;
      if (!sameRequester(persisted.status.origin, trusted.origin ?? currentProductExecution())) {
        throw createRuntimeConflictError('Generation recovery requires the original principal.', persisted.revision);
      }
      if (recovery.requiresCredential && trusted.providerCredential === undefined && trusted.providerCredentialAccess === undefined) {
        throw createRuntimeCredentialUnavailableError('Generation recovery requires a newly bound credential lease.');
      }
      if (recovery.requiresHostTools && input.options?.extensionRuntime === undefined) {
        throw new Error('Generation recovery requires newly bound Host tools.');
      }
      const initialSuspensionMessages = options.prepareMessages
        ? await options.prepareMessages(record.sessionId)
        : undefined;
      const bindings = rebindGenerationOptions(recovery.start, input.options);
      const { workMode, toolMode } = resolveGenerationRecoveryModes(recovery.start, persisted.status.workMode);
      const selected = input.options;
      const executionToolCeiling = intersectExecutionToolCeilings(
        recovery.start.options.executionToolCeiling, selected?.executionToolCeiling,
      );
      const freshPolicy = bindings.context?.toolVisibilityPolicy;
      const recoveredContext = recovery.start.options.context === undefined
        ? undefined
        : (() => {
            const { prompt, ...rest } = recovery.start.options.context;
            const sanitizedPrompt = prompt === undefined ? undefined : stripEphemeralPromptSpec(prompt);
            return sanitizedPrompt === undefined ? rest : { ...rest, prompt: sanitizedPrompt };
          })();
      const runOptions: RuntimeKodaXOptions = { ...bindings, ...recovery.start.options,
        workMode, toolMode,
        ...(executionToolCeiling === undefined ? {} : { executionToolCeiling }),
        provider: selected?.provider ?? persisted.status.provider,
        model: selected?.model ?? persisted.status.model,
        modelOverride: selected?.modelOverride ?? selected?.model ?? persisted.status.model,
        reasoningMode: selected?.reasoningMode ?? persisted.status.reasoning,
        context: { ...bindings.context, ...recoveredContext,
          ...(executionToolCeiling === undefined ? {} : { toolVisibilityPolicy: createExecutionToolPolicy(executionToolCeiling, freshPolicy) }),
        },
      };
      return startRun({ ...trusted, sessionId: record.sessionId, prompt: recovery.start.prompt,
        options: runOptions, permissionBroker: 'runtime' }, 'runtime.runs.start', {
        persisted, data: recovery, workMode, toolMode,
        ...(initialSuspensionMessages?.length ? { initialSuspensionMessages } : {}),
      });
    });
  };

  const handoffs: RuntimeRunServiceInternal['handoffs'] = {
    async listPending(filter) {
      deps.ensureOpen();
      const pending: RuntimeHandoffRequest[] = [];
      for (const run of deps.runs.values()) {
        if (isTerminalRunPhase(run.phase) || run.stop !== undefined) continue;
        const recovery = run.contextRecovery;
        if (recovery?.suspensionKind !== 'handoff' || recovery.handoff === undefined) continue;
        if (filter?.sessionId !== undefined && run.sessionId !== filter.sessionId) continue;
        pending.push({
          id: recovery.handoff.interactionId,
          sessionId: run.sessionId,
          runId: run.runId,
          createdAt: recovery.handoff.createdAt,
          options: recovery.handoff.request,
        });
      }
      return pending;
    },
    async respond(requestId, response) {
      return (await handoffs.respondWithRecovery(requestId, response)).result;
    },
    async respondWithRecovery(requestId, response, recovery) {
      deps.ensureOpen();
      const findMatchingRun = (): RuntimeRunRecord | undefined => {
        for (const candidate of deps.runs.values()) {
          if (isTerminalRunPhase(candidate.phase) || candidate.stop !== undefined) continue;
          if (
            candidate.contextRecovery?.suspensionKind === 'handoff'
            && candidate.contextRecovery.handoff?.interactionId === requestId
          ) {
            return candidate;
          }
        }
        return undefined;
      };
      const initial = findMatchingRun();
      if (initial === undefined) {
        return { result: { requestId, accepted: false, status: 'already_resolved' } };
      }
      const statusLine = `[Human handoff ${response.status}]`;
      const trimmedNote = response.note?.trim();
      const messageText = trimmedNote ? `${statusLine}\n${trimmedNote}` : statusLine;
      const resultStatus = response.dismissed ? 'dismissed' as const : 'answered' as const;

      if (initial.ownedByRuntime && initial.resumeContextCapacity !== undefined) {
        return deps.sessionOperations.run(initial.sessionId, async () => {
          await deps.sessionAdmission.assertRunAccess(initial.sessionId);
          const live = findMatchingRun();
          if (live === undefined || !live.ownedByRuntime || live.resumeContextCapacity === undefined) {
            return { result: { requestId, accepted: false, status: 'already_resolved' } };
          }
          const message = await prepareSuspensionMessage({
            sessionId: live.sessionId,
            runId: live.runId,
            inputId: `handoff:${requestId}`,
            text: messageText,
            inputArtifacts: response.inputArtifacts,
            source: 'handoff-response',
          });
          live.pendingSuspensionMessages ??= [];
          live.pendingSuspensionMessages.push(message);
          live.resumeContextCapacity();
          return { result: { requestId, accepted: true, status: resultStatus } };
        });
      }

      const handle = await recoverGenerationRun(
        { ...(recovery ?? {}), runId: initial.runId },
        {
          expectedSuspensionKind: 'handoff',
          expectedInteractionId: requestId,
          prepareMessages: async (sessionId) => [
            await prepareSuspensionMessage({
              sessionId,
              runId: initial.runId,
              inputId: `handoff:${requestId}`,
              text: messageText,
              inputArtifacts: response.inputArtifacts,
              source: 'handoff-response',
            }),
          ],
        },
      );
      return { result: { requestId, accepted: true, status: resultStatus }, handle };
    },
  };
  return { handoffs, recoverGenerationRun, completedResumeReceipts, prepareSuspensionMessage };
}
