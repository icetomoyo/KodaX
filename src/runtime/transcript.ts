import {
  createRuntimeHistoryPageCapacityError,
  createRuntimeResyncError,
  createRuntimeTranscriptSnapshotInvalidError,
  isExpectedRuntimeReadTermination,
  normalizeError,
} from './errors.js';
import type {
  RuntimeConversationCachePageCursor,
  RuntimeHistoryEntryChunk,
  RuntimeHistoryEntryChunkInput,
  RuntimeHistorySlice,
  RuntimeHistorySliceItem,
  RuntimeHistorySnapshotEntry,
  RuntimeReadBudget,
  RuntimeTranscriptChunkCursor,
  RuntimeTranscriptPageCursor,
  RuntimeTranscriptSnapshotEntryDescriptor,
  RuntimeTranscriptSnapshotView,
} from './internal-types.js';
import {
  DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
  MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
  MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
} from './limits.js';
import { sessionReadOptionsFromBudget } from './session-admission.js';
import type {
  RuntimeConversationHistoryEntryChunk,
  RuntimeConversationHistoryEntryChunkInput,
  RuntimeConversationHistorySlice,
  RuntimeConversationHistorySliceEntry,
  RuntimeTranscript,
  RuntimeTranscriptEntryChunk,
  RuntimeTranscriptEntryChunkInput,
  RuntimeTranscriptSlice,
  RuntimeTranscriptSliceEntry,
} from './types.js';
import { isRecord } from './validation.js';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import type { SessionConversationHistoryData, SessionConversationHistoryEntry, SessionTranscriptEntry } from '@kodax-ai/host/headless';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

export function createRuntimeTranscriptRevision(
  transcript: RuntimeTranscript | null,
): string {
  return transcript === null
    ? createRuntimeTranscriptRevisionFromSerialized("null")
    : createRuntimeTranscriptEntriesRevision(transcript.transcriptEntries);
}

function createRuntimeTranscriptEntriesRevision(
  entries: readonly SessionTranscriptEntry[],
  visit?: (entry: SessionTranscriptEntry, encoded: Buffer) => void,
): string {
  return createRuntimeHistoryEntriesRevision(
    entries,
    "kodax-transcript-entries-v1\0",
    "",
    visit,
  );
}

function createRuntimeHistoryEntriesRevision<TEntry>(
  entries: readonly TEntry[],
  domain: string,
  context: string,
  visit?: (entry: TEntry, encoded: Buffer) => void,
): string {
  const hash = createHash("sha256");
  hash.update(domain);
  if (context.length > 0) {
    hash.update(`${Buffer.byteLength(context, "utf8")}:`);
    hash.update(context);
  }
  for (const entry of entries) {
    const encoded = Buffer.from(JSON.stringify(entry), "utf8");
    hash.update(`${encoded.length}:`);
    hash.update(encoded);
    visit?.(entry, encoded);
  }
  return `sha256:${hash.digest("hex")}`;
}

export function runtimeConversationRevisionContext(
  history: SessionConversationHistoryData,
): string {
  return JSON.stringify({
    sourceRevision: history.sourceRevision,
    status: history.status,
    issues: history.issues,
  });
}

export function createRuntimeConversationHistoryRevision(
  history: SessionConversationHistoryData,
): string {
  return hostInfrastructure.createSessionConversationHistoryRevision(history);
}

