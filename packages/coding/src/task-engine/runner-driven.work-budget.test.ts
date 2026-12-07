import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isRunnerIterationLimitError } from '@kodax-ai/agent';
import type { KodaXStreamResult } from '@kodax-ai/llm';
import type { KodaXEvents, KodaXManagedWorkBudget, KodaXOptions } from '../types.js';
import { runManagedTaskViaRunner } from './runner-driven.js';

type AskUser = NonNullable<KodaXEvents['askUser']>;
type AskUserOptions = Parameters<AskUser>[0];

let workspace: string;

beforeAll(async () => {
  // The fake model below repeats the same failing reads for hundreds of
  // turns, which the deterministic loop circuit breaker ends first. These
  // tests measure the work budget, so the stall detector is off here.
  vi.stubEnv('KODAX_STALL_DETECT', '0');
  workspace = await mkdtemp(path.join(os.tmpdir(), 'kodax-work-budget-'));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

function options(events: KodaXEvents, managedWorkBudget: KodaXManagedWorkBudget): KodaXOptions {
  return {
    provider: 'anthropic',
    context: {
      gitRoot: workspace, executionCwd: workspace, managedTaskWorkspaceDir: workspace,
      repoIntelligenceMode: 'off', managedWorkBudget,
    },
    events,
  };
}

/** A tool-dense model: three reads per turn until `textAt`, then a final answer. */
function toolDenseStream(textAt = Number.POSITIVE_INFINITY) {
  let turn = 0;
  return vi.fn(async (): Promise<KodaXStreamResult> => {
    turn += 1;
    if (turn >= textAt) return { textBlocks: [{ type: 'text', text: 'Done.' }], toolBlocks: [], thinkingBlocks: [] };
    const toolBlocks = [1, 2, 3].map(index => ({
      type: 'tool_use' as const, id: `read-${turn}-${index}`, name: 'read',
      input: { path: path.join(workspace, `missing-${index}.txt`) },
    }));
    return { textBlocks: [], toolBlocks, thinkingBlocks: [] };
  });
}

const freshBudget = (): KodaXManagedWorkBudget => ({ totalBudget: 500, spentBudget: 0, currentHarness: 'H0_DIRECT' });

describe('managed work budget in a tool-dense Run', () => {
  it('asks only at turn 450 and ends the Run when the user stops', async () => {
    const stream = toolDenseStream();
    const asked: AskUserOptions[] = [];
    const askUser = vi.fn(async (question: AskUserOptions) => {
      asked.push(question);
      return 'stop';
    });

    const result = await runManagedTaskViaRunner(
      options({ askUser: askUser as unknown as AskUser }, freshBudget()), 'Inspect the files.', stream);

    expect(asked).toHaveLength(1);
    expect(asked[0]?.question).toContain('450/500');
    expect(stream).toHaveBeenCalledTimes(450);
    expect(result.limitReached).toBe(true);
  }, 120_000);

  it('keeps going past the 500-turn runaway fuse after the user grants more turns', async () => {
    const stream = toolDenseStream(520);
    const askUser = vi.fn(async () => 'continue');
    const budget = freshBudget();

    const result = await runManagedTaskViaRunner(
      options({ askUser: askUser as unknown as AskUser }, budget), 'Inspect the files.', stream);

    expect(askUser).toHaveBeenCalledOnce();
    expect(stream).toHaveBeenCalledTimes(520);
    expect(budget).toMatchObject({ totalBudget: 1000, spentBudget: 520 });
    expect(result.success).toBe(true);
  }, 120_000);

  it('still stops a headless run at the runaway fuse', async () => {
    const stream = toolDenseStream();

    await expect(runManagedTaskViaRunner(options({}, freshBudget()), 'Inspect the files.', stream))
      .rejects.toSatisfy(isRunnerIterationLimitError);

    expect(stream).toHaveBeenCalledTimes(500);
  }, 120_000);

  it('extends the budget without asking when the host has no askUser', async () => {
    const stream = toolDenseStream(460);
    const budget = freshBudget();

    const result = await runManagedTaskViaRunner(options({}, budget), 'Inspect the files.', stream);

    expect(stream).toHaveBeenCalledTimes(460);
    expect(budget.totalBudget).toBe(1000);
    expect(result.success).toBe(true);
  }, 120_000);
});
