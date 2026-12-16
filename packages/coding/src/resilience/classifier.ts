/**
 * KodaX Resilience Error Classifier (Feature 045)
 *
 * Upgrades the basic error-classification.ts with fine-grained
 * error classes and failure stage detection for the recovery ladder.
 *
 * The original classifyError() is preserved for backward compatibility.
 * This module provides classifyResilienceError() with richer semantics.
 */

import {
  KodaXRateLimitError,
  KodaXProviderError,
  KodaXNetworkError,
  isProviderQuotaError,
  isCallerCallbackError,
} from '@kodax-ai/llm';
import type {
  ResilienceErrorClass,
  FailureStage,
  ResilienceClassification,
} from './types.js';
import { isHistoryRejected } from './history-rejection.js';

// ============== Transient Message Patterns ==============

const RATE_LIMIT_PATTERNS = [
  /\brate.?limit\b/i,
  /\btoo many requests\b/i,
  /\b429\b/,
  /\bquota exceeded\b/i,
  /\bapi credits?\b/i,
  // Chinese (中文)
  /请求过多/,
  /频率限制/,
  /限流/,
  /配额/,
];

const OVERLOADED_PATTERNS = [
  /\boverloaded\b/i,
  /\bcapacity\b/i,
  /\bserver (error|busy)\b/i,
  /\bprovider service error\b/i,
  /\btry (again )?(a )?moment later\b/i,
  // 520/524/525 are Cloudflare gateway codes for an unreachable or slow origin.
  /\b(api|http|provider|status( code)?)\b[^\n]{0,40}\b5(0[0234]|2[0459])\b/i,
  /\b5(0[0234]|2[0459])\b[^\n]{0,40}\b(api|http|provider|server|status( code)?)\b/i,
  /\b503\b/,
  /\b502\b/,
  /\binternal server error\b/i,
  /\bservice unavailable\b/i,
  /\b(provider|service) (is )?temporarily unavailable\b/i,
  /"type"\s*:\s*"api_error"/i,
  /\bprovider returned (an )?error\b/i,
  /\brepeat the request later\b/i,
  /\b(please )?retry your request\b/i,
  // Chinese (中文)
  /服务繁忙/,
  /服务不可用/,
  /服务器错误/,
  /服务器内部错误/,
  /过载/,
  /容量不足/,
];

const CONNECTION_PATTERNS = [
  /\bconnection (error|reset|closed|refused|terminated)\b/i,
  /\bsocket hang up\b/i,
  /\bsocket closed\b/i,
  /\bfetch failed\b/i,
  /\beconnrefused\b/i,
  /\beconnreset\b/i,
  /\bepipe\b/i,
  /\benotfound\b/i,
  /\beai_again\b/i,
  /\bother side closed\b/i,
  /\bnetwork\b/i,
  /\baborted\b/i,
  // undici fetch: `TypeError: terminated` when remote closes mid-stream
  /\bterminated\b/i,
  // Node stream: emitted when a readable closes before `end`
  /\bpremature close\b/i,
  // undici error codes (surfaced via `err.code` / `err.cause.code`)
  /\bund_err_socket\b/i,
  /\bund_err_closed\b/i,
  /\bund_err_aborted\b/i,
  /\bund_err_destroyed\b/i,
  // Chinese (中文)
  /网络错误/,
  /网络异常/,
  /连接错误/,
  /连接失败/,
  /连接被拒绝/,
  /连接被重置/,
  /连接被终止/,
  /连接已终止/,
  /连接中断/,
];

const TIMEOUT_PATTERNS = [
  /\btimed? ?out\b/i,
  /\betimedout\b/i,
  // undici headers/body/connect timeouts
  /\bheaders timeout\b/i,
  /\bbody timeout\b/i,
  /\bund_err_headers_timeout\b/i,
  /\bund_err_body_timeout\b/i,
  /\bund_err_connect_timeout\b/i,
  // Chinese (中文)
  /连接超时/,
  /请求超时/,
  /响应超时/,
];

