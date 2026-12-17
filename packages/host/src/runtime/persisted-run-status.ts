import { parseExecutionBindingSnapshot } from '../execution-binding-snapshot.js';
import type { RuntimeBuildIdentity } from '../runtime-build-identity.js';
import { parseGenerationCheckpoint } from '../runtime-generation-recovery.js';
import type { PersistedRuntimeRunStatus, RuntimeIndependentActorRef } from './internal-types.js';
import {
  isHttpStatus,
  isRetryAfterMs,
  isRuntimeElapsedMs,
  isSafeDiagnosticIdentifier,
  readRuntimeContextOverflow,
  RUNTIME_FAILURE_DETAIL_LIMIT,
  RUNTIME_PROVIDER_ERROR_CODES,
  RUNTIME_SAFE_FAILURE_MESSAGE_LIMIT,
} from './run-failure.js';
import type {
  RuntimeContinuationStatus,
  RuntimeFailureDetail,
  RuntimeFailureStage,
  RuntimeIdentity,
  RuntimeInterruptInputStatus,
  RuntimeProviderErrorCode,
  RuntimeRunAnswer,
  RuntimeRunFailureKind,
  RuntimeRunLifecycleError,
  RuntimeRunPhase,
  RuntimeRunStage,
  RuntimeRunStatus,
  RuntimeRunStopStatus,
  RuntimeTerminalCode,
  RuntimeTerminalFact,
} from './types.js';
import { isRecord } from './validation.js';
import { type AgentActorOwner, emitKodaXDiagnostic } from '@kodax-ai/agent';
import { type KodaXExecutionFailure, type KodaXReasoningMode, migrateLegacyWorkMode } from '@kodax-ai/coding';
import * as fs from 'node:fs';

export function readPersistedRuntimeRunStatus(
  file: string,
): PersistedRuntimeRunStatus | undefined {
  if (!fs.existsSync(file)) return undefined;
  const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
  const status = parsePersistedRuntimeRunStatus(parsed);
  if (!status) {
    throw new Error(`Runtime status record is malformed: ${file}`);
  }
  return status;
}

export function parseEffectiveTaskConfig(value: unknown): import('@kodax-ai/coding').KodaXEffectiveTaskConfig | undefined {
  if (!isRecord(value) || !['sa', 'ama', 'amaw'].includes(String(value.agentMode))
    || !['agent', 'coding', 'script'].includes(String(value.workMode))
    || !Array.isArray(value.toolScope) || !value.toolScope.every(item => typeof item === 'string')
    || (value.modelToolScope !== undefined && (!Array.isArray(value.modelToolScope)
      || !value.modelToolScope.every(item => typeof item === 'string')))) return undefined;
  // A Run recorded before the split reports the coding surface it actually assembled.
  const workMode = migrateLegacyWorkMode(value.workMode).workMode;
  const config = { agentMode: value.agentMode, workMode, toolScope: value.toolScope,
    ...(value.modelToolScope === undefined ? {} : { modelToolScope: value.modelToolScope }),
    ...(isRecord(value.agentProfile) ? { agentProfile: value.agentProfile } : {}),
    ...(isRecord(value.verification) ? { verification: value.verification } : {}) };
  return structuredClone(config) as import('@kodax-ai/coding').KodaXEffectiveTaskConfig;
}

