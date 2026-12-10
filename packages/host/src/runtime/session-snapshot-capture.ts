import {
  createRuntimeResyncError,
  createRuntimeSnapshotCapacityError,
  createSessionReadResyncError,
  isExpectedRuntimeReadTermination,
  normalizeError,
  normalizeRuntimeSnapshotMaterializationError,
} from './errors.js';
import type {
  RuntimeConversationSnapshotMetadata,
  RuntimeHistorySnapshotEntry,
  RuntimeHistorySnapshotViewKind,
  RuntimeReadBudget,
  RuntimeTranscriptSnapshotEntryDescriptor,
  RuntimeTranscriptSnapshotView,
} from './internal-types.js';
import { createDeterministicRuntimeLegacyLineage } from './legacy-lineage.js';
import {
  MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_BYTES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES,
  MAX_RUNTIME_TRANSCRIPT_SNAPSHOTS,
  RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS,
  RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES,
  RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS,
} from './limits.js';
import {
  awaitRuntimeReadOperation,
  createRuntimeReadBudget,
  sessionReadOptionsFromBudget,
  yieldToRuntimeReadBudget,
} from './session-admission.js';
import { runtimeHistoryEntryDescriptorIdentity, writeFileHandleFully } from './transcript.js';
import { createSessionLineage } from '@kodax-ai/agent';
import * as hostInfrastructure from '../headless.js';
import type { SessionConversationHistoryEntry, SessionManager, SessionReadCapture, SessionTranscriptEntry } from '../headless.js';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';

interface CaptureDependencies {
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
}

