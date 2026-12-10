import { createRuntimeConflictError, normalizeError } from './errors.js';
import type {
  PersistedRuntimeRunStatus,
  PersistedRuntimeRunStop,
  RuntimeEventBus,
  RuntimeIndependentActorRef,
  RuntimeInterruptInputRecord,
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeSessionStopRecord,
  RuntimeShellCleanupReference,
  RuntimeTerminalInput,
} from './internal-types.js';
import { MAX_RUNTIME_MEMORY_RUNS, RUNTIME_TIME_LIMIT_STOP_REASON } from './limits.js';
import { defaultRuntimeTerminalCode } from './run-failure.js';
import type {
  RuntimeContinuationStatus,
  RuntimeEventType,
  RuntimeInterruptInputStatus,
  RuntimeRunFilter,
  RuntimeRunPhase,
  RuntimeRunResult,
  RuntimeRunStatus,
  RuntimeRunStopReceipt,
  RuntimeRunStopStatus,
  RuntimeSessionCancelInput,
  RuntimeTerminalFact,
} from './types.js';
import { isRecord } from './validation.js';
import { actorQueueId, type AgentActorOwner, type AgentTurn, emitKodaXDiagnostic, getMessageQueue } from '@kodax-ai/agent';
import type { ClientSession, ClientSessionLastRun } from '@kodax-ai/coding/client-contract';
import type { SessionManager } from '@kodax-ai/host/headless';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export function isActiveRunPhase(phase: RuntimeRunPhase): boolean {
  return (
    phase === "running" ||
    phase === "waiting_agent" ||
    phase === "recovering" ||
    phase === "waiting_permission" ||
    phase === "waiting_user_input"
  );
}

export function removeQueuedRun(
  queueBySession: Map<string, string[]>,
  run: RuntimeRunRecord,
): void {
  const queue = queueBySession.get(run.sessionId);
  if (!queue) return;
  const next = queue.filter((runId) => runId !== run.runId);
  if (next.length === 0) {
    queueBySession.delete(run.sessionId);
  } else {
    queueBySession.set(run.sessionId, next);
  }
}

export function recordFromPersistedStatus(
  status: RuntimeRunStatus,
  ownedByRuntime: boolean,
  observedOwner?: AgentActorOwner,
  actor?: RuntimeIndependentActorRef,
): RuntimeRunRecord {
  return {
    ...(actor ? { independentActorRef: actor } : {}),
    ...(status.requiredWorkMode === undefined ? {} : { requiredWorkMode: status.requiredWorkMode }),
    ...(status.executionBinding === undefined ? {} : { executionBinding: structuredClone(status.executionBinding) }),
    ...(status.workMode !== undefined ? { workMode: status.workMode } : {}),
    ...(status.effectiveConfig !== undefined ? { effectiveConfig: structuredClone(status.effectiveConfig) } : {}),
    ...(status.contextRecovery !== undefined ? { contextRecovery: status.contextRecovery } : {}),
    // Kept so the input this Run answers is still recognised, and still saved, after a restart.
    ...(status.productInput !== undefined ? { productInput: status.productInput } : {}),
    runId: status.runId,
    sessionId: status.sessionId,
    ...(status.turnId !== undefined ? { turnId: status.turnId } : {}),
    phase: status.phase,
    ...(status.stage !== undefined ? { stage: status.stage } : {}),
    ...(status.stageChangedAt !== undefined
      ? { stageChangedAt: status.stageChangedAt }
      : {}),
    ...(status.activeSubtaskCount !== undefined
      ? { activeSubtaskCount: status.activeSubtaskCount }
      : {}),
    startedAt: status.startedAt,
    sessionOrder: status.sessionOrder ?? 0,
    ...(status.queuedAt !== undefined ? { queuedAt: status.queuedAt } : {}),
    ...(status.runningAt !== undefined ? { runningAt: status.runningAt } : {}),
    ...(status.endedAt !== undefined ? { endedAt: status.endedAt } : {}),
    provider: status.provider,
    ...(status.origin !== undefined ? { origin: status.origin } : {}),
    ...(status.model !== undefined ? { model: status.model } : {}),
    ...(status.reasoning !== undefined ? { reasoning: status.reasoning } : {}),
    ...(status.error !== undefined ? { error: status.error } : {}),
    ...(status.failureDetail !== undefined
      ? { failureDetail: status.failureDetail }
      : {}),
    ...(status.lifecycleError !== undefined
      ? { lifecycleError: status.lifecycleError }
      : {}),
    ...(status.terminal !== undefined ? { terminal: status.terminal } : {}),
    ...(status.answer !== undefined ? { answer: status.answer } : {}),
    ...(status.stop !== undefined ? { stop: status.stop } : {}),
    ...(status.continuation !== undefined
      ? {
          continuation: {
            inputId: status.continuation.inputId,
            afterRunId: status.continuation.afterRunId,
            delivery: status.continuation.delivery,
            contentPreview: status.continuation.contentPreview,
          },
        }
      : {}),
    interruptInputs: (status.interruptInputs ?? []).map((input) => ({
      ...input,
    })),
    interruptInputOpen: false,
    mode: status.mode ?? "coding",
    hadProviderCredential: false,
    result: Promise.resolve(resultFromStatus(status)),
    terminalEmitted: isTerminalRunPhase(status.phase),
    ownedByRuntime,
    ...(observedOwner !== undefined ? { observedOwner } : {}),
  };
}