export function parseRuntimeRunStatus(value: unknown): RuntimeRunStatus | undefined {
  if (!isRecord(value)) return undefined;
  if (value.requiredWorkMode !== undefined && value.requiredWorkMode !== 'agent') return undefined;
  const executionBinding = parseExecutionBindingSnapshot(value.executionBinding);
  if (value.executionBinding !== undefined && executionBinding === undefined) return undefined;
  if (
    typeof value.runId !== "string" ||
    typeof value.sessionId !== "string" ||
    !isRuntimeRunPhase(value.phase) ||
    typeof value.startedAt !== "string" ||
    typeof value.provider !== "string"
  ) {
    return undefined;
  }
  const recordedWorkMode = migrateLegacyWorkMode(value.workMode).workMode;
  return {
    ...(value.sideWakeWithHostDefaults === true ? { sideWakeWithHostDefaults: true as const } : {}),
    ...(executionBinding === undefined ? {} : { executionBinding }),
    ...(value.requiredWorkMode === 'agent' ? { requiredWorkMode: 'agent' } : {}),
    ...(isRecord(value.contextRecovery) && typeof value.contextRecovery.waitingSince === 'string'
      ? { contextRecovery: {
          ...(parseGenerationCheckpoint(value.contextRecovery.checkpoint)
            ? { checkpoint: parseGenerationCheckpoint(value.contextRecovery.checkpoint) } : {}),
          waitingSince: value.contextRecovery.waitingSince,
          ...(value.contextRecovery.suspensionKind === 'context'
            || value.contextRecovery.suspensionKind === 'paused'
            || value.contextRecovery.suspensionKind === 'handoff'
            ? { suspensionKind: value.contextRecovery.suspensionKind } : {}),
          ...(typeof value.contextRecovery.reason === 'string' ? { reason: value.contextRecovery.reason } : {}),
          ...(typeof value.contextRecovery.detail === 'string' ? { detail: value.contextRecovery.detail } : {}),
          ...(typeof value.contextRecovery.interactionId === 'string' ? { interactionId: value.contextRecovery.interactionId } : {}),
          ...(typeof value.contextRecovery.activeElapsedMs === 'number' && Number.isFinite(value.contextRecovery.activeElapsedMs)
            ? { activeElapsedMs: Math.max(0, value.contextRecovery.activeElapsedMs) } : {}),
          ...(isRecord(value.contextRecovery.handoff)
            && typeof value.contextRecovery.handoff.interactionId === 'string'
            && typeof value.contextRecovery.handoff.createdAt === 'string'
            && isRecord(value.contextRecovery.handoff.request)
            && typeof value.contextRecovery.handoff.request.reason === 'string'
            ? { handoff: {
                interactionId: value.contextRecovery.handoff.interactionId,
                createdAt: value.contextRecovery.handoff.createdAt,
                request: {
                  reason: value.contextRecovery.handoff.request.reason,
                  ...(typeof value.contextRecovery.handoff.request.instructions === 'string'
                    ? { instructions: value.contextRecovery.handoff.request.instructions } : {}),
                  ...(typeof value.contextRecovery.handoff.request.category === 'string'
                    ? { category: value.contextRecovery.handoff.request.category } : {}),
                  ...(typeof value.contextRecovery.handoff.request.target === 'string'
                    ? { target: value.contextRecovery.handoff.request.target } : {}),
                },
              } } : {}),
          ...(typeof value.contextRecovery.requiredTokens === 'number' && Number.isFinite(value.contextRecovery.requiredTokens)
            ? { requiredTokens: Math.max(0, value.contextRecovery.requiredTokens) } : {}),
          ...(typeof value.contextRecovery.availableTokens === 'number' && Number.isFinite(value.contextRecovery.availableTokens)
            ? { availableTokens: Math.max(0, value.contextRecovery.availableTokens) } : {}),
          ...(Array.isArray(value.contextRecovery.children) ? { children: value.contextRecovery.children.flatMap((child: unknown) =>
            isRecord(child) && typeof child.waitingSince === 'string' && typeof child.agentId === 'string'
              ? [{ waitingSince: child.waitingSince, agentId: child.agentId,
                  ...(parseGenerationCheckpoint(child.checkpoint) ? { checkpoint: parseGenerationCheckpoint(child.checkpoint) } : {}),
                  ...(typeof child.turnId === 'string' ? { turnId: child.turnId } : {}),
                  ...(typeof child.reason === 'string' ? { reason: child.reason } : {}),
                  ...(typeof child.detail === 'string' ? { detail: child.detail } : {}),
                  ...(typeof child.requiredTokens === 'number' && Number.isFinite(child.requiredTokens)
                    ? { requiredTokens: Math.max(0, child.requiredTokens) } : {}),
                  ...(typeof child.availableTokens === 'number' && Number.isFinite(child.availableTokens)
                    ? { availableTokens: Math.max(0, child.availableTokens) } : {}) }] : []) } : {}),
        } } : {}),
    ...(isRecord(value.productInput)
      && typeof value.productInput.inputId === "string"
      && typeof value.productInput.digest === "string"
      ? { productInput: { inputId: value.productInput.inputId, digest: value.productInput.digest } }
      : {}),
    // The Run surface is reported on the current pair; its tool mode lives in its recovery record.
    ...(recordedWorkMode === undefined ? {} : { workMode: recordedWorkMode }),
    ...(parseEffectiveTaskConfig(value.effectiveConfig) ? { effectiveConfig: parseEffectiveTaskConfig(value.effectiveConfig) } : {}),
    runId: value.runId,
    sessionId: value.sessionId,
    ...(typeof value.turnId === "string" ? { turnId: value.turnId } : {}),
    phase: value.phase,
    ...(isRuntimeRunStage(value.stage) ? { stage: value.stage } : {}),
    ...(typeof value.stageChangedAt === "string"
      ? { stageChangedAt: value.stageChangedAt }
      : {}),
    ...(Number.isSafeInteger(value.activeSubtaskCount) &&
    typeof value.activeSubtaskCount === "number" &&
    value.activeSubtaskCount >= 0
      ? { activeSubtaskCount: value.activeSubtaskCount }
      : {}),
    startedAt: value.startedAt,
    ...(typeof value.acceptedAt === "string"
      ? { acceptedAt: value.acceptedAt }
      : {}),
    ...(Number.isSafeInteger(value.sessionOrder) &&
    typeof value.sessionOrder === "number"
      ? { sessionOrder: value.sessionOrder }
      : {}),
    ...(typeof value.queuedAt === "string" ? { queuedAt: value.queuedAt } : {}),
    ...(typeof value.runningAt === "string"
      ? { runningAt: value.runningAt }
      : {}),
    ...(typeof value.executionStartedAt === "string"
      ? { executionStartedAt: value.executionStartedAt }
      : {}),
    ...(typeof value.endedAt === "string" ? { endedAt: value.endedAt } : {}),
    provider: value.provider,
    ...(value.mode === "coding" || value.mode === "managed_task"
      ? { mode: value.mode }
      : {}),
    ...(isRecord(value.origin) && typeof value.origin.principalId === "string"
      ? {
          origin: {
            principalId: value.origin.principalId,
            ...(typeof value.origin.subject === "string" ? { subject: value.origin.subject } : {}),
            ...(typeof value.origin.clientName === "string"
              ? { clientName: value.origin.clientName }
              : {}),
            ...(typeof value.origin.clientVersion === "string"
              ? { clientVersion: value.origin.clientVersion }
              : {}),
          },
        }
      : {}),
    ...(typeof value.model === "string" ? { model: value.model } : {}),
    ...(typeof value.reasoning === "string"
      ? { reasoning: value.reasoning as KodaXReasoningMode }
      : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(parseRuntimeFailureDetail(value.failureDetail) !== undefined
      ? { failureDetail: parseRuntimeFailureDetail(value.failureDetail)! }
      : {}),
    ...(parseRuntimeRunLifecycleError(value.lifecycleError) !== undefined
      ? {
          lifecycleError: parseRuntimeRunLifecycleError(
            value.lifecycleError,
          )!,
        }
      : {}),
    ...(parseRuntimeTerminalFact(value.terminal) !== undefined
      ? { terminal: parseRuntimeTerminalFact(value.terminal)! }
      : {}),
    ...(parseRuntimeRunAnswer(value.answer) !== undefined
      ? { answer: parseRuntimeRunAnswer(value.answer)! }
      : {}),
    ...(parseRuntimeContinuationStatus(value.continuation) !== undefined
      ? { continuation: parseRuntimeContinuationStatus(value.continuation)! }
      : {}),
    ...(parseRuntimeInterruptInputStatuses(value.interruptInputs) !== undefined
      ? {
          interruptInputs: parseRuntimeInterruptInputStatuses(
            value.interruptInputs,
          )!,
        }
      : {}),
    ...(parseRuntimeRunStopStatus(value.stop) !== undefined
      ? { stop: parseRuntimeRunStopStatus(value.stop)! }
      : {}),
  };
}

export function parsePersistedRuntimeRunStatus(
  value: unknown,
): PersistedRuntimeRunStatus | undefined {
  const status = parseRuntimeRunStatus(value);
  if (!status) return undefined;
  const metadata = isRecord(value) && isRecord(value._runtime)
    ? value._runtime
    : undefined;
  const owner = parseRuntimeRunOwner(metadata?.owner);
  const actor = metadata?.actor;
  let actorBinding: RuntimeIndependentActorRef | undefined;
  if (isRecord(actor) && typeof actor.actorPath === 'string' && actor.actorPath.startsWith('/root/')
    && typeof actor.turnId === 'string' && actor.turnId.length > 0
    && typeof actor.createdAt === 'string' && Number.isFinite(Date.parse(actor.createdAt))) {
    actorBinding = { actorPath: actor.actorPath, turnId: actor.turnId, createdAt: actor.createdAt };
  }
  if (actor !== undefined && !actorBinding) {
    emitKodaXDiagnostic({ source: 'runtime.persistence', level: 'warn',
      message: `Ignored malformed independent Actor binding for Run ${status.runId}.` });
  }

  const revision =
    metadata !== undefined
    && Number.isSafeInteger(metadata.revision)
    && typeof metadata.revision === "number"
    && metadata.revision >= 0
      ? metadata.revision
      : 0;
  return {
    status,
    revision,
    ...(metadata?.shellCleanups !== undefined ? { shellCleanups: metadata.shellCleanups } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(actorBinding ? { actor: actorBinding } : {}),
  };
}

function parseRuntimeRunOwner(value: unknown): AgentActorOwner | undefined {
  if (
    !isRecord(value)
    || typeof value.ownerId !== "string"
    || typeof value.runtimeId !== "string"
    || !Number.isSafeInteger(value.pid)
    || typeof value.pid !== "number"
    || value.pid <= 0
    || typeof value.startedAt !== "string"
    || (value.livenessId !== undefined && typeof value.livenessId !== "string")
    || (
      value.livenessPort !== undefined
      && (
        !Number.isSafeInteger(value.livenessPort)
        || typeof value.livenessPort !== "number"
      )
    )
  ) {
    return undefined;
  }
  return {
    ownerId: value.ownerId,
    runtimeId: value.runtimeId,
    pid: value.pid,
    startedAt: value.startedAt,
    ...(typeof value.livenessId === "string"
      ? { livenessId: value.livenessId }
      : {}),
    ...(typeof value.livenessPort === "number"
      ? { livenessPort: value.livenessPort }
      : {}),
  };
}

function parseRuntimeContinuationStatus(
  value: unknown,
): RuntimeContinuationStatus | undefined {
  if (
    !isRecord(value) ||
    typeof value.inputId !== "string" ||
    typeof value.afterRunId !== "string" ||
    value.delivery !== "after_turn" ||
    (value.state !== "queued" &&
      value.state !== "delivered" &&
      value.state !== "terminal") ||
    typeof value.contentPreview !== "string"
  )
    return undefined;
  return {
    inputId: value.inputId,
    afterRunId: value.afterRunId,
    delivery: value.delivery,
    state: value.state,
    contentPreview: value.contentPreview,
  };
}

function parseRuntimeInterruptInputStatuses(
  value: unknown,
): readonly RuntimeInterruptInputStatus[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const parsed = value.map(parseRuntimeInterruptInputStatus);
  return parsed.every(
    (item): item is RuntimeInterruptInputStatus => item !== undefined,
  )
    ? parsed
    : undefined;
}

function parseRuntimeRunStopStatus(
  value: unknown,
): RuntimeRunStopStatus | undefined {
  if (
    !isRecord(value) ||
    typeof value.requestedAt !== "string" ||
    (value.state !== "unknown" && value.state !== "confirmed") ||
    (value.outcome !== "unknown" &&
      value.outcome !== "cancelled" &&
      value.outcome !== "interrupted" &&
      value.outcome !== "completed" &&
      value.outcome !== "failed") ||
    typeof value.reason !== "string"
  ) {
    return undefined;
  }
  return {
    requestedAt: value.requestedAt,
    state: value.state,
    outcome: value.outcome,
    reason: value.reason,
    ...(typeof value.resolvedAt === "string"
      ? { resolvedAt: value.resolvedAt }
      : {}),
  };
}

function parseRuntimeRunLifecycleError(
  value: unknown,
): RuntimeRunLifecycleError | undefined {
  if (
    !isRecord(value)
    || (
      value.code !== "actor_settlement_retrying"
      && value.code !== "actor_settlement_not_persisted"
      && value.code !== "run_settlement_not_persisted"
    )
    || typeof value.message !== "string"
    || typeof value.retryable !== "boolean"
  ) {
    return undefined;
  }
  return {
    code: value.code,
    message: value.message,
    retryable: value.retryable,
  };
}

function parseRuntimeInterruptInputStatus(
  value: unknown,
): RuntimeInterruptInputStatus | undefined {
  if (
    !isRecord(value) ||
    typeof value.inputId !== "string" ||
    typeof value.afterRunId !== "string" ||
    value.delivery !== "interrupt" ||
    (value.state !== "queued" &&
      value.state !== "delivered" &&
      value.state !== "terminal") ||
    typeof value.contentPreview !== "string" ||
    typeof value.queuedAt !== "string" ||
    (value.deliveredAt !== undefined && typeof value.deliveredAt !== "string") ||
    (value.entryId !== undefined &&
      (typeof value.entryId !== "string" || value.entryId.length === 0))
  ) {
    return undefined;
  }
  const origin =
    isRecord(value.origin) && typeof value.origin.principalId === "string"
      ? {
          principalId: value.origin.principalId,
          ...(typeof value.origin.subject === "string" ? { subject: value.origin.subject } : {}),
          ...(typeof value.origin.clientName === "string"
            ? { clientName: value.origin.clientName }
            : {}),
          ...(typeof value.origin.clientVersion === "string"
            ? { clientVersion: value.origin.clientVersion }
            : {}),
        }
      : undefined;
  return {
    inputId: value.inputId,
    afterRunId: value.afterRunId,
    delivery: "interrupt",
    state: value.state,
    contentPreview: value.contentPreview,
    queuedAt: value.queuedAt,
    ...(typeof value.deliveredAt === "string"
      ? { deliveredAt: value.deliveredAt }
      : {}),
    ...(typeof value.entryId === "string" && value.entryId.length > 0
      ? { entryId: value.entryId }
      : {}),
    ...(origin !== undefined ? { origin } : {}),
  };
}

function isRuntimeRunPhase(value: unknown): value is RuntimeRunPhase {
  return (
    value === "queued" ||
    value === "running" ||
    value === "waiting_agent" ||
    value === "recovering" ||
    value === "waiting_permission" ||
    value === "waiting_user_input" ||
    value === "unknown" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "interrupted"
  );
}

function isRuntimeRunStage(value: unknown): value is RuntimeRunStage {
  return (
    value === "queued" ||
    value === "executing" ||
    value === "waiting_agent" ||
    value === "recovering" ||
    value === "finalizing" ||
    value === "terminal" ||
    value === "unknown" ||
    value === "starting" ||
    value === "routing" ||
    value === "preflight" ||
    value === "round" ||
    value === "worker" ||
    value === "upgrade" ||
    value === "verifying"
  );
}

function parseRuntimeTerminalFact(
  value: unknown,
): RuntimeTerminalFact | undefined {
  if (!isRecord(value)) return undefined;
  if (
    !Number.isSafeInteger(value.revision) ||
    typeof value.revision !== "number" ||
    !isRuntimeTerminalKind(value.kind) ||
    !isRuntimeTerminalCode(value.code) ||
    (value.effectOutcome !== "none" &&
      value.effectOutcome !== "known" &&
      value.effectOutcome !== "unknown")
  )
    return undefined;
  return {
    revision: value.revision,
    kind: value.kind,
    code: value.code,
    effectOutcome: value.effectOutcome,
    ...(typeof value.message === "string" ? { message: value.message } : {}),
    ...(isRuntimeRunFailureKind(value.failureKind)
      ? { failureKind: value.failureKind }
      : {}),
  };
}

function parseRuntimeRunAnswer(value: unknown): RuntimeRunAnswer | undefined {
  if (!isRecord(value)) return undefined;
  const count = (field: unknown): field is number => typeof field === "number" && Number.isFinite(field) && field >= 0;
  const { usage } = value;
  const answer: RuntimeRunAnswer = {
    ...(typeof value.finalText === "string" ? { finalText: value.finalText } : {}),
    ...(value.finalTextTruncated === true ? { finalTextTruncated: true as const } : {}),
    ...(value.signal === "COMPLETE" || value.signal === "BLOCKED" || value.signal === "DECIDE" ? { signal: value.signal } : {}),
    ...(typeof value.signalReason === "string" ? { signalReason: value.signalReason } : {}),
    ...(value.limitReached === true ? { limitReached: true as const } : {}),
    ...(isRecord(usage) && count(usage.inputTokens) && count(usage.outputTokens) && count(usage.totalTokens)
      ? { usage: {
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
          ...(count(usage.cachedReadTokens) ? { cachedReadTokens: usage.cachedReadTokens } : {}),
          ...(count(usage.cachedWriteTokens) ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
        } }
      : {}),
  };
  return Object.keys(answer).length > 0 ? answer : undefined;
}

function parseRuntimeFailureDetail(
  value: unknown,
): RuntimeFailureDetail | undefined {
  if (
    !isRecord(value)
    || !isRuntimeRunFailureKind(value.failureKind)
    || !isRuntimeFailureStage(value.stage)
    || !isRuntimeProviderErrorCode(value.providerErrorCode)
    || typeof value.safeMessage !== "string"
    || value.safeMessage.length === 0
    || value.safeMessage.length > RUNTIME_SAFE_FAILURE_MESSAGE_LIMIT
  ) return undefined;
  return {
    failureKind: value.failureKind,
    stage: value.stage,
    providerErrorCode: value.providerErrorCode,
    safeMessage: value.safeMessage,
    ...(typeof value.detail === "string" && value.detail.length > 0
      && value.detail.length <= RUNTIME_FAILURE_DETAIL_LIMIT ? { detail: value.detail } : {}),
    ...(typeof value.skillName === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.skillName)
      ? { skillName: value.skillName } : {}),
    ...(isHttpStatus(value.httpStatus) ? { httpStatus: value.httpStatus } : {}),
    ...(isSafeDiagnosticIdentifier(value.upstreamErrorCode)
      ? { upstreamErrorCode: value.upstreamErrorCode }
      : {}),
    ...(isSafeDiagnosticIdentifier(value.requestId)
      ? { requestId: value.requestId }
      : {}),
    ...(isRetryAfterMs(value.retryAfterMs)
      ? { retryAfterMs: value.retryAfterMs }
      : {}),
    ...(isSafeRuntimeFailureIdentity(value.provider)
      ? { provider: value.provider }
      : {}),
    ...(isSafeRuntimeFailureIdentity(value.model)
      ? { model: value.model }
      : {}),
    ...(isRuntimeRequestPhase(value.requestPhase)
      ? { requestPhase: value.requestPhase }
      : {}),
    ...(isRuntimeElapsedMs(value.elapsedMs) ? { elapsedMs: value.elapsedMs } : {}),
    ...(isRuntimeContextTokens(value.contextTokens)
      ? { contextTokens: value.contextTokens }
      : {}),
    ...(readRuntimeContextOverflow(value.contextOverflow)
      ? { contextOverflow: readRuntimeContextOverflow(value.contextOverflow) } : {}),
    ...(value.historyRejected === true ? { historyRejected: true as const } : {}),
  };
}

function isSafeRuntimeFailureIdentity(value: unknown): value is string {
  return typeof value === "string"
    && !value.includes("://")
    && !/^[A-Za-z]:\//.test(value)
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value);
}

function isRuntimeRequestPhase(
  value: unknown,
): value is KodaXExecutionFailure["requestPhase"] {
  return value === "before_request_accepted"
    || value === "before_first_delta"
    || value === "mid_stream_text"
    || value === "mid_stream_thinking"
    || value === "mid_stream_tool_input"
    || value === "post_tool_execution_pre_assistant_close"
    || value === "local_execution";
}

function isRuntimeContextTokens(
  value: unknown,
): value is NonNullable<RuntimeFailureDetail["contextTokens"]> {
  return isRecord(value)
    && Number.isSafeInteger(value.required)
    && (value.required as number) >= 0
    && Number.isSafeInteger(value.available)
    && (value.available as number) >= 0;
}

function isRuntimeRunFailureKind(
  value: unknown,
): value is RuntimeRunFailureKind {
  return (
    value === "auth" ||
    value === "rate_limit" ||
    value === "network" ||
    value === "not_found" ||
    value === "unknown_provider" ||
    value === "request" ||
    value === "upstream" ||
    value === "cancelled" ||
    value === "provider_aborted" ||
    value === "invalid_response" ||
    value === "runtime_cleanup" ||
    value === "local_execution" ||
    value === "context_capacity" ||
    value === "provider"
  );
}

function isRuntimeFailureStage(value: unknown): value is RuntimeFailureStage {
  return value === "catalog"
    || value === "credential"
    || value === "request_build"
    || value === "transport"
    || value === "response_stream"
    || value === "runtime_control"
    || value === "local_execution"
    || value === "skill_load"
    || value === "skill_policy"
    || value === "runtime_settlement";
}

function isRuntimeProviderErrorCode(
  value: unknown,
): value is RuntimeProviderErrorCode {
  return typeof value === "string" && RUNTIME_PROVIDER_ERROR_CODES.has(value);
}

function isRuntimeTerminalKind(
  value: unknown,
): value is RuntimeTerminalFact["kind"] {
  return (
    value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "interrupted"
  );
}

function isRuntimeTerminalCode(value: unknown): value is RuntimeTerminalCode {
  return (
    value === "completed" ||
    value === "iteration_limit_wrapped_up" ||
    value === "stall_wrapped_up" ||
    value === "stall_circuit_breaker" ||
    value === "run_failed" ||
    value === "blocked" ||
    value === "cancelled" ||
    value === "interrupted" ||
    value === "time_limit" ||
    value === "token_limit" ||
    value === "output_limit" ||
    value === "runtime_restarted" ||
    value === "daemon_crashed" ||
    value === "credential_unavailable" ||
    value === "host_not_dispatched" ||
    value === "host_outcome_unknown" ||
    value === "actor_settlement_not_persisted"
  );
}

function requireRuntimeRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error("Invalid runtime daemon response: expected object");
  }
  return value;
}

