import type { RuntimeSessionDiagnosticBoundary } from './internal-types.js';
import { parseRuntimeRunStatus } from './persisted-run-status.js';
import { authoritativeSessionRun, isTerminalRunPhase } from './run-state.js';
import type {
  KodaXRuntime,
  RuntimeIdentity,
  RuntimeSessionDiagnosticError,
  RuntimeSessionDiagnosticErrorCode,
  RuntimeSessionDiagnostics,
  RuntimeSessionDiagnosticsInput,
} from './types.js';
import * as hostInfrastructure from '@kodax-ai/host/headless';

/**
 * Capture one read-only, boundary-labelled diagnostic record without taking
 * ownership of, resuming, or otherwise mutating the Session.
 */
export async function captureRuntimeSessionDiagnostics(
  runtime: KodaXRuntime,
  input: RuntimeSessionDiagnosticsInput,
): Promise<RuntimeSessionDiagnostics> {
  return runtime.sessions.diagnostics(input);
}

export function createRuntimeSessionDiagnosticsRecord(
  identity: RuntimeIdentity,
  input: RuntimeSessionDiagnosticsInput,
  boundary: RuntimeSessionDiagnosticBoundary,
  captureStartedAt: string,
): RuntimeSessionDiagnostics {
  const runs = boundary.runs.flatMap((value) => {
    const parsed = parseRuntimeRunStatus(value);
    return parsed === undefined ? [] : [parsed];
  });
  const run =
    input.runId === undefined
      ? authoritativeSessionRun(runs)
      : runs.find((candidate) => candidate.runId === input.runId);
  const activeSubtaskCount = run?.activeSubtaskCount ?? null;
  const errors: RuntimeSessionDiagnosticError[] = [];
  const addError = (
    code: RuntimeSessionDiagnosticErrorCode,
    message: string,
  ): void => {
    if (errors.some((error) => error.code === code)) return;
    errors.push({ code, message });
  };
  if (run === undefined) {
    addError(
      "run_control_unknown",
      input.runId === undefined
        ? "No Run control record is available at this Session boundary."
        : `Run control record is unavailable: ${input.runId}`,
    );
  } else if (run.phase === "unknown") {
    const code: RuntimeSessionDiagnosticErrorCode =
      run.error === "owner_liveness_unconfirmed"
        ? "owner_liveness_unconfirmed"
        : run.error === "owner_recovery_required"
          ? "owner_recovery_required"
          : run.error === "stop_outcome_unconfirmed"
            ? "stop_outcome_unconfirmed"
            : "run_status_unknown";
    addError(
      code,
      code === "owner_liveness_unconfirmed"
        ? "The prior Runtime owner could not be confirmed alive or dead."
        : code === "owner_recovery_required"
          ? "The prior Runtime owner is gone; explicit Run recovery is required."
          : code === "stop_outcome_unconfirmed"
            ? "A Stop was requested, but executor termination is not confirmed."
            : "The authoritative Run state could not be confirmed.",
    );
  }
  if (
    run?.stop?.state === "unknown"
    || run?.stop?.outcome === "unknown"
  ) {
    addError(
      "stop_outcome_unconfirmed",
      "A Stop was requested, but executor termination is not confirmed.",
    );
  }
  if (run?.lifecycleError !== undefined) {
    addError(run.lifecycleError.code, run.lifecycleError.message);
  }
  if (run?.phase === "failed") {
    addError(
      "run_failed",
      run.error ?? "The Run failed without a recorded error message.",
    );
  }
  if (
    run !== undefined
    && isTerminalRunPhase(run.phase)
    && run.endedAt === undefined
  ) {
    addError(
      "terminal_time_unknown",
      "The Run is terminal, but its terminal time was not recorded.",
    );
  }
  const activeSubtaskCountSource =
    run?.activeSubtaskCount === undefined ? "unknown" : "run_status";
  return {
    schemaVersion: 1,
    captureStartedAt,
    capturedAt: new Date().toISOString(),
    sdkVersion: hostInfrastructure.KODAX_VERSION,
    runtimeVersion: identity.version,
    daemonVersion: identity.mode === "daemon" ? identity.version : null,
    runtimeId: boundary.runtimeId,
    runtimeMode: identity.mode,
    sessionId: input.sessionId,
    observation: {
      seq: boundary.seq,
      transcriptRevision: boundary.transcriptRevision,
    },
    run: run === undefined
      ? {
          controlRecord: "unknown",
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          state: "unknown",
          stage: "unknown",
          terminalTimeKnown: false,
          activeSubtaskCount,
          activeSubtaskCountSource,
          errors,
        }
      : {
          controlRecord: "present",
          runId: run.runId,
          ...(run.turnId !== undefined ? { turnId: run.turnId } : {}),
          state:
            run.phase === "queued"
              ? "queued"
              : run.phase === "unknown"
                ? "unknown"
                : isTerminalRunPhase(run.phase)
                  ? "terminal"
                  : "active",
          phase: run.phase,
          stage: run.stage ?? (
            isTerminalRunPhase(run.phase) ? "terminal" : "unknown"
          ),
          ...(run.stageChangedAt !== undefined
            ? { stageChangedAt: run.stageChangedAt }
            : {}),
          ...(run.endedAt !== undefined ? { terminalAt: run.endedAt } : {}),
          terminalTimeKnown:
            isTerminalRunPhase(run.phase) && run.endedAt !== undefined,
          ...(run.terminal !== undefined ? { terminal: run.terminal } : {}),
          ...(run.failureDetail !== undefined
            ? { failureDetail: run.failureDetail }
            : {}),
          activeSubtaskCount,
          activeSubtaskCountSource,
          ...(run.stop !== undefined ? { stop: run.stop } : {}),
          ...(run.interruptInputs !== undefined
            ? { interruptInputs: run.interruptInputs }
            : {}),
          errors,
        },
  };
}
