import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'node:crypto';
import { isPendingSnapshot, isTornSnapshotLine } from './snapshot-tail.js';
import { latestSessionMessageAt, validSessionTimestamp } from './session-recency.js';
import { countActiveLineageMessages, createSessionLineage, getSessionLineagePath, getSessionMessagesFromLineage, type KodaXExtensionSessionRecord, type KodaXMessage, type KodaXSessionArtifactLedgerEntry, type KodaXSessionEntry, type KodaXSessionLineage, type KodaXSessionRuntimeInfo, type KodaXSessionScope, type KodaXSessionUiHistoryItem } from '@kodax-ai/agent';
import type { SessionData } from './memory-storage.js';
import { type ConversationPageCacheAdmission, conversationPageIdentityFilterContains } from './conversation-page-cache.js';
import type { ResumeIndexEntry } from './resume-index.js';
import { isKodaXExtensionSessionRecord, isKodaXExtensionSessionState, isKodaXJsonValue, isKodaXMessage, isRecord, isSessionErrorMetadata } from './json-guards.js';
import {
  type ArchivedLineageRecord,
  foldUiHistoryDelta,
  isPersistedMetaUpdateLine,
  normalizeKodaXSessionUiHistory,
  type PersistedArchivedEntryCore,
  type PersistedArtifactLedgerLine,
  type PersistedExtensionRecordLine,
  type PersistedLineageEntryLine,
  type PersistedMetaUpdateLine,
  type PersistedSessionMeta,
  type PersistedSessionSnapshot,
  type ResolvedSessionSnapshot,
  SESSION_ARTIFACT_LEDGER_MAX_ENTRIES,
  SessionReadError,
  type StableFileIdentity,
  throwIfSessionReadAborted,
} from './storage-types.js';
import {
  sameStableFileIdentity,
  type SessionTopologyIdentity,
  statStableFileIdentity,
} from './bundle-io.js';

export function toArtifactLedgerLine(entry: KodaXSessionArtifactLedgerEntry): PersistedArtifactLedgerLine {
  return {
    _type: 'artifact_ledger_entry',
    entry,
  };
}

function activeMessageContribution(entry: KodaXSessionEntry): number | undefined {
  switch (entry.type) {
    case 'message':
    case 'branch_summary':
      return 1;
    case 'compaction':
      return entry.reason === 'rewind'
        ? 0
        : 1 + (entry.postCompactAttachments?.length ?? 0);
    case 'archive_marker':
      return 0;
    case 'label':
    case 'rewind_marker':
    case 'client_notice':
    case 'memory_outcome_digest':
    case 'memory_review_receipt':
    case 'goal':
      return undefined;
    default: {
      const exhaustiveCheck: never = entry;
      return exhaustiveCheck;
    }
  }
}

export function activeMessageCountAfterAppend(
  previousActiveEntryId: string | null | undefined,
  previousCount: number,
  appended: readonly KodaXSessionEntry[],
  activeEntryId: string | null,
): number | undefined {
  if (previousActiveEntryId === undefined) return undefined;
  const appendedById = new Map(appended.map((entry) => [entry.id, entry]));
  const activeTailIds = new Set<string>();
  let currentId: string | null = activeEntryId;
  let addedCount = 0;
  while (currentId !== previousActiveEntryId) {
    if (currentId === null || activeTailIds.has(currentId)) return undefined;
    activeTailIds.add(currentId);
    const entry = appendedById.get(currentId);
    if (entry === undefined) return undefined;
    const contribution = activeMessageContribution(entry);
    if (contribution === undefined) return undefined;
    addedCount += contribution;
    currentId = entry.parentId;
  }
  if (appended.some((entry) => entry.type === 'message' && !activeTailIds.has(entry.id))) {
    return undefined;
  }
  return previousCount + addedCount;
}

export function hasTailIdCollision<T extends { readonly id: string }>(
  entries: readonly T[],
  persistedIds: ReadonlySet<string>,
): boolean {
  const tailIds = new Set<string>();
  for (const entry of entries) {
    if (persistedIds.has(entry.id) || tailIds.has(entry.id)) return true;
    tailIds.add(entry.id);
  }
  return false;
}

export function artifactLedgerDedupKey(entry: KodaXSessionArtifactLedgerEntry): string {
  return [
    entry.kind,
    entry.sourceTool ?? '',
    entry.action ?? '',
    entry.target,
  ].join('::');
}

export function hasArtifactTailConflict(
  entries: readonly KodaXSessionArtifactLedgerEntry[],
  persistedKeys: ReadonlySet<string>,
): boolean {
  if (persistedKeys.size + entries.length > SESSION_ARTIFACT_LEDGER_MAX_ENTRIES) return true;
  const tailKeys = new Set<string>();
  for (const entry of entries) {
    const key = artifactLedgerDedupKey(entry);
    if (persistedKeys.has(key) || tailKeys.has(key)) return true;
    tailKeys.add(key);
  }
  return false;
}

export function conversationIdentityFilterHash(identityFilter: string): string {
  return createHash('sha256')
    .update('kodax-conversation-identity-filter-authority-v1\0')
    .update(identityFilter, 'utf8')
    .digest('hex');
}

export function isLinearPreparedMessageTail(
  previousActiveEntryId: string | null | undefined,
  entries: readonly KodaXSessionEntry[],
  activeEntryId: string | null,
  persistedIdentityFilter: string,
): boolean {
  if (previousActiveEntryId === undefined) return false;
  let parentId = previousActiveEntryId;
  const tailIds = new Set<string>();
  for (const entry of entries) {
    if (
      entry.type !== 'message'
      || entry.parentId !== parentId
      || (entry.logicalId !== undefined && entry.logicalId !== entry.id)
      || entry.sourceEntryId !== undefined
      || conversationPageIdentityFilterContains(persistedIdentityFilter, entry.id)
      || tailIds.has(entry.id)
    ) return false;
    tailIds.add(entry.id);
    parentId = entry.id;
  }
  return activeEntryId === parentId;
}

function isPersistedExtensionRecordLine(
  value: unknown,
): value is PersistedExtensionRecordLine {
  return isRecord(value)
    && value._type === 'extension_record'
    && isKodaXExtensionSessionRecord(value);
}

function hasEntryBase(value: unknown): value is {
  id: string;
  parentId: string | null;
  timestamp: string;
  type: string;
  logicalId?: string;
  sourceEntryId?: string;
} {
  return isRecord(value)
    && typeof value.id === 'string'
    && (value.parentId === null || typeof value.parentId === 'string')
    && typeof value.timestamp === 'string'
    && typeof value.type === 'string'
    && (value.logicalId === undefined || typeof value.logicalId === 'string')
    && (value.sourceEntryId === undefined || typeof value.sourceEntryId === 'string');
}

