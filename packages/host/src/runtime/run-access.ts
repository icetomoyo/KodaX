import { RuntimeContinuationStaleError } from './errors.js';
import type { RuntimeRunRecord } from './internal-types.js';
import { isActiveRunPhase, isTerminalRunPhase, statusFromRecord } from './run-state.js';
import type { RuntimeRunStatus } from './types.js';
import { createHash } from 'node:crypto';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';

export function createRunAccess(deps: Pick<RuntimeRunServiceDeps,
  'persistence' | 'runs' | 'sessionAdmission'
>) {

  const assertRunRecordAccess = async (
    record: RuntimeRunRecord,
    useCachedTerminalAdmission = false,
  ): Promise<void> => {
    const admitted = record.admittedSessionContext;
    if (
      record.ownedByRuntime
      && admitted !== undefined
      && (useCachedTerminalAdmission || !isTerminalRunPhase(record.phase))
    ) {
      deps.sessionAdmission.assertCachedIdentity(record.sessionId, {
        surface: admitted.runtimeInfo?.surface,
        profileId: admitted.runtimeInfo?.profileId,
      });
      return;
    }
    await deps.sessionAdmission.assertRunAccess(record.sessionId);
  };

  const assertContinuationTarget = (
    record: RuntimeRunRecord,
    sessionId: string,
  ): void => {
    if (record.sessionId !== sessionId) {
      throw new Error(
        `Runtime continuation target ${record.runId} does not belong to session ${sessionId}`,
      );
    }
    const awaitingSettlement =
      record.phase === "unknown"
      && !record.terminalEmitted;
    if (
      !isActiveRunPhase(record.phase)
      && record.phase !== "queued"
      && !awaitingSettlement
    ) {
      throw new RuntimeContinuationStaleError(record.runId);
    }
  };

  const immediateInputRunId = (sessionId: string, inputId: string): string => {
    // The input's address in the Run store, which outlives a Host restart: the
    // same input submitted again finds its Run there instead of starting another.
    const key = JSON.stringify([sessionId, inputId]);
    return `run_${createHash("sha256").update(key).digest("hex")}`;
  };
  const findAcceptedInput = (sessionId: string, inputId: string): RuntimeRunStatus | undefined => {
    const runId = immediateInputRunId(sessionId, inputId);
    const record = deps.runs.get(runId);
    const status = record === undefined
      ? deps.persistence.loadRunStatus(runId)?.status
      : statusFromRecord(record);
    return status?.sessionId === sessionId && status.productInput?.inputId === inputId ? status : undefined;
  };
  return { findAcceptedInput, immediateInputRunId, assertContinuationTarget, assertRunRecordAccess };
}
