import { assertExecutionWorkMode } from '../execution-profile.js';
import { currentProductExecution, productExecutionRunKey, resolveQueuedExecution, withProductExecution } from '../product-execution-authorization.js';
import { discoverSessionSkills, expandRuntimeSkill, loadRuntimeSkill } from '../runtime-invocations.js';
import { materializeRuntimeVisualArtifacts, prepareRuntimeVisualInput, runtimeVisualWithdrawalRecords } from '../runtime-visual-input.js';
import { inputIntentDigest } from '../session-input-queue.js';
import { parseSessionPolicy } from '../session-policy.js';
import { isSideId, sideRequester } from '../side-chat.js';
import { persistGenerationRecovery } from './actor-generation.js';
import { readRuntimeConfig } from './config-values.js';
import { createRuntimeConflictError, normalizeError } from './errors.js';
import {
  loadExactSkillCandidate,
  type ExactSkillCandidateLookupOutcome,
  type LoadedExactSkillCandidate,
} from './exact-skill-lookup.js';
import type { RuntimeTrustedStartRunInput } from './internal-types.js';
import { capturedSessionDefaults, resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import type {
  NormalizedSkillTarget,
  SkillEvidenceVerifyFailureReason,
  SkillEvidenceVerifyInput,
  SkillResolutionEvidenceStore,
} from './skill-resolution-evidence.js';
import type { RuntimeDaemonContextOptions, RuntimeKodaXOptions } from './types.js';
import { resolveSessionPreparationRoot } from './workspace-sandbox-roots.js';
import { actorQueueId, emitKodaXDiagnostic, getMessageQueue } from '@kodax-ai/agent';
import {
  buildPromptMessageContent,
  hasEphemeralMedia,
  type KodaXSessionData,
  type KodaXSkillInvocationExactBinding,
  parseBareInlineSlashReferences,
  parseInlineSkillReferences,
  pinVerifiedSkillInvocation,
  renderEphemeralContextSuffix,
  resolveProviderModelDescriptors,
  resolveSkillModelOverride,
} from '@kodax-ai/coding';
import { resolveProvider } from '@kodax-ai/llm';
import type { ClientSessionPolicy, ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunAdmission } from './run-admission.js';
import { messageConsumesInput } from './consumed-input.js';

interface ProductInputsDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly admission: ReturnType<typeof createRunAdmission>;
}

class SkillPolicyDeniedError extends Error {
  readonly code = 'permission_denied';
}

function skillEvidenceFailureMessage(reason: SkillEvidenceVerifyFailureReason): string {
  switch (reason) {
    case 'skill_evidence_expired':
      return 'Skill resolution evidence expired or is unknown; resolve the skill again before submitting.';
    case 'skill_evidence_mismatch':
      return 'Skill resolution evidence does not match this session, principal, or target; resolve the skill again.';
    case 'skill_revision_changed':
      return 'Skill content changed after resolution; resolve the skill again before submitting.';
    case 'skill_registration_changed':
      return 'Skill registration changed after resolution; resolve the skill again before submitting.';
  }
}

function verifyExactSkillEvidenceOrThrow(
  store: SkillResolutionEvidenceStore | undefined,
  input: SkillEvidenceVerifyInput,
): void {
  if (store === undefined) {
    throw Object.assign(
      new Error(skillEvidenceFailureMessage('skill_evidence_expired')),
      { code: 'skill_evidence_expired' as const },
    );
  }
  const result = store.verify(input);
  if (!result.ok) {
    throw Object.assign(
      new Error(skillEvidenceFailureMessage(result.reason)),
      { code: result.reason },
    );
  }
}