function isKodaXSessionEntry(value: unknown): value is KodaXSessionEntry {
  if (!hasEntryBase(value)) {
    return false;
  }

  const entry = value as Record<string, unknown>;

  switch (entry.type) {
    case 'message':
      return isKodaXMessage(entry.message);
    case 'compaction':
      return typeof entry.summary === 'string'
        && (entry.compactedFromEntryId === undefined || typeof entry.compactedFromEntryId === 'string')
        && (entry.firstKeptEntryId === undefined || typeof entry.firstKeptEntryId === 'string')
        && (entry.tokensBefore === undefined || typeof entry.tokensBefore === 'number');
    case 'branch_summary':
      return typeof entry.summary === 'string'
        && (entry.fromId === undefined || typeof entry.fromId === 'string')
        && (entry.details === undefined || isKodaXJsonValue(entry.details));
    case 'label':
      return typeof entry.targetId === 'string'
        && (entry.label === undefined || typeof entry.label === 'string');
    case 'archive_marker':
      return typeof entry.archiveBatchId === 'string'
        && typeof entry.archivedEntryCount === 'number'
        && typeof entry.summary === 'string';
    case 'rewind_marker':
      return typeof entry.targetId === 'string'
        && (entry.fromId === undefined || typeof entry.fromId === 'string')
        && typeof entry.truncatedCount === 'number'
        && typeof entry.summary === 'string';
    case 'client_notice':
      return typeof entry.source === 'string'
        && typeof entry.content === 'string'
        && (entry.turnId === undefined || typeof entry.turnId === 'string')
        && (entry.payload === undefined || isKodaXJsonValue(entry.payload));
    case 'goal':
      return typeof entry.event === 'string';
    case 'memory_outcome_digest':
      return isRecord(entry.digest)
        && typeof entry.digest.id === 'string'
        && typeof entry.digest.reviewKey === 'string'
        && typeof entry.digest.sessionId === 'string'
        && typeof entry.digest.branchId === 'string'
        && Number.isSafeInteger(entry.digest.sequence)
        && (entry.jobId === undefined || typeof entry.jobId === 'string');
    case 'memory_review_receipt':
      return typeof entry.reviewKey === 'string'
        && Array.isArray(entry.proposalIds)
        && entry.proposalIds.every((id) => typeof id === 'string')
        && (entry.status === 'completed' || entry.status === 'no_action')
        && typeof entry.completedAt === 'string'
        && (entry.jobId === undefined || typeof entry.jobId === 'string');
    default:
      return false;
  }
}

function isPersistedLineageEntryLine(
  value: unknown,
): value is PersistedLineageEntryLine {
  return isRecord(value)
    && value._type === 'lineage_entry'
    && isKodaXSessionEntry(value.entry);
}

export function isPersistedArchivedEntryLine(value: unknown): value is PersistedArchivedEntryCore {
  return isRecord(value)
    && value._type === 'archived_entry'
    && typeof value.archiveBatchId === 'string'
    && isKodaXSessionEntry(value.entry);
}

export function archivedEntryAnchor(value: unknown): string | null | undefined {
  return typeof value === 'string' || value === null ? value : undefined;
}

export function isCompactedPlaceholder(entry: KodaXSessionEntry): boolean {
  if (entry.type !== 'message') return false;
  if (entry.message.content === '[compacted]') return true;
  return Array.isArray(entry.message.content)
    && entry.message.content.length === 1
    && entry.message.content[0]?.type === 'text'
    && entry.message.content[0].text === '[compacted]';
}

function mergeConcurrentLineageEntries(
  persistedEntries: readonly KodaXSessionEntry[],
  incomingEntries: readonly KodaXSessionEntry[],
): KodaXSessionEntry[] {
  const merged = new Map<string, KodaXSessionEntry>();
  for (const entry of persistedEntries) merged.set(entry.id, entry);
  for (const entry of incomingEntries) {
    const persisted = merged.get(entry.id);
    if (!persisted || isCompactedPlaceholder(persisted)) merged.set(entry.id, entry);
  }
  return [...merged.values()];
}

function addOrderingEdge(
  edges: Map<string, Set<string>>,
  knownIds: ReadonlySet<string>,
  beforeId: string | null | undefined,
  afterId: string | null | undefined,
): void {
  if (!beforeId || !afterId || beforeId === afterId) return;
  if (!knownIds.has(beforeId) || !knownIds.has(afterId)) return;
  const targets = edges.get(beforeId) ?? new Set<string>();
  targets.add(afterId);
  edges.set(beforeId, targets);
}

function addSequenceEdges(
  edges: Map<string, Set<string>>,
  knownIds: ReadonlySet<string>,
  ids: readonly string[],
): void {
  const seen = new Set<string>();
  let previousId: string | undefined;
  for (const id of ids) {
    if (!knownIds.has(id) || seen.has(id)) continue;
    addOrderingEdge(edges, knownIds, previousId, id);
    previousId = id;
    seen.add(id);
  }
}

function pushMin(heap: number[], value: number): void {
  let index = heap.length;
  heap.push(value);
  while (index > 0) {
    const parent = Math.floor((index - 1) / 2);
    if (heap[parent]! <= value) break;
    heap[index] = heap[parent]!;
    index = parent;
  }
  heap[index] = value;
}

function popMin(heap: number[]): number | undefined {
  const first = heap[0];
  const last = heap.pop();
  if (first === undefined || last === undefined || heap.length === 0) return first;
  let index = 0;
  while (true) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    const child = right < heap.length && heap[right]! < heap[left]! ? right : left;
    if (heap[child]! >= last) break;
    heap[index] = heap[child]!;
    index = child;
  }
  heap[index] = last;
  return first;
}

function orderingIndegrees(
  preferredIds: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
): Map<string, number> {
  const indegree = new Map(preferredIds.map((id) => [id, 0]));
  for (const targets of edges.values()) {
    for (const target of targets) indegree.set(target, (indegree.get(target) ?? 0) + 1);
  }
  return indegree;
}

function popEligibleIndex(
  heap: number[],
  preferredIds: readonly string[],
  emitted: ReadonlySet<string>,
  eligible: (id: string) => boolean,
): number | undefined {
  while (heap.length > 0) {
    const index = popMin(heap)!;
    const id = preferredIds[index]!;
    if (!emitted.has(id) && eligible(id)) return index;
  }
  return undefined;
}

function findParentCycleNode(
  preferredIds: readonly string[],
  emitted: ReadonlySet<string>,
  parentByChild: ReadonlyMap<string, string>,
): string | undefined {
  const start = preferredIds.find((id) => !emitted.has(id));
  if (!start) return undefined;
  const visited = new Set<string>();
  let current: string | undefined = start;
  while (current && !emitted.has(current)) {
    if (visited.has(current)) return current;
    visited.add(current);
    current = parentByChild.get(current);
  }
  return undefined;
}

