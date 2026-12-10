import type { SessionRecoveryTracker } from '../session-recovery.js';
import { normalizeError } from './errors.js';
import type { RuntimeEventBus, RuntimePersistence, RuntimeRunRecord, RuntimeRunServiceInternal } from './internal-types.js';
import { applyAuthoritativeRunStatus, isTerminalRunPhase, saveRunStatusSafely, statusFromRecord } from './run-state.js';
import { type AgentControllerHealth, emitKodaXDiagnostic } from '@kodax-ai/agent';

export function observeActorHealth(deps: {
  readonly sessionRecoveries: SessionRecoveryTracker;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly bus: RuntimeEventBus;
  readonly persistence: RuntimePersistence;
  readonly runService: RuntimeRunServiceInternal;
}) {
  const actorHealthBySession = new Map<string, AgentControllerHealth>();
  const { sessionRecoveries, runs, bus, persistence } = deps;
  const actorHealthWaiters = new Map<
    string,
    Set<(health: AgentControllerHealth) => void>
  >();
  const actorHealthChangeWaiters = new Map<
    string,
    Set<(health: AgentControllerHealth) => void>
  >();
  const waitForActorHealthResolution = (
    sessionId: string,
    observed: AgentControllerHealth,
  ): Promise<AgentControllerHealth> => {
    const current = actorHealthBySession.get(sessionId) ?? observed;
    if (current.state !== "recovering") return Promise.resolve(current);
    return new Promise<AgentControllerHealth>((resolve) => {
      const waiters = actorHealthWaiters.get(sessionId) ?? new Set();
      waiters.add(resolve);
      actorHealthWaiters.set(sessionId, waiters);
    });
  };
  const waitForActorHealthChange = (
    sessionId: string,
  ): {
    readonly promise: Promise<AgentControllerHealth>;
    close(): void;
  } => {
    let resolveChange: ((health: AgentControllerHealth) => void) | undefined;
    const promise = new Promise<AgentControllerHealth>((resolve) => {
      resolveChange = resolve;
    });
    const waiters = actorHealthChangeWaiters.get(sessionId) ?? new Set();
    waiters.add(resolveChange!);
    actorHealthChangeWaiters.set(sessionId, waiters);
    return {
      promise,
      close() {
        if (resolveChange === undefined) return;
        waiters.delete(resolveChange);
        if (waiters.size === 0) actorHealthChangeWaiters.delete(sessionId);
        resolveChange = undefined;
      },
    };
  };
  let fenceRunAfterActorSettlementUnknown: (
    record: RuntimeRunRecord,
    health: AgentControllerHealth,
  ) => void = () => undefined;
  const onActorHealthChanged = (
    sessionId: string,
    health: AgentControllerHealth,
  ): void => {
    actorHealthBySession.set(sessionId, health);
    sessionRecoveries.observe(sessionId, health);
    const changeWaiters = actorHealthChangeWaiters.get(sessionId);
    actorHealthChangeWaiters.delete(sessionId);
    for (const resolve of changeWaiters ?? []) resolve(health);
    for (const run of runs.values()) {
      if (
        run.sessionId !== sessionId
        || !run.ownedByRuntime
        || isTerminalRunPhase(run.phase)
      ) {
        continue;
      }
      try {
        if (health.state === "unknown") {
          fenceRunAfterActorSettlementUnknown(run, health);
        }
        if (run.stop?.state === "unknown") {
          delete run.actorHealthBaseState;
          if (health.state === "unknown") {
            run.lifecycleError = {
              code: health.code ?? "actor_settlement_not_persisted",
              message:
                health.message
                ?? "Actor executor settlement persistence is not confirmed.",
              retryable: false,
            };
            run.stageChangedAt = new Date().toISOString();
            const status = statusFromRecord(run);
            const authoritative = saveRunStatusSafely(
              bus,
              persistence,
              run,
              status,
            );
            if (authoritative === status) {
              bus.emit("run.updated", status, {
                sessionId: run.sessionId,
                runId: run.runId,
                ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
              });
            } else if (authoritative !== undefined) {
              applyAuthoritativeRunStatus(run, authoritative);
            }
          }
          continue;
        }
        if (health.state === "healthy") {
          if (run.actorDurabilityFailure !== undefined) {
            delete run.actorHealthBaseState;
            continue;
          }
          const prior = run.actorHealthBaseState;
          if (prior === undefined) continue;
          run.phase = prior.phase;
          run.stage = prior.stage;
          run.error = prior.error;
          run.lifecycleError = prior.lifecycleError;
          delete run.actorHealthBaseState;
        } else {
          if (run.actorHealthBaseState === undefined) {
            run.actorHealthBaseState = {
              phase: run.phase,
              stage: run.stage,
              error: run.error,
              lifecycleError: run.lifecycleError,
            };
          }
          if (run.phase !== "queued") {
            run.phase = health.state;
          }
          run.stage = health.state;
          run.error = health.message;
          run.lifecycleError = {
            code: health.code ?? "actor_settlement_retrying",
            message:
              health.message
              ?? "Actor executor settlement persistence is not confirmed.",
            retryable: health.state === "recovering",
          };
        }
        run.stageChangedAt = new Date().toISOString();
        const status = statusFromRecord(run);
        const authoritative = saveRunStatusSafely(
          bus,
          persistence,
          run,
          status,
        );
        if (authoritative === status) {
          bus.emit("run.updated", status, {
            sessionId: run.sessionId,
            runId: run.runId,
            ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
          });
        } else if (authoritative !== undefined) {
          applyAuthoritativeRunStatus(run, authoritative);
        }
      } catch (error: unknown) {
        if (!run.independentActorRef) throw error;
        emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
          message: `Independent Actor Run health publication failed: ${run.runId}.`, detail: normalizeError(error) });
      } finally {
        if (health.state === 'unknown' && run.independentActorRef) deps.runService.settleIndependentActor(run);
      }
    }
    if (health.state !== "recovering") {
      const waiters = actorHealthWaiters.get(sessionId);
      actorHealthWaiters.delete(sessionId);
      for (const resolve of waiters ?? []) resolve(health);
    }
  };
  const setActorSettlementFenceHandler = (handler: typeof fenceRunAfterActorSettlementUnknown): void => {
    fenceRunAfterActorSettlementUnknown = handler;
  };
  return { onActorHealthChanged, setActorSettlementFenceHandler, waitForActorHealthResolution, waitForActorHealthChange };
}
