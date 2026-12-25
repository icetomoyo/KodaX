import { createHash } from 'node:crypto';
import { MessageQueue, type QueuedMessage } from '@kodax-ai/agent';
import type { ClientInputAcceptance, ClientInputAdmissionError, ClientQueuedInput, ClientSubmitInput, KodaXPromptSpec } from '@kodax-ai/coding/client-contract';
import { currentProductExecution, productExecutionIntentKey, productExecutionRunKey, retainExecutionWorkMode, type ProductExecutionContext } from './product-execution-authorization.js';
import { sameRequester, type RuntimeRequester } from './requester-identity.js';
import { normalizeSkillTarget } from './runtime/skill-resolution-evidence.js';
import { arrayOf, isObject, isString, oneOf, optional, shape } from './stored-json.js';

/** A submitted input as a pending-inputs file stores it. It never carries an authorization. */
const isStoredSubmit = shape({
  sessionId: isString,
  inputId: isString,
  text: isString,
  targetRunId: optional(isString),
  delivery: optional(oneOf('immediate', 'after_turn', 'steer', 'redirect')),
  inputArtifacts: optional(arrayOf(shape({
    kind: oneOf('image', 'file', 'video'),
    path: isString,
    mediaType: optional(isString),
    mimeType: optional(isString),
    name: optional(isString),
    source: optional(oneOf('user-inline', 'clipboard', 'drag-drop', 'file-picker')),
    description: optional(isString),
  }))),
  runOptions: optional(isObject),
});

/** Whether a value read from a pending-inputs file is a submitted input this Host can replay. */
export function isStoredSubmitInput(value: unknown): boolean {
  return isStoredSubmit(value);
}

interface QueuedInputFact {
  requiredWorkMode?: 'agent';
  explicitSkill?: string | null;
  plainRunBoundary?: true;
  admissionError?: ClientInputAdmissionError;
  execution?: ProductExecutionContext;
  /** The client instance that submitted it: rebinding and exit cleanup follow this. */
  readonly principalId?: string;
  /** Who it was submitted for: withdrawal is authorized against this. */
  readonly subject?: string;
  awaitingBinding?: boolean;
  readonly sessionId: string;
  readonly inputId: string;
  baseDigest: string;
  readonly persistedIntentDigest?: string;
  executionIntentKey?: string;
  readonly messageId?: string;
  readonly delivery?: ClientSubmitInput['delivery'];
  readonly targetRunId?: string;
  /** What the submitter asked for the Run of this input. Such an input starts a Run of its own. */
  readonly runOptions?: ClientSubmitInput['runOptions'];
  /** Legacy persisted name: true requires a separate Run, for a Skill or changed authority/default method. */
  skill: boolean;
  state: ClientInputAcceptance['state'];
  runId?: string;
  /** A steer input lives in its target Run; the original stays here only while withdrawal can still return it. */
  steerInput?: ClientSubmitInput;
}

export interface PendingSessionInput {
  readonly requiredWorkMode?: 'agent';
  /** A name pins explicit intent; null marks a default/authority boundary.
   * Legacy explicit queues omit it; older null redirects are ambiguous without plainRunBoundary. */
  readonly explicitSkill?: string | null;
  /** Host-confirmed plain input deferred to a new Run; not a legacy explicit Skill. */
  readonly plainRunBoundary?: true;
  readonly admissionError?: ClientInputAdmissionError;
  readonly input: ClientSubmitInput;
  /** Original intent digest when transient prompt.ephemeral was stripped before persistence. */
  readonly intentDigest?: string;
  /** Keep this persisted name for old checkpoints; true is a Run boundary, not proof of a named Skill. */
  readonly skill: boolean;
  readonly principalId?: string;
  readonly subject?: string;
}

/** Whether a queued input's authority is read again before it joins a Run, rather than taken as it was submitted. */
function needsAuthorization(execution: ProductExecutionContext | undefined): boolean {
  return execution?.resolve !== undefined || execution?.refresh !== undefined;
}

/** Original input retained until its Session is released; never execution authority. */
export interface WithdrawnSessionInput {
  readonly input: ClientSubmitInput;
  /** Original intent digest when transient prompt.ephemeral was stripped before persistence. */
  readonly intentDigest?: string;
  readonly principalId?: string;
  readonly subject?: string;
}

export interface SessionInputState {
  readonly pending: readonly PendingSessionInput[];
  readonly withdrawn: readonly WithdrawnSessionInput[];
}