function releaseOrderingTargets(
  id: string,
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  indegree: Map<string, number>,
  emitted: ReadonlySet<string>,
  onReady: (target: string) => void,
): void {
  for (const target of edges.get(id) ?? []) {
    if (emitted.has(target)) continue;
    const remaining = indegree.get(target) ?? 0;
    if (remaining <= 0) continue;
    indegree.set(target, remaining - 1);
    if (remaining === 1) onReady(target);
  }
}

function stablePriorityTopologicalOrder(
  preferredIds: readonly string[],
  hardEdges: ReadonlyMap<string, ReadonlySet<string>>,
  softEdges: ReadonlyMap<string, ReadonlySet<string>>,
  parentByChild: ReadonlyMap<string, string>,
): string[] {
  const indexById = new Map(preferredIds.map((id, index) => [id, index]));
  const hardIndegree = orderingIndegrees(preferredIds, hardEdges);
  const softIndegree = orderingIndegrees(preferredIds, softEdges);
  const ready: number[] = [];
  const hardReady: number[] = [];
  const emitted = new Set<string>();
  const ordered: string[] = [];
  const queueIfReady = (id: string): void => {
    if (hardIndegree.get(id) === 0) pushMin(hardReady, indexById.get(id)!);
    if (hardIndegree.get(id) === 0 && softIndegree.get(id) === 0) {
      pushMin(ready, indexById.get(id)!);
    }
  };
  for (const id of preferredIds) queueIfReady(id);
  while (ordered.length < preferredIds.length) {
    let index = popEligibleIndex(ready, preferredIds, emitted, (id) =>
      hardIndegree.get(id) === 0 && softIndegree.get(id) === 0);
    index ??= popEligibleIndex(hardReady, preferredIds, emitted, (id) =>
      hardIndegree.get(id) === 0);
    if (index === undefined) {
      const cycleNode = findParentCycleNode(preferredIds, emitted, parentByChild);
      if (!cycleNode) break;
      hardIndegree.set(cycleNode, 0);
      queueIfReady(cycleNode);
      continue;
    }
    const id = preferredIds[index]!;
    emitted.add(id);
    ordered.push(id);
    releaseOrderingTargets(id, hardEdges, hardIndegree, emitted, queueIfReady);
    releaseOrderingTargets(id, softEdges, softIndegree, emitted, queueIfReady);
  }
  return ordered;
}

export function mergeFullLineageEntries(
  archivedRecords: readonly ArchivedLineageRecord[],
  mainEntries: readonly KodaXSessionEntry[],
): KodaXSessionEntry[] {
  const merged = new Map<string, KodaXSessionEntry>();
  const archivedAuthority = new Map<string, ArchivedLineageRecord>();
  const fallbackIds: string[] = [];
  for (const record of archivedRecords) {
    const current = archivedAuthority.get(record.entry.id);
    if (!current) fallbackIds.push(record.entry.id);
    if (!current || shouldPreferArchivedRecord(record, current)) {
      archivedAuthority.set(record.entry.id, record);
    }
  }
  for (const [id, record] of archivedAuthority) merged.set(id, record.entry);
  for (const entry of mainEntries) {
    const archived = merged.get(entry.id);
    if (!archived) fallbackIds.push(entry.id);
    if (!archived || !isCompactedPlaceholder(entry)) merged.set(entry.id, entry);
  }
  const knownIds = new Set(merged.keys());
  const relativeEdges = new Map<string, Set<string>>();
  addSequenceEdges(relativeEdges, knownIds, mainEntries.map((entry) => entry.id));
  const exactMainIds = new Set(
    mainEntries
      .filter((entry) => !isCompactedPlaceholder(entry))
      .map((entry) => entry.id),
  );
  const priorArchiveEntryByStream = new Map<string, string>();
  for (const record of archivedRecords) {
    const streamKey = `${record.streamId}:${record.archiveBatchId}`;
    const isOrderingAuthority = archivedAuthority.get(record.entry.id) === record
      && !exactMainIds.has(record.entry.id);
    if (!isOrderingAuthority) {
      priorArchiveEntryByStream.delete(streamKey);
      continue;
    }
    addOrderingEdge(
      relativeEdges,
      knownIds,
      priorArchiveEntryByStream.get(streamKey),
      record.entry.id,
    );
    priorArchiveEntryByStream.set(streamKey, record.entry.id);
    addOrderingEdge(relativeEdges, knownIds, record.previousEntryId, record.entry.id);
    addOrderingEdge(relativeEdges, knownIds, record.entry.id, record.nextEntryId);
  }
  const parentEdges = new Map<string, Set<string>>();
  const parentByChild = new Map<string, string>();
  for (const entry of merged.values()) {
    addOrderingEdge(parentEdges, knownIds, entry.parentId, entry.id);
    if (entry.parentId && knownIds.has(entry.parentId) && entry.parentId !== entry.id) {
      parentByChild.set(entry.id, entry.parentId);
    }
  }
  return stablePriorityTopologicalOrder(
    fallbackIds,
    parentEdges,
    relativeEdges,
    parentByChild,
  ).map((id) => merged.get(id)!);
}

function shouldPreferArchivedRecord(
  candidate: ArchivedLineageRecord,
  current: ArchivedLineageRecord,
): boolean {
  const candidateExact = !isCompactedPlaceholder(candidate.entry);
  const currentExact = !isCompactedPlaceholder(current.entry);
  if (candidateExact !== currentExact) return candidateExact;
  if (candidate.streamId !== current.streamId) {
    return candidate.streamId < current.streamId;
  }
  return true;
}

export function mergeConcurrentAppendData(
  incoming: SessionData,
  persisted: SessionData,
): SessionData {
  const incomingLineage = incoming.lineage;
  const persistedLineage = persisted.lineage;
  const lineage = incomingLineage && persistedLineage
    ? {
        ...incomingLineage,
        entries: mergeConcurrentLineageEntries(
          persistedLineage.entries,
          incomingLineage.entries,
        ),
      }
    : incomingLineage ?? persistedLineage;
  const artifacts = new Map<string, KodaXSessionArtifactLedgerEntry>();
  for (const entry of persisted.artifactLedger ?? []) artifacts.set(entry.id, entry);
  for (const entry of incoming.artifactLedger ?? []) artifacts.set(entry.id, entry);
  const extensions = new Map<string, KodaXExtensionSessionRecord>();
  for (const record of persisted.extensionRecords ?? []) extensions.set(record.id, record);
  for (const record of incoming.extensionRecords ?? []) extensions.set(record.id, record);
  return {
    ...incoming,
    ...(lineage ? { lineage } : {}),
    ...(
      incoming.artifactLedger !== undefined || persisted.artifactLedger !== undefined
        ? { artifactLedger: [...artifacts.values()] }
        : {}
    ),
    ...(
      incoming.extensionRecords !== undefined || persisted.extensionRecords !== undefined
        ? { extensionRecords: [...extensions.values()] }
        : {}
    ),
  };
}

