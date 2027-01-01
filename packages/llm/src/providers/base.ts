import { credentialConnectionFingerprint } from '../credential-connection.js';
import { inheritRejectedImage } from './rejected-image.js';
import { hasRememberedToolConstraintRejection, isToolConstraintRejection, rememberToolConstraintRejection } from './tool-constraints.js';
import { withRequestExtensions, requestEnvironment } from './request-extensions.js';
import { credentialFingerprint } from '../credential-fingerprint.js';
import { requestIdentity } from './request-extensions.js';
import { createHash } from 'node:crypto';
import { resolvePromptCacheDisabled } from '../run-scoped-config.js';
/**
 * KodaX Base Provider
 *
 * Provider 抽象基类 - 所有 Provider 的公共基础
 */

import {
  KodaXProviderConfig,
  KodaXModelDescriptor,
  KodaXMessage,
  KodaXToolDefinition,
  KodaXProviderStreamOptions,
  KodaXProviderCapabilityProfile,
  KodaXNormalizedReasoningRequest,
  KodaXReasoningCapability,
  KodaXReasoningProfile,
  KodaXReasoningRequest,
  KodaXStreamResult,
  KodaXVerifyCredentialResult,
  KodaXWireReasoningEffort,
} from '../types.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { observeProviderAttempt } from '../provider-request-observation.js';
import {
  isCallerCallbackError,
  KodaXContextOverflowError,
  KodaXError,
  KodaXNetworkError,
  KodaXProviderError,
  KodaXRateLimitError,
  KodaXReasoningEffortRejectedError,
  markCallerCallbackError,
} from '../errors.js';
import { isContextOverflowMessage, parseContextOverflowFacts } from './context-overflow.js';
import { isProviderQuotaError } from '../retry/provider-quota.js';
import { isProviderConnectionFailure } from '../retry/provider-network.js';
import type { KodaXProviderErrorMetadata } from '../errors.js';
import { classifyReasoningEffortRejection } from './reasoning-effort-rejection.js';
import {
  hasScopedProviderCredentialAuthority,
  resolveProviderCredential,
  withProviderInvocationCredential,
  getScopedCloudCredential,
  getScopedProviderReplayIdentity,
} from '../provider-credential-context.js';
import { ambientProviderKey } from '../ambient-provider-key.js';

/**
 * Passive-learning guard threaded into `withRateLimit`: when the request fails
 * with a reasoning-effort rejection, fire `onRejected` (so the REPL records it)
 * and surface a typed error. `effort` is the value that was on the wire (used
 * when the provider error doesn't echo a value).
 */
export interface ReasoningRejectionGuard {
  readonly model: string;
  readonly effort?: string;
  readonly onRejected?: (event: { provider: string; model: string; effort: string }) => void;
  readonly tools?: readonly KodaXToolDefinition[];
  /** Conversation the request belongs to; scopes remembered tool-constraint rejections. */
  readonly sessionId?: string;
}

/** Retry-only state owned by one provider request, never by the provider singleton. */
export interface ProviderRequestRetryState {
  maxOutputTokensOverride?: number;
  /** Effective cap of the original request; overflow recovery may only lower it. */
  maxOutputTokensLimit?: number;
  suppressReasoningEffort: boolean;
  disablePreferredToolConstraints?: boolean;
  /** Set once visible output deltas were delivered to the caller on this attempt. */
  emittedVisibleDelta?: boolean;
  /** Set when a caller-supplied observer callback threw on this attempt. */
  callerCallbackThrew?: boolean;
}
import { parseRetryAfter, extractHeadersFromError, readHeader } from '../retry/retry-after.js';
import type { RetryAfterSource } from '../retry/retry-after.js';
import { KODAX_MAX_TOKENS } from '../constants.js';
import { getRunScopedConfig } from '../run-scoped-config.js';
import {
  cloneCapabilityProfile,
  NATIVE_PROVIDER_CAPABILITY_PROFILE,
} from './capability-profile.js';
import { DEFAULT_MAX_VIDEO_BYTES } from './video-serialization.js';
import {
  KODAX_STABLE_EFFORT_INTENTS,
  getReasoningCapability,
  normalizeReasoningRequest,
  resolveReasoningEffort,
} from '../reasoning.js';

function parseEnvInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

interface ResolvedV2ReasoningIntent {
  readonly disabled: boolean;
  readonly effort?: KodaXWireReasoningEffort;
  readonly requestedEffort?: KodaXWireReasoningEffort;
}

function shouldLowerAutoReasoningEffort(
  capability: KodaXReasoningProfile,
): boolean {
  switch (capability.reasoningPreset) {
    case 'zai-glm-5.3':
    case 'zai-glm-5.2':
    case 'deepseek-v4-flash-openai':
    case 'deepseek-v4-pro-openai':
    case 'deepseek-v4-openai':
    case 'deepseek-v4-anthropic':
    case 'qwen-hybrid-thinking':
      return true;
    default:
      break;
  }
  return capability.effortStrategy === 'provider-budget';
}

const RATE_LIMIT_MESSAGE = new RegExp([
  'rate.?limit', 'too many (?:requests|concurrent)', 'overload', 'overwhelmed', '(?<![a-z])busy(?![a-z])',
  '速率', '频率', '限流', '并发',
  // Status and provider codes must not be part of a longer id or number.
  '(?<![a-z0-9])(?:429|503|529|1302)(?![a-z0-9])',
].join('|'), 'i');

function nonRetryableCause(error: unknown): KodaXProviderError | undefined {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error) && seen.size < 16) {
    if (error instanceof KodaXProviderError && error.metadata?.retryable === false) return error;
    seen.add(error); error = 'cause' in error ? error.cause : undefined;
  }
  return undefined;
}
function abortError(): DOMException {
  return new DOMException('Request aborted', 'AbortError');
}

async function isProviderSdkError(error: Error, kind: 'APIUserAbortError' | 'APIConnectionError'): Promise<boolean> {
  const [anthropic, openai] = await Promise.allSettled([
    import('@anthropic-ai/sdk'),
    import('openai'),
  ]);
  return (
    (anthropic.status === 'fulfilled'
      && error instanceof anthropic.value[kind])
    || (openai.status === 'fulfilled'
      && error instanceof openai.value[kind])
  );
}

function waitForRetryDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (delayMs <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (timeout) clearTimeout(timeout);
      cleanup();
      reject(abortError());
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timeout = setTimeout(() => {
      cleanup();
      resolve();
    }, delayMs);
  });
}

function normalizeHttpStatus(value: unknown): number | undefined {
  const status = typeof value === 'number' && Number.isInteger(value)
    ? value
    : typeof value === 'string' && /^\d{3}$/.test(value)
      ? Number(value)
      : undefined;
  return status !== undefined && status >= 100 && status <= 599
    ? status
    : undefined;
}

function extractHttpStatus(error: unknown, depth = 0): number | undefined {
  if (!error || typeof error !== 'object' || depth > 4) {
    return undefined;
  }
  const record = error as Record<string, unknown>;
  return normalizeHttpStatus(record.status)
    ?? normalizeHttpStatus(record.statusCode)
    ?? normalizeHttpStatus(record.code)
    ?? extractHttpStatus(record.cause, depth + 1);
}