/** Deterministic `be_<sha256>` IDs referenced by `prompt.ephemeral[].images`. */
export function collectEphemeralBlobIds(prompt: KodaXPromptSpec | undefined): readonly string[] {
  const entries = prompt?.ephemeral;
  if (!entries || entries.length === 0) return [];
  const ids = new Set<string>();
  for (const entry of entries) {
    for (const image of entry.images ?? []) {
      if (typeof image.sha256 === 'string' && /^[a-f0-9]{64}$/.test(image.sha256)) {
        ids.add(`be_${image.sha256}`);
      }
    }
  }
  return [...ids];
}

function normalizeDigestRunOptions(
  runOptions: ClientSubmitInput['runOptions'],
): ClientSubmitInput['runOptions'] {
  const ephemeral = runOptions?.prompt?.ephemeral;
  if (runOptions === undefined || ephemeral === undefined) return runOptions;
  return {
    ...runOptions,
    prompt: {
      ...runOptions.prompt,
      ephemeral: ephemeral.map(({ key, text, images }) => ({
        key,
        ...(text !== undefined ? { text } : {}),
        ...(images !== undefined && images.length > 0
          ? {
              images: images.map(({ sha256, mediaType, name, path }) => ({
                // Prefer content sha256 so unresolved and resolved blobs produce identical intent digests
                // and idempotent retries still match after ephemeral blobs are deleted.
                ...(sha256 !== undefined ? { sha256 } : { path, mediaType }),
                ...(name !== undefined ? { name } : {}),
              })),
            }
          : {}),
      })) as NonNullable<KodaXPromptSpec['ephemeral']>,
    },
  };
}

/** Drop transient prompt.ephemeral entries before persisting queued/withdrawn records to disk. */
function stripEphemeralFromInput(input: ClientSubmitInput): ClientSubmitInput {
  const cloned = structuredClone(input);
  const runOptions = cloned.runOptions;
  if (!runOptions || typeof runOptions !== 'object' || runOptions.prompt === undefined) return cloned;
  const prompt = runOptions.prompt;
  if (!prompt || typeof prompt !== 'object' || !('ephemeral' in prompt)) return cloned;
  const { ephemeral: _ephemeral, ...restPrompt } = prompt;
  const keptPromptEntries = Object.entries(restPrompt).filter(([, value]) => value !== undefined);
  const { prompt: _prompt, ...restRunOptions } = runOptions;
  const nextRunOptions = keptPromptEntries.length > 0
    ? { ...restRunOptions, prompt: Object.fromEntries(keptPromptEntries) }
    : restRunOptions;
  const keptRunOptionEntries = Object.entries(nextRunOptions).filter(([, value]) => value !== undefined);
  const { runOptions: _runOptions, ...restInput } = cloned;
  return keptRunOptionEntries.length > 0
    ? { ...restInput, runOptions: Object.fromEntries(keptRunOptionEntries) as ClientSubmitInput['runOptions'] }
    : restInput;
}

function sanitizePendingRecord(value: PendingSessionInput): PendingSessionInput {
  const baseDigest = value.intentDigest ?? inputIntentDigest(value.input);
  const persistedInput = stripEphemeralFromInput(value.input);
  const intentDigest = baseDigest !== inputIntentDigest(persistedInput) ? baseDigest : undefined;
  const { intentDigest: _prevDigest, ...rest } = value;
  return {
    ...rest,
    input: persistedInput,
    ...(intentDigest === undefined ? {} : { intentDigest }),
  };
}

function sanitizeWithdrawnRecord(value: WithdrawnSessionInput): WithdrawnSessionInput {
  const baseDigest = value.intentDigest ?? inputIntentDigest(value.input);
  const persistedInput = stripEphemeralFromInput(value.input);
  const intentDigest = baseDigest !== inputIntentDigest(persistedInput) ? baseDigest : undefined;
  const { intentDigest: _prevDigest, ...rest } = value;
  return {
    ...rest,
    input: persistedInput,
    ...(intentDigest === undefined ? {} : { intentDigest }),
  };
}

export function inputIntentDigest(input: ClientSubmitInput, executionKey?: string): string {
  // targetRunId, inputArtifacts, runOptions and skill are appended only when present
  // so inputs without them keep the digest formula that earlier Host builds
  // persisted in Run statuses.
  const normalizedRunOptions = normalizeDigestRunOptions(input.runOptions);
  const normalizedSkill = input.skill === undefined
    ? undefined
    : {
        target: normalizeSkillTarget(input.skill.target),
        evidence: input.skill.evidence,
      };
  return createHash('sha256').update(JSON.stringify([
    input.text, input.delivery ?? 'immediate',
    ...(input.targetRunId !== undefined ? [input.targetRunId] : []),
    ...(input.inputArtifacts !== undefined ? [input.inputArtifacts] : []),
    ...(normalizedRunOptions !== undefined ? [{ runOptions: normalizedRunOptions }] : []),
    ...(normalizedSkill !== undefined ? [{ skill: normalizedSkill }] : []),
    ...(executionKey !== undefined ? [executionKey] : []),
  ])).digest('hex');
}

