import type {
  SessionConversationHistoryEntry,
  SessionConversationHistoryIssue,
  SessionConversationHistoryStatus,
  SessionTranscriptEntry,
} from '../headless.js';

export type RuntimeHistorySnapshotViewKind = "transcript" | "conversation";

export type RuntimeHistorySnapshotEntry =
  | SessionTranscriptEntry
  | SessionConversationHistoryEntry;

export interface RuntimeConversationSnapshotMetadata {
  readonly sourceRevision: string;
  readonly status: SessionConversationHistoryStatus;
  readonly issues: readonly SessionConversationHistoryIssue[];
  readonly boundaryRevision: string;
}

export interface RuntimeTranscriptPageCursor {
  readonly kind: "page";
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly end: number;
}

export interface RuntimeConversationCachePageCursor {
  readonly kind: "conversation_cache_page";
  readonly view: "conversation";
  readonly revision: string;
  readonly end: number;
}

export interface RuntimeTranscriptChunkCursor {
  readonly kind: "entry";
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly entryIndex: number;
  readonly offset: number;
}

export interface RuntimeTranscriptSnapshotEntryDescriptor {
  readonly offset: number;
  readonly byteLength: number;
  readonly chunkDigests: readonly string[];
  readonly entryId?: string;
  readonly boundaryId?: string;
}

export interface RuntimeTranscriptSnapshotView {
  readonly view: RuntimeHistorySnapshotViewKind;
  readonly revision: string;
  readonly sourceRevision: string;
  readonly filePath: string;
  readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
  readonly conversation?: RuntimeConversationSnapshotMetadata;
}

export interface RuntimeHistorySliceItem {
  readonly index: number;
  readonly entryId?: string;
  readonly boundaryId?: string;
  readonly byteLength: number;
  readonly oversized: boolean;
  readonly entry?: RuntimeHistorySnapshotEntry;
}

export interface RuntimeHistorySlice {
  readonly entries: readonly RuntimeHistorySliceItem[];
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}

export interface RuntimeHistoryEntryChunkInput {
  readonly revision: string;
  readonly entryIndex: number;
  readonly cursor?: string;
}

export interface RuntimeHistoryEntryChunk {
  readonly revision: string;
  readonly entryIndex: number;
  readonly entryId?: string;
  readonly boundaryId?: string;
  readonly data: string;
  readonly hasMore: boolean;
  readonly nextCursor?: string;
}