function hasTypedTimeout(error: unknown, depth = 0): boolean {
  if (!(error instanceof Error) || depth > 4) return false;
  return error.name === 'TimeoutError' || hasTypedTimeout(error.cause, depth + 1);
}

function extractErrorCode(error: unknown, depth = 0): string {
  if (!error || typeof error !== 'object' || depth > 4) {
    return '';
  }
  const record = error as Record<string, unknown>;
  if (typeof record.code === 'string') {
    return record.code;
  }
  if (typeof record.code === 'number' && Number.isSafeInteger(record.code)) return String(record.code);
  return extractErrorCode(record.cause, depth + 1) || extractErrorCode(record.error, depth + 1);
}

function extractDiagnosticString(
  error: unknown,
  fields: readonly string[],
  depth = 0,
): string | undefined {
  if (!error || typeof error !== 'object' || depth > 4) return undefined;
  const record = error as Record<string, unknown>;
  for (const field of fields) {
    const value = record[field];
    if (typeof value === 'string' && /^[\w.:-]{1,200}$/.test(value)) return value;
  }
  return extractDiagnosticString(record.cause, fields, depth + 1);
}

function extractRequestId(error: unknown): string | undefined {
  const direct = extractDiagnosticString(error, ['requestId', 'request_id']);
  if (direct !== undefined) return direct;
  const headers = extractHeadersFromError(error);
  const names = ['x-request-id', 'request-id', 'anthropic-request-id', 'cf-ray'];
  for (const name of names) {
    const value = headers instanceof Headers
      ? headers.get(name) ?? undefined
      : headers?.[name] ?? headers?.[name.replace(/\b\w/g, (char) => char.toUpperCase())];
    const candidate = Array.isArray(value) ? value[0] : value;
    if (typeof candidate === 'string' && /^[\w.:-]{1,200}$/.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message.toLowerCase();
  }
  if (error && typeof error === 'object') {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string') {
      return message.toLowerCase();
    }
  }
  return String(error).toLowerCase();
}

/**
 * FEATURE_130 (v0.7.36): structured payload fired through
 * `KodaXEvents.onRetryAfter` whenever a provider's `withRateLimit`
 * loop catches a 429 / 503 / 529 response and decides to wait. The
 * `source` field carries which retry-after header form (or fallback)
 * produced the wait duration so UI surfaces can show "provider asked
 * us to wait 45s" vs "no header, exp-backoff guess of 4s".
 */
export interface KodaXRetryAfterEvent {
  readonly provider: string;
  readonly waitMs: number;
  readonly reason: 'rate-limit' | 'overloaded';
  readonly source: RetryAfterSource;
  readonly attempt: number;
  readonly maxAttempts: number;
}

export type KodaXOnRetryAfterCallback = (event: KodaXRetryAfterEvent) => void;

export abstract class KodaXBaseProvider {
  private readonly scopedReasoningRejections = new Map<string, Set<string>>();
  usesScopedReasoningLearning(): boolean { return false; }
  /** Verified built-in provider identity when this instance is a custom alias pointing at an official endpoint. */
  getBaseProvider(): import('../types.js').KodaXBuiltinProviderName | undefined { return this.config.baseProvider; }
  protected getEffectiveProviderIdentity(): string { return this.config.baseProvider ?? this.name; }
  protected getReasoningApi(): string { return 'provider-operation'; }
  protected getCredentialCloudConnection(): import('../types.js').KodaXCloudConnection | undefined { return undefined; }
  getCredentialConnectionFingerprint(): string {
    return credentialConnectionFingerprint({ provider: this.name, api: this.getReasoningApi(), baseUrl: this.getBaseUrl(),
      authentication: this.config.authentication, oauth: this.config.oauth, cloud: this.getCredentialCloudConnection() });
  }
  /** Obtain only inside request authority; the returned digest never grants authority. */
  getReasoningLearningScope(model?: string): string | undefined {
    const credential = this.getRequestCredentialFingerprint();
    if (!credential) return undefined;
    return createHash('sha256').update(JSON.stringify([this.name, this.getReasoningApi(), this.getBaseUrl(), this.getWireModelId(model),
      this.getReasoningProfile(model), this.config.authentication, this.config.oauth, credential])).digest('hex');
  }
  protected getRequestCredentialFingerprint(): string | undefined {
    const identity = getScopedProviderReplayIdentity(this.name);
    if (identity) return credentialFingerprint(['trusted-registration', identity], requestIdentity());
    const envKey = this.config.apiKeyEnv ? requestEnvironment(this.config.apiKeyEnv) : undefined;
    const plain = resolveProviderCredential(this.name, this.config.credentialSource === 'broker' ? undefined : this.ambientApiKey(envKey));
    const credential = plain ?? getScopedCloudCredential(this.name);
    if (!credential) return undefined;
    return credentialFingerprint(credential, requestIdentity());
  }
  protected knownReasoningRejections(model: string, options?: KodaXProviderStreamOptions): readonly string[] {
    const scope = this.getReasoningLearningScope(model);
    if (!scope) return options?.rejectedReasoningEfforts ?? [];
    return [...(this.scopedReasoningRejections.get(scope) ?? []), ...(options?.resolveRejectedReasoningEfforts?.(scope) ?? options?.rejectedReasoningEfforts ?? [])];
  }
  protected rememberReasoningRejection(model: string, effort: string, options?: KodaXProviderStreamOptions): void {
    const cacheScope = this.getReasoningLearningScope(model);
    if (cacheScope) {
      const rejected = this.scopedReasoningRejections.get(cacheScope) ?? new Set<string>();
      rejected.add(effort); this.scopedReasoningRejections.set(cacheScope, rejected);
    }
    options?.onReasoningEffortRejected?.({ provider: this.name, model, effort, ...(cacheScope ? { cacheScope } : {}) });
  }
  protected async withRequestContext<T>(options: KodaXProviderStreamOptions | undefined, signal: AbortSignal | undefined,
    operation: (signal: AbortSignal | undefined) => Promise<T>): Promise<T> {
    if (options?.transport !== undefined && (!['sse', 'auto', 'websocket', 'websocket-cached'].includes(options.transport)
      || (options.transport !== 'sse' && this.getReasoningApi() !== 'openai-responses'))) throw new KodaXProviderError('Selected transport requires Responses.', this.name, { retryable: false });
    const signals = [signal, options?.signal, options?.transport && options.transport !== 'sse' ? options.webSocketLifetime : undefined]
      .filter((value): value is AbortSignal => value !== undefined);
    const combined = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    return withRequestExtensions(this.name, this.getWireModelId(options?.modelOverride), options,
      () => withProviderInvocationCredential(this, combined, operation), this.getCacheCapabilities(options?.modelOverride), resolvePromptCacheDisabled());
  }
  protected readonly requestObservationBoundary: 'physical_attempt' | 'provider_operation' = 'provider_operation';
  /** New wire protocols must not silently inherit legacy thinking-parameter negotiation. */
  protected readonly useLegacyReasoningFallback: boolean = true;
  abstract readonly name: string;
  abstract readonly supportsThinking: boolean;
  protected abstract readonly config: KodaXProviderConfig;
  private readonly activeLegacyRequestOverride = new AsyncLocalStorage<{
    readonly maxOutputTokensOverride?: number;
  }>();
  private pendingLegacyMaxOutputTokensOverride?: number;

