import { inspectRuntimeActorOwners } from '../runtime-actor-owner-liveness.js';
import type { PersistedRuntimeRunStatus, RuntimeEventBus, RuntimePersistence, RuntimeRunRecord } from './internal-types.js';
import {
  compareRunStatusRecency,
  hasPersistedBlockingShellCleanups,
  isManagedRunShellReference,
  isTerminalRunPhase,
  recentRunStatuses,
  reconcileIndependentActorRun,
  recordFromPersistedStatus,
  saveRunStatusSafely,
} from './run-state.js';
import type { RuntimeRunStatus, RuntimeTerminalCode } from './types.js';
import { cleanupManagedRunChildProcess, emitKodaXDiagnostic, type ManagedRunChildProcessReference } from '@kodax-ai/agent';
import type { SessionManager } from '../headless.js';

export async function recoverPersistedRuns({
  persistence, runs, sessionManager, bus,
}: {
  readonly persistence: RuntimePersistence;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly sessionManager: SessionManager;
  readonly bus: RuntimeEventBus;
}): Promise<void> {
  const recoveredSessionOrders = new Map<string, number>();
  const persistedStatuses = [
    ...recentRunStatuses(await persistence.loadRunStatusesAsync()),
  ].sort((left, right) =>
    compareRunStatusRecency(left.status, right.status)
  );
  const statusesToRecover: Array<{
    readonly persisted: PersistedRuntimeRunStatus;
    readonly normalizedStatus: RuntimeRunStatus;
  }> = [];
  for (const persisted of persistedStatuses) {
    const status = persisted.status;
    const sessionOrder =
      status.sessionOrder ??
      (recoveredSessionOrders.get(status.sessionId) ?? 0) + 1;
    recoveredSessionOrders.set(
      status.sessionId,
      Math.max(recoveredSessionOrders.get(status.sessionId) ?? 0, sessionOrder),
    );
    const normalizedStatus: RuntimeRunStatus = {
      ...status,
      acceptedAt: status.acceptedAt ?? status.startedAt,
      sessionOrder,
    };
    if (
      isTerminalRunPhase(status.phase)
      && !hasPersistedBlockingShellCleanups(persisted)
      && !status.interruptInputs?.some((input) => input.state === "queued")
    ) {
      // Deferred child identities remain reclaimable across Host restarts;
      // cleanup cannot revise an already authoritative terminal.
      if (Array.isArray(persisted.shellCleanups) && persisted.shellCleanups.length > 0) {
        try { await recoverPersistedShellCleanups(normalizedStatus, persistence); }
        catch (error: unknown) {
          emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "warn",
            message: `Deferred Shell cleanup remains unavailable for Run ${status.runId}.`, detail: error });
        }
      }
      runs.set(
        status.runId,
        recordFromPersistedStatus(
          normalizedStatus,
          false,
          persisted.owner,
          persisted.actor,
        ),
      );
      continue;
    }
    statusesToRecover.push({ persisted, normalizedStatus });
  }
  const ownersToInspect = statusesToRecover.flatMap(({ persisted }) => (
    !isTerminalRunPhase(persisted.status.phase) && persisted.owner !== undefined
      ? [persisted.owner]
      : []
  ));
  const ownerStates = await inspectRuntimeActorOwners(ownersToInspect);
  let ownerStateIndex = 0;
  for (const { persisted, normalizedStatus } of statusesToRecover) {
    const status = persisted.status;
    const ownerState = isTerminalRunPhase(status.phase)
      ? "dead"
      : persisted.owner === undefined
        ? "unknown"
        : ownerStates[ownerStateIndex++] ?? "unknown";
    if (!isTerminalRunPhase(status.phase) && ownerState === 'dead') {
      const reconciled = await reconcileIndependentActorRun(persisted, sessionManager, persistence, bus);
      if (reconciled) {
        runs.set(status.runId, recordFromPersistedStatus(reconciled.status, false, reconciled.owner, reconciled.actor));
        continue;
      }
    }
    // A Run waits at its checkpoint for run.recover. An independent Actor's Run has nothing to resume it, so it ends here.
    if (!isTerminalRunPhase(status.phase) && (ownerState !== "dead"
      || (status.phase === 'recovering' && status.contextRecovery?.checkpoint !== undefined && status.stop === undefined
        && persisted.actor === undefined))) {
      runs.set(
        status.runId,
        recordFromPersistedStatus(
          normalizedStatus,
          false,
          persisted.owner,
          persisted.actor,
        ),
      );
      continue;
    }
    const recovered = await interruptPersistedNonTerminalRun(
      normalizedStatus,
      bus,
      persistence,
    );
    runs.set(
      recovered.runId,
      recordFromPersistedStatus(recovered, false, persisted.owner, persisted.actor),
    );
  }
  await persistence.flushRunStatusIndex();
}