/** Host admission bound; matches the REPL pending-input footer limit (packages/repl/src/ui/utils/pending-inputs.ts, a UI-internal constant not exported from that package). */
export const MAX_QUEUED_INPUTS = 5;
const MAX_QUEUE_PREVIEW_CHARS = 72;

function queuePreview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= MAX_QUEUE_PREVIEW_CHARS) return normalized;
  return `${normalized.slice(0, MAX_QUEUE_PREVIEW_CHARS - 3)}...`;
}

/** Existing MessageQueue holds pending bodies; consumed facts retain only identity. */
export class SessionInputQueue {
  private readonly queue = new MessageQueue();
  private readonly facts = new Map<string, QueuedInputFact>();
  private readonly withdrawals = new Map<string, WithdrawnSessionInput>();

  constructor(private readonly changed: (sessionId: string) => void,
    private readonly persist?: (sessionId: string, pending: readonly PendingSessionInput[], withdrawn: readonly WithdrawnSessionInput[]) => void) {}

  private restoring = false;

  private persistPending(sessionId: string, pending: readonly PendingSessionInput[],
    withdrawn = [...this.withdrawals.values()].filter(value => value.input.sessionId === sessionId)): void {
    if (!this.restoring) {
      this.persist?.(sessionId, pending.map(sanitizePendingRecord), withdrawn.map(sanitizeWithdrawnRecord));
    }
  }

  restoreWithdrawn(inputs: readonly WithdrawnSessionInput[]): void {
    for (const value of inputs) {
      if (value.intentDigest !== undefined && (typeof value.intentDigest !== 'string' || !value.intentDigest.trim() || value.intentDigest.length > 128)) {
        throw conflict('Malformed withdrawn intent digest.');
      }
      const key = this.key(value.input.sessionId, value.input.inputId);
      if (this.facts.has(key)) throw conflict('Withdrawn input conflicts with pending input.');
      const sanitized = sanitizeWithdrawnRecord(structuredClone(value));
      const baseDigest = value.intentDigest ?? inputIntentDigest(value.input);
      this.withdrawals.set(key, sanitized);
      this.facts.set(key, { sessionId: value.input.sessionId, inputId: value.input.inputId,
        baseDigest, persistedIntentDigest: sanitized.intentDigest,
        principalId: value.principalId, subject: value.subject, skill: false, state: 'withdrawn' });
    }
  }

  snapshot(sessionId: string): readonly PendingSessionInput[] {
    return this.ordered(sessionId).map(({ input, skill, principalId, explicitSkill, plainRunBoundary }) => {
      const fact = this.facts.get(this.key(sessionId, input.inputId));
      const error = fact?.admissionError;
      const persistedInput = stripEphemeralFromInput(input);
      const intentDigest = fact?.persistedIntentDigest
        ?? (fact && fact.baseDigest !== inputIntentDigest(persistedInput) ? fact.baseDigest : undefined);
      return { input: persistedInput, skill,
        ...(intentDigest === undefined ? {} : { intentDigest }),
        ...(fact?.requiredWorkMode === undefined ? {} : { requiredWorkMode: fact.requiredWorkMode }),
        ...(explicitSkill === undefined ? {} : { explicitSkill }),
        ...(plainRunBoundary === undefined ? {} : { plainRunBoundary }),
        ...(error === undefined ? {} : { admissionError: structuredClone(error) }),
        ...(principalId ? { principalId } : {}),
        ...(fact?.subject ? { subject: fact.subject } : {}) };
    });
  }

