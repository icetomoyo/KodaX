import {
  appendGoalEntry,
  createSessionLineage,
  readLatestGoalState,
  type KodaXGoalState,
  type KodaXSessionStorage,
} from '@kodax-ai/agent';
import { buildGoalRuntimeBinding, type GoalRuntimeBinding } from './runtime-wiring.js';

/** Bind a Run to its Host-owned journal without replacing transcript or UI state. */
export async function buildSessionGoalRuntimeBinding(input: {
  readonly storage: Pick<KodaXSessionStorage, 'load' | 'mutateLineage' | 'readGoalState'>;
  readonly sessionId: string;
  readonly hasPendingUserInput: () => boolean;
  readonly getPermissionMode: () => string | undefined;
  readonly assertWritable: () => void;
  readonly pendingDescendantUsage?: Map<string, number>;
}): Promise<GoalRuntimeBinding | undefined> {
  const mutateLineage = input.storage.mutateLineage;
  if (!mutateLineage) return undefined;
  const readGoalState = input.storage.readGoalState;
  const loadGoal = async (missingMessage: string): Promise<KodaXGoalState | null> => {
    if (readGoalState) {
      const projection = await readGoalState.call(input.storage, input.sessionId);
      if (!projection.found) throw new Error(missingMessage);
      return projection.goal;
    }
    const current = await input.storage.load(input.sessionId);
    if (!current) throw new Error(missingMessage);
    return readLatestGoalState(current.lineage ?? createSessionLineage(current.messages));
  };
  let currentGoal = await loadGoal('Session unavailable while binding goal tools.');
  let pending: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = pending.then(operation);
    // Continue the queue after a failed operation; its own promise still rejects to the caller.
    pending = result.then(() => undefined, () => undefined);
    return result;
  };
  const refresh = async (): Promise<void> => {
    currentGoal = await loadGoal('Session unavailable while reading goal state.');
  };
  const binding = buildGoalRuntimeBinding({
    pendingDescendantUsage: input.pendingDescendantUsage,
    getGoal: () => currentGoal,
    persistGoal: async (goal, event) => {
      input.assertWritable();
      let committedGoal = currentGoal;
      const found = await mutateLineage.call(input.storage, input.sessionId, current => {
        input.assertWritable();
        const next = appendGoalEntry(current, goal, event);
        committedGoal = readLatestGoalState(next);
        return next;
      });
      if (!found) throw new Error('Session unavailable while persisting goal state.');
      currentGoal = committedGoal;
    },
    getLatestUsage: () => undefined,
    getTurnStartMs: () => undefined,
    hasPendingUserInput: input.hasPendingUserInput,
    getPermissionMode: input.getPermissionMode,
  });
  return {
    refresh,
    flushDescendantUsage: () => exclusive(async () => { await refresh(); await binding.flushDescendantUsage?.(); }),
    lifecycleCtx: binding.lifecycleCtx,
    goalContext: {
      readGoal: () => exclusive(async () => { await refresh(); return binding.goalContext.readGoal(); }),
      createGoal: goal => exclusive(async () => { await refresh(); return binding.goalContext.createGoal(goal); }),
      requestComplete: () => exclusive(async () => { await refresh(); return binding.goalContext.requestComplete(); }),
      requestBlocked: kind => exclusive(async () => { await refresh(); return binding.goalContext.requestBlocked(kind); }),
    },
  };
}
