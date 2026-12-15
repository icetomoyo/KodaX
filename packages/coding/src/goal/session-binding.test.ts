import { describe, expect, it, vi } from 'vitest';
import { createSessionLineage, readLatestGoalState, type KodaXSessionData } from '@kodax-ai/agent';
import { buildSessionGoalRuntimeBinding } from './session-binding.js';
import { withGoalBeforeNextTurn } from './lifecycle.js';

describe('Host session goal binding', () => {
  it('retains descendant usage after a failed turn settlement for the next active root', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    let data: KodaXSessionData = { messages, title: '', gitRoot: '', lineage: createSessionLineage(messages) };
    let failWrite = false;
    const pendingDescendantUsage = new Map<string, number>();
    const bind = () => buildSessionGoalRuntimeBinding({ sessionId: 'session', pendingDescendantUsage,
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        if (failWrite) throw new Error('Journal unavailable');
        data = { ...data, lineage: mutate(data.lineage!) }; return true;
      } }, hasPendingUserInput: () => false, getPermissionMode: () => 'full-access', assertWritable() {} });
    const first = (await bind())!;
    await first.goalContext.createGoal({ objective: 'Finish.', tokenBudget: 1000 });
    first.lifecycleCtx.chargeDescendantUsage!({ inputTokens: 1500, outputTokens: 0, totalTokens: 1500 });
    failWrite = true;

    await expect(withGoalBeforeNextTurn(first.lifecycleCtx, async () => [])({ transcript: [], iteration: 0 }))
      .rejects.toThrow('Journal unavailable');
    failWrite = false;
    const second = (await bind())!;
    await second.flushDescendantUsage!();
    await second.flushDescendantUsage!();

    expect(await second.goalContext.readGoal()).toMatchObject({ tokensUsed: 1500, status: 'budget_limited' });
  });

  it('lets the next active root settle a previous Run descendant without authorizing the old root to write', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    let data: KodaXSessionData = { messages, title: '', gitRoot: '', lineage: createSessionLineage(messages) };
    let activeOwner = 1;
    let writes = 0;
    const pendingDescendantUsage = new Map<string, number>();
    const bind = (owner: number) => buildSessionGoalRuntimeBinding({ sessionId: 'session', pendingDescendantUsage,
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        data = { ...data, lineage: mutate(data.lineage!) }; writes++; return true;
      } }, hasPendingUserInput: () => false, getPermissionMode: () => 'full-access',
      assertWritable() { if (activeOwner !== owner) throw new Error('Old owner'); } });
    const first = (await bind(1))!;
    await first.goalContext.createGoal({ objective: 'Finish.', tokenBudget: 1000 });
    const reportLateUsage = first.lifecycleCtx.chargeDescendantUsage!.capture!();
    activeOwner = 2;
    const second = (await bind(2))!;

    reportLateUsage({ inputTokens: 1200, outputTokens: 0, totalTokens: 1200 });
    expect(writes).toBe(1);
    await expect(first.flushDescendantUsage!()).rejects.toThrow('Old owner');
    await second.flushDescendantUsage!();
    await second.flushDescendantUsage!();

    expect(await second.goalContext.readGoal()).toMatchObject({ tokensUsed: 1200, status: 'budget_limited' });
    expect(writes).toBe(2);
  });

  it('only exposes goal tools when atomic journal storage is available', async () => {
    const common = { sessionId: 'session', hasPendingUserInput: () => false,
      getPermissionMode: () => undefined, assertWritable() {} };
    expect(await buildSessionGoalRuntimeBinding({ ...common, storage: { load: async () => null } })).toBeUndefined();
    await expect(buildSessionGoalRuntimeBinding({ ...common, storage: {
      load: async () => null, mutateLineage: async () => false,
    } })).rejects.toThrow('Session unavailable while binding goal tools');
  });

  it('refreshes current state and rejects missing reads or failed journal commits', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    let data: KodaXSessionData | null = { messages, title: '', gitRoot: '' };
    let found = true;
    const binding = await buildSessionGoalRuntimeBinding({ sessionId: 'session',
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        if (found && data) data = { ...data, lineage: mutate(data.lineage ?? createSessionLineage(data.messages)) };
        return found;
      } }, hasPendingUserInput: () => false, getPermissionMode: () => undefined, assertWritable() {} });
    found = false;
    await expect(binding!.goalContext.createGoal({ objective: 'Verify.' })).rejects.toThrow('Session unavailable while persisting goal state');
    expect(binding!.lifecycleCtx.getGoal()).toBeNull();
    found = true;
    await binding!.goalContext.createGoal({ objective: 'Verify.' });
    expect(await binding!.goalContext.requestBlocked('missing-evidence')).toMatchObject({ ok: false });
    await binding!.refresh!();
    expect(binding!.lifecycleCtx.getGoal()?.blockerTurnCount).toBe(1);
    data = null;
    await expect(binding!.goalContext.readGoal()).rejects.toThrow('Session unavailable while reading goal state');
  });

  it('serializes parallel goal claims so only one active goal is created', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    let data: KodaXSessionData = { messages, title: '', gitRoot: '', lineage: createSessionLineage(messages) };
    const binding = await buildSessionGoalRuntimeBinding({ sessionId: 'session',
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        data = { ...data, lineage: mutate(data.lineage!) }; return true;
      } }, hasPendingUserInput: () => false, getPermissionMode: () => 'full-access', assertWritable() {} });
    const results = await Promise.allSettled([
      binding!.goalContext.createGoal({ objective: 'First.' }),
      binding!.goalContext.createGoal({ objective: 'Second.' }),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
  });
  it('mutates the latest lineage without replacing intervening transcript or UI state', async () => {
    let data: KodaXSessionData = { messages: [{ role: 'user', content: 'Original task.' }],
      title: 'Original', gitRoot: '', lineage: createSessionLineage([{ role: 'user', content: 'Original task.' }]) };
    const binding = await buildSessionGoalRuntimeBinding({ sessionId: 'session',
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        data = { ...data, lineage: mutate(data.lineage!) }; return true;
      } }, hasPendingUserInput: () => false, getPermissionMode: () => 'full-access', assertWritable() {} });
    data = { ...data, messages: [...data.messages, { role: 'assistant', content: 'Concurrent result.' }],
      uiHistory: [{ type: 'info', text: 'Concurrent notice.' }] };
    await binding!.goalContext.createGoal({ objective: 'Check all requirements.' });
    expect(data.messages.at(-1)?.content).toBe('Concurrent result.');
    expect(data.uiHistory?.[0]).toMatchObject({ text: 'Concurrent notice.' });
    expect(await binding!.goalContext.requestComplete()).toEqual({ ok: true });
    expect((await binding!.goalContext.readGoal())?.status).toBe('complete');
  });

  it('keeps cached state unchanged when a journal commit fails and propagates cancellation', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    const data: KodaXSessionData = { messages, title: '', gitRoot: '', lineage: createSessionLineage(messages) };
    let cancelled = false;
    const binding = await buildSessionGoalRuntimeBinding({ sessionId: 'session',
      storage: { load: async () => data, mutateLineage: async (_id, mutate) => {
        mutate(data.lineage!); throw new Error('Journal write failed');
      } }, hasPendingUserInput: () => false, getPermissionMode: () => 'full-access',
      assertWritable() { if (cancelled) throw new Error('Cancelled'); } });
    await expect(binding!.goalContext.createGoal({ objective: 'Verify.' })).rejects.toThrow('Journal write failed');
    expect(binding!.lifecycleCtx.getGoal()).toBeNull();
    cancelled = true;
    await expect(binding!.goalContext.createGoal({ objective: 'Verify.' })).rejects.toThrow('Cancelled');
    expect(binding!.lifecycleCtx.getGoal()).toBeNull();
  });

  it('prefers readGoalState over full load() during bind and refresh while preserving goal lifecycle and missing-session errors', async () => {
    const messages = [{ role: 'user' as const, content: 'Task.' }];
    let data: KodaXSessionData | null = { messages, title: '', gitRoot: '', lineage: createSessionLineage(messages) };
    const load = vi.fn(async () => data);
    const readGoalState = vi.fn(async () => (
      data === null
        ? { found: false as const }
        : { found: true as const, goal: readLatestGoalState(data.lineage!) }
    ));
    const binding = (await buildSessionGoalRuntimeBinding({
      sessionId: 'session',
      storage: {
        load,
        readGoalState,
        mutateLineage: async (_id, mutate) => {
          if (!data) return false;
          data = { ...data, lineage: mutate(data.lineage!) };
          return true;
        },
      },
      hasPendingUserInput: () => false,
      getPermissionMode: () => 'full-access',
      assertWritable() {},
    }))!;

    expect(load).not.toHaveBeenCalled();
    expect(readGoalState).toHaveBeenCalledTimes(1);
    await binding.goalContext.createGoal({ objective: 'Ship Batch 5.2', tokenBudget: 5000 });
    await binding.refresh!();
    expect(binding.lifecycleCtx.getGoal()).toMatchObject({ objective: 'Ship Batch 5.2', status: 'active' });
    expect(await binding.goalContext.requestComplete()).toEqual({ ok: true });
    expect(await binding.goalContext.readGoal()).toMatchObject({ status: 'complete' });
    expect(load).not.toHaveBeenCalled();

    data = null;
    await expect(binding.refresh!()).rejects.toThrow('Session unavailable while reading goal state');
  });
});
