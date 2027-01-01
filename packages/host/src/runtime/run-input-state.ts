import { deriveInterruptedRunEvidence, selectInterruptedRunCandidates } from '../runtime-interrupted-run-recovery.js';
import { SessionInputQueue } from '../session-input-queue.js';
import { scheduleFiredText, SessionSchedules } from '../session-schedules.js';
import { SessionWakeInbox } from '../session-wake.js';
import type { RuntimeAutoModeGuardrailCacheEntry, RuntimeRunRecord } from './internal-types.js';
import { statusFromRecord } from './run-state.js';
import { createRuntimeSessionOperationGate } from './session-operations.js';
import type { RuntimeSessionWakeService } from './types.js';
import { emitKodaXDiagnostic, getMessageQueue } from '@kodax-ai/agent';
import { type AutoModeSharedState, type KodaXInterruptedRunEvidence } from '@kodax-ai/coding';
import type { ClientToolExecutionFact } from '@kodax-ai/coding/client-contract';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunSessionWakes } from './run-session-wakes.js';
import { messageConsumesInput } from './consumed-input.js';

const EXECUTION_FACT_PAGE_LIMIT = 500;
const MAX_EXECUTION_FACT_PAGES = 100;

interface InputStateDependencies {
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly wakes: ReturnType<typeof createRunSessionWakes>;
}