  validateRestore(inputs: readonly PendingSessionInput[]): void {
    const additions = new Map<string, Set<string>>();
    const intents = new Map<string, string>();
    for (const value of inputs) {
      if (value.requiredWorkMode !== undefined && value.requiredWorkMode !== 'agent') throw conflict('Malformed queued mode constraint.');
      if (value.intentDigest !== undefined && (typeof value.intentDigest !== 'string' || !value.intentDigest.trim()
        || value.intentDigest.length > 128)) throw conflict('Malformed queued intent digest.');
      if (value.explicitSkill !== undefined && value.explicitSkill !== null && (typeof value.explicitSkill !== 'string' || !value.explicitSkill.trim()
        || value.explicitSkill.length > 128)) throw conflict('Malformed queued Skill identity.');
      if (value.plainRunBoundary !== undefined && (value.plainRunBoundary !== true || value.skill !== true
        || value.explicitSkill !== null)) throw conflict('Malformed plain Run boundary.');
      const error = value.admissionError;
      if (error !== undefined && (error === null || typeof error !== 'object'
        || !['execution_binding_unavailable', 'execution_binding_rejected', 'execution_binding_changed', 'default_skill_unavailable', 'execution_mode_mismatch', 'ephemeral_context_unsupported', 'ephemeral_media_unsupported'].includes(error.code)
        || typeof error.message !== 'string' || error.message.length > 512)) throw conflict('Malformed queued admission error.');
      const key = this.key(value.input.sessionId, value.input.inputId);
      const valueDigest = value.intentDigest ?? inputIntentDigest(value.input);
      const intent = JSON.stringify([valueDigest, value.principalId, value.requiredWorkMode]);
      if (intents.has(key) && intents.get(key) !== intent) throw conflict('Input ID already belongs to a different intent.');
      intents.set(key, intent);
      const existing = this.facts.get(key);
      if (existing) {
        if (existing.requiredWorkMode !== value.requiredWorkMode || existing.principalId !== value.principalId
          || existing.baseDigest !== valueDigest) {
          throw conflict('Input ID already belongs to a different intent.');
        }
        continue;
      }
      const ids = additions.get(value.input.sessionId) ?? new Set<string>();
      ids.add(value.input.inputId);
      additions.set(value.input.sessionId, ids);
    }
    for (const [sessionId, ids] of additions) {
      if (this.list(sessionId).length + ids.size > MAX_QUEUED_INPUTS) throw conflict(`Queued follow-up limit reached (${MAX_QUEUED_INPUTS}).`);
    }
  }

  restore(inputs: readonly PendingSessionInput[], deferAuthorization = false): void {
    this.prepareRestore(inputs, deferAuthorization)();
  }

  /** Persist intent first; install process-local authority only after the Run claim commits. */
  prepareRestore(inputs: readonly PendingSessionInput[], deferAuthorization = false): () => void {
    this.validateRestore(inputs);
    for (const sessionId of new Set(inputs.map(value => value.input.sessionId))) {
      if (!deferAuthorization) this.persistPending(sessionId, [...this.snapshot(sessionId), ...inputs.filter(value => value.input.sessionId === sessionId && !this.facts.has(this.key(sessionId, value.input.inputId)))]);
    }
    return () => {
      this.restoring = true;
      try {
        for (const value of inputs) {
          const execution = currentProductExecution();
          const key = this.key(value.input.sessionId, value.input.inputId);
          if (this.facts.has(key)) {
            if (!deferAuthorization && value.admissionError === undefined && value.principalId === execution?.principalId) this.rebind(value.input);
            continue;
          }
          const awaitingBinding = deferAuthorization || value.admissionError !== undefined || value.principalId !== execution?.principalId;
          const sanitized = sanitizePendingRecord(value);
          this.enqueueWithExecution(sanitized.input, sanitized.skill, awaitingBinding ? undefined : execution, sanitized, awaitingBinding, sanitized.explicitSkill, sanitized.plainRunBoundary, sanitized.requiredWorkMode, sanitized.intentDigest ?? value.intentDigest);
          if (value.admissionError !== undefined) this.facts.get(key)!.admissionError = structuredClone(value.admissionError);
        }
      } finally {
        this.restoring = false;
      }
    };
  }

  private key(sessionId: string, inputId: string): string {
    return JSON.stringify([sessionId, inputId]);
  }

  read(sessionId: string, inputId: string): ClientInputAcceptance | undefined {
    const fact = this.facts.get(this.key(sessionId, inputId));
    if (!fact) return undefined;
    return { sessionId, inputId, state: fact.state, ...(fact.runId ? { runId: fact.runId } : {}),
      ...(fact.admissionError === undefined ? {} : { admissionError: structuredClone(fact.admissionError) }) };
  }

  find(input: ClientSubmitInput): ClientInputAcceptance | undefined {
    const fact = this.facts.get(this.key(input.sessionId, input.inputId));
    if (!fact) return undefined;
    if (fact.state === 'withdrawn') {
      this.assertWithdrawalOwner(fact, currentProductExecution());
      if (fact.baseDigest !== inputIntentDigest(input)) throw conflict('Input ID already belongs to a different intent.', { reason: 'request_id_reused' });
      return this.read(input.sessionId, input.inputId);
    }
    if (fact.awaitingBinding && fact.principalId !== currentProductExecution()?.principalId) throw conflict('Pending input requires its original principal to rebind.');
    const expectedExecutionKey = fact.awaitingBinding ? undefined : productExecutionIntentKey(currentProductExecution());
    if (fact.baseDigest !== inputIntentDigest(input) || fact.executionIntentKey !== expectedExecutionKey) {
      throw conflict('Input ID already belongs to a different intent.', { reason: 'request_id_reused' });
    }
    return this.read(input.sessionId, input.inputId);
  }

