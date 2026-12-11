import {
  createRuntimeHistoryPageCapacityError,
  createRuntimeResyncError,
  createSessionReadResyncError,
  normalizeError,
} from './errors.js';
import type { RuntimeConversationSnapshotMetadata } from './internal-types.js';
import {
  DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
  MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
  MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
} from './limits.js';
import {
  awaitRuntimeReadOperation,
  createRuntimeReadBudget,
  sessionReadOptionsFromBudget,
  yieldToRuntimeReadBudget,
} from './session-admission.js';
import {
  createRuntimeConversationEntryChunkFromSnapshot,
  createRuntimeConversationHistoryRevision,
  createRuntimeConversationHistorySlice,
  decodeRuntimeTranscriptCursor,
  encodeRuntimeTranscriptCursor,
  runtimeConversationRevisionContext,
} from './transcript.js';
import * as hostInfrastructure from '../headless.js';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { createSessionCreation } from './session-creation.js';
import type { createSessionProjection } from './session-projection.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface ConversationDependencies {
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
  readonly creation: ReturnType<typeof createSessionCreation>;
  readonly projection: ReturnType<typeof createSessionProjection>;
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
}

export function createSessionConversationQueries(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'ensureOpen' | 'manager' | 'sessionViews'
>, owners: ConversationDependencies): Pick<RuntimeSessionOperations,
  'conversation' | 'conversationPage' | 'conversationEntryChunk'
