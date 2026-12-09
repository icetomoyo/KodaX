import { createHash } from 'node:crypto';
import type { KodaXContentBlock, KodaXMessage } from '@kodax-ai/llm';
import type {
  KodaXSessionEntry,
  KodaXSessionLineage,
  KodaXSessionMessageEntry,
} from '../types.js';
import { COMPACTION_SUMMARY_PREFIX } from './compaction/compaction.js';
import { projectVisualInputContent } from '../media/visual-input-display.js';

export type KodaXSessionHistoryScope = 'compacted' | 'all';
export type KodaXSessionHistorySource = 'user' | 'assistant' | 'system' | 'tool' | 'child_task';

export interface KodaXSessionHistorySearchOptions {
  query: string;
  limit?: number;
  role?: KodaXMessage['role'];
  scope?: KodaXSessionHistoryScope;
}

export interface KodaXSessionHistoryHit {
  entryId: string;
  /** Version of this entry's visible evidence, independent of normal tail appends. */
  entryRevision?: string;
  logicalId?: string;
  sourceEntryId?: string;
  timestamp: string;
  role: KodaXMessage['role'];
  source: KodaXSessionHistorySource;
  active: boolean;
  score: number;
  snippet: string;
  citation: string;
}

export interface KodaXSessionHistorySearchResult {
  revision: string;
  hits: KodaXSessionHistoryHit[];
  /** Entries that match any query term, before the hit limit is applied. */
  totalHits: number;
  /** Entries that contain the whole query, before the hit limit is applied. */
  exactHits: number;
}

/** @internal Cooperative control used by Runtime history reads. */
export interface KodaXSessionHistorySearchControl {
  readonly revision: string;
  checkpoint(): void;
  yieldControl(): Promise<void>;
}

export interface KodaXSessionHistoryReadOptions {
  entryId: string;
  /** A hit's entryRevision, or the legacy strict whole-history revision. */
  revision?: string;
  offset?: number;
  maxChars?: number;
}

export type KodaXSessionHistoryReadResult =
  | { status: 'not_found'; revision: string; entryId: string }
  | { status: 'stale'; revision: string; entryId: string; entryRevision?: string }
  | {
    status: 'ok';
    revision: string;
    entryRevision?: string;
    entryId: string;
    content: string;
    offset: number;
    nextOffset: number | null;
    totalChars: number;
    redactedBlockCount: number;
    citation: string;
  };

interface VisibleMessage {
  text: string;
  redactedBlockCount: number;
  source: KodaXSessionHistorySource;
}

const DEFAULT_SEARCH_LIMIT = 8;
const MAX_SEARCH_LIMIT = 20;
const DEFAULT_READ_CHARS = 6_000;
const MAX_READ_CHARS = 12_000;
const SNIPPET_CHARS = 320;
const LEGACY_COMPACTION_SUMMARY_MARKER = COMPACTION_SUMMARY_PREFIX.trimEnd();
const MIN_METADATA_QUERY_LENGTH = 8;
const MAX_COOPERATIVE_SEARCH_QUERY_CHARS = 16 * 1024;
const MAX_COOPERATIVE_SEARCH_QUERY_TERMS = 128;
const COOPERATIVE_SEARCH_BATCH_SIZE = 16;

function boundedInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value!)));
}

function visibleToolResult(block: Extract<KodaXContentBlock, { type: 'tool_result' }>): string {
  if (typeof block.content === 'string') return block.content;
  return block.content
    .map((item) => item.type === 'text' ? item.text : item.type === 'video' ? `[video: ${item.path}]` : `[image: ${item.path}]`)
    .join('\n');
}

/** Ids of the calls made with the named tools, so those calls and their results can be left out of evidence. */
function toolUseIdsNamed(lineage: KodaXSessionLineage, names: readonly string[]): Set<string> {
  const ids = new Set<string>();
  if (names.length === 0) return ids;
  for (const entry of lineage.entries) {
    if (entry.type !== 'message' || typeof entry.message.content === 'string') continue;
    for (const block of entry.message.content) {
      if (block.type === 'tool_use' && names.includes(block.name)) ids.add(block.id);
    }
  }
  return ids;
}

