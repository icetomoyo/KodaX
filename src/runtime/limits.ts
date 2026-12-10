

// A remote user may step away; the timeout rejects the call and the Run goes on.
export const DEFAULT_PERMISSION_TIMEOUT_MS = 30 * 60_000;

export const DEFAULT_USER_INPUT_TIMEOUT_MS = 0;

export const MAX_RUNTIME_TIMEOUT_MS = 2_147_483_647;

export const MAX_RUNTIME_PENDING_EVENTS = 1_024;

export const MAX_RUNTIME_PENDING_EVENT_BYTES = 1024 * 1024;

export const MAX_RUNTIME_MEMORY_RUNS = 1_000;

export const MAX_RUNTIME_RECENT_PERSISTED_RUNS = 200;

export const MAX_RUNTIME_PENDING_RUN_STATUSES = 1_000;

export const MAX_RUNTIME_RUN_STATUS_INDEX_BYTES = 2 * 1024 * 1024;

export const MAX_RUNTIME_RUN_STATUS_INDEX_ID_BYTES = 512;

export const MAX_RUNTIME_ARTIFACT_BYTES = 256 * 1024 * 1024;

export const RUNTIME_EVENT_COALESCE_INTERVAL_MS = 50;

export const MAX_RUNTIME_COALESCED_EVENT_BYTES = 8 * 1024;

export const MAX_RUNTIME_SNAPSHOT_ATTEMPTS = 8;

export const MAX_RUNTIME_OBSERVATION_HANDOFF_EVENTS = 256;

export const MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES = 512 * 1024;

export const MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES = 128 * 1024;

export const MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES = 256 * 1024;

export const DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT = 50;

export const MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT = 200;

export const MAX_RUNTIME_TRANSCRIPT_SNAPSHOTS = 8;

export const MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES = 64 * 1024 * 1024;

export const MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES = 16;

export const RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES = 4 * 1024;

export const MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES = 256;

export const MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_BYTES = 1024 * 1024;

export const RUNTIME_TRANSCRIPT_SNAPSHOT_CLOSE_DRAIN_MS = 250;

export const RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS = 5 * 60_000;

export const RUNTIME_TRANSCRIPT_SNAPSHOT_DIR_PREFIX =
  "kodax-transcript-snapshots-";

export const RUNTIME_ACTOR_CANCELLATION_FINALIZATION_MS = 5_000;

export const RUNTIME_ACTOR_FINALIZATION_MS = 30_000;

/**
 * Durable Stop reason marking a user redirect: the old execution is cancelled
 * but the explicitly requested follow-up input keeps its queue continuation.
 * Distinct from a plain stop, which never auto-continues queued work.
 */
export const RUNTIME_REDIRECT_STOP_REASON = "runtime run redirected by user";

/** Durable Stop reason of a Run the Host stopped because it reached its time limit. */
export const RUNTIME_TIME_LIMIT_STOP_REASON = "The Run reached its time limit.";

export const RUNTIME_TOKEN_LIMIT_STOP_REASON = "The Run reached its token limit.";

export const RUNTIME_ACTOR_REPAIR_INITIAL_RETRY_MS = 100;

export const RUNTIME_ACTOR_REPAIR_MAX_RETRY_MS = 30_000;

// Several File Session writer-eligibility bounds (65 s). After this a Run
// whose Actor repair has not succeeded gets its final failure; the Session
// stays fenced until a background repair or restart recovery confirms the
// Actor tree (Issue 413).
export const RUNTIME_ACTOR_REPAIR_BUDGET_MS = 5 * 60_000;

export const RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS = [5, 15] as const;

export const RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400] as const;

export const RUNTIME_PREFLIGHT_READ_RETRY_DELAYS_MS = [10, 25, 50, 100] as const;

export const RUNTIME_LEGACY_LINEAGE_FALLBACK_TIMESTAMP = "1970-01-01T00:00:00.000Z";

export const MAX_RUNTIME_INPUT_PREVIEW_LENGTH = 1_024;

export const RUNTIME_PERMISSION_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  "tool_call",
  "tool_describe",
]);

export const RUNTIME_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  "image",
  "file",
  "video",
]);

export function assertRuntimeTimeout(
  name: string,
  value: number | undefined,
  minimum: 0 | 1,
): void {
  if (
    value === undefined
    || (
      Number.isSafeInteger(value)
      && value >= minimum
      && value <= MAX_RUNTIME_TIMEOUT_MS
    )
  ) return;
  const qualifier = minimum === 0 ? "non-negative" : "positive";
  throw new Error(
    `${name} must be a ${qualifier} integer no greater than ${MAX_RUNTIME_TIMEOUT_MS}.`,
  );
}
