import {
  createRuntimeResyncError,
  createSessionReadResyncError,
  isTransientConversationBoundaryError,
  normalizeError,
} from './errors.js';
import {
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES,
} from './limits.js';
import {
  awaitRuntimeReadOperation,
  createRuntimeReadBudget,
  sessionReadOptionsFromBudget,
  yieldToRuntimeReadBudget,
} from './session-admission.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import * as hostInfrastructure from '../headless.js';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface HistoryDependencies {
  readonly service: RuntimeSessionOperations;
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
}

export function createSessionHistoryQueries(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'ensureOpen' | 'manager' | 'sessionViews'
>, owners: HistoryDependencies): Pick<RuntimeSessionOperations,
  'observeView' | 'readViewItem' | 'readHistory' | 'resolveHistoryTurn' | 'readHistoryEntry'
  | 'searchHistory'
> {
  const { admission, ensureOpen, manager, sessionViews } = deps;
  const { getTranscriptSnapshot, readSessionCapture } = owners.capture;
  return {

    observeView(sessionId, listener, options) {
      ensureOpen();
      return sessionViews.observe(sessionId, listener, options);
    },
    async readViewItem(sessionId, itemId, options) {
      ensureOpen();
      if (itemId.startsWith(`${sessionId}:history:`) || itemId.startsWith(`${sessionId}:transcript:`)) {
        // Legacy view identities also use :history:. The view owner must get
        // the first chance before interpreting the ID as an opaque page reference.
        return await sessionViews.readItem(sessionId, itemId, options)
          ?? owners.service.readHistoryEntry(sessionId, itemId, options);
      }
      return sessionViews.readItem(sessionId, itemId, options);
    },
    async readHistory(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const { readHistoryPageWithBoundaryRetry, projectConversationHistoryPage } = await import('../client-history.js');
      // Transient boundary misses retry once for fresh reads; stale cursors
      // reject with resync_required for the caller to restart (see helper).
      const page = await readHistoryPageWithBoundaryRetry(
        () => owners.service.conversationPage({
          sessionId,
          ...(options?.around ? {around: options.around} : {}),
          ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}),
          ...(options?.limit !== undefined ? { limit: options.limit } : {}),
        }, sessionReadOptionsFromBudget(budget)),
        { ...(options?.cursor !== undefined ? { cursor: options.cursor } : {}), ...(options?.around ? { around: options.around } : {}) },
      );
      if (page === null) {
        throw Object.assign(
          new Error(`Conversation history is unavailable for Session ${sessionId}.`),
          { code: "not_found" as const },
        );
      }
      const result = await projectConversationHistoryPage(sessionId, page,
        (input) => owners.service.conversationEntryChunk(input, sessionReadOptionsFromBudget(budget)), emitKodaXDiagnostic);
      sessionReadOptionsFromBudget(budget);
      return result;
    },
    async resolveHistoryTurn(sessionId, selector, options) {
      ensureOpen();
      try {
        const { resolveHistoryTurnAtSnapshot } = await import('../history-turn.js');
        const budget = createRuntimeReadBudget(options);
        await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
        let saved = owners.snapshots.historyTurnSource;
        if (saved?.sessionId === sessionId) {
          const boundary = await manager.storage.readConversationPageBoundary(sessionId, sessionReadOptionsFromBudget(budget));
          if (boundary) admission.assertCachedIdentity(sessionId, boundary.admission);
          if (!boundary || boundary.boundaryRevision !== saved.boundaryRevision) saved = undefined;
        } else saved = undefined;
        if (!saved) {
          owners.snapshots.clearHistoryTurnSource();
          const capture = await readSessionCapture(sessionId, budget);
          const history = hostInfrastructure.conversationHistoryFromCapture(capture, () => sessionReadOptionsFromBudget(budget));
          saved = { sessionId, history, boundaryRevision: capture.boundaryRevision,
            expectedHead: capture.transcript.lineage?.activeEntryId ?? null };
          if (capture.sourceRevisionState.files.reduce((bytes, file) => bytes + file.byteLength, 0)
            <= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES) {
            owners.snapshots.rememberHistoryTurnSource(saved);
          }
        }
        const source = saved;
        const { history, expectedHead } = source;
        return await resolveHistoryTurnAtSnapshot({ sessionId, history, selector,
          conversationRevision: async () => {
            if (source.revision !== undefined) return source.revision;
            let chain = hostInfrastructure.emptyConversationEntryChain();
            for (let start = 0; start < history.entries.length; start += MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES) {
              await yieldToRuntimeReadBudget(budget);
              chain = hostInfrastructure.extendConversationEntryChain(chain, history.entries.slice(start, start + MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES));
            }
            const revision = hostInfrastructure.createSessionConversationHistoryRevision(history, chain);
            await yieldToRuntimeReadBudget(budget);
            source.revision = revision;
            return revision;
          },
          expectedHead,
          ...(selector.kind === 'item' && selector.source === 'view'
            ? { viewItem: await sessionViews.committedItem(sessionId, selector.itemId) } : {}),
          transcriptSource: (revision, index) => {
            const snapshot = getTranscriptSnapshot(sessionId, revision, 'transcript');
            return snapshot ? { sourceRevision: snapshot.sourceRevision, entryId: snapshot.entries[index]?.entryId } : undefined;
          },
          readRevision: (key) => manager.storage.readConversationPageRevision(sessionId, key, sessionReadOptionsFromBudget(budget)),
          checkpoint: () => yieldToRuntimeReadBudget(budget) });
      } catch (error: unknown) {
        if (isTransientConversationBoundaryError(error)) {
          if (isRecord(error) && isRecord(error.data) && typeof error.data.reason === 'string') throw error;
          if (error instanceof hostInfrastructure.SessionReadError) throw createSessionReadResyncError(error);
          throw createRuntimeResyncError(normalizeError(error).message);
        }
        throw error;
      }
    },
    async readHistoryEntry(sessionId, itemId, options) {
      ensureOpen();
      const { readConversationHistoryEntry } = await import('../client-history.js');
      const transcript = itemId.startsWith(`${sessionId}:transcript:`);
      const sessionHint = options?.part === 'original'
        ? await owners.service.load(sessionId).catch(() => null)
        : null;
      const boundary = options?.part === 'original'
        ? sessionViews.savedOutputBoundary(sessionId, sessionHint ?? undefined)
        : undefined;
      return readConversationHistoryEntry(
        sessionId,
        itemId,
        (input) => transcript ? owners.service.transcriptEntryChunk(input) : owners.service.conversationEntryChunk(input),
        options,
        transcript ? 'transcript' : 'history',
        emitKodaXDiagnostic,
        boundary,
      );
    },
    async searchHistory(sessionId, input) {
      ensureOpen();
      const result = await owners.service.transcriptSearch({
        sessionId,
        query: input.query,
        scope: input.scope ?? 'all',
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
      });
      if (result === null) throw createRuntimeResyncError('Transcript search boundary is no longer retained; retry.');
      const { transcriptEntryItemId } = await import('../client-history.js');
      return {
        revision: result.revision,
        hits: result.hits.map((hit) => ({
          itemId: transcriptEntryItemId(sessionId, result.revision, hit.entryIndex),
          entryIndex: hit.entryIndex,
          role: hit.role === 'user' ? ('user' as const) : ('assistant' as const),
          ...(hit.timestamp !== undefined ? { timestamp: hit.timestamp } : {}),
          snippet: hit.snippet,
        })),
      };
    },
  };
}