export function reconcileCompactionLineage(
  incoming: KodaXSessionLineage,
  persistedMain: KodaXSessionLineage | undefined,
  archivedRecords: readonly ArchivedLineageRecord[],
): KodaXSessionLineage {
  const archivedEntries = archivedRecords.map((record) => record.entry);
  const authoritative = persistedTopologySupersedesIncoming(incoming, persistedMain)
    ? mergeContextSilentLineageEntries(persistedMain!, incoming)
    : incoming;
  const activeIds = new Set(getSessionLineagePath(authoritative).map((entry) => entry.id));
  const archivedById = new Map(archivedEntries.map((entry) => [entry.id, entry]));
  const exactById = new Map<string, KodaXSessionEntry>();
  for (const entry of archivedEntries) {
    if (!isCompactedPlaceholder(entry)) exactById.set(entry.id, entry);
  }
  for (const entry of persistedMain?.entries ?? []) {
    if (!isCompactedPlaceholder(entry)) exactById.set(entry.id, entry);
  }

  const entries: KodaXSessionEntry[] = [];
  const seen = new Set<string>();
  for (const entry of authoritative.entries) {
    if (archivedById.has(entry.id) && !activeIds.has(entry.id)) continue;
    const exact = isCompactedPlaceholder(entry) ? exactById.get(entry.id) : undefined;
    const reconciled = exact?.type === 'message' && entry.type === 'message'
      ? { ...entry, message: exact.message }
      : entry;
    entries.push(reconciled);
    seen.add(entry.id);
  }

  // Archive markers are storage-owned topology hints. The live host keeps the
  // unslimmed lineage in memory, so its next snapshot legitimately omits them.
  for (const entry of persistedMain?.entries ?? []) {
    if ((entry.type === 'archive_marker'
      || entry.type === 'memory_outcome_digest'
      || entry.type === 'memory_review_receipt'
      || entry.type === 'client_notice')
      && !seen.has(entry.id)) {
      entries.push(entry);
      seen.add(entry.id);
    }
  }
  return { ...authoritative, entries };
}

function persistedTopologySupersedesIncoming(
  incoming: KodaXSessionLineage,
  persisted: KodaXSessionLineage | undefined,
): boolean {
  if (persisted === undefined) return false;
  const incomingIds = new Set(incoming.entries.map((entry) => entry.id));
  return persisted.entries.some((entry) =>
    isTopologyEntry(entry) && !incomingIds.has(entry.id));
}

function isTopologyEntry(entry: KodaXSessionEntry): boolean {
  return entry.type === 'compaction' || entry.type === 'rewind_marker';
}

function mergeContextSilentLineageEntries(
  persisted: KodaXSessionLineage,
  incoming: KodaXSessionLineage,
): KodaXSessionLineage {
  const entries = [...persisted.entries];
  const seen = new Set(entries.map((entry) => entry.id));
  for (const entry of incoming.entries) {
    if (!seen.has(entry.id) && isContextSilentLineageEntry(entry)) {
      entries.push(entry);
      seen.add(entry.id);
    }
  }
  return { ...persisted, entries };
}

function isContextSilentLineageEntry(entry: KodaXSessionEntry): boolean {
  return entry.type === 'archive_marker'
    || entry.type === 'label'
    || entry.type === 'goal'
    || entry.type === 'client_notice'
    || entry.type === 'memory_outcome_digest'
    || entry.type === 'memory_review_receipt';
}

function isKodaXSessionArtifactLedgerEntry(
  value: unknown,
): value is KodaXSessionArtifactLedgerEntry {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.kind === 'string'
    && typeof value.target === 'string'
    && typeof value.timestamp === 'string'
    && (value.sourceTool === undefined || typeof value.sourceTool === 'string')
    && (value.action === undefined || typeof value.action === 'string')
    && (value.displayTarget === undefined || typeof value.displayTarget === 'string')
    && (value.summary === undefined || typeof value.summary === 'string')
    && (value.sessionEntryId === undefined || typeof value.sessionEntryId === 'string')
    && (value.metadata === undefined || isKodaXJsonValue(value.metadata));
}

function isPersistedArtifactLedgerLine(
  value: unknown,
): value is PersistedArtifactLedgerLine {
  return isRecord(value)
    && value._type === 'artifact_ledger_entry'
    && isKodaXSessionArtifactLedgerEntry(value.entry);
}

export function isKodaXSessionRuntimeInfo(value: unknown): value is KodaXSessionRuntimeInfo {
  return isRecord(value)
    && (value.canonicalRepoRoot === undefined || typeof value.canonicalRepoRoot === 'string')
    && (value.workspaceRoot === undefined || typeof value.workspaceRoot === 'string')
    && (value.executionCwd === undefined || typeof value.executionCwd === 'string')
    && (value.branch === undefined || typeof value.branch === 'string')
    && (
      value.workspaceKind === undefined
      || value.workspaceKind === 'detected'
      || value.workspaceKind === 'managed'
    )
    && (
      value.sandboxWorktreeRoots === undefined
      || (
        Array.isArray(value.sandboxWorktreeRoots)
        && value.sandboxWorktreeRoots.every((root) => typeof root === 'string')
      )
    );
}

function getLastNavigableEntryId(entries: KodaXSessionEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry
      && entry.type !== 'label'
      && entry.type !== 'goal'
      && entry.type !== 'client_notice'
      && entry.type !== 'rewind_marker'
    ) {
      return entry.id;
    }
  }
  return null;
}

const LEGACY_LINEAGE_FALLBACK_TIMESTAMP = '1970-01-01T00:00:00.000Z';

function buildDeterministicLegacyLineage(
  snapshot: PersistedSessionSnapshot,
): KodaXSessionLineage {
  const namespace = snapshot.meta?.id
    ?? createHash('sha256').update(snapshot.rawContent).digest('hex');
  const fallbackTimestamp = snapshot.meta?.createdAt
    ?? LEGACY_LINEAGE_FALLBACK_TIMESTAMP;
  let parentId: string | null = null;
  const entries: KodaXSessionEntry[] = snapshot.legacyMessages.map(
    (message, index): KodaXSessionEntry => {
      const identity = createHash('sha256')
        .update('kodax-legacy-lineage-v1\0')
        .update(`${namespace}\0${index}:`)
        .update(JSON.stringify(message))
        .digest('hex')
        .slice(0, 12);
      const id = `entry_${identity}`;
      const entry: KodaXSessionEntry = {
        type: 'message',
        id,
        parentId,
        logicalId: id,
        timestamp: message.timestamp ?? fallbackTimestamp,
        message: structuredClone(message),
      };
      parentId = id;
      return entry;
    },
  );
  return {
    version: 2,
    activeEntryId: parentId,
    entries,
  };
}