export function hasBlockingShellCleanups(run: RuntimeRunRecord): boolean {
  return [...(run.shellCleanups?.values() ?? [])].some((entry) => entry.reference.deferred !== true);
}

export function isManagedRunShellReference(value: unknown, runId: string): value is RuntimeShellCleanupReference {
  return isRecord(value) && value.runtimeRunId === runId
    && typeof value.pid === "number" && Number.isSafeInteger(value.pid) && value.pid > 0
    && typeof value.registrationId === "string" && /^[0-9a-f-]{36}$/i.test(value.registrationId)
    && (value.deferred === undefined || value.deferred === true);
}

export function hasPersistedBlockingShellCleanups(entry: PersistedRuntimeRunStatus | undefined): boolean {
  return entry?.shellCleanups !== undefined
    && (!Array.isArray(entry.shellCleanups) || entry.shellCleanups.some((reference) =>
      !isManagedRunShellReference(reference, entry.status.runId) || reference.deferred !== true));
}

export function createRunId(): string {
  return `run_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export function createInputId(): string {
  return `input_${Date.now().toString(36)}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

export function runtimeInterruptInputStatus(
  input: RuntimeInterruptInputRecord,
): RuntimeInterruptInputStatus {
  return {
    inputId: input.inputId,
    afterRunId: input.afterRunId,
    delivery: input.delivery,
    state: input.state,
    contentPreview: input.contentPreview,
    queuedAt: input.queuedAt,
    ...(input.deliveredAt !== undefined
      ? { deliveredAt: input.deliveredAt }
      : {}),
    ...(input.entryId !== undefined ? { entryId: input.entryId } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
  };
}

/** Collapses a Run's final assistant reply to a clean <=160-char single-line preview. */
function summarizeLastRunReply(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const firstMeaningful = text
    .split(/\r?\n/)
    .map(line => line.replace(/^\s*(?:#{1,6}\s+|[-*•]\s+|\d+\.\s+|>\s*)/, '').trim())
    .find(line => line.length > 0 && !line.startsWith('```'));
  if (!firstMeaningful) return undefined;
  const collapsed = firstMeaningful
    .replace(/~~|[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return undefined;
  return collapsed.length <= 160 ? collapsed : `${collapsed.slice(0, 159).trimEnd()}…`;
}

/** The Session with how its newest ended Run ended, among the Runs this Host holds. */
export function withLastRun<Session extends ClientSession>(runs: Iterable<RuntimeRunRecord>, session: Session): Session {
  const { lastRun: _previous, ...rest } = session;
  let last: { readonly run: RuntimeRunRecord; readonly status: ClientSessionLastRun['status'] } | undefined;
  for (const run of runs) {
    const status = run.sessionId === session.id ? endedAs(run) : undefined;
    if (status === undefined) continue;
    const newer = last === undefined || run.sessionOrder > last.run.sessionOrder
      || (run.sessionOrder === last.run.sessionOrder && run.startedAt > last.run.startedAt);
    if (newer) last = { run, status };
  }
  if (last === undefined) return rest as Session;
  const { run, status } = last;
  // Read from the saved answer, so the summary is the same after a Host restart.
  const summary = summarizeLastRunReply(run.answer?.finalText);
  const lastRun: ClientSessionLastRun = {
    runId: run.runId,
    status,
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    ...(summary !== undefined ? { summary } : {}),
  };
  return { ...rest, lastRun } as Session;
}

/** How a Run ended; undefined while it may still go on. Matches the v2 Run outcome. */
function endedAs(run: RuntimeRunRecord): ClientSessionLastRun['status'] | undefined {
  if (run.terminal !== undefined) return run.terminal.kind;
  if (run.phase === "unknown") return "unknown";
  return isTerminalRunPhase(run.phase) ? run.phase as ClientSessionLastRun['status'] : undefined;
}

export function statusFromRecord(run: RuntimeRunRecord): RuntimeRunStatus {
  return {
    ...(run.productSession && !run.productExecutionKey ? { sideWakeWithHostDefaults: true as const } : {}),
    ...(run.requiredWorkMode === undefined ? {} : { requiredWorkMode: run.requiredWorkMode }),
    ...(run.executionBinding === undefined ? {} : { executionBinding: structuredClone(run.executionBinding) }),
    ...(run.workMode !== undefined ? { workMode: run.workMode } : {}),
    ...(run.effectiveConfig !== undefined ? { effectiveConfig: structuredClone(run.effectiveConfig) } : {}),
    ...(run.contextRecovery !== undefined ? { contextRecovery: run.contextRecovery } : {}),
    ...(run.productInput !== undefined ? { productInput: run.productInput } : {}),
    runId: run.runId,
    sessionId: run.sessionId,
    ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
    phase: run.phase,
    ...(run.stage !== undefined ? { stage: run.stage } : {}),
    ...(run.stageChangedAt !== undefined
      ? { stageChangedAt: run.stageChangedAt }
      : {}),
    ...(run.activeSubtaskCount !== undefined
      ? { activeSubtaskCount: run.activeSubtaskCount }
      : {}),
    startedAt: run.startedAt,
    acceptedAt: run.startedAt,
    sessionOrder: run.sessionOrder,
    ...(run.queuedAt !== undefined ? { queuedAt: run.queuedAt } : {}),
    ...(run.runningAt !== undefined ? { runningAt: run.runningAt } : {}),
    ...(run.runningAt !== undefined
      ? { executionStartedAt: run.runningAt }
      : {}),
    ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
    provider: run.provider,
    mode: run.mode,
    ...(run.origin !== undefined ? { origin: run.origin } : {}),
    ...(run.model !== undefined ? { model: run.model } : {}),
    ...(run.reasoning !== undefined ? { reasoning: run.reasoning } : {}),
    ...(run.error !== undefined ? { error: run.error } : {}),
    ...(run.failureDetail !== undefined
      ? { failureDetail: run.failureDetail }
      : {}),
    ...(run.lifecycleError !== undefined
      ? { lifecycleError: run.lifecycleError }
      : {}),
    ...(run.terminal !== undefined ? { terminal: run.terminal } : {}),
    ...(run.answer !== undefined ? { answer: run.answer } : {}),
    ...(run.stop !== undefined ? { stop: run.stop } : {}),
    ...(run.continuation !== undefined
      ? {
          continuation: {
            ...run.continuation,
            state: runtimeContinuationState(run.phase),
          },
        }
      : {}),
    ...(run.interruptInputs.length > 0
      ? {
          interruptInputs: run.interruptInputs.map(runtimeInterruptInputStatus),
        }
      : {}),
  };
}

function runtimeContinuationState(
  phase: RuntimeRunPhase,
): RuntimeContinuationStatus["state"] {
  if (phase === "queued") return "queued";
  return isTerminalRunPhase(phase) ? "terminal" : "delivered";
}

export function resultFromStatus(status: RuntimeRunStatus): RuntimeRunResult {
  return {
    runId: status.runId,
    sessionId: status.sessionId,
    phase: status.phase,
    ...(status.error !== undefined
      ? { error: createRuntimePublicError(status.error) }
      : {}),
    ...(status.failureDetail !== undefined
      ? { failureDetail: status.failureDetail }
      : {}),
    ...(status.terminal !== undefined ? { terminal: status.terminal } : {}),
    ...(status.stop !== undefined ? { stop: status.stop } : {}),
  };
}

export function createRuntimePublicError(message: string): Error {
  const error = new Error(message);
  error.stack = undefined;
  return error;
}

export function sessionStopConflict(message: string, denialSource: string): Error {
  return Object.assign(createRuntimeConflictError(message, 0), {
    denialSource, retryable: false, operation: "sessions.cancel",
    data: { denialSource, retryable: false, operation: "sessions.cancel" },
  });
}

export function assertSessionStopBinding(record: RuntimeSessionStopRecord, input: RuntimeSessionCancelInput): void {
  if (record.sessionId !== input.sessionId || record.expectedRunId !== input.expectedRunId
    || record.requestId !== input.requestId) {
    throw sessionStopConflict("Session Stop request identity cannot be rebound", "session_binding");
  }
}

export function readRuntimeSessionStopRecord(file: string): RuntimeSessionStopRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw sessionStopConflict("Session Stop control record contains invalid JSON", "control_record");
  }
  if (!isRecord(value) || value.version !== 1 || typeof value.sessionId !== "string"
    || typeof value.expectedRunId !== "string" || typeof value.requestId !== "string"
    || typeof value.frontier !== "number" || !Number.isSafeInteger(value.frontier) || value.frontier < 0
    || !Array.isArray(value.runIds) || !value.runIds.length
    || !value.runIds.every((id: unknown) => typeof id === "string") || !isRecord(value.identity)
    || (value.identity.surface !== undefined && typeof value.identity.surface !== "string")
    || (value.identity.profileId !== undefined && typeof value.identity.profileId !== "string")) {
    throw sessionStopConflict("Session Stop control record is invalid", "control_record");
  }
  return value as unknown as RuntimeSessionStopRecord;
}

/** A partially delivered durable Stop still owns every member of its fixed frontier. */
export function assertGenerationOutsideSessionStops(runtimeDir: string, sessionId: string, runIds: readonly string[]): void {
  const directory = path.join(runtimeDir, 'session-stops');
  let files: string[];
  try { files = fs.readdirSync(directory); }
  catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return;
    throw error;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const stop = readRuntimeSessionStopRecord(path.join(directory, file));
    if (stop?.sessionId === sessionId && runIds.some(runId => stop.runIds.includes(runId))) {
      throw sessionStopConflict('Generation recovery is blocked by a durable Session Stop.', 'session_stop');
    }
  }
}

export function runtimeRunStopReceipt(
  stop: PersistedRuntimeRunStop,
): RuntimeRunStopReceipt {
  const recorded = stop.status.stop;
  const outcome: RuntimeRunStopStatus["outcome"] = recorded?.outcome ?? (
    stop.status.phase === "completed"
      ? "completed"
      : stop.status.phase === "failed"
        ? "failed"
        : stop.status.phase === "cancelled"
          ? "cancelled"
          : stop.status.phase === "interrupted"
            ? "interrupted"
            : "unknown"
  );
  return {
    runId: stop.status.runId,
    sessionId: stop.status.sessionId,
    accepted: stop.accepted,
    state: recorded?.state ?? (
      isTerminalRunPhase(stop.status.phase) ? "confirmed" : "unknown"
    ),
    outcome,
    phase: stop.status.phase,
    revision: stop.revision,
  };
}

export function recentRunStatuses(
  statuses: readonly PersistedRuntimeRunStatus[],
): readonly PersistedRuntimeRunStatus[] {
  if (statuses.length <= MAX_RUNTIME_MEMORY_RUNS) return statuses;
  const active = statuses
    .filter((persisted) => !isTerminalRunPhase(persisted.status.phase))
    .sort((left, right) =>
      compareRunStatusRecency(left.status, right.status)
    )
    .slice(-MAX_RUNTIME_MEMORY_RUNS);
  const terminalBudget = MAX_RUNTIME_MEMORY_RUNS - active.length;
  const terminal = terminalBudget === 0
    ? []
    : statuses
        .filter((persisted) => isTerminalRunPhase(persisted.status.phase))
        .sort((left, right) =>
          compareRunStatusRecency(left.status, right.status)
        )
        .slice(-terminalBudget);
  return [...active, ...terminal];
}

export function boundedRuntimeRunStatuses(
  statuses: readonly RuntimeRunStatus[],
): readonly RuntimeRunStatus[] {
  if (statuses.length <= MAX_RUNTIME_MEMORY_RUNS) return statuses;
  const nonTerminal = statuses.filter(
    (status) => !isTerminalRunPhase(status.phase),
  );
  const terminalBudget = Math.max(
    0,
    MAX_RUNTIME_MEMORY_RUNS - nonTerminal.length,
  );
  const recentTerminal = terminalBudget === 0
    ? []
    : statuses
        .filter((status) => isTerminalRunPhase(status.phase))
        .sort(compareRunStatusRecency)
        .slice(-terminalBudget);
  return [...nonTerminal, ...recentTerminal];
}

export function canonicalRuntimeRunStatuses(
  statuses: readonly RuntimeRunStatus[],
): readonly RuntimeRunStatus[] {
  return [...statuses].sort((left, right) => {
    const byStart = (left.acceptedAt ?? left.startedAt).localeCompare(
      right.acceptedAt ?? right.startedAt,
    );
    if (byStart !== 0) return byStart;
    const bySession = left.sessionId.localeCompare(right.sessionId);
    if (bySession !== 0) return bySession;
    const bySessionOrder = (left.sessionOrder ?? 0) - (right.sessionOrder ?? 0);
    return bySessionOrder !== 0
      ? bySessionOrder
      : left.runId.localeCompare(right.runId);
  });
}

export function pruneTerminalRuns(runs: Map<string, RuntimeRunRecord>): void {
  if (runs.size <= MAX_RUNTIME_MEMORY_RUNS) return;
  const terminal = [...runs.values()]
    .filter((run) => isTerminalRunPhase(run.phase))
    .sort((left, right) =>
      compareRunStatusRecency(statusFromRecord(left), statusFromRecord(right)),
    );
  for (const run of terminal) {
    if (runs.size <= MAX_RUNTIME_MEMORY_RUNS) return;
    runs.delete(run.runId);
  }
}

export function compareRunStatusRecency(
  left: RuntimeRunStatus,
  right: RuntimeRunStatus,
): number {
  const leftTime = left.endedAt ?? left.startedAt;
  const rightTime = right.endedAt ?? right.startedAt;
  const byTime = leftTime.localeCompare(rightTime);
  return byTime !== 0 ? byTime : left.runId.localeCompare(right.runId);
}

function runMatchesFilter(
  run: RuntimeRunRecord,
  filter: RuntimeRunFilter | undefined,
): boolean {
  if (!filter) return true;
  if (filter.sessionId !== undefined && run.sessionId !== filter.sessionId)
    return false;
  if (filter.phase !== undefined) {
    const phases = Array.isArray(filter.phase) ? filter.phase : [filter.phase];
    if (!phases.includes(run.phase)) return false;
  }
  return true;
}

export function runStatusMatchesFilter(
  status: RuntimeRunStatus,
  filter: RuntimeRunFilter | undefined,
): boolean {
  if (!filter) return true;
  if (
    filter.sessionId !== undefined
    && status.sessionId !== filter.sessionId
  ) {
    return false;
  }
  if (filter.phase === undefined) return true;
  const phases = Array.isArray(filter.phase)
    ? filter.phase
    : [filter.phase];
  return phases.includes(status.phase);
}

export function authoritativeSessionRun(
  runs: readonly RuntimeRunStatus[],
): RuntimeRunStatus | undefined {
  return [...runs].sort((left, right) => {
    const leftPriority = runtimeSessionRunPriority(left.phase);
    const rightPriority = runtimeSessionRunPriority(right.phase);
    if (leftPriority !== rightPriority) return rightPriority - leftPriority;
    const leftOrder = left.sessionOrder ?? 0;
    const rightOrder = right.sessionOrder ?? 0;
    if (leftOrder !== rightOrder) return rightOrder - leftOrder;
    return compareRunStatusRecency(right, left);
  })[0];
}

function runtimeSessionRunPriority(phase: RuntimeRunPhase): number {
  if (phase === "unknown") return 4;
  if (isActiveRunPhase(phase)) return 3;
  if (phase === "queued") return 2;
  return 1;
}

export function assertRuntimeOwnsRun(
  run: RuntimeRunRecord,
  owner: AgentActorOwner,
): void {
  if (run.ownedByRuntime || isTerminalRunPhase(run.phase)) return;
  throw createRuntimeConflictError(
    `Run ${run.runId} is owned by another live Runtime; ${owner.runtimeId} may observe but not mutate it.`,
    run.sessionOrder,
  );
}

export function runtimeSessionActiveRunOwner(
  sessionId: string,
  runs: ReadonlyMap<string, RuntimeRunRecord>,
  persistence: RuntimePersistence,
): "local" | "foreign" | undefined {
  const localActive = [...runs.values()].some(
    (run) =>
      run.sessionId === sessionId
      && run.ownedByRuntime
      && (
        run.phase === "queued"
        || isActiveRunPhase(run.phase)
        || run.phase === "unknown"
        // A Run that ended without Actor repair still fences its Session.
        || (
          run.actorDurabilityFailure !== undefined
          && run.actorSession?.health().state === "unknown"
        )
        || (
          run.start !== undefined
          && run.settlementFinished !== true
        )
      ),
  );
  if (localActive) return "local";
  const foreignActive = persistence.loadRunStatuses().some(
    ({ status }) =>
      status.sessionId === sessionId
      && (
        status.phase === "queued"
        || isActiveRunPhase(status.phase)
        || status.phase === "unknown"
      ),
  );
  return foreignActive ? "foreign" : undefined;
}

export async function reconcileIndependentActorRun(
  persisted: PersistedRuntimeRunStatus,
  manager: SessionManager,
  persistence: RuntimePersistence,
  bus: RuntimeEventBus,
): Promise<PersistedRuntimeRunStatus | undefined> {
  const binding = persisted.actor;
  if (!binding) return undefined;
  const unconfirmed = (message: string): PersistedRuntimeRunStatus => ({
    ...persisted,
    status: { ...persisted.status, phase: 'unknown', stage: 'unknown', terminal: undefined, endedAt: undefined,
      error: message, lifecycleError: { code: 'actor_settlement_not_persisted', message, retryable: false } },
  });
  try {
    const snapshot = await manager.storage.readActorSnapshot(persisted.status.sessionId);
    const turn = snapshot?.turns.find(value => value.actorPath === binding.actorPath
      && value.turnId === binding.turnId && value.createdAt === binding.createdAt);
    if (!turn) return unconfirmed('Independent Actor terminal identity is unavailable.');
    if (turn.state === 'accepted' || turn.state === 'running') return undefined;
    if (hasPersistedBlockingShellCleanups(persisted)) return unconfirmed('shell_cleanup_unconfirmed');
    const record = recordFromPersistedStatus(persisted.status, false, persisted.owner, binding);
    projectIndependentActorTerminal(bus, persistence, record, turn, persisted);
    return persistence.loadRunStatus(persisted.status.runId)
      ?? unconfirmed('Independent Actor Run settlement could not be read back.');
  } catch (error: unknown) {
    emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
      message: `Could not reconcile independent Actor Run ${persisted.status.runId}.`, detail: normalizeError(error) });
    try {
      const current = persistence.loadRunStatus(persisted.status.runId);
      if (current && isTerminalRunPhase(current.status.phase)) return current;
    } catch (readbackError: unknown) {
      emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
        message: `Could not read back independent Actor Run ${persisted.status.runId}.`, detail: normalizeError(readbackError) });
    }
    return unconfirmed('Independent Actor Run settlement is unconfirmed.');
  }
}