  /** Original submitter resubmits the same input ID with fresh authority. */
  rebind(input: ClientSubmitInput): ClientInputAcceptance | undefined {
    const fact = this.facts.get(this.key(input.sessionId, input.inputId));
    if (fact?.state === 'queued' && fact.messageId !== undefined && !fact.awaitingBinding
      && fact.execution?.bindingAvailable?.() === false) {
      if (fact.principalId !== currentProductExecution()?.principalId) throw conflict('Pending input requires its original principal to rebind.');
      // Validate against the old declaration before replacing only its expired connection.
      if (fact.baseDigest !== inputIntentDigest(input) || fact.executionIntentKey !== productExecutionIntentKey(fact.execution)) {
        throw conflict('Input ID already belongs to a different intent.', { reason: 'request_id_reused' });
      }
      fact.execution = currentProductExecution();
      fact.executionIntentKey = productExecutionIntentKey(fact.execution);
    }
    const found = this.find(input);
    if (fact?.awaitingBinding) {
      if (fact.admissionError !== undefined) this.persistPending(input.sessionId, this.snapshot(input.sessionId).map(value => {
        if (value.input.inputId !== input.inputId) return value;
        const { admissionError: _error, ...rest } = value;
        return rest;
      }));
      fact.execution = currentProductExecution();
      fact.executionIntentKey = productExecutionIntentKey(fact.execution);
      fact.awaitingBinding = false;
      delete fact.admissionError;
      this.changed(input.sessionId);
    }
    return found === undefined ? undefined : this.read(input.sessionId, input.inputId);
  }

  enqueue(input: ClientSubmitInput, skill: boolean, explicitSkill?: string): ClientInputAcceptance {
    const duplicate = this.find(input);
    if (duplicate) return duplicate;
    return this.enqueueWithExecution(input, skill, currentProductExecution(), currentProductExecution(), false, skill ? explicitSkill ?? null : undefined);
  }

  private enqueueWithExecution(input: ClientSubmitInput, skill: boolean, execution: ProductExecutionContext | undefined,
    requester: RuntimeRequester | undefined, awaitingBinding: boolean, explicitSkill?: string | null, plainRunBoundary?: true,
    requiredWorkMode = execution?.profile?.requiredWorkMode, restoredIntentDigest?: string): ClientInputAcceptance {
    if (this.queue.count({ agentId: input.sessionId, mode: 'prompt', maxPriority: 'user' }) >= MAX_QUEUED_INPUTS) {
      throw conflict(`Queued follow-up limit reached (${MAX_QUEUED_INPUTS}). Wait or withdraw an input.`);
    }
    const principalId = requester?.principalId;
    const subject = requester?.subject;
    const baseDigest = restoredIntentDigest ?? inputIntentDigest(input);
    const persistedInput = stripEphemeralFromInput(input);
    const persistedIntentDigest = baseDigest !== inputIntentDigest(persistedInput) ? baseDigest : undefined;
    this.persistPending(input.sessionId, [...this.snapshot(input.sessionId), { input: persistedInput, skill,
      ...(persistedIntentDigest === undefined ? {} : { intentDigest: persistedIntentDigest }),
      ...(requiredWorkMode === undefined ? {} : { requiredWorkMode }),
      ...(explicitSkill === undefined ? {} : { explicitSkill }),
      ...(plainRunBoundary === undefined ? {} : { plainRunBoundary }),
      ...(principalId ? { principalId } : {}),
      ...(subject ? { subject } : {}) }]);
    const messageId = this.queue.enqueue({
      agentId: input.sessionId, mode: 'prompt', priority: 'user', content: input.text,
      ...(input.inputArtifacts !== undefined ? { inputArtifacts: structuredClone(input.inputArtifacts) } : {}),
    });
    this.facts.set(this.key(input.sessionId, input.inputId), {
      sessionId: input.sessionId, inputId: input.inputId, baseDigest,
      ...(persistedIntentDigest === undefined ? {} : { persistedIntentDigest }),
      executionIntentKey: awaitingBinding ? undefined : productExecutionIntentKey(execution),
      messageId,
      delivery: input.delivery, targetRunId: input.targetRunId,
      ...(input.runOptions === undefined ? {} : { runOptions: structuredClone(input.runOptions) }),
      execution, principalId, subject, awaitingBinding, requiredWorkMode,
      explicitSkill,
      plainRunBoundary,
      skill, state: 'queued',
    });
    this.changed(input.sessionId);
    return this.read(input.sessionId, input.inputId)!;
  }