function buildLineage(
  snapshot: PersistedSessionSnapshot,
): KodaXSessionLineage | undefined {
  if (snapshot.lineageEntries.length > 0) {
    return {
      version: 2,
      activeEntryId: snapshot.meta?.activeEntryId ?? getLastNavigableEntryId(snapshot.lineageEntries),
      entries: snapshot.lineageEntries,
    };
  }

  if (snapshot.legacyMessages.length === 0) {
    return snapshot.meta?.lineageVersion === 2
      ? {
          version: 2,
          activeEntryId: snapshot.meta.activeEntryId ?? null,
          entries: [],
        }
      : undefined;
  }

  return buildDeterministicLegacyLineage(snapshot);
}

function serializeMessageContentForCompare(content: KodaXMessage['content']): string {
  return typeof content === 'string' ? `t:${content}` : `j:${JSON.stringify(content)}`;
}

function sameMessageByContent(left: KodaXMessage, right: KodaXMessage): boolean {
  if (left === right) {
    return true;
  }
  return left.role === right.role
    && (left._synthetic === true) === (right._synthetic === true)
    && serializeMessageContentForCompare(left.content) === serializeMessageContentForCompare(right.content);
}

/**
 * FEATURE_173 no-regress guard.
 *
 * Resolve the lineage a snapshot `save()` should persist. The runner's
 * `saveSessionSnapshot` writes flat messages with NO lineage; rebuilding via
 * `createSessionLineage(messages, existing)` keeps every existing entry but
 * sets `activeEntryId` from the message walk. When the snapshot's messages
 * are a PREFIX of the persisted active path (a stale / subset view — exactly
 * what a delayed runner save carries), that walk regresses `activeEntryId`
 * to an earlier round, so resume only replays up to that point ("resume only
 * loads the first round"). In that case the snapshot has nothing new to
 * contribute, so reuse the persisted lineage verbatim — the active pointer
 * never moves backward.
 *
 * An EMPTY message set is treated the same as a prefix — it carries nothing
 * new, so the persisted lineage is reused verbatim. This guards the
 * error-recovery save path (`runner-driven.ts:419` passes `messages: []`
 * when no in-flight messages were recovered): rebuilding via
 * `createSessionLineage([], existing)` would reset `activeEntryId` to null
 * and make resume load an empty conversation, while the errorMetadata that
 * the caller DOES want persisted still lands via the merge.
 *
 * A caller-supplied lineage (the REPL's authoritative `context.lineage`) is
 * always honoured. Divergent / extending message sets reconcile normally,
 * so legitimate new rounds and headless single-writer saves are unaffected.
 * Rewind / fork / setActiveEntry never reach here — they own dedicated
 * methods that set `activeEntryId` explicitly.
 */
export function resolveSnapshotLineage(
  data: SessionData,
  existingLineage: KodaXSessionLineage | undefined,
): KodaXSessionLineage {
  if (data.lineage) {
    return data.lineage;
  }
  if (existingLineage) {
    const activeMessages = getSessionMessagesFromLineage(existingLineage);
    const messages = data.messages;
    // Empty or prefix-of-active → the snapshot adds nothing; keep the
    // persisted lineage so `activeEntryId` never regresses (incl. to null).
    const carriesNothingNew =
      messages.length <= activeMessages.length
      && messages.every((message, index) => sameMessageByContent(message, activeMessages[index]!));
    if (carriesNothingNew) {
      return existingLineage;
    }
  }
  return createSessionLineage(data.messages, existingLineage);
}

export function buildSessionData(
  snapshot: PersistedSessionSnapshot,
  filePath: string,
): ResolvedSessionSnapshot {
  const lineage = buildLineage(snapshot);
  const messages = lineage
    ? getSessionMessagesFromLineage(lineage)
    : [...snapshot.legacyMessages];
  return {
    createdAt: snapshot.meta?.createdAt,
    filePath,
    hasUiHistoryUpdate: snapshot.hasUiHistoryUpdate,
    hasFullUiHistoryUpdate: snapshot.hasFullUiHistoryUpdate,
    ...(snapshot.uiHistoryAppendBytes !== undefined
      ? { uiHistoryAppendBytes: snapshot.uiHistoryAppendBytes }
      : {}),
    ...(snapshot.mainIdentity !== undefined ? { mainIdentity: snapshot.mainIdentity } : {}),
    ...(snapshot.fileChangedDuringRead ? { fileChangedDuringRead: true } : {}),
    activeMessageCount: messages.length,
    ...(snapshot.meta?.lineageIdentityFilterHash !== undefined
      ? { lineageIdentityFilterHash: snapshot.meta.lineageIdentityFilterHash }
      : {}),
    data: {
      messages,
      lastMessageAt: validSessionTimestamp(snapshot.meta?.lastMessageAt),
      title: snapshot.meta?.title ?? '',
      gitRoot: snapshot.meta?.gitRoot ?? '',
      tag: typeof snapshot.meta?.tag === 'string' ? snapshot.meta.tag : undefined,
      runtimeInfo: isKodaXSessionRuntimeInfo(snapshot.meta?.runtimeInfo)
        ? { ...snapshot.meta.runtimeInfo }
        : undefined,
      scope: snapshot.meta?.scope ?? 'user',
      uiHistory: normalizeKodaXSessionUiHistory(snapshot.meta?.uiHistory),
      ...(isSessionErrorMetadata(snapshot.meta?.errorMetadata)
        ? { errorMetadata: { ...snapshot.meta!.errorMetadata } }
        : {}),
      extensionState: isKodaXExtensionSessionState(snapshot.meta?.extensionState)
        ? snapshot.meta?.extensionState
        : undefined,
      extensionRecords: snapshot.extensionRecords.map((record) => ({ ...record })),
      lineage,
      artifactLedger: snapshot.artifactLedger.map((entry) => ({
        ...entry,
        metadata: entry.metadata ? structuredClone(entry.metadata) : undefined,
      })),
      actorSnapshot: snapshot.meta?.actorSnapshot
        ? structuredClone(snapshot.meta.actorSnapshot)
        : undefined,
    },
  };
}

export function cloneSessionDataForRead(data: SessionData): SessionData {
  const cloned = structuredClone(data);
  // Re-materialize from the cloned lineage so callers keep explicit message
  // provenance after the read-isolation copy and can safely save context edits.
  if (cloned.lineage) cloned.messages = getSessionMessagesFromLineage(cloned.lineage);
  return cloned;
}