export function projectIndependentActorTerminal(
  bus: RuntimeEventBus,
  persistence: RuntimePersistence,
  run: RuntimeRunRecord,
  turn: AgentTurn,
  expected: PersistedRuntimeRunStatus,
): void {
  const binding = expected.actor;
  if (!binding || turn.actorPath !== binding.actorPath || turn.turnId !== binding.turnId
    || turn.createdAt !== binding.createdAt || turn.state === 'accepted' || turn.state === 'running') {
    throw createRuntimeConflictError('Independent Actor terminal identity changed.', expected.revision);
  }
  const phase = turn.state === 'completed' ? 'completed'
    : turn.state === 'failed' ? 'failed' : run.stop ? 'cancelled' : 'interrupted';
  if (phase === 'completed') {
    delete run.error;
  } else {
    run.error = run.failureDetail?.safeMessage ?? (turn.terminationReason === 'iteration_limit'
      ? 'Actor reached its execution iteration limit.'
      : phase === 'failed' ? 'Actor execution failed.'
        : phase === 'cancelled' ? 'Actor execution was cancelled.' : 'Actor execution was interrupted.');
  }
  markRunTerminal(bus, persistence, run, phase, {
    code: phase === 'completed' ? 'completed' : phase === 'failed' ? 'run_failed' : phase,
    effectOutcome: 'unknown', message: run.error ?? phase,
    ...(phase !== 'completed' && run.failureDetail ? { failureKind: run.failureDetail.failureKind } : {}),
  }, expected);
}