export async function createRunInputState(deps: Pick<RuntimeRunServiceDeps,
  'activeCompactions' | 'executionFacts' | 'isClosed' | 'persistence' | 'runs' | 'sessionManager' | 'sessionViews'
>, owners: InputStateDependencies) {

  const readAllRecoveredToolFacts = async (sessionId: string): Promise<ClientToolExecutionFact[]> => {
    const readPages = async (): Promise<ClientToolExecutionFact[]> => {
      const facts: ClientToolExecutionFact[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < MAX_EXECUTION_FACT_PAGES; pageIndex += 1) {
        const page = await deps.executionFacts.service.readTools(sessionId, {
          limit: EXECUTION_FACT_PAGE_LIMIT,
          ...(cursor !== undefined ? { cursor } : {}),
        });
        facts.push(...page.items);
        if (!page.nextCursor || page.nextCursor === cursor) return facts;
        cursor = page.nextCursor;
      }
      emitKodaXDiagnostic({
        source: 'host:run-input-state',
        level: 'warn',
        message: 'Execution-facts recovery pagination reached MAX_EXECUTION_FACT_PAGES before exhausting all pages.',
        detail: { sessionId, maxPages: MAX_EXECUTION_FACT_PAGES, loadedFacts: facts.length, nextCursor: cursor },
      });
      return facts;
    };
    try {
      return await readPages();
    } catch (error: unknown) {
      const conflict = error !== null && typeof error === 'object' && 'code' in error && error.code === 'conflict';
      if (conflict) return await readPages();
      throw error;
    }
  };

  // The existing Session writer owns checkpoints; fresh reads retire evidence
  // once canonical history takes ownership. No event replay or recovery cache.
  const collectInterruptedRunEvidence = async (record: RuntimeRunRecord): Promise<KodaXInterruptedRunEvidence[]> => {
    await deps.sessionViews.flush(record.sessionId);
    const data = await deps.sessionManager.storage.load(record.sessionId);
    if (!data) throw new Error('Session unavailable while reading interrupted-run recovery facts.');
    const persisted = selectInterruptedRunCandidates([...deps.runs.values()].map(statusFromRecord), record)
      .flatMap(candidate => deps.persistence.loadRunStatus(candidate.runId) ?? []);
    const candidates = new Map((await Promise.all(persisted.map(entry => owners.ownership.observePersistedRun(entry, deps.runs.get(entry.status.runId)))))
      .map(status => [status.runId, status]));
    for (const run of deps.runs.values()) if (run.sessionId === record.sessionId && run.ownedByRuntime) candidates.set(run.runId, statusFromRecord(run));
    const selected = selectInterruptedRunCandidates(candidates.values(), record);
    if (selected.length === 0) return [];
    const toolFacts = await readAllRecoveredToolFacts(record.sessionId);
    return selected.flatMap(candidate =>
      deriveInterruptedRunEvidence(data, candidate, toolFacts) ?? []);
  };
  const activeRunBySession = new Map<string, string>();
  // Descendants may report after their parent Run ends. Only a later active root writes these totals.
  const pendingGoalUsageBySession = new Map<string, Map<string, number>>();
  // FEATURE_298 T31 — runs and queued inputs reject while the Session's
  // manual compaction holds occupancy, so no writer interleaves with the
  // compaction's whole-lineage commit.
  const assertSessionNotCompacting = (sessionId: string): void => {
    deps.persistence.assertPendingInputsReadable(sessionId);
    if (!deps.activeCompactions.has(sessionId)) return;
    const error = new Error(
      `Session compaction is in progress and cannot admit new work: ${sessionId}`,
    );
    Object.defineProperty(error, "code", {
      configurable: true,
      enumerable: true,
      value: "conflict",
    });
    throw error;
  };
  const productQueue = new SessionInputQueue((sessionId) => deps.sessionViews.changed(sessionId), (sessionId, pending, withdrawn) => {
    deps.persistence.savePendingInputs(sessionId, pending, withdrawn);
  });
  // Only canonical input IDs prove consumption; credentials are always rebound by the original submitter.
  const persistedInputState = deps.persistence.loadInputState();
  const persistedInputs = persistedInputState.pending;
  for (const sessionId of new Set(persistedInputs.map(value => value.input.sessionId))) {
    const saved = await deps.sessionManager.storage.load(sessionId);
    const pending = persistedInputs.filter(value => value.input.sessionId === sessionId
      && !saved?.messages.some(message => messageConsumesInput(message, value.input.inputId)));
    productQueue.restore(pending, true);
  }
  productQueue.restoreWithdrawn(persistedInputState.withdrawn);
  const wakeInbox = new SessionWakeInbox((sessionId, state) => deps.persistence.saveWakes(sessionId, state),
    sessionId => deps.sessionViews.changed(sessionId));
  for (const [sessionId, state] of deps.persistence.loadWakes()) {
    const saved = await deps.sessionManager.storage.load(sessionId);
    wakeInbox.restore(sessionId, state);
    if (!saved) { wakeInbox.release(sessionId); continue; }
    // A turn saved its notice before the Host stopped and could record the delivery.
    const consumed = state.wakes.filter(wake => saved.messages.some(message => messageConsumesInput(message, wake.id)));
    if (consumed.length > 0) wakeInbox.delivered(sessionId, consumed.map(wake => wake.id), false);
  }
  // A schedule that comes due wakes its Session; a firing's id names its due time, so it is delivered once.
  const sessionSchedules = new SessionSchedules({
    persist: (sessionId, schedules) => deps.persistence.saveSchedules(sessionId, schedules),
    fire: (sessionId, schedule) => {
      if (deps.isClosed()) return;
      wakeInbox.add(sessionId, { id: `schedule:${schedule.id}:${schedule.next}`, source: 'schedule',
        text: scheduleFiredText(schedule), createdAt: Date.now(), ...(schedule.requester ? { requester: schedule.requester } : {}) });
      owners.wakes.wakeSessionSoon(sessionId);
    },
  });
  for (const [sessionId, schedules] of deps.persistence.loadSchedules()) {
    if (await deps.sessionManager.storage.load(sessionId)) sessionSchedules.restore(sessionId, schedules);
    else deps.persistence.saveSchedules(sessionId, []);
  }
  let wakeExecution: Parameters<RuntimeSessionWakeService['useExecution']>[0] | undefined;
  const releaseRootMailWatch = getMessageQueue().subscribe(event => {
    const agentId = event.kind === 'enqueued' ? event.message.agentId : undefined;
    if (agentId === undefined || !agentId.startsWith('actor:') || !agentId.endsWith(':/root')) return;
    // After the producer's tick: a Run starting in the same tick reads the mail itself.
    queueMicrotask(() => owners.wakes.moveRootMailToWakes(agentId.slice('actor:'.length, -':/root'.length)));
  });
  const activeQueueRouteReleaseByRun = new Map<string, () => void>();
  const autoModeGuardrails = new Map<
    string,
    Map<string, RuntimeAutoModeGuardrailCacheEntry>
  >();
  const autoModeStates = new Map<string, AutoModeSharedState>();
  const queueBySession = new Map<string, string[]>();
  const sessionStopGate = createRuntimeSessionOperationGate();
  const stoppingSessions = new Map<string, Set<string>>();
  let ephemeralBlobRemover: ((sessionId: string, blobId: string) => Promise<boolean>) | undefined;
  const isEphemeralBlobReferenced = (sessionId: string, blobId: string): boolean => {
    const activeRunId = activeRunBySession.get(sessionId);
    if (activeRunId !== undefined && deps.runs.get(activeRunId)?.ephemeralBlobIds?.includes(blobId) === true) {
      return true;
    }
    return productQueue.referencedEphemeralBlobIds(sessionId).has(blobId);
  };
  const setEphemeralBlobRemover = (
    remover: (sessionId: string, blobId: string) => Promise<boolean>,
  ): void => {
    ephemeralBlobRemover = remover;
  };
  const releaseUnusedEphemeralBlobs = (
    sessionId: string,
    candidateBlobIds: readonly string[] | undefined,
  ): void => {
    if (!ephemeralBlobRemover || !candidateBlobIds || candidateBlobIds.length === 0) return;
    const remove = ephemeralBlobRemover;
    for (const blobId of new Set(candidateBlobIds)) {
      if (isEphemeralBlobReferenced(sessionId, blobId)) continue;
      void remove(sessionId, blobId).catch((error: unknown) => {
        const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
          ? error.code : undefined;
        const errorName = error instanceof Error ? error.name : typeof error;
        emitKodaXDiagnostic({
          source: 'runtime.ephemeral-blobs',
          level: 'warn',
          message: 'Immediate ephemeral blob cleanup failed; deferred to scheduled sweep.',
          detail: {
            operation: 'remove_ephemeral',
            sessionId,
            ...(code !== undefined ? { code } : {}),
            errorName,
          },
        });
      });
    }
  };
  return {
    autoModeStates,
    autoModeGuardrails,
    activeRunBySession,
    activeQueueRouteReleaseByRun,
    productQueue,
    queueBySession,
    stoppingSessions,
    collectInterruptedRunEvidence,
    assertSessionNotCompacting,
    pendingGoalUsageBySession,
    wakeInbox,
    get wakeExecution() { return wakeExecution; },
    set wakeExecution(value: typeof wakeExecution) { wakeExecution = value; },
    sessionSchedules,
    sessionStopGate,
    releaseRootMailWatch,
    isEphemeralBlobReferenced,
    setEphemeralBlobRemover,
    releaseUnusedEphemeralBlobs,
  };
}
