import { createRuntimeConflictError } from './errors.js';
import type { RuntimeInterruptInputRecord, RuntimeRunRecord } from './internal-types.js';
import { applyAuthoritativeRunStatus, saveRunStatusSafely, statusFromRecord } from './run-state.js';
import type { RuntimeDeliveredInterruptInput } from './types.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunLaunch } from './run-launch.js';
import type { createRunTerminalResult } from './run-terminal-result.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunInputState } from './run-input-state.js';

interface QueueDependencies {
  readonly launch: ReturnType<typeof createRunLaunch>;
  readonly terminal: ReturnType<typeof createRunTerminalResult>;
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
}

export function createRunQueue(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'persistence' | 'runs'
>, owners: QueueDependencies) {
  const { launchRecord } = owners.launch;
  const { applyRunFailureFact, captureRunFailureFact } = owners.terminal;
  const { awaitActorFinalization, unknownActorSettlementResult } = owners.actors;
  const { finishRun, finishRunSettlementFailure, finishUnconfirmedRun } = owners.settlement;
  const { activeRunBySession, productQueue, queueBySession, stoppingSessions } = owners.inputState;

  const startRecord = async (
    record: RuntimeRunRecord,
  ): Promise<{ readonly error: unknown } | undefined> => {
    try {
      await launchRecord(record);
      return undefined;
    } catch (error) {
      const failure = captureRunFailureFact(record, error);
      record.capturedExecutorFailure = failure;
      void awaitActorFinalization(record)
        .then((actorHealth) => {
          if (actorHealth.state === "unknown") {
            record.unconfirmedFailure = failure;
            finishUnconfirmedRun(record, unknownActorSettlementResult(record));
            return;
          }
          finishRun(record, applyRunFailureFact(record, failure));
        })
        .catch((settlementError: unknown) => {
          finishRunSettlementFailure(record, settlementError);
        });
      return { error };
    }
  };

  const drainNext = (sessionId: string): void => {
    if (stoppingSessions.has(sessionId)) return;
    const queue = queueBySession.get(sessionId);
    if (!queue || queue.length === 0 || activeRunBySession.has(sessionId))
      return;
    const nextRunId = queue.shift();
    if (queue.length === 0) queueBySession.delete(sessionId);
    if (!nextRunId) return;
    const next = deps.runs.get(nextRunId);
    if (!next || next.phase !== "queued") {
      drainNext(sessionId);
      return;
    }
    void startRecord(next);
  };

  const enqueue = async (record: RuntimeRunRecord): Promise<void> => {
    const status = statusFromRecord(record);
    const authoritative = await deps.persistence.admitRunStatus(
      status,
      record.independentActorRef,
      () => {
        deps.runs.set(record.runId, record);
      },
    );
    if (authoritative !== status) {
      applyAuthoritativeRunStatus(record, authoritative);
      throw createRuntimeConflictError(
        `Runtime run already exists: ${record.runId}`,
        record.sessionOrder,
      );
    }
    deps.runs.set(record.runId, record);
    if (record.productBatch) {
      const batch = record.productBatch;
      record.productBatch = undefined;
      productQueue.submitBatch(record.sessionId, batch, record.runId);
    }
    const queue = queueBySession.get(record.sessionId) ?? [];
    queue.push(record.runId);
    queueBySession.set(record.sessionId, queue);
    deps.bus.emit("run.queued", status, {
      sessionId: record.sessionId,
      runId: record.runId,
    });
    // The predecessor may finish while admission awaits storage or settings.
    drainNext(record.sessionId);
  };

  const progress = new WeakMap<RuntimeRunRecord, ReturnType<typeof statusFromRecord>>();
  const publishProgress = (record: RuntimeRunRecord): void => {
    const status = statusFromRecord(record);
    const pending = progress.has(record);
    progress.set(record, status);
    const { sessionId, runId } = record;
    const meta = { sessionId, runId, ...(record.turnId ? { turnId: record.turnId } : {}) };
    deps.bus.emit('run.updated', status, meta);
    if (pending) return;
    void (async () => {
      while (!record.terminalEmitted && !record.stop) {
        const latest = progress.get(record)!;
        try { await deps.persistence.saveRunProgress(latest); }
        catch (error) {
          deps.bus.emit('runtime.warning', { message: 'Run progress persistence failed: ' + String(error),
            runId, phase: latest.phase }, meta);
        }
        if (latest === progress.get(record)) break;
      }
      progress.delete(record);
    })();
  };

  const publishRunUpdate = (record: RuntimeRunRecord): boolean => {
    const status = statusFromRecord(record);
    const authoritative = saveRunStatusSafely(
      deps.bus,
      deps.persistence,
      record,
      status,
    );
    if (authoritative === undefined) return false;
    if (authoritative !== status) {
      applyAuthoritativeRunStatus(record, authoritative);
      return false;
    }
    deps.bus.emit("run.updated", status, {
      sessionId: record.sessionId,
      runId: record.runId,
      ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    });
    return true;
  };

  const deliverInterruptInputs = (
    record: RuntimeRunRecord,
    queuedMessageIds: readonly string[],
    queuedMessageEntryIds: Readonly<Record<string, string>> | undefined,
  ): string | undefined => {
    const queuedByMessageId = new Map<string, RuntimeInterruptInputRecord>();
    for (const input of record.interruptInputs) {
      if (input.state === "queued" && input.queueMessageId !== undefined) {
        queuedByMessageId.set(input.queueMessageId, input);
      }
    }
    const delivered: RuntimeInterruptInputRecord[] = [];
    const seen = new Set<string>();
    for (const messageId of queuedMessageIds) {
      if (seen.has(messageId)) continue;
      seen.add(messageId);
      const input = queuedByMessageId.get(messageId);
      if (input !== undefined) delivered.push(input);
    }
    if (delivered.length === 0) return;
    const deliveredAt = new Date().toISOString();
    const deliveries = delivered.map((record) => {
      if (record.input === undefined) {
        throw new Error(
          `Runtime interrupt input is unavailable: ${record.inputId}`,
        );
      }
      const entryId = record.queueMessageId === undefined
        ? undefined
        : queuedMessageEntryIds?.[record.queueMessageId];
      if (typeof entryId !== "string" || entryId.length === 0) {
        throw new Error(
          `Runtime interrupt input is missing its canonical entry reference: ${record.inputId}`,
        );
      }
      const eventInput: RuntimeDeliveredInterruptInput = {
        inputId: record.inputId,
        afterRunId: record.afterRunId,
        input: record.input,
        queuedAt: record.queuedAt,
        deliveredAt,
        entryId,
        ...(record.origin !== undefined ? { origin: record.origin } : {}),
      };
      return { record, entryId, eventInput };
    });
    const scope = {
      sessionId: record.sessionId,
      runId: record.runId,
      ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
    };
    deps.bus.emitCommitted(
      "run.input.delivered",
      { inputs: deliveries.map((delivery) => delivery.eventInput) },
      scope,
      () => {
        for (const delivery of deliveries) {
          delivery.record.state = "delivered";
          delivery.record.deliveredAt = deliveredAt;
          delivery.record.entryId = delivery.entryId;
          delete delivery.record.queueMessageId;
          productQueue.markSubmitted(record.sessionId, delivery.record.inputId);
        }
      },
    );
    publishRunUpdate(record);
    return delivered.at(-1)?.inputId;
  };
  return { drainNext, publishProgress, publishRunUpdate, deliverInterruptInputs, enqueue, startRecord };
}