export function markRunTerminal(
  bus: RuntimeEventBus,
  persistence: RuntimePersistence,
  run: RuntimeRunRecord,
  phase: RuntimeRunPhase,
  terminal?: RuntimeTerminalInput,
  expected?: PersistedRuntimeRunStatus,
): void {
  if (run.terminalEmitted) return;
  delete run.actorHealthBaseState;
  if (hasBlockingShellCleanups(run)) {
    run.phase = "unknown";
    run.stage = "unknown";
    run.error = "shell_cleanup_unconfirmed";
    saveRunStatusSafely(bus, persistence, run, statusFromRecord(run), expected);
    return;
  }
  // Restored if the terminal save fails, so the in-memory Run keeps matching
  // its durable status instead of looking terminal to close and Stop retries.
  const unsaved = {
    phase: run.phase,
    stage: run.stage,
    stageChangedAt: run.stageChangedAt,
    activeSubtaskCount: run.activeSubtaskCount,
    endedAt: run.endedAt,
    stop: run.stop,
    error: run.error,
    lifecycleError: run.lifecycleError,
    terminal: run.terminal,
    answer: run.answer,
  };
  delete run.lifecycleError;
  if (run.error === "stop_outcome_unconfirmed" || run.error === "shell_cleanup_unconfirmed") delete run.error;
  run.interruptInputOpen = false;
  terminalizeQueuedInterruptInputs(run, run.onInterruptInputDropped);
  run.phase = phase;
  if (phase === "completed") delete run.failureDetail;
  const endedAt = new Date().toISOString();
  const cleanupDeferred = (run.shellCleanups?.size ?? 0) > 0;
  run.trustedTextApprovals?.clear();
  run.stage = "terminal";
  run.stageChangedAt = endedAt;
  run.activeSubtaskCount = 0;
  run.endedAt = endedAt;
  if (run.stop !== undefined && !cleanupDeferred) {
    run.stop = {
      ...run.stop,
      state: "confirmed",
      outcome:
        phase === "completed"
          ? "completed"
          : phase === "failed"
            ? "failed"
            : phase === "interrupted"
              ? "interrupted"
              : "cancelled",
      resolvedAt: endedAt,
    };
  }
  const kind: RuntimeTerminalFact["kind"] =
    phase === "completed"
      ? "completed"
      : phase === "cancelled"
        ? "cancelled"
        : phase === "interrupted"
          ? "interrupted"
          : "failed";
  const stopCode = terminal?.code ?? defaultRuntimeTerminalCode(kind);
  // A Run the Host stopped at its time limit says so, whichever path ended it.
  const timeLimit = run.stop?.reason === RUNTIME_TIME_LIMIT_STOP_REASON
    && (stopCode === "interrupted" || stopCode === "cancelled");
  const message = timeLimit ? RUNTIME_TIME_LIMIT_STOP_REASON : terminal?.message;
  run.terminal = {
    revision: 1,
    kind,
    code: timeLimit ? "time_limit" : stopCode,
    effectOutcome:
      cleanupDeferred ? "unknown" : terminal?.effectOutcome ?? (kind === "interrupted" ? "unknown" : "known"),
    ...(message !== undefined ? { message } : {}),
    ...(terminal?.failureKind !== undefined
      ? { failureKind: terminal.failureKind }
      : {}),
  };
  run.answer = terminal?.answer;
  const type: RuntimeEventType =
    phase === "completed"
      ? "run.completed"
      : phase === "cancelled"
        ? "run.cancelled"
        : phase === "interrupted"
          ? "run.interrupted"
          : "run.failed";
  const proposed = statusFromRecord(run);
  let authoritative = saveRunStatusSafely(bus, persistence, run, proposed, expected);
  if (authoritative === undefined) {
    // A status write can fail after an earlier unknown Stop was durably
    // recorded. Re-read and retry once so a transient atomic-replace failure
    // cannot regress the stronger local executor terminal fact.
    authoritative = saveRunStatusSafely(bus, persistence, run, proposed, expected);
  }
  const statusPersisted = authoritative !== undefined;
  if (authoritative === undefined) {
    run.terminalEmitted = false;
    Object.assign(run, unsaved);
    throw new Error(`Failed to persist terminal Runtime run: ${run.runId}`);
  }
  if (
    authoritative !== undefined
    && authoritative !== proposed
    && !isDeepStrictEqual(authoritative, proposed)
  ) {
    applyAuthoritativeRunStatus(run, authoritative);
    return;
  }
  run.terminalEmitted = true;
  try {
    bus.emit(type, statusFromRecord(run), {
      sessionId: run.sessionId,
      runId: run.runId,
      ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
    });
  } catch (error: unknown) {
    if (!statusPersisted) run.terminalEmitted = false;
    throw error;
  }
}