function visibleMessage(message: KodaXMessage, skipToolUseIds?: ReadonlySet<string>): VisibleMessage {
  if (typeof message.content === 'string') {
    return {
      text: message.content,
      redactedBlockCount: 0,
      source: message._taskResult || message._taskResults ? 'child_task' : message.role,
    };
  }

  if (message.role === 'user' && message.content.some(block => block.type === 'image')
    && message.content.every(block => block.type === 'text' || block.type === 'image')) {
    return { text: projectVisualInputContent(message.content).text, redactedBlockCount: 0, source: 'user' };
  }

  const parts: string[] = [];
  let redactedBlockCount = 0;
  let hasToolEvidence = false;
  for (const block of message.content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text);
        break;
      case 'tool_use':
        if (skipToolUseIds?.has(block.id)) break;
        hasToolEvidence = true;
        parts.push(`[tool_use ${block.name}] ${JSON.stringify(block.input)}`);
        break;
      case 'tool_result':
        if (skipToolUseIds?.has(block.tool_use_id)) break;
        hasToolEvidence = true;
        parts.push(`[tool_result ${block.tool_use_id}] ${visibleToolResult(block)}`);
        break;
      case 'image':
        parts.push(`[image: ${block.path}]`);
        break;
      case 'video':
        parts.push(`[video: ${block.path}]`);
        break;
      case 'thinking':
      case 'redacted_thinking':
        redactedBlockCount += 1;
        break;
      case 'cache-boundary':
        break;
      default: {
        const exhaustive: never = block;
        return exhaustive;
      }
    }
  }
  return {
    text: parts.join('\n'),
    redactedBlockCount,
    source: message._taskResult || message._taskResults
      ? 'child_task'
      : hasToolEvidence ? 'tool' : message.role,
  };
}

function historyRevision(lineage: KodaXSessionLineage): string {
  const hash = createHash('sha256');
  hash.update(lineage.activeEntryId ?? '');
  for (const entry of lineage.entries) {
    hash.update('\0');
    hash.update(JSON.stringify(entry));
  }
  return `sha256:${hash.digest('hex')}`;
}

/** Bind exactly the readable evidence and its identity/provenance, never hidden reasoning. */
function entryEvidenceRevision(entry: KodaXSessionMessageEntry, visible: VisibleMessage): string {
  const identity = { id: entry.id, parentId: entry.parentId, timestamp: entry.timestamp,
    logicalId: entry.logicalId, sourceEntryId: entry.sourceEntryId,
    role: entry.message.role, source: entry.message._source, synthetic: entry.message._synthetic ?? false };
  return `entry:sha256:${createHash('sha256').update(JSON.stringify([identity, visible])).digest('hex')}`;
}

function normalized(value: string): string {
  return value.normalize('NFKC').toLowerCase();
}

function lexicalTerms(value: string): string[] {
  const terms = normalized(value).match(/[\p{L}\p{N}_-]+/gu) ?? [];
  return [...new Set(terms.filter((term) => term.length > 1))];
}

function scoreText(
  text: string,
  metadata: string,
  query: string,
  queryTerms: readonly string[],
  documentFrequency: ReadonlyMap<string, number>,
  documentCount: number,
): number {
  const haystack = normalized(text);
  const normalizedMetadata = normalized(metadata);
  const needle = normalized(query).trim();
  if (!needle) return 0;
  let score = haystack.includes(needle) ? 1_000 + Math.min(needle.length, 200) : 0;
  if (needle.length >= MIN_METADATA_QUERY_LENGTH && normalizedMetadata.includes(needle)) {
    score += 1_500 + Math.min(needle.length, 200);
  }
  let matchedTerms = 0;
  for (const term of queryTerms) {
    const inText = haystack.includes(term);
    if (!inText) continue;
    matchedTerms += 1;
    const frequency = documentFrequency.get(term) ?? documentCount;
    const inverseFrequency = Math.log((documentCount + 1) / (frequency + 1)) + 1;
    score += Math.round((20 + Math.min(term.length, 20)) * inverseFrequency);
  }
  if (queryTerms.length > 0) score += Math.round((matchedTerms / queryTerms.length) * 100);
  return score;
}

