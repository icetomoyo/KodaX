/**
 * Pure goal lifecycle policy shared by every goal writer (FEATURE_298 T32).
 * The third real caller (Host session commands) crossed the abstraction
 * threshold; the REPL command and the run-side wiring migrate onto this
 * planner as their tickets land.
 */
import {
  appendGoalEntry,
  readLatestGoalState,
  type KodaXGoalEventType,
  type KodaXGoalState,
  type KodaXSessionLineage,
} from '@kodax-ai/agent';
import { buildCreatedGoal, buildPausedGoal, buildResumedGoal, buildUpdatedGoal, type GoalUpdatePatch } from './state.js';

export type GoalPlan =
  | {
      readonly ok: true;
      readonly goal: KodaXGoalState;
      readonly lineage: KodaXSessionLineage;
    }
  | {
      readonly ok: false;
      readonly code: 'conflict';
      readonly message: string;
    };

/** Create policy: refuse while a non-complete goal exists; keep the
 * complete → cleared → created transition explicit when overwriting. */
export function planGoalCreate(
  lineage: KodaXSessionLineage,
  objective: string,
  tokenBudget: number | null,
): GoalPlan {
  const existing = readLatestGoalState(lineage);
  if (existing !== null && existing.status !== 'complete') {
    return {
      ok: false,
      code: 'conflict',
      message: `A goal is already active (status: ${existing.status}); clear it before creating a new one.`,
    };
  }
  const goal = buildCreatedGoal(objective, tokenBudget);
  const withCleared = existing !== null
    ? appendGoalEntry(lineage, null, 'cleared')
    : lineage;
  return { ok: true, goal, lineage: appendGoalEntry(withCleared, goal, 'created') };
}

/**
 * Status-transition policy for pause/resume: only defined from one status.
 * A resume with `tokenBudget` sets that limit, and also takes up a
 * `budget_limited` goal when the limit is above what the goal used.
 */
export function planGoalTransition(
  lineage: KodaXSessionLineage,
  event: Extract<KodaXGoalEventType, 'paused' | 'resumed'>,
  tokenBudget?: number,
): GoalPlan {
  const existing = readLatestGoalState(lineage);
  if (existing === null) {
    return { ok: false, code: 'conflict', message: `No goal to ${event}.` };
  }
  if (event === 'paused') {
    if (existing.status !== 'active') {
      return {
        ok: false,
        code: 'conflict',
        message: `Cannot pause a goal with status '${existing.status}'; only 'active' goals are pausable.`,
      };
    }
    const goal = buildPausedGoal(existing);
    return { ok: true, goal, lineage: appendGoalEntry(lineage, goal, 'paused') };
  }
  const resumable = existing.status === 'paused' || (tokenBudget !== undefined && existing.status === 'budget_limited');
  if (!resumable) {
    return {
      ok: false,
      code: 'conflict',
      message: existing.status === 'budget_limited'
        ? `The goal used its ${existing.tokenBudget} token budget; resume it with a larger tokenBudget.`
        : `Cannot resume a goal with status '${existing.status}'; only 'paused' and 'budget_limited' goals are resumable.`,
    };
  }
  if (tokenBudget !== undefined && tokenBudget <= existing.tokensUsed) {
    return {
      ok: false,
      code: 'conflict',
      message: `The new tokenBudget must be above the ${existing.tokensUsed} tokens the goal used.`,
    };
  }
  const goal = buildResumedGoal(existing, Date.now(), tokenBudget);
  return { ok: true, goal, lineage: appendGoalEntry(lineage, goal, 'resumed') };
}

export interface GoalUpdatePlanInput extends GoalUpdatePatch {
  readonly goalId?: string;
}

/**
 * In-place revision policy for active/paused/blocked/budget_limited goals:
 * preserves `id` and accumulated usage counters, validates optional `goalId`
 * and `tokenBudget > tokensUsed`, and skips appending a redundant lineage entry
 * when the resulting goal is unchanged.
 */
export function planGoalUpdate(
  lineage: KodaXSessionLineage,
  input: GoalUpdatePlanInput,
  now: number = Date.now(),
): GoalPlan {
  const existing = readLatestGoalState(lineage);
  if (existing === null) {
    return { ok: false, code: 'conflict', message: 'No goal to update.' };
  }
  if (existing.status === 'complete') {
    return {
      ok: false,
      code: 'conflict',
      message: "Cannot update a goal with status 'complete'; create a new goal instead.",
    };
  }
  if (input.goalId !== undefined && existing.id !== input.goalId) {
    return {
      ok: false,
      code: 'conflict',
      message: `Goal '${input.goalId}' does not match the current goal '${existing.id}'.`,
    };
  }
  if (input.tokenBudget !== undefined && input.tokenBudget !== null && input.tokenBudget <= existing.tokensUsed) {
    return {
      ok: false,
      code: 'conflict',
      message: `The new tokenBudget must be above the ${existing.tokensUsed} tokens the goal used.`,
    };
  }
  const goal = buildUpdatedGoal(existing, input, now);
  if (
    goal.objective === existing.objective &&
    goal.tokenBudget === existing.tokenBudget &&
    goal.status === existing.status
  ) {
    return { ok: true, goal: existing, lineage };
  }
  return { ok: true, goal, lineage: appendGoalEntry(lineage, goal, 'updated') };
}
