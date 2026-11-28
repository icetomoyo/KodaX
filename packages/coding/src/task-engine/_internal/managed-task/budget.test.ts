import { describe, expect, it, vi } from 'vitest';
import type { KodaXEvents, KodaXManagedWorkBudget } from '../../../types.js';
import { DEFAULT_MANAGED_WORK_BUDGET, GLOBAL_WORK_BUDGET_INCREMENT } from '../constants.js';
import { needsMoreWorkBudget, requestMoreWorkBudget } from './budget.js';

type AskUser = NonNullable<KodaXEvents['askUser']>;
type AskUserOptions = Parameters<AskUser>[0];

const ledger = (spentBudget: number, totalBudget = DEFAULT_MANAGED_WORK_BUDGET): KodaXManagedWorkBudget => ({
  totalBudget, spentBudget, currentHarness: 'H0_DIRECT',
});

function asking(answer: string) {
  const asked: AskUserOptions[] = [];
  const askUser = vi.fn(async (options: AskUserOptions) => { asked.push(options); return answer; });
  return { asked, events: { askUser: askUser as unknown as AskUser } satisfies KodaXEvents };
}

describe('managed work budget', () => {
  it('asks at 450 of the default 500 turns and grants another 500', () => {
    expect(DEFAULT_MANAGED_WORK_BUDGET).toBe(500);
    expect(GLOBAL_WORK_BUDGET_INCREMENT).toBe(500);
    expect(needsMoreWorkBudget(ledger(449))).toBe(false);
    expect(needsMoreWorkBudget(ledger(450))).toBe(true);
  });

  it('words the Chinese dialog in turns only, without handoff rounds or English notes', async () => {
    const { asked, events } = asking('continue');
    const budget = ledger(450);

    expect(await requestMoreWorkBudget(events, budget, '帮我重构这个模块')).toBe('approved');

    const options = asked[0]?.options ?? [];
    const text = [asked[0]?.question, ...options.flatMap(option => [option.label, option.description])].join(' ');
    expect(asked[0]?.question).toBe('本次 AMA 运行已用 450/500 轮（含子代理），是否再追加 500 轮？');
    expect(text).not.toMatch(/工作单元|\/8|[A-Za-z]{4,}/);
    expect(budget.totalBudget).toBe(1000);
    expect(needsMoreWorkBudget(budget)).toBe(false);
  });

  it('words the English dialog in turns', async () => {
    const { asked, events } = asking('stop');
    const budget = ledger(460);

    expect(await requestMoreWorkBudget(events, budget, 'Refactor this module')).toBe('denied');

    expect(asked[0]?.question).toBe('This AMA run has used 460/500 model turns, including subagents. Add 500 more turns?');
    expect(JSON.stringify(asked[0])).not.toMatch(/work units|round \d+\/\d+|Latest note/);
    expect(budget.totalBudget).toBe(500);
    expect(needsMoreWorkBudget(budget)).toBe(false);
  });

  it('extends silently when the host cannot ask, so a headless run is never blocked', async () => {
    const budget = ledger(450);

    expect(await requestMoreWorkBudget({}, budget, 'task')).toBe('approved');

    expect(budget.totalBudget).toBe(1000);
  });
});