async function scoreTextCooperatively(
  haystack: string,
  normalizedMetadata: string,
  needle: string,
  queryTerms: readonly string[],
  documentFrequency: ReadonlyMap<string, number>,
  documentCount: number,
  control: KodaXSessionHistorySearchControl,
): Promise<number> {
  if (!needle) return 0;
  let score = haystack.includes(needle) ? 1_000 + Math.min(needle.length, 200) : 0;
  if (needle.length >= MIN_METADATA_QUERY_LENGTH && normalizedMetadata.includes(needle)) {
    score += 1_500 + Math.min(needle.length, 200);
  }
  let matchedTerms = 0;
  for (let index = 0; index < queryTerms.length; index += 1) {
    control.checkpoint();
    if (index > 0 && index % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
      await control.yieldControl();
    }
    const term = queryTerms[index]!;
    if (!haystack.includes(term)) continue;
    matchedTerms += 1;
    const frequency = documentFrequency.get(term) ?? documentCount;
    const inverseFrequency = Math.log((documentCount + 1) / (frequency + 1)) + 1;
    score += Math.round((20 + Math.min(term.length, 20)) * inverseFrequency);
  }
  if (queryTerms.length > 0) score += Math.round((matchedTerms / queryTerms.length) * 100);
  return score;
}

function containsWholeQuery(normalizedText: string, normalizedMetadata: string, needle: string): boolean {
  return normalizedText.includes(needle)
    || (needle.length >= MIN_METADATA_QUERY_LENGTH && normalizedMetadata.includes(needle));
}

