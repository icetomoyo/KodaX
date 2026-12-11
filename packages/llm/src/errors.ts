import { AsyncLocalStorage } from 'node:async_hooks';
/**
 * KodaX AI Errors
 *
 * AI 层错误类型 - 提供结构化的错误处理
 */

/** 基础 KodaX 错误类 */
export class KodaXError extends Error {
  constructor(message: string, public readonly code: string = 'KODAX_ERROR') {
    super(message);
    this.name = 'KodaXError';
  }
}

/** Provider 配置错误 */
export interface KodaXProviderErrorMetadata {
  /** Stable KodaX classification hint; never an upstream response body. */
  readonly failureCode?:
    | 'provider_not_registered'
    | 'request_build_failed'
    | 'protocol_mismatch'
    | 'response_stream_error';
  readonly stage?: 'catalog' | 'request_build' | 'transport' | 'response_stream';
  readonly httpStatus?: number;
  readonly upstreamCode?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  /** False for account/plan exhaustion; outer recovery must not retry it. */
  readonly retryable?: boolean;
}

export class KodaXProviderError extends KodaXError {
  constructor(
    message: string,
    public readonly provider?: string,
    public readonly metadata?: KodaXProviderErrorMetadata,
  ) {
    super(message, 'PROVIDER_ERROR');
    this.name = 'KodaXProviderError';
  }
}

export interface KodaXContextOverflowFacts {
  readonly contextWindow?: number;
  readonly inputTokens?: number;
  readonly inputTokensKind: 'exact' | 'lower_bound' | 'unknown';
}

/** Numeric, request-local capacity evidence; never a successful usage sample. */
export class KodaXContextOverflowError extends KodaXProviderError {
  /** Host-measured estimate removed only from the request copy, not canonical history. */
  requestInputReliefTokens = 0;
  constructor(
    public readonly capacity: KodaXContextOverflowFacts,
    provider?: string,
    metadata?: KodaXProviderErrorMetadata,
  ) {
    super('Provider request exceeded its context capacity.', provider, metadata);
    this.name = 'KodaXContextOverflowError';
  }
}

/** API 速率限制错误 */
export class KodaXRateLimitError extends KodaXError {
  constructor(
    message: string,
    /** Suggested retry delay in milliseconds. */
    public readonly retryAfter?: number,
    public readonly metadata?: KodaXProviderErrorMetadata,
  ) {
    super(message, 'RATE_LIMIT_ERROR');
    this.name = 'KodaXRateLimitError';
  }
}

/** 网络错误 (超时, 连接被拒绝等) */
export class KodaXNetworkError extends KodaXError {
  constructor(message: string, public readonly isTimeout: boolean = false) {
    super(message, 'NETWORK_ERROR');
    this.name = 'KodaXNetworkError';
  }
}

/**
 * Reasoning-effort rejection (passive capability learning). Thrown when a
 * provider HARD-rejects a reasoning-effort value; the rejected rung has already
 * been signalled via `onReasoningEffortRejected` so the caller can record it
 * and retry with a safe effort.
 */
export class KodaXReasoningEffortRejectedError extends KodaXProviderError {
  constructor(
    message: string,
    provider: string,
    public readonly rejectedEffort: string,
    public readonly model: string,
  ) {
    super(message, provider);
    this.name = 'KodaXReasoningEffortRejectedError';
  }
}

/** Tool call ID 不匹配错误 */
export class KodaXToolCallIdError extends KodaXError {
  constructor(message: string) {
    super(message, 'TOOL_CALL_ID_ERROR');
    this.name = 'KodaXToolCallIdError';
  }
}

interface CallerCallbackFailureScope {
  failed: boolean;
  value: unknown;
}

export interface CallerCallbackTracker {
  isCallerError(error: unknown): boolean;
  run<T>(fn: () => T): T;
}

const CALLER_CALLBACK_ERRORS = new WeakSet<object>();
const callerCallbackFailureScope = new AsyncLocalStorage<CallerCallbackFailureScope>();

/**
 * Create a request-scoped tracker that preserves caller-callback error
 * provenance across Provider → Runner boundaries even for primitive throws
 * (e.g. `throw 'connection reset'`) that cannot be stored in a `WeakSet`.
 */
export function createCallerCallbackTracker(): CallerCallbackTracker {
  const scope: CallerCallbackFailureScope = { failed: false, value: undefined };
  return {
    isCallerError(error: unknown): boolean {
      return (scope.failed && Object.is(scope.value, error)) || isCallerCallbackError(error);
    },
    run<T>(fn: () => T): T {
      scope.failed = false;
      scope.value = undefined;
      return callerCallbackFailureScope.run(scope, fn);
    },
  };
}

/**
 * Mark an error thrown from a caller-supplied stream observer or hook callback
 * so provider retries, capability learning, credential recovery, and outer
 * runner retries never mistake it for an upstream HTTP failure.
 */
export function markCallerCallbackError(error: unknown): void {
  if (typeof error === 'object' && error !== null) {
    CALLER_CALLBACK_ERRORS.add(error);
  }
  const scope = callerCallbackFailureScope.getStore();
  if (scope) {
    scope.failed = true;
    scope.value = error;
  }
}

export function isCallerCallbackError(error: unknown): boolean {
  const scope = callerCallbackFailureScope.getStore();
  if (scope?.failed && Object.is(scope.value, error)) {
    return true;
  }
  const visited = new Set<object>();
  const queue: unknown[] = [error];
  let checked = 0;
  while (queue.length > 0 && checked < 16) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || visited.has(current)) continue;
    visited.add(current);
    checked += 1;
    if (CALLER_CALLBACK_ERRORS.has(current)) return true;
    const record = current as { cause?: unknown; error?: unknown };
    if (record.cause !== undefined) queue.push(record.cause);
    if (record.error !== undefined) queue.push(record.error);
  }
  return false;
}
