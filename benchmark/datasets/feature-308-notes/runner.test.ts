import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const runOneShotMock = vi.hoisted(() => vi.fn());
vi.mock('../../harness/harness.js', () => ({ runOneShot: runOneShotMock }));

import { ledgerState, type LedgerEntry } from './ledger.js';
import { FEATURE_308_PROBE_CASES } from './cases.js';
import { MODEL_ALIASES } from '../../harness/aliases.js';
import {
  NOTES_ALIASES,
  NOTES_BUDGET,
  NOTES_BUDGET_CONFIRMATION,
  buildNotesExperimentContract,
} from './experiment-contract.js';
import { armOrder, assertLedgerAllows, deriveTokenBudget, pack, plannedCells, prepare, run } from './runner.js';

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'f306-notes-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); runOneShotMock.mockReset(); });

describe('experiment contract', () => {
  it('pins the case hashes and plans exactly the budgeted number of calls', () => {
    expect(() => buildNotesExperimentContract()).not.toThrow();
    expect(plannedCells()).toHaveLength(NOTES_BUDGET.plannedCalls);
    expect(new Set(plannedCells().map((cell) => cell.key)).size).toBe(NOTES_BUDGET.plannedCalls);
    expect(NOTES_BUDGET.maxProviderCalls).toBeGreaterThanOrEqual(NOTES_BUDGET.plannedCalls);
  });

  it('compares note and no-memory read cells for each alias and runs write probes only with notes', () => {
    const cells = plannedCells();
    expect(cells.filter((cell) => cell.kind === 'probe').every((cell) => cell.arm === 'N')).toBe(true);
    const baselineAliases = new Set(cells.filter((cell) => cell.arm !== 'N').map((cell) => cell.alias));
    expect([...baselineAliases]).toEqual(NOTES_ALIASES);
    expect(new Set(cells.map((cell) => cell.arm))).toEqual(new Set(['A', 'N']));
    expect(cells.filter((cell) => cell.kind === 'probe')).toHaveLength(FEATURE_308_PROBE_CASES.length * 3 * NOTES_BUDGET.repetitions);
  });
});

describe('budget guards', () => {
  const cell = { key: 'k', alias: 'ark/v4flash' as const, estimatedInputTokens: 10_000 };
  const state = (over: Partial<{ calls: number; committedTokens: number; committedUsd: number; requested: string[] }> = {}) => ({
    calls: over.calls ?? 0,
    committedTokens: over.committedTokens ?? 0,
    committedUsd: over.committedUsd ?? 0,
    requestedCells: new Set(over.requested ?? []),
  });

  it('refuses a repeated cell, the call cap and the token cap', () => {
    expect(() => assertLedgerAllows(state(), cell)).not.toThrow();
    expect(() => assertLedgerAllows(state({ requested: ['k'] }), cell)).toThrow('per-cell');
    expect(() => assertLedgerAllows(state({ calls: NOTES_BUDGET.maxProviderCalls }), cell)).toThrow('call cap');
    expect(() => assertLedgerAllows(state({ committedTokens: NOTES_BUDGET.maxTotalTokens }), cell)).toThrow('token cap');
  });

  it('counts a requested-but-unfinished call at its worst case and a completed call at actual usage', () => {
    const entries: LedgerEntry[] = [
      { event: 'requested', cellKey: 'a', alias: 'ark/v4flash', estimatedInputTokens: 1000, reservedOutputTokens: 8192 },
      { event: 'completed', cellKey: 'a', alias: 'ark/v4flash', usage: { inputTokens: 900, outputTokens: 50, totalTokens: 950 }, estimatedCostUsd: 0 },
      { event: 'requested', cellKey: 'b', alias: 'ark/v4flash', estimatedInputTokens: 2000, reservedOutputTokens: 8192 },
      { event: 'failed', cellKey: 'b', alias: 'ark/v4flash', error: 'timeout' },
    ];
    const state = ledgerState(entries);
    expect(state.calls).toBe(2);
    expect(state.committedTokens).toBe(950 + 2000 + 8192);
    expect([...state.requestedCells]).toEqual(['a', 'b']);
  });

  it('derives the token budget as 1.25 x (input + expected output), rounded up to 50k', () => {
    const derived = deriveTokenBudget([{ estimatedInputTokens: 100_000 }, { estimatedInputTokens: 100_000 }]);
    expect(derived.derivedMaxTotalTokens).toBe(300_000);
  });
});

describe('paid run gate', () => {
  it('needs the exact confirmation string and makes no provider call without it', async () => {
    await expect(run({ confirmBudget: 'yes', rawRoot: root })).rejects.toThrow(NOTES_BUDGET_CONFIRMATION);
    expect(runOneShotMock).not.toHaveBeenCalled();
  });
});

describe('blinding', () => {
  it('packs a complete pair from the selected raw directory and reports incomplete pairs', async () => {
    const alias = NOTES_ALIASES[0]!;
    const directory = path.join(root, 'cells', alias.replace('/', '_'));
    await mkdir(directory, { recursive: true });
    const pair = plannedCells().filter(cell => cell.alias === alias && cell.caseId === 'c1' && cell.repetition === 1);
    for (const cell of pair) {
      await writeFile(path.join(directory, `${cell.key}.json`), JSON.stringify({
        cell, response: { text: 'Inspect the code.', toolCalls: [] },
      }));
    }
    const summary = await pack(root);
    expect(summary.readPacks).toBe(1);
    expect(summary.missing.length).toBeGreaterThan(0);
    const evidence = JSON.parse(await readFile(path.join(root, 'main-session-review', 'evidence.json'), 'utf8'));
    expect(evidence[0]).toHaveProperty('X.text', 'Inspect the code.');
    expect(evidence[0]).toHaveProperty('Y.text', 'Inspect the code.');
    expect(evidence[0]).not.toHaveProperty('Z');
    expect(runOneShotMock).not.toHaveBeenCalled();
  });

  it('orders the two arms deterministically and as a permutation', () => {
    const order = armOrder('ark_v4flash__c1__rep1');
    expect([...order].sort()).toEqual(['A', 'N']);
    expect(armOrder('ark_v4flash__c1__rep1')).toEqual(order);
  });
});

describe('prepare', () => {
  // The experiment is frozen as the FEATURE_308 record. Production prompts have
  // moved on since, so its inputs no longer match; a paid run must refuse
  // instead of spending on inputs nobody confirmed.
  it('refuses a paid run, with no provider call, once production inputs no longer match the frozen experiment', async () => {
    const summary = await prepare(root);
    expect(summary.cells).toBe(NOTES_BUDGET.plannedCalls);
    expect(summary.frozenCoversDerived).toBe(false);
    for (const alias of NOTES_ALIASES) vi.stubEnv(MODEL_ALIASES[alias].apiKeyEnv, 'test-key');
    try {
      await expect(run({ confirmBudget: NOTES_BUDGET_CONFIRMATION, rawRoot: root }))
        .rejects.toThrow(/no longer match the frozen experiment/);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(runOneShotMock).not.toHaveBeenCalled();
  }, 300_000);
});