  /**
   * @deprecated Pass `streamOptions.maxOutputTokensOverride` to `stream()` or
   * `complete()`. The setter remains a one-shot compatibility shim; concurrent
   * callers must use the request option. Once admitted, the request value is
   * async-context-local and cannot leak into sibling requests.
   */
  public setMaxOutputTokensOverride(value: number | undefined): void {
    this.pendingLegacyMaxOutputTokensOverride = value;
  }

  /**
   * Returns the max_tokens value the provider will currently use on its
   * next request. Precedence (highest to lowest):
   *   1. Request override, then deprecated one-shot override (compatibility only)
   *   2. Run-scoped config / `KODAX_MAX_OUTPUT_TOKENS` (explicit user intent)
   *   3. Active model descriptor's `maxOutputTokens` (FEATURE_098)
   *   4. Provider config default
   *   5. Global `KODAX_MAX_TOKENS` fallback
   * The result is capped by the model/provider outputTokenLimit when known.
   * Used by provider stream() paths and by the agent loop to decide
   * whether escalation is applicable (see `coding/src/agent.ts`).
   */
  public getEffectiveMaxOutputTokens(model?: string, requestOverride?: number): number {
    const descriptor = this.getModelDescriptor(model);
    const legacy = this.activeLegacyRequestOverride.getStore()?.maxOutputTokensOverride
      ?? this.pendingLegacyMaxOutputTokensOverride;
    const budget = [requestOverride, legacy, getRunScopedConfig()?.maxOutputTokens,
      parseEnvInt(process.env.KODAX_MAX_OUTPUT_TOKENS)].find(value =>
      typeof value === 'number' && Number.isFinite(value) && value > 0)
      ?? descriptor?.maxOutputTokens ?? this.config.maxOutputTokens ?? KODAX_MAX_TOKENS;
    const limit = descriptor?.outputTokenLimit ?? this.config.outputTokenLimit;
    return limit !== undefined && Number.isSafeInteger(limit) && limit > 0 ? Math.min(budget, limit) : budget;
  }

  /**
   * Hard cap on a single streaming request's wall-clock duration (ms).
   * Returns undefined when no cap is configured. Consumed by the
   * resilience layer to abort a doomed stream before the server-side
   * kill window fires; routed through `non_streaming_fallback`.
   *
   * Cascade (highest to lowest):
   *   1. Active model descriptor's `streamMaxDurationMs`
   *   2. Provider config default
   *   3. undefined (watchdog disabled)
   */
  public getStreamMaxDurationMs(model?: string): number | undefined {
    const descriptorValue = this.getModelDescriptor(model)?.streamMaxDurationMs;
    if (descriptorValue !== undefined) {
      return descriptorValue;
    }
    return this.config.streamMaxDurationMs;
  }

  /**
   * Optional per-provider hard request timeout (ms) configured on a custom
   * provider. Undefined when the provider uses KodaX's default (600_000ms).
   */
  public getRequestTimeoutMs(): number | undefined {
    return this.config.requestTimeoutMs;
  }

  /**
   * Resolves whether OpenAI-compat `reasoning_content` should echo back
   * on replayed assistant messages for the given model. Same cascade as
   * `getStreamMaxDurationMs`. Defaults to false when neither layer sets it.
   */
  public getEffectiveReplayReasoningContent(model?: string): boolean {
    const descriptorValue = this.getModelDescriptor(model)?.replayReasoningContent;
    if (descriptorValue !== undefined) {
      return descriptorValue;
    }
    return this.config.replayReasoningContent ?? false;
  }

  /**
   * Protocol-aware check for whether historical assistant `thinking` blocks
   * are actually serialized onto the wire for this provider/model.
   * OpenAI-compatible providers follow `getEffectiveReplayReasoningContent`;
   * Anthropic overrides this based on `supportsThinking`.
   */
  public replaysHistoricalThinking(model?: string): boolean {
    return this.getEffectiveReplayReasoningContent(model);
  }

  /**
   * Resolves whether Anthropic-style thinking signatures must verify
   * strictly (Anthropic proper only). Same cascade as
   * `getStreamMaxDurationMs`. Defaults to false (lenient) when neither
   * layer sets it — matches third-party Anthropic-compat behavior.
   */
  public getEffectiveStrictThinkingSignature(model?: string): boolean {
    const descriptorValue = this.getModelDescriptor(model)?.strictThinkingSignature;
    if (descriptorValue !== undefined) {
      return descriptorValue;
    }
    return this.config.strictThinkingSignature ?? false;
  }

  /** Provider-level switch used by serializers for compatibility placeholders. */
  public getProviderSupportsThinking(): boolean {
    return this.config.supportsThinking;
  }

  protected getEffectiveThinkingBudgetCap(model?: string): number | undefined {
    return this.getModelDescriptor(model)?.thinkingBudgetCap ?? this.config.thinkingBudgetCap;
  }

  abstract stream(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    reasoning?: boolean | KodaXReasoningRequest,
    streamOptions?: KodaXProviderStreamOptions,
    signal?: AbortSignal
  ): Promise<KodaXStreamResult>;

  /**
   * Whether this Provider lowers `streamOptions.ephemeralSuffix` onto the wire.
   * Runtime-registered Providers default to false so callers can fall back to a
   * request-only message copy instead of silently dropping managed context.
   */
  supportsEphemeralSuffix(): boolean {
    return false;
  }

  /**
   * Whether this Provider and model can safely consume run-scoped ephemeral
   * images without leaking them into external stateful session history or
   * silently dropping them on text-only models.
   */
  supportsEphemeralMedia(modelOverride?: string): boolean {
    const profile = this.getCapabilityProfile(modelOverride);
    return profile.multimodalSupport !== 'none' && profile.transport !== 'cli-bridge';
  }

  /** Whether this configured transport lowers `promptCacheKey` onto its wire. */
  usesPromptCacheAffinity(): boolean {
    return this.config.promptCacheAffinity === true;
  }

  supportsNonStreamingFallback(): boolean {
    return false;
  }

  async complete(
    _messages: KodaXMessage[],
    _tools: KodaXToolDefinition[],
    _system: string,
    _reasoning?: boolean | KodaXReasoningRequest,
    _streamOptions?: KodaXProviderStreamOptions,
    _signal?: AbortSignal,
  ): Promise<KodaXStreamResult> {
    throw new KodaXProviderError(
      `${this.name} does not support non-streaming fallback`,
      this.name,
      { failureCode: 'protocol_mismatch', stage: 'response_stream' },
    );
  }

  isConfigured(): boolean {
    const scopedAuthority = hasScopedProviderCredentialAuthority(this.name);
    if (scopedAuthority !== undefined) return scopedAuthority;
    if (this.config.credentialSource === 'broker') return false;
    const envKey = this.config.apiKeyEnv ? process.env[this.config.apiKeyEnv] : undefined;
    return resolveProviderCredential(
      this.name,
      this.ambientApiKey(envKey),
    ) !== undefined;
  }

