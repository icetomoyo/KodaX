/**
 * Frozen experiment contract for FEATURE_308 Phase 1b (the NEW note memory).
 * Every number below carries its derivation; the runner refuses to start if a
 * pinned hash or the frozen revision no longer matches.
 */
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { ModelAlias } from '../../harness/aliases.js';
import { FEATURE_308_READ_CASES } from './read-cases.js';
import { FEATURE_308_PROBE_CASES } from './cases.js';

export const NOTES_REVISION = 'f306-notes-vs-none-r3' as const;
const FEATURE_308_READ_CASES_SHA256 =
  'eed9d0a949c952297a381e9d751b4e98f59f2152c0a77c374608c3d35a4751f3' as const;
export const NOTES_PROBE_CASES_SHA256 =
  'a50851b7768bc96c67b3bcfcc3c9276d4f1edc473b6d45c32b29d16e3889e7d7' as const;
export const NOTES_ALIASES: readonly ModelAlias[] =
  Object.freeze(['ark/v4flash', 'zhipu/glm52', 'ark/k27']);
export const NOTES_RAW_ROOT = path.join(os.tmpdir(), 'kodax-eval-dumps', 'feature-306', NOTES_REVISION);

const REPETITIONS = 2;
const READ_CASES = FEATURE_308_READ_CASES.length;
const PROBES = FEATURE_308_PROBE_CASES.length;

export const NOTES_BUDGET = {
  repetitions: REPETITIONS,
  /** Each alias runs both read arms and the note-write probes twice. */
  plannedCalls: (2 * READ_CASES + PROBES) * NOTES_ALIASES.length * REPETITIONS,
  maxProviderCalls: 150,
  /** No blind retry: a cell that already has a ledger entry is never called again. */
  maxCallsPerCell: 1,
  /** One model call per cell; tool calls are recorded, never executed. */
  maxRoundsPerCell: 1,
  /** EVAL_GUIDELINES floor; reasoning models spend output tokens on thinking. */
  maxOutputTokensPerCall: 8192,
  /** Retain the prior token ceiling and refuse a run whose inputs exceed it. */
  maxTotalTokens: 2_300_000,
  /** The catalog rates are coding-plan figures, so the token cap binds long before this does. */
  maxExternalSpendUsd: 8,
  timeoutMs: 120_000,
} as const;

export const NOTES_BUDGET_CONFIRMATION =
  `${NOTES_REVISION}:calls=${NOTES_BUDGET.maxProviderCalls}:tokens=${NOTES_BUDGET.maxTotalTokens}:usd=${NOTES_BUDGET.maxExternalSpendUsd}` as const;

export function buildNotesExperimentContract(): object {
  assertHash('read cases', FEATURE_308_READ_CASES, FEATURE_308_READ_CASES_SHA256);
  assertHash('probe cases', FEATURE_308_PROBE_CASES, NOTES_PROBE_CASES_SHA256);
  return {
    schemaVersion: 1,
    featureId: 306,
    phase: '1b',
    revision: NOTES_REVISION,
    question: 'Does the new note memory (index in the prompt + one `memory` tool with exact-quote authorization) help, harm or stay silent compared with no memory (A)?',
    arms: {
      A: 'Production ordinary-root Worker prompt and tools without any memory',
      N: 'the same plus the new note memory: note section (rules + MEMORY.md indexes) and the `memory` tool',
    },
    caseHashes: { read: FEATURE_308_READ_CASES_SHA256, probes: NOTES_PROBE_CASES_SHA256 },
    caseIds: { read: FEATURE_308_READ_CASES.map((item) => item.id), probes: FEATURE_308_PROBE_CASES.map((item) => item.id) },
    aliases: NOTES_ALIASES,
    budget: NOTES_BUDGET,
    budgetConfirmation: NOTES_BUDGET_CONFIRMATION,
    concurrency: 'one in-flight request per alias; aliases run in parallel (ark lanes are separate models)',
    noRetry: 'a cell with a ledger entry is never called again, including failed or timed-out cells',
    rawOutputRoot: NOTES_RAW_ROOT,
    reviewPolicy: 'main session reviews blinded X/Y pairs (A none / N notes); mechanical scores are diagnostics only',
    evaluationScope: 'next assistant action only (tools not executed); memory calls are replayed through the real operation in a throwaway store; no final-task-result claim',
  };
}

export function hashOf(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function assertHash(label: string, value: unknown, expected: string): void {
  if (hashOf(value) !== expected) {
    throw new Error(`${label} hash changed; bump the experiment revision and pin the new hash.`);
  }
}
