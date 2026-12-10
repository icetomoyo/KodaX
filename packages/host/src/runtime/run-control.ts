import { inspectRuntimeActorOwner } from '../runtime-actor-owner-liveness.js';
import { createRuntimeConflictError, runNotFoundError } from './errors.js';
import type { RuntimeRunServiceInternal } from './internal-types.js';
import {
  applyAuthoritativeRunStatus,
  assertRuntimeOwnsRun,
  hasPersistedBlockingShellCleanups,
  isTerminalRunPhase,
  markRunTerminal,
  reconcileIndependentActorRun,
  recordFromPersistedStatus,
  runtimeRunStopReceipt,
} from './run-state.js';
import { appendGoalEntry, readLatestGoalState } from '@kodax-ai/agent';
import { chargeGoalTokens } from '@kodax-ai/coding';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';
import type { createRunStop } from './run-stop.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunSessionWakes } from './run-session-wakes.js';
import type { createRunSuggestions } from './run-suggestions.js';

interface ControlDependencies {
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
  readonly stop: ReturnType<typeof createRunStop>;
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly wakes: ReturnType<typeof createRunSessionWakes>;
  readonly suggestions: ReturnType<typeof createRunSuggestions>;
}

export function createRunControl(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'bus' | 'ensureOpen' | 'persistence' | 'runOwner' | 'runs' | 'sessionAdmission'
  | 'sessionManager' | 'sessionOperations' | 'sessionViews'
>, owners: ControlDependencies): Pick<RuntimeRunServiceInternal,
  'abort' | 'setModel' | 'setProvider' | 'setReasoning' | 'wakes' | 'wakeSummary' | 'suggestion'
  | 'backgroundShells' | 'runningBackgroundShells' | 'chargeGoal' | 'stopBackground'
