import { describe, expect, it } from 'vitest';
import { appendGoalEntry, readLatestGoalState, type KodaXSessionLineage } from '@kodax-ai/agent';
import { planGoalCreate, planGoalUpdate } from './policy.js';
import {
  buildBlockedGoal,
  buildCompleteGoal,
  buildCreatedGoal,
  buildPausedGoal,
  buildUpdatedGoal,
  chargeGoalTokens,
} from './state.js';

const FIXED_NOW = Date.parse('2026-12-11T00:00:00Z');

function createEmptySessionLineage(): KodaXSessionLineage {
  return { version: 1, activeEntryId: null, entries: [] };
}

describe('buildUpdatedGoal', () => {
  it('revises objective and tokenBudget in place while preserving id and ledger counters', () => {
    const created = buildCreatedGoal('Ship v0.8.0', 10_000, FIXED_NOW);
    const charged = chargeGoalTokens(created, 2_500, FIXED_NOW + 100).nextState;
    const updated = buildUpdatedGoal(
      charged,
      { objective: '  Ship v0.8.0 with tests  ', tokenBudget: 25_000 },
      FIXED_NOW + 200,
    );

    expect(updated).toEqual({
      ...charged,
      objective: 'Ship v0.8.0 with tests',
      tokenBudget: 25_000,
      updatedAt: FIXED_NOW + 200,
    });
    expect(Object.isFrozen(updated)).toBe(true);
  });

  it('clears tokenBudget when null is provided', () => {
    const created = buildCreatedGoal('Ship v0.8.0', 10_000, FIXED_NOW);
    const updated = buildUpdatedGoal(created, { tokenBudget: null }, FIXED_NOW + 100);
    expect(updated.tokenBudget).toBeNull();
    expect(updated.objective).toBe('Ship v0.8.0');
  });

  it('moves budget_limited to paused when raising or clearing tokenBudget, and keeps budget_limited on objective-only edits', () => {
    const limited = chargeGoalTokens(buildCreatedGoal('Ship', 1_000, FIXED_NOW), 1_000, FIXED_NOW + 10).nextState;
    expect(limited.status).toBe('budget_limited');

    const objectiveOnly = buildUpdatedGoal(limited, { objective: 'Ship carefully' }, FIXED_NOW + 20);
    expect(objectiveOnly.status).toBe('budget_limited');
    expect(objectiveOnly.objective).toBe('Ship carefully');

    const raised = buildUpdatedGoal(limited, { tokenBudget: 2_000 }, FIXED_NOW + 30);
    expect(raised.status).toBe('paused');
    expect(raised.tokenBudget).toBe(2_000);
    expect(raised.tokensUsed).toBe(1_000);

    const cleared = buildUpdatedGoal(limited, { tokenBudget: null }, FIXED_NOW + 40);
    expect(cleared.status).toBe('paused');
    expect(cleared.tokenBudget).toBeNull();
  });

  it('preserves paused and blocked statuses and rejects complete goals or non-increasing budgets', () => {
    const created = buildCreatedGoal('Ship', 1_000, FIXED_NOW);
    const paused = buildPausedGoal(created, FIXED_NOW + 1);
    expect(buildUpdatedGoal(paused, { objective: 'Updated paused' }, FIXED_NOW + 2).status).toBe('paused');

    const blocked = buildBlockedGoal(created, 'waiting-approval', 3, FIXED_NOW + 1);
    const updatedBlocked = buildUpdatedGoal(blocked, { objective: 'Updated blocked' }, FIXED_NOW + 2);
    expect(updatedBlocked.status).toBe('blocked');
    expect(updatedBlocked.lastBlockerKind).toBe('waiting-approval');
    expect(updatedBlocked.blockerTurnCount).toBe(3);

    const complete = buildCompleteGoal(created, FIXED_NOW + 1);
    expect(() => buildUpdatedGoal(complete, { objective: 'Nope' }, FIXED_NOW + 2)).toThrow(/complete/);

    const used = chargeGoalTokens(created, 600, FIXED_NOW + 1).nextState;
    expect(() => buildUpdatedGoal(used, { tokenBudget: 600 }, FIXED_NOW + 2)).toThrow(/above the 600 tokens/);
  });
});

describe('planGoalUpdate', () => {
  it('updates active goal and appends a single updated lineage entry while skipping redundant no-op entries', () => {
    const empty = createEmptySessionLineage();
    const created = planGoalCreate(empty, 'Initial objective', 5_000);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const updated = planGoalUpdate(created.lineage, {
      goalId: created.goal.id,
      objective: 'Revised objective',
      tokenBudget: 8_000,
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.goal.id).toBe(created.goal.id);
    expect(updated.goal.objective).toBe('Revised objective');
    expect(updated.goal.tokenBudget).toBe(8_000);
    expect(updated.lineage.entries.length).toBe(created.lineage.entries.length + 1);
    expect(readLatestGoalState(updated.lineage)).toEqual(updated.goal);

    // Repeating the identical update is idempotent and does not append another lineage entry.
    const repeated = planGoalUpdate(updated.lineage, {
      goalId: created.goal.id,
      objective: 'Revised objective',
      tokenBudget: 8_000,
    });
    expect(repeated.ok).toBe(true);
    if (!repeated.ok) return;
    expect(repeated.lineage.entries.length).toBe(updated.lineage.entries.length);
  });

  it('returns conflict when no goal exists, goal is complete, goalId mismatches, or tokenBudget <= tokensUsed', () => {
    const empty = createEmptySessionLineage();
    expect(planGoalUpdate(empty, { objective: 'Anything' })).toMatchObject({ ok: false, code: 'conflict' });

    const created = planGoalCreate(empty, 'Initial', 1_000);
    if (!created.ok) throw new Error('expected ok');

    expect(planGoalUpdate(created.lineage, { goalId: 'wrong-id', objective: 'New' })).toMatchObject({
      ok: false,
      code: 'conflict',
    });

    const charged = chargeGoalTokens(created.goal, 1_000, FIXED_NOW + 10).nextState;
    const limitedLineage = appendGoalEntry(created.lineage, charged, 'budget_limited');
    expect(planGoalUpdate(limitedLineage, { tokenBudget: 1_000 })).toMatchObject({
      ok: false,
      code: 'conflict',
    });

    const raised = planGoalUpdate(limitedLineage, { tokenBudget: 2_000 });
    expect(raised.ok).toBe(true);
    if (!raised.ok) return;
    expect(raised.goal).toMatchObject({
      id: created.goal.id,
      status: 'paused',
      tokenBudget: 2_000,
      tokensUsed: 1_000,
    });

    const completedLineage = appendGoalEntry(
      created.lineage,
      buildCompleteGoal(created.goal, FIXED_NOW + 20),
      'complete',
    );
    expect(planGoalUpdate(completedLineage, { objective: 'Too late' })).toMatchObject({
      ok: false,
      code: 'conflict',
    });
  });
});
