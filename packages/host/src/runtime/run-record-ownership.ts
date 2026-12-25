import { inspectRuntimeActorOwner } from '../runtime-actor-owner-liveness.js';
import { runNotFoundError } from './errors.js';
import type { PersistedRuntimeRunStatus, RuntimeRunRecord } from './internal-types.js';
import { interruptPersistedNonTerminalRun } from './run-recovery.js';
import { isTerminalRunPhase, reconcileIndependentActorRun, recordFromPersistedStatus, statusFromRecord } from './run-state.js';
import type { RuntimeRunResult, RuntimeRunStatus } from './types.js';
import { actorQueueId, type AgentActorOwner, registerActiveRootQueueRoute } from '@kodax-ai/agent';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';

interface OwnershipDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
}

export function createRunRecordOwnership(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'persistence' | 'runs' | 'sessionManager'
>, owners: OwnershipDependencies) {
  const { activeQueueRouteReleaseByRun, activeRunBySession, autoModeGuardrails, autoModeStates, releaseUnusedEphemeralBlobs } = owners.inputState;

  const getRecord = (runId: string): RuntimeRunRecord => {
    const run = deps.runs.get(runId);
    if (!run) {
      throw runNotFoundError(runId);
    }
    return run;
  };

  const observePersistedRun = async (
    persisted: PersistedRuntimeRunStatus,
    record?: RuntimeRunRecord,
  ): Promise<RuntimeRunStatus> => {
    if (
      isTerminalRunPhase(persisted.status.phase)
      || record?.ownedByRuntime === true
    ) {
      return persisted.status;
    }
    const owner = persisted.owner ?? record?.observedOwner;
    const observedStatus =
      record === undefined ? persisted.status : statusFromRecord(record);
    if (owner === undefined) {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    const ownerState = await inspectRuntimeActorOwner(owner);
    if (ownerState === "alive") return persisted.status;
    if (ownerState === "unknown") {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    return recoverDeadOwnerRun(persisted, owner);
  };

  // The same restart recovery startup applies to a Run whose owner is dead.
  const recoverDeadOwnerRun = async (
    persisted: PersistedRuntimeRunStatus,
    owner: AgentActorOwner,
  ): Promise<RuntimeRunStatus> => {
    const reconciled = await reconcileIndependentActorRun(persisted, deps.sessionManager, deps.persistence, deps.bus);
    if (reconciled) {
      deps.runs.set(reconciled.status.runId, recordFromPersistedStatus(reconciled.status, false, reconciled.owner, reconciled.actor));
      return reconciled.status;
    }
    if (persisted.status.phase === 'recovering' && persisted.status.contextRecovery?.checkpoint && !persisted.status.stop
      && persisted.actor === undefined) {
      return persisted.status;
    }
    const recovered = await interruptPersistedNonTerminalRun(
      persisted.status,
      deps.bus,
      deps.persistence,
    );
    deps.runs.set(
      recovered.runId,
      recordFromPersistedStatus(recovered, false, owner, persisted.actor),
    );
    return recovered;
  };

  const inspectPersistedRun = async (
    persisted: PersistedRuntimeRunStatus,
    record?: RuntimeRunRecord,
  ): Promise<RuntimeRunStatus> => {
    if (record?.ownedByRuntime === true) return statusFromRecord(record);
    if (isTerminalRunPhase(persisted.status.phase)) return persisted.status;
    const owner = persisted.owner ?? record?.observedOwner;
    const observedStatus =
      record === undefined ? persisted.status : statusFromRecord(record);
    if (owner === undefined) {
      return {
        ...observedStatus,
        phase: "unknown",
        stage: "unknown",
        error: "owner_liveness_unconfirmed",
      };
    }
    const ownerState = await inspectRuntimeActorOwner(owner);
    if (ownerState === "alive") return persisted.status;
    return {
      ...observedStatus,
      phase: "unknown",
      stage: "unknown",
      error: ownerState === "dead"
        ? "owner_recovery_required"
        : "owner_liveness_unconfirmed",
    };
  };

  const releaseAutoModeRun = (record: RuntimeRunRecord): void => {
    autoModeStates.delete(record.runId);
    const sessionCache = autoModeGuardrails.get(record.sessionId);
    if (sessionCache === undefined) return;
    for (const [key, entry] of sessionCache) {
      if (entry.runId !== record.runId) continue;
      sessionCache.delete(key);
    }
    if (sessionCache.size === 0) autoModeGuardrails.delete(record.sessionId);
  };

  const releaseActiveRun = (record: RuntimeRunRecord): void => {
    releaseAutoModeRun(record);
    if (activeRunBySession.get(record.sessionId) === record.runId) {
      activeRunBySession.delete(record.sessionId);
    }
    releaseUnusedEphemeralBlobs(record.sessionId, record.ephemeralBlobIds);
  };

  const releaseActiveQueueRoute = (record: RuntimeRunRecord): void => {
    activeQueueRouteReleaseByRun.get(record.runId)?.();
    activeQueueRouteReleaseByRun.delete(record.runId);
  };

  const releaseAbortSignalSubscription = (record: RuntimeRunRecord): void => {
    record.releaseAbortSignalSubscription?.();
    record.releaseAbortSignalSubscription = undefined;
  };

  const registerActiveQueueRoute = (record: RuntimeRunRecord): void => {
    if (
      record.actorSession === undefined ||
      activeQueueRouteReleaseByRun.has(record.runId)
    )
      return;
    activeQueueRouteReleaseByRun.set(
      record.runId,
      registerActiveRootQueueRoute(actorQueueId(record.sessionId, "/root")),
    );
  };

  const resolveRunStart = (
    record: RuntimeRunRecord,
    result: RuntimeRunResult | PromiseLike<RuntimeRunResult>,
  ): void => {
    record.providerCredentialScope?.close("Runtime Run settled");
    record.start?.resolve(result);
    record.start = undefined;
    delete record.providerCredential;
  };
  return {
    observePersistedRun,
    releaseAbortSignalSubscription,
    releaseActiveQueueRoute,
    releaseActiveRun,
    resolveRunStart,
    registerActiveQueueRoute,
    getRecord,
    inspectPersistedRun,
    recoverDeadOwnerRun,
  };
}