  /**
   * Identity for an input accepted outside the body queue (a steer input
   * lives in the target Run's interrupt record); keeps resubmission dedup.
   */
  recordAccepted(input: ClientSubmitInput, runId: string, state: ClientInputAcceptance['state']): ClientInputAcceptance {
    const duplicate = this.find(input);
    if (duplicate) return duplicate;
    this.facts.set(this.key(input.sessionId, input.inputId), {
      sessionId: input.sessionId, inputId: input.inputId, baseDigest: inputIntentDigest(input),
      executionIntentKey: productExecutionIntentKey(currentProductExecution()),
      principalId: currentProductExecution()?.principalId,
      subject: currentProductExecution()?.subject,
      skill: false, state, runId, steerInput: structuredClone(input),
    });
    this.changed(input.sessionId);
    return this.read(input.sessionId, input.inputId)!;
  }

  markSubmitted(sessionId: string, inputId: string): void {
    const fact = this.facts.get(this.key(sessionId, inputId));
    if (!fact || fact.state !== 'queued') return;
    fact.state = 'submitted';
    delete fact.steerInput;
    this.changed(sessionId);
  }

  /** A steer fact whose target Run settled before safe-point delivery. */
  markDropped(sessionId: string, inputId: string): void {
    const fact = this.facts.get(this.key(sessionId, inputId));
    if (!fact || fact.state !== 'queued' || fact.messageId !== undefined) return;
    fact.state = 'dropped';
    delete fact.steerInput;
    this.changed(sessionId);
  }

  list(sessionId: string): readonly ClientQueuedInput[] {
    return this.ordered(sessionId).map(({ input, enqueuedAt }) => ({
      inputId: input.inputId, text: queuePreview(input.text), enqueuedAt, delivery: input.delivery ?? 'immediate',
      ...(this.facts.get(this.key(sessionId, input.inputId))?.admissionError === undefined ? {} : {
        admissionError: structuredClone(this.facts.get(this.key(sessionId, input.inputId))!.admissionError),
      }),
    }));
  }

  deferToRunBoundary(sessionId: string, inputId: string): void {
    const fact = this.facts.get(this.key(sessionId, inputId));
    if (!fact || fact.state !== 'queued' || fact.skill) return;
    this.persistPending(sessionId, this.snapshot(sessionId).map(value => value.input.inputId === inputId ? { ...value, skill: true, explicitSkill: null, plainRunBoundary: true } : value));
    fact.skill = true;
    fact.explicitSkill = null;
    fact.plainRunBoundary = true;
    this.changed(sessionId);
  }

  block(sessionId: string, inputId: string, error: ClientInputAdmissionError): void {
    const fact = this.facts.get(this.key(sessionId, inputId));
    const queued = this.ordered(sessionId).find(value => value.input.inputId === inputId);
    if (!fact || !queued || fact.state !== 'queued') return;
    const admissionError = { code: error.code, message: error.message.slice(0, 512) };
    this.persistPending(sessionId, this.snapshot(sessionId).map(value => value.input.inputId === inputId ? { ...value, admissionError } : value));
    fact.admissionError = admissionError;
    fact.executionIntentKey = undefined;
    fact.awaitingBinding = true;
    this.changed(sessionId);
  }

  private ordered(sessionId: string): readonly { readonly input: ClientSubmitInput; readonly skill: boolean; readonly explicitSkill?: string | null; readonly plainRunBoundary?: true; readonly enqueuedAt: number; readonly execution?: ProductExecutionContext; readonly principalId?: string; readonly awaitingBinding?: boolean }[] {
    const queued = this.queue.peek({ agentId: sessionId, mode: 'prompt', maxPriority: 'user' });
    const factByMessageId = new Map<string, QueuedInputFact>();
    for (const fact of this.facts.values()) {
      if (fact.sessionId === sessionId && fact.state === 'queued' && fact.messageId !== undefined) {
        factByMessageId.set(fact.messageId, fact);
      }
    }
    return queued.map((message) => {
      const fact = factByMessageId.get(message.id);
      if (!fact) throw conflict('Queued input is no longer available.');
      return {
        input: { sessionId, inputId: fact.inputId, text: message.content,
          ...(fact.delivery !== undefined ? { delivery: fact.delivery } : {}),
          ...(fact.targetRunId !== undefined ? { targetRunId: fact.targetRunId } : {}),
          ...(fact.runOptions !== undefined ? { runOptions: fact.runOptions } : {}),
          ...(message.inputArtifacts !== undefined ? { inputArtifacts: message.inputArtifacts } : {}) },
        skill: fact.skill,
        explicitSkill: fact.explicitSkill,
        plainRunBoundary: fact.plainRunBoundary,
        execution: retainExecutionWorkMode(fact.execution, fact.requiredWorkMode),
        principalId: fact.principalId, awaitingBinding: fact.awaitingBinding,
        enqueuedAt: message.enqueuedAt,
      };
    });
  }

