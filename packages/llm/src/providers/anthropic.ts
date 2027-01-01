import { classifyReasoningEffortRejection } from './reasoning-effort-rejection.js';
import { prepareAnthropicNativeHistory, restoreAnthropicNativeHistory } from './anthropic-native-history.js';
import { cacheWritePartition } from './cache-usage.js';
import { replayableReasoning, withoutReplayArtifacts } from './reasoning-replay.js';
import { applyAnthropicThinkingOptions, hasThinkingBinding, THINKING_BINDING_BETA } from './anthropic-thinking-options.js';
import { withCacheWritePartition } from './request-extensions.js';
import { recordRejectedImage } from './rejected-image.js';
import { requestEnvironment, hasRequestEnvironment, prepareProviderPayload, observePreparedProviderPayload, requestExtensionFetch, providerStreamEvent } from './request-extensions.js';
import { anthropicTools, rememberToolConstraintRejection, withoutPreferredToolConstraints } from './tool-constraints.js';
import { anthropicToolNames } from './anthropic-tool-names.js';
import { createHash } from 'node:crypto';
import { connectionAuthFetch } from './connection-auth.js';
import { observeProviderFetch, observeProviderStreamUsage } from '../provider-request-observation.js';
/**
 * KodaX Anthropic Compatible Provider
 *
 * 支持 Anthropic API 格式的 Provider 基类
 */

import type Anthropic from '@anthropic-ai/sdk';
import { KodaXBaseProvider } from './base.js';
import { parseToolInputWithSalvageTracked } from './tool-input-parser.js';
import { isCleanStop } from '../stop-reason.js';
import { isCallerCallbackError, KodaXProviderError } from '../errors.js';
import {
  KodaXContentBlock,
  KodaXAssistantBlock,
  KodaXInputTransformation,
  KodaXGenerationSource,
  KodaXNormalizedReasoningRequest,
  KodaXProviderConfig,
  KodaXReasoningProfile,
  KodaXMessage,
  KodaXToolDefinition,
  KodaXProviderStreamOptions,
  KodaXReasoningRequest,
  KodaXReasoningResolution,
  KodaXStreamResult,
  KodaXTextBlock,
  KodaXTokenUsage,
  KodaXToolUseBlock,
  KodaXThinkingBlock,
  KodaXRedactedThinkingBlock,
  KodaXVerifyCredentialResult,
} from '../types.js';
import { runVerifyCredential, type VerifyPrimitiveRunner } from './verify-credential.js';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER } from '../constants.js';
import {
  clampThinkingBudget,
  effortToThinkingDepth,
  resolveThinkingBudget,
} from '../reasoning.js';
import {
  insertCacheBoundary,
  isCacheBoundary,
  lowerCacheBoundaries,
} from '../cache-control.js';
import {
  prepareImageBlock,
  UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER,
} from './image-serialization.js';
import {
  prepareVideoBlock,
  UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER,
} from './video-serialization.js';
import { isOfficialAnthropicRoute } from './builtin-base-provider.js';
import { resolvePromptCacheDisabled } from '../run-scoped-config.js';
import {
  hasProviderCredentialContext,
  getScopedProviderCredential,
  withProviderRequestCredential,
} from '../provider-credential-context.js';

const KODAX_ANTHROPIC_COMPAT_USER_AGENT = 'KodaX';
const KODAX_ANTHROPIC_EFFORT_BETA_HEADER = 'effort-2025-11-24';

function inputTransformations(value: unknown): KodaXInputTransformation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 1000).flatMap(entry => isRecord(entry)
    && ['type', 'path', 'reason'].every(key => typeof entry[key] === 'string' && entry[key].length <= 256)
    ? [{ type: entry.type as string, path: entry.path as string, reason: entry.reason as string }] : []);
}

export async function createAnthropicSdkClient(
  options: ConstructorParameters<typeof Anthropic>[0],
): Promise<Anthropic> {
  const { default: AnthropicSdk } = await import('@anthropic-ai/sdk');
  return new AnthropicSdk({
    ...options,
    timeout: options?.timeout ?? SDK_DEFAULT_TIMEOUT_MS,
    fetch: observeProviderFetch(options?.fetch ?? requestExtensionFetch(globalThis.fetch)),
  });
}

// Every request already gets the SDK's 10-minute default. Setting it on the client explicitly stops the
// SDK from refusing, before any network call, a non-streaming request whose max_tokens implies more
// than 10 minutes (about 21,333 tokens). That refusal broke the rejection diagnostic (Issue 449).
const SDK_DEFAULT_TIMEOUT_MS = 10 * 60_000;

interface AnthropicRequestOptions {
  readonly signal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly timeout?: number;
}

interface AnthropicVideoBlockParam {
  readonly type: 'video';
  readonly source: {
    readonly type: 'base64';
    readonly media_type: string;
    readonly data: string;
  };
}

function appendAnthropicEphemeralSuffix(
  messages: Anthropic.Messages.MessageParam[],
  suffix: string | undefined,
): Anthropic.Messages.MessageParam[] {
  if (suffix === undefined || suffix.length === 0) return messages;
  const block: Anthropic.Messages.TextBlockParam = { type: 'text', text: suffix };
  const last = messages.at(-1);
  if (last?.role !== 'user') {
    return [...messages, { role: 'user', content: [block] }];
  }
  const content = typeof last.content === 'string'
    ? [{ type: 'text' as const, text: last.content }, block]
    : [...last.content, block];
  return [...messages.slice(0, -1), { ...last, content }];
}

function getAnthropicCompatDefaultHeaders(
  config: KodaXProviderConfig,
): Record<string, string> | undefined {
  return config.userAgentMode === 'sdk'
    ? undefined
    : { 'User-Agent': KODAX_ANTHROPIC_COMPAT_USER_AGENT };
}

type AnthropicUsageLike = {
  cache_creation?: { ephemeral_5m_input_tokens?: number | null; ephemeral_1h_input_tokens?: number | null } | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
} | null | undefined;