export function createSessionMeta(
  id: string,
  data: SessionData,
  lineage: KodaXSessionLineage | undefined,
  createdAt?: string,
  lineageIdentityFilterHash?: string,
): PersistedSessionMeta {
  return {
    _type: 'meta',
    title: data.title,
    id,
    gitRoot: data.gitRoot,
    tag: data.tag,
    runtimeInfo: data.runtimeInfo ? { ...data.runtimeInfo } : undefined,
    createdAt: createdAt ?? new Date().toISOString(),
    lastMessageAt: latestSessionMessageAt(lineage?.entries ?? [], data.lastMessageAt),
    scope: data.scope ?? 'user',
    uiHistory: data.uiHistory,
    errorMetadata: data.errorMetadata,
    extensionState: data.extensionState,
    extensionRecordCount: data.extensionRecords?.length ?? 0,
    artifactLedgerCount: data.artifactLedger?.length ?? 0,
    actorSnapshot: data.actorSnapshot ? structuredClone(data.actorSnapshot) : undefined,
    lineageVersion: lineage?.version,
    activeEntryId: lineage?.activeEntryId,
    lineageEntryCount: lineage?.entries.length ?? 0,
    activeMessageCount: lineage ? countActiveLineageMessages(lineage) : data.messages.length,
    lineageIdentityFilterHash,
  };
}

export function createResumeIndexEntry(
  id: string,
  title: string,
  msgCount: number,
  createdAt?: string,
  surface?: string,
  lastMessageAt?: string,
): ResumeIndexEntry {
  return {
    id,
    title,
    msgCount,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
    ...(surface !== undefined ? { surface } : {}),
  };
}

interface MetaUpdateFoldState {
  title?: string;
  tag?: string;
  activeEntryId?: string | null;
  activeMessageCount?: number;
  uiHistory?: KodaXSessionUiHistoryItem[];
  hasUiHistoryUpdate?: true;
  hasFullUiHistoryUpdate?: true;
  uiHistoryAppendBytes?: number;
  scope?: KodaXSessionScope;
  lineageIdentityFilterHash?: string;
  lastMessageAt?: string;
}

/**
 * Single canonical reducer for `meta_update` records, shared by both cold full
 * reads (`readPersistedSessionFile`) and hot incremental delta advancement
 * (`applyPersistedDeltaToSnapshot`) so persisted fields never drift.
 */
function applyMetaUpdateFields(
  state: MetaUpdateFoldState,
  parsed: PersistedMetaUpdateLine,
  lineBytes: number,
): void {
  if (parsed.title !== undefined) state.title = parsed.title;
  if (parsed.tag !== undefined) state.tag = parsed.tag;
  if (parsed.activeEntryId !== undefined) state.activeEntryId = parsed.activeEntryId;
  if (parsed.activeMessageCount !== undefined) state.activeMessageCount = parsed.activeMessageCount;
  if (parsed.uiHistory !== undefined) {
    state.hasUiHistoryUpdate = true;
    state.hasFullUiHistoryUpdate = true;
    state.uiHistory = normalizeKodaXSessionUiHistory(parsed.uiHistory);
  }
  if (parsed.uiHistoryTail !== undefined) {
    state.hasUiHistoryUpdate = true;
    state.uiHistory = normalizeKodaXSessionUiHistory(foldUiHistoryDelta(state.uiHistory, parsed));
  }
  if (parsed.uiHistory !== undefined || parsed.uiHistoryTail !== undefined) {
    state.uiHistoryAppendBytes = Math.max(
      parsed.uiHistoryAppendBytes ?? 0,
      (state.uiHistoryAppendBytes ?? 0) + lineBytes,
    );
  } else if (parsed.uiHistoryAppendBytes !== undefined) {
    state.uiHistoryAppendBytes = Math.max(
      state.uiHistoryAppendBytes ?? 0,
      parsed.uiHistoryAppendBytes,
    );
  }
  if (parsed.scope !== undefined) state.scope = parsed.scope as KodaXSessionScope;
  if (parsed.lineageIdentityFilterHash !== undefined) {
    state.lineageIdentityFilterHash = parsed.lineageIdentityFilterHash;
  }
  if (parsed.lastMessageAt !== undefined) state.lastMessageAt = parsed.lastMessageAt;
}

function applyMetaUpdateToSnapshot(
  snapshot: PersistedSessionSnapshot,
  parsed: PersistedMetaUpdateLine,
  lineBytes: number,
): void {
  const meta = snapshot.meta;
  if (!meta) return;
  const state: MetaUpdateFoldState = {
    title: meta.title,
    tag: meta.tag,
    activeEntryId: meta.activeEntryId,
    activeMessageCount: meta.activeMessageCount,
    uiHistory: meta.uiHistory,
    hasUiHistoryUpdate: snapshot.hasUiHistoryUpdate,
    hasFullUiHistoryUpdate: snapshot.hasFullUiHistoryUpdate,
    uiHistoryAppendBytes: snapshot.uiHistoryAppendBytes,
    scope: meta.scope,
    lineageIdentityFilterHash: meta.lineageIdentityFilterHash,
    lastMessageAt: meta.lastMessageAt,
  };
  applyMetaUpdateFields(state, parsed, lineBytes);
  meta.title = state.title ?? meta.title;
  meta.tag = state.tag;
  meta.activeEntryId = state.activeEntryId;
  meta.activeMessageCount = state.activeMessageCount;
  meta.uiHistory = state.uiHistory;
  meta.scope = state.scope;
  meta.lineageIdentityFilterHash = state.lineageIdentityFilterHash;
  meta.lastMessageAt = state.lastMessageAt;
  if (state.hasUiHistoryUpdate) snapshot.hasUiHistoryUpdate = true;
  if (state.hasFullUiHistoryUpdate) snapshot.hasFullUiHistoryUpdate = true;
  if (state.uiHistoryAppendBytes !== undefined) snapshot.uiHistoryAppendBytes = state.uiHistoryAppendBytes;
}

interface ParsedPersistedDelta {
  readonly addedEntries: readonly KodaXSessionEntry[];
  readonly metaUpdates: readonly { readonly parsed: PersistedMetaUpdateLine; readonly lineBytes: number }[];
}