function snippet(text: string, query: string): string {
  if (text.length <= SNIPPET_CHARS) return text;
  const index = normalized(text).indexOf(normalized(query).trim());
  const start = index < 0 ? 0 : Math.max(0, index - Math.floor(SNIPPET_CHARS / 3));
  const end = Math.min(text.length, start + SNIPPET_CHARS);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

interface ActiveLineageIds {
  readonly activeIds: Set<string>;
  readonly ancestorIds: Set<string>;
}

function isHistoryNavigableEntry(entry: KodaXSessionEntry): boolean {
  return entry.type !== 'label'
    && entry.type !== 'goal'
    && entry.type !== 'client_notice'
    && entry.type !== 'memory_outcome_digest'
    && entry.type !== 'memory_review_receipt'
    && entry.type !== 'rewind_marker';
}

function recordCompactionPredecessor(
  entry: KodaXSessionEntry,
  indexById: ReadonlyMap<string, number>,
  compactionRoots: string[],
  legacyCutoff: number,
): number {
  if (entry.type !== 'compaction' || entry.reason === 'rewind') return legacyCutoff;
  if (entry.compactedFromEntryId) {
    compactionRoots.push(entry.compactedFromEntryId);
    return legacyCutoff;
  }
  if (entry.parentId === null) {
    const index = indexById.get(entry.id) ?? -1;
    return Math.max(legacyCutoff, index);
  }
  return legacyCutoff;
}

/**
 * When `applySessionCompaction` is called with kept messages that do not begin
 * with the rendered compaction summary, the compaction entry sits immediately
 * before the new island root (`parentId: null`) with `firstKeptEntryId: undefined`
 * and no navigable children. Recognize that paired compaction anchor so compacted
 * ancestors stay reachable while abandoned sibling branches remain excluded.
 */
function detachedCompactionAnchorForRoot(
  lineage: KodaXSessionLineage,
  root: KodaXSessionEntry,
  indexById: ReadonlyMap<string, number>,
  parentsWithChildren: ReadonlySet<string>,
): KodaXSessionEntry | undefined {
  if (root.parentId !== null || root.type === 'compaction') return undefined;
  const rootIndex = indexById.get(root.id);
  if (rootIndex === undefined || rootIndex <= 0) return undefined;
  const prev = lineage.entries[rootIndex - 1];
  if (
    prev?.type === 'compaction'
    && prev.reason !== 'rewind'
    && prev.parentId === null
    && prev.firstKeptEntryId === undefined
    && !parentsWithChildren.has(prev.id)
  ) {
    return prev;
  }
  return undefined;
}

/**
 * Resolve the active branch path (`activeIds`) and all compacted ancestors on the
 * active branch (`ancestorIds`). Sibling branches abandoned via `session.branch.select`
 * are excluded so edits/retries never leak back as compacted history.
 */
function collectActiveLineageIds(lineage: KodaXSessionLineage): ActiveLineageIds {
  const byId = new Map<string, KodaXSessionEntry>();
  const indexById = new Map<string, number>();
  const parentsWithChildren = new Set<string>();
  for (let index = 0; index < lineage.entries.length; index += 1) {
    const entry = lineage.entries[index]!;
    if (isHistoryNavigableEntry(entry)) {
      byId.set(entry.id, entry);
      indexById.set(entry.id, index);
      if (entry.parentId !== null) parentsWithChildren.add(entry.parentId);
    }
  }
  const activeIds = new Set<string>();
  const ancestorIds = new Set<string>();
  const compactionRoots: string[] = [];
  let legacyCutoff = -1;

  let current = lineage.activeEntryId ? byId.get(lineage.activeEntryId) : undefined;
  while (current !== undefined && !activeIds.has(current.id)) {
    activeIds.add(current.id);
    ancestorIds.add(current.id);
    legacyCutoff = recordCompactionPredecessor(current, indexById, compactionRoots, legacyCutoff);
    const detachedAnchor = detachedCompactionAnchorForRoot(lineage, current, indexById, parentsWithChildren);
    if (detachedAnchor && !ancestorIds.has(detachedAnchor.id)) {
      ancestorIds.add(detachedAnchor.id);
      legacyCutoff = recordCompactionPredecessor(detachedAnchor, indexById, compactionRoots, legacyCutoff);
    }
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  while (compactionRoots.length > 0) {
    let predecessor = byId.get(compactionRoots.pop()!);
    while (predecessor !== undefined && !ancestorIds.has(predecessor.id)) {
      ancestorIds.add(predecessor.id);
      legacyCutoff = recordCompactionPredecessor(predecessor, indexById, compactionRoots, legacyCutoff);
      const detachedAnchor = detachedCompactionAnchorForRoot(lineage, predecessor, indexById, parentsWithChildren);
      if (detachedAnchor && !ancestorIds.has(detachedAnchor.id)) {
        ancestorIds.add(detachedAnchor.id);
        legacyCutoff = recordCompactionPredecessor(detachedAnchor, indexById, compactionRoots, legacyCutoff);
      }
      predecessor = predecessor.parentId ? byId.get(predecessor.parentId) : undefined;
    }
  }

  // Legacy compactions created before `compactedFromEntryId` existed have no
  // explicit predecessor pointer; retain navigable entries preceding that
  // compaction node while still excluding any later abandoned branches.
  if (legacyCutoff > 0) {
    for (let index = 0; index < legacyCutoff; index += 1) {
      const entry = lineage.entries[index]!;
      if (isHistoryNavigableEntry(entry)) ancestorIds.add(entry.id);
    }
  }

  return { activeIds, ancestorIds };
}

async function collectActiveLineageIdsCooperatively(
  lineage: KodaXSessionLineage,
  control: KodaXSessionHistorySearchControl,
): Promise<ActiveLineageIds> {
  const byId = new Map<string, KodaXSessionEntry>();
  const indexById = new Map<string, number>();
  const parentsWithChildren = new Set<string>();
  for (let index = 0; index < lineage.entries.length; index += 1) {
    control.checkpoint();
    if (index > 0 && index % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
      await control.yieldControl();
    }
    const entry = lineage.entries[index]!;
    if (isHistoryNavigableEntry(entry)) {
      byId.set(entry.id, entry);
      indexById.set(entry.id, index);
      if (entry.parentId !== null) parentsWithChildren.add(entry.parentId);
    }
  }
  const activeIds = new Set<string>();
  const ancestorIds = new Set<string>();
  const compactionRoots: string[] = [];
  let legacyCutoff = -1;
  let steps = 0;

  let current = lineage.activeEntryId
    ? byId.get(lineage.activeEntryId)
    : undefined;
  while (current !== undefined && !activeIds.has(current.id)) {
    control.checkpoint();
    steps += 1;
    if (steps % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
      await control.yieldControl();
    }
    activeIds.add(current.id);
    ancestorIds.add(current.id);
    legacyCutoff = recordCompactionPredecessor(current, indexById, compactionRoots, legacyCutoff);
    const detachedAnchor = detachedCompactionAnchorForRoot(lineage, current, indexById, parentsWithChildren);
    if (detachedAnchor && !ancestorIds.has(detachedAnchor.id)) {
      ancestorIds.add(detachedAnchor.id);
      legacyCutoff = recordCompactionPredecessor(detachedAnchor, indexById, compactionRoots, legacyCutoff);
    }
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }

  while (compactionRoots.length > 0) {
    let predecessor = byId.get(compactionRoots.pop()!);
    while (predecessor !== undefined && !ancestorIds.has(predecessor.id)) {
      control.checkpoint();
      steps += 1;
      if (steps % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
        await control.yieldControl();
      }
      ancestorIds.add(predecessor.id);
      legacyCutoff = recordCompactionPredecessor(predecessor, indexById, compactionRoots, legacyCutoff);
      const detachedAnchor = detachedCompactionAnchorForRoot(lineage, predecessor, indexById, parentsWithChildren);
      if (detachedAnchor && !ancestorIds.has(detachedAnchor.id)) {
        ancestorIds.add(detachedAnchor.id);
        legacyCutoff = recordCompactionPredecessor(detachedAnchor, indexById, compactionRoots, legacyCutoff);
      }
      predecessor = predecessor.parentId ? byId.get(predecessor.parentId) : undefined;
    }
  }

  if (legacyCutoff > 0) {
    for (let index = 0; index < legacyCutoff; index += 1) {
      control.checkpoint();
      if (index > 0 && index % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
        await control.yieldControl();
      }
      const entry = lineage.entries[index]!;
      if (isHistoryNavigableEntry(entry)) ancestorIds.add(entry.id);
    }
  }

  return { activeIds, ancestorIds };
}

function isSyntheticCheckpoint(message: KodaXMessage): boolean {
  if (message._source === 'compaction-checkpoint') return true;
  return typeof message.content === 'string'
    && message.content.trimStart().startsWith(LEGACY_COMPACTION_SUMMARY_MARKER);
}

function isCompactedPlaceholder(message: KodaXMessage): boolean {
  if (typeof message.content === 'string') return message.content.trim() === '[compacted]';
  return message.content.length === 1
    && message.content[0]?.type === 'text'
    && message.content[0].text.trim() === '[compacted]';
}

function historyEvidence(message: KodaXMessage, skipToolUseIds?: ReadonlySet<string>): VisibleMessage | null {
  if (message.role === 'system' || isSyntheticCheckpoint(message) || isCompactedPlaceholder(message)) {
    return null;
  }
  const visible = visibleMessage(message, skipToolUseIds);
  return visible.text.trim().length > 0 ? visible : null;
}

/**
 * Model-facing history search. `excludeToolNames` leaves calls to those tools, and their results, out of the
 * searched text, so a repeat lookup does not match its own earlier output. Entry versions still cover the
 * whole entry, so a hit reads back through `readSessionHistoryEntry` unchanged.
 */
export function searchSessionHistory(
  lineage: KodaXSessionLineage,
  options: KodaXSessionHistorySearchOptions & { excludeToolNames?: readonly string[] },
): KodaXSessionHistorySearchResult {
  const revision = historyRevision(lineage);
  const query = options.query.trim();
  if (!query) return { revision, hits: [], totalHits: 0, exactHits: 0 };
  const skipToolUseIds = toolUseIdsNamed(lineage, options.excludeToolNames ?? []);

  const { activeIds, ancestorIds } = collectActiveLineageIds(lineage);
  const entryOrder = new Map(lineage.entries.map((entry, index) => [entry.id, index]));
  const scope = options.scope ?? 'compacted';
  const queryTerms = lexicalTerms(query);
  const candidates = lineage.entries.flatMap((entry) => {
    if (entry.type !== 'message') return [];
    if (!ancestorIds.has(entry.id)) return [];
    const active = activeIds.has(entry.id);
    if (scope === 'compacted' && active) return [];
    if (options.role && entry.message.role !== options.role) return [];
    // Historical recovery is an evidence plane for user, assistant, tool, and
    // child-task content. Host instructions and synthetic checkpoints are
    // intentionally excluded so they cannot crowd out or disclose evidence.
    const fullEvidence = historyEvidence(entry.message);
    const visible = skipToolUseIds.size > 0 ? historyEvidence(entry.message, skipToolUseIds) : fullEvidence;
    if (!fullEvidence || !visible) return [];
    return [{
      entry,
      entryRevision: entryEvidenceRevision(entry, fullEvidence),
      active,
      visible,
      metadata: [entry.id, entry.logicalId, entry.sourceEntryId].filter(Boolean).join(' '),
    }];
  });
  const documentFrequency = new Map<string, number>();
  for (const term of queryTerms) {
    const count = candidates.reduce(
      (total, candidate) => total + (normalized(candidate.visible.text).includes(term) ? 1 : 0),
      0,
    );
    documentFrequency.set(term, count);
  }
  const hits: KodaXSessionHistoryHit[] = [];
  const needle = normalized(query).trim();
  let exactHits = 0;
  for (const { entry, entryRevision, active, visible, metadata } of candidates) {
    const score = scoreText(
      visible.text,
      metadata,
      query,
      queryTerms,
      documentFrequency,
      candidates.length,
    );
    if (score <= 0) continue;
    if (containsWholeQuery(normalized(visible.text), normalized(metadata), needle)) exactHits += 1;
    hits.push({
      entryId: entry.id,
      entryRevision,
      logicalId: entry.logicalId,
      sourceEntryId: entry.sourceEntryId,
      timestamp: entry.timestamp,
      role: entry.message.role,
      source: visible.source,
      active,
      score,
      snippet: snippet(visible.text, query),
      citation: `session-history:${entry.id}`,
    });
  }

  hits.sort((left, right) => right.score - left.score
    || right.timestamp.localeCompare(left.timestamp)
    || (entryOrder.get(right.entryId) ?? 0) - (entryOrder.get(left.entryId) ?? 0)
    || left.entryId.localeCompare(right.entryId));
  return {
    revision,
    hits: hits.slice(0, boundedInteger(options.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT)),
    totalHits: hits.length,
    exactHits,
  };
}

function createCooperativeSearchLimitError(
  message: string,
  data: Readonly<Record<string, string | number>>,
): Error & {
  readonly code: 'invalid_params';
  readonly data: Readonly<Record<string, string | number>>;
} {
  return Object.assign(new Error(message), {
    code: 'invalid_params' as const,
    data,
  });
}

/** @internal Runtime preflight; kept out of the public package barrels. */
export function validateSessionHistorySearchQuery(query: string): void {
  if (query.length > MAX_COOPERATIVE_SEARCH_QUERY_CHARS) {
    throw createCooperativeSearchLimitError(
      'Transcript search query exceeds the character limit',
      {
        limitChars: MAX_COOPERATIVE_SEARCH_QUERY_CHARS,
        resource: 'query',
      },
    );
  }
  if (lexicalTerms(query).length > MAX_COOPERATIVE_SEARCH_QUERY_TERMS) {
    throw createCooperativeSearchLimitError(
      'Transcript search query contains too many unique terms',
      {
        limitTerms: MAX_COOPERATIVE_SEARCH_QUERY_TERMS,
        resource: 'query_terms',
      },
    );
  }
}

function compareHistoryHits(
  left: KodaXSessionHistoryHit,
  right: KodaXSessionHistoryHit,
  entryOrder: ReadonlyMap<string, number>,
): number {
  return right.score - left.score
    || right.timestamp.localeCompare(left.timestamp)
    || (entryOrder.get(right.entryId) ?? 0) - (entryOrder.get(left.entryId) ?? 0)
    || left.entryId.localeCompare(right.entryId);
}

/**
 * Runtime-facing history search that yields between bounded batches so
 * timeout/cancel signals can be observed while indexing large transcripts.
 */
export async function searchSessionHistoryCooperatively(
  lineage: KodaXSessionLineage,
  options: KodaXSessionHistorySearchOptions,
  control: KodaXSessionHistorySearchControl,
): Promise<KodaXSessionHistorySearchResult> {
  const revision = control.revision;
  const rawQuery = options.query;
  validateSessionHistorySearchQuery(rawQuery);
  const query = rawQuery.trim();
  if (!query) return { revision, hits: [], totalHits: 0, exactHits: 0 };
  control.checkpoint();
  await control.yieldControl();
  const normalizedQuery = normalized(query).trim();
  const queryTerms = lexicalTerms(query);

  const { activeIds, ancestorIds } = await collectActiveLineageIdsCooperatively(lineage, control);
  const entryOrder = new Map<string, number>();
  const candidates: Array<{
    readonly entry: KodaXSessionMessageEntry;
    readonly entryRevision: string;
    readonly active: boolean;
    readonly visible: VisibleMessage;
    readonly normalizedText: string;
    readonly normalizedMetadata: string;
  }> = [];
  const scope = options.scope ?? 'compacted';
  for (let index = 0; index < lineage.entries.length; index += 1) {
    control.checkpoint();
    if (index > 0 && index % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
      await control.yieldControl();
    }
    const entry = lineage.entries[index]!;
    entryOrder.set(entry.id, index);
    if (entry.type !== 'message') continue;
    if (!ancestorIds.has(entry.id)) continue;
    const active = activeIds.has(entry.id);
    if (scope === 'compacted' && active) continue;
    if (options.role && entry.message.role !== options.role) continue;
    const visible = historyEvidence(entry.message);
    if (!visible) continue;
    const metadata = [entry.id, entry.logicalId, entry.sourceEntryId]
      .filter(Boolean)
      .join(' ');
    candidates.push({
      entry,
      entryRevision: entryEvidenceRevision(entry, visible),
      active,
      visible,
      normalizedText: normalized(visible.text),
      normalizedMetadata: normalized(metadata),
    });
  }

  const documentFrequency = new Map<string, number>();
  let comparisons = 0;
  for (const term of queryTerms) {
    let count = 0;
    for (const candidate of candidates) {
      control.checkpoint();
      comparisons += 1;
      if (comparisons % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
        await control.yieldControl();
      }
      if (candidate.normalizedText.includes(term)) count += 1;
    }
    documentFrequency.set(term, count);
  }

  const limit = boundedInteger(options.limit, DEFAULT_SEARCH_LIMIT, 1, MAX_SEARCH_LIMIT);
  const hits: KodaXSessionHistoryHit[] = [];
  let totalHits = 0;
  let exactHits = 0;
  for (let index = 0; index < candidates.length; index += 1) {
    control.checkpoint();
    if (index > 0 && index % COOPERATIVE_SEARCH_BATCH_SIZE === 0) {
      await control.yieldControl();
    }
    const {
      entry,
      active,
      visible,
      normalizedText,
      normalizedMetadata,
    } = candidates[index]!;
    const score = await scoreTextCooperatively(
      normalizedText,
      normalizedMetadata,
      normalizedQuery,
      queryTerms,
      documentFrequency,
      candidates.length,
      control,
    );
    if (score <= 0) continue;
    totalHits += 1;
    if (containsWholeQuery(normalizedText, normalizedMetadata, normalizedQuery)) exactHits += 1;
    hits.push({
      entryId: entry.id,
      entryRevision: candidates[index]!.entryRevision,
      logicalId: entry.logicalId,
      sourceEntryId: entry.sourceEntryId,
      timestamp: entry.timestamp,
      role: entry.message.role,
      source: visible.source,
      active,
      score,
      snippet: visible.text.length <= SNIPPET_CHARS
        ? visible.text
        : (() => {
          const matchIndex = normalizedText.indexOf(normalizedQuery);
          const start = matchIndex < 0
            ? 0
            : Math.max(0, matchIndex - Math.floor(SNIPPET_CHARS / 3));
          const end = Math.min(visible.text.length, start + SNIPPET_CHARS);
          return `${start > 0 ? '…' : ''}${visible.text.slice(start, end)}${
            end < visible.text.length ? '…' : ''
          }`;
        })(),
      citation: `session-history:${entry.id}`,
    });
    hits.sort((left, right) => compareHistoryHits(left, right, entryOrder));
    if (hits.length > limit) hits.pop();
  }
  control.checkpoint();
  return { revision, hits, totalHits, exactHits };
}

export function readSessionHistoryEntry(
  lineage: KodaXSessionLineage,
  options: KodaXSessionHistoryReadOptions,
): KodaXSessionHistoryReadResult {
  const revision = historyRevision(lineage);
  const { ancestorIds } = collectActiveLineageIds(lineage);
  const entry = ancestorIds.has(options.entryId)
    ? lineage.entries.find(
      (candidate): candidate is KodaXSessionMessageEntry =>
        candidate.type === 'message' && candidate.id === options.entryId,
    )
    : undefined;
  const visible = entry ? historyEvidence(entry.message) : null;
  const entryRevision = entry && visible ? entryEvidenceRevision(entry, visible) : undefined;
  const entryScoped = options.revision?.startsWith('entry:sha256:') === true;
  if (entryScoped && !entryRevision) return { status: 'not_found', revision, entryId: options.entryId };
  if (options.revision && options.revision !== (entryScoped ? entryRevision : revision)) {
    return { status: 'stale', revision, entryId: options.entryId, ...(entryRevision ? { entryRevision } : {}) };
  }
  if (!entry) return { status: 'not_found', revision, entryId: options.entryId };
  if (!visible) return { status: 'not_found', revision, entryId: options.entryId };
  const offset = boundedInteger(options.offset, 0, 0, visible.text.length);
  const maxChars = boundedInteger(options.maxChars, DEFAULT_READ_CHARS, 1, MAX_READ_CHARS);
  const end = Math.min(visible.text.length, offset + maxChars);
  return {
    status: 'ok',
    revision,
    entryRevision,
    entryId: entry.id,
    content: visible.text.slice(offset, end),
    offset,
    nextOffset: end < visible.text.length ? end : null,
    totalChars: visible.text.length,
    redactedBlockCount: visible.redactedBlockCount,
    citation: `session-history:${entry.id}`,
  };
}