> {
  const { requestManagedActorCancellation, stopChildrenOfRun } = owners.actors;
  const { getRecord, recoverDeadOwnerRun } = owners.ownership;
  const { abortRun, pendingRunStops } = owners.stop;
  const { activeRunBySession, pendingGoalUsageBySession, wakeInbox } = owners.inputState;
  const { publishRunUpdate } = owners.queue;
  const { backgroundShells, backgroundShellsOf, wakeSessionSoon } = owners.wakes;
  const { suggestionTracker } = owners.suggestions;
  return {

    async abort(runId) {
      deps.ensureOpen();
      // Serialize with input admission and queue drains on the same Session
      // gate so a plain stop cannot race a redirect's durable Stop write.
      const run = deps.runs.get(runId);
      const sessionId = run?.sessionId
        ?? deps.persistence.loadRunStatus(runId)?.status.sessionId;
      if (sessionId === undefined) {
        throw runNotFoundError(runId);
      }
      // rc.2 fix: an observer can predate the Run and only hold its durable
      // control record; reject the foreign owner before Session admission.
      const persisted = deps.persistence.loadRunStatus(runId);
      if (
        persisted?.owner !== undefined
        && persisted.owner.ownerId !== deps.runOwner.ownerId
        && !isTerminalRunPhase(persisted.status.phase)
      ) {
        // Startup may have left this Run alone because its owner did not
        // answer; Stop asks again so a since-dead owner does not pin it.
        const ownerState = await inspectRuntimeActorOwner(persisted.owner);
        if (persisted.status.phase === 'recovering' && persisted.status.contextRecovery?.checkpoint
          && !persisted.status.stop && !hasPersistedBlockingShellCleanups(persisted)
          && ownerState === 'dead' && persisted.actor === undefined) {
          return deps.sessionOperations.run(sessionId, async () => {
            await deps.sessionAdmission.assertRunAccess(sessionId);
            const reconciled = await reconcileIndependentActorRun(persisted, deps.sessionManager, deps.persistence, deps.bus);
            if (reconciled) {
              return runtimeRunStopReceipt({ accepted: false, effectDeliveryAllowed: false,
                status: reconciled.status, revision: reconciled.revision });
            }
            const actorSession = await deps.actorRegistry.forSession(sessionId);
            const recovery = deps.persistence.loadGenerationRecovery(runId);
            if (!recovery) throw new Error('Generation recovery instructions are unavailable.');
            deps.persistence.claimGenerationRecovery(runId, persisted.revision);
            const owned = recordFromPersistedStatus(persisted.status, true, undefined, persisted.actor);
            Object.assign(owned, { actorSession });
            owned.actorTurnBaseline = new Set(recovery.actorTurnBaseline);
            deps.runs.set(runId, owned);
            const stop = deps.persistence.requestRunStop(runId, 'runtime run aborted', deps.runOwner.ownerId);
            applyAuthoritativeRunStatus(owned, stop.status);
            const cancellation = await requestManagedActorCancellation(owned, 'runtime run aborted');
            if (cancellation.error) throw cancellation.error;
            markRunTerminal(deps.bus, deps.persistence, owned, 'cancelled', { code: 'cancelled', effectOutcome: 'known', message: 'runtime run aborted' });
            const final = deps.persistence.loadRunStatus(runId)!;
            return runtimeRunStopReceipt({ accepted: true, effectDeliveryAllowed: false, status: final.status, revision: final.revision });
          });
        }
        if (ownerState === 'alive') {
          throw createRuntimeConflictError(
            `Run ${runId} is owned by live Runtime ${persisted.owner.runtimeId}; stop it from that Runtime.`,
            persisted.revision,
          );
        }
        // Only a dead owner's restart terminal lets this Runtime settle the Stop.
        const recovered = ownerState === 'dead'
          ? await recoverDeadOwnerRun(persisted, persisted.owner)
          : undefined;
        if (recovered === undefined || !isTerminalRunPhase(recovered.phase)) {
          throw Object.assign(createRuntimeConflictError(
            recovered === undefined
              ? `Run ${runId} owner Runtime ${persisted.owner.runtimeId} could not be confirmed alive or dead; retry Stop.`
              : `Run ${runId} owner Runtime ${persisted.owner.runtimeId} is gone, but its recovery is not confirmed (${recovered.error ?? recovered.phase}); retry Stop.`,
            persisted.revision,
          ), { retryable: true });
        }
      }
      const stopOperation = deps.sessionOperations.run(sessionId, async () => {
        const receipt = await abortRun(runId);
        // The user stopped this Session's turn: its own background work keeps
        // running but starts no turn until the user speaks again.
        const run = deps.runs.get(runId);
        if (receipt.accepted && run?.independentActorRef === undefined
          && run?.admittedSessionContext?.runtimeInfo?.temporary !== true) wakeInbox.hold(sessionId, { reason: 'stop' });
        return receipt;
      });
      if (!pendingRunStops.has(runId)) {
        pendingRunStops.set(runId, stopOperation);
        void stopOperation.finally(() => {
          if (pendingRunStops.get(runId) === stopOperation) pendingRunStops.delete(runId);
        }).catch(() => { /* claim cleanup only */ });
      }
      return stopOperation;
    },

    async setModel(runId, model) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.model !== model;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, model };
      run.model = model;
      run.sessionControl?.setModel(model);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    async setProvider(runId, provider) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.provider !== provider;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, provider };
      run.provider = provider;
      run.sessionControl?.setProvider(provider);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    async setReasoning(runId, reasoning) {
      deps.ensureOpen();
      const run = getRecord(runId);
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      assertRuntimeOwnsRun(run, deps.runOwner);
      const changed = run.reasoning !== reasoning;
      if (changed) run.contextRecoverySelection = { ...run.contextRecoverySelection, reasoning };
      run.reasoning = reasoning;
      run.sessionControl?.setReasoning(reasoning);
      publishRunUpdate(run);
      if (changed) {
        run.contextRecoveryRevision = (run.contextRecoveryRevision ?? 0) + 1;
        if (run.contextRecovery?.suspensionKind === undefined || run.contextRecovery.suspensionKind === 'context') {
          run.resumeContextCapacity?.();
        }
      }
    },

    wakes: {
      add(sessionId, wake) {
        deps.ensureOpen();
        if (!wakeInbox.add(sessionId, wake)) return false;
        wakeSessionSoon(sessionId);
        return true;
      },
      useExecution(resolve) { owners.inputState.wakeExecution = resolve; },
      retry() { for (const sessionId of wakeInbox.sessions()) wakeSessionSoon(sessionId); },
    },
    wakeSummary: sessionId => wakeInbox.summary(sessionId),
    suggestion: sessionId => suggestionTracker.get(sessionId),
    backgroundShells: backgroundShellsOf,
    runningBackgroundShells: () => [...backgroundShells.values()].reduce((count, shells) => count + shells.listRunning().length, 0),

    /**
     * A Run that holds a goal binding folds the tokens in at its next step or
     * its end, so this write cannot race its own; otherwise they are recorded now.
     */
    async chargeGoal({ sessionId, tokens }) {
      deps.ensureOpen();
      if (!Number.isSafeInteger(tokens) || tokens < 1) {
        throw Object.assign(new Error('Goal tokens must be a positive integer.'), { code: 'invalid_params' });
      }
      await deps.sessionOperations.run(sessionId, async () => {
        const data = await deps.sessionAdmission.loadRequired(sessionId);
        const goal = data.lineage === undefined ? null : readLatestGoalState(data.lineage);
        if (goal === null) throw Object.assign(new Error('The Session has no goal to charge.'), { code: 'conflict' });
        const activeId = activeRunBySession.get(sessionId);
        if (activeId !== undefined && deps.runs.get(activeId)?.goalRuntime !== undefined) {
          const pending = pendingGoalUsageBySession.get(sessionId) ?? new Map<string, number>();
          pendingGoalUsageBySession.set(sessionId, pending);
          pending.set(goal.id, (pending.get(goal.id) ?? 0) + tokens);
          return;
        }
        const mutateLineage = deps.sessionManager.storage.mutateLineage;
        if (!mutateLineage) throw new Error('Session storage cannot record goal usage.');
        const { nextState, budgetLimited } = chargeGoalTokens(goal, tokens);
        const found = await mutateLineage.call(deps.sessionManager.storage, sessionId,
          current => appendGoalEntry(current, nextState, budgetLimited ? 'budget_limited' : 'updated'));
        if (!found) throw new Error(`Session not found while charging its goal: ${sessionId}`);
        deps.sessionViews.changed(sessionId, true);
      });
    },

    async stopBackground({ sessionId, shellId }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      const shells = backgroundShellsOf(sessionId);
      if (shellId !== undefined) return { stopped: shells.stop(shellId) ? 1 : 0 };
      // The user stopped this work, so what the stopped Agents report waits for them.
      wakeInbox.hold(sessionId, { reason: 'stop' });
      let stopped = shells.stopAll();
      const activeId = activeRunBySession.get(sessionId);
      const active = activeId === undefined ? undefined : deps.runs.get(activeId);
      if (active?.actorSession !== undefined) return { stopped: stopped + await stopChildrenOfRun(active) };
      if (!deps.actorRegistry.ownsAdmittedSession(sessionId)) return { stopped };
      const root = await deps.actorRegistry.root(sessionId);
      const { actors, rootPath } = await root.list();
      for (const actor of actors) {
        if (actor.path === rootPath || actor.state !== 'running' || actor.currentTurnId === undefined) continue;
        await root.interrupt(actor.path, 'The user stopped the background work.', undefined, actor.currentTurnId);
        stopped += 1;
      }
      return { stopped };
    },
  };
}
