import type { PersistedLineageEntryLine, PersistedMetaUpdateLine } from './storage-types.js';

// Complete records are read by field. Only a torn JSON token needs wire order.
const marker = { pendingSnapshot: true } as const;
const commit = { _type: 'meta_update' } as const;
const entryPrefix = JSON.stringify(marker).slice(0, -1) + ',';
const commitPrefix = JSON.stringify(commit).slice(0, -1) + ',';

export function encodeSnapshotTail(
  entries: readonly PersistedLineageEntryLine[], update: Omit<PersistedMetaUpdateLine, '_type'>,
): string {
  const lines = entries.map(({ _type, entry }) => JSON.stringify({ ...marker, _type, entry }));
  lines.push(JSON.stringify({ ...commit, ...update }));
  return '\n' + lines.join('\n');
}

export function isPendingSnapshot(record: { pendingSnapshot?: unknown } | undefined): boolean {
  return record?.pendingSnapshot === true;
}

/** Called only for a syntax error at EOF, never for an invalid interior record. */
export function isTornSnapshotLine(line: string, pending: boolean, hasFilter: boolean): boolean {
  // Before the first key is visible, only a modern append-capable Session
  // (or an already marked batch) can authorize dropping "{" or '{"'.
  if (line.length < 3 && !pending && !hasFilter) return false;
  return entryPrefix.startsWith(line) || line.startsWith(entryPrefix)
    || (pending && (commitPrefix.startsWith(line) || line.startsWith(commitPrefix)));
}
