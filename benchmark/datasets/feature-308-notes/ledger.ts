import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { calculateCost, getCostRate, type CostRate, type KodaXTokenUsage } from '@kodax-ai/llm';
import { MODEL_ALIASES, type ModelAlias } from '../../harness/aliases.js';

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function pricing(alias: ModelAlias): CostRate {
  const target = MODEL_ALIASES[alias];
  const direct = getCostRate(target.provider, target.model);
  if (direct !== undefined) return direct;
  const routed = alias === 'zhipu/glm52' ? getCostRate('zhipu-coding', 'glm-5.2') : undefined;
  if (routed === undefined) throw new Error(`feature-308 pricing unavailable for ${alias}`);
  return routed;
}

interface UsageForCost {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedReadTokens?: number;
  readonly cachedWriteTokens?: number;
}

export function estimateCost(alias: ModelAlias, usage: UsageForCost): number {
  return calculateCost(
    pricing(alias),
    usage.inputTokens,
    usage.outputTokens,
    usage.cachedReadTokens ?? 0,
    usage.cachedWriteTokens ?? 0,
  );
}

export type LedgerEntry =
  | { readonly event: 'requested'; readonly cellKey: string; readonly alias: ModelAlias; readonly estimatedInputTokens: number; readonly reservedOutputTokens: number }
  | { readonly event: 'completed'; readonly cellKey: string; readonly alias: ModelAlias; readonly usage: KodaXTokenUsage; readonly estimatedCostUsd: number }
  | { readonly event: 'failed'; readonly cellKey: string; readonly alias: ModelAlias; readonly error: string };

export interface LedgerState {
  readonly calls: number;
  /** Provider-reported tokens for completed calls, worst case (estimate + reserved output) otherwise. */
  readonly committedTokens: number;
  readonly committedUsd: number;
  readonly requestedCells: ReadonlySet<string>;
}

export function ledgerState(entries: readonly LedgerEntry[]): LedgerState {
  const completed = new Map<string, Extract<LedgerEntry, { event: 'completed' }>>();
  for (const entry of entries) if (entry.event === 'completed') completed.set(entry.cellKey, entry);
  let committedTokens = 0;
  let committedUsd = 0;
  const requestedCells = new Set<string>();
  for (const entry of entries) {
    if (entry.event !== 'requested') continue;
    requestedCells.add(entry.cellKey);
    const done = completed.get(entry.cellKey);
    const usage = done?.usage ?? { inputTokens: entry.estimatedInputTokens, outputTokens: entry.reservedOutputTokens };
    committedTokens += usage.inputTokens + usage.outputTokens;
    committedUsd += done?.estimatedCostUsd ?? estimateCost(entry.alias, usage);
  }
  return { calls: requestedCells.size, committedTokens, committedUsd, requestedCells };
}

export function readLedger(root: string): readonly LedgerEntry[] {
  const file = path.join(root, 'ledger.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0).map((line) => JSON.parse(line) as LedgerEntry);
}