> {
  const { admission, ensureOpen, manager, sessionViews } = deps;
  const {
    assertConversationSnapshotCurrent,
    getTranscriptSnapshot,
    readSessionCapture,
    rememberTranscriptSnapshot,
  } = owners.capture;
  const { readLocatedConversationPage } = owners.creation;
  const { toRuntimeConversationPage } = owners.projection;
  const { readTranscriptSnapshot } = owners.snapshots;
  return {

    async conversation(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      const capture = await readSessionCapture(sessionId, budget);
      sessionReadOptionsFromBudget(budget);
      const history = hostInfrastructure.conversationHistoryFromCapture(
        capture,
        () => sessionReadOptionsFromBudget(budget),
      );
      await yieldToRuntimeReadBudget(budget);
      const revision = createRuntimeConversationHistoryRevision(history);
      sessionReadOptionsFromBudget(budget);
      const result = structuredClone({ ...history, revision });
      sessionReadOptionsFromBudget(budget);
      return result;
    },

    async conversationPage(input, options) {
      ensureOpen();
      if (input.around !== undefined && input.cursor !== undefined) throw Object.assign(new Error('Use either around or cursor.'), { code: 'invalid_params' });
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      if (input.around || input.cursor?.startsWith("newer.")) {
        return readLocatedConversationPage(input, budget);
      }
      const limit = input.limit ?? DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT;
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        throw new Error("transcript page limit must be a positive safe integer");
      }
      const normalizedLimit = Math.min(limit, MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT);
      const parsedCursor = input.cursor === undefined
        ? undefined
        : decodeRuntimeTranscriptCursor(input.cursor);
      // A newest page needs the same Host checkpoint boundary as a fresh capture;
      // an older cached page reads the immutable prefix its revision witnesses.
      if (parsedCursor?.kind !== "conversation_cache_page") {
        await awaitRuntimeReadOperation(() => sessionViews.flush(input.sessionId), budget);
      }
      if (
        parsedCursor === undefined
        || parsedCursor.kind === "conversation_cache_page"
      ) {
        try {
          const prepared = await manager.storage.readConversationPageCache(
            input.sessionId,
            {
              ...(parsedCursor?.kind === "conversation_cache_page"
                ? {
                    expectedRevision: parsedCursor.revision,
                    end: parsedCursor.end,
                  }
                : {}),
              limit: normalizedLimit,
              maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
              maxInlineEntryBytes: MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
              reservedBytes: 0,
              authorize: (identity) => admission.assertCachedIdentity(
                input.sessionId,
                identity,
              ),
            },
            sessionReadOptionsFromBudget(budget),
          );
          if (prepared !== null) {
            return toRuntimeConversationPage(prepared);
          }
        } catch (error: unknown) {
          if (error instanceof hostInfrastructure.ConversationPageCacheCapacityError) {
            throw createRuntimeHistoryPageCapacityError();
          }
          if (
            error instanceof hostInfrastructure.SessionReadError
            && error.code === "data_changed"
          ) {
            throw createSessionReadResyncError(error);
          }
          throw error;
        }
      }
      const cursorRevision = parsedCursor === undefined
        ? undefined
        : parsedCursor.revision;
      if (cursorRevision !== undefined) {
        const snapshot = getTranscriptSnapshot(
          input.sessionId,
          cursorRevision,
          "conversation",
        );
        if (snapshot === undefined) {
          throw createRuntimeResyncError(
            "Conversation snapshot is no longer retained; request a fresh boundary",
          );
        }
        await assertConversationSnapshotCurrent(input.sessionId, snapshot, budget);
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeConversationHistorySlice(
            snapshot,
            budget,
            input.cursor,
            input.limit,
          ),
        );
      }
      const capture = await readSessionCapture(input.sessionId, budget);
      sessionReadOptionsFromBudget(budget);
      const history = hostInfrastructure.conversationHistoryFromCapture(
        capture,
        () => sessionReadOptionsFromBudget(budget),
      );
      // An in-memory draft has no file beside which to prepare a page cache.
      if (capture.transcript.lineage !== undefined && !manager.storage.isDraft(input.sessionId)) {
        try {
          await manager.storage.prepareConversationPageCache(
            input.sessionId,
            history,
            capture.transcript.lineage,
            capture.data.runtimeInfo,
            capture.boundaryRevision,
            capture.sourceRevisionState,
            sessionReadOptionsFromBudget(budget),
          );
          const prepared = await manager.storage.readConversationPageCache(
            input.sessionId,
            {
              limit: normalizedLimit,
              maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
              maxInlineEntryBytes: MAX_RUNTIME_TRANSCRIPT_INLINE_ENTRY_BYTES,
              reservedBytes: 0,
              authorize: (identity) => admission.assertCachedIdentity(
                input.sessionId,
                identity,
              ),
            },
            sessionReadOptionsFromBudget(budget),
          );
          if (prepared !== null) return toRuntimeConversationPage(prepared);
        } catch (error: unknown) {
          if (error instanceof hostInfrastructure.ConversationPageCacheCapacityError) {
            throw createRuntimeHistoryPageCapacityError();
          }
          if (
            error instanceof hostInfrastructure.SessionReadError
            && error.code === "data_changed"
          ) {
            throw createSessionReadResyncError(error);
          }
          process.emitWarning(
            `Unable to prepare bounded Conversation pages: ${normalizeError(error).message}`,
            { code: "KODAX_CONVERSATION_PAGE_CACHE_FAILED" },
          );
        }
      }
      const metadata: RuntimeConversationSnapshotMetadata = {
        sourceRevision: history.sourceRevision,
        status: history.status,
        issues: history.issues,
        boundaryRevision: capture.boundaryRevision,
      };
      const revision = await rememberTranscriptSnapshot(
        input.sessionId,
        history.entries,
        history.sourceRevision,
        budget,
        "conversation",
        runtimeConversationRevisionContext(history),
        metadata,
      );
      const retained = getTranscriptSnapshot(
        input.sessionId,
        revision,
        "conversation",
      );
      if (retained === undefined) {
        throw createRuntimeResyncError(
          "Conversation snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        retained,
        budget,
        () => createRuntimeConversationHistorySlice(
          retained,
          budget,
          undefined,
          input.limit,
        ),
      );
    },

    async conversationEntryChunk(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      if (!Number.isSafeInteger(input.entryIndex) || input.entryIndex < 0) {
        throw new Error(`Transcript entry index is out of range: ${input.entryIndex}`);
      }
      const snapshot = getTranscriptSnapshot(
        input.sessionId,
        input.revision,
        "conversation",
      );
      if (snapshot !== undefined) {
        // A cached chunk reads its revision's immutable prefix; only a snapshot needs the checkpoint.
        await awaitRuntimeReadOperation(() => sessionViews.flush(input.sessionId), budget);
        await assertConversationSnapshotCurrent(input.sessionId, snapshot, budget);
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeConversationEntryChunkFromSnapshot(
            input,
            snapshot,
            budget,
          ),
        );
      }
      let offset = 0;
      if (input.cursor !== undefined) {
        const parsed = decodeRuntimeTranscriptCursor(input.cursor);
        if (
          parsed.kind !== "entry"
          || parsed.view !== "conversation"
          || parsed.revision !== input.revision
          || parsed.entryIndex !== input.entryIndex
        ) {
          throw createRuntimeResyncError("Conversation entry cursor is stale");
        }
        offset = parsed.offset;
      }
      try {
        const prepared = await manager.storage.readConversationPageCacheChunk(
          input.sessionId,
          {
            revision: input.revision,
            entryIndex: input.entryIndex,
            offset,
            authorize: (identity) => admission.assertCachedIdentity(
              input.sessionId,
              identity,
            ),
          },
          sessionReadOptionsFromBudget(budget),
        );
        if (prepared !== null) {
          const hasMore = prepared.nextOffset !== undefined;
          return {
            revision: prepared.revision,
            entryIndex: prepared.entryIndex,
            ...(prepared.boundaryId !== undefined
              ? { boundaryId: prepared.boundaryId }
              : {}),
            encoding: "base64-json",
            data: prepared.data.toString("base64"),
            hasMore,
            ...(prepared.nextOffset !== undefined
              ? {
                  nextCursor: encodeRuntimeTranscriptCursor({
                    kind: "entry",
                    view: "conversation",
                    revision: prepared.revision,
                    entryIndex: prepared.entryIndex,
                    offset: prepared.nextOffset,
                  }),
                }
              : {}),
          };
        }
      } catch (error: unknown) {
        if (
          error instanceof hostInfrastructure.SessionReadError
          && error.code === "data_changed"
        ) {
          throw createSessionReadResyncError(error);
        }
        throw error;
      }
      throw createRuntimeResyncError(
        "Conversation snapshot is no longer retained; request a fresh boundary",
      );
    },
  };
}