  /**
   * One drain unit: compatible plain texts merge; legacy `skill: true`
   * drains alone at a new Run boundary, and so does an input with Run options. `explicitSkill` distinguishes a
   * named method from a default/authority boundary; expansion happens at consumption.
   * Group candidates by declaration. Check live registrations at delivery so a
   * stale tail after a rebound head gets its admission error in this same pass.
   */
  batch(sessionId: string): readonly { readonly input: ClientSubmitInput; readonly enqueuedAt: number; readonly skill: boolean; readonly explicitSkill?: string | null; readonly plainRunBoundary?: true; readonly execution?: ProductExecutionContext }[] {
    const ordered = this.ordered(sessionId);
    const first = ordered[0];
    if (!first || first.awaitingBinding) return [];
    const end = first.skill || first.input.runOptions !== undefined ? 1 : ordered.findIndex((item, index) => index > 0
      && (item.skill || item.input.runOptions !== undefined || item.awaitingBinding || item.execution?.key !== first.execution?.key
        || item.execution?.profile?.requiredWorkMode !== first.execution?.profile?.requiredWorkMode
        || item.execution?.principalId !== first.execution?.principalId));
    return end === -1 ? ordered : ordered.slice(0, end);
  }

  submitBatch(sessionId: string, inputIds: readonly string[], runId: string): void {
    const facts = inputIds.map((inputId) => {
      const fact = this.facts.get(this.key(sessionId, inputId));
      if (!fact || fact.state !== 'queued' || fact.messageId === undefined) throw conflict('Queued input is no longer available.');
      return fact;
    });
    this.persistPending(sessionId, this.snapshot(sessionId).filter(value => !inputIds.includes(value.input.inputId)));
    for (const fact of facts) {
      this.queue.dequeue({ agentId: sessionId, mode: 'prompt', maxPriority: 'user', id: fact.messageId });
      fact.state = 'submitted';
      fact.runId = runId;
      delete fact.execution;
    }
    this.changed(sessionId);
  }

  /** Caller holds the same Session operation lock used by withdrawal. */
  async consumePlainBatch(sessionId: string, runId: string,
    persist: (inputs: readonly QueuedMessage[]) => Promise<void>, executionKey?: string, principalId?: string,
    authorize?: (input: ClientSubmitInput, execution: ProductExecutionContext) => Promise<boolean>): Promise<readonly QueuedMessage[]> {
    let batch = this.batch(sessionId);
    if (batch.length === 0 || batch[0]!.skill || batch[0]!.input.runOptions !== undefined
      || batch[0]!.execution?.principalId !== principalId) return [];
    if (!needsAuthorization(batch[0]!.execution) && productExecutionRunKey(batch[0]!.execution) !== executionKey) return [];
    let count = 0;
    for (const item of batch) {
      const { execution } = item;
      if (execution !== undefined && (needsAuthorization(execution) || execution.profile?.requiredWorkMode !== undefined)) {
        if (!authorize || !await authorize(item.input, execution)) break;
      } else if (productExecutionRunKey(execution) !== executionKey) break;
      count += 1;
    }
    batch = batch.slice(0, count);
    if (!batch.length) return [];
    const prompts: QueuedMessage[] = batch.map(({ input, enqueuedAt }) => ({
      id: `product:${this.facts.get(this.key(sessionId, input.inputId))!.messageId!}`,
      agentId: sessionId, inputId: input.inputId, content: input.text,
      priority: 'user', mode: 'prompt', enqueuedAt,
      ...(input.inputArtifacts ? { inputArtifacts: input.inputArtifacts } : {}),
    }));
    await persist(prompts);
    this.submitBatch(sessionId, batch.map(({ input }) => input.inputId), runId);
    return prompts;
  }

  /** The party that submitted an input may withdraw it from any of its client instances. */
  private assertWithdrawalOwner(original: RuntimeRequester, requester: RuntimeRequester | undefined): void {
    if (!sameRequester(original, requester)) throw Object.assign(new Error('Input withdrawal requires its original principal.'), { code: 'permission_denied' });
  }