const STREAM_INCOMPLETE_PATTERNS = [
  /\bstream incomplete\b/i,
  /\bstream interrupted\b/i,
  // Provider and gateway wording for a reply that stopped partway.
  /\bended the response before it was complete\b/i,
  /\bcut short after the reply had begun\b/i,
  /\bstopped before completing the response\b/i,
  /\breturned an empty response\b/i,
  /\bstream disconnected before completion\b/i,
  /\bconnection to the provider was reset\b/i,
  /\breported a failure while generating the response\b/i,
];

const IDLE_TIMEOUT_PATTERNS = [
  /\bstream stalled or delayed\b/i,
  /\b60s idle\b/i,
  /\bidle timeout\b/i,
];

const HARD_TIMEOUT_PATTERNS = [
  /\bhard timeout\b/i,
  /\b10 minutes?\b/i,
  /\bapi hard timeout\b/i,
];

// thinking-mode contract violation patterns. Servers that enforce
// strict thinking-mode replays (deepseek V4 OpenAI-compat,
// Anthropic proper) reject 4xx requests when the assistant turns in
// history don't satisfy their per-turn invariant — either missing
// `reasoning_content` field (deepseek) or missing/invalid signature
// on a `thinking` block (Anthropic). The recovery action will strip
// or normalise thinking blocks and retry once.
//
// Patterns deliberately scope to error messages that explicitly link
// "thinking" with "signature" or mention "reasoning_content" — this
// avoids false-positives on unrelated auth errors like "API key
// signature invalid" or "request signature mismatch", which a sanitize
// retry can't fix anyway.
const REASONING_CONTENT_REQUIRED_PATTERNS = [
  // deepseek V4 OpenAI-compat: "The `reasoning_content` in the
  // thinking mode must be passed back to the API."
  /reasoning_content/i,
  // Anthropic strict-signature: variants of "thinking ... signature"
  // / "signature ... thinking" co-occurring within ~40 chars. Allows
  // dots in between so JSON-path notation like `thinking.0.signature`
  // matches. Avoids catching unrelated auth-signature errors that
  // don't mention thinking at all (e.g. "API key signature invalid",
  // "request signature mismatch").
  /thinking.{0,40}signature/i,
  /signature.{0,40}thinking/i,
];

const SESSION_HISTORY_REJECTED_PATTERNS = [
  /\bcontext too long\b/i,
  /\bmaximum context\b/i,
  /\bcontext length\b/i,
  /\bcontext window\b/i,
  /\btoo many tokens\b/i,
];

const AUTH_OR_CONFIGURATION_PATTERNS = [
  /\b(401|403)\b/,
  /\b(auth|unauthorized|forbidden|api key|not configured|permission denied)\b/i,
];

// ============== Classification ==============

/**
 * Classifies an error for the resilience system.
 *
 * Returns a ResilienceClassification with:
 * - errorClass: Fine-grained error category
 * - failureStage: When in the request lifecycle the error occurred
 * - retryable: Whether automatic retry is appropriate
 * - maxRetries: Maximum retry attempts
 * - baseRetryDelay: Base delay between retries (ms)
 *
 * @param error - The error to classify
 * @param currentStage - The current failure stage context (if known)
 */