export async function recoverPersistedShellCleanups(status: RuntimeRunStatus, persistence: RuntimePersistence): Promise<boolean> {
  const entry = persistence.loadRunStatus(status.runId);
  if (entry?.shellCleanups === undefined) return true;
  const references = entry?.shellCleanups;
  if (!Array.isArray(references)
    || !references.every((reference): reference is ManagedRunChildProcessReference => isManagedRunShellReference(reference, status.runId))) return false;
  for (const reference of references) {
    let result: Awaited<ReturnType<typeof cleanupManagedRunChildProcess>> = { status: "unknown" };
    try { result = await cleanupManagedRunChildProcess(reference, { configHome: persistence.configHome }); }
    catch (error: unknown) {
      emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "warn",
        message: `Deferring unavailable Shell cleanup for recovered Run ${status.runId}.`, detail: error });
    }
    const currentEntry = persistence.loadRunStatus(status.runId);
    const current = currentEntry?.shellCleanups;
    if (!Array.isArray(current) || !current.every((item): item is ManagedRunChildProcessReference => isManagedRunShellReference(item, status.runId))) return false;
    if (currentEntry?.owner?.ownerId !== entry?.owner?.ownerId) return false;
    persistence.saveRunShellCleanups(status.runId, result.status === "verified"
      ? current.filter((item) => item.registrationId !== reference.registrationId)
      : current.map((item) => item.registrationId === reference.registrationId
        ? { ...item, deferred: true as const } : item), currentEntry!.revision);
    if (result.status === "verified") result.release();
  }
  return true;
}

/**
 * FEATURE_298 T33: the single conservative read-side formatter for legacy
 * Run records. It never consults Runtime events — a durable terminal is not
 * inferred from terminal events, interrupt deliveries are not fabricated,
 * and queued work is reported as not executed. Only the interrupted
 * projection itself is persisted (the status file stays authoritative).
 */
export async function interruptPersistedNonTerminalRun(
  status: RuntimeRunStatus,
  bus: RuntimeEventBus,
  persistence: RuntimePersistence,
): Promise<RuntimeRunStatus> {
  let shellReferencesRecovered = false;
  try { shellReferencesRecovered = await recoverPersistedShellCleanups(status, persistence); }
  catch (error: unknown) {
    emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "error",
      message: `Shell recovery remains unconfirmed for Run ${status.runId}.`, detail: error });
  }
  if (!shellReferencesRecovered) {
    return { ...status, phase: "unknown", stage: "unknown", error: "shell_cleanup_unconfirmed",
      terminal: undefined, endedAt: undefined,
      ...(status.stop !== undefined ? { stop: { ...status.stop, state: "unknown", outcome: "unknown", resolvedAt: undefined } } : {}) };
  }
  const cleanupReferences = persistence.loadRunStatus(status.runId)?.shellCleanups;
  const cleanupDeferred = Array.isArray(cleanupReferences) && cleanupReferences.length > 0;
  const reason: RuntimeTerminalCode =
    status.phase === "queued"
      ? "runtime_restarted"
      : "daemon_crashed";
  const endedAt = new Date().toISOString();
  const recovered: RuntimeRunStatus = {
    ...status,
    phase: "interrupted",
    stage: "terminal",
    stageChangedAt: endedAt,
    activeSubtaskCount: 0,
    endedAt,
    error: reason,
    ...(status.stop !== undefined && !cleanupDeferred
      ? {
          stop: {
            ...status.stop,
            state: "confirmed",
            outcome: "interrupted",
            resolvedAt: endedAt,
          },
        }
      : {}),
    ...(status.interruptInputs !== undefined
      ? {
          interruptInputs: status.interruptInputs.map((input) =>
            input.state === "queued"
              ? { ...input, state: "terminal" as const }
              : input,
          ),
        }
      : {}),
    terminal: {
      revision: 1,
      kind: "interrupted",
      code: reason,
      effectOutcome: status.phase === "queued" ? "none" : "unknown",
      message:
        "Runtime process restarted before this run reached a durable terminal state.",
    },
  };
  const authoritative = saveRunStatusSafely(
    bus,
    persistence,
    undefined,
    recovered,
  );
  if (authoritative === undefined) {
    return {
      ...status,
      phase: "unknown",
      stage: "unknown",
      error: "terminal_recovery_not_persisted",
    };
  }
  if (authoritative !== recovered) {
    return authoritative;
  }
  bus.emit("run.interrupted", authoritative, {
    sessionId: authoritative.sessionId,
    runId: authoritative.runId,
    ...(authoritative.turnId !== undefined
      ? { turnId: authoritative.turnId }
      : {}),
  });
  return authoritative;
}
