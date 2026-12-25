import { normalizeError } from './errors.js';
import type {
  RuntimeCancellationSource,
  RuntimeFailureClassification,
  RuntimeFailureFacts,
  RuntimeRunRecord,
} from './internal-types.js';
import type {
  RuntimeFailureDetail,
  RuntimeFailureStage,
  RuntimeProviderErrorCode,
  RuntimeRunAnswer,
  RuntimeRunFailureKind,
  RuntimeTerminalCode,
  RuntimeTerminalFact,
} from './types.js';
import { isRecord } from './validation.js';
import { calculateContextSafetyMargin, ContextCapacityError, emitKodaXDiagnostic } from '@kodax-ai/agent';
import {
  classifyResilienceError,
  describeFailureCause,
  isHistoryRejected,
  type KodaXExecutionFailure,
  type KodaXResult,
  KodaXSkillInvocationError,
  ToolResultBatchCapacityError,
} from '@kodax-ai/coding';
import {
  getProviderCredentialEnvironmentNames,
  OAuthCredentialError,
  KodaXContextOverflowError,
  type KodaXContextOverflowFacts,
} from '@kodax-ai/llm';

/** Characters of a Run's final text kept with its status. The Session's history holds all of it. */
const RUNTIME_RUN_ANSWER_TEXT_LIMIT = 64_000;