function parsePersistedDeltaLines(deltaContent: string): ParsedPersistedDelta | undefined {
  const trimmed = deltaContent.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split('\n');
  const addedEntries: KodaXSessionEntry[] = [];
  const metaUpdates: { readonly parsed: PersistedMetaUpdateLine; readonly lineBytes: number }[] = [];
  const pending: KodaXSessionEntry[] = [];
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (isRecord(parsed) && isPendingSnapshot(parsed) && isPersistedLineageEntryLine(parsed)) {
      pending.push(parsed.entry);
      continue;
    }
    if (pending.length > 0) {
      if (!isPersistedMetaUpdateLine(parsed) || parsed.activeEntryId !== pending.at(-1)!.id) {
        return undefined;
      }
      addedEntries.push(...pending);
      pending.length = 0;
    }
    if (!isPersistedMetaUpdateLine(parsed)) return undefined;
    metaUpdates.push({ parsed, lineBytes: Buffer.byteLength(line, 'utf8') + 1 });
  }
  return pending.length === 0 ? { addedEntries, metaUpdates } : undefined;
}

/**
 * Purely advance a private, verified `ResolvedSessionSnapshot` by parsing the
 * exact incremental JSONL bytes committed to `main.jsonl`. Returns `undefined`
 * if any line is unrecognized or malformed so the caller falls back to a full read.
 */
export function applyPersistedDeltaToSnapshot(
  base: ResolvedSessionSnapshot,
  deltaContent: string,
  nextIdentity: StableFileIdentity,
): ResolvedSessionSnapshot | undefined {
  if (
    base.data.lineage === undefined
    || base.data.lineage.version !== 2
    || base.fileChangedDuringRead
  ) {
    return undefined;
  }
  const delta = parsePersistedDeltaLines(deltaContent);
  if (delta === undefined) return undefined;

  const state: MetaUpdateFoldState = {
    title: base.data.title,
    tag: base.data.tag,
    activeEntryId: base.data.lineage.activeEntryId,
    uiHistory: base.data.uiHistory,
    hasUiHistoryUpdate: base.hasUiHistoryUpdate,
    hasFullUiHistoryUpdate: base.hasFullUiHistoryUpdate,
    uiHistoryAppendBytes: base.uiHistoryAppendBytes,
    scope: base.data.scope,
    lineageIdentityFilterHash: base.lineageIdentityFilterHash,
    lastMessageAt: base.data.lastMessageAt,
  };
  for (const { parsed, lineBytes } of delta.metaUpdates) {
    applyMetaUpdateFields(state, parsed, lineBytes);
  }

  const nextActiveEntryId = state.activeEntryId ?? null;
  const lineageChanged = delta.addedEntries.length > 0
    || nextActiveEntryId !== base.data.lineage.activeEntryId;
  const nextLineage: KodaXSessionLineage = lineageChanged
    ? {
        version: base.data.lineage.version,
        activeEntryId: nextActiveEntryId,
        entries: delta.addedEntries.length > 0
          ? [...base.data.lineage.entries, ...delta.addedEntries]
          : base.data.lineage.entries,
      }
    : base.data.lineage;
  const nextMessages = lineageChanged
    ? getSessionMessagesFromLineage(nextLineage)
    : base.data.messages;

  return {
    createdAt: base.createdAt,
    filePath: base.filePath,
    hasUiHistoryUpdate: state.hasUiHistoryUpdate,
    hasFullUiHistoryUpdate: state.hasFullUiHistoryUpdate,
    ...(state.uiHistoryAppendBytes !== undefined ? { uiHistoryAppendBytes: state.uiHistoryAppendBytes } : {}),
    mainIdentity: nextIdentity,
    activeMessageCount: nextMessages.length,
    ...(state.lineageIdentityFilterHash !== undefined
      ? { lineageIdentityFilterHash: state.lineageIdentityFilterHash }
      : {}),
    data: {
      ...base.data,
      messages: nextMessages,
      lastMessageAt: validSessionTimestamp(state.lastMessageAt),
      title: state.title ?? base.data.title,
      tag: state.tag,
      scope: state.scope,
      uiHistory: state.uiHistory,
      lineage: nextLineage,
    },
  };
}