function throwExactSkillLookupFailure(
  outcome: Exclude<ExactSkillCandidateLookupOutcome, LoadedExactSkillCandidate>,
  targetKey: string,
): never {
  if (outcome.status === 'not_found') {
    throw Object.assign(
      new Error(`Skill "${targetKey}" was not found.`),
      { code: 'skill_not_found' as const },
    );
  }
  if (outcome.status === 'ambiguous') {
    throw Object.assign(
      new Error(`Skill "${targetKey}" matched multiple implementations.`),
      { code: 'skill_ambiguous' as const },
    );
  }
  throw Object.assign(
    new Error(
      outcome.cause !== undefined
        ? `Skill "${targetKey}" could not be read for verification.`
        : `Skill "${targetKey}" could not be verified because discovery was incomplete.`,
    ),
    {
      code: 'skill_registry_unavailable' as const,
      ...(outcome.cause !== undefined ? { cause: outcome.cause } : {}),
    },
  );
}

interface PreparedExactSkillResult {
  readonly prompt: string;
  readonly model?: string;
  readonly prepare: NonNullable<RuntimeTrustedStartRunInput['prepare']>;
  readonly skillInvocation: NonNullable<RuntimeDaemonContextOptions['skillInvocation']>;
}

async function buildExactSkillPreparation(options: {
  readonly loaded: LoadedExactSkillCandidate;
  readonly sessionId: string;
  readonly projectRoot: string;
  readonly text: string;
  readonly provider: string;
}): Promise<PreparedExactSkillResult> {
  const { loaded, sessionId, projectRoot, text, provider } = options;
  const { candidate, skill, revision, target } = loaded;
  const exactBinding: KodaXSkillInvocationExactBinding = {
    target,
    expectedRevision: revision,
    canonicalRoot: candidate.canonicalRoot,
  };
  const preparationInput = {
    projectRoot,
    name: skill.name,
    argumentsText: text,
    sessionId,
  };
  const prepared = await expandRuntimeSkill(skill, preparationInput, {
    workingDirectory: projectRoot,
    projectRoot,
    sessionId,
    disableDynamicContext: true,
  });
  const skillInvocation = {
    ...prepared.invocation.skillInvocation,
    exactBinding,
  };
  pinVerifiedSkillInvocation(skillInvocation, skill);
  const model = resolveSkillModelOverride(provider, prepared.invocation.model);
  return {
    prompt: text.trim().length > 0 ? text : `/skill:${skill.name}`,
    ...(model !== undefined ? { model } : {}),
    skillInvocation,
    async prepare(runOptions, signal) {
      signal.throwIfAborted();
      const dynamicContextDisabled = runOptions.skillDynamicContext?.disable === true
        || runOptions.context?.skillExecution?.dynamicContext === false
        || runOptions.skillDynamicContext?.execute === undefined;
      const expanded = await expandRuntimeSkill(skill, preparationInput, {
        workingDirectory: runOptions.context?.executionCwd ?? projectRoot,
        projectRoot,
        sessionId,
        disableDynamicContext: dynamicContextDisabled,
        executeDynamicContext: dynamicContextDisabled ? undefined : runOptions.skillDynamicContext?.execute,
      });
      signal.throwIfAborted();
      Object.assign(runOptions.context!.skillInvocation!, {
        ...expanded.invocation.skillInvocation,
        exactBinding,
      });
      pinVerifiedSkillInvocation(runOptions.context!.skillInvocation!, skill);
    },
  };
}

