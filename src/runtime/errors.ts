import {
  MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES,
} from './limits.js';
import type { RuntimeConversationHistoryBoundary, RuntimeSetActiveEntryInput } from './types.js';
import { isRecord } from './validation.js';
import type { KodaXSessionLineage } from '@kodax-ai/agent';
import { resolveSessionLineageTarget } from '@kodax-ai/agent/session-lineage';
import type { ClientHistoryTurnTarget } from '@kodax-ai/coding/client-contract';
import * as hostInfrastructure from '@kodax-ai/host/headless';

/** A recoverable Auto LLM configuration error that must never become approval work. */
export class RuntimeAutoModeConfigurationError extends Error {
  readonly code = "auto_mode_classifier_model_required" as const;
  readonly recoverable = true as const;

  constructor(message: string) {
    super(message);
    this.name = "RuntimeAutoModeConfigurationError";
  }
}

export class RuntimeContinuationStaleError extends Error {
  constructor(readonly afterRunId: string) {
    super(`Runtime continuation target is already terminal: ${afterRunId}`);
    this.name = "RuntimeContinuationStaleError";
  }
}

export class RuntimeStatusLockCleanupError extends Error {
  constructor(readonly cleanupError: unknown) {
    super("Runtime status lock cleanup failed after the operation completed", {
      cause: cleanupError,
    });
    this.name = "RuntimeStatusLockCleanupError";
  }
}

export class RuntimeStatusLockTimeoutError extends Error {
  constructor(readonly lockFile: string) {
    super(`Runtime status lock timed out: ${lockFile}`);
    this.name = "RuntimeStatusLockTimeoutError";
  }
}

// The conversation page cache reads under a strict quiescent boundary; these
// codes mark a transient boundary miss that an immediately idle session
// resolves on a retry (T09's public paging still resyncs callers instead).
export function isTransientConversationBoundaryError(error: unknown): boolean {
  return isRecord(error)
    && (error.code === "data_changed" || error.code === "resync_required");
}

export function runtimeErrorCode(error: unknown): string | undefined {
  return isRecord(error) && typeof error.code === "string"
    ? error.code
    : undefined;
}

export function isExpectedRuntimeReadTermination(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error.code === "read_timeout" || error.code === "read_cancelled";
}

/** A missing Session is the caller's to handle, so it carries a code a client can branch on. */
export function sessionNotFoundError(sessionId: string): Error & { readonly code: "not_found" } {
  return Object.assign(new Error(`Session not found: ${sessionId}`), { code: "not_found" as const });
}

export function runNotFoundError(runId: string): Error & { readonly code: "not_found" } {
  return Object.assign(new Error(`Runtime run not found: ${runId}`), { code: "not_found" as const });
}

export function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function createRuntimeConflictError(
  message: string,
  currentRevision: number,
): Error & { readonly code: "conflict"; readonly currentRevision: number } {
  return Object.assign(new Error(message), {
    code: "conflict" as const,
    currentRevision,
  });
}

/** The revision a caller expected is no longer the current one. `data` tells this conflict from every other. */
/** A setting the Host cannot use is the caller's mistake, not the Host's. */
export function createRuntimeInvalidParamsError(error: unknown): Error & { readonly code: "invalid_params" } {
  return Object.assign(new Error(normalizeError(error).message), { code: "invalid_params" as const });
}

export function createRuntimeStaleRevisionError(message: string, currentRevision: number): Error {
  return Object.assign(createRuntimeConflictError(message, currentRevision), {
    data: { conflict: "revision_conflict" as const, currentRevision },
  });
}

export function createSessionArchivedError(
  sessionId: string,
): Error & { readonly code: "session_archived" } {
  return Object.assign(
    new Error(
      `Session is archived and cannot execute until it is unarchived: ${sessionId}`,
    ),
    { code: "session_archived" as const },
  );
}

/**
 * Whether a branch switch may go ahead: the conversation still stands where the
 * caller read it, or the switch is already in place and is being sent again.
 * A target that does not resolve is left to the switch, which reports it.
 */
export function branchSwitchApplies(lineage: KodaXSessionLineage, input: RuntimeSetActiveEntryInput): boolean {
  const head = lineage.activeEntryId ?? null;
  if (input.expectedHead === undefined || head === input.expectedHead) return true;
  const target = resolveSessionLineageTarget(lineage, input.entryId);
  if (target === undefined || head === target.id) return true;
  const active = lineage.entries.find(entry => entry.id === head);
  return input.summarizeCurrentBranch === true && active?.type === 'branch_summary' && active.parentId === target.id;
}

export function createRuntimeResyncError(
  message: string,
  reason: import('@kodax-ai/coding/client-contract').ClientHistoryResyncReason = 'source_changed',
): Error & { readonly code: "resync_required" } {
  return Object.assign(new Error(message), {
    code: "resync_required" as const,
    data: { reason },
  });
}