  /** `releaseSteer` synchronously removes an undelivered steer input from its Run; false means delivery has begun. */
  withdraw(sessionId: string, inputId: string, requester: RuntimeRequester | undefined = currentProductExecution(),
    releaseSteer?: (runId: string) => boolean): ClientSubmitInput {
    const fact = this.facts.get(this.key(sessionId, inputId));
    if (fact) this.assertWithdrawalOwner(fact, requester);
    const previous = this.withdrawals.get(this.key(sessionId, inputId));
    if (previous) return structuredClone(previous.input);
    if (!fact || fact.state !== 'queued') throw conflict('Input has already been submitted or withdrawn.');
    if (fact.messageId === undefined) return this.withdrawSteer(fact, releaseSteer);
    const original = this.snapshot(sessionId).find(value => value.input.inputId === inputId);
    if (!original) throw conflict('Input is already being submitted.');
    const receipt: WithdrawnSessionInput = { input: structuredClone(original.input),
      ...(original.intentDigest === undefined ? {} : { intentDigest: original.intentDigest }),
      ...(fact.principalId === undefined ? {} : { principalId: fact.principalId }),
      ...(fact.subject === undefined ? {} : { subject: fact.subject }) };
    this.persistPending(sessionId, this.snapshot(sessionId).filter(value => value.input.inputId !== inputId),
      [...this.withdrawals.values()].filter(value => value.input.sessionId === sessionId).concat(receipt));
    const [message] = this.queue.dequeue({ agentId: sessionId, mode: 'prompt', maxPriority: 'user', id: fact.messageId });
    if (!message) throw conflict('Input is already being submitted.');
    fact.state = 'withdrawn';
    fact.executionIntentKey = undefined;
    this.withdrawals.set(this.key(sessionId, inputId), receipt);
    delete fact.execution;
    this.changed(sessionId);
    return structuredClone(receipt.input);
  }

  private withdrawSteer(fact: QueuedInputFact, release?: (runId: string) => boolean): ClientSubmitInput {
    const { sessionId, inputId, steerInput, runId } = fact;
    if (!steerInput || !runId) throw conflict('Input has already been submitted or withdrawn.');
    const receipt = sanitizeWithdrawnRecord({ input: structuredClone(steerInput),
      ...(fact.principalId === undefined ? {} : { principalId: fact.principalId }),
      ...(fact.subject === undefined ? {} : { subject: fact.subject }) });
    const receipts = [...this.withdrawals.values()].filter(value => value.input.sessionId === sessionId);
    // Commit the receipt first; roll it back if the Run has already started delivering
    // the input or could not record the release.
    this.persistPending(sessionId, this.snapshot(sessionId), [...receipts, receipt]);
    let released = false;
    try {
      released = release?.(runId) === true;
    } finally {
      if (!released) this.persistPending(sessionId, this.snapshot(sessionId), receipts);
    }
    if (!released) throw conflict('Input is already being delivered to its Run.');
    fact.state = 'withdrawn';
    fact.executionIntentKey = undefined;
    delete fact.steerInput;
    this.withdrawals.set(this.key(sessionId, inputId), receipt);
    this.changed(sessionId);
    return structuredClone(receipt.input);
  }

  referencedEphemeralBlobIds(sessionId: string): Set<string> {
    const ids = new Set<string>();
    for (const { input } of this.ordered(sessionId)) {
      for (const blobId of collectEphemeralBlobIds(input.runOptions?.prompt)) {
        ids.add(blobId);
      }
    }
    return ids;
  }

  releaseSession(sessionId: string): void {
    this.persistPending(sessionId, [], []);
    this.queue.dequeue({ agentId: sessionId, mode: 'prompt', maxPriority: 'user' });
    for (const [key, fact] of this.facts) if (fact.sessionId === sessionId) this.facts.delete(key);
    for (const [key, receipt] of this.withdrawals) if (receipt.input.sessionId === sessionId) this.withdrawals.delete(key);
    this.changed(sessionId);
  }

  clientSessions(principalId: string): readonly string[] {
    return [...new Set([...this.facts.values()].filter(fact => fact.state === 'queued' && fact.principalId === principalId).map(fact => fact.sessionId))];
  }

  withdrawClient(principalId: string, sessionId: string): Array<{ sessionId: string; inputId: string }> {
    const withdrawn: Array<{ sessionId: string; inputId: string }> = [];
    for (const fact of this.facts.values()) {
      // Steer inputs settle with their Run, which client cleanup stops separately.
      if (fact.sessionId !== sessionId || fact.state !== 'queued' || fact.principalId !== principalId
        || fact.messageId === undefined) continue;
      this.withdraw(fact.sessionId, fact.inputId, { principalId });
      withdrawn.push({ sessionId: fact.sessionId, inputId: fact.inputId });
    }
    return withdrawn;
  }

  close(): void {
    this.queue.clear();
    this.facts.clear();
    this.withdrawals.clear();
  }
}

function conflict(
  message: string,
  data?: Readonly<Record<string, unknown>>,
): Error & { readonly code: 'conflict'; readonly data?: Readonly<Record<string, unknown>> } {
  return Object.assign(
    new Error(message),
    { code: 'conflict' as const, ...(data !== undefined ? { data } : {}) },
  );
}