export function classifyResilienceError(
  error: Error,
  currentStage?: FailureStage,
): ResilienceClassification {
  // Flatten error.message + cause chain + any `code` fields into a single
  // lowercase haystack. Node/undici often surface the transient hint only
  // in `err.cause.message` or `err.cause.code` (e.g. undici raises
  // `TypeError: terminated` whose cause is `SocketError: other side closed`
  // with code `UND_ERR_SOCKET`). Matching only `error.message` would miss
  // those and mis-classify transient failures as permanent.
  const message = collectErrorText(error);

  // 0. Caller callback / hook failure — never retry or blame upstream provider
  if (isCallerCallbackError(error)) {
    return {
      errorClass: 'non_retryable_provider_error',
      failureStage: currentStage ?? 'mid_stream_text',
      retryable: false,
      maxRetries: 0,
      baseRetryDelay: 0,
    };
  }

  // 1. User abort — never retry
  if (error.name === 'AbortError') {
    return {
      errorClass: 'user_abort',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: false,
      maxRetries: 0,
      baseRetryDelay: 0,
    };
  }

  // 2. Rate limit — retry with server hint
  if (isProviderQuotaError(error) || (error instanceof KodaXProviderError && error.metadata?.retryable === false)) {
    return {
      errorClass: 'non_retryable_provider_error',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: false,
      maxRetries: 0,
      baseRetryDelay: 0,
    };
  }
  if (error instanceof KodaXProviderError && error.metadata?.httpStatus === 408) {
    return { errorClass: 'request_timeout', failureStage: currentStage ?? 'before_first_delta',
      retryable: true, maxRetries: 2, baseRetryDelay: 5000 };
  }
  if (
    error instanceof KodaXRateLimitError ||
    (!isClientRejection(error) && matchesAny(message, RATE_LIMIT_PATTERNS))
  ) {
    const retryAfter = error instanceof KodaXRateLimitError
      ? (error as { retryAfter?: number }).retryAfter
      : undefined;

    return {
      errorClass: 'rate_limit',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: retryAfter ?? 60_000,
    };
  }

  // 3. Provider overloaded (502/503/503)
  if (
    error instanceof KodaXProviderError &&
    matchesAny(message, OVERLOADED_PATTERNS)
  ) {
    return {
      errorClass: 'provider_overloaded',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 5_000,
    };
  }

  // A 4xx answer means the server read the request and rejected it. Timeout, connection or stream
  // wording in its message, or in text appended locally, does not make it a transport failure
  // (Issue 449: an appended diagnostic mentioning "10 minutes" turned a 400 into a timeout).
  if (isClientRejection(error)) {
    return matchesAny(message, REASONING_CONTENT_REQUIRED_PATTERNS)
      ? reasoningContentRequired(currentStage)
      : nonRetryableProviderError(currentStage);
  }

  // 4. Stream incomplete — mid-stream failure
  if (
    error.name === 'StreamIncompleteError' ||
    matchesAny(message, STREAM_INCOMPLETE_PATTERNS)
  ) {
    return {
      errorClass: 'incomplete_stream',
      failureStage: inferStageForStreamError(message, currentStage),
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 2_000,
    };
  }

  // 5. Idle timeout — stream stalled
  if (matchesAny(message, IDLE_TIMEOUT_PATTERNS)) {
    return {
      errorClass: 'stream_idle_timeout',
      failureStage: currentStage ?? 'mid_stream_text',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 3_000,
    };
  }

  // 6. Hard timeout — request timeout
  if (matchesAny(message, HARD_TIMEOUT_PATTERNS)) {
    return {
      errorClass: 'request_timeout',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 2,
      baseRetryDelay: 5_000,
    };
  }

  // 7. Generic timeout
  if (
    (error instanceof KodaXNetworkError && (error as { isTimeout?: boolean }).isTimeout) ||
    matchesAny(message, TIMEOUT_PATTERNS)
  ) {
    return {
      errorClass: 'request_timeout',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 5_000,
    };
  }

  // 8. Connection failure
  if (
    error instanceof KodaXNetworkError ||
    matchesAny(message, CONNECTION_PATTERNS)
  ) {
    return {
      errorClass: 'connection_failure',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 2_000,
    };
  }

  // 9. Provider error — check if transient message pattern
  if (error instanceof KodaXProviderError) {
    if (matchesAny(message, [...CONNECTION_PATTERNS, ...TIMEOUT_PATTERNS])) {
      return {
        errorClass: 'connection_failure',
        failureStage: currentStage ?? 'before_first_delta',
        retryable: true,
        maxRetries: 3,
        baseRetryDelay: 2_000,
      };
    }

    // 9a. Thinking-mode contract violation — recoverable by stripping
    // thinking blocks from history and retrying once. Single-shot retry
    // budget so we don't loop on a genuinely permanent issue. v0.7.28.
    if (matchesAny(message, REASONING_CONTENT_REQUIRED_PATTERNS)) {
      return reasoningContentRequired(currentStage);
    }

    return nonRetryableProviderError(currentStage);
  }

  // 10. Generic error — check for transient patterns
  if (matchesAny(message, OVERLOADED_PATTERNS)) {
    return {
      errorClass: 'provider_overloaded',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 3,
      baseRetryDelay: 5_000,
    };
  }

  if (matchesAny(message, [...CONNECTION_PATTERNS, ...TIMEOUT_PATTERNS, ...STREAM_INCOMPLETE_PATTERNS])) {
    return {
      errorClass: 'connection_failure',
      failureStage: currentStage ?? 'before_first_delta',
      retryable: true,
      maxRetries: 2,
      baseRetryDelay: 2_000,
    };
  }

  // Default: non-retryable
  return {
    errorClass: 'non_retryable_provider_error',
    failureStage: currentStage ?? 'before_first_delta',
    retryable: false,
    maxRetries: 0,
    baseRetryDelay: 0,
  };
}