export function createRunProductInput(deps: Pick<RuntimeRunServiceDeps,
  'defaultConfigHome' | 'defaultModel' | 'defaultProvider' | 'extensionRuntime' | 'isClosed' | 'persistence' | 'runs' | 'sessionAdmission'
  | 'sessionManager' | 'sessionOperations' | 'settingsOwner' | 'skillResolutionEvidence'
>, owners: ProductInputsDependencies) {
  const { activeRunBySession, productQueue } = owners.inputState;
  const { publishRunUpdate } = owners.queue;
  const { startRun } = owners.admission;

  // FEATURE_298 T37 — a queued Skill input is prepared Host-side at actual
  // consumption: the trusted registry expands it and mints the runtime
  // policy; unknown references fall back to the raw user text.
  const resolveSkillInput = async (sessionId: string, text: string,
    defaultSkill?: import('../client-host-authorization.js').RuntimeDefaultSkill, expectedSkill?: string, legacyExplicit = false) => {
    if (isSideId(sessionId)) {
      if (defaultSkill || expectedSkill || legacyExplicit) throw new Error('Side chat does not execute skills.');
      return undefined;
    }
    const references = [
      ...parseInlineSkillReferences(text).map((reference) => ({ ...reference, explicitSkillSyntax: true as const })),
      ...parseBareInlineSlashReferences(text).map((reference) => ({ ...reference, explicitSkillSyntax: false as const })),
    ].sort((left, right) => left.start - right.start);
    if (legacyExplicit) {
      const names = [...new Set(references.map(reference => reference.name))];
      if (names.length !== 1) throw Object.assign(new Error('Legacy queued Skill identity requires explicit confirmation.'), { code: 'default_skill_unavailable' });
      expectedSkill = names[0];
    }
    if (references.length === 0 && defaultSkill === undefined && expectedSkill === undefined) return undefined;
    const session = await deps.sessionAdmission.loadRequired(sessionId);
    const sessionPolicy = parseSessionPolicy(session.runtimeInfo?.policy);
    const allowedSkills = sessionPolicy?.skills;
    const settings = (await deps.settingsOwner.read(sessionId)).value;
    const projectRoot = resolveSessionPreparationRoot(session, settings);
    // Registry reads only: unknown slash tokens never manufacture a Skill
    // boundary, and queued input cannot execute hooks or dynamic commands.
    const known = [];
    for (const reference of references) {
      if (reference.explicitSkillSyntax && allowedSkills !== undefined && !allowedSkills.includes(reference.name)) {
        throw new SkillPolicyDeniedError(`Skill "${reference.name}" is not allowed by the current Session policy.`);
      }
      const pluginEntries = deps.extensionRuntime(sessionId)?.listSkillPathRegistrations?.();
      const skill = await loadRuntimeSkill(projectRoot, reference.name, deps.defaultConfigHome, settings.skillDirs, pluginEntries);
      if (skill) {
        if (allowedSkills !== undefined && !allowedSkills.includes(skill.name)) {
          throw new SkillPolicyDeniedError(`Skill "${skill.name}" is not allowed by the current Session policy.`);
        }
        known.push({ skill, argumentsText: text.slice(reference.end).trim() });
      }
    }
    if (expectedSkill !== undefined && !known.some(item => item.skill.name === expectedSkill)) {
      throw Object.assign(new Error(`Queued Skill is no longer available: ${expectedSkill}`), { code: 'default_skill_unavailable' });
    }
    if (known.length === 0 && defaultSkill !== undefined) {
      const name = defaultSkill.name;
      if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f]/.test(name)) {
        throw Object.assign(new Error('Invalid default Skill reference.'), { code: 'invalid_params' });
      }
      if (allowedSkills !== undefined && !allowedSkills.includes(name)) {
        throw new SkillPolicyDeniedError(`Default Skill "${name}" is not allowed by the current Session policy.`);
      }
      const pluginEntries = deps.extensionRuntime(sessionId)?.listSkillPathRegistrations?.();
      const skill = await loadRuntimeSkill(projectRoot, name, deps.defaultConfigHome, settings.skillDirs, pluginEntries);
      if (!skill) throw Object.assign(new Error(`Default Skill is unavailable: ${name}`), { code: 'default_skill_unavailable' });
      known.push({ skill, argumentsText: text });
    }
    if (known.length > 1) throw createRuntimeConflictError('Only one Skill may be invoked by one input.', 0);
    return known[0] === undefined ? undefined : { ...known[0], projectRoot, settings };
  };

  const prepareSkillInput = async (sessionId: string, text: string, expectedSkill?: string, legacyExplicit = false): Promise<{
    readonly prompt: string;
    readonly model?: string;
    readonly prepare: NonNullable<RuntimeTrustedStartRunInput['prepare']>;
    readonly skillInvocation: NonNullable<RuntimeDaemonContextOptions['skillInvocation']>;
  } | undefined> => {
    const resolved = await resolveSkillInput(sessionId, text, currentProductExecution()?.defaultSkill, expectedSkill, legacyExplicit);
    if (!resolved) return undefined;
    const { skill, argumentsText, projectRoot, settings } = resolved;
    const preparationInput = {
      projectRoot,
      name: skill.name,
      ...(argumentsText.length > 0 ? { argumentsText } : {}),
      sessionId,
    };
    const prepared = await expandRuntimeSkill(skill, preparationInput, {
      workingDirectory: projectRoot, projectRoot, sessionId, disableDynamicContext: true,
    });
    const model = resolveSkillModelOverride(settings.provider ?? deps.defaultProvider ?? '', prepared.invocation.model);
    return {
      prompt: text,
      ...(model !== undefined ? { model } : {}),
      skillInvocation: prepared.invocation.skillInvocation,
      async prepare(options, signal) {
        signal.throwIfAborted();
        const dynamicContextDisabled = options.skillDynamicContext?.disable === true
          || options.context?.skillExecution?.dynamicContext === false
          || options.skillDynamicContext?.execute === undefined;
        const expanded = await expandRuntimeSkill(skill, preparationInput, {
          workingDirectory: options.context?.executionCwd ?? projectRoot,
          projectRoot, sessionId,
          disableDynamicContext: dynamicContextDisabled,
          executeDynamicContext: dynamicContextDisabled ? undefined : options.skillDynamicContext?.execute,
        });
        signal.throwIfAborted();
        Object.assign(options.context!.skillInvocation!, expanded.invocation.skillInvocation);
      },
    };
  };

  const prepareExactSkillInput = async (
    sessionId: string,
    skillInput: { readonly target: NormalizedSkillTarget; readonly evidence: string },
    text: string,
  ): Promise<PreparedExactSkillResult> => {
    if (isSideId(sessionId)) {
      throw Object.assign(
        new Error('Side chat sessions do not support exact skill execution.'),
        { code: 'skill_unsupported_in_scope' as const },
      );
    }

    const activeRequester = currentProductExecution() ?? sideRequester.getStore();
    const evidenceBase: SkillEvidenceVerifyInput = {
      evidence: skillInput.evidence,
      sessionId,
      principalId: activeRequester?.principalId ?? 'embedded',
      ...(activeRequester?.subject !== undefined ? { subject: activeRequester.subject } : {}),
      target: skillInput.target,
    };
    verifyExactSkillEvidenceOrThrow(deps.skillResolutionEvidence, evidenceBase);

    const session = await deps.sessionAdmission.loadExecutable(sessionId);
    const allowedSkills = parseSessionPolicy(session.runtimeInfo?.policy)?.skills;
    if (allowedSkills !== undefined && !allowedSkills.includes(skillInput.target.key)) {
      throw Object.assign(
        new Error(`Skill "${skillInput.target.key}" is blocked by the current Session policy.`),
        { code: 'skill_policy_blocked' as const },
      );
    }

    const settings = (await deps.settingsOwner.read(sessionId)).value;
    const projectRoot = resolveSessionPreparationRoot(session, settings);
    const pluginEntries = deps.extensionRuntime(sessionId)?.listSkillPathRegistrations?.();
    const registry = await discoverSessionSkills(
      projectRoot,
      deps.defaultConfigHome,
      settings.skillDirs,
      pluginEntries,
    );
    const outcome = await loadExactSkillCandidate(registry, skillInput.target);
    if (outcome.status !== 'ready') {
      throwExactSkillLookupFailure(outcome, skillInput.target.key);
    }

    verifyExactSkillEvidenceOrThrow(deps.skillResolutionEvidence, {
      ...evidenceBase,
      live: {
        canonicalSkillRoot: outcome.candidate.canonicalRoot,
        revision: outcome.revision,
        ...(outcome.candidate.registrationGeneration !== undefined
          ? { registrationGeneration: outcome.candidate.registrationGeneration }
          : {}),
      },
    });

    return buildExactSkillPreparation({
      loaded: outcome,
      sessionId,
      projectRoot,
      text,
      provider: settings.provider ?? deps.defaultProvider ?? '',
    });
  };

  const stagePendingVisualInput = async (input: ClientSubmitInput, runId?: string): Promise<void> => {
    if (!input.inputArtifacts?.some(artifact => artifact.kind === 'image')) return;
    const session = await deps.sessionAdmission.loadExecutable(input.sessionId);
    const prepared = await prepareRuntimeVisualInput({ sessionId: input.sessionId, inputId: input.inputId,
      sessionsDir: deps.sessionManager.storage.getSessionsDir(), content: buildPromptMessageContent(input.text, input.inputArtifacts),
      session, pending: true, runId, productIntentDigest: inputIntentDigest(input, currentProductExecution()?.key) });
    if (prepared.records.length && !await deps.sessionManager.storage.appendSessionRecords?.(input.sessionId, prepared.records)) {
      throw new Error('Visual pending input canonical receipt could not be committed.');
    }
  };

  const materializeQueuedVisualInputs = async (sessionId: string, inputs: readonly import('@kodax-ai/agent').QueuedMessage[]) => {
    if (!inputs.some(input => input.inputArtifacts?.some(artifact => artifact.kind === 'image'))) return inputs;
    const session = await deps.sessionAdmission.loadExecutable(sessionId);
    const materialized: import('@kodax-ai/agent').QueuedMessage[] = [];
    for (const input of inputs) {
      if (!input.inputArtifacts?.some(artifact => artifact.kind === 'image')) { materialized.push(input); continue; }
      if (!input.inputId) throw new Error('Visual pending input identity is unavailable.');
      let stable: Awaited<ReturnType<typeof materializeRuntimeVisualArtifacts>>;
      try {
        stable = await materializeRuntimeVisualArtifacts({ session, sessionId, inputId: input.inputId,
          sessionsDir: deps.sessionManager.storage.getSessionsDir(), artifacts: input.inputArtifacts });
      } catch (error) {
        emitKodaXDiagnostic({ source: 'runtime.input-queue', level: 'error',
          message: `Visual input ${input.inputId} could not be materialized: ${error instanceof Error ? error.message : String(error)}`, detail: normalizeError(error) });
        throw error;
      }
      materialized.push({ ...input, content: `${input.content}\n${stable.labels.join('\n')}`, inputArtifacts: stable.artifacts });
    }
    return materialized;
  };

  const commitVisualWithdrawal = async (sessionId: string, inputId: string, saved?: KodaXSessionData): Promise<void> => {
    saved ??= await deps.sessionAdmission.loadExecutable(sessionId);
    const records = runtimeVisualWithdrawalRecords(saved, sessionId, inputId);
    if (records.length && !await deps.sessionManager.storage.appendSessionRecords?.(sessionId, records)) {
      throw new Error('Visual input withdrawal could not be committed.');
    }
  };

  const withdrawPendingVisualInput = async (sessionId: string, inputId: string): Promise<void> => {
    const pending = productQueue.snapshot(sessionId).find(value => value.input.inputId === inputId);
    if (!pending?.input.inputArtifacts?.some(artifact => artifact.kind === 'image')) return;
    const saved = await deps.sessionAdmission.loadExecutable(sessionId);
    if (saved.messages.some(message => messageConsumesInput(message, inputId))) {
      throw createRuntimeConflictError('Visual input already entered canonical history; retry its acknowledgement.', 0);
    }
    await commitVisualWithdrawal(sessionId, inputId, saved);
  };

  /** Synchronously takes an undelivered steer input back out of its Run; false once delivery has claimed it. */
  const releaseSteerInput = (sessionId: string, runId: string, inputId: string): boolean => {
    const run = deps.runs.get(runId);
    const pending = run?.sessionId === sessionId
      ? run.interruptInputs.find(input => input.inputId === inputId) : undefined;
    if (!run || pending?.state !== 'queued' || pending.queueMessageId === undefined) return false;
    const queueMessageId = pending.queueMessageId;
    const filter = { agentId: actorQueueId(sessionId, '/root'), maxPriority: 'user', mode: 'prompt', id: queueMessageId } as const;
    if (getMessageQueue().peek(filter).length === 0) return false;
    // Record the release before taking the message, so a failed checkpoint write leaves the
    // input deliverable. Nothing here awaits, so no safety point can claim it in between.
    delete pending.queueMessageId;
    pending.state = 'terminal';
    try {
      if (run.contextRecovery?.checkpoint) persistGenerationRecovery(run, deps.persistence, productQueue.snapshot(sessionId));
    } catch (error: unknown) {
      pending.queueMessageId = queueMessageId;
      pending.state = 'queued';
      throw error;
    }
    getMessageQueue().dequeue(filter);
    publishRunUpdate(run);
    return true;
  };

  const assertProductExecutionMode = async (sessionId: string, execution: ReturnType<typeof currentProductExecution>): Promise<void> => {
    const required = execution?.profile?.requiredWorkMode;
    if (required === undefined) return;
    const settings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json')),
      (await deps.settingsOwner.read(sessionId)).value, true);
    assertExecutionWorkMode(required, settings.workMode ?? 'coding');
  };

  const assertEphemeralMediaSupported = async (
    sessionId: string,
    input: ClientSubmitInput,
    modelOverride?: string,
  ): Promise<void> => {
    if (!hasEphemeralMedia(input.runOptions?.prompt)) return;
    const settings = resolveEffectiveRuntimeSessionSettings(
      readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json')),
      (await deps.settingsOwner.read(sessionId)).value,
      true,
    );
    const providerName = settings.provider ?? deps.defaultProvider ?? 'anthropic';
    const provider = resolveProvider(providerName);
    const model = modelOverride
      ?? settings.model
      ?? (capturedSessionDefaults(settings) === undefined ? deps.defaultModel : undefined)
      ?? resolveProviderModelDescriptors(providerName)[0]?.id;
    const supported = typeof provider.supportsEphemeralMedia === 'function'
      ? provider.supportsEphemeralMedia(model)
      : provider.getCapabilityProfile(model).multimodalSupport !== 'none'
        && provider.getCapabilityProfile(model).transport !== 'cli-bridge';
    if (!supported) {
      throw Object.assign(
        new Error(
          `Provider "${providerName}" / model "${model ?? provider.getModel()}" does not support ephemeral media required by prompt.ephemeral.`,
        ),
        { code: 'ephemeral_media_unsupported' as const },
      );
    }
    // Mixed media + standalone text-only ephemeral entries also require native ephemeralSuffix
    // so independent text references stay on the suffix channel instead of silently lowering into messages.
    if (renderEphemeralContextSuffix(input.runOptions?.prompt) !== undefined) {
      const supportsSuffix = typeof provider.supportsEphemeralSuffix === 'function'
        && provider.supportsEphemeralSuffix();
      if (!supportsSuffix) {
        throw Object.assign(
          new Error(
            `Provider "${providerName}" does not support native ephemeralSuffix required by standalone text entries in prompt.ephemeral.`,
          ),
          { code: 'ephemeral_context_unsupported' as const },
        );
      }
    }
  };

  const blockQueuedInput = (sessionId: string, inputId: string, error: unknown): boolean => {
    const code = error instanceof SkillPolicyDeniedError ? 'default_skill_unavailable'
      : error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code !== 'execution_binding_unavailable' && code !== 'execution_binding_rejected'
      && code !== 'execution_binding_changed' && code !== 'default_skill_unavailable'
      && code !== 'execution_mode_mismatch' && code !== 'ephemeral_context_unsupported'
      && code !== 'ephemeral_media_unsupported') return false;
    productQueue.block(sessionId, inputId, { code, message: error instanceof Error ? error.message : 'Execution binding is unavailable.' });
    return true;
  };

  const compatibleBatch = async (sessionId: string, batch: ReturnType<typeof productQueue.batch>,
    execution: ReturnType<typeof currentProductExecution>, policy: ClientSessionPolicy | undefined) => {
    if (execution?.defaultSkill !== undefined) return batch.slice(0, 1);
    const runKey = productExecutionRunKey(execution);
    for (let i = 1; i < batch.length; i++) {
      const item = batch[i]!;
      try {
        const next = await resolveQueuedExecution(item.input, item.execution, policy);
        await assertProductExecutionMode(sessionId, next);
        if (next?.defaultSkill !== undefined || productExecutionRunKey(next) !== runKey) return batch.slice(0, i);
      } catch (error: unknown) {
        if (blockQueuedInput(sessionId, item.input.inputId, error)) return batch.slice(0, i);
        throw error;
      }
    }
    return batch;
  };

  const drainProductInputs = (sessionId: string): Promise<void> => deps.sessionOperations.run(sessionId, async () => {
    if (deps.isClosed() || activeRunBySession.has(sessionId)) return;
    let batch = productQueue.batch(sessionId);
    const first = batch[0];
    if (!first) return;
    const saved = await deps.sessionAdmission.loadExecutable(sessionId);
    const policy = parseSessionPolicy(saved.runtimeInfo?.policy);
    const committed = saved.messages.find(message => messageConsumesInput(message, first.input.inputId));
    if (committed) {
      const committedIds = new Set([committed.inputId, ...(committed.inputIds ?? [])]);
      const next = batch.findIndex(value => !committedIds.has(value.input.inputId));
      if (next >= 0) batch = batch.slice(0, next);
    }
    let execution: Awaited<ReturnType<typeof resolveQueuedExecution>>;
    let preparedSkill: Awaited<ReturnType<typeof prepareSkillInput>>;
    try {
      execution = await resolveQueuedExecution(first.input, first.execution, policy);
      await assertProductExecutionMode(sessionId, execution);
      // Earlier binding builds marked recognized redirects with null instead of
      // their method name. Newly deferred plain inputs carry their own marker;
      // old null redirects without a reference cannot identify an explicit Skill.
      const legacyExplicit = first.skill && (first.explicitSkill === undefined
        || (first.input.delivery === 'redirect' && first.explicitSkill === null && !first.plainRunBoundary
          && (parseInlineSkillReferences(first.input.text).length > 0 || parseBareInlineSlashReferences(first.input.text).length > 0)));
      preparedSkill = await withProductExecution(execution, () => prepareSkillInput(sessionId, first.input.text,
        first.explicitSkill ?? undefined, legacyExplicit));
      await assertEphemeralMediaSupported(sessionId, first.input, preparedSkill?.model);
    } catch (error: unknown) {
      if (blockQueuedInput(sessionId, first.input.inputId, error)) return;
      throw error;
    }
    batch = await compatibleBatch(sessionId, batch, execution, policy);
    const batchArtifacts = batch.flatMap(({ input }) => input.inputArtifacts ?? []);
    await withProductExecution(execution, () => startRun({
      sessionId,
      prompt: preparedSkill !== undefined
        ? preparedSkill.prompt
        : batch.map(({ input }) => input.text).join("\n\n---\n\n"),
      ...(preparedSkill !== undefined || batchArtifacts.length > 0
        ? {
          options: {
            ...(preparedSkill?.model !== undefined ? { model: preparedSkill.model } : {}),
            context: {
              ...(preparedSkill !== undefined ? { rawUserInput: first.input.text } : {}),
              ...(preparedSkill !== undefined
                ? { skillInvocation: preparedSkill.skillInvocation }
                : {}),
              ...(batchArtifacts.length > 0
                ? { inputArtifacts: batchArtifacts }
                : {}),
            },
          } as RuntimeKodaXOptions,
        }
        : {}),
      productInput: first.input, productBatch: batch.map(({ input }) => input.inputId), permissionBroker: "runtime",
      ...(preparedSkill ? { prepare: preparedSkill.prepare } : {}),
    } as RuntimeTrustedStartRunInput, "runtime.runs.start")).catch((error: unknown) => {
      if (productQueue.read(sessionId, first.input.inputId)?.state !== 'queued'
        || !blockQueuedInput(sessionId, first.input.inputId, error)) throw error;
    });
  });
  return {
    drainProductInputs,
    materializeQueuedVisualInputs,
    blockQueuedInput,
    stagePendingVisualInput,
    resolveSkillInput,
    assertProductExecutionMode,
    assertEphemeralMediaSupported,
    prepareSkillInput,
    prepareExactSkillInput,
    withdrawPendingVisualInput,
    releaseSteerInput,
    commitVisualWithdrawal,
  };
}