export async function readPersistedSessionFile(
  filePath: string,
  strict = false,
  contentOverride?: string,
): Promise<PersistedSessionSnapshot | null> {
  // Read directly and treat a missing file as "no session" rather than doing a
  // separate `existsSync` precheck — the precheck was TOCTOU-racy: a concurrent
  // deletion (another window, or opt-in session retention cleanup) between the
  // check and the read would surface as an uncaught ENOENT crash instead of a
  // graceful null. `load()` already treats null as "session not found".
  let rawContent = contentOverride;
  let mainIdentity: StableFileIdentity | undefined;
  let fileChangedDuringRead = false;
  if (rawContent === undefined) {
    try {
      const beforeReadIdentity = await statStableFileIdentity(filePath);
      rawContent = await fs.readFile(filePath, 'utf-8');
      const afterReadIdentity = await statStableFileIdentity(filePath);
      // A non-strict load may return the bytes it successfully read while a
      // concurrent writer atomically replaces the path. Only grant append
      // authority when both path identities prove those bytes came from the
      // same durable file; otherwise the next append must cold-merge, and
      // locked saves must reject the torn read as `data_changed`.
      mainIdentity = beforeReadIdentity !== null
        && afterReadIdentity !== null
        && sameStableFileIdentity(beforeReadIdentity, afterReadIdentity)
        ? afterReadIdentity
        : undefined;
      fileChangedDuringRead = mainIdentity === undefined;
      if (strict && mainIdentity === undefined) {
        throw new SessionReadError(
          'data_changed',
          `Session data changed while reading ${path.basename(filePath)}; re-read the Session.`,
        );
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }
  const trimmedContent = rawContent.trim();
  if (!trimmedContent) {
    return null;
  }

  const snapshot: PersistedSessionSnapshot = {
    legacyMessages: [],
    lineageEntries: [],
    artifactLedger: [],
    extensionRecords: [],
    malformedCount: 0,
    rawContent,
    ...(mainIdentity !== undefined ? { mainIdentity } : {}),
    ...(fileChangedDuringRead ? { fileChangedDuringRead: true } : {}),
  };

  const lines = trimmedContent.split('\n');
  // A snapshot batch becomes visible only at its matching meta_update.
  const pending: KodaXSessionEntry[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim().length === 0) {
      continue;
    }
    try {
      const parsed = JSON.parse(lines[index]!);
      if (index === 0 && isRecord(parsed) && parsed._type === 'meta') {
        if (
          strict
          && parsed.lineageVersion !== undefined
          && parsed.lineageVersion !== 2
        ) {
          throw new SessionReadError(
            'version_incompatible',
            `Unsupported Session lineage version in ${path.basename(filePath)}: ${String(parsed.lineageVersion)}`,
          );
        }
        snapshot.meta = parsed as unknown as PersistedSessionMeta;
        continue;
      }

      if (isRecord(parsed) && isPendingSnapshot(parsed) && isPersistedLineageEntryLine(parsed)) {
        pending.push(parsed.entry);
        continue;
      }
      if (pending.length > 0) {
        if (isPersistedMetaUpdateLine(parsed) && parsed.activeEntryId === pending.at(-1)!.id) {
          for (const entry of pending) snapshot.lineageEntries.push(entry);
        } else if (strict) {
          throw new SessionReadError('data_corrupt', 'Missing or mismatched Session snapshot commit.');
        } else {
          snapshot.malformedCount += 1;
        }
        pending.length = 0;
      }

      // meta_update: white-list merge into existing meta (append-only hot path support)
      if (isPersistedMetaUpdateLine(parsed)) {
        applyMetaUpdateToSnapshot(snapshot, parsed, Buffer.byteLength(lines[index]!, 'utf8') + 1);
        continue;
      }

      if (isPersistedLineageEntryLine(parsed)) {
        snapshot.lineageEntries.push(parsed.entry);
        continue;
      }

      if (isPersistedArtifactLedgerLine(parsed)) {
        snapshot.artifactLedger.push(parsed.entry);
        continue;
      }

      if (isPersistedExtensionRecordLine(parsed)) {
        snapshot.extensionRecords.push({
          id: parsed.id,
          extensionId: parsed.extensionId,
          type: parsed.type,
          ts: parsed.ts,
          data: parsed.data,
          dedupeKey: parsed.dedupeKey,
        });
        continue;
      }

      if (isKodaXMessage(parsed)) {
        snapshot.legacyMessages.push(parsed);
        continue;
      }

      if (strict) {
        throw new SessionReadError(
          'version_incompatible',
          `Unsupported Session record at ${path.basename(filePath)}:${index + 1}`,
        );
      }
      snapshot.malformedCount += 1;
    } catch (error: unknown) {
      if (error instanceof SessionReadError) throw error;
      if (error instanceof SyntaxError && index === lines.length - 1 && snapshot.meta
        && isTornSnapshotLine(lines[index]!, pending.length > 0, !!snapshot.meta.lineageIdentityFilterHash)) {
        delete snapshot.mainIdentity;
        break;
      }
      if (strict) {
        throw new SessionReadError(
          'data_corrupt',
          `Malformed Session record at ${path.basename(filePath)}:${index + 1}`,
        );
      }
      snapshot.malformedCount += 1;
    }
  }

  // Never authorize an append over uncommitted or malformed bytes.
  if (pending.length || snapshot.malformedCount) delete snapshot.mainIdentity;
  return snapshot;
}

// Session-list scale fix (modeled on claudecode `sessionStoragePortable.ts`):
// `list()` only needs the `meta` first line of each session, but historically
// `fs.readFile`'d the WHOLE file (a 24MB archive or 6MB transcript) just to read
// line 1 + count lines. On a large sessions dir (hundreds of files / hundreds of
// MB) that turned `kodax -c` + the session picker into a multi-second blocking
// read. We now read only the first line via a single fd. The whole-file read is
// kept ONLY for a legacy non-`meta` session, whose msgCount is the total line
// count.
// Most meta lines are about 1KB, so the first read is small. Legacy actor
// snapshots can reach megabytes; the read size doubles up to the cap for those.
const SESSION_HEAD_FIRST_READ_BYTES = 4096;

const SESSION_HEAD_READ_BYTES = 65536;

/** Bytes of the first line without its newline; undefined for an empty file. */
async function readFirstLineBytes(
  handle: fs.FileHandle,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let offset = 0;
  let readBytes = SESSION_HEAD_FIRST_READ_BYTES;
  while (true) {
    throwIfSessionReadAborted(signal);
    const buffer = Buffer.allocUnsafe(readBytes);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    if (bytesRead === 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    const newline = chunk.indexOf(0x0a);
    chunks.push(newline < 0 ? chunk : chunk.subarray(0, newline));
    if (newline >= 0) break;
    offset += bytesRead;
    readBytes = Math.min(readBytes * 2, SESSION_HEAD_READ_BYTES);
  }
  // A line can span chunks; join before decoding so a UTF-8 character split
  // at a read boundary stays intact.
  return chunks.length === 0 ? undefined : Buffer.concat(chunks);
}

export async function readSessionMetadata(
  filePath: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const handle = await fs.open(filePath, 'r');
  try {
    const line = await readFirstLineBytes(handle, signal);
    if (line === undefined) {
      throw new SessionReadError('data_corrupt', 'Session metadata is empty');
    }
    let value: unknown;
    try {
      value = JSON.parse(line.toString('utf8').trim());
    } catch (error: unknown) {
      throw new SessionReadError(
        'data_corrupt',
        `Session metadata is invalid: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!isRecord(value) || value._type !== 'meta') return {};
    return value;
  } finally {
    await handle.close();
  }
}

export async function readConversationPageAdmission(
  filePath: string,
): Promise<ConversationPageCacheAdmission> {
  const value = await readSessionMetadata(filePath);
  const runtimeInfo = isKodaXSessionRuntimeInfo(value.runtimeInfo) ? value.runtimeInfo : undefined;
  return {
    ...(runtimeInfo?.surface !== undefined ? { surface: runtimeInfo.surface } : {}),
    ...(runtimeInfo?.profileId !== undefined ? { profileId: runtimeInfo.profileId } : {}),
  };
}

export async function readSessionFirstLine(filePath: string): Promise<string | null> {
  let fh: fs.FileHandle | undefined;
  try {
    fh = await fs.open(filePath, 'r');
    const line = await readFirstLineBytes(fh);
    return line === undefined ? null : line.toString('utf8').trim();
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

export async function countSessionLines(filePath: string): Promise<number> {
  try {
    const content = (await fs.readFile(filePath, 'utf-8')).trim();
    if (!content) {
      return 0;
    }
    return content.split('\n').length;
  } catch {
    return 0;
  }
}

export type SessionLocationState =
  | {
      readonly kind: 'located';
      readonly filePath: string;
      /** Safe for strict reads because all project locations were inspected. */
      readonly globallyVerified: boolean;
      /** Root + durable epoch that the global verification was derived from. */
      readonly topologyIdentity?: SessionTopologyIdentity;
    }
  | { readonly kind: 'ambiguous'; readonly filePaths: readonly string[] };

const processSessionLocationIndexes = new Map<
  string,
  Map<string, SessionLocationState>
>();

export function processSessionLocationIndex(
  sessionsDir: string,
): Map<string, SessionLocationState> {
  let index = processSessionLocationIndexes.get(sessionsDir);
  if (index === undefined) {
    index = new Map<string, SessionLocationState>();
    processSessionLocationIndexes.set(sessionsDir, index);
  }
  return index;
}

/** Closes the inherited parent history in a side chat; the side-chat intent eval replays it verbatim. */
export const SIDE_BOUNDARY_TEXT = 'Side conversation boundary. Everything above is inherited reference material. Only subsequent user requests are active.';