function createRuntimeTranscriptRevisionFromSerialized(
  serialized: string,
): string {
  return `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
}

export function runtimeHistoryEntryDescriptorIdentity(
  entry: RuntimeHistorySnapshotEntry,
): { readonly entryId?: string; readonly boundaryId?: string } {
  if ("entryId" in entry && typeof entry.entryId === "string") {
    return { entryId: entry.entryId };
  }
  return "boundaryId" in entry && typeof entry.boundaryId === "string"
    ? { boundaryId: entry.boundaryId }
    : {};
}

export function encodeRuntimeTranscriptCursor(
  cursor:
    | RuntimeTranscriptPageCursor
    | RuntimeConversationCachePageCursor
    | RuntimeTranscriptChunkCursor,
): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeRuntimeTranscriptCursor(
  cursor: string,
):
  | RuntimeTranscriptPageCursor
  | RuntimeConversationCachePageCursor
  | RuntimeTranscriptChunkCursor {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch (error: unknown) {
    throw createRuntimeResyncError(
      `Invalid transcript cursor: ${normalizeError(error).message}`,
    );
  }
  if (!isRecord(value) || typeof value.revision !== "string") {
    throw createRuntimeResyncError("Invalid transcript cursor payload");
  }
  const view = value.view === undefined || value.view === "transcript"
    ? "transcript"
    : value.view === "conversation"
      ? "conversation"
      : undefined;
  if (view === undefined) {
    throw createRuntimeResyncError("Invalid transcript cursor view");
  }
  if (
    value.kind === "conversation_cache_page"
    && view === "conversation"
    && Number.isSafeInteger(value.end)
    && Number(value.end) >= 0
  ) {
    return {
      kind: "conversation_cache_page",
      view,
      revision: value.revision,
      end: Number(value.end),
    };
  }
  if (
    value.kind === "page" &&
    Number.isSafeInteger(value.end) &&
    Number(value.end) >= 0
  ) {
    return {
      kind: "page",
      view,
      revision: value.revision,
      end: Number(value.end),
    };
  }
  if (
    value.kind === "entry" &&
    Number.isSafeInteger(value.entryIndex) &&
    Number(value.entryIndex) >= 0 &&
    Number.isSafeInteger(value.offset) &&
    Number(value.offset) >= 0
  ) {
    return {
      kind: "entry",
      view,
      revision: value.revision,
      entryIndex: Number(value.entryIndex),
      offset: Number(value.offset),
    };
  }
  throw createRuntimeResyncError("Invalid transcript cursor payload");
}

export async function createRuntimeTranscriptSlice(
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
  cursor?: string,
  requestedLimit?: number,
): Promise<RuntimeTranscriptSlice> {
  if (snapshot.view !== "transcript") {
    throw createRuntimeResyncError("Transcript snapshot view does not match the request");
  }
  const slice = await createRuntimeHistorySlice(
    snapshot,
    budget,
    cursor,
    requestedLimit,
  );
  return {
    revision: snapshot.revision,
    entries: slice.entries.map((item): RuntimeTranscriptSliceEntry => ({
      index: item.index,
      ...(item.entryId !== undefined ? { entryId: item.entryId } : {}),
      byteLength: item.byteLength,
      oversized: item.oversized,
      ...(item.entry !== undefined
        ? { entry: item.entry as SessionTranscriptEntry }
        : {}),
    })),
    hasMore: slice.hasMore,
    ...(slice.nextCursor !== undefined ? { nextCursor: slice.nextCursor } : {}),
  };
}

async function createRuntimeHistorySlice(
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
  cursor?: string,
  requestedLimit?: number,
  reservedBytes = 0,
): Promise<RuntimeHistorySlice> {
  const limit = requestedLimit ?? DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error("transcript page limit must be a positive safe integer");
  }
  const normalizedLimit = Math.min(limit, MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT);
  if (reservedBytes > MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES) {
    throw createRuntimeHistoryPageCapacityError();
  }
  let end = snapshot.entries.length;
  if (cursor !== undefined) {
    const parsed = decodeRuntimeTranscriptCursor(cursor);
    if (
      parsed.kind !== "page"
      || parsed.revision !== snapshot.revision
      || parsed.view !== snapshot.view
    ) {
      throw createRuntimeResyncError(
        "Transcript cursor is stale; request a fresh observation snapshot",
      );
    }
    end = Math.min(parsed.end, snapshot.entries.length);
  }

  const entries: RuntimeHistorySliceItem[] = [];
  let encodedBytes = reservedBytes;
  let start = end;
  for (let index = end - 1; index >= 0; index -= 1) {
    sessionReadOptionsFromBudget(budget);
    if (entries.length >= normalizedLimit) break;
    const descriptor = snapshot.entries[index]!;
    const byteLength = descriptor.byteLength;
    const entry = byteLength <= MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES
      ? await parseRuntimeTranscriptSnapshotEntry(
          snapshot,
          descriptor,
          budget,
        )
      : undefined;
    const item: RuntimeHistorySliceItem = {
      index,
      ...(descriptor.entryId !== undefined
        ? { entryId: descriptor.entryId }
        : {}),
      ...(descriptor.boundaryId !== undefined
        ? { boundaryId: descriptor.boundaryId }
        : {}),
      byteLength,
      oversized: byteLength > MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
      ...(entry !== undefined ? { entry } : {}),
    };
    const itemBytes = Buffer.byteLength(JSON.stringify(item), "utf8");
    if (encodedBytes + itemBytes > MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES) {
      if (entries.length === 0) throw createRuntimeHistoryPageCapacityError();
      break;
    }
    entries.unshift(item);
    encodedBytes += itemBytes;
    start = index;
  }
  sessionReadOptionsFromBudget(budget);
  const hasMore = start > 0;
  return {
    entries,
    hasMore,
    ...(hasMore
      ? {
          nextCursor: encodeRuntimeTranscriptCursor({
            kind: "page",
            view: snapshot.view,
            revision: snapshot.revision,
            end: start,
          }),
        }
      : {}),
  };
}

export async function createRuntimeConversationHistorySlice(
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
  cursor?: string,
  requestedLimit?: number,
): Promise<RuntimeConversationHistorySlice> {
  if (snapshot.view !== "conversation" || snapshot.conversation === undefined) {
    throw createRuntimeResyncError("Conversation snapshot view does not match the request");
  }
  const slice = await createRuntimeHistorySlice(
    snapshot,
    budget,
    cursor,
    requestedLimit,
    Buffer.byteLength(JSON.stringify({
      revision: snapshot.revision,
      sourceRevision: snapshot.conversation.sourceRevision,
      status: snapshot.conversation.status,
      issues: snapshot.conversation.issues,
    }), "utf8"),
  );
  const lastIndex = slice.entries.at(-1)?.index;
  return {
    revision: snapshot.revision,
    sourceRevision: snapshot.conversation.sourceRevision,
    status: snapshot.conversation.status,
    issues: structuredClone(snapshot.conversation.issues),
    entries: slice.entries.map((item): RuntimeConversationHistorySliceEntry => ({
      index: item.index,
      ...(item.boundaryId !== undefined ? { boundaryId: item.boundaryId } : {}),
      byteLength: item.byteLength,
      oversized: item.oversized,
      ...(item.entry !== undefined
        ? { entry: item.entry as SessionConversationHistoryEntry }
        : {}),
    })),
    ...(lastIndex !== undefined && lastIndex + 1 < snapshot.entries.length
      ? { newerCursor: 'newer.' + encodeRuntimeTranscriptCursor({ kind: 'page', view: 'conversation',
          revision: snapshot.revision, end: lastIndex + 1 }) } : {}),
    hasMore: slice.hasMore,
    ...(slice.nextCursor !== undefined ? { nextCursor: slice.nextCursor } : {}),
  };
}

export async function createRuntimeTranscriptEntryChunkFromSnapshot(
  input: RuntimeTranscriptEntryChunkInput,
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
): Promise<RuntimeTranscriptEntryChunk> {
  if (snapshot.view !== "transcript") {
    throw createRuntimeResyncError("Transcript snapshot view does not match the request");
  }
  const chunk = await createRuntimeHistoryEntryChunkFromSnapshot(
    input,
    snapshot,
    budget,
  );
  return {
    revision: chunk.revision,
    entryIndex: chunk.entryIndex,
    ...(chunk.entryId !== undefined ? { entryId: chunk.entryId } : {}),
    encoding: "base64-json",
    data: chunk.data,
    hasMore: chunk.hasMore,
    ...(chunk.nextCursor !== undefined ? { nextCursor: chunk.nextCursor } : {}),
  };
}

async function createRuntimeHistoryEntryChunkFromSnapshot(
  input: RuntimeHistoryEntryChunkInput,
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
): Promise<RuntimeHistoryEntryChunk> {
  if (input.revision !== snapshot.revision) {
    throw createRuntimeResyncError(
      "Transcript revision changed; request a fresh observation snapshot",
    );
  }
  const descriptor = snapshot.entries[input.entryIndex];
  if (descriptor === undefined) {
    throw new Error(
      `Transcript entry index is out of range: ${input.entryIndex}`,
    );
  }
  let offset = 0;
  if (input.cursor !== undefined) {
    const parsed = decodeRuntimeTranscriptCursor(input.cursor);
    if (
      parsed.kind !== "entry" ||
      parsed.revision !== snapshot.revision ||
      parsed.view !== snapshot.view ||
      parsed.entryIndex !== input.entryIndex
    ) {
      throw createRuntimeResyncError(
        "Transcript entry cursor is stale; restart entry retrieval",
      );
    }
    offset = parsed.offset;
  }
  if (offset > descriptor.byteLength) {
    throw createRuntimeResyncError("Transcript entry cursor offset is invalid");
  }
  if (offset % MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES !== 0) {
    throw createRuntimeResyncError("Transcript entry cursor offset is invalid");
  }
  const nextOffset = Math.min(
    descriptor.byteLength,
    offset + MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
  );
  const encoded = await readRuntimeTranscriptSnapshotBytes(
    snapshot.filePath,
    descriptor.offset + offset,
    nextOffset - offset,
    budget,
  );
  assertRuntimeTranscriptSnapshotDigest(
    encoded,
    descriptor.chunkDigests[offset / MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES],
  );
  sessionReadOptionsFromBudget(budget);
  const hasMore = nextOffset < descriptor.byteLength;
  return {
    revision: snapshot.revision,
    entryIndex: input.entryIndex,
    ...(descriptor.entryId !== undefined
      ? { entryId: descriptor.entryId }
      : {}),
    ...(descriptor.boundaryId !== undefined
      ? { boundaryId: descriptor.boundaryId }
      : {}),
    data: encoded.toString("base64"),
    hasMore,
    ...(hasMore
      ? {
          nextCursor: encodeRuntimeTranscriptCursor({
            kind: "entry",
            view: snapshot.view,
            revision: snapshot.revision,
            entryIndex: input.entryIndex,
            offset: nextOffset,
          }),
        }
      : {}),
  };
}

export async function createRuntimeConversationEntryChunkFromSnapshot(
  input: RuntimeConversationHistoryEntryChunkInput,
  snapshot: RuntimeTranscriptSnapshotView,
  budget: RuntimeReadBudget,
): Promise<RuntimeConversationHistoryEntryChunk> {
  if (snapshot.view !== "conversation") {
    throw createRuntimeResyncError("Conversation snapshot view does not match the request");
  }
  const chunk = await createRuntimeHistoryEntryChunkFromSnapshot(
    input,
    snapshot,
    budget,
  );
  return {
    revision: chunk.revision,
    entryIndex: chunk.entryIndex,
    ...(chunk.boundaryId !== undefined ? { boundaryId: chunk.boundaryId } : {}),
    encoding: "base64-json",
    data: chunk.data,
    hasMore: chunk.hasMore,
    ...(chunk.nextCursor !== undefined ? { nextCursor: chunk.nextCursor } : {}),
  };
}

async function parseRuntimeTranscriptSnapshotEntry(
  snapshot: RuntimeTranscriptSnapshotView,
  descriptor: RuntimeTranscriptSnapshotEntryDescriptor,
  budget: RuntimeReadBudget,
): Promise<RuntimeHistorySnapshotEntry> {
  const encoded = await readRuntimeTranscriptSnapshotBytes(
    snapshot.filePath,
    descriptor.offset,
    descriptor.byteLength,
    budget,
  );
  assertRuntimeTranscriptSnapshotDigest(encoded, descriptor.chunkDigests[0]);
  try {
    return JSON.parse(encoded.toString("utf8")) as RuntimeHistorySnapshotEntry;
  } catch (error: unknown) {
    throw createRuntimeTranscriptSnapshotInvalidError(
      `Transcript snapshot entry is corrupt: ${normalizeError(error).message}`,
    );
  }
}

async function readRuntimeTranscriptSnapshotBytes(
  filePath: string,
  offset: number,
  length: number,
  budget: RuntimeReadBudget,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, "r");
    let read = 0;
    while (read < length) {
      const result = await handle.read(
        buffer,
        read,
        length - read,
        offset + read,
      );
      if (result.bytesRead === 0) {
        throw new Error("Transcript snapshot ended unexpectedly.");
      }
      read += result.bytesRead;
      sessionReadOptionsFromBudget(budget);
    }
    return buffer;
  } catch (error: unknown) {
    if (isExpectedRuntimeReadTermination(error)) throw error;
    throw createRuntimeTranscriptSnapshotInvalidError(
      `Transcript snapshot is unavailable: ${normalizeError(error).message}`,
    );
  } finally {
    if (handle !== undefined) await handle.close();
  }
}

export async function writeFileHandleFully(
  handle: fs.promises.FileHandle,
  buffer: Buffer,
): Promise<void> {
  let written = 0;
  while (written < buffer.length) {
    const result = await handle.write(
      buffer,
      written,
      buffer.length - written,
      null,
    );
    if (result.bytesWritten === 0) {
      throw new Error("Transcript snapshot write made no progress.");
    }
    written += result.bytesWritten;
  }
}

function assertRuntimeTranscriptSnapshotDigest(
  encoded: Buffer,
  expected: string | undefined,
): void {
  const actual = createHash("sha256").update(encoded).digest("hex");
  if (expected === undefined || actual !== expected) {
    throw createRuntimeTranscriptSnapshotInvalidError(
      "Transcript snapshot integrity check failed; request a fresh boundary",
    );
  }
}