/** Keeps the storage conflict reason so a client can tell a live writer from changed history. */
export function createSessionReadResyncError(
  error: hostInfrastructure.SessionReadError,
  message = error.message,
): Error & { readonly code: "resync_required" } {
  return createRuntimeResyncError(message, error.reason ?? 'source_changed');
}

export function normalizeConversationBoundaryMutationError(error: unknown): Error {
  if (error instanceof hostInfrastructure.SessionReadError && error.code === "data_changed") {
    return createSessionReadResyncError(
      error,
      "Conversation history changed; acquire a fresh history boundary",
    );
  }
  return normalizeError(error);
}

export function runtimeTurnBoundary(sessionId: string, turn: ClientHistoryTurnTarget, before = false): RuntimeConversationHistoryBoundary {
  if (turn.sessionId !== sessionId || turn.historyBoundary?.kind !== 'turn_end'
    || !turn.startBoundary?.entryId || !turn.historyBoundary.entryId
    || typeof turn.historyBoundary.sourceRevision !== 'string'
    || (turn.expectedHead !== null && typeof turn.expectedHead !== 'string')
    || turn.startBoundary.sourceRevision !== turn.historyBoundary.sourceRevision) {
    throw Object.assign(new Error('Invalid turn.'), { code: 'invalid_params' });
  }
  return { ...(before ? turn.startBoundary : turn.historyBoundary), startEntryId: turn.startBoundary.entryId };
}

export function createRuntimeTranscriptSnapshotInvalidError(
  message: string,
): Error & {
  readonly code: "resync_required";
  readonly snapshotInvalid: true;
} {
  return Object.assign(createRuntimeResyncError(message), {
    snapshotInvalid: true as const,
  });
}

export function isRuntimeTranscriptSnapshotInvalidError(error: unknown): boolean {
  return isRecord(error) && error.snapshotInvalid === true;
}

export function createRuntimeSnapshotCapacityError(): Error & {
  readonly code: "overloaded";
  readonly data: { readonly limitBytes: number };
} {
  return Object.assign(
    new Error(
      `Transcript snapshot storage limit exceeded (${MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES} bytes)`,
    ),
    {
      code: "overloaded" as const,
      data: { limitBytes: MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES },
    },
  );
}

export function createRuntimeHistoryPageCapacityError(): Error & {
  readonly code: "overloaded";
  readonly data: { readonly limitBytes: number };
} {
  return Object.assign(
    new Error(
      `Runtime history page limit exceeded (${MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES} bytes)`,
    ),
    {
      code: "overloaded" as const,
      data: { limitBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES },
    },
  );
}

export function createRuntimeSnapshotIoCapacityError(): Error & {
  readonly code: "overloaded";
  readonly data: {
    readonly resource: "transcript_snapshot_io";
    readonly limit: number;
  };
} {
  return Object.assign(
    new Error(
      `Transcript snapshot I/O limit exceeded (${MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES} operations)`,
    ),
    {
      code: "overloaded" as const,
      data: {
        resource: "transcript_snapshot_io" as const,
        limit: MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_FILES,
      },
    },
  );
}

export function normalizeRuntimeSnapshotMaterializationError(
  error: unknown,
  closing: boolean,
): Error {
  if (isExpectedRuntimeReadTermination(error) && isRecord(error)) {
    return error instanceof Error
      ? error
      : Object.assign(new Error("Runtime read terminated"), error);
  }
  if (
    isRecord(error)
    && (error.code === "overloaded" || error.code === "resync_required")
  ) {
    return error instanceof Error
      ? error
      : Object.assign(new Error("Transcript snapshot operation failed"), error);
  }
  if (closing) {
    return new hostInfrastructure.SessionReadError(
      "read_cancelled",
      "Runtime history read cancelled because the Runtime is closing",
    );
  }
  if (
    isRecord(error)
    && (error.code === "ENOENT" || error.code === "ENOTDIR")
  ) {
    return createRuntimeResyncError(
      "Transcript snapshot storage changed; request a fresh boundary",
    );
  }
  return Object.assign(
    new Error("Unable to materialize the transcript snapshot", {
      cause: error,
    }),
    { code: "internal_error" as const },
  );
}

export function createRuntimeInvalidInputError(
  message: string,
): Error & { readonly code: "invalid_input" } {
  return Object.assign(new Error(message), { code: "invalid_input" as const });
}

export function createRuntimeCredentialUnavailableError(
  message: string,
): Error & { readonly code: "credential_unavailable" } {
  return Object.assign(new Error(message), {
    code: "credential_unavailable" as const,
  });
}