export function terminalizeQueuedInterruptInputs(
  run: RuntimeRunRecord,
  onDropped?: (inputId: string) => void,
): void {
  for (const input of run.interruptInputs) {
    if (input.state !== "queued") continue;
    if (input.queueMessageId !== undefined) {
      getMessageQueue().dequeue({
        agentId: actorQueueId(run.sessionId, "/root"),
        maxPriority: "user",
        mode: "prompt",
        id: input.queueMessageId,
      });
      delete input.queueMessageId;
    }
    input.state = "terminal";
    onDropped?.(input.inputId);
  }
}

export function saveRunStatusSafely(
  bus: RuntimeEventBus,
  persistence: RuntimePersistence,
  run: RuntimeRunRecord | undefined,
  status: RuntimeRunStatus,
  expected?: PersistedRuntimeRunStatus,
): RuntimeRunStatus | undefined {
  try {
    return persistence.saveRunStatus(status, run?.independentActorRef, expected);
  } catch (error: unknown) {
    const turnId = run?.turnId ?? status.turnId;
    bus.emit(
      "runtime.warning",
      {
        message: `Failed to save runtime run status for ${status.runId}: ${normalizeError(error).message}`,
        runId: status.runId,
        phase: status.phase,
      },
      {
        sessionId: status.sessionId,
        runId: status.runId,
        ...(turnId !== undefined ? { turnId } : {}),
      },
    );
    return undefined;
  }
}

export function applyAuthoritativeRunStatus(
  run: RuntimeRunRecord,
  status: RuntimeRunStatus,
): void {
  run.phase = status.phase;
  run.stage = status.stage;
  run.stageChangedAt = status.stageChangedAt;
  run.activeSubtaskCount = status.activeSubtaskCount;
  run.provider = status.provider;
  run.queuedAt = status.queuedAt;
  run.runningAt = status.runningAt;
  run.endedAt = status.endedAt;
  run.model = status.model;
  run.reasoning = status.reasoning;
  run.error = status.error;
  run.failureDetail = status.failureDetail;
  run.lifecycleError = status.lifecycleError;
  run.terminal = status.terminal;
  run.answer = status.answer;
  run.stop = status.stop;
  run.terminalEmitted = isTerminalRunPhase(status.phase);
  run.interruptInputOpen = false;
}

export function isTerminalRunPhase(phase: RuntimeRunPhase): boolean {
  return (
    phase === "completed" ||
    phase === "failed" ||
    phase === "cancelled" ||
    phase === "interrupted"
  );
}
