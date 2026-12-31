import { settleClientWork } from '../runtime-client-work.js';
import { createRuntimeConflictError } from './errors.js';
import type { RuntimeRunRecord, RuntimeRunServiceInternal } from './internal-types.js';
import { recoverPersistedShellCleanups } from './run-recovery.js';
import {
  hasBlockingShellCleanups,
  hasPersistedBlockingShellCleanups,
  isActiveRunPhase,
  isTerminalRunPhase,
  statusFromRecord,
} from './run-state.js';
import { type AgentTurnRef, emitKodaXDiagnostic } from '@kodax-ai/agent';
import { breakerShouldFallback, cancelPromptCacheWarming } from '@kodax-ai/coding';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunSettingsSubscription } from './run-settings-subscription.js';
import type { createRunSessionWakes } from './run-session-wakes.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunSuggestions } from './run-suggestions.js';
import type { createRunCancellation } from './run-cancellation.js';
import type { createRunProductInput } from './run-product-input.js';
import type { createRunStop } from './run-stop.js';

interface ShutdownDependencies {
  readonly settings: ReturnType<typeof createRunSettingsSubscription>;
  readonly wakes: ReturnType<typeof createRunSessionWakes>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly suggestions: ReturnType<typeof createRunSuggestions>;
  readonly cancellation: ReturnType<typeof createRunCancellation>;
  readonly productInputs: ReturnType<typeof createRunProductInput>;
  readonly stop: ReturnType<typeof createRunStop>;
}

export function createRunShutdown(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'persistence' | 'runs' | 'sessionOperations'
>, owners: ShutdownDependencies): Pick<RuntimeRunServiceInternal,
  'closeAll' | 'cleanupClientWork' | 'retryShellCleanups' | 'releaseSession' | 'getAutoModeStats'
