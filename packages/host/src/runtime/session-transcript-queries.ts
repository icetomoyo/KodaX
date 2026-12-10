import { createRuntimeResyncError } from './errors.js';
import { createRuntimeReadBudget, sessionReadOptionsFromBudget, yieldToRuntimeReadBudget } from './session-admission.js';
import {
  createRuntimeTranscriptEntryChunkFromSnapshot,
  createRuntimeTranscriptSlice,
  decodeRuntimeTranscriptCursor,
} from './transcript.js';
import type { RuntimeTranscriptSearchHit } from './types.js';
import { searchSessionHistoryCooperatively, validateSessionHistorySearchQuery } from '@kodax-ai/agent/session-lineage';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface TranscriptDependencies {
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
}

export function createSessionTranscriptQueries(deps: Pick<RuntimeSessionServiceDeps,
  'ensureOpen'
>, owners: TranscriptDependencies): Pick<RuntimeSessionOperations,
  'transcript' | 'transcriptPage' | 'transcriptEntryChunk' | 'transcriptSearch'
> {
  const { ensureOpen } = deps;
  const { getTranscriptSnapshot, readMaterializedSessionCapture, readSessionCapture } = owners.capture;
  const { readTranscriptSnapshot } = owners.snapshots;
  return {

    async transcript(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      return structuredClone(
        (await readSessionCapture(sessionId, budget)).transcript,
      );
    },

    async transcriptPage(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const cursorRevision =
        input.cursor === undefined
          ? undefined
          : decodeRuntimeTranscriptCursor(input.cursor).revision;
      if (cursorRevision !== undefined) {
        const snapshot = getTranscriptSnapshot(
          input.sessionId,
          cursorRevision,
        );
        if (snapshot === undefined) {
          throw createRuntimeResyncError(
            "Transcript snapshot is no longer retained; request a fresh boundary",
          );
        }
        return readTranscriptSnapshot(
          snapshot,
          budget,
          () => createRuntimeTranscriptSlice(
            snapshot,
            budget,
            input.cursor,
            input.limit,
          ),
        );
      }
      const materialized = await readMaterializedSessionCapture(
        input.sessionId,
        budget,
      );
      const capture = materialized.capture;
      const transcript = capture.transcript;
      const revision = materialized.revision;
      const retained = getTranscriptSnapshot(input.sessionId, revision);
      if (retained === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        retained,
        budget,
        () => createRuntimeTranscriptSlice(
          retained,
          budget,
          undefined,
          input.limit,
        ),
      );
    },

    async transcriptEntryChunk(input, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      sessionReadOptionsFromBudget(budget);
      const transcript = getTranscriptSnapshot(
        input.sessionId,
        input.revision,
      );
      if (transcript === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      return readTranscriptSnapshot(
        transcript,
        budget,
        () => createRuntimeTranscriptEntryChunkFromSnapshot(
          input,
          transcript,
          budget,
        ),
      );
    },

    async transcriptSearch(input, options) {
      ensureOpen();
      validateSessionHistorySearchQuery(input.query);
      const budget = createRuntimeReadBudget(options);
      const materialized = await readMaterializedSessionCapture(
        input.sessionId,
        budget,
      );
      const capture = materialized.capture;
      const transcript = capture.transcript;
      const revision = materialized.revision;
      await yieldToRuntimeReadBudget(budget);
      const lineage = materialized.lineage;
      const search = await searchSessionHistoryCooperatively(
        lineage,
        {
          query: input.query,
          limit: input.limit,
          role: input.role,
          scope: input.scope,
        },
        {
          revision,
          checkpoint() {
            sessionReadOptionsFromBudget(budget);
          },
          yieldControl() {
            return yieldToRuntimeReadBudget(budget);
          },
        },
      );
      sessionReadOptionsFromBudget(budget);
      const entryIndexById = new Map<string, number>();
      for (
        let entryIndex = 0;
        entryIndex < materialized.transcriptEntries.length;
        entryIndex += 1
      ) {
        if (entryIndex % 256 === 0) {
          await yieldToRuntimeReadBudget(budget);
        }
        const entryId = materialized.transcriptEntries[entryIndex]?.entryId;
        if (entryId !== undefined) entryIndexById.set(entryId, entryIndex);
      }
      sessionReadOptionsFromBudget(budget);
      const hits = search.hits.flatMap((hit): RuntimeTranscriptSearchHit[] => {
        const entryIndex = entryIndexById.get(hit.entryId);
        return entryIndex === undefined ? [] : [{ ...hit, entryIndex }];
      });
      sessionReadOptionsFromBudget(budget);
      return {
        revision,
        hits,
      };
    },
  };
}
