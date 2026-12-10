import { createRuntimeResyncError } from './errors.js';
import type { RuntimeSessionDiagnosticBoundary } from './internal-types.js';
import { MAX_RUNTIME_SNAPSHOT_ATTEMPTS } from './limits.js';
import { awaitRuntimeReadOperation, createRuntimeReadBudget, sessionReadOptionsFromBudget } from './session-admission.js';
import { createRuntimeTranscriptRevision, createRuntimeTranscriptSlice } from './transcript.js';
import type { RuntimeReadOptions, RuntimeSessionDiagnosticsInput, RuntimeSessionObservationSnapshot } from './types.js';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { createSessionSnapshotStore } from './session-snapshot-store.js';
import type { createSessionProjection } from './session-projection.js';

interface ObservationDependencies {
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
  readonly snapshots: ReturnType<typeof createSessionSnapshotStore>;
  readonly projection: ReturnType<typeof createSessionProjection>;
}

export function createSessionObservationSnapshot(deps: Pick<RuntimeSessionServiceDeps,
  'bus' | 'identity' | 'inspectRun' | 'inspectRuns' | 'listPendingPermissions' | 'listRuns'
  | 'settingsOwner'
>, owners: ObservationDependencies) {
  const { bus, identity, inspectRun, inspectRuns, listPendingPermissions, listRuns, settingsOwner } = deps;
  const { getTranscriptSnapshot, readMaterializedSessionCapture, readSessionCapture } = owners.capture;
  const { readTranscriptSnapshot } = owners.snapshots;
  const { toRuntimeSession } = owners.projection;

  const captureObservationSnapshot = async (
    sessionId: string,
    options?: RuntimeReadOptions,
  ): Promise<RuntimeSessionObservationSnapshot> => {
    const budget = createRuntimeReadBudget(options);
    for (
      let attempt = 0;
      attempt < MAX_RUNTIME_SNAPSHOT_ATTEMPTS;
      attempt += 1
    ) {
      const before = bus.currentSessionSeq(sessionId);
      const [materialized, runs, pendingPermissions] = await Promise.all([
        readMaterializedSessionCapture(sessionId, budget),
        awaitRuntimeReadOperation(() => listRuns(sessionId), budget),
        awaitRuntimeReadOperation(
          () => listPendingPermissions(sessionId),
          budget,
        ),
      ]);
      const settings = await awaitRuntimeReadOperation(
        () => settingsOwner.read(sessionId),
        budget,
      );
      const { capture, revision: transcriptRevision } = materialized;
      sessionReadOptionsFromBudget(budget);
      const after = bus.currentSessionSeq(sessionId);
      if (before !== after) continue;
      const retainedTranscript = getTranscriptSnapshot(
        sessionId,
        transcriptRevision,
      );
      if (retainedTranscript === undefined) {
        throw createRuntimeResyncError(
          "Transcript snapshot is no longer retained; request a fresh boundary",
        );
      }
      const transcriptSlice = await readTranscriptSnapshot(
        retainedTranscript,
        budget,
        () => createRuntimeTranscriptSlice(retainedTranscript, budget),
      );
      return {
        runtimeId: identity.runtimeId,
        seq: after,
        transcriptRevision,
        session: toRuntimeSession(sessionId, capture.data),
        transcript: transcriptSlice,
        settings,
        runs,
        pendingPermissions,
        live: bus.projectSession(sessionId),
      };
    }
    throw createRuntimeResyncError(
      `Session ${sessionId} changed continuously while taking a snapshot`,
    );
  };

  const captureDiagnosticBoundary = async (
    input: RuntimeSessionDiagnosticsInput,
  ): Promise<RuntimeSessionDiagnosticBoundary> => {
    const budget = createRuntimeReadBudget(input);
    for (
      let attempt = 0;
      attempt < MAX_RUNTIME_SNAPSHOT_ATTEMPTS;
      attempt += 1
    ) {
      const before = bus.currentSessionSeq(input.sessionId);
      const [capture, inspectedRuns] = await Promise.all([
        readSessionCapture(input.sessionId, budget),
        awaitRuntimeReadOperation(
          () => input.runId === undefined
            ? inspectRuns(input.sessionId)
            : inspectRun(input.runId).then((run) => run === undefined ? [] : [run]),
          budget,
        ),
      ]);
      sessionReadOptionsFromBudget(budget);
      const after = bus.currentSessionSeq(input.sessionId);
      if (before !== after) continue;
      return {
        runtimeId: identity.runtimeId,
        seq: after,
        transcriptRevision: createRuntimeTranscriptRevision(capture.transcript),
        runs: inspectedRuns.filter((run) => run.sessionId === input.sessionId),
      };
    }
    throw createRuntimeResyncError(
      `Session ${input.sessionId} changed continuously while taking a diagnostic snapshot`,
    );
  };
  return { captureObservationSnapshot, captureDiagnosticBoundary };
}
