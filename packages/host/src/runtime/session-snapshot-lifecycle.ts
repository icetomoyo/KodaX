import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';
import type { createSessionTitles } from './session-titles.js';

interface SnapshotLifecycleDependencies {
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
  readonly titles: ReturnType<typeof createSessionTitles>;
}

export function createSessionSnapshotLifecycle(deps: Pick<RuntimeSessionServiceDeps,
  'registerTranscriptSnapshotCleanup'
>, owners: SnapshotLifecycleDependencies) {
  const { registerTranscriptSnapshotCleanup } = deps;
  const {
    beginCloseTranscriptSnapshots,
    disposeTranscriptSnapshots,
    materializedSessionCaptureFlights,
    materializedSessionSourceGenerations,
  } = owners.snapshots;

  const invalidateMaterializedSessionCapture = (sessionId: string): void => {
    materializedSessionSourceGenerations.set(
      sessionId,
      (materializedSessionSourceGenerations.get(sessionId) ?? 0) + 1,
    );
    materializedSessionCaptureFlights.delete(sessionId);
  };
  registerTranscriptSnapshotCleanup(
    () => {
      owners.titles.beginClose();
      beginCloseTranscriptSnapshots();
    },
    async () => {
      await owners.titles.drain();
      await disposeTranscriptSnapshots();
    },
  );
  return { invalidateMaterializedSessionCapture };
}