function parseRuntimeIdentity(value: unknown): RuntimeIdentity {
  const record = requireRuntimeRecord(value);
  if (
    typeof record.runtimeId !== "string" ||
    typeof record.mode !== "string" ||
    typeof record.profile !== "string" ||
    typeof record.startedAt !== "string" ||
    typeof record.version !== "string"
  ) {
    throw new Error("Invalid runtime daemon response: missing identity fields");
  }
  const build = record.build;
  let runtimeBuild: RuntimeBuildIdentity | undefined;
  if (build !== undefined) {
    if (!isRecord(build) || typeof build.origin !== 'string' || build.origin.length === 0
      || build.origin.length > 4096 || typeof build.fingerprint !== 'string'
      || !/^[a-f0-9]{64}$/.test(build.fingerprint)) {
      throw new Error('Invalid runtime daemon response: invalid build identity');
    }
    runtimeBuild = { origin: build.origin, fingerprint: build.fingerprint };
  }
  return {
    runtimeId: record.runtimeId,
    mode: record.mode === "daemon" ? "daemon" : "embedded",
    profile: record.profile,
    startedAt: record.startedAt,
    version: record.version,
    ...(runtimeBuild === undefined ? {} : { build: runtimeBuild }),
    ...(record.isolation === "inline" ||
    record.isolation === "process"
      ? { isolation: record.isolation }
      : {}),
  };
}