> {
  const { settingsSubscription } = owners.settings;
  const { backgroundShells } = owners.wakes;
  const {
    activeRunBySession,
    autoModeGuardrails,
    autoModeStates,
    productQueue,
    queueBySession,
    releaseRootMailWatch,
    releaseUnusedEphemeralBlobs,
    sessionSchedules,
  } = owners.inputState;
  const { cancelSessionSuggestionRequest, suggestionTracker } = owners.suggestions;
  const { cancelRun } = owners.cancellation;
  const { drainProductInputs, withdrawPendingVisualInput } = owners.productInputs;
  const { abortRun } = owners.stop;
  return {

    async closeAll(reason) {
      settingsSubscription.close();
      // Nothing is left to hear how a background command ends once this Host closes.
      for (const shells of backgroundShells.values()) shells.stopAll();
      sessionSchedules.close();
      releaseRootMailWatch();
      cancelSessionSuggestionRequest();
      cancelPromptCacheWarming();
      productQueue.close();
      const waitingForCheckpoint = [...deps.runs.values()].filter(run => run.ownedByRuntime
        && !run.stop && !hasBlockingShellCleanups(run)
        && run.contextRecovery?.children?.some(child => child.checkpoint)
        && run.generationWaiters?.size && run.activeEffectCount === run.generationWaiters.size);
      const closeOrSuspend = (run: RuntimeRunRecord): void => {
        if (run.ownedByRuntime && (run.contextRecovery?.checkpoint || run.contextRecovery?.children?.some(child => child.checkpoint))
          && !run.stop && !hasBlockingShellCleanups(run)
          && !run.activeEffectCount
          && (run.independentActorRef ? Boolean(run.contextRecovery?.checkpoint)
            : !run.actorSession?.rootControl().list().actors.some(actor => actor.path !== '/root'
            && actor.currentTurnId !== undefined && actor.state === 'running' && actor.kind !== 'workflow'
            && !run.actorSession!.rootControl().get(actor.path).turns.find(turn => turn.turnId === actor.currentTurnId)?.checkpoint))) {
          run.generationSuspended = true;
        }
        if (run.generationSuspended) {
          // Actor shutdown fences late settlements before closeRuntime aborts
          // these signals. Ordinary Run cancellation keeps its existing order.
          return;
        }
        if (
          run.ownedByRuntime
          && (
            run.phase === "queued"
            || isActiveRunPhase(run.phase)
            || run.phase === "unknown"
          )
        ) {
          cancelRun(run, reason, false, "runtime");
        }
      };
      // Ordinary Runs must settle synchronously even when another Session
      // needs time to commit its interrupted wait receipt and checkpoint.
      for (const run of deps.runs.values()) {
        if (!waitingForCheckpoint.includes(run)) closeOrSuspend(run);
      }
      if (waitingForCheckpoint.length > 0) await Promise.all(waitingForCheckpoint.map(async run => {
        run.generationSuspensionRequested = true;
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { run.generationSuspensionPrepared = undefined; resolve(); }, 5_000);
          run.generationSuspensionPrepared = () => { clearTimeout(timer); run.generationSuspensionPrepared = undefined; resolve(); };
          for (const wake of run.generationWaiters!) wake();
        });
        closeOrSuspend(run);
      }));
      await Promise.all([...deps.runs.values()].flatMap(run => run.independentActorRef && run.actorCancellation
        ? [run.actorCancellation] : []));
      activeRunBySession.clear();
      autoModeGuardrails.clear();
      autoModeStates.clear();
      queueBySession.clear();
    },
    async cleanupClientWork(principalId) {
      const withdrawnInputs: Array<{ sessionId: string; inputId: string }> = [];
      for (const sessionId of productQueue.clientSessions(principalId)) {
        withdrawnInputs.push(...await deps.sessionOperations.run(sessionId, async () => {
          const beforeEphemeralBlobIds = [...productQueue.referencedEphemeralBlobIds(sessionId)];
          for (const pending of productQueue.snapshot(sessionId).filter(value => value.principalId === principalId)) {
            await withdrawPendingVisualInput(sessionId, pending.input.inputId);
          }
          const withdrawn = productQueue.withdrawClient(principalId, sessionId);
          releaseUnusedEphemeralBlobs(sessionId, beforeEphemeralBlobIds);
          return withdrawn;
        }));
      }
      const own = [...deps.runs.values()].filter(run => run.origin?.principalId === principalId);
      const active = own.filter(run => !isTerminalRunPhase(run.phase));
      const issues: string[] = [];
      let actorTurns: readonly Pick<AgentTurnRef, 'actorPath' | 'turnId'>[] = [];
      try {
        const actors = await deps.actorRegistry.quiesceClient(principalId);
        actorTurns = actors.turns;
        if (actors.unsettledTurnIds.length > 0) issues.push(`Actor executors remain unconfirmed: ${actors.unsettledTurnIds.join(', ')}`);
      }
      catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      await Promise.all(active.map(async run => {
        try {
          await deps.sessionOperations.run(run.sessionId, () => abortRun(run.runId));
          if (!await settleClientWork([run.result])) { issues.push(`Run ${run.runId} executor remains unconfirmed.`); return; }
          if (run.independentActorRef !== undefined) {
            const root = await deps.actorRegistry.root(run.sessionId);
            let cursor = root.eventSnapshot().at(-1)?.sequence ?? 0;
            while (['accepted', 'running'].includes(root.output(run.independentActorRef.actorPath, run.independentActorRef.turnId).state)) {
              const health = (await deps.actorRegistry.forSession(run.sessionId)).health();
              if (health.state === 'unknown') { issues.push(health.message ?? 'Actor settlement is unknown.'); break; }
              const event = await root.wait(cursor, 100);
              if (event) cursor = event.sequence;
            }
          }
        }
        catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      }));
      for (const run of own) {
        try { for (const entry of [...(run.shellCleanups?.values() ?? [])]) await entry.retry(); }
        catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
        if (!isTerminalRunPhase(run.phase) || (run.shellCleanups?.size ?? 0) > 0 || run.shellEffectDrain !== undefined) {
          issues.push(`Run ${run.runId} cleanup is unconfirmed.`);
        }
      }
      for (const sessionId of new Set(active.map(run => run.sessionId))) {
        try { await drainProductInputs(sessionId); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime.input-queue', level: 'error',
          message: `Another client's queued input could not be submitted after client exit: ${sessionId}`, detail: error }); }
      }
      for (const persisted of await deps.persistence.loadRunStatusesAsync()) {
        if (persisted.status.origin?.principalId !== principalId || !Array.isArray(persisted.shellCleanups)
          || persisted.shellCleanups.length === 0 || deps.runs.get(persisted.status.runId)?.ownedByRuntime) continue;
        try {
          if (!await recoverPersistedShellCleanups(persisted.status, deps.persistence)) issues.push(`Run ${persisted.status.runId} retained Shell cleanup is unconfirmed.`);
        } catch (error: unknown) { issues.push(error instanceof Error ? error.message : String(error)); }
      }
      return { actorTurns, operationIds: [], runIds: active.map(run => run.runId), withdrawnInputs,
        state: issues.length === 0 ? 'succeeded' : 'unknown', issues };
    },
    async retryShellCleanups() {
      for (const run of deps.runs.values()) {
        if (!run.ownedByRuntime) {
          const persisted = deps.persistence.loadRunStatus(run.runId);
          if (isTerminalRunPhase(run.phase) && Array.isArray(persisted?.shellCleanups)
            && persisted.shellCleanups.length > 0
            && !hasPersistedBlockingShellCleanups(persisted)) {
            try { await recoverPersistedShellCleanups(statusFromRecord(run), deps.persistence); }
            catch (error: unknown) {
              emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "warn",
                message: `Deferred Shell cleanup remains unavailable during Host close for Run ${run.runId}.`, detail: error });
            }
          }
          continue;
        }
        for (const entry of [...(run.shellCleanups?.values() ?? [])]) {
          try { await entry.retry(); }
          catch (error: unknown) {
            emitKodaXDiagnostic({ source: "runtime.shell-cleanup", level: "error",
              message: `Runtime close could not verify Shell cleanup for Run ${run.runId}.`, detail: error });
            if (entry.reference.deferred === true) continue;
            throw Object.assign(createRuntimeConflictError("Shell cleanup failed; retry Runtime close", 0),
              { retryable: true, denialSource: "shell_cleanup", cause: error });
          }
        }
        if (run.shellEffectDrain !== undefined) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([run.shellEffectDrain.promise,
              new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
          } finally { if (timer !== undefined) clearTimeout(timer); }
        }
        if (hasBlockingShellCleanups(run) || run.shellEffectDrain !== undefined) {
          throw Object.assign(createRuntimeConflictError("Shell process cleanup is unconfirmed; retry Runtime close", 0),
            { retryable: true, denialSource: "shell_cleanup" });
        }
      }
    },
    releaseSession(sessionId) {
      cancelSessionSuggestionRequest(sessionId);
      suggestionTracker.delete(sessionId);
      cancelPromptCacheWarming(sessionId);
      backgroundShells.get(sessionId)?.stopAll();
      backgroundShells.delete(sessionId);
      sessionSchedules.release(sessionId);
      productQueue.releaseSession(sessionId);
      autoModeGuardrails.delete(sessionId);
      for (const run of deps.runs.values()) {
        if (run.sessionId === sessionId) autoModeStates.delete(run.runId);
      }
    },
    getAutoModeStats(sessionId) {
      const activeRunId = activeRunBySession.get(sessionId);
      const state = activeRunId === undefined
        ? undefined
        : autoModeStates.get(activeRunId);
      return state === undefined
        ? undefined
        : {
            classifierHealth: breakerShouldFallback(state.breaker, Date.now())
              ? "degraded"
              : "healthy",
            denials: state.denials,
            breaker: state.breaker,
          };
    },
  };
}