export function createSessionSnapshotCapture(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'bus' | 'manager' | 'sessionViews'
>, owners: CaptureDependencies) {
  const { admission, bus, manager, sessionViews } = deps;
  const {
    acquireTranscriptSnapshotIo,
    ensureTranscriptSnapshotDir,
    materializedSessionCaptureFlights,
    materializedSessionSourceGenerations,
    pruneExpiredTranscriptSnapshots,
    refreshTranscriptSnapshotLease,
    releaseTranscriptSnapshotBytes,
    removeTranscriptSnapshot,
    removeTranscriptSnapshotFile,
    reserveTranscriptSnapshotBytes,
    reserveTranscriptSnapshotFile,
    sessionCaptureFlights,
    trackTranscriptSnapshotOperation,
    transcriptMaterializationFlights,
    transcriptRevisionBySource,
    transcriptSnapshotKey,
    transcriptSnapshotMaterializingFiles,
    transcriptSnapshots,
    transcriptSourceKey,
  } = owners.snapshots;

  const assertConversationSnapshotCurrent = async (
    sessionId: string,
    snapshot: RuntimeTranscriptSnapshotView,
    budget: RuntimeReadBudget,
  ): Promise<void> => {
    if (snapshot.conversation === undefined) {
      throw createRuntimeResyncError('Conversation snapshot metadata is unavailable');
    }
    let current: Awaited<ReturnType<
      SessionManager['storage']['readConversationPageBoundary']
    >>;
    try {
      current = await manager.storage.readConversationPageBoundary(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
    } catch (error: unknown) {
      if (error instanceof hostInfrastructure.SessionReadError && error.code === 'data_changed') {
        throw createSessionReadResyncError(error);
      }
      throw error;
    }
    if (current === null) {
      throw createRuntimeResyncError('Session moved or was removed; request a fresh boundary');
    }
    admission.assertCachedIdentity(sessionId, current.admission);
    if (current.boundaryRevision !== snapshot.conversation.boundaryRevision) {
      removeTranscriptSnapshot(transcriptSnapshotKey(
        sessionId,
        snapshot.revision,
        'conversation',
      ));
      throw createRuntimeResyncError('Conversation history changed; request a fresh boundary');
    }
  };
  const readSessionCaptureOnce = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<SessionReadCapture> => {
    sessionReadOptionsFromBudget(budget);
    // The Host's display checkpoint must settle before a new stable read
    // boundary. External writers still undergo the storage identity checks.
    await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
    let flight = sessionCaptureFlights.get(sessionId);
    if (flight === undefined) {
      const controller = new AbortController();
      const promise = trackTranscriptSnapshotOperation(
        admission.captureRequired(sessionId, {
          signal: controller.signal,
        }),
      );
      flight = {
        controller,
        promise,
        waiters: 0,
        settled: false,
      };
      sessionCaptureFlights.set(sessionId, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (sessionCaptureFlights.get(sessionId) === createdFlight) {
          sessionCaptureFlights.delete(sessionId);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (sessionCaptureFlights.get(sessionId) === flight) {
          sessionCaptureFlights.delete(sessionId);
        }
        flight.controller.abort();
      }
    }
  };
  const readSessionCapture = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<SessionReadCapture> => {
    for (
      let attempt = 0;
      attempt <= RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS.length;
      attempt += 1
    ) {
      try {
        return await readSessionCaptureOnce(sessionId, budget);
      } catch (error: unknown) {
        if (
          !(error instanceof hostInfrastructure.SessionReadError)
          || error.code !== "data_changed"
        ) throw error;
        const delayMs = RUNTIME_SESSION_CAPTURE_RETRY_DELAYS_MS[attempt];
        if (delayMs === undefined) throw createSessionReadResyncError(error);
        await awaitRuntimeReadOperation(
          () => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
          budget,
        );
      }
    }
    throw new Error("unreachable session capture retry state");
  };
  const materializeTranscriptSnapshot = async (
    sessionId: string,
    historyEntries: readonly RuntimeHistorySnapshotEntry[],
    sourceRevision: string,
    budget: RuntimeReadBudget,
    view: RuntimeHistorySnapshotViewKind,
    revisionContext = "",
    conversation?: RuntimeConversationSnapshotMetadata,
  ): Promise<string> => {
    if (owners.snapshots.transcriptSnapshotsClosing) {
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    pruneExpiredTranscriptSnapshots();
    const conversationMetadataBytes = conversation === undefined
      ? 0
      : Buffer.byteLength(JSON.stringify(conversation), "utf8");
    const snapshotDir = await ensureTranscriptSnapshotDir(budget);
    const snapshotGeneration = owners.snapshots.transcriptSnapshotGeneration;
    const filePath = path.join(
      snapshotDir,
      `${randomUUID()}.entries`,
    );
    const releaseIo = acquireTranscriptSnapshotIo();
    let snapshotByteSize =
      RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES
      + conversationMetadataBytes;
    try {
      for (
        let entryIndex = 0;
        entryIndex < historyEntries.length;
        entryIndex += 1
      ) {
        if (entryIndex > 0 && entryIndex % 256 === 0) {
          await yieldToRuntimeReadBudget(budget);
        }
        sessionReadOptionsFromBudget(budget);
        snapshotByteSize += Buffer.byteLength(
          JSON.stringify(historyEntries[entryIndex]!),
          "utf8",
        );
        if (snapshotByteSize > MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_BYTES) {
          throw createRuntimeSnapshotCapacityError();
        }
      }
    } catch (error: unknown) {
      releaseIo();
      throw error;
    }
    try {
      reserveTranscriptSnapshotFile(filePath);
      const remainingSnapshotBytes = snapshotByteSize
        - RUNTIME_TRANSCRIPT_SNAPSHOT_FILE_RESERVATION_BYTES;
      if (remainingSnapshotBytes > 0) {
        reserveTranscriptSnapshotBytes(filePath, remainingSnapshotBytes);
      }
    } catch (error: unknown) {
      releaseTranscriptSnapshotBytes(filePath);
      releaseIo();
      throw error;
    }
    transcriptSnapshotMaterializingFiles.add(filePath);
    const materialization = trackTranscriptSnapshotOperation(
      (async (): Promise<{
        readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
        readonly revision: string;
      }> => {
        const entries: RuntimeTranscriptSnapshotEntryDescriptor[] = [];
        const revisionHash = createHash("sha256");
        revisionHash.update(view === "transcript"
          ? "kodax-transcript-entries-v1\0"
          : "kodax-conversation-history-v1\0");
        if (revisionContext.length > 0) {
          revisionHash.update(`${Buffer.byteLength(revisionContext, "utf8")}:`);
          revisionHash.update(revisionContext);
        }
        const handle = await fs.promises.open(filePath, "wx");
        let offset = 0;
        let pendingWrites: Buffer[] = [];
        let pendingWriteBytes = 0;
        const flushPendingWrites = async (): Promise<void> => {
          if (pendingWriteBytes === 0) return;
          const batch = pendingWrites.length === 1
            ? pendingWrites[0]!
            : Buffer.concat(pendingWrites, pendingWriteBytes);
          pendingWrites = [];
          pendingWriteBytes = 0;
          await writeFileHandleFully(handle, batch);
          sessionReadOptionsFromBudget(budget);
        };
        try {
          for (
            let entryIndex = 0;
            entryIndex < historyEntries.length;
            entryIndex += 1
          ) {
            if (entryIndex > 0 && entryIndex % 256 === 0) {
              await yieldToRuntimeReadBudget(budget);
            }
            sessionReadOptionsFromBudget(budget);
            const entry = historyEntries[entryIndex]!;
            const encoded = Buffer.from(JSON.stringify(entry), "utf8");
            revisionHash.update(`${encoded.length}:`);
            revisionHash.update(encoded);
            const chunkDigests: string[] = [];
            for (
              let chunkOffset = 0;
              chunkOffset < encoded.length;
              chunkOffset += MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES
            ) {
              chunkDigests.push(createHash("sha256")
                .update(encoded.subarray(
                  chunkOffset,
                  Math.min(
                    encoded.length,
                    chunkOffset + MAX_RUNTIME_TRANSCRIPT_CHUNK_BYTES,
                  ),
                ))
                .digest("hex"));
            }
            entries.push({
              offset,
              byteLength: encoded.length,
              chunkDigests,
              ...runtimeHistoryEntryDescriptorIdentity(entry),
            });
            offset += encoded.length;
            pendingWrites.push(encoded);
            pendingWriteBytes += encoded.length;
            if (
              pendingWrites.length
                >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_ENTRIES
              || pendingWriteBytes
                >= MAX_RUNTIME_TRANSCRIPT_SNAPSHOT_WRITE_BATCH_BYTES
            ) {
              await flushPendingWrites();
            }
          }
          await flushPendingWrites();
        } finally {
          await handle.close();
        }
        sessionReadOptionsFromBudget(budget);
        const revision = view === "conversation" && conversation !== undefined
          ? hostInfrastructure.createSessionConversationHistoryRevision({
              sourceRevision: conversation.sourceRevision,
              status: conversation.status,
              issues: conversation.issues,
              entries: historyEntries as readonly SessionConversationHistoryEntry[],
            })
          : `sha256:${revisionHash.digest("hex")}`;
        return {
          entries,
          revision,
        };
      })(),
    );
    void materialization.then(
      () => {
        transcriptSnapshotMaterializingFiles.delete(filePath);
        releaseIo();
      },
      () => {
        transcriptSnapshotMaterializingFiles.delete(filePath);
        releaseIo();
      },
    );
    let materialized: {
      readonly entries: readonly RuntimeTranscriptSnapshotEntryDescriptor[];
      readonly revision: string;
    };
    try {
      materialized = await awaitRuntimeReadOperation(
        () => materialization,
        budget,
      );
      sessionReadOptionsFromBudget(budget);
    } catch (error: unknown) {
      void materialization.then(
        () => removeTranscriptSnapshotFile(filePath),
        (backgroundError: unknown) => {
          if (
            backgroundError !== error
            && !isExpectedRuntimeReadTermination(error)
            && !isExpectedRuntimeReadTermination(backgroundError)
          ) {
            process.emitWarning(
              `Transcript snapshot materialization failed after its caller stopped waiting: ${normalizeError(backgroundError).message}`,
              { code: "KODAX_TRANSCRIPT_SNAPSHOT_BACKGROUND_FAILED" },
            );
          }
          removeTranscriptSnapshotFile(filePath);
        },
      );
      throw normalizeRuntimeSnapshotMaterializationError(
        error,
        owners.snapshots.transcriptSnapshotsClosing,
      );
    }
    const { entries, revision } = materialized;
    if (owners.snapshots.transcriptSnapshotsClosing) {
      removeTranscriptSnapshotFile(filePath);
      throw new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled because the Runtime is closing",
      );
    }
    if (
      snapshotGeneration !== owners.snapshots.transcriptSnapshotGeneration
      || !fs.existsSync(filePath)
    ) {
      removeTranscriptSnapshotFile(filePath);
      throw createRuntimeResyncError(
        "Transcript snapshot directory changed; request a fresh boundary",
      );
    }
    const key = transcriptSnapshotKey(sessionId, revision, view);
    removeTranscriptSnapshot(key);
    transcriptSnapshots.set(key, {
      sessionId,
      view,
      revision,
      sourceRevision,
      filePath,
      entries,
      ...(conversation !== undefined ? { conversation } : {}),
      expiresAt: Date.now() + RUNTIME_TRANSCRIPT_SNAPSHOT_TTL_MS,
    });
    transcriptRevisionBySource.set(
      transcriptSourceKey(sessionId, sourceRevision, view),
      revision,
    );
    refreshTranscriptSnapshotLease();
    while (transcriptSnapshots.size > MAX_RUNTIME_TRANSCRIPT_SNAPSHOTS) {
      const oldest = transcriptSnapshots.keys().next().value as
        | string
        | undefined;
      if (oldest === undefined) break;
      removeTranscriptSnapshot(oldest);
    }
    return revision;
  };
  const getTranscriptSnapshot = (
    sessionId: string,
    revision: string,
    view: RuntimeHistorySnapshotViewKind = "transcript",
  ): RuntimeTranscriptSnapshotView | undefined => {
    const key = transcriptSnapshotKey(sessionId, revision, view);
    const snapshot = transcriptSnapshots.get(key);
    if (snapshot === undefined) return undefined;
    if (snapshot.expiresAt <= Date.now()) {
      removeTranscriptSnapshot(key);
      return undefined;
    }
    if (!fs.existsSync(snapshot.filePath)) {
      removeTranscriptSnapshot(key);
      return undefined;
    }
    transcriptSnapshots.delete(key);
    transcriptSnapshots.set(key, snapshot);
    return {
      revision: snapshot.revision,
      view: snapshot.view,
      sourceRevision: snapshot.sourceRevision,
      filePath: snapshot.filePath,
      entries: snapshot.entries,
      ...(snapshot.conversation !== undefined
        ? { conversation: snapshot.conversation }
        : {}),
    };
  };
  const rememberTranscriptSnapshot = async (
    sessionId: string,
    historyEntries: readonly RuntimeHistorySnapshotEntry[],
    sourceRevision: string,
    budget: RuntimeReadBudget,
    view: RuntimeHistorySnapshotViewKind = "transcript",
    revisionContext = "",
    conversation?: RuntimeConversationSnapshotMetadata,
  ): Promise<string> => {
    sessionReadOptionsFromBudget(budget);
    pruneExpiredTranscriptSnapshots();
    const sourceKey = transcriptSourceKey(sessionId, sourceRevision, view);
    const retainedRevision = transcriptRevisionBySource.get(sourceKey);
    if (
      retainedRevision !== undefined
      && getTranscriptSnapshot(sessionId, retainedRevision, view) !== undefined
    ) {
      return retainedRevision;
    }
    let flight = transcriptMaterializationFlights.get(sourceKey);
    if (flight === undefined) {
      const controller = new AbortController();
      const materializationBudget = createRuntimeReadBudget({
        signal: controller.signal,
      });
      const promise = materializeTranscriptSnapshot(
        sessionId,
        historyEntries,
        sourceRevision,
        materializationBudget,
        view,
        revisionContext,
        conversation,
      );
      flight = {
        controller,
        promise,
        waiters: 0,
        settled: false,
      };
      transcriptMaterializationFlights.set(sourceKey, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (transcriptMaterializationFlights.get(sourceKey) === createdFlight) {
          transcriptMaterializationFlights.delete(sourceKey);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (transcriptMaterializationFlights.get(sourceKey) === flight) {
          transcriptMaterializationFlights.delete(sourceKey);
        }
        flight.controller.abort();
      }
    }
  };
  const readMaterializedSessionCapture = async (
    sessionId: string,
    budget: RuntimeReadBudget,
  ): Promise<{
    readonly capture: SessionReadCapture;
    readonly revision: string;
    readonly lineage: ReturnType<typeof createSessionLineage>;
    readonly transcriptEntries: readonly SessionTranscriptEntry[];
  }> => {
    sessionReadOptionsFromBudget(budget);
    const sessionSeq = bus.currentSessionSeq(sessionId);
    const sourceGeneration =
      materializedSessionSourceGenerations.get(sessionId) ?? 0;
    let flight = materializedSessionCaptureFlights.get(sessionId);
    if (
      flight !== undefined
      && (
        flight.sessionSeq !== sessionSeq
        || flight.sourceGeneration !== sourceGeneration
      )
    ) {
      materializedSessionCaptureFlights.delete(sessionId);
      flight = undefined;
    }
    if (flight === undefined) {
      const controller = new AbortController();
      const sharedBudget = createRuntimeReadBudget({ signal: controller.signal });
      const promise = trackTranscriptSnapshotOperation((async () => {
        const capture = await readSessionCapture(sessionId, sharedBudget);
        const lineage = capture.transcript.lineage
          ?? createDeterministicRuntimeLegacyLineage(
            sessionId,
            capture.sourceRevision,
            capture.transcript.messages,
          );
        const transcriptEntries = capture.transcript.lineage === undefined
          ? lineage.entries.flatMap((entry): SessionTranscriptEntry[] => (
              entry.type === "message"
                ? [{
                    entryId: entry.id,
                    parentId: entry.parentId,
                    logicalId: entry.logicalId ?? entry.id,
                    ...(entry.sourceEntryId === undefined
                      ? {}
                      : { sourceEntryId: entry.sourceEntryId }),
                    timestamp: entry.timestamp,
                    type: "message",
                    message: entry.message,
                    active: true,
                  }]
                : []
            ))
          : capture.transcript.transcriptEntries;
        const revision = await rememberTranscriptSnapshot(
          sessionId,
          transcriptEntries,
          capture.sourceRevision,
          sharedBudget,
        );
        return { capture, revision, lineage, transcriptEntries };
      })());
      flight = {
        controller,
        sessionSeq,
        sourceGeneration,
        promise,
        waiters: 0,
        settled: false,
      };
      materializedSessionCaptureFlights.set(sessionId, flight);
      const createdFlight = flight;
      const settle = (): void => {
        createdFlight.settled = true;
        if (materializedSessionCaptureFlights.get(sessionId) === createdFlight) {
          materializedSessionCaptureFlights.delete(sessionId);
        }
      };
      void promise.then(settle, settle);
    }
    flight.waiters += 1;
    try {
      return await awaitRuntimeReadOperation(() => flight!.promise, budget);
    } finally {
      flight.waiters -= 1;
      if (flight.waiters === 0 && !flight.settled) {
        if (materializedSessionCaptureFlights.get(sessionId) === flight) {
          materializedSessionCaptureFlights.delete(sessionId);
        }
        flight.controller.abort();
      }
    }
  };
  return {
    readMaterializedSessionCapture,
    getTranscriptSnapshot,
    readSessionCapture,
    assertConversationSnapshotCurrent,
    rememberTranscriptSnapshot,
  };
}