  /**
   * FEATURE_216 v0.7.45 — Lightweight credential verification. Returns
   * a never-throws envelope with `ok` + categorized `error`. Concrete
   * compat base classes (`KodaXAnthropicCompatProvider`,
   * `KodaXOpenAICompatProvider`) override this to dispatch by the
   * `verifyStrategy` field. The default here returns `unsupported` so
   * Provider classes that don't extend a compat base — or future ones
   * yet to be wired — fail safely instead of throwing.
   *
   * Distinct from `isConfigured()`: that one is env-only (no network);
   * this one hits the wire (zero or ~7 tokens depending on strategy)
   * and verifies the key is actually accepted by the upstream.
   */
  async verifyCredential(_opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    model?: string;
  }): Promise<KodaXVerifyCredentialResult> {
    return {
      ok: false,
      error: 'unsupported',
      strategy: this.config.verifyStrategy ?? 'unsupported',
      durationMs: 0,
      approxTokensSpent: 0,
      message: `Provider class "${this.name}" does not implement verifyCredential()`,
    };
  }

  getModel(): string {
    return this.config.model;
  }

  getTierModel(tier: 'fast' | 'deep'): string | undefined {
    const raw = tier === 'fast' ? this.config.fastModel : this.config.deepModel;
    const trimmed = raw?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
  }

  getTierModels(): import('../model-tiers.js').KodaXProviderModelTierConfig | undefined {
    const fast = this.getTierModel('fast');
    const deep = this.getTierModel('deep');
    if (fast === undefined && deep === undefined) return undefined;
    return {
      ...(fast !== undefined ? { fast } : {}),
      ...(deep !== undefined ? { deep } : {}),
    };
  }

  getAvailableModels(): string[] {
    if (!this.config.models?.length) return [this.config.model];
    return [...new Set([this.config.model, ...this.config.models.map(m => m.id)])];
  }

  getModelDescriptor(modelId?: string): KodaXModelDescriptor | undefined {
    // Resolve undefined to the provider's default model so "the active
    // model" asks resolve to the same descriptor as an explicit id.
    const id = modelId ?? this.config.model;
    // Prefer the full descriptor from `models[]` when present — it carries
    // per-model contextWindow / maxOutputTokens / reasoning fields. This
    // applies EVEN when `id` is the default model: previously the default
    // model short-circuited to a bare `{ id }`, dropping any per-model
    // fields declared for it in `models[]`. That made
    // `getEffectiveContextWindow(defaultModel)` fall back to the
    // provider-level window even when `models[]` declared a larger one —
    // e.g. a custom provider whose default model is GLM-5.2 (1M ctx)
    // silently resolved to the 200K provider default and fired compaction
    // ~5x early.
    const fromList = this.config.models?.find(m => m.id === id);
    if (fromList) {
      const wireDescriptor = fromList.wireModel
        ? this.config.models?.find(m => m.id === fromList.wireModel)
        : undefined;
      return wireDescriptor
        ? { ...wireDescriptor, ...fromList }
        : fromList;
    }
    // No per-model descriptor — return a bare default-model marker so the
    // getEffective* cascade drops to the provider-level config; unknown
    // non-default ids resolve to undefined (same as before).
    if (id === this.config.model) return { id: this.config.model };
    return undefined;
  }

  protected getWireModelId(modelId?: string): string {
    const id = modelId ?? this.config.model;
    return this.getModelDescriptor(id)?.wireModel ?? id;
  }

  /** Exact model identifier serialized into native provider requests. */
  getWireModel(modelId?: string): string {
    return this.getWireModelId(modelId);
  }

  getBaseUrl(): string | undefined {
    return this.config.baseUrl;
  }
  getProtocol(): string | undefined {
    return undefined;
  }
  getToolCapabilities(model?: string): import('../types.js').KodaXToolCapabilities {
    return structuredClone(this.getModelDescriptor(model)?.toolCapabilities ?? this.config.toolCapabilities ?? {});
  }
  getCacheCapabilities(model?: string): import('../types.js').KodaXCacheCapabilities | undefined {
    const capabilities = this.getModelDescriptor(model)?.cacheCapabilities ?? this.config.cacheCapabilities;
    return capabilities ? structuredClone(capabilities) : undefined;
  }

  getApiKeyEnv(): string {
    return this.config.apiKeyEnv ?? '';
  }

  getCapabilityProfile(modelOverride?: string): KodaXProviderCapabilityProfile {
    const profile = cloneCapabilityProfile(
      this.config.capabilityProfile ?? NATIVE_PROVIDER_CAPABILITY_PROFILE,
    );
    const modality = this.getModelDescriptor(modelOverride)?.multimodalSupport;
    return modality === undefined ? profile : { ...profile, multimodalSupport: modality };
  }

  /**
   * Resolves whether native video input is explicitly enabled for the given model.
   * Per-model `videoInput` overrides provider-level `videoInput`. Legacy
   * `multimodalSupport: 'full'` never implicitly enables video input.
   */
  public supportsVideoInput(modelOverride?: string): boolean {
    const descriptorValue = this.getModelDescriptor(modelOverride)?.videoInput;
    if (descriptorValue !== undefined) {
      return descriptorValue;
    }
    return this.config.videoInput === true;
  }

  /**
   * Resolves the inline video size limit (bytes) for the given model.
   * Per-model `maxVideoBytes` overrides provider-level `maxVideoBytes`, falling back to 20 MiB.
   */
  public getMaxVideoBytes(modelOverride?: string): number {
    const descriptorValue = this.getModelDescriptor(modelOverride)?.maxVideoBytes;
    if (descriptorValue !== undefined) {
      return descriptorValue;
    }
    return this.config.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES;
  }

  getConfiguredReasoningCapability(modelOverride?: string): KodaXReasoningCapability {
    const descriptor = this.getModelDescriptor(modelOverride);
    if (descriptor?.reasoningCapability) {
      return descriptor.reasoningCapability;
    }
    return getReasoningCapability(this.config);
  }

  getReasoningCapability(modelOverride?: string): KodaXReasoningCapability {
    // Reasoning single-tracking (ADR-042): the disk-persisted
    // `providerReasoningOverrides` capability self-heal was retired (it was a
    // no-op once every provider carries a `reasoningProfile`, and real
    // effort rejections are now handled by the effort-drop self-heal in
    // `withRateLimit`). This is now a pure capability descriptor read.
    return this.getConfiguredReasoningCapability(modelOverride);
  }

  getReasoningProfile(modelOverride?: string): KodaXReasoningProfile | undefined {
    return this.getModelDescriptor(modelOverride)?.reasoningProfile
      ?? this.config.reasoningProfile;
  }

  protected shouldFallbackForReasoningError(
    error: unknown,
    ...terms: string[]
  ): boolean {
    // Let the outer effort-rejection path report and heal a named rejected value.
    if (classifyReasoningEffortRejection(error, undefined)) return false;
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    const normalizedTerms = terms.map(term => term.toLowerCase());
    const matchesSpecificTerm = normalizedTerms.some((term) => message.includes(term));
    const mentionsParameter =
      message.includes('parameter') ||
      matchesSpecificTerm;

    return (
      message.includes('unknown parameter') ||
      message.includes('invalid parameter') ||
      (message.includes('unsupported') && mentionsParameter)
    );
  }

  protected shouldFallbackForSpecificReasoningError(
    error: unknown,
    ...terms: string[]
  ): boolean {
    const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    const normalizedTerms = terms.map(term => term.toLowerCase());
    const matchesSpecificTerm = normalizedTerms.some((term) => message.includes(term));

    if (!matchesSpecificTerm) {
      return false;
    }

    return (
      message.includes('unknown parameter') ||
      message.includes('invalid parameter') ||
      message.includes('unsupported') ||
      message.includes('not supported') ||
      message.includes('not enabled') ||
      message.includes('unrecognized request argument') ||
      message.includes('not permitted') ||
      message.includes('must be >=')
    );
  }

  protected shouldFallbackForForcedToolChoiceError(error: unknown): boolean {
    const message = getErrorMessage(error);
    const mentionsToolChoice =
      message.includes('tool_choice') ||
      message.includes('tool choice') ||
      message.includes('toolchoice');
    const explicitToolChoiceRejection = mentionsToolChoice && (
      message.includes('unknown parameter') ||
      message.includes('invalid parameter') ||
      message.includes('unsupported') ||
      message.includes('does not support') ||
      message.includes('incompatible')
    );
    if (explicitToolChoiceRejection) {
      return true;
    }

    return this.isServerError(error);
  }

  /**
   * Wrap caller options via a forwarding Proxy over an empty mutable target
   * (avoiding JS Proxy invariants on `Object.freeze(options)` while still
   * preserving prototype getters, `#private` accessors, `in` checks, live
   * listener lookup/unsubscription, and `this === options` binding). Marks
   * `emittedVisibleDelta` before invoking non-empty visible output callbacks
   * and tags any callback exception so it never triggers retries, capability
   * learning, or credential recovery.
   */
  protected trackDeliveredCallbacks(
    options: KodaXProviderStreamOptions | undefined,
    retryState: ProviderRequestRetryState,
  ): KodaXProviderStreamOptions | undefined {
    if (!options) return undefined;
    const visibleKeys = new Set<PropertyKey>([
      'onTextDelta',
      'onThinkingDelta',
      'onThinkingEnd',
      'onToolInputDelta',
    ]);
    const trackedKeys = new Set<PropertyKey>([
      'onTextDelta',
      'onThinkingDelta',
      'onThinkingEnd',
      'onToolInputDelta',
      'onHeartbeat',
      'onReasoningResolved',
      'onReasoningEffortRejected',
      'onProviderStreamEvent',
      'onRequestPrepared',
    ]);
    return new Proxy({} as KodaXProviderStreamOptions, {
      get(_target, prop) {
        const value: unknown = Reflect.get(options, prop, options);
        if (typeof value !== 'function' || !trackedKeys.has(prop)) return value;
        const visibleDelivery = visibleKeys.has(prop);
        const listener = value as (this: KodaXProviderStreamOptions, ...args: unknown[]) => unknown;
        return (...args: unknown[]): unknown => {
          if (visibleDelivery) {
            const payload = prop === 'onToolInputDelta' ? args[1] : args[0];
            if (typeof payload === 'string' && payload.length > 0) retryState.emittedVisibleDelta = true;
          }
          try {
            return listener.apply(options, args);
          } catch (error) {
            retryState.callerCallbackThrew = true;
            markCallerCallbackError(error);
            throw error;
          }
        };
      },
      has(_target, prop) {
        return Reflect.has(options, prop);
      },
    });
  }

  /**
   * Fallback for `tool_choice: 'none'` (wrap-up turns).
   * Backends (vLLM, SGLang, llama.cpp, Ollama, DashScope, relays) vary widely in
   * 400/422 error phrasing when rejecting `tool_choice: 'none'`. Under default retries
   * (`singleAttempt: false`), drop `tool_choice` and retry once on any non-overflow,
   * non-auth/rate-limit 400/422 or server error. Under `singleAttempt: true`
   * (`budget.maxProviderAttempts`), restrict the one-time compatibility retry to
   * explicit `tool_choice` rejection messages so unrelated 400/422 and 5xx errors
   * respect the physical attempt ceiling.
   */
  protected isExplicitToolChoiceRejection(error: unknown): boolean {
    const message = getErrorMessage(error);
    return (
      message.includes('tool_choice')
      || message.includes('tool choice')
      || message.includes('toolchoice')
      || message.includes('auto-tool-choice')
      || message.includes('tool_call_parser')
    );
  }

  protected shouldFallbackForToolChoiceNoneError(error: unknown, singleAttempt = false): boolean {
    if (this.isContextOverflowError(error)) return false;
    if (
      this.isRateLimitError(error)
      || this.providerErrorMetadata(error).upstreamCode === 'rate_limit_exceeded'
    ) {
      return false;
    }
    const status = extractHttpStatus(error);
    if (status === 401 || status === 403 || status === 429) return false;
    if (this.isExplicitToolChoiceRejection(error)) {
      return true;
    }
    if (singleAttempt) return false;
    if (status === 400 || status === 422) {
      return true;
    }
    return this.isServerError(error);
  }

  protected isServerError(error: unknown): boolean {
    const status = extractHttpStatus(error);
    if (status !== undefined && status >= 500 && status <= 599) {
      return true;
    }

    const message = getErrorMessage(error);
    return (
      message.includes('internal server error') ||
      message.includes('server error')
    );
  }

  protected getReasoningFallbackChain(
    capability: KodaXReasoningCapability,
  ): KodaXReasoningCapability[] {
    switch (capability) {
      case 'native-budget':
        return ['native-budget', 'native-toggle', 'none'];
      case 'native-effort':
        return ['native-effort', 'none'];
      case 'native-adaptive':
        // Adaptive is the only on-mode for Opus 4.7+; budget/toggle both
        // 400. Fall straight to no-thinking rather than retrying a shape
        // the model already rejects.
        return ['native-adaptive', 'none'];
      case 'native-toggle':
        return ['native-toggle', 'none'];
      case 'none':
      case 'prompt-only':
      case 'unknown':
      default:
        return ['none'];
    }
  }

  /**
   * 获取模型的上下文窗口大小
   *
   * Backwards-compatible no-arg form: resolves against the provider's
   * default model descriptor. New call sites that know the active
   * model should use `getEffectiveContextWindow(model)` directly.
   * @returns 上下文窗口大小 (tokens)
   */
  getContextWindow(): number {
    return this.getEffectiveContextWindow();
  }

  /**
   * Resolves the context window for a specific model.
   * Precedence (highest to lowest):
   *   1. Active model descriptor's `contextWindow` (FEATURE_098)
   *   2. Provider config default
   *   3. 200_000 fallback
   * The user-level `compaction.contextWindow` is layered on top of
   * this at the call site, so it remains the highest-priority manual
   * override.
   */
  getEffectiveContextWindow(model?: string): number {
    const descriptorWindow = this.getModelDescriptor(model)?.contextWindow;
    if (descriptorWindow !== undefined) {
      return descriptorWindow;
    }
    return this.config.contextWindow ?? 200_000;
  }

  /** The environment's key, else the key the process owner stored for this connection. */
  private ambientApiKey(environmentValue: string | undefined): string | undefined {
    return ambientProviderKey(this.name, environmentValue, () => this.getCredentialConnectionFingerprint());
  }

  protected getApiKey(): string {
    const envKey = this.config.apiKeyEnv ? requestEnvironment(this.config.apiKeyEnv) : undefined;
    const key = resolveProviderCredential(this.name, this.config.credentialSource === 'broker' ? undefined : this.ambientApiKey(envKey));
    if (!key) {
      throw Object.assign(new Error(this.config.apiKeyEnv
        ? `${this.config.apiKeyEnv} not set`
        : `No API key configured for provider "${this.name}"`), { code: 'credential_unavailable' });
    }
    return key;
  }

  protected shouldLogStreamDiagnostics(): boolean {
    return Boolean(process.env.KODAX_DEBUG_STREAM);
  }

  protected logStreamDiagnostic(...args: unknown[]): void {
    if (this.shouldLogStreamDiagnostics()) {
      console.error(...args);
    }
  }

  protected normalizeReasoning(
    reasoning?: boolean | KodaXReasoningRequest,
  ): KodaXNormalizedReasoningRequest {
    return normalizeReasoningRequest(reasoning);
  }

  protected validateExplicitReasoningEffort(
    reasoning: KodaXNormalizedReasoningRequest,
    modelOverride?: string,
  ): void {
    if (reasoning.effortSource !== 'explicit') {
      return;
    }
    const effort = reasoning.effort;
    if (!effort || effort === 'auto') {
      return;
    }

    const isStableIntent = KODAX_STABLE_EFFORT_INTENTS.includes(
      effort as (typeof KODAX_STABLE_EFFORT_INTENTS)[number],
    );
    const capability = this.getReasoningProfile(modelOverride);
    if (!capability) {
      if (effort === 'none') {
        return;
      }
      if (isStableIntent) {
        return;
      }
      const modelLabel = modelOverride ? `/${modelOverride}` : '';
      throw new KodaXProviderError(
        `${this.name}${modelLabel} does not advertise provider-specific reasoning effort "${effort}". Supported stable efforts: ${KODAX_STABLE_EFFORT_INTENTS.join(', ')}.`,
        this.name,
        { failureCode: 'request_build_failed', stage: 'request_build' },
      );
    }
    if (capability.localRejectEfforts?.includes(effort)) {
      const modelLabel = modelOverride ? `/${modelOverride}` : '';
      throw new KodaXProviderError(
        `${this.name}${modelLabel} does not support reasoning effort "${effort}".`,
        this.name,
        { failureCode: 'request_build_failed', stage: 'request_build' },
      );
    }
    if (effort === 'none' || capability.disabledEfforts?.includes(effort)) {
      return;
    }
    if (capability.allowCustomEffort) {
      return;
    }
    const supported = capability.supportedEfforts?.map((preset) => preset.value) ?? [];
    const aliasedEffort = capability.effortAliases?.[effort] ?? effort;
    if (
      supported.includes(effort) ||
      supported.includes(aliasedEffort) ||
      (supported.length === 0 && isStableIntent)
    ) {
      return;
    }

    const modelLabel = modelOverride ? `/${modelOverride}` : '';
    const supportedLabel = supported.length > 0
      ? supported.join(', ')
      : KODAX_STABLE_EFFORT_INTENTS.join(', ');
    throw new KodaXProviderError(
      `${this.name}${modelLabel} does not support reasoning effort "${effort}". Supported efforts: ${supportedLabel}.`,
      this.name,
      { failureCode: 'request_build_failed', stage: 'request_build' },
    );
  }

  protected resolveReasoningProfileIntent(
    reasoning: KodaXNormalizedReasoningRequest,
    capability: KodaXReasoningProfile,
    modelOverride?: string,
  ): ResolvedV2ReasoningIntent {
    const requestedEffort = reasoning.effort;
    if (requestedEffort && capability.localRejectEfforts?.includes(requestedEffort)) {
      // Hard-reject ONLY an explicit caller request for an effort this model
      // cannot do (e.g. asking to disable thinking on an always-on model like
      // kimi-k2.7-code / minimax-m2-always). Mirrors the explicit-only policy
      // in `validateExplicitReasoningEffort`. An IMPLICIT/default 'none' —
      // produced by `normalizeReasoningRequest(undefined)` when the caller
      // passes no reasoning at all (effortSource 'omitted'/non-explicit) — must
      // NOT crash the request: an always-on model simply falls back to its
      // `defaultEffort` and thinks. Without this, every caller that omits
      // reasoning (e.g. the eval harness) throws against these models.
      if (reasoning.effortSource === 'explicit') {
        const modelLabel = modelOverride ? `/${modelOverride}` : '';
        throw new KodaXProviderError(
          `${this.name}${modelLabel} does not support reasoning effort "${requestedEffort}".`,
          this.name,
          { failureCode: 'request_build_failed', stage: 'request_build' },
        );
      }
      if (capability.defaultEffort) {
        return {
          disabled: false,
          effort: capability.defaultEffort,
          requestedEffort,
        };
      }
    }

    if (
      !reasoning.enabled ||
      requestedEffort === 'none' ||
      (requestedEffort !== undefined && capability.disabledEfforts?.includes(requestedEffort))
    ) {
      return { disabled: true, requestedEffort };
    }

    if (!requestedEffort || requestedEffort === 'auto') {
      if (shouldLowerAutoReasoningEffort(capability)) {
        const resolved = resolveReasoningEffort({
          capability,
          explicitEffort: requestedEffort ?? 'auto',
        }).effectiveEffort;
        if (
          resolved === 'none' ||
          (resolved !== undefined && capability.disabledEfforts?.includes(resolved))
        ) {
          return {
            disabled: true,
            effort: resolved,
            requestedEffort,
          };
        }
        return {
          disabled: false,
          effort: resolved,
          requestedEffort,
        };
      }
      return { disabled: false, requestedEffort };
    }

    return {
      disabled: false,
      effort: capability.effortAliases?.[requestedEffort] ?? requestedEffort,
      requestedEffort,
    };
  }

  /**
   * Called when ECONNRESET/EPIPE is detected, indicating a stale keep-alive
   * socket.  Subclasses should override to rebuild their HTTP client with a
   * fresh connection pool so the next retry uses a new TCP connection.
   */
  protected onStaleConnection(): void {
    // Base implementation is a no-op; subclasses override when they hold
    // a pooled HTTP client (e.g. Anthropic SDK, OpenAI SDK).
  }

  protected isRateLimitError(error: unknown): boolean {
    if (!(error instanceof Error)) return false;
    const status = extractHttpStatus(error);
    if (status === 429) return true;
    if (status !== undefined && status >= 400 && status < 500) return false;
    // FEATURE_130 (v0.7.36): overload wording and 503/529 also enter the retry
    // path; classifyRateLimitReason labels them `reason="overloaded"`. Patterns
    // are bounded so words like "generate", "output limit" or a request id that
    // contains 503 do not turn a permanent error into a retried rate limit.
    return RATE_LIMIT_MESSAGE.test(error.message);
  }

  /**
   * FEATURE_130: classify a rate-limit error as either a 429-style
   * "rate-limit" or a 503/529-style "overloaded" condition. The
   * distinction matters for UI: "rate-limit" usually surfaces a
   * provider-supplied retry-after window; "overloaded" tends to fall
   * through to exponential backoff with no header. Both flow through
   * the same retry path; this only labels the event.
   */
  protected classifyRateLimitReason(error: unknown): 'rate-limit' | 'overloaded' {
    const s = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
    if (
      s.includes('overload')
      || s.includes('overwhelmed')
      || s.includes('503')
      || s.includes('529')
      || s.includes('busy')
    ) {
      return 'overloaded';
    }
    return 'rate-limit';
  }

  /**
   * Extract Retry-After delay from error headers (429/529 responses).
   * Returns milliseconds, or undefined when no usable header is present.
   *
   * FEATURE_130 (v0.7.36): now delegates to the shared `parseRetryAfter`
   * helper so all built-in provider adapters get 4-form coverage without each
   * adapter rolling its own parser. The 4 forms supported are:
   *   - `Retry-After: <integer-seconds>`
   *   - `Retry-After: <HTTP-date>`
   *   - `retry-after-ms: <milliseconds>` (Anthropic extension)
   *   - exponential-backoff fallback (returned via `withRateLimit`,
   *     not through this helper — it is `undefined` here when no
   *     header is present, which the caller then resolves to backoff)
   */
  protected extractRetryAfterMs(error: unknown): number | undefined {
    const headers = extractHeadersFromError(error);
    if (!headers) return undefined;
    // Use a fixed attempt of 0 so the helper only returns a header
    // result; the backoff path is composed by the caller below.
    const result = parseRetryAfter(headers, { attempt: 0, withJitter: false });
    return result.type === 'header' ? result.waitMs : undefined;
  }

  private providerErrorMetadata(error: unknown): KodaXProviderErrorMetadata {
    const httpStatus = extractHttpStatus(error);
    const upstreamCode = extractErrorCode(error);
    const requestId = extractRequestId(error);
    const retryAfterMs = this.extractRetryAfterMs(error);
    return {
      stage: 'transport',
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(upstreamCode !== '' && /^[\w.:-]{1,200}$/.test(upstreamCode)
        ? { upstreamCode }
        : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(error instanceof KodaXProviderError ? error.metadata : {}),
    };
  }

  /**
   * Detect "prompt too long / context window exceeded" errors and compute
   * a reduced max_tokens for retry.  Returns undefined if not a context
   * overflow error.
   */
  protected parseContextOverflow(error: unknown): number | undefined {
    const facts = parseContextOverflowFacts(getErrorMessage(error));
    if (facts.inputTokensKind !== 'exact' || facts.inputTokens === undefined
      || facts.contextWindow === undefined) return undefined;
    const available = facts.contextWindow - facts.inputTokens - 1000;
    return available >= 3000 ? available : undefined;
  }

  protected isContextOverflowError(error: unknown): boolean {
    if (error instanceof KodaXContextOverflowError) return true;
    if (extractHttpStatus(error) === 429) return false;
    return isContextOverflowMessage(getErrorMessage(error))
      || this.providerErrorMetadata(error).upstreamCode === 'context_length_exceeded';
  }

  protected async withRateLimit<T>(
    fn: (retryState: ProviderRequestRetryState) => Promise<T>,
    signal?: AbortSignal,
    retries = 3,
    onRateLimit?: (attempt: number, maxRetries: number, delayMs: number) => void,
    onRetryAfter?: KodaXOnRetryAfterCallback,
    reasoningGuard?: ReasoningRejectionGuard,
  ): Promise<T> {
    let effortRetried = false;
    const legacyMaxOutputTokensOverride = this.pendingLegacyMaxOutputTokensOverride;
    this.pendingLegacyMaxOutputTokensOverride = undefined;
    const invokeRetryObserver = <TArgs extends unknown[]>(
      cb: ((...args: TArgs) => void) | undefined,
      ...args: TArgs
    ): void => {
      if (!cb) return;
      try {
        cb(...args);
      } catch (callbackErr) {
        markCallerCallbackError(callbackErr);
        throw callbackErr;
      }
    };
    const retryState: ProviderRequestRetryState = {
      ...(legacyMaxOutputTokensOverride === undefined
        ? {}
        : { maxOutputTokensOverride: legacyMaxOutputTokensOverride }),
      suppressReasoningEffort: false,
      ...(reasoningGuard && hasRememberedToolConstraintRejection(this.name, reasoningGuard.model, reasoningGuard.sessionId)
        ? { disablePreferredToolConstraints: true } : {}),
    };
    for (let i = 0; i < retries; i++) {
      retryState.emittedVisibleDelta = false;
      retryState.callerCallbackThrew = false;
      try {
        return await this.activeLegacyRequestOverride.run(
          retryState.maxOutputTokensOverride === undefined
            ? {}
            : { maxOutputTokensOverride: retryState.maxOutputTokensOverride },
          () => observeProviderAttempt(this.name, reasoningGuard?.model ?? this.getModel(), () => fn(retryState), this.requestObservationBoundary === 'physical_attempt'),
        );
      } catch (e) {
        const terminal = nonRetryableCause(e);
        if (terminal) throw terminal;
        if (retryState.callerCallbackThrew || isCallerCallbackError(e)) throw e;
        if (e instanceof KodaXContextOverflowError) throw e;
        // Once visible deltas have been delivered to the caller, disable all
        // opaque in-provider retries while preserving standard error classification
        // (AbortError, TimeoutError, KodaXRateLimitError, etc.).
        const canRetryAttempt = !retryState.emittedVisibleDelta && i < retries - 1;
        const headers = extractHeadersFromError(e);
        const shouldRetry = readHeader(headers, 'x-should-retry');
        const quotaError = isProviderQuotaError(e);
        if (!quotaError && shouldRetry === 'false' && this.isContextOverflowError(e)) {
          // No transport retry: preserve the capacity identity so the runtime
          // can recover with a smaller request instead of stopping on a wrapper.
          throw new KodaXContextOverflowError(
            parseContextOverflowFacts(getErrorMessage(e)), this.name,
            { ...this.providerErrorMetadata(e), retryable: false },
          );
        }
        if (quotaError || shouldRetry === 'false'
          || (e instanceof KodaXProviderError && e.metadata?.retryable === false)) {
          throw new KodaXProviderError(`${this.name} API error: ${e instanceof Error ? e.message : getErrorMessage(e)}`, this.name, {
            ...this.providerErrorMetadata(e), retryable: false,
          });
        }
        const status = extractHttpStatus(e);
        if (reasoningGuard && !retryState.disablePreferredToolConstraints
          && reasoningGuard.tools?.some(tool => tool.strict === 'prefer' || tool.grammar?.mode === 'prefer')
          && isToolConstraintRejection(status, getErrorMessage(e))) {
          rememberToolConstraintRejection(this.name, reasoningGuard.model, reasoningGuard.sessionId);
          if (canRetryAttempt) {
            retryState.disablePreferredToolConstraints = true;
            continue;
          }
        }
        if (canRetryAttempt && e instanceof KodaXProviderError && e.metadata?.retryable === true
          && /schema_enforcement_failed/i.test(e.message)) {
          continue;
        }
        if (status === 408 || status === 409 || (status !== undefined && status >= 500)
          || (status !== 429 && shouldRetry === 'true' && !this.isContextOverflowError(e))) {
          if (!canRetryAttempt) {
            throw new KodaXProviderError(e instanceof Error ? e.message : String(e), this.name, this.providerErrorMetadata(e));
          }
          const decision = parseRetryAfter(headers, { attempt: i, baseBackoffMs: 500 });
          if (status !== undefined && status >= 500) invokeRetryObserver(onRetryAfter, {
            provider: this.name, ...decision, reason: 'overloaded', attempt: i + 1, maxAttempts: retries,
          });
          invokeRetryObserver(onRateLimit, i + 1, retries, decision.waitMs);
          await waitForRetryDelay(decision.waitMs, signal);
          continue;
        }
        // SDK retries are disabled for chat requests: retain connection recovery
        // here so singleAttempt and the physical-attempt budget apply uniformly.
        // Host deadlines bypass SDK loading and retain their existing recovery path.
        if (!signal?.aborted && canRetryAttempt && e instanceof Error && !hasTypedTimeout(e)
          && (isProviderConnectionFailure(e) || await isProviderSdkError(e, 'APIConnectionError'))) {
          this.onStaleConnection();
          await waitForRetryDelay(parseRetryAfter({}, { attempt: i, baseBackoffMs: 500 }).waitMs, signal);
          continue;
        }
        // Context window overflow: compute reduced max_tokens and retry once
        if (canRetryAttempt && this.isContextOverflowError(e) && retryState.maxOutputTokensOverride === undefined) {
          const reduced = this.parseContextOverflow(e);
          const currentLimit = retryState.maxOutputTokensLimit;
          if (reduced && (currentLimit === undefined || reduced < currentLimit)) {
            retryState.maxOutputTokensOverride = reduced;
            invokeRetryObserver(onRateLimit, i + 1, retries, 0);
            continue; // Retry immediately with reduced max_tokens
          }
        }

        if (this.isContextOverflowError(e)) {
          throw new KodaXContextOverflowError(
            parseContextOverflowFacts(getErrorMessage(e)), this.name, this.providerErrorMetadata(e),
          );
        }

        if (this.isRateLimitError(e)) {
          // Last retry exhausted — throw. Append the provider's own error detail
          // (quota code, reset time — e.g. GLM's [1308] 5-hour-window message) so
          // users see WHY they were limited instead of only generic guidance.
          if (!canRetryAttempt) {
            const detail = getErrorMessage(e).trim();
            const suffix = detail ? `\n${detail}` : '';
            const metadata = this.providerErrorMetadata(e);
            const prefix = i === 0
              ? 'API rate limit exceeded. Please wait and try again later.'
              : `API rate limit exceeded after ${i} ${i === 1 ? 'retry' : 'retries'}. Please wait and try again later.`;
            throw new KodaXRateLimitError(
              `${prefix}${suffix}`,
              metadata.retryAfterMs ?? 60000,
              metadata,
            );
          }

          // FEATURE_130 (v0.7.36): centralized retry-after parsing through
          // `parseRetryAfter` — covers `Retry-After: <seconds>` /
          // `Retry-After: <HTTP-date>` / `retry-after-ms: <ms>` /
          // exponential-backoff fallback. The legacy 500*2^i backoff was
          // identical to base=500ms in the helper, so the wait math is
          // unchanged when there is no header present.
          const headers = extractHeadersFromError(e) ?? {};
          const retryDecision = parseRetryAfter(headers, {
            attempt: i,
            baseBackoffMs: 500,
            maxBackoffMs: 32_000,
            withJitter: true,
          });
          const delay = retryDecision.waitMs;
          const reason = this.classifyRateLimitReason(e);
          // Structured event for the FEATURE_130 UI countdown / cost
          // tracker. Fired BEFORE the sleep so the spinner can render
          // the wait duration in real time.
          invokeRetryObserver(onRetryAfter, {
            provider: this.name,
            waitMs: delay,
            reason,
            source: retryDecision.source,
            attempt: i + 1,
            maxAttempts: retries,
          });
          if (onRateLimit) {
            invokeRetryObserver(onRateLimit, i + 1, retries, delay);
          } else if (!onRetryAfter) {
            // Only log to console when neither the legacy nor the
            // structured callback is wired — UI surfaces handle it
            // when at least one is set.
            console.log(`[Rate Limit] Retrying in ${delay / 1000}s (${i + 1}/${retries})...`);
          }

          if (signal?.aborted) {
            throw abortError();
          }

          await waitForRetryDelay(delay, signal);

          if (signal?.aborted) {
            throw abortError();
          }

          continue;
        }
        // Passive capability learning: a HARD reasoning-effort rejection is
        // ground truth that this provider/model doesn't support the rung.
        // Signal it (so the REPL narrows the ladder + switches to a safe
        // effort) AND self-heal THIS turn: flip the suppress flag and retry
        // once with the effort param dropped, so the request still completes
        // and the user never has to re-send their query.
        if (canRetryAttempt && this.useLegacyReasoningFallback && reasoningGuard && !effortRetried) {
          const rejection = classifyReasoningEffortRejection(e, reasoningGuard.effort);
          if (rejection) {
            try {
              reasoningGuard.onRejected?.({
                provider: this.name,
                model: reasoningGuard.model,
                effort: rejection.rejectedEffort,
              });
            } catch (callbackErr) {
              markCallerCallbackError(callbackErr);
              throw callbackErr;
            }
            retryState.suppressReasoningEffort = true;
            effortRetried = true;
            continue; // transparent retry without the rejected effort
          }
        }
        // A second effort rejection after we already dropped the param is not
        // expected; fall through to the typed error so the caller sees it.
        if (reasoningGuard && effortRetried) {
          const rejection = classifyReasoningEffortRejection(e, reasoningGuard.effort);
          if (rejection) {
            throw new KodaXReasoningEffortRejectedError(
              `${this.name} rejected reasoning effort "${rejection.rejectedEffort}" even after dropping it.`,
              this.name,
              rejection.rejectedEffort,
              reasoningGuard.model,
            );
          }
        }
        // Non-rate-limit errors
        if (e instanceof Error) {
          // Preserve typed deadlines for recovery even when the message has no timeout wording.
          if (e.name === 'TimeoutError') throw e;
          if (
            signal?.aborted &&
            (e.name === 'AbortError' || (await isProviderSdkError(e, 'APIUserAbortError')))
          ) {
            if (e.name === 'AbortError') {
              throw e;
            }
            throw new DOMException(e.message || 'Request aborted', 'AbortError');
          }

          // ECONNRESET / EPIPE: stale keep-alive socket.
          // Flag the provider so subclasses can rebuild the client with
          // a fresh connection pool on the next request.
          const errorCode = extractErrorCode(e);
          if (errorCode === 'ECONNRESET' || errorCode === 'EPIPE') {
            this.onStaleConnection();
          }

          if (e instanceof KodaXProviderError) throw e;

          // Preserve nested timeout classification without copying private response bodies.
          if (hasTypedTimeout(e)) {
            throw inheritRejectedImage(e, new KodaXNetworkError(`${this.name} API error: ${e.message}`, true));
          }

          throw inheritRejectedImage(e, new KodaXProviderError(
            `${this.name} API error: ${e.message}`,
            this.name,
            this.providerErrorMetadata(e),
          ));
        }
        throw e;
      }
    }
    throw new KodaXError('Unexpected end of withRateLimit');
  }
}
