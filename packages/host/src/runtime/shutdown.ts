import type { createHostIntegrations } from '../host-integrations.js';
import type { RuntimeActorOwnerLiveness } from '../runtime-actor-owner-liveness.js';
import type { createRuntimeAgentExecutorPlaneStore } from '../runtime-agent-store.js';
import { settleClientWork } from '../runtime-client-work.js';
import type { HostCloseQuiesce } from '../runtime-host-close.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import type { SessionViewOwner } from '../session-view.js';
import type {
  RuntimeAgentActorRegistry,
  RuntimeCompactionControl,
  RuntimeEventBus,
  RuntimePermissionRegistry,
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeSessionOperationGate,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import type { SkillResolutionEvidenceStore } from './skill-resolution-evidence.js';
import {
  type AgentExecutorPlane,
  emitKodaXDiagnostic,
  getActiveUserInteraction,
  setActiveUserInteraction,
  type UserInteraction,
} from '@kodax-ai/agent';
import type { RepoIntelSupervisor } from '@kodax-ai/coding';

export function createHostShutdown({
  compactionControls, preparationController, runService, permissions, userInputs, runs, bus,
  noteWorkAbort, beginCloseTranscriptSnapshots, sessionOperations, preparations,
  closeTranscriptSnapshots, pendingManagedTaskMaintenance, pendingMemoryWork, actorRegistry,
  agentPlane, agentStore, repoIntelEngine, integrations, releaseRuntimeAgentHome,
  sharedElicitSurface, ownerLiveness, sessionRecoveries, sessionViews, persistence,
  skillResolutionEvidence, setClosing,
}: {
  readonly compactionControls: Map<string, RuntimeCompactionControl>;
  readonly preparationController: AbortController;
  readonly runService: RuntimeRunServiceInternal;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly bus: RuntimeEventBus;
  readonly noteWorkAbort: AbortController;
  readonly beginCloseTranscriptSnapshots: (() => void) | undefined;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly preparations: Set<Promise<unknown>>;
  readonly closeTranscriptSnapshots: (() => Promise<void>) | undefined;
  readonly pendingManagedTaskMaintenance: Set<Promise<void>>;
  readonly pendingMemoryWork: Set<Promise<void>>;
  readonly actorRegistry: RuntimeAgentActorRegistry;
  readonly agentPlane: AgentExecutorPlane | undefined;
  readonly agentStore: ReturnType<typeof createRuntimeAgentExecutorPlaneStore> | undefined;
  readonly repoIntelEngine: RepoIntelSupervisor | undefined;
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly releaseRuntimeAgentHome: (() => void) | undefined;
  readonly sharedElicitSurface: UserInteraction;
  readonly ownerLiveness: RuntimeActorOwnerLiveness;
  readonly sessionRecoveries: SessionRecoveryTracker;
  readonly sessionViews: SessionViewOwner;
  readonly persistence: RuntimePersistence;
  readonly skillResolutionEvidence?: SkillResolutionEvidenceStore;
  readonly setClosing: (hostClosing: boolean) => void;
}) {
  let closeAttempt: Promise<void> | undefined;
  let shutdownStarted = false;
  let actorRegistryClosed = false;
  let agentPlaneClosed = agentPlane === undefined;
  let ownerLivenessClosed = false;
  let hostResourcesClosed = false;
  let busClosed = false;

  // The first step of close(): stop or suspend every Run and reject what waits
  // on a user. A Host-close quiesce runs it early, so both callers share one
  // in-flight attempt, and a failed attempt is retried by the next caller.
  let shutdownStart: Promise<void> | undefined;
  const beginShutdown = (): Promise<void> => {
    if (shutdownStarted) return Promise.resolve();
    shutdownStart ??= (async (): Promise<void> => {
      for (const control of compactionControls.values()) control.controller.abort(new Error('Runtime closed'));
      preparationController.abort(new DOMException('runtime closed', 'AbortError'));
      await runService.closeAll("runtime closed");
      permissions.rejectAll("runtime closed");
      permissions.releaseAllSessionGrants();
      userInputs.rejectAll("runtime closed");
      skillResolutionEvidence?.clear();
      shutdownStarted = true;
    })().finally(() => { shutdownStart = undefined; });
    return shutdownStart;
  };

  // A suspended Run is deliberately held for recovery; the others are at rest
  // once their terminal event is out or their settlement is known to be unconfirmed.
  const runAtRest = (run: RuntimeRunRecord): boolean =>
    run.generationSuspended === true || run.terminalEmitted || run.settlementFinished === true;
  const HOST_CLOSE_SETTLE_POLL_MS = 20;
  let hostCloseQuiesce: Promise<HostCloseQuiesce> | undefined;
  // close() without the teardown: admission stops now and Runs are stopped or
  // suspended the same way, while the bus, Session views and persistence stay
  // open so each Run's outcome still reaches its observers.
  const quiesceForHostClose = (deadlineMs: number): Promise<HostCloseQuiesce> => hostCloseQuiesce ??= (async () => {
    setClosing(true);
    const deadline = Date.now() + deadlineMs;
    const touched = [...runs.values()].filter(run => run.ownedByRuntime && !runAtRest(run));
    const shutdown: { done: boolean; failure?: { readonly error: unknown } } = { done: false };
    void beginShutdown().then(() => { shutdown.done = true; }, (error: unknown) => { shutdown.failure = { error }; });
    while (!shutdown.failure && !(shutdown.done && touched.every(runAtRest)) && Date.now() < deadline) {
      await new Promise<void>(resolve => { setTimeout(resolve, HOST_CLOSE_SETTLE_POLL_MS); });
    }
    if (shutdown.failure) throw shutdown.failure.error;
    // Terminal events are coalesced; push them to observers before the Host hangs up.
    for (const sessionId of new Set(touched.map(run => run.sessionId))) bus.currentSessionSeq(sessionId);
    return { unsettledRunIds: touched.filter(run => !runAtRest(run)).map(run => run.runId) };
  })();

  const closeRuntime = (): Promise<void> => {
    if (closeAttempt) return closeAttempt;
    // The Host has hung up by now, so a late caller is told the Runtime is closed.
    setClosing(false);
    noteWorkAbort.abort(new Error("runtime closed"));
    const attempt = (async (): Promise<void> => {
      await beginShutdown();
      await runService.retryShellCleanups();
      await runService.drainTemporarySessionCleanups();
      await Promise.all([...compactionControls.values()].map(control => control.settled));
      beginCloseTranscriptSnapshots?.();
      await sessionOperations.close();
      await Promise.allSettled([...preparations, ...[...runs.values()].flatMap(run => run.preparation ? [run.preparation] : [])]);
      await closeTranscriptSnapshots?.();
      beginCloseTranscriptSnapshots = undefined;
      closeTranscriptSnapshots = undefined;
      await Promise.all([...pendingManagedTaskMaintenance]);
      if (!await settleClientWork([...pendingMemoryWork])) {
        emitKodaXDiagnostic({ source: "runtime.note-memory", level: "warn",
          message: "Owned note work did not settle before the shutdown deadline." });
      }
      // A fenced Actor keeps its owner for restart recovery and fails every
      // close() the same way. The rest of the Runtime still closes, so a Host
      // can exit and let restart recovery reclaim the tree.
      let actorRegistryError: { readonly error: unknown } | undefined;
      if (!actorRegistryClosed) {
        try {
          await actorRegistry.close("runtime closed");
          actorRegistryClosed = true;
        } catch (error: unknown) {
          actorRegistryError = { error };
        }
      }
      const suspended = [...runs.values()].filter(run => run.generationSuspended);
      for (const run of suspended) {
        run.abortController?.abort(new DOMException('Host suspended at a generation checkpoint.', 'AbortError'));
      }
      await Promise.allSettled(suspended.map(run => run.result));
      if (!agentPlaneClosed) {
        await agentPlane!.close();
        agentPlaneClosed = true;
      }
      if (!hostResourcesClosed) {
        agentStore?.close();
        await repoIntelEngine?.close();
        await integrations.close();
        releaseRuntimeAgentHome?.();
        if (getActiveUserInteraction() === sharedElicitSurface) {
          setActiveUserInteraction(undefined);
        }
        hostResourcesClosed = true;
      }
      // Keep the liveness endpoint reachable until every executor has stopped
      // and the Actor owner has been durably released. A failed close can then
      // be retried without allowing another Runtime to take over prematurely.
      if (!ownerLivenessClosed && actorRegistryError === undefined) {
        await ownerLiveness.close();
        ownerLivenessClosed = true;
      }
      const failures: unknown[] = actorRegistryError === undefined ? [] : [actorRegistryError.error];
      if (!busClosed) {
        sessionRecoveries.close();
        const results = await Promise.allSettled([sessionViews.close()]);
        results.push(...await Promise.allSettled([
          Promise.resolve().then(() => bus.close()),
          // The run-status index rebuild used to ride on the event journal's
          // close hook; it is canonical Run durability and stays on close.
          Promise.resolve().then(() => persistence.close()),
        ]));
        busClosed = results.slice(1).every(result => result.status === 'fulfilled');
        failures.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason as unknown] : []));
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Runtime cleanup failed.');
    })();
    closeAttempt = attempt;
    void attempt.then(
      () => {
        if (closeAttempt === attempt) closeAttempt = undefined;
      },
      () => {
        if (closeAttempt === attempt) closeAttempt = undefined;
      },
    );
    return attempt;
  };
  return { closeRuntime, quiesceForHostClose };
}