/** What the executor says a Run answered and used, in the form kept with the Run's status. */
export function runtimeRunAnswer(value: KodaXResult): RuntimeRunAnswer | undefined {
  // A stopped Run's text is what it said before the stop, or a notice of the stop, not its answer.
  const text = value.interrupted && !value.outputLimitReached ? "" : value.lastText;
  let end = Math.min(text.length, RUNTIME_RUN_ANSWER_TEXT_LIMIT);
  // Never split a character written as two UTF-16 units.
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end -= 1;
  const { usage } = value;
  const answer: RuntimeRunAnswer = {
    ...(text ? { finalText: text.slice(0, end) } : {}),
    ...(end < text.length ? { finalTextTruncated: true as const } : {}),
    ...(value.signal !== undefined ? { signal: value.signal } : {}),
    ...(value.signalReason ? { signalReason: value.signalReason } : {}),
    ...(value.limitReached ? { limitReached: true as const } : {}),
    ...(usage !== undefined
      ? { usage: {
          inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, totalTokens: usage.totalTokens,
          ...(usage.cachedReadTokens !== undefined ? { cachedReadTokens: usage.cachedReadTokens } : {}),
          ...(usage.cachedWriteTokens !== undefined ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
        } }
      : {}),
  };
  return Object.keys(answer).length > 0 ? answer : undefined;
}

export function defaultRuntimeTerminalCode(
  kind: RuntimeTerminalFact["kind"],
): RuntimeTerminalCode {
  if (kind === "completed") return "completed";
  if (kind === "failed") return "run_failed";
  if (kind === "cancelled") return "cancelled";
  return "interrupted";
}

export function classifyRuntimeRunFailure(error: unknown): {
  readonly phase: "failed" | "interrupted";
  readonly terminal: Omit<RuntimeTerminalFact, "revision" | "kind">;
} {
  const code =
    error instanceof Error
      ? (error as Error & { readonly code?: unknown }).code
      : undefined;
  if (code === "host_tool_unknown") {
    return {
      phase: "interrupted",
      terminal: {
        code: "host_outcome_unknown",
        effectOutcome: "unknown",
        message:
          "A run-bound host tool may have produced a side effect; it was not replayed.",
      },
    };
  }
  if (code === "host_tool_unavailable") {
    return {
      phase: "failed",
      terminal: {
        code: "host_not_dispatched",
        effectOutcome: "none",
        message: "The run-bound host tool was unavailable before dispatch.",
      },
    };
  }
  if (code === "credential_unavailable") {
    return {
      phase: "failed",
      terminal: {
        code: "credential_unavailable",
        effectOutcome: "none",
        message:
          "The provider credential was unavailable before the request could continue.",
      },
    };
  }
  return {
    phase: "failed",
    terminal: { code: "run_failed", effectOutcome: "known" },
  };
}

export const RUNTIME_SAFE_FAILURE_MESSAGE_LIMIT = 1_024;
export const RUNTIME_FAILURE_DETAIL_LIMIT = 1_024;

const RUNTIME_MAX_RETRY_AFTER_MS = 86_400_000;

export const RUNTIME_PROVIDER_ERROR_CODES: ReadonlySet<string> = new Set<RuntimeProviderErrorCode>([
  "skill_not_found", "skill_not_registered", "skill_registry_unavailable", "skill_policy_restore_failed",
  "credential_unavailable",
  "authentication_failed",
  "rate_limited",
  "network_error",
  "tls_error",
  "request_timeout",
  "provider_not_registered",
  "catalog_error",
  "model_not_found",
  "endpoint_not_found",
  "resource_not_found",
  "request_build_failed",
  "ephemeral_context_unsupported",
  "ephemeral_media_unsupported",
  "upstream_client_error",
  "upstream_server_error",
  "protocol_mismatch",
  "response_stream_error",
  "cancelled",
  "runtime_settlement_failed",
  "local_execution_error",
  "context_capacity_exceeded",
  "provider_error",
]);

export function captureRuntimeFailureDetail(
  error: unknown,
  run: RuntimeRunRecord,
): RuntimeFailureDetail {
  try {
    return buildRuntimeFailureDetail(error, run);
  } catch {
    emitKodaXDiagnostic({
      source: "runtime.failure-detail",
      level: "warn",
      message: `Runtime run ${run.runId} failure classification fell back to the safe provider default.`,
    });
    return {
      failureKind: "provider",
      stage: "transport",
      providerErrorCode: "provider_error",
      safeMessage: "Provider request failed.",
    };
  }
}

function buildRuntimeFailureDetail(
  error: unknown,
  run: RuntimeRunRecord,
): RuntimeFailureDetail {
  const source = readRuntimeExecutionFailure(error) ?? error;
  const classification = classifyRuntimeFailureDetail(source);
  if (classification.skillName !== undefined) {
    const local = { ...classification,
      skillName: filterRuntimeFailureIdentifier(classification.skillName, run) ?? 'unknown' };
    return { ...local, safeMessage: runtimeFailurePublicMessage(local) };
  }
  const httpStatus = readRuntimeHttpStatus(source);
  const upstreamErrorCode = filterRuntimeDiagnosticIdentifier(
    readRuntimeUpstreamCode(source),
    run,
  );
  const requestId = filterRuntimeDiagnosticIdentifier(
    readRuntimeRequestId(source),
    run,
  );
  const retryAfterMs = readRuntimeRetryAfterMs(source);
  const provider = filterRuntimeFailureIdentifier(
    readStringErrorField(source, "provider"),
    run,
  );
  const model = filterRuntimeFailureIdentifier(
    readStringErrorField(source, "model"),
    run,
  );
  const requestPhase = readRuntimeRequestPhase(source);
  const elapsedMs = readNumericErrorField(source, "elapsedMs");
  const contextTokens = classification.failureKind === "context_capacity"
    ? readRuntimeContextTokens(source)
    : undefined;
  const contextOverflow = source instanceof KodaXContextOverflowError
    ? readRuntimeContextOverflow(source.capacity) : undefined;
  const detail = runtimeFailureCause(error, run);
  return {
    ...classification,
    safeMessage: runtimeFailurePublicMessage(classification),
    ...(detail !== undefined ? { detail } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(upstreamErrorCode !== undefined ? { upstreamErrorCode } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(requestPhase !== undefined ? { requestPhase } : {}),
    ...(isRuntimeElapsedMs(elapsedMs) ? { elapsedMs } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextOverflow !== undefined ? { contextOverflow } : {}),
    ...(isHistoryRejected(error) ? { historyRejected: true as const } : {}),
  };
}

function readRuntimeExecutionFailure(error: unknown): unknown {
  return isRecord(error) && isRecord(error.executionFailure)
    ? error.executionFailure
    : undefined;
}

function readRuntimeContextTokens(
  error: unknown,
): RuntimeFailureDetail["contextTokens"] {
  const required = readNumericErrorField(error, "requiredTokens");
  const available = readNumericErrorField(error, "availableTokens");
  if (required !== undefined || available !== undefined) {
    return isNonNegativeSafeInteger(required) && isNonNegativeSafeInteger(available)
      ? { required, available }
      : undefined;
  }
  const contextWindow = readNumericErrorField(error, "contextWindow");
  const currentTokens = readNumericErrorField(error, "currentTokens");
  const reservedResponseTokens = readNumericErrorField(error, "reservedResponseTokens");
  if (!isNonNegativeSafeInteger(contextWindow) || !isNonNegativeSafeInteger(currentTokens)) {
    return undefined;
  }
  if (reservedResponseTokens !== undefined && !isNonNegativeSafeInteger(reservedResponseTokens)) {
    return undefined;
  }
  const derivedRequired = currentTokens + (reservedResponseTokens ?? 0)
    + calculateContextSafetyMargin(currentTokens);
  return Number.isSafeInteger(derivedRequired)
    ? { required: derivedRequired, available: contextWindow }
    : undefined;
}

export function readRuntimeContextOverflow(value: unknown): KodaXContextOverflowFacts | undefined {
  if (!isRecord(value) || typeof value.inputTokensKind !== 'string'
    || !['exact', 'lower_bound', 'unknown'].includes(value.inputTokensKind)) return undefined;
  const contextWindow = typeof value.contextWindow === 'number' ? value.contextWindow : undefined;
  const inputTokens = typeof value.inputTokens === 'number' ? value.inputTokens : undefined;
  return {
    inputTokensKind: value.inputTokensKind as KodaXContextOverflowFacts['inputTokensKind'],
    ...(isNonNegativeSafeInteger(contextWindow) ? { contextWindow } : {}),
    ...(isNonNegativeSafeInteger(inputTokens) ? { inputTokens } : {}),
  };
}

function isNonNegativeSafeInteger(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

function classifyRuntimeFailureDetail(
  error: unknown,
): RuntimeFailureClassification {
  const skillCode = readStringErrorField(error, 'code');
  if (readStringErrorField(error, 'source') === 'local'
    && (skillCode === 'skill_not_found' || skillCode === 'skill_not_registered'
      || skillCode === 'skill_registry_unavailable' || skillCode === 'skill_policy_restore_failed')) {
    const skill = new KodaXSkillInvocationError(skillCode, readStringErrorField(error, 'skillName') ?? 'unknown');
    return { failureKind: 'local_execution', stage: skill.stage, providerErrorCode: skill.code, skillName: skill.skillName };
  }
  if (readStringErrorField(error, 'source') === 'local'
    && (skillCode === 'ephemeral_media_unsupported' || skillCode === 'ephemeral_context_unsupported')) {
    return runtimeFailure("request", "request_build", skillCode);
  }
  if (error instanceof KodaXContextOverflowError) {
    return runtimeFailure("context_capacity", "transport", "context_capacity_exceeded");
  }
  // FEATURE_296 (ADR-067): local capacity failures are classified by isolated
  // class identity first, so a provider-derived error that merely shares the
  // class name or message cannot be misclassified into context_capacity.
  if (
    error instanceof ContextCapacityError
    || error instanceof ToolResultBatchCapacityError
  ) {
    return runtimeFailure("context_capacity", "runtime_control", "context_capacity_exceeded");
  }
  if (error instanceof OAuthCredentialError && (error.code === 'reauthentication_required' || error.code === 'invalid_session')) {
    return runtimeFailure("auth", "credential", "credential_unavailable");
  }
  // Executor-owned provenance takes precedence over overloaded Node error codes.
  // A plain provider TypeError or matching message is not local execution evidence.
  if (readStringErrorField(error, "source") === "local"
    && readStringErrorField(error, "errorClass") === "local_execution_error"
    && readStringErrorField(error, "requestPhase") === "local_execution") {
    return runtimeFailure("local_execution", "local_execution", "local_execution_error");
  }
  const normalized = normalizeError(error);
  const facts: RuntimeFailureFacts = {
    name: normalized.name,
    status: readRuntimeHttpStatus(error),
    code: readRuntimeUpstreamCode(error)?.toLowerCase(),
    stableHint: readStringErrorField(error, "failureCode")?.toLowerCase(),
    metadataStage: readStringErrorField(error, "providerStage")
      ?? readStringErrorField(error, "stage"),
    errorClass: readRuntimeResilienceErrorClass(error)
      ?? classifyResilienceError(normalized).errorClass,
  };
  return classifyRuntimeKnownFailure(facts)
    ?? classifyRuntimeConnectionFailure(facts)
    ?? classifyRuntimeResponseFailure(facts);
}

function classifyRuntimeKnownFailure(
  facts: RuntimeFailureFacts,
): RuntimeFailureClassification | undefined {
  const { code, errorClass, name, stableHint, status } = facts;
  // FEATURE_296 (ADR-067): local context-capacity failures are classified by
  // class identity (instanceof, checked above) or their stable KODAX_* code
  // (for persisted/re-serialized errors), never by settable name or
  // provider-derived message text.
  if (
    code === "kodax_context_capacity_exceeded"
    || code === "kodax_tool_result_capacity_exceeded"
  ) {
    return runtimeFailure("context_capacity", "runtime_control", "context_capacity_exceeded");
  }
  if (
    code === "actor_settlement_not_persisted"
    || code === "run_settlement_not_persisted"
    || name === "AgentSettlementPersistenceError"
    || name === "RuntimeRunSettlementError"
  ) return runtimeFailure("runtime_cleanup", "runtime_settlement", "runtime_settlement_failed");
  if (code === "credential_unavailable") {
    return runtimeFailure("auth", "credential", "credential_unavailable");
  }
  if (stableHint === "provider_not_registered") {
    return runtimeFailure("unknown_provider", "catalog", "provider_not_registered");
  }
  if (stableHint === "request_build_failed") {
    return runtimeFailure("request", "request_build", "request_build_failed");
  }
  if (stableHint === "protocol_mismatch") {
    return runtimeFailure("invalid_response", "response_stream", "protocol_mismatch");
  }
  if (stableHint === "response_stream_error") {
    return runtimeFailure("invalid_response", "response_stream", "response_stream_error");
  }
  if (errorClass === "user_abort") {
    return runtimeFailure("provider_aborted", "transport", "cancelled");
  }
  if (status === 403) return runtimeFailure("upstream", "transport", "upstream_client_error");
  if (
    status === 401 ||
    name === "AuthenticationError" ||
    name === "PermissionDeniedError" ||
    code === "unauthorized" ||
    code === "invalid_api_key" ||
    code === "authentication_error"
  ) {
    return runtimeFailure("auth", "credential", "authentication_failed");
  }
  if (status === 429 || (status === undefined && errorClass === "rate_limit")) {
    return runtimeFailure("rate_limit", "transport", "rate_limited");
  }
  return undefined;
}

function classifyRuntimeConnectionFailure(
  facts: RuntimeFailureFacts,
): RuntimeFailureClassification | undefined {
  const { code, errorClass } = facts;
  if (
    code === "etimedout"
    || code === "und_err_connect_timeout"
    || errorClass === "request_timeout"
    || errorClass === "stream_idle_timeout"
    || errorClass === "chunk_timeout"
  ) {
    return runtimeFailure("network", "transport", "request_timeout");
  }
  if (
    code?.includes("cert") === true
    || code?.includes("tls") === true
    || code?.includes("ssl") === true
  ) {
    return runtimeFailure("network", "transport", "tls_error");
  }
  if (
    errorClass === "connection_failure"
    || ["econnreset", "econnrefused", "enotfound", "eai_again", "epipe"]
      .includes(code ?? "")
  ) {
    return runtimeFailure("network", "transport", "network_error");
  }
  return undefined;
}

function classifyRuntimeResponseFailure(
  facts: RuntimeFailureFacts,
): RuntimeFailureClassification {
  const { code, errorClass, metadataStage, status } = facts;
  if (["model_not_found", "model_not_exist"].includes(code ?? "")) {
    return runtimeFailure("not_found", "transport", "model_not_found");
  }
  if (["endpoint_not_found", "deployment_not_found", "route_not_found"].includes(code ?? "")) {
    return runtimeFailure("not_found", "transport", "endpoint_not_found");
  }
  if (status === 404 || code === "not_found" || code === "resource_not_found") {
    return runtimeFailure("not_found", "transport", "resource_not_found");
  }
  if (errorClass === "incomplete_stream") {
    return runtimeFailure("invalid_response", "response_stream", "response_stream_error");
  }
  if (
    errorClass === "reasoning_content_required"
    || code === "protocol_error"
    || code === "unsupported_protocol"
    || status === 415
  ) {
    return runtimeFailure("invalid_response", "response_stream", "protocol_mismatch");
  }
  if (
    metadataStage === "request_build"
    || ["err_invalid_arg_type", "err_invalid_url", "request_build_failed"]
      .includes(code ?? "")
  ) {
    return runtimeFailure("request", "request_build", "request_build_failed");
  }
  if (status !== undefined && status >= 500) {
    return runtimeFailure("upstream", "transport", "upstream_server_error");
  }
  if (status !== undefined && status >= 400) {
    return runtimeFailure("upstream", "transport", "upstream_client_error");
  }
  if (metadataStage === "catalog") {
    return runtimeFailure("provider", "catalog", "catalog_error");
  }
  return runtimeFailure(
    "provider",
    metadataStage === "response_stream" ? "response_stream" : "transport",
    "provider_error",
  );
}

function runtimeFailure(
  failureKind: RuntimeRunFailureKind,
  stage: RuntimeFailureStage,
  providerErrorCode: RuntimeProviderErrorCode,
): RuntimeFailureClassification {
  return { failureKind, stage, providerErrorCode };
}

function readRuntimeHttpStatus(error: unknown): number | undefined {
  const direct = readNumericErrorField(error, "httpStatus")
    ?? readNumericErrorField(error, "status")
    ?? readNumericErrorField(error, "statusCode");
  if (isHttpStatus(direct)) return direct;
  if (!isRecord(error) || !isRecord(error.response)) return undefined;
  return isHttpStatus(error.response.status) ? error.response.status : undefined;
}

function readRuntimeUpstreamCode(error: unknown): string | undefined {
  const code = readStringErrorField(error, "upstreamCode")
    ?? readStringErrorField(error, "code");
  if (!isSafeDiagnosticIdentifier(code)) return undefined;
  if (["PROVIDER_ERROR", "RATE_LIMIT_ERROR", "KODAX_ERROR"].includes(code)) {
    return undefined;
  }
  return code;
}

function readRuntimeRequestId(error: unknown): string | undefined {
  const direct = readStringErrorField(error, "requestId")
    ?? readStringErrorField(error, "request_id");
  if (isSafeDiagnosticIdentifier(direct)) return direct;
  for (const name of ["x-request-id", "request-id", "anthropic-request-id", "cf-ray"]) {
    const value = readRuntimeErrorHeader(error, name);
    if (isSafeDiagnosticIdentifier(value)) return value;
  }
  return undefined;
}

function readRuntimeRetryAfterMs(error: unknown): number | undefined {
  const direct = readNumericErrorField(error, "retryAfterMs")
    ?? readNumericErrorField(error, "retryAfter");
  if (isRetryAfterMs(direct)) return direct;
  const milliseconds = Number(readRuntimeErrorHeader(error, "retry-after-ms"));
  if (isRetryAfterMs(milliseconds) && milliseconds > 0) return milliseconds;
  const standard = readRuntimeErrorHeader(error, "retry-after");
  if (standard === undefined) return undefined;
  const seconds = Number(standard);
  const waitMs = Number.isFinite(seconds)
    ? seconds * 1_000
    : Date.parse(standard) - Date.now();
  return isRetryAfterMs(waitMs) && waitMs > 0 ? Math.round(waitMs) : undefined;
}

function readRuntimeErrorHeader(
  error: unknown,
  name: string,
  depth = 0,
): string | undefined {
  if (!isRecord(error) || depth > 4) return undefined;
  const responseHeaders = isRecord(error.response) ? error.response.headers : undefined;
  for (const headers of [error.headers, responseHeaders]) {
    const value = readRuntimeHeaderValue(headers, name);
    if (value !== undefined) return value;
  }
  return readRuntimeErrorHeader(error.cause, name, depth + 1);
}

function readRuntimeHeaderValue(
  headers: unknown,
  name: string,
): string | undefined {
  if (!isRecord(headers)) return undefined;
  if (typeof headers.get === "function") {
    const value = headers.get.call(headers, name) as unknown;
    return typeof value === "string" ? value : undefined;
  }
  const entry = Object.entries(headers).find(
    ([key]) => key.toLowerCase() === name.toLowerCase(),
  )?.[1];
  if (typeof entry === "string") return entry;
  return Array.isArray(entry) && typeof entry[0] === "string"
    ? entry[0]
    : undefined;
}

export function isHttpStatus(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= 100
    && value <= 599;
}

export function isRetryAfterMs(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= RUNTIME_MAX_RETRY_AFTER_MS;
}

export function isSafeDiagnosticIdentifier(value: unknown): value is string {
  return typeof value === "string" && /^[\w.:-]{1,200}$/.test(value);
}

function filterRuntimeFailureIdentifier(
  value: string | undefined,
  run: RuntimeRunRecord,
): string | undefined {
  if (
    value === undefined
    || value.includes("://")
    || /^[A-Za-z]:\//.test(value)
    || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(value)
  ) return undefined;
  return filterRuntimeDiagnosticIdentifier(value, run);
}

function readRuntimeRequestPhase(
  error: unknown,
): KodaXExecutionFailure["requestPhase"] | undefined {
  const value = readStringErrorField(error, "requestPhase");
  return value === "before_request_accepted"
    || value === "before_first_delta"
    || value === "mid_stream_text"
    || value === "mid_stream_thinking"
    || value === "mid_stream_tool_input"
    || value === "post_tool_execution_pre_assistant_close"
    || value === "local_execution"
    ? value
    : undefined;
}

function readRuntimeResilienceErrorClass(
  error: unknown,
): RuntimeFailureFacts["errorClass"] | undefined {
  const value = readStringErrorField(error, "errorClass");
  return value === "rate_limit"
    || value === "provider_overloaded"
    || value === "request_timeout"
    || value === "stream_idle_timeout"
    || value === "chunk_timeout"
    || value === "connection_failure"
    || value === "incomplete_stream"
    || value === "user_abort"
    || value === "non_retryable_provider_error"
    || value === "reasoning_content_required"
    ? value
    : undefined;
}

export function isRuntimeElapsedMs(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= 86_400_000;
}

function filterRuntimeDiagnosticIdentifier(
  value: string | undefined,
  run: RuntimeRunRecord,
): string | undefined {
  if (value === undefined) return undefined;
  try {
    return runtimeSensitiveValues(run).some((sensitive) => value.includes(sensitive))
      ? undefined
      : value;
  } catch {
    // Provider-controlled identifiers are optional; fail closed if the
    // registered credential catalog cannot be enumerated safely.
    return undefined;
  }
}

function runtimeFailureCause(error: unknown, run: RuntimeRunRecord): string | undefined {
  try {
    const carried = readRuntimeExecutionFailure(error);
    const carriedDetail = isRecord(carried) && typeof carried.detail === "string" ? carried.detail : undefined;
    return describeFailureCause(carriedDetail ?? error, runtimeCredentialValues(run));
  } catch {
    // The cause is diagnostic. If credentials cannot be enumerated, omit it
    // rather than risk exposing one; the classified summary still applies.
    return undefined;
  }
}

function runtimeSensitiveValues(run: RuntimeRunRecord): readonly string[] {
  const prompt = run.start?.prompt;
  return [...new Set([
    ...runtimeCredentialValues(run),
    ...(typeof prompt === "string" && prompt.length >= 4 ? [prompt] : []),
  ])].sort((left, right) => right.length - left.length);
}

function runtimeCredentialValues(run: RuntimeRunRecord): readonly string[] {
  const credentialValues = [run.providerCredential];
  const registeredCredentialNames = new Set(
    typeof getProviderCredentialEnvironmentNames === "function"
      ? getProviderCredentialEnvironmentNames()
      : [],
  );
  for (const [name, value] of Object.entries(process.env)) {
    if (
      registeredCredentialNames.has(name)
      || /(?:api[_-]?key|authorization|credential|password|secret|token)/i.test(name)
    ) {
      credentialValues.push(value);
    }
  }
  return credentialValues.filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

export type { RuntimeCancellationSource };

export function runtimeCancellationFailureDetail(
  source: RuntimeCancellationSource = "user",
): RuntimeFailureDetail {
  return {
    failureKind: "cancelled",
    stage: "runtime_control",
    providerErrorCode: "cancelled",
    safeMessage: source === "runtime"
      ? "Runtime run was cancelled."
      : "Runtime run was cancelled by the user.",
  };
}

function runtimeFailurePublicMessage(
  classification: RuntimeFailureClassification,
): string {
  if (classification.failureKind === "provider_aborted") {
    return "Provider request was aborted.";
  }
  switch (classification.providerErrorCode) {
    case 'skill_not_found':
    case 'skill_not_registered':
    case 'skill_registry_unavailable':
    case 'skill_policy_restore_failed':
      return new KodaXSkillInvocationError(classification.providerErrorCode, classification.skillName ?? 'unknown').message;
    case "credential_unavailable": return "Provider credential is unavailable.";
    case "authentication_failed": return "Provider authentication failed.";
    case "rate_limited": return "Provider rate limit exceeded.";
    case "network_error": return "Provider network request failed.";
    case "tls_error": return "Provider TLS connection failed.";
    case "request_timeout": return "Provider request timed out.";
    case "provider_not_registered": return "Provider is not registered in the catalog.";
    case "catalog_error": return "Provider catalog resolution failed.";
    case "model_not_found": return "The requested model was not found.";
    case "endpoint_not_found": return "The configured provider endpoint was not found.";
    case "resource_not_found": return "The requested provider resource was not found.";
    case "request_build_failed": return "Provider request construction failed.";
    case "ephemeral_context_unsupported": return "The active provider does not support per-run ephemeral context.";
    case "ephemeral_media_unsupported": return "The active provider or model does not support per-run ephemeral images.";
    case "upstream_client_error": return "Provider rejected the request.";
    case "upstream_server_error": return "Provider service failed to process the request.";
    case "protocol_mismatch": return "Provider protocol is incompatible.";
    case "response_stream_error": return "Provider returned an invalid response stream.";
    case "cancelled": return "Runtime run was cancelled.";
    case "runtime_settlement_failed": return "Runtime settlement failed.";
    case "local_execution_error": return "Local SDK execution failed.";
    case "context_capacity_exceeded": return "The run could not fit its context within the model window.";
    case "provider_error": return "Provider request failed.";
  }
}

function readStringErrorField(
  error: unknown,
  field: string,
  depth = 0,
): string | undefined {
  if (!isRecord(error) || depth > 4) return undefined;
  if (isRecord(error.metadata) && typeof error.metadata[field] === "string") {
    return error.metadata[field];
  }
  const value = error[field];
  if (typeof value === "string") return value;
  return readStringErrorField(error.cause, field, depth + 1);
}

function readNumericErrorField(
  error: unknown,
  field: string,
  depth = 0,
): number | undefined {
  if (!isRecord(error) || depth > 4) return undefined;
  if (isRecord(error.metadata) && typeof error.metadata[field] === "number") {
    return error.metadata[field];
  }
  const value = error[field];
  if (typeof value === "number") return value;
  return readNumericErrorField(error.cause, field, depth + 1);
}