export function isSessionRecoveryCandidateError(error: Error, messageCount: number): boolean {
  if (messageCount <= 0) {
    return false;
  }
  if (isHistoryRejected(error)) {
    return true;
  }

  const message = collectErrorText(error);
  if (isAuthenticationOrConfigurationError(error)) {
    return false;
  }

  const classified = classifyResilienceError(error);
  return classified.errorClass === 'provider_overloaded'
    || classified.errorClass === 'reasoning_content_required'
    || matchesAny(message, SESSION_HISTORY_REJECTED_PATTERNS);
}

export function isAuthenticationOrConfigurationError(error: Error): boolean {
  return matchesAny(collectErrorText(error), AUTH_OR_CONFIGURATION_PATTERNS);
}

// ============== Helpers ==============

// 408 (request timeout) and 429 (rate limit) are 4xx answers that a retry can fix.
function isClientRejection(error: Error): boolean {
  const status = error instanceof KodaXProviderError ? error.metadata?.httpStatus : undefined;
  return status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function reasoningContentRequired(currentStage?: FailureStage): ResilienceClassification {
  return { errorClass: 'reasoning_content_required', failureStage: currentStage ?? 'before_first_delta',
    retryable: true, maxRetries: 1, baseRetryDelay: 0 };
}

function nonRetryableProviderError(currentStage?: FailureStage): ResilienceClassification {
  return { errorClass: 'non_retryable_provider_error', failureStage: currentStage ?? 'before_first_delta',
    retryable: false, maxRetries: 0, baseRetryDelay: 0 };
}

function matchesAny(message: string, patterns: RegExp[]): boolean {
  return patterns.some(pattern => pattern.test(message));
}

/**
 * Collects the full searchable text for an error, walking `error.cause`
 * up to a bounded depth and including `error.code` / `error.cause.code`
 * (used by Node/undici to carry `ECONNRESET`, `UND_ERR_SOCKET`, etc.).
 * Returns the joined haystack lowercased.
 */
function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  let depth = 0;
  const MAX_DEPTH = 5;

  while (current != null && depth < MAX_DEPTH && !seen.has(current)) {
    seen.add(current);
    if (current instanceof Error) {
      // Native deadlines may have localized/empty messages, including inside cause.
      if (current.name === 'TimeoutError') parts.push('timeout');
      if (current.message) parts.push(current.message);
      const code = (current as { code?: unknown }).code;
      if (typeof code === 'string' && code.length > 0) parts.push(code);
      current = (current as { cause?: unknown }).cause;
    } else if (typeof current === 'string') {
      parts.push(current);
      current = undefined;
    } else if (typeof current === 'object') {
      const maybeMessage = (current as { message?: unknown }).message;
      if (typeof maybeMessage === 'string') parts.push(maybeMessage);
      const maybeCode = (current as { code?: unknown }).code;
      if (typeof maybeCode === 'string') parts.push(maybeCode);
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
    depth += 1;
  }

  return parts.join(' | ').toLowerCase();
}

/**
 * Infers the failure stage for stream-related errors based on error message
 * and current stage context.
 */
function inferStageForStreamError(
  message: string,
  currentStage?: FailureStage,
): FailureStage {
  if (currentStage) {
    return currentStage;
  }

  // If the message mentions tool input, likely mid_stream_tool_input
  if (/\btool.?input\b/i.test(message) || /\btool.?call\b/i.test(message)) {
    return 'mid_stream_tool_input';
  }

  // If the message mentions thinking, likely mid_stream_thinking
  if (/\bthinking\b/i.test(message)) {
    return 'mid_stream_thinking';
  }

  // Default to mid_stream_text for stream incomplete errors
  return 'mid_stream_text';
}