function normalizeAnthropicUsage(
  usage: AnthropicUsageLike,
  previous?: KodaXTokenUsage,
): KodaXTokenUsage | undefined {
  if (!usage) {
    return previous;
  }

  const hasInputTokens = typeof usage.input_tokens === 'number';
  const hasCachedWriteTokens = typeof usage.cache_creation_input_tokens === 'number';
  const hasCachedReadTokens = typeof usage.cache_read_input_tokens === 'number';
  const hasInputUsage = hasInputTokens || hasCachedWriteTokens || hasCachedReadTokens;
  const inputTokens = hasInputTokens ? usage.input_tokens! : 0;
  const cachedWriteTokens = hasInputUsage
    ? hasCachedWriteTokens ? usage.cache_creation_input_tokens! : undefined
    : previous?.cachedWriteTokens;
  const cachedReadTokens = hasInputUsage
    ? hasCachedReadTokens ? usage.cache_read_input_tokens! : undefined
    : previous?.cachedReadTokens;
  const outputTokens =
    typeof usage.output_tokens === 'number'
      ? usage.output_tokens
      : previous?.outputTokens ?? 0;
  const totalInputTokens = hasInputUsage
    ? inputTokens + (cachedWriteTokens ?? 0) + (cachedReadTokens ?? 0)
    : previous?.inputTokens ?? 0;

  if (
    [totalInputTokens, outputTokens, cachedWriteTokens, cachedReadTokens]
      .some((value) => value !== undefined && (!Number.isFinite(value) || value < 0))
  ) {
    return undefined;
  }

  const byTtl = usage.cache_creation ? cacheWritePartition(cachedWriteTokens, { '5m': usage.cache_creation.ephemeral_5m_input_tokens, '1h': usage.cache_creation.ephemeral_1h_input_tokens })
    : hasInputUsage ? undefined : previous?.cachedWriteTokensByTtl;
  return withCacheWritePartition({
    inputTokens: totalInputTokens,
    outputTokens,
    totalTokens: totalInputTokens + outputTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
    ...(byTtl ? { cachedWriteTokensByTtl: byTtl } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function selectAnthropicOutputEffort(
  reasoning: KodaXNormalizedReasoningRequest,
): string | undefined {
  if (!reasoning.enabled || reasoning.effort === 'auto' || reasoning.effort === 'none') {
    return undefined;
  }
  return reasoning.effort;
}

function applyAnthropicOutputEffort(
  params: Anthropic.Messages.MessageCreateParams,
  reasoning: KodaXNormalizedReasoningRequest,
): void {
  const effort = selectAnthropicOutputEffort(reasoning);
  if (!effort) {
    return;
  }
  const rawParams = params as unknown as Record<string, unknown>;
  const existing = rawParams.output_config;
  rawParams.output_config = {
    ...(isRecord(existing) ? existing : {}),
    effort,
  };
}

function setAnthropicOutputEffort(
  params: Anthropic.Messages.MessageCreateParams,
  effort: string | undefined,
): void {
  if (!effort) {
    return;
  }
  const rawParams = params as unknown as Record<string, unknown>;
  const existing = rawParams.output_config;
  rawParams.output_config = {
    ...(isRecord(existing) ? existing : {}),
    effort,
  };
}

function hasAnthropicOutputEffort(
  params: Anthropic.Messages.MessageCreateParams,
): boolean {
  const rawParams = params as unknown as Record<string, unknown>;
  const outputConfig = rawParams.output_config;
  return isRecord(outputConfig) && typeof outputConfig.effort === 'string';
}

export abstract class KodaXAnthropicCompatProvider extends KodaXBaseProvider {
  override usesScopedReasoningLearning(): boolean { return true; }
  protected override getReasoningApi(): string { return 'anthropic-messages'; }
  private controlEffort(params: Anthropic.Messages.MessageCreateParams): string | undefined {
    const raw = params as unknown as Record<string, unknown>;
    const thinking = raw.thinking as { type?: string; effort?: string } | undefined;
    const output = raw.output_config as { effort?: string } | undefined;
    if (this.isNativeHistoryModel(params.model)) {
      if (thinking?.type === 'disabled') return 'none';
      let active = output?.effort, pending: string | undefined, newInput = false;
      for (const message of params.messages as unknown as Record<string, unknown>[]) {
        if (message.role === 'assistant') newInput = false;
        if (message.role === 'user' && (typeof message.content === 'string' || (Array.isArray(message.content)
          && message.content.some(block => isRecord(block) && block.type !== 'tool_result')))) {
          newInput = true; active = pending ?? active; pending = undefined;
        }
        if (message.role === 'system' && isRecord(message.output_config) && typeof message.output_config.effort === 'string') {
          if (newInput) active = message.output_config.effort; else pending = message.output_config.effort;
        }
      }
      return active;
    }
    return typeof raw.reasoning_effort === 'string' ? raw.reasoning_effort : output?.effort ?? thinking?.effort
      ?? (thinking?.type === 'disabled' ? 'none' : undefined);
  }
  private skipRejectedControl(params: Anthropic.Messages.MessageCreateParams, model: string, options?: KodaXProviderStreamOptions): boolean {
    if (!params.thinking && !hasAnthropicOutputEffort(params) && !('reasoning_effort' in params)) return false;
    const rejected = this.knownReasoningRejections(model, options);
    const effort = this.controlEffort(params);
    return rejected.includes('*') || (effort !== undefined && rejected.includes(effort));
  }
  private learnRejectedControl(error: unknown, params: Anthropic.Messages.MessageCreateParams | undefined, model: string, options?: KodaXProviderStreamOptions): ReturnType<typeof classifyReasoningEffortRejection> {
    if (!params || (!params.thinking && !hasAnthropicOutputEffort(params) && !('reasoning_effort' in params))) return null;
    const rejection = classifyReasoningEffortRejection(error, this.controlEffort(params));
    if (!rejection) return null;
    this.rememberReasoningRejection(model, rejection.parameterRejected ? '*' : rejection.rejectedEffort, options);
    return rejection;
  }
  getGenerationSource(model?: string): KodaXGenerationSource {
    const fingerprint = this.getRequestCredentialFingerprint();
    return { provider: this.name, api: 'anthropic-messages', model: this.getWireModelId(model), baseUrl: this.getBaseUrl(),
      ...(fingerprint ? { credentialScope: fingerprint } : this.config.credentialSource === 'broker' ? { credentialScope: 'unavailable' } : {}) };
  }
  /** Unknown legacy provenance keeps its existing signature policy; known foreign opaque content never replays. */
  canReplayReasoning(block: KodaXThinkingBlock | KodaXRedactedThinkingBlock, model?: string): boolean {
    const origin = block.source ?? (block.type === 'thinking' ? block.responsesReasoning?.source : undefined);
    const target = this.getGenerationSource(model);
    if ((origin && (origin.provider !== target.provider || origin.api !== target.api
      || origin.model !== target.model || origin.baseUrl !== target.baseUrl || origin.credentialScope !== target.credentialScope))
      || (block.type === 'thinking' && block.openaiReasoning !== undefined)) return false;
    return !this.getEffectiveStrictThinkingSignature(model)
      || (block.type === 'thinking' ? Boolean(block.signature) : origin !== undefined);
  }
  /**
   * Wire form of replayed thinking: as generated for its own source, unsigned on lenient
   * targets, otherwise dropped. Never text — models imitate reasoning they see as replies (Issue 441).
   */
  replayThinking(block: KodaXThinkingBlock, model?: string): { type: 'thinking'; thinking: string; signature: string } | undefined {
    const strict = this.getEffectiveStrictThinkingSignature(model);
    if (this.canReplayReasoning(block, model)) {
      return { type: 'thinking', thinking: strict ? block.thinking : replayableReasoning(block.thinking), signature: block.signature ?? '' };
    }
    if (!block.thinking || strict) return undefined;
    return { type: 'thinking', thinking: replayableReasoning(block.thinking), signature: '' };
  }
  /**
   * A lenient thinking-mode tool turn left without thinking gets an empty block.
   * DeepSeek rejects an in-loop tool turn without one, and the old '...' text was imitated.
   */
  missingToolTurnThinking(content: readonly { readonly type?: unknown }[], model?: string): { type: 'thinking'; thinking: ''; signature: '' } | undefined {
    const needed = this.config.supportsThinking && !this.getEffectiveStrictThinkingSignature(model)
      && content.some(b => b.type === 'tool_use') && !content.some(b => b.type === 'thinking' || b.type === 'redacted_thinking');
    return needed ? { type: 'thinking', thinking: '', signature: '' } : undefined;
  }
  protected readonly requestObservationBoundary = 'physical_attempt' as const;
  abstract override readonly name: string;
  readonly supportsThinking = true;
  protected abstract override readonly config: KodaXProviderConfig;

  public override replaysHistoricalThinking(_model?: string): boolean {
    return this.config.supportsThinking;
  }
  private _client?: Anthropic;
  private _clientPromise?: Promise<Anthropic>;

  /**
   * The SDK client is built lazily on first use. Constructing it requires the
   * API key (`getApiKey()` throws when the env var is unset), so deferring it
   * lets callers construct a provider and read static metadata (context
   * window, model descriptors) without a key. This also keeps key-less unit
   * tests (which mock the actual LLM calls) from failing at construction time.
   */
  private clientCredentialFingerprint?: string;
  protected async getClient(): Promise<Anthropic> {
    if (hasProviderCredentialContext() || hasRequestEnvironment()) return this.buildClient();
    const fingerprint = JSON.stringify([this.getRequestCredentialFingerprint(), this.getCredentialConnectionFingerprint()]);
    if (this.clientCredentialFingerprint !== undefined && this.clientCredentialFingerprint !== fingerprint) {
      this._client = undefined; this._clientPromise = undefined;
    }
    if (this._client) return this._client;
    this.clientCredentialFingerprint = fingerprint;
    const clientPromise = this._clientPromise ??= Promise.resolve(this.buildClient());
    try {
      const client = await clientPromise;
      if (this._clientPromise === clientPromise) {
        this._client = client;
        this._clientPromise = undefined;
      }
      return client;
    } catch (error) {
      if (this._clientPromise === clientPromise) {
        this._clientPromise = undefined;
      }
      throw error;
    }
  }

  // Lets subclasses / tests inject a client without going through buildClient
  // (and so without requiring an API key).
  protected set client(client: Anthropic) {
    this._client = client;
    this._clientPromise = undefined;
    this.clientCredentialFingerprint = undefined;
  }

  override getBaseUrl(): string { return this.config.baseUrl ?? requestEnvironment('ANTHROPIC_BASE_URL') ?? 'https://api.anthropic.com'; }
  override getProtocol(): string { return 'anthropic'; }

  protected isOfficialAnthropic(): boolean {
    return isOfficialAnthropicRoute({
      name: this.name,
      protocol: 'anthropic',
      baseProvider: this.config.baseProvider,
      oauth: this.config.oauth,
      baseUrl: this.getBaseUrl(),
    });
  }

  override supportsVideoInput(modelOverride?: string): boolean {
    if (this.isOfficialAnthropic()) {
      return false;
    }
    return super.supportsVideoInput(modelOverride);
  }

  protected buildClient(): Anthropic | Promise<Anthropic> {
    const defaultHeaders = getAnthropicCompatDefaultHeaders(this.config);
    const key = this.getApiKey();
    const fetch = connectionAuthFetch(this.config, key, 'anthropic');
    return createAnthropicSdkClient({
      apiKey: this.config.authentication === 'bearer' ? null : key,
      // An undefined authToken makes the SDK read ANTHROPIC_AUTH_TOKEN and send
      // it as a Bearer header next to the provider key. Gateways then reject
      // the request with 401, and an inherited Anthropic token leaks to them.
      authToken: this.config.authentication === 'bearer' ? key : null,
      baseURL: this.getBaseUrl(),
      ...(this.config.requestTimeoutMs !== undefined ? { timeout: this.config.requestTimeoutMs } : {}),
      // Some Anthropic-compatible gateways block the SDK's default
      // "Anthropic/JS ..." user agent even when the request is otherwise valid.
      ...(defaultHeaders ? { defaultHeaders } : {}),
      ...(fetch ? { fetch, logLevel: 'off' } : {}),
    });
  }

  protected override onStaleConnection(): void {
    // Drop the memoized client so the next call rebuilds it, discarding the
    // stale keep-alive socket pool.
    this._client = undefined;
  }

  private buildMessageCreateOptions(
    params: Anthropic.Messages.MessageCreateParams,
    model: string,
    signal?: AbortSignal,
    requestTimeoutMs?: number,
  ): AnthropicRequestOptions {
    const capability = this.getReasoningProfile(model);
    const betas = [...(capability?.requiresEffortBetaHeader && hasAnthropicOutputEffort(params) ? [KODAX_ANTHROPIC_EFFORT_BETA_HEADER] : []),
      ...(hasThinkingBinding(params) ? [THINKING_BINDING_BETA] : []),
      ...(this.isNativeHistoryModel(model) ? ['inline-tools-2026-09-15', 'mid-conversation-output-config-2026-07-01'] : [])];
    const headers = betas.length ? { 'anthropic-beta': betas.join(',') } : undefined;
    const timeout = requestTimeoutMs ?? this.config.requestTimeoutMs;
    return {
      ...(signal ? { signal } : {}),
      ...(headers ? { headers } : {}),
      ...(timeout !== undefined ? { timeout } : {}),
    };
  }

  private isNativeHistoryModel(model?: string): boolean {
    return this.getEffectiveProviderIdentity() === 'anthropic' && /^claude-(?:(?:opus|sonnet)-5-[56]|haiku-5-5|fable-5-2)(?:-|$)/.test(model ?? this.config.model);
  }

  // Like localRejectEfforts in base.ts: only an explicit 'none' may fail on an always-thinking model;
  // a legacy 'false' falls back to adaptive thinking instead of breaking sidecar callers.
  private nativeThinkingMode(model: string, reasoning: KodaXNormalizedReasoningRequest, options?: KodaXProviderStreamOptions): NonNullable<KodaXProviderStreamOptions['thinkingMode']> {
    if (options?.thinkingMode !== undefined) return options.thinkingMode;
    if (reasoning.enabled || reasoning.effortSource === 'omitted') return 'adaptive';
    return reasoning.effortSource === 'explicit' || model.startsWith('claude-haiku-') ? 'disabled' : 'adaptive';
  }

  private nativeDefaultEffort(model: string): string {
    return this.getReasoningProfile(model)?.defaultEffort ?? 'medium';
  }

  private nativeHistoryInput(messages: KodaXMessage[], model: string, reasoning: KodaXNormalizedReasoningRequest, options?: KodaXProviderStreamOptions) {
    const native = this.isNativeHistoryModel(model);
    const source = this.getGenerationSource(model);
    let restored = native ? restoreAnthropicNativeHistory(messages, source) : undefined;
    const effort = reasoning.effort === 'auto' || reasoning.effortSource === 'omitted' || reasoning.effort === 'none'
      ? this.nativeDefaultEffort(model) : reasoning.effort;
    const mode = this.nativeThinkingMode(model, reasoning, options);
    const resetLineage = !!restored && (restored.requested.thinkingMode !== mode
      || (mode !== 'adaptive' && restored.requested.effort !== effort));
    const tail = restored ? messages.slice(restored.start) : messages;
    // Reasoning outside the native lineage is not replayed.
    const input = native ? tail.map(message => ({ ...message,
      content: typeof message.content === 'string' ? message.content
        : message.content.filter(block => block.type !== 'thinking' && block.type !== 'redacted_thinking'),
    })) : messages;
    return { native, source, restored, input, resetLineage };
  }

  private applyNativeControls(params: Anthropic.Messages.MessageCreateParams, model: string, reasoning: KodaXNormalizedReasoningRequest, options?: KodaXProviderStreamOptions, suppressEffort = false): void {
    if (!this.isNativeHistoryModel(model)) {
      if (options?.thinkingMode !== undefined) throw new KodaXProviderError('Thinking mode requires a native Claude 5.5, 5.6, or Fable 5.2 model.', this.name, { retryable: false });
      return;
    }
    const mode = this.nativeThinkingMode(model, reasoning, options);
    const disabled = mode === 'disabled';
    const effort = reasoning.effort === 'auto' || reasoning.effortSource === 'omitted' || reasoning.effort === 'none'
      ? this.nativeDefaultEffort(model) : reasoning.effort;
    if (disabled && !model.startsWith('claude-haiku-')) throw new KodaXProviderError('This Claude model requires adaptive thinking; effort none is unsupported.', this.name, { retryable: false });
    if (!['adaptive', 'between_tools', 'disabled'].includes(mode) || (mode === 'between_tools' && !model.startsWith('claude-sonnet-'))) {
      throw new KodaXProviderError('Unsupported native Claude thinking mode.', this.name, { retryable: false });
    }
    if (mode !== 'adaptive' && (!['low', 'medium', 'high'].includes(effort) || options?.thinkingDisplay !== undefined)) {
      throw new KodaXProviderError('This thinking mode requires effort high or below and no display/binding controls.', this.name, { retryable: false });
    }
    if (!model.startsWith('claude-haiku-') && params.tool_choice && params.tool_choice.type !== 'auto' && params.tool_choice.type !== 'none') {
      throw new KodaXProviderError('This Claude model does not support forced tool choice.', this.name, { retryable: false });
    }
    params.thinking = { type: mode } as Anthropic.Messages.ThinkingConfigParam;
    const rejected = this.knownReasoningRejections(model, options);
    if (suppressEffort || rejected.includes('*')) setAnthropicOutputEffort(params, undefined);
    else setAnthropicOutputEffort(params, effort);
    if (rejected.includes('*')) {
      if (mode !== 'adaptive') throw new KodaXProviderError('The requested thinking mode was rejected; refusing to enable thinking silently.', this.name, { retryable: false });
      delete params.thinking; // Native adaptive is also the documented default when omitted.
    }
    delete params.temperature; delete params.top_p; delete params.top_k;
    const last = [...params.messages].filter(message => message.role !== ('system' as string)).at(-1);
    if (last?.role === 'assistant') throw new KodaXProviderError('This Claude model does not support assistant prefill.', this.name, { retryable: false });
  }

  private validateNativePayload(params: Anthropic.Messages.MessageCreateParams): void {
    if (params.temperature !== undefined || params.top_p !== undefined || params.top_k !== undefined) {
      throw new KodaXProviderError('This Claude model does not accept sampling controls.', this.name, { retryable: false, failureCode: 'request_build_failed' });
    }
    if ([...params.messages].filter(message => message.role !== ('system' as string)).at(-1)?.role === 'assistant') {
      throw new KodaXProviderError('This Claude model does not support assistant prefill.', this.name, { retryable: false, failureCode: 'request_build_failed' });
    }
  }

  private applyReasoningProfile(
    params: Anthropic.Messages.MessageCreateParams,
    capability: KodaXReasoningProfile,
    reasoning: KodaXNormalizedReasoningRequest,
    model: string,
    maxOutputTokens: number,
    suppressReasoningEffort: boolean,
  ): void {
    // Passive-learning self-heal retry: drop reasoning params after an effort
    // rejection so the retried turn completes on the provider default.
    if (suppressReasoningEffort) {
      return;
    }
    this.validateExplicitReasoningEffort(reasoning, model);
    const intent = this.resolveReasoningProfileIntent(reasoning, capability, model);
    const preset = capability.reasoningPreset;
    const rawParams = params as unknown as Record<string, unknown>;

    // "Always-thinks" coding models (kimi-for-coding / kimi-k2.7-code,
    // MiniMax-M2.7): the effort LEVEL is prompt-only, but the server only emits
    // reasoning when thinking is explicitly enabled on the wire. Send the enable
    // param — without it the model returns no reasoning_content and the user
    // sees no thinking. v0.7.57 regression: these were `native-budget` and DID
    // send `thinking:{type:'enabled'}` before the reasoning single-track
    // migration (ADR-042); the new prompt-only profile dropped it. none/minimal
    // are localRejected, so these presets never disable.
    if (preset === 'kimi-k2.7-code' || preset === 'minimax-m2-always') {
      params.thinking = { type: 'enabled' } as Anthropic.Messages.ThinkingConfigParam;
      // Kimi rejects specific tool choice with its required thinking mode.
      // Keep the tool schema and thinking; avoid a known-bad first request.
      if (preset === 'kimi-k2.7-code') delete params.tool_choice;
      return;
    }

    if (preset === 'kimi-k3.1') {
      // Match the official Kimi client: explicitly enable thinking and send
      // effort through output_config, without the legacy nested thinking.effort.
      params.thinking = { type: 'enabled' } as Anthropic.Messages.ThinkingConfigParam;
      setAnthropicOutputEffort(params, intent.effort ?? capability.defaultEffort);
      return;
    }

    if (preset === 'kimi-k3') {
      const useModelDefault =
        reasoning.effortSource === 'omitted' && reasoning.effort === 'none';
      if (intent.disabled && !useModelDefault) {
        params.thinking = { type: 'disabled' } as Anthropic.Messages.ThinkingConfigParam;
        return;
      }
      params.thinking = {
        type: 'enabled',
        effort: useModelDefault
          ? capability.defaultEffort ?? 'max'
          : intent.effort ?? capability.defaultEffort ?? 'max',
      } as unknown as Anthropic.Messages.ThinkingConfigParam;
      return;
    }

    if (
      preset === 'none' ||
      capability.effortStrategy === 'none' ||
      capability.effortStrategy === 'prompt-only'
    ) {
      return;
    }

    if (intent.disabled) {
      if (preset === 'zai-glm-5.3') {
        params.thinking = {
          type: 'adaptive',
        } as Anthropic.Messages.ThinkingConfigParam;
        setAnthropicOutputEffort(params, 'low');
        return;
      }
      if (
        capability.supportsDisabledThinking === true ||
        preset === 'zai-glm-5.2' ||
        preset === 'zai-glm-toggle' ||
        preset === 'deepseek-v4-anthropic' ||
        preset === 'deepseek-toggle' ||
        preset === 'kimi-hybrid-toggle' ||
        preset === 'minimax-m3' ||
        preset === 'mimo-v2.5-toggle' ||
        capability.thinkingStrategy === 'provider-toggle'
      ) {
        params.thinking = {
          type: 'disabled',
        } as Anthropic.Messages.ThinkingConfigParam;
      }
      return;
    }

    if (preset === 'zai-glm-5.2') {
      params.thinking = {
        type: 'enabled',
      } as Anthropic.Messages.ThinkingConfigParam;
      if (intent.effort) {
        rawParams.reasoning_effort = intent.effort;
      }
      return;
    }

    if (preset === 'zai-glm-5.3') {
      params.thinking = {
        type: 'adaptive',
      } as Anthropic.Messages.ThinkingConfigParam;
      setAnthropicOutputEffort(params, intent.effort);
      return;
    }

    if (preset === 'deepseek-v4-anthropic') {
      params.thinking = {
        // Ark V4.1 requires adaptive thinking for output_config.effort;
        // direct DeepSeek and the existing V4 routes retain enabled.
        type: capability.thinkingStrategy === 'anthropic-adaptive' ? 'adaptive' : 'enabled',
      } as Anthropic.Messages.ThinkingConfigParam;
      setAnthropicOutputEffort(params, intent.effort);
      return;
    }

    if (preset === 'minimax-m3') {
      params.thinking = {
        type: 'adaptive',
      } as Anthropic.Messages.ThinkingConfigParam;
      return;
    }

    if (
      preset === 'zai-glm-toggle' ||
      preset === 'deepseek-toggle' ||
      preset === 'kimi-hybrid-toggle' ||
      preset === 'mimo-v2.5-toggle' ||
      capability.effortStrategy === 'provider-toggle'
    ) {
      params.thinking = {
        type: 'enabled',
      } as Anthropic.Messages.ThinkingConfigParam;
      return;
    }

    if (capability.effortStrategy === 'anthropic-reasoning-effort') {
      // Non-Claude anthropic-compat endpoints (zhipu/deepseek style) enable thinking
      // via {type:'enabled'} + a top-level reasoning_effort — NOT Claude's adaptive +
      // output_config.effort. This is the friendly `reasoning:{efforts}` wire shape on
      // anthropic-compat (B1), mirroring the built-in zai-glm-5.2 preset. Disable is
      // handled by the provider-toggle intent.disabled block above (thinkingStrategy
      // stays 'provider-toggle').
      params.thinking = { type: 'enabled' } as Anthropic.Messages.ThinkingConfigParam;
      if (intent.effort) {
        rawParams.reasoning_effort = intent.effort;
      }
      return;
    }

    if (
      capability.effortStrategy === 'anthropic-output-effort' ||
      capability.thinkingStrategy === 'anthropic-adaptive'
    ) {
      params.thinking = {
        type: 'adaptive',
      } as Anthropic.Messages.ThinkingConfigParam;
      setAnthropicOutputEffort(params, intent.effort);
      return;
    }

    if (
      capability.effortStrategy === 'provider-budget' ||
      capability.thinkingStrategy === 'anthropic-budget'
    ) {
      const budget = this.resolveReasoningProfileBudget(
        capability,
        intent.effort,
        reasoning,
        model,
        maxOutputTokens,
      );
      params.thinking = {
        type: 'enabled',
        budget_tokens: budget,
      };
    }
  }

  private resolveReasoningProfileBudget(
    capability: KodaXReasoningProfile,
    effort: string | undefined,
    reasoning: KodaXNormalizedReasoningRequest,
    model: string,
    maxOutputTokens: number,
  ): number {
    const budgetFromEffort = effort ? capability.budgetByEffort?.[effort] : undefined;
    const requestedBudget = budgetFromEffort ?? resolveThinkingBudget(
      this.config,
      effortToThinkingDepth(reasoning.effort),
      reasoning.taskType,
    );
    const cap = this.getEffectiveThinkingBudgetCap(model);
    const cappedBudget = cap !== undefined
      ? Math.min(requestedBudget, cap)
      : requestedBudget;
    return clampThinkingBudget(cappedBudget, maxOutputTokens);
  }

  /**
   * FEATURE_216 v0.7.45 — Lightweight credential verification.
   * Dispatches by `this.config.verifyStrategy`:
   *   - `count-tokens` (default for Anthropic protocol): 0-token
   *     `messages.countTokens()` — empirically reliable across 5/5
   *     Anthropic-compat providers tested (anthropic / zhipu-coding /
   *     kimi-code / minimax-coding / ark-coding).
   *   - `models-list`: 0-token `models.list()` — supported by Anthropic
   *     SDK 0.80+; not used by any Anthropic built-in but available
   *     for custom providers that explicitly opt-in.
   *   - `minimal-message`: ~7-token `messages.create({max_tokens:1})`
   *     fallback for Anthropic-compat providers whose `count_tokens`
   *     endpoint returns 404 (mimo / mimo-coding empirically).
   */
  override async verifyCredential(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    model?: string;
  }): Promise<KodaXVerifyCredentialResult> {
    const model = this.getWireModelId(opts?.model ?? this.config.model);
    const runners: VerifyPrimitiveRunner[] = [
      {
        strategy: 'count-tokens',
        approxTokensSpent: 0,
        run: (signal) => withProviderRequestCredential(
          this,
          'utility',
          signal,
          async (requestSignal) => {
            const client = await this.getClient();
            await client.messages.countTokens(
              { model, messages: [{ role: 'user', content: 'hi' }] },
              { signal: requestSignal },
            );
          },
        ),
      },
      {
        strategy: 'models-list',
        approxTokensSpent: 0,
        run: (signal) => withProviderRequestCredential(
          this,
          'utility',
          signal,
          async (requestSignal) => {
            const client = await this.getClient();
            await client.models.list({}, { signal: requestSignal });
          },
        ),
      },
      {
        strategy: 'minimal-message',
        approxTokensSpent: 7,
        run: (signal) => withProviderRequestCredential(
          this,
          'utility',
          signal,
          async (requestSignal) => {
            const client = await this.getClient();
            await client.messages.create(
              {
                model,
                max_tokens: 1,
                messages: [{ role: 'user', content: 'hi' }],
              },
              { signal: requestSignal },
            );
          },
        ),
      },
    ];
    return runVerifyCredential({
      strategy: this.config.verifyStrategy ?? 'count-tokens',
      runners,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      providerName: this.getEffectiveProviderIdentity(),
    });
  }

  /**
   * FEATURE_116 (v0.7.37) — Wrap a string `system` prompt as a single
   * cacheable text block. v1 treats the entire system prompt as one cache
   * prefix (implicit boundary at the end). When upstream callers later
   * emit `KodaXContentBlock[]` with explicit `cache-boundary` markers
   * (Phase 1.4+), this helper switches to lowering those markers via
   * `lowerCacheBoundaries(blocks, 'attach')`.
   *
   * Escape hatch: setting `KODAX_DISABLE_PROMPT_CACHE=1` returns the
   * original string unchanged so prompt caching can be disabled at
   * runtime without redeploying.
   */
  /**
   * Run-scoped (concurrency-safe) config wins over the global env, in BOTH
   * directions: an SDK caller that explicitly sets `disablePromptCache: false`
   * re-enables caching even when `KODAX_DISABLE_PROMPT_CACHE=1` is set at
   * startup (e.g. bridged from `config.json`). A plain `||` would let the env
   * win in that re-enable case, breaking the documented SDK > env precedence.
   */
  protected applyCacheControlToSystem(
    systemText: string,
  ): string | Anthropic.Messages.TextBlockParam[] {
    if (!systemText.trim()) return systemText;
    if (resolvePromptCacheDisabled()) return systemText;
    const blocks = insertCacheBoundary(
      [{ type: 'text', text: systemText }],
      'system',
    );
    // After lowering, no boundary marker remains — the cache_control
    // attribute now lives on the wrapping text block. Cast the lowered
    // shape to the Anthropic SDK's TextBlockParam union.
    return lowerCacheBoundaries(blocks, 'attach') as Anthropic.Messages.TextBlockParam[];
  }

  /**
   * FEATURE_116 (v0.7.37) — Mark the last tool definition as the cache
   * suffix for the tools array. The Anthropic API caches the entire
   * prefix up to and including the marked tool, so this is equivalent
   * to "all tool defs are cacheable".
   *
   * Returns a new array; never mutates input.
   */
  protected applyCacheControlToTools(
    tools: KodaXToolDefinition[],
    model?: string,
  ): Anthropic.Messages.Tool[] {
    const lowered = anthropicTools(tools, this.getToolCapabilities(model), this.name);
    if (tools.length === 0) return lowered;
    if (resolvePromptCacheDisabled()) {
      return lowered;
    }
    const out: Anthropic.Messages.Tool[] = lowered;
    const last = out[out.length - 1]!;
    out[out.length - 1] = {
      ...last,
      cache_control: { type: 'ephemeral' },
    } as Anthropic.Messages.Tool;
    return out;
  }

  /**
   * FEATURE_116 follow-up — Place an incremental cache breakpoint on the
   * conversation history (Anthropic breakpoint 3). The system prompt and
   * tools already carry breakpoints 1 & 2 (applyCacheControlToSystem /
   * applyCacheControlToTools); without a message-level breakpoint the whole
   * growing transcript is re-billed as uncached input every turn.
   *
   * Strategy: mark the LAST content block of the latest `user` message.
   * Anthropic writes the whole prefix through that breakpoint. On the next
   * request its lookback can match the previous turn's write even though the
   * breakpoint has advanced to the new current turn. This also lets a
   * single-call run seed the cache for the next run. Total
   * breakpoints stay at 3 (≤ Anthropic's limit of 4).
   *
   * Only anthropic-compat providers reach this path; OpenAI/ACP strip cache
   * markers and rely on upstream automatic prefix caching. Escape hatch:
   * `KODAX_DISABLE_PROMPT_CACHE=1` returns the array untouched.
   *
   * Returns a new array; never mutates input.
   */
  protected applyCacheControlToMessages(
    messages: Anthropic.Messages.MessageParam[],
    maxMessageIndex?: number,
  ): Anthropic.Messages.MessageParam[] {
    if (messages.length === 0) return messages;
    if (resolvePromptCacheDisabled()) return messages;

    const upperBound = maxMessageIndex === undefined
      ? messages.length - 1
      : Math.min(messages.length - 1, Math.floor(maxMessageIndex));
    if (upperBound < 0) return messages;

    let targetIdx = -1;
    for (let i = upperBound; i >= 0; i--) {
      if (messages[i]!.role === 'user') {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) return messages;

    const target = messages[targetIdx]!;
    if (typeof target.content === 'string') {
      if (target.content.length === 0) return messages;
      const out = messages.slice();
      out[targetIdx] = {
        ...target,
        content: [{
          type: 'text',
          text: target.content,
          cache_control: { type: 'ephemeral' as const },
        }],
      };
      return out;
    }
    if (target.content.length === 0) {
      return messages;
    }

    const blocks = target.content;
    let markIdx = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const candidate = blocks[i] as unknown as { type?: string };
      if (candidate?.type !== 'video') {
        markIdx = i;
        break;
      }
    }
    if (markIdx === -1) {
      return messages;
    }
    const marked = {
      ...blocks[markIdx]!,
      cache_control: { type: 'ephemeral' as const },
    } as Anthropic.Messages.ContentBlockParam;
    const newContent = [
      ...blocks.slice(0, markIdx),
      marked,
      ...blocks.slice(markIdx + 1),
    ];

    const out = messages.slice();
    out[targetIdx] = { ...target, content: newContent };
    return out;
  }

  private hasCleanBreakpointSplit(
    prefix: readonly KodaXMessage[],
    tail: readonly KodaXMessage[],
  ): boolean {
    const firstTail = tail[0];
    if (!firstTail) return true;
    if (firstTail.role === 'user' && Array.isArray(firstTail.content)
      && firstTail.content.some((block) => block.type === 'tool_result')) {
      return false;
    }
    const lastPrefix = prefix.at(-1);
    if (lastPrefix?.role === 'assistant' && Array.isArray(lastPrefix.content)
      && lastPrefix.content.some((block) => block.type === 'tool_use')) {
      return false;
    }
    return true;
  }

  private async convertMessagesWithCacheControl(
    rawInput: KodaXMessage[],
    model: string,
    repair: boolean,
    previous: Anthropic.Messages.MessageParam | undefined,
    restoredStart: number,
    breakpoint: KodaXProviderStreamOptions['messageCacheBreakpoint'],
  ): Promise<Anthropic.Messages.MessageParam[]> {
    if (breakpoint === 'none') {
      return this.convertMessages(rawInput, model, repair, previous);
    }
    if (breakpoint === undefined || breakpoint === 'last') {
      return this.applyCacheControlToMessages(
        await this.convertMessages(rawInput, model, repair, previous),
      );
    }
    const adjusted = Math.floor(breakpoint) - restoredStart;
    if (adjusted <= 0) {
      return this.convertMessages(rawInput, model, repair, previous);
    }
    if (adjusted >= rawInput.length) {
      return this.applyCacheControlToMessages(
        await this.convertMessages(rawInput, model, repair, previous),
      );
    }
    const prefix = rawInput.slice(0, adjusted);
    const tail = rawInput.slice(adjusted);
    if (this.hasCleanBreakpointSplit(prefix, tail)) {
      const convertedPrefix = this.applyCacheControlToMessages(
        await this.convertMessages(prefix, model, repair, previous),
      );
      const convertedTail = await this.convertMessages(tail, model, repair, convertedPrefix.at(-1));
      return [...convertedPrefix, ...convertedTail];
    }
    const converted = await this.convertMessages(rawInput, model, repair, previous);
    const prefixCount = withoutReplayArtifacts(prefix)
      .filter((message) => message.role !== 'system').length;
    return this.applyCacheControlToMessages(converted, Math.max(-1, prefixCount - 1));
  }

  override supportsEphemeralSuffix(): boolean {
    return true;
  }

  stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
    reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
    return this.withRequestContext(options, signal, requestSignal => this.streamInternal(messages, tools, system, reasoning, options, requestSignal));
  }
  override complete(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
    reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
    return this.withRequestContext(options, signal, requestSignal => this.completeInternal(messages, tools, system, reasoning, options, requestSignal));
  }
  private static readonly REASONING_FALLBACK_TERMS: Readonly<Record<string, readonly string[]>> = {
    profile: ['thinking', 'reasoning_effort', 'budget_tokens', 'adaptive', 'output_config'],
    'native-budget': ['budget_tokens', 'thinking'],
    'native-toggle': ['thinking'],
    'native-adaptive': ['adaptive', 'thinking', 'output_config'],
  };

  private reasoningFallbackTerms(capability: string): readonly string[] {
    return KodaXAnthropicCompatProvider.REASONING_FALLBACK_TERMS[capability] ?? [];
  }

  private isSpecificReasoningRejection(error: unknown, fallbackTerms: readonly string[]): boolean {
    return !this.mentionsToolChoice(error)
      && this.shouldFallbackForSpecificReasoningError(error, ...fallbackTerms);
  }

  private shouldRetryWithoutToolChoiceNone(
    error: unknown,
    blocked: boolean,
    shouldDisableToolChoice: boolean,
    signal: AbortSignal | undefined,
    singleAttempt: boolean | undefined,
  ): boolean {
    if (blocked || !shouldDisableToolChoice || signal?.aborted || !this.shouldFallbackForToolChoiceNoneError(error, singleAttempt)) {
      return false;
    }
    this.logStreamDiagnostic(`[${this.name}] upstream rejected tool_choice="none"; retrying without tool_choice`);
    return true;
  }

  private async streamInternal(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    reasoning?: boolean | KodaXReasoningRequest,
    streamOptions?: KodaXProviderStreamOptions,
    signal?: AbortSignal
  ): Promise<KodaXStreamResult> {
    const toolNames = anthropicToolNames(messages, tools, this.name);
    return this.withRateLimit(async (retryState) => {
      const trackedOptions = this.trackDeliveredCallbacks(streamOptions, retryState);
      const normalizedReasoning = this.normalizeReasoning(reasoning);
      const model = streamOptions?.modelOverride ?? this.config.model;
      const native = this.nativeHistoryInput(messages, model, normalizedReasoning, streamOptions);
      const resolution: KodaXReasoningResolution = { provider: this.name, model,
        requestedEffort: normalizedReasoning.effortSource === 'omitted' ? 'auto' : normalizedReasoning.effort,
        verified: false, fallbacks: [] };
      const wireModel = this.getWireModelId(model);
      this.validateExplicitReasoningEffort(normalizedReasoning, model);
      const requestMaxOutputTokens = this.getEffectiveMaxOutputTokens(model, streamOptions?.maxOutputTokensOverride);
      retryState.maxOutputTokensLimit ??= requestMaxOutputTokens;
      const maxOutputTokens = Math.min(retryState.maxOutputTokensOverride ?? requestMaxOutputTokens, requestMaxOutputTokens);
      const convertedMessages = toolNames.project(appendAnthropicEphemeralSuffix(
        await this.convertMessagesWithCacheControl(
          native.input,
          model,
          !native.restored,
          native.restored?.messages.at(-1) as unknown as Anthropic.Messages.MessageParam | undefined,
          native.restored?.start ?? 0,
          streamOptions?.messageCacheBreakpoint,
        ),
        streamOptions?.ephemeralSuffix?.content,
      ));
      const initialCapability = normalizedReasoning.enabled
        ? this.getReasoningCapability(model)
        : 'none';
      const reasoningProfile = this.getReasoningProfile(model);
      // Reasoning attempt ladder. A reasoningProfile (custom providers, the friendly
      // reasoning:{efforts} form, built-in presets) owns the wire shape, so it is tried
      // as the 'profile' primary attempt. Every ladder ends in a 'none' rung that emits
      // NO reasoning param, so a relay/endpoint that rejects the chosen shape still
      // completes the turn (degraded: no active thinking request) instead of hard-
      // failing — reasoning_content is parsed regardless if the model reasons by default
      // (Part 2 degradation safety net). Previously a profile was re-applied on every
      // rung (capability ignored), so the ladder never actually degraded.
      const attempts: Array<'profile' | 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none'> =
        reasoningProfile
          // A profile owns the wire shape for BOTH enabled and disabled reasoning
          // (applyReasoningProfile emits the {type:'disabled'} off-shape itself for
          // provider-toggle profiles), so it is always the primary attempt; 'none' is
          // purely the degradation rung that drops params after a rejection.
          ? ['profile', 'none']
          : !normalizedReasoning.enabled
            ? ['none']
            : this.getReasoningFallbackChain(initialCapability)
                .filter((capability): capability is 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none' =>
                  capability === 'native-budget' ||
                  capability === 'native-toggle' ||
                  capability === 'native-adaptive' ||
                  capability === 'none',
                );
      // Native Claude models return 400 on forced tool choice; skip the doomed attempt and use the auto fallback.
      let shouldForceToolChoice = tools.length > 0 && Boolean(streamOptions?.forcedToolName) && !native.native;
      let shouldDisableToolChoice = tools.length > 0 && !streamOptions?.forcedToolName && streamOptions?.toolChoice === 'none';

      const buildRequest = (
        capability: 'profile' | 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none',
      ): Anthropic.Messages.MessageCreateParams => {
        const kwargs: Anthropic.Messages.MessageCreateParams = {
          model: wireModel,
          max_tokens: maxOutputTokens,
          system: this.applyCacheControlToSystem(this.buildSystemPrompt(system, messages, model)),
          messages: convertedMessages,
          ...(tools.length > 0
            ? { tools: this.applyCacheControlToTools(withoutPreferredToolConstraints(toolNames.tools, retryState.disablePreferredToolConstraints), model) }
            : {}),
          stream: true,
          ...(this.config.promptCacheAffinity === true
            && streamOptions?.promptCacheKey
            && !resolvePromptCacheDisabled()
            ? { metadata: { user_id: streamOptions.promptCacheKey } }
            : {}),
        };
        if (tools.length > 0 && streamOptions?.forcedToolName && shouldForceToolChoice) {
          kwargs.tool_choice = {
            type: 'tool',
            name: streamOptions.forcedToolName,
          };
        } else if (shouldDisableToolChoice) {
          kwargs.tool_choice = { type: 'none' };
        }

        if (capability === 'none') {
          // Part 2 degradation rung: emit NO reasoning param, even when a profile
          // exists. Lets a relay/endpoint that rejected the profile's wire shape
          // complete the turn; reasoning_content is still parsed if it reasons by
          // default.
        } else if (capability === 'profile' && reasoningProfile) {
          this.applyReasoningProfile(
            kwargs,
            reasoningProfile,
            normalizedReasoning,
            model,
            maxOutputTokens,
            retryState.suppressReasoningEffort,
          );
        } else if (capability === 'native-budget') {
          const requestedBudget = resolveThinkingBudget(
            this.config,
            effortToThinkingDepth(normalizedReasoning.effort),
            normalizedReasoning.taskType,
          );
          kwargs.thinking = {
            type: 'enabled',
            budget_tokens: clampThinkingBudget(requestedBudget, maxOutputTokens),
          };
        } else if (capability === 'native-toggle') {
          kwargs.thinking = {
            type: 'enabled',
          } as Anthropic.Messages.ThinkingConfigParam;
        } else if (capability === 'native-adaptive') {
          // Opus 4.7+ only accept adaptive thinking — the model itself
          // decides depth, so KodaX sends no budget.
          kwargs.thinking = {
            type: 'adaptive',
          } as Anthropic.Messages.ThinkingConfigParam;
          applyAnthropicOutputEffort(kwargs, normalizedReasoning);
        }

        this.applyNativeControls(kwargs, model, normalizedReasoning, streamOptions, capability === 'none' || retryState.suppressReasoningEffort);
        applyAnthropicThinkingOptions(kwargs, reasoningProfile, streamOptions, this.name);
        if (kwargs.tool_choice?.type === 'tool') kwargs.tool_choice.name = toolNames.forced(kwargs.tool_choice.name);
        return kwargs;
      };

      // 检查是否已被取消
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }

      const textBlocks: KodaXTextBlock[] = [];
      const toolBlocks: KodaXToolUseBlock[] = [];
      const thinkingBlocks: (KodaXThinkingBlock | KodaXRedactedThinkingBlock)[] = [];
      const orderedBlocks = new Map<number, KodaXAssistantBlock>();
      const nativeBlocks = new Map<number, Record<string, unknown>>();
      const nativeInputs = new Map<number, string>();
      const transformations: KodaXInputTransformation[] = [];
      let usage: KodaXTokenUsage | undefined;

      let currentBlockType: string | null = null;
      let currentText = '';
      let currentThinking = '';
      let currentThinkingSignature = '';
      let currentRedactedData = '';
      let currentToolId = '';
      let currentToolName = '';
      let currentToolInput = '';

      // Issue 084 fix: Track message completion to detect silent disconnections
      let messageStopReceived = false;
      let stopReason: string | undefined;
      let lastEventTime = Date.now();
      const streamStartTime = Date.now();

      // 传递 signal 给 SDK，确保底层 HTTP 请求能被取消
      // 参考: https://github.com/anthropics/anthropic-sdk-typescript
      const client = await this.getClient();
      let response: Awaited<ReturnType<typeof client.messages.create>> | undefined;
      let nativePreparation: ReturnType<typeof prepareAnthropicNativeHistory> | undefined;
      let acceptedRequest: Record<string, unknown> | undefined;
      let lastError: unknown;

      for (const capability of attempts) {
        while (!response) {
          let request: Anthropic.Messages.MessageCreateParams | undefined;
          try {
            request = buildRequest(capability);
            if (native.native) {
              nativePreparation = prepareAnthropicNativeHistory(messages, native.source, native.restored, request as unknown as Record<string, unknown>, this.knownReasoningRejections(model, streamOptions), native.resetLineage);
              request = nativePreparation.request as unknown as Anthropic.Messages.MessageCreateParams;
            }
            if (this.skipRejectedControl(request, model, streamOptions)) {
              resolution.fallbacks.push({ effort: this.controlEffort(request), reason: 'cached-rejection' }); break;
            }
            request = await prepareProviderPayload(request, 'root', !native.native);
            if (native.native) { this.validateNativePayload(request); observePreparedProviderPayload(request); }
            resolution.sentEffort = this.controlEffort(request);
            response = await client.messages.create(
              request,
              { ...this.buildMessageCreateOptions(request, model, signal, streamOptions?.requestTimeoutMs), maxRetries: 0 },
            ).catch(error => { recordRejectedImage(error, request!); throw error; });
            acceptedRequest = request as unknown as Record<string, unknown>;
          } catch (error) {
            if (retryState.callerCallbackThrew || isCallerCallbackError(error)) throw error;
            const learned = this.learnRejectedControl(error, request, model, trackedOptions);
            const fallbackTerms = this.reasoningFallbackTerms(capability);
            const isSpecificReasoningError = this.isSpecificReasoningRejection(error, fallbackTerms);
            if (this.shouldRetryWithoutToolChoiceNone(
              error,
              Boolean(learned) || isSpecificReasoningError,
              shouldDisableToolChoice,
              signal,
              streamOptions?.singleAttempt,
            )) {
              shouldDisableToolChoice = false;
              continue;
            }
            if (streamOptions?.singleAttempt) throw error;
            lastError = error;
            if (learned) {
              resolution.fallbacks.push({ effort: resolution.sentEffort, reason: learned.parameterRejected ? 'unsupported-parameter' : 'unsupported-effort' }); break;
            }
            if (shouldForceToolChoice && this.shouldFallbackForForcedToolChoiceError(error)) {
              shouldForceToolChoice = false;
              this.logStreamDiagnostic(
                `[${this.name}] upstream rejected forced tool_choice; retrying without forced tool choice`,
              );
              continue;
            }

            if (!isSpecificReasoningError && !this.shouldFallbackForReasoningError(error, ...fallbackTerms)) {
              throw error;
            }
            break;
          }
        }
        if (response) {
          break;
        }
      }

      if (!response) {
        throw lastError ?? new KodaXProviderError(
          'All reasoning capability attempts failed without a captured error',
          this.name,
        );
      }

      let prevEventTime = Date.now();
      let stallCount = 0;
      let totalStallMs = 0;
      const STALL_THRESHOLD_MS = 30_000;

      for await (const event of response as AsyncIterable<Anthropic.Messages.RawMessageStreamEvent>) {
        providerStreamEvent(event);
        // 检查是否被中断 (双重保险)
        if (signal?.aborted) {
          throw new DOMException('Request aborted', 'AbortError');
        }

        // Stall detection: passive diagnostic logging when gap > 30s.
        // Does NOT abort — only records for debugging slow providers.
        const now = Date.now();
        const gapMs = now - prevEventTime;
        if (gapMs > STALL_THRESHOLD_MS) {
          stallCount++;
          totalStallMs += gapMs;
          this.logStreamDiagnostic(`[Stream] stall detected: ${Math.round(gapMs / 1000)}s gap before ${event.type}`, {
            stallCount, totalStallMs, eventType: event.type,
          });
        }
        prevEventTime = now;

        // Idle timer management — state machine:
        //
        //   content_block_delta / message_delta → RESET (active data flowing)
        //   content_block_start / content_block_stop → PAUSE (block boundary;
        //       server may go silent while generating the next block or the
        //       first delta of the current block, e.g. large tool_use JSON)
        //   message_start / message_stop → RESET (stream lifecycle)
        //
        // The hard request timeout (10 min) still guards against genuinely
        // stuck connections when the idle timer is paused.
        if (event.type === 'content_block_start' || event.type === 'content_block_stop') {
          trackedOptions?.onHeartbeat?.(true);   // pause at block boundaries
        } else {
          trackedOptions?.onHeartbeat?.();        // reset on data / lifecycle events
        }

        if (event.type === 'content_block_start') {
          lastEventTime = Date.now();
          const block = event.content_block;
          if (native.native) nativeBlocks.set(event.index, structuredClone(block) as unknown as Record<string, unknown>);
          currentBlockType = block.type;

          // Debug: Log tool_use block start
          if (process.env.KODAX_DEBUG_TOOL_STREAM && block.type === 'tool_use') {
            console.error('[ToolStream] content_block_start:', {
              type: block.type,
              id: block.id,
              name: block.name
            });
          }

          if (block.type === 'thinking') {
            currentThinking = block.thinking ?? '';
            currentThinkingSignature = block.signature ?? '';
          } else if (block.type === 'redacted_thinking') {
            // The redacted-thinking payload (`data`) is a single opaque
            // string carried on `content_block_start` itself — it does not
            // arrive via deltas. Capture it here; `content_block_stop`
            // will not re-emit it (the stop event has no `content_block`
            // field). Defaults to '' for forward-compat with future
            // server payloads that omit the field.
            currentBlockType = 'redacted_thinking';
            currentRedactedData = block.data ?? '';
          } else if (block.type === 'text') {
            currentText = block.text ?? '';
          } else if (block.type === 'tool_use') {
            currentToolId = block.id;
            currentToolName = toolNames.fromWire(block.name);
            currentToolInput = '';
          }
        } else if (event.type === 'content_block_delta') {
          lastEventTime = Date.now();
          const delta = event.delta;
          if (native.native) {
            const block = nativeBlocks.get(event.index);
            if (block && delta.type === 'citations_delta') {
              block.citations = [...(Array.isArray(block.citations) ? block.citations : []), structuredClone(delta.citation)];
            }
            if (block && block.type !== 'tool_use' && delta.type === 'input_json_delta') {
              nativeInputs.set(event.index, (nativeInputs.get(event.index) ?? '') + delta.partial_json);
            }
          }
          if (delta.type === 'thinking_delta') {
            currentThinking += delta.thinking ?? '';
            trackedOptions?.onThinkingDelta?.(delta.thinking ?? '');
          } else if (delta.type === 'signature_delta') {
            currentThinkingSignature += delta.signature;
          } else if (delta.type === 'text_delta') {
            currentText += delta.text ?? '';
            trackedOptions?.onTextDelta?.(delta.text ?? '');
          } else if (delta.type === 'input_json_delta') {
            currentToolInput += delta.partial_json ?? '';
            trackedOptions?.onToolInputDelta?.(
              currentToolName,
              delta.partial_json ?? '',
              currentToolId ? { toolId: currentToolId } : undefined,
            );
          }
        } else if (event.type === 'content_block_stop') {
          lastEventTime = Date.now();  // Issue 084: Track last event time
          const nativeInput = nativeInputs.get(event.index);
          if (nativeInput !== undefined) {
            try { nativeBlocks.get(event.index)!.input = JSON.parse(nativeInput) as unknown; }
            catch { throw new KodaXProviderError('Provider returned invalid native server-tool input.', this.name,
              { failureCode: 'response_stream_error', stage: 'response_stream', retryable: false }); }
            nativeInputs.delete(event.index);
          }
          const count = thinkingBlocks.length + textBlocks.length + toolBlocks.length;
          if (currentBlockType === 'thinking') {
            if (currentThinking || currentThinkingSignature) {
              thinkingBlocks.push({ type: 'thinking', thinking: currentThinking, signature: currentThinkingSignature });
            }
            if (currentThinking) {
              // thinking block 结束时通知 CLI 层
              trackedOptions?.onThinkingEnd?.(currentThinking);
            }
          } else if (currentBlockType === 'redacted_thinking') {
            // Read from state captured at content_block_start — the stop
            // event does not carry the `data` field in Anthropic's stream
            // protocol. Empty payload means the server emitted a
            // redacted_thinking block with no data, which is meaningless
            // to replay; skip rather than push an empty block.
            if (currentRedactedData) {
              thinkingBlocks.push({ type: 'redacted_thinking', data: currentRedactedData });
            }
            currentRedactedData = '';
          } else if (currentBlockType === 'text') {
            if (currentText) textBlocks.push({ type: 'text', text: currentText });
          } else if (currentBlockType === 'tool_use') {
            // CRITICAL FIX: Validate tool_use has non-empty id and name
            // Prevents "tool_call_id is not found" errors with empty id
            if (!currentToolId || !currentToolName) {
              // Gate the diagnostic behind KODAX_DEBUG_TOOL_STREAM: a bare
              // console.error mid-stream writes below Ink's live region and
              // corrupts the TUI (same class as the compaction-stderr bug fixed
              // in 123fba0f). The block is still dropped either way.
              if (process.env.KODAX_DEBUG_TOOL_STREAM) {
                console.error('[Tool Block Invalid] Missing tool id or name:', {
                  id: JSON.stringify(currentToolId),
                  name: JSON.stringify(currentToolName),
                  input: currentToolInput.slice(0, 100)
                });
              }
              // Skip this invalid tool_use block - do not add to toolBlocks
            } else {
              const parsed = parseToolInputWithSalvageTracked(currentToolInput || (native.native ? JSON.stringify(nativeBlocks.get(event.index)?.input ?? {}) : ''));
              // `_salvaged` is the raw "strict parse failed" signal (kept on a
              // clean stop so a mutating tool's malformed payload is still
              // gated). `_truncated` is the provisional "salvaged + likely
              // truncated" mark — stripped after the stream ends if the final
              // stop_reason is a recognized CLEAN stop (the post-loop pass
              // before `return` removes only `_truncated`, never `_salvaged`).
              toolBlocks.push({
                type: 'tool_use',
                id: currentToolId,
                name: currentToolName,
                input: parsed.value,
                ...(parsed.salvaged ? { _salvaged: true, _truncated: true } : {}),
              });
            }
          }
          if (thinkingBlocks.length + textBlocks.length + toolBlocks.length > count) {
            const block = currentBlockType === 'thinking' || currentBlockType === 'redacted_thinking'
              ? thinkingBlocks.at(-1) : currentBlockType === 'text' ? textBlocks.at(-1) : toolBlocks.at(-1);
            if (block) orderedBlocks.set(event.index, block);
            if (native.native && block) {
              const { source: _source, ...wire } = block.type === 'thinking' || block.type === 'redacted_thinking' ? block : { ...block, source: undefined };
              const clean = { ...wire } as Record<string, unknown>;
              delete clean._salvaged; delete clean._truncated;
              if (clean.type === 'tool_use' && typeof clean.name === 'string') clean.name = toolNames.toWire(clean.name);
              nativeBlocks.set(event.index, { ...nativeBlocks.get(event.index), ...clean });
            }
          }
          currentBlockType = null;
        } else if (event.type === 'message_stop') {
          // Issue 084 fix: Mark message as complete
          messageStopReceived = true;
          lastEventTime = Date.now();
          if (process.env.KODAX_DEBUG_STREAM) {
            const duration = Date.now() - streamStartTime;
            this.logStreamDiagnostic(`[Stream] message_stop received after ${duration}ms`);
          }
        } else if (event.type === 'message_delta') {
          transformations.push(...inputTransformations((event as unknown as Record<string, unknown>).input_transformations));
          // Issue 084 fix: Track message_delta events (contain stop_reason, usage)
          lastEventTime = Date.now();
          usage = normalizeAnthropicUsage(
            (event as Anthropic.Messages.RawMessageDeltaEvent).usage,
            usage,
          );
          observeProviderStreamUsage(usage);
          const delta = (event as Anthropic.Messages.RawMessageDeltaEvent).delta;
          if (delta?.stop_reason) {
            stopReason = delta.stop_reason;
            if (process.env.KODAX_DEBUG_STREAM) {
              this.logStreamDiagnostic(`[Stream] message_delta with stop_reason: ${stopReason}`);
            }
          }
        } else if (event.type === 'message_start') {
          transformations.push(...inputTransformations((event.message as unknown as Record<string, unknown>)?.input_transformations));
          // Issue 084 fix: Track message start
          lastEventTime = Date.now();
          usage = normalizeAnthropicUsage(
            (event as Anthropic.Messages.RawMessageStartEvent).message?.usage as AnthropicUsageLike,
            usage,
          );
          observeProviderStreamUsage(usage);
          if (process.env.KODAX_DEBUG_STREAM) {
            this.logStreamDiagnostic('[Stream] message_start received');
          }
        }
      }

      // Issue 084 fix: Validate stream completed successfully
      // If message_stop was never received, the stream was likely interrupted
      if (!messageStopReceived) {
        const duration = Date.now() - streamStartTime;
        const lastEventAge = Date.now() - lastEventTime;

        // If our upstream caller already aborted the request, surface it as an abort
        // instead of a generic incomplete stream so the retry classifier can distinguish
        // watchdog/user cancellation from provider-side truncation.
        if (signal?.aborted) {
          const reason = signal.reason instanceof Error
            ? signal.reason.message
            : typeof signal.reason === 'string'
              ? signal.reason
              : 'Request aborted';
          this.logStreamDiagnostic('[Stream] Stream ended after abort before message_stop:', {
            duration,
            lastEventAge,
            reason,
            textBlocks: textBlocks.length,
            toolBlocks: toolBlocks.length,
            thinkingBlocks: thinkingBlocks.length
          });
          throw new DOMException(reason, 'AbortError');
        }

        // If `stop_reason` already arrived (Anthropic sends it in `message_delta`,
        // which precedes `message_stop`), the model finished generating — only
        // the closing envelope event is missing. The accumulated content is
        // complete, so return it instead of throwing + retrying the whole
        // request (which would re-bill the entire turn). We only treat the
        // stream as genuinely incomplete when NO stop_reason was seen — a true
        // mid-stream cut (network/timeout), where a retry is the right move.
        if (!stopReason) {
          const error = new Error(
            `Stream incomplete: message_stop event not received. ` +
            `Duration: ${duration}ms, Last event: ${lastEventAge}ms ago. ` +
            `This may indicate a network disconnection or API timeout.`
          );
          error.name = 'StreamIncompleteError';
          this.logStreamDiagnostic('[Stream] Incomplete stream detected:', {
            duration,
            lastEventAge,
            textBlocks: textBlocks.length,
            toolBlocks: toolBlocks.length,
            thinkingBlocks: thinkingBlocks.length
          });
          throw error;
        }

        this.logStreamDiagnostic('[Stream] message_stop missing but stop_reason known — treating as complete:', {
          duration,
          lastEventAge,
          stopReason,
          textBlocks: textBlocks.length,
          toolBlocks: toolBlocks.length,
          thinkingBlocks: thinkingBlocks.length,
        });
      }

      if (stopReason === 'schema_enforcement_failed') {
        if (!retryState.disablePreferredToolConstraints && tools.some(tool => tool.strict === 'prefer')) {
          rememberToolConstraintRejection(this.name, model, streamOptions?.sessionId);
        }
        throw new KodaXProviderError(
          'Claude output did not match a strict schema (schema_enforcement_failed); retry the request.',
          this.name,
          { failureCode: 'response_stream_error', stage: 'response_stream', retryable: true },
        );
      }

      // Finalize provisional truncation marks (immutably — never mutate the
      // streamed blocks). A salvaged input is only SAFE to execute when the
      // stream ended on a recognized CLEAN stop (`end_turn` / `tool_use` /
      // `pause_turn`), where the salvage was non-strict-but-complete JSON;
      // there we strip `_truncated` to avoid a spurious retry. On a truncating
      // stop (`max_tokens`) OR an ambiguous/unknown stop (e.g. a custom compat
      // provider that omits or nulls `stop_reason`) we RETAIN the mark —
      // fail-safe: prefer one spurious retry over executing a payload that may
      // be cut mid-value.
      const finalToolBlocks = isCleanStop(stopReason)
        ? toolBlocks.map(({ _truncated: _drop, ...rest }) => rest)
        : toolBlocks;

      for (const block of thinkingBlocks) block.source = this.getGenerationSource(model);
      trackedOptions?.onReasoningResolved?.(resolution);
      const finalized = new Map(finalToolBlocks.map(block => [block.id, block]));
      const contentBlocks = [...orderedBlocks.entries()].sort(([a], [b]) => a - b)
        .map(([, block]) => block.type === 'tool_use' ? finalized.get(block.id) ?? block : block);
      const isolateEphemeral = streamOptions?.containsEphemeralContext === true;
      return { contentBlocks, textBlocks, toolBlocks: finalToolBlocks, thinkingBlocks, usage, stopReason, reasoningResolution: resolution,
        ...(nativePreparation && acceptedRequest && !isolateEphemeral ? { nativeHistory: nativePreparation.finish(acceptedRequest, contentBlocks,
          [...nativeBlocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block), transformations) } : {}) };
    }, signal, streamOptions?.singleAttempt ? 1 : 3, streamOptions?.onRateLimit, streamOptions?.onRetryAfter, {
      model: streamOptions?.modelOverride ?? this.config.model,
      onRejected: streamOptions ? (event) => streamOptions.onReasoningEffortRejected?.call(streamOptions, event) : undefined,
      tools,
      sessionId: streamOptions?.sessionId,
    });
  }

  override supportsNonStreamingFallback(): boolean {
    return true;
  }

  private async completeInternal(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    reasoning?: boolean | KodaXReasoningRequest,
    streamOptions?: KodaXProviderStreamOptions,
    signal?: AbortSignal,
  ): Promise<KodaXStreamResult> {
    const toolNames = anthropicToolNames(messages, tools, this.name);
    return this.withRateLimit(async (retryState) => {
      const trackedOptions = this.trackDeliveredCallbacks(streamOptions, retryState);
      const normalizedReasoning = this.normalizeReasoning(reasoning);
      const model = streamOptions?.modelOverride ?? this.config.model;
      const native = this.nativeHistoryInput(messages, model, normalizedReasoning, streamOptions);
      const resolution: KodaXReasoningResolution = { provider: this.name, model,
        requestedEffort: normalizedReasoning.effortSource === 'omitted' ? 'auto' : normalizedReasoning.effort,
        verified: false, fallbacks: [] };
      const wireModel = this.getWireModelId(model);
      this.validateExplicitReasoningEffort(normalizedReasoning, model);
      const requestMaxOutputTokens = this.getEffectiveMaxOutputTokens(model, streamOptions?.maxOutputTokensOverride);
      retryState.maxOutputTokensLimit ??= requestMaxOutputTokens;
      const maxOutputTokens = Math.min(retryState.maxOutputTokensOverride ?? requestMaxOutputTokens, requestMaxOutputTokens);
      const convertedMessages = toolNames.project(appendAnthropicEphemeralSuffix(
        await this.convertMessagesWithCacheControl(
          native.input,
          model,
          !native.restored,
          native.restored?.messages.at(-1) as unknown as Anthropic.Messages.MessageParam | undefined,
          native.restored?.start ?? 0,
          streamOptions?.messageCacheBreakpoint,
        ),
        streamOptions?.ephemeralSuffix?.content,
      ));
      const initialCapability = normalizedReasoning.enabled
        ? this.getReasoningCapability(model)
        : 'none';
      const reasoningProfile = this.getReasoningProfile(model);
      // Reasoning attempt ladder. A reasoningProfile (custom providers, the friendly
      // reasoning:{efforts} form, built-in presets) owns the wire shape, so it is tried
      // as the 'profile' primary attempt. Every ladder ends in a 'none' rung that emits
      // NO reasoning param, so a relay/endpoint that rejects the chosen shape still
      // completes the turn (degraded: no active thinking request) instead of hard-
      // failing — reasoning_content is parsed regardless if the model reasons by default
      // (Part 2 degradation safety net). Previously a profile was re-applied on every
      // rung (capability ignored), so the ladder never actually degraded.
      const attempts: Array<'profile' | 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none'> =
        reasoningProfile
          // A profile owns the wire shape for BOTH enabled and disabled reasoning
          // (applyReasoningProfile emits the {type:'disabled'} off-shape itself for
          // provider-toggle profiles), so it is always the primary attempt; 'none' is
          // purely the degradation rung that drops params after a rejection.
          ? ['profile', 'none']
          : !normalizedReasoning.enabled
            ? ['none']
            : this.getReasoningFallbackChain(initialCapability)
                .filter((capability): capability is 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none' =>
                  capability === 'native-budget' ||
                  capability === 'native-toggle' ||
                  capability === 'native-adaptive' ||
                  capability === 'none',
                );
      // Native Claude models return 400 on forced tool choice; skip the doomed attempt and use the auto fallback.
      let shouldForceToolChoice = tools.length > 0 && Boolean(streamOptions?.forcedToolName) && !native.native;
      let shouldDisableToolChoice = tools.length > 0 && !streamOptions?.forcedToolName && streamOptions?.toolChoice === 'none';

      const buildRequest = (
        capability: 'profile' | 'native-budget' | 'native-toggle' | 'native-adaptive' | 'none',
      ): Anthropic.Messages.MessageCreateParams => {
        const kwargs: Anthropic.Messages.MessageCreateParams = {
          model: wireModel,
          max_tokens: maxOutputTokens,
          system: this.applyCacheControlToSystem(this.buildSystemPrompt(system, messages, model)),
          messages: convertedMessages,
          ...(tools.length > 0
            ? { tools: this.applyCacheControlToTools(withoutPreferredToolConstraints(toolNames.tools, retryState.disablePreferredToolConstraints), model) }
            : {}),
          ...(this.config.promptCacheAffinity === true
            && streamOptions?.promptCacheKey
            && !resolvePromptCacheDisabled()
            ? { metadata: { user_id: streamOptions.promptCacheKey } }
            : {}),
        };
        if (tools.length > 0 && streamOptions?.forcedToolName && shouldForceToolChoice) {
          kwargs.tool_choice = {
            type: 'tool',
            name: streamOptions.forcedToolName,
          };
        } else if (shouldDisableToolChoice) {
          kwargs.tool_choice = { type: 'none' };
        }

        if (capability === 'none') {
          // Part 2 degradation rung: emit NO reasoning param, even when a profile
          // exists. Lets a relay/endpoint that rejected the profile's wire shape
          // complete the turn; reasoning_content is still parsed if it reasons by
          // default.
        } else if (capability === 'profile' && reasoningProfile) {
          this.applyReasoningProfile(
            kwargs,
            reasoningProfile,
            normalizedReasoning,
            model,
            maxOutputTokens,
            retryState.suppressReasoningEffort,
          );
        } else if (capability === 'native-budget') {
          const requestedBudget = resolveThinkingBudget(
            this.config,
            effortToThinkingDepth(normalizedReasoning.effort),
            normalizedReasoning.taskType,
          );
          kwargs.thinking = {
            type: 'enabled',
            budget_tokens: clampThinkingBudget(requestedBudget, maxOutputTokens),
          };
        } else if (capability === 'native-toggle') {
          kwargs.thinking = {
            type: 'enabled',
          } as Anthropic.Messages.ThinkingConfigParam;
        } else if (capability === 'native-adaptive') {
          // Opus 4.7+ only accept adaptive thinking — the model itself
          // decides depth, so KodaX sends no budget.
          kwargs.thinking = {
            type: 'adaptive',
          } as Anthropic.Messages.ThinkingConfigParam;
          applyAnthropicOutputEffort(kwargs, normalizedReasoning);
        }

        this.applyNativeControls(kwargs, model, normalizedReasoning, streamOptions, capability === 'none' || retryState.suppressReasoningEffort);
        applyAnthropicThinkingOptions(kwargs, reasoningProfile, streamOptions, this.name);
        if (kwargs.tool_choice?.type === 'tool') kwargs.tool_choice.name = toolNames.forced(kwargs.tool_choice.name);
        return kwargs;
      };

      const client = await this.getClient();
      let response: Awaited<ReturnType<typeof client.messages.create>> | undefined;
      let nativePreparation: ReturnType<typeof prepareAnthropicNativeHistory> | undefined;
      let acceptedRequest: Record<string, unknown> | undefined;
      let lastError: unknown;

      for (const capability of attempts) {
        while (!response) {
          let request: Anthropic.Messages.MessageCreateParams | undefined;
          try {
            request = buildRequest(capability);
            if (native.native) {
              nativePreparation = prepareAnthropicNativeHistory(messages, native.source, native.restored, request as unknown as Record<string, unknown>, this.knownReasoningRejections(model, streamOptions), native.resetLineage);
              request = nativePreparation.request as unknown as Anthropic.Messages.MessageCreateParams;
            }
            if (this.skipRejectedControl(request, model, streamOptions)) {
              resolution.fallbacks.push({ effort: this.controlEffort(request), reason: 'cached-rejection' }); break;
            }
            request = await prepareProviderPayload(request, 'root', !native.native);
            if (native.native) { this.validateNativePayload(request); observePreparedProviderPayload(request); }
            resolution.sentEffort = this.controlEffort(request);
            response = await client.messages.create(
              request,
              { ...this.buildMessageCreateOptions(request, model, signal, streamOptions?.requestTimeoutMs), maxRetries: 0 },
            ).catch(error => { recordRejectedImage(error, request!); throw error; });
            acceptedRequest = request as unknown as Record<string, unknown>;
          } catch (error) {
            if (retryState.callerCallbackThrew || isCallerCallbackError(error)) throw error;
            const learned = this.learnRejectedControl(error, request, model, trackedOptions);
            const fallbackTerms = this.reasoningFallbackTerms(capability);
            const isSpecificReasoningError = this.isSpecificReasoningRejection(error, fallbackTerms);
            if (this.shouldRetryWithoutToolChoiceNone(
              error,
              Boolean(learned) || isSpecificReasoningError,
              shouldDisableToolChoice,
              signal,
              streamOptions?.singleAttempt,
            )) {
              shouldDisableToolChoice = false;
              continue;
            }
            if (streamOptions?.singleAttempt) throw error;
            lastError = error;
            if (learned) {
              resolution.fallbacks.push({ effort: resolution.sentEffort, reason: learned.parameterRejected ? 'unsupported-parameter' : 'unsupported-effort' }); break;
            }
            if (shouldForceToolChoice && this.shouldFallbackForForcedToolChoiceError(error)) {
              shouldForceToolChoice = false;
              this.logStreamDiagnostic(
                `[${this.name}] upstream rejected forced tool_choice; retrying without forced tool choice`,
              );
              continue;
            }

            if (!isSpecificReasoningError && !this.shouldFallbackForReasoningError(error, ...fallbackTerms)) {
              throw error;
            }
            break;
          }
        }
        if (response) {
          break;
        }
      }

      if (!response) {
        throw lastError ?? new KodaXProviderError(
          'All reasoning capability attempts failed without a captured error',
          this.name,
        );
      }

      const textBlocks: KodaXTextBlock[] = [];
      const toolBlocks: KodaXToolUseBlock[] = [];
      const thinkingBlocks: (KodaXThinkingBlock | KodaXRedactedThinkingBlock)[] = [];
      const contentBlocks: KodaXAssistantBlock[] = [];

      for (const block of (response as Anthropic.Messages.Message).content) {
        if (block.type === 'text') {
          textBlocks.push({ type: 'text', text: block.text });
          trackedOptions?.onTextDelta?.(block.text);
        } else if (block.type === 'thinking') {
          thinkingBlocks.push({ type: 'thinking', thinking: block.thinking, signature: block.signature ?? '' });
          trackedOptions?.onThinkingDelta?.(block.thinking);
          trackedOptions?.onThinkingEnd?.(block.thinking);
        } else if (block.type === 'redacted_thinking') {
          thinkingBlocks.push({ type: 'redacted_thinking', data: block.data });
        } else if (block.type === 'tool_use') {
          // Non-streaming: the Messages API returns `input` as a fully parsed
          // object, not a raw string buffer — there is nothing to salvage and
          // no per-block truncation signal, so `_truncated` is not set here.
          // A `max_tokens` truncation that empties a required field is still
          // caught downstream by `checkIncompleteToolCalls` (missing-param
          // scan). The narrow residual case — truncation that lands mid-value
          // in the last field yet leaves all required keys present — is not
          // detectable without the raw buffer; flagging every tool_use on a
          // `max_tokens` stop would over-trigger on complete small calls, so
          // we intentionally do not. (Streaming, the common path, detects it
          // precisely via the salvage signal.)
          toolBlocks.push({
            type: 'tool_use',
            id: block.id,
            name: toolNames.fromWire(block.name),
            input: isRecord(block.input) ? block.input : {},
          });
        }
        const admitted = block.type === 'text' ? textBlocks.at(-1)
          : block.type === 'tool_use' ? toolBlocks.at(-1)
            : block.type === 'thinking' || block.type === 'redacted_thinking' ? thinkingBlocks.at(-1) : undefined;
        if (admitted) contentBlocks.push(admitted);
      }

      const completeStopReason: string | undefined = (response as Anthropic.Messages.Message).stop_reason ?? undefined;
      if (completeStopReason === 'schema_enforcement_failed') {
        if (!retryState.disablePreferredToolConstraints && tools.some(tool => tool.strict === 'prefer')) {
          rememberToolConstraintRejection(this.name, model, streamOptions?.sessionId);
        }
        throw new KodaXProviderError(
          'Claude output did not match a strict schema (schema_enforcement_failed); retry the request.',
          this.name,
          { failureCode: 'response_stream_error', stage: 'response_stream', retryable: true },
        );
      }

      for (const block of thinkingBlocks) block.source = this.getGenerationSource(model);
      trackedOptions?.onReasoningResolved?.(resolution);
      const isolateEphemeral = streamOptions?.containsEphemeralContext === true;
      return {
        reasoningResolution: resolution,
        contentBlocks,
        ...(nativePreparation && acceptedRequest && !isolateEphemeral ? { nativeHistory: nativePreparation.finish(acceptedRequest, contentBlocks,
          (response as Anthropic.Messages.Message).content as unknown as Record<string, unknown>[],
          inputTransformations((response as unknown as Record<string, unknown>).input_transformations)) } : {}),
        textBlocks,
        toolBlocks,
        thinkingBlocks,
        usage: normalizeAnthropicUsage((response as Anthropic.Messages.Message).usage),
        stopReason: completeStopReason,
      };
    }, signal, streamOptions?.singleAttempt ? 1 : 3, streamOptions?.onRateLimit, streamOptions?.onRetryAfter, {
      model: streamOptions?.modelOverride ?? this.config.model,
      onRejected: streamOptions ? (event) => streamOptions.onReasoningEffortRejected?.call(streamOptions, event) : undefined,
      tools,
      sessionId: streamOptions?.sessionId,
    });
  }

  private serializeSystemMessageContent(content: string | KodaXContentBlock[]): string {
    if (typeof content === 'string') {
      return content.trim();
    }

    // FEATURE_116 fail-loud: a cache-boundary marker reaching the wire
    // serialization path means lowering was skipped somewhere upstream.
    // Silently dropping the marker would silently disable caching on
    // that branch — refuse to serialize so the caller fixes the
    // omission.
    for (const block of content) {
      if (isCacheBoundary(block)) {
        throw new KodaXProviderError(
          'cache-boundary marker reached system message serialization unlowered. '
            + 'Provider base class lowering must run before any wire-level serialization.',
          this.name,
          { failureCode: 'request_build_failed', stage: 'request_build' },
        );
      }
    }

    return content
      .filter((block): block is KodaXTextBlock => block.type === 'text')
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join('\n');
  }

  private buildSystemPrompt(baseSystem: string, messages: KodaXMessage[], model?: string): string {
    const candidates = this.isNativeHistoryModel(model) ? messages.slice(0, messages.findIndex(message => message.role !== 'system')) : messages;
    const inlineSystemMessages = candidates
      .filter((message) => message.role === 'system')
      .map((message) => this.serializeSystemMessageContent(message.content))
      .filter(Boolean);

    return [baseSystem, ...inlineSystemMessages]
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n\n');
  }

  private async convertMessages(
    messages: KodaXMessage[],
    model?: string,
    repair = true,
    previous?: Anthropic.Messages.MessageParam,
  ): Promise<Anthropic.Messages.MessageParam[]> {
    // Filter out 'system' role messages - Anthropic API only supports 'user' and 'assistant' in messages array
    // System messages are handled via the separate 'system' parameter
    const converted: Anthropic.Messages.MessageParam[] = [];
    // Resolve strict-signature once per call so all three downstream
    // branches share the same answer for the active model.
    const strictSignature = this.getEffectiveStrictThinkingSignature(model);
    const supportsImages = this.getCapabilityProfile(model).multimodalSupport !== 'none';
    const supportsVideos = this.supportsVideoInput(model);
    const maxVideoBytes = this.getMaxVideoBytes(model);
    const native = this.isNativeHistoryModel(model);
    const willRepair = repair || (native && Boolean(previous));
    const toolResultVideos = new WeakMap<
      Anthropic.Messages.ToolResultBlockParam,
      Anthropic.Messages.ContentBlockParam[]
    >();
    const pendingSystems: Anthropic.Messages.MessageParam[] = [];

    for (const m of withoutReplayArtifacts(messages)) {
      if (m.role === 'system') {
        if (native && (converted.length > 0 || !repair)) {
          const value = { role: 'system', content: [{ type: 'text', text: this.serializeSystemMessageContent(m.content) }] } as unknown as Anthropic.Messages.MessageParam;
          if (converted.at(-1)?.role === 'user' || (converted.at(-1)?.role as string) === 'system') converted.push(value);
          else pendingSystems.push(value);
        }
        continue;
      }
      const role: 'user' | 'assistant' = m.role === 'user' ? 'user' : 'assistant';
      if (typeof m.content === 'string') {
        converted.push({ role, content: m.content });
        if (role === 'user') converted.push(...pendingSystems.splice(0));
        continue;
      }
      const content: Anthropic.Messages.ContentBlockParam[] = [];

      // CRITICAL: Anthropic requires tool_result to be FIRST in user messages
      // Order must be: thinking -> tool_result -> tool_use -> text
      // Reference: https://docs.anthropic.com/en/docs/build-with-claude/tool-use

      // ASSISTANT messages: text-first normalization. DeepSeek's
      // Anthropic-compat endpoint 400s ("tool_use ids were found without
      // tool_result blocks immediately after", pointing at the trailing
      // text) whenever a text block FOLLOWS tool_use blocks in an assistant
      // message — even when the next user message carries every result
      // (verified live 2026-09-10). The restriction is undocumented, so the
      // converter normalizes ANY input order — KodaX-native history,
      // SDK-supplied transcripts, cross-provider imports — to
      // [thinking?, text*, tool_use*]: thinking/signature stay first and
      // untouched, text is hoisted ahead of the calls, call order is
      // preserved. USER messages keep the grouped emission below
      // (tool_result-first IS required there).
      if (role === 'assistant') {
        for (const b of m.content) {
          if (b.type === 'thinking') {
            const thinking = this.replayThinking(b, model);
            if (thinking) content.push(thinking as Anthropic.Messages.ThinkingBlockParam);
          } else if (b.type === 'redacted_thinking') {
            if (this.canReplayReasoning(b, model)) {
              // Lenient: third-party server doesn't decrypt the data
              // field, so passing it through is harmless.
              content.push({ type: 'redacted_thinking', data: b.data } satisfies Anthropic.Messages.RedactedThinkingBlockParam);
            }
            // Strict mode: redacted blocks signed by another provider
            // would fail server-side decryption (data is provider-issued
            // ciphertext, not plaintext we can salvage). Drop silently —
            // there's nothing recoverable to convert. The original turn
            // already had no user-visible content; only the model's
            // sealed reasoning is lost.
          } else if (b.type === 'text') {
            // Kimi rejects an empty text block (Gemini replies leave them); a turn left empty gets the guard below.
            if (b.text) content.push({ type: 'text', text: b.text });
          } else if (b.type === 'tool_use' && strictSignature) {
            content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
          }
        }
        for (const b of m.content) {
          if (b.type === 'tool_use' && !strictSignature) {
            content.push({ type: 'tool_use', id: b.id, name: b.name, input: b.input });
          }
        }
        const filler = this.missingToolTurnThinking(content, model);
        if (filler) content.unshift(filler as Anthropic.Messages.ThinkingBlockParam);
      } else {
        // USER messages: grouped emission — tool_result MUST come before
        // text (protocol requirement), so blocks are grouped by type rather
        // than emitted in stored order. Thinking blocks do not occur on
        // user turns.

        // 2a. tool_result blocks first
        const hoistedToolVideos: Anthropic.Messages.ContentBlockParam[] = [];
        for (const b of m.content) {
          if (b.type === 'tool_result' && m.role === 'user') {
            // Tool_result content can be (a) a plain string — passed through
            // as-is (Anthropic accepts string), or (b) an array of typed
            // content items — each item lowered to Anthropic's wire shape.
            // Image items are read from disk and base64-encoded just like
            // top-level image blocks above. Video items are NEVER nested
            // inside tool_result.content; they are hoisted into section 2b
            // of the same user message right after all tool_result blocks.
            let serializedContent: Anthropic.Messages.ToolResultBlockParam['content'];
            const blockHoistedVideos: Anthropic.Messages.ContentBlockParam[] = [];
            if (typeof b.content === 'string') {
              serializedContent = b.content;
            } else {
              const items: Array<Anthropic.Messages.TextBlockParam | Anthropic.Messages.ImageBlockParam> = [];
              for (const item of b.content) {
                if (item.type === 'text') {
                  items.push({ type: 'text', text: item.text });
                } else if (item.type === 'image') {
                  if (!supportsImages) {
                    items.push({ type: 'text', text: UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER });
                    continue;
                  }
                  const image = await prepareImageBlock(item);
                  if ('placeholder' in image) {
                    items.push({ type: 'text', text: image.placeholder });
                  } else {
                    if (image.notice) items.push({ type: 'text', text: image.notice });
                    items.push({
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: image.mediaType,
                        data: image.data,
                      },
                    } as Anthropic.Messages.ImageBlockParam);
                  }
                } else if (item.type === 'video') {
                  if (!supportsVideos) {
                    items.push({ type: 'text', text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER });
                    continue;
                  }
                  const video = await prepareVideoBlock(item, maxVideoBytes);
                  if ('placeholder' in video) {
                    items.push({ type: 'text', text: video.placeholder });
                  } else {
                    items.push({
                      type: 'text',
                      text: '[Video from this tool result follows below in this user message.]',
                    });
                    const videoBlock: AnthropicVideoBlockParam = {
                      type: 'video',
                      source: {
                        type: 'base64',
                        media_type: video.mediaType,
                        data: video.data,
                      },
                    };
                    blockHoistedVideos.push(videoBlock as unknown as Anthropic.Messages.ContentBlockParam);
                  }
                }
              }
              serializedContent = items;
            }
            const toolResultBlock = {
              type: 'tool_result',
              tool_use_id: b.tool_use_id,
              content: serializedContent,
              ...(b.is_error === true ? { is_error: true } : {}),
            } as Anthropic.Messages.ToolResultBlockParam;
            content.push(toolResultBlock);
            if (blockHoistedVideos.length > 0) {
              if (willRepair) {
                toolResultVideos.set(toolResultBlock, blockHoistedVideos);
              } else {
                hoistedToolVideos.push(...blockHoistedVideos);
              }
            }
          }
        }

        // 2b. hoisted tool_result videos + text/image/video blocks (after tool_result in user messages)
        if (hoistedToolVideos.length > 0) {
          content.push(...hoistedToolVideos);
        }
        for (const b of m.content) {
          if (b.type === 'text') {
            content.push({ type: 'text', text: b.text });
          } else if (b.type === 'image' && m.role === 'user') {
            if (!supportsImages) {
              content.push({ type: 'text', text: UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER });
              continue;
            }
            const image = await prepareImageBlock(b);
            if ('placeholder' in image) {
              content.push({ type: 'text', text: image.placeholder });
            } else {
              if (image.notice) content.push({ type: 'text', text: image.notice });
              content.push({
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: image.mediaType,
                  data: image.data,
                },
              } as Anthropic.Messages.ImageBlockParam);
            }
          } else if (b.type === 'video' && m.role === 'user') {
            if (!supportsVideos) {
              content.push({ type: 'text', text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER });
              continue;
            }
            const video = await prepareVideoBlock(b, maxVideoBytes);
            if ('placeholder' in video) {
              content.push({ type: 'text', text: video.placeholder });
            } else {
              const videoBlock: AnthropicVideoBlockParam = {
                type: 'video',
                source: {
                  type: 'base64',
                  media_type: video.mediaType,
                  data: video.data,
                },
              };
              content.push(videoBlock as unknown as Anthropic.Messages.ContentBlockParam);
            }
          }
        }
      }

      // Guard: providers like Kimi reject messages with empty/substance-free content
      // (400 "must not be empty"). Inject minimal placeholder rather than dropping,
      // because dropping breaks the alternating user/assistant pattern.
      //
      // Applies to user messages too, not just assistant: an empty-text marker
      // (`{ text: '' }`) can land on a USER turn when a recovery pass
      // (tool-guard.filterIncompleteToolCalls) strips a dropped tool_result
      // that was the user message's sole content. Without this, that user
      // turn would serialize to an empty text block and 400. (The OpenAI side
      // drops such an empty user turn in serializeUserMessage; Anthropic keeps
      // the slot with a wire-only '...' to preserve alternation.)
      const isEffectivelyEmpty = content.length === 0 || (
        (role === 'assistant' || role === 'user') && content.every((b) => {
          const t = b as unknown as { type: string; thinking?: string; signature?: string; text?: string };
          return (t.type === 'thinking' && !t.thinking && !t.signature)
            || (t.type === 'text' && !t.text);
        })
      );

      converted.push({
        role: m.role,
        content: isEffectivelyEmpty
          ? [{ type: 'text', text: '...' } as Anthropic.Messages.ContentBlockParam]
          : content,
      } as Anthropic.Messages.MessageParam);
      if (role === 'user') converted.push(...pendingSystems.splice(0));
    }

    if (pendingSystems.length) throw new KodaXProviderError('Native system changes require the next user turn and complete tool results.', this.name, { retryable: false });
    if (native && previous) return this.repairToolCallHistory([previous, ...converted], true, toolResultVideos).slice(1);
    return repair ? this.repairToolCallHistory(converted, native, toolResultVideos) : converted;
  }

  /**
   * Wire-only defense-in-depth: make replayed tool history wire-valid before
   * it reaches the API, so strict endpoints never 400 on "tool_use ids were
   * found without tool_result blocks immediately after" or "unexpected
   * tool_result". The upstream `validateAndFixToolHistory` (run every turn
   * before serialization) is the primary guard; this mirrors the OpenAI-side
   * `repairToolCallHistory` so both provider families have the same
   * last-mile net for any path that bypasses validate (custom callers, side
   * queries). Never mutates input.
   *
   * Pairing scope: an assistant tool_use turn owns every user message up to
   * the NEXT assistant message. Real results recorded non-adjacently within
   * that scope (recovery/compaction splits, mid-run provider switches) are
   * hoisted into a single results turn right after their calls, in call
   * order — real output is never discarded. Calls with no result anywhere in
   * scope are answered with a synthetic "status unknown" tool_result instead
   * of being silently erased. Foreign tool_results and duplicate answers are
   * dropped. Fully-emptied user turns are dropped (their content moved into
   * the merged results turn); a stripped assistant turn is held with a
   * wire-only `'...'` to preserve alternation.
   */
  private repairToolCallHistory(
    messages: Anthropic.Messages.MessageParam[],
    native = false,
    toolResultVideos?: WeakMap<
      Anthropic.Messages.ToolResultBlockParam,
      Anthropic.Messages.ContentBlockParam[]
    >,
  ): Anthropic.Messages.MessageParam[] {
    const repaired: Anthropic.Messages.MessageParam[] = [];
    let openCallIds = new Set<string>();
    let index = 0;

    while (index < messages.length) {
      const msg = messages[index]!;
      const blocks = (typeof msg.content === 'string' || !Array.isArray(msg.content))
        ? undefined
        : (msg.content as Anthropic.Messages.ContentBlockParam[]);

      if (msg.role === 'assistant') {
        const callIds: string[] = [];
        let idLessToolUse = false;
        for (const block of blocks ?? []) {
          const b = block as { type?: string; id?: string };
          if (b.type !== 'tool_use') continue;
          if (typeof b.id === 'string' && b.id.trim().length > 0) {
            callIds.push(b.id);
          } else {
            // Unanswerable (no usable id) — dropping stays the only option.
            idLessToolUse = true;
          }
        }
        openCallIds = new Set(callIds);

        // Calls without a pairing scope: nothing to consume — pass through
        // (dropping only unanswerable id-less tool_use blocks).
        if (callIds.length === 0) {
          if (idLessToolUse) {
            const filtered = (blocks ?? []).filter(
              (block) => (block as { type?: string }).type !== 'tool_use'
                || !!(block as { id?: string }).id,
            );
            repaired.push(
              filtered.length === 0
                ? { ...msg, content: [{ type: 'text', text: '...' }] }
                : { ...msg, content: filtered },
            );
          } else {
            repaired.push(msg);
          }
          index += 1;
          continue;
        }

        // Consume the pairing scope: real results are collected per call id
        // (first occurrence wins, duplicates dropped); other user blocks
        // (text, images) carry over after the answers so chronology and
        // user/assistant alternation survive.
        const answerById = new Map<string, Anthropic.Messages.ToolResultBlockParam>();
        const hoistedVideos: Anthropic.Messages.ContentBlockParam[] = [];
        const carried: Anthropic.Messages.ContentBlockParam[] = [];
        const deferredSystems: Anthropic.Messages.MessageParam[] = [];
        let cursor = index + 1;
        while (cursor < messages.length && messages[cursor]!.role !== 'assistant') {
          const m2 = messages[cursor]!;
          if (native && (m2.role as string) === 'system') { deferredSystems.push(m2); cursor += 1; continue; }
          if (typeof m2.content === 'string') {
            carried.push({ type: 'text', text: m2.content });
          } else if (Array.isArray(m2.content)) {
            for (const block of m2.content) {
              const b = block as { type?: string; tool_use_id?: string };
              if (b.type === 'tool_result') {
                if (typeof b.tool_use_id === 'string'
                  && openCallIds.has(b.tool_use_id)
                  && !answerById.has(b.tool_use_id)) {
                  const toolResultBlock = block as Anthropic.Messages.ToolResultBlockParam;
                  answerById.set(b.tool_use_id, toolResultBlock);
                  const videos = toolResultVideos?.get(toolResultBlock);
                  if (videos) hoistedVideos.push(...videos);
                }
                // Foreign and duplicate results cannot be carried as user content.
                continue;
              }
              carried.push(block as Anthropic.Messages.ContentBlockParam);
            }
          }
          cursor += 1;
        }

        if (idLessToolUse) {
          const filtered = (blocks ?? []).filter(
            (block) => (block as { type?: string }).type !== 'tool_use'
              || !!(block as { id?: string }).id,
          );
          repaired.push(
            filtered.length === 0
              ? { ...msg, content: [{ type: 'text', text: '...' }] }
              : { ...msg, content: filtered },
          );
        } else {
          repaired.push(msg);
        }
        const answers = callIds.map((id) => answerById.get(id) ?? {
          type: 'tool_result',
          tool_use_id: id,
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
        } as Anthropic.Messages.ToolResultBlockParam);
        repaired.push({ role: 'user', content: [...answers, ...hoistedVideos, ...carried] });
        repaired.push(...deferredSystems);
        index = cursor;
        continue;
      }

      // Non-assistant messages: tool_result blocks that answer nothing are
      // dropped; everything else passes through.
      if (msg.role === 'user' && blocks) {
        const kept = blocks.filter((block) => {
          const b = block as { type?: string; tool_use_id?: string };
          return b.type !== 'tool_result'
            || (typeof b.tool_use_id === 'string' && openCallIds.has(b.tool_use_id));
        });
        if (kept.length === blocks.length) {
          repaired.push(msg);
        } else if (kept.length > 0) {
          repaired.push({ ...msg, content: kept } as Anthropic.Messages.MessageParam);
        }
        // Fully-emptied user turns are dropped: their only content answered
        // nothing, and a wire-only '...' here would trail the merged results
        // turn as a consecutive user message.
        index += 1;
        continue;
      }

      repaired.push(msg);
      index += 1;
    }

    return repaired;
  }
}
