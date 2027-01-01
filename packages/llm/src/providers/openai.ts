import { recordRejectedImage } from './rejected-image.js';
import { replayableReasoning, withoutReplayArtifacts } from './reasoning-replay.js';
import { createHash } from 'node:crypto';
import { requestEnvironment, hasRequestEnvironment, prepareProviderPayload, requestExtensionFetch, providerStreamEvent } from './request-extensions.js';
import { withCacheWritePartition } from './request-extensions.js';
import { openAIChatTools, withoutPreferredToolConstraints } from './tool-constraints.js';
import { connectionAuthFetch } from './connection-auth.js';
import { observeProviderFetch } from '../provider-request-observation.js';
/**
 * KodaX OpenAI Compatible Provider
 *
 * 支持 OpenAI API 格式的 Provider 基类
 */

import type OpenAI from 'openai';
import { KodaXBaseProvider } from './base.js';
import { isCallerCallbackError, KodaXProviderError } from '../errors.js';
import { parseToolInputWithSalvageTracked } from './tool-input-parser.js';
import { isCleanStop } from '../stop-reason.js';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER } from '../constants.js';
import {
  KodaXContentBlock,
  KodaXNormalizedReasoningRequest,
  KodaXOpenAICompatMaxOutputTokensField,
  KodaXReasoningCapability,
  KodaXReasoningProfile,
  KodaXProviderConfig,
  KodaXMessage,
  KodaXToolDefinition,
  KodaXProviderStreamOptions,
  KodaXReasoningRequest,
  KodaXReasoningResolution,
  KodaXStreamResult,
  KodaXThinkingBlock,
  KodaXRedactedThinkingBlock,
  KodaXTextBlock,
  KodaXTokenUsage,
  KodaXToolUseBlock,
  KodaXToolResultBlock,
  KodaXVerifyCredentialResult,
} from '../types.js';
import { runVerifyCredential, type VerifyPrimitiveRunner } from './verify-credential.js';
import {
  clampThinkingBudget,
  effortToThinkingDepth,
  isReasoningEnabled,
  mapDepthToOpenAIReasoningEffort,
  resolveThinkingBudget,
} from '../reasoning.js';
import { stripCacheBoundaries } from '../cache-control.js';
import {
  hasProviderCredentialContext,
  withProviderRequestCredential,
} from '../provider-credential-context.js';
import {
  prepareImageBlock,
  isImageFileMissing,
  MISSING_IMAGE_PLACEHOLDER,
  UNSUPPORTED_TOOL_RESULT_IMAGE_PLACEHOLDER,
  UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER,
} from './image-serialization.js';
import {
  prepareVideoBlock,
  UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER,
} from './video-serialization.js';
import { resolvePromptCacheDisabled } from '../run-scoped-config.js';
import { buildReasoningEffortLadder, usesReasoningEffortLadder } from '../reasoning-ladder.js';
import { classifyReasoningEffortRejection } from './reasoning-effort-rejection.js';
import { OpenAIReasoningAccumulator } from './openai-reasoning.js';

const KODAX_OPENAI_COMPAT_USER_AGENT = 'KodaX';

type ToolResultImages = Map<
  OpenAI.Chat.ChatCompletionMessageParam,
  OpenAI.Chat.ChatCompletionUserMessageParam
>;

async function createOpenAISdkClient(
  options: ConstructorParameters<typeof OpenAI>[0],
): Promise<OpenAI> {
  const { default: OpenAISdk } = await import('openai');
  return new OpenAISdk({ ...options, fetch: observeProviderFetch(options?.fetch ?? requestExtensionFetch(globalThis.fetch)) });
}

type OpenAIReasoningAttempt =
  | 'profile'
  | 'native-budget'
  | 'native-effort'
  | 'native-toggle'
  | 'none';

function isOpenAIReasoningAttempt(
  capability: KodaXReasoningCapability,
): capability is Exclude<OpenAIReasoningAttempt, 'profile'> {
  return capability === 'native-budget' ||
    capability === 'native-effort' ||
    capability === 'native-toggle' ||
    capability === 'none';
}

function getOpenAICompatDefaultHeaders(
  config: KodaXProviderConfig,
): Record<string, string> | undefined {
  return config.userAgentMode === 'sdk'
    ? undefined
    : { 'User-Agent': KODAX_OPENAI_COMPAT_USER_AGENT };
}

function serializeOpenAICompatMaxOutputTokens(
  field: KodaXOpenAICompatMaxOutputTokensField,
  maxOutputTokens: number,
): { max_tokens: number } | { max_completion_tokens: number } {
  return field === 'max_tokens'
    ? { max_tokens: maxOutputTokens }
    : { max_completion_tokens: maxOutputTokens };
}

function appendOpenAIEphemeralSuffix(
  messages: OpenAI.Chat.ChatCompletionMessageParam[],
  suffix: string | undefined,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  if (!suffix) return messages;
  const last = messages.at(-1);
  if (last?.role !== 'user') {
    return [...messages, { role: 'user', content: suffix }];
  }
  const content = typeof last.content === 'string'
    ? last.content.length > 0
      ? `${last.content}\n\n${suffix}`
      : suffix
    : [...last.content, { type: 'text' as const, text: suffix }];
  return [...messages.slice(0, -1), { ...last, content }];
}

function selectOpenAIReasoningEffort(
  reasoning: KodaXNormalizedReasoningRequest,
): string | undefined {
  if (reasoning.effort === 'none') {
    return undefined;
  }
  if (reasoning.effort && reasoning.effort !== 'auto') {
    return reasoning.effort;
  }
  if (reasoning.effort === 'auto' && reasoning.effortSource === 'explicit') {
    return undefined;
  }
  return mapDepthToOpenAIReasoningEffort(effortToThinkingDepth(reasoning.effort));
}

export type OpenAIUsageLike = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number | null;
    cache_write_tokens?: number | null;
  } | null;
  // FEATURE_116 Sub-task D — DeepSeek private cache fields. DeepSeek's
  // OpenAI-compat /chat/completions returns cache stats at the TOP level
  // of `usage` (not nested), with prompt_tokens === hit + miss. Reading
  // these recovers a ~4x cost-report inflation for cached requests
  // (DeepSeek server-side cache fires regardless; only KodaX's local
  // accounting was blind to it). Verified against DeepSeek API docs
  // 2026-05-08. See docs/features/v0.7.37.md § Sub-task 116-D.
  prompt_cache_hit_tokens?: number | null;
  prompt_cache_miss_tokens?: number | null;
} | null | undefined;

export function normalizeOpenAIUsage(usage: OpenAIUsageLike): KodaXTokenUsage | undefined {
  if (!usage) {
    return undefined;
  }

  const inputTokens = typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : 0;
  const outputTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0;
  const totalTokens =
    typeof usage.total_tokens === 'number'
      ? usage.total_tokens
      : inputTokens + outputTokens;

  if ([inputTokens, outputTokens, totalTokens].some((value) => !Number.isFinite(value) || value < 0)) {
    return undefined;
  }

  if (totalTokens < inputTokens || totalTokens < outputTokens) {
    return undefined;
  }

  // OpenAI-standard `prompt_tokens_details.cached_tokens` wins on conflict
  // for forward compat (if DeepSeek ever adds the standard field, prefer
  // it). Falls back to DeepSeek's private `prompt_cache_hit_tokens` when
  // the standard field is absent — same semantics (subset of prompt_tokens).
  const cachedReadTokens =
    typeof usage.prompt_tokens_details?.cached_tokens === 'number' &&
    usage.prompt_tokens_details.cached_tokens >= 0
      ? usage.prompt_tokens_details.cached_tokens
      : typeof usage.prompt_cache_hit_tokens === 'number' &&
        usage.prompt_cache_hit_tokens >= 0
        ? usage.prompt_cache_hit_tokens
        : undefined;

  const cachedWriteTokens = usage.prompt_tokens_details?.cache_write_tokens;
  if (cachedWriteTokens !== undefined && cachedWriteTokens !== null
    && (!Number.isFinite(cachedWriteTokens) || cachedWriteTokens < 0
      || cachedWriteTokens + (cachedReadTokens ?? 0) > inputTokens)) return undefined;
  return {
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
    ...(cachedWriteTokens != null ? { cachedWriteTokens, cachedWriteTokensByTtl: { unknown: cachedWriteTokens } } : {}),
  };
}

function isOpenAIFunctionToolCall(
  toolCall: OpenAI.Chat.Completions.ChatCompletionMessageToolCall | null | undefined,
): toolCall is OpenAI.Chat.Completions.ChatCompletionMessageFunctionToolCall {
  if (!toolCall) {
    return false;
  }
  return toolCall.type === 'function' && 'function' in toolCall;
}

function extractOpenAIMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }

  return content
    .map((part) => {
      if (!part || typeof part !== 'object') {
        return '';
      }

      const directText = Reflect.get(part, 'text');
      if (typeof directText === 'string') {
        return directText;
      }

      if (directText && typeof directText === 'object') {
        const nestedValue = Reflect.get(directText, 'value');
        return typeof nestedValue === 'string' ? nestedValue : '';
      }

      return '';
    })
    .filter(Boolean)
    .join('');
}

type WireToolCall = {
  readonly id: string;
  readonly value: unknown;
};

function getWireRole(message: OpenAI.Chat.ChatCompletionMessageParam): string | undefined {
  const role = (message as unknown as Record<string, unknown>).role;
  return typeof role === 'string' ? role : undefined;
}

function getAssistantWireToolCalls(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): WireToolCall[] | undefined {
  if (getWireRole(message) !== 'assistant') {
    return undefined;
  }
  const rawToolCalls = (message as unknown as Record<string, unknown>).tool_calls;
  if (!Array.isArray(rawToolCalls)) {
    return undefined;
  }

  return rawToolCalls.flatMap((toolCall): WireToolCall[] => {
    if (!toolCall || typeof toolCall !== 'object') {
      return [];
    }
    const id = (toolCall as Record<string, unknown>).id;
    return typeof id === 'string' && id.trim().length > 0
      ? [{ id, value: toolCall }]
      : [];
  });
}

function getToolWireCallId(
  message: OpenAI.Chat.ChatCompletionMessageParam,
): string | undefined {
  if (getWireRole(message) !== 'tool') {
    return undefined;
  }
  const id = (message as unknown as Record<string, unknown>).tool_call_id;
  return typeof id === 'string' && id.trim().length > 0 ? id : undefined;
}

function rewriteAssistantWireToolCalls(
  message: OpenAI.Chat.ChatCompletionMessageParam,
  toolCalls: WireToolCall[],
): OpenAI.Chat.ChatCompletionMessageParam {
  const clone: Record<string, unknown> = {
    ...(message as unknown as Record<string, unknown>),
  };

  if (toolCalls.length > 0) {
    clone.tool_calls = toolCalls.map((toolCall) => toolCall.value);
    return clone as unknown as OpenAI.Chat.ChatCompletionMessageParam;
  }

  delete clone.tool_calls;
  if (clone.content == null || clone.content === '') {
    clone.content = '...';
  }
  return clone as unknown as OpenAI.Chat.ChatCompletionMessageParam;
}

export abstract class KodaXOpenAICompatProvider extends KodaXBaseProvider {
  protected override getRequestCredentialFingerprint(): string | undefined {
    const fingerprint = super.getRequestCredentialFingerprint();
    if (!fingerprint || hasProviderCredentialContext() || this.config.authentication || this.config.credentialSource === 'broker') return fingerprint;
    const organization = requestEnvironment('OPENAI_ORG_ID'), project = requestEnvironment('OPENAI_PROJECT_ID');
    return organization || project ? createHash('sha256').update(JSON.stringify([fingerprint, organization, project])).digest('hex') : fingerprint;
  }
  private readonly requestRejections = new WeakMap<KodaXReasoningResolution, Set<string>>();
  override usesScopedReasoningLearning(): boolean { return true; }
  protected override getReasoningApi(): string { return 'openai-chat-completions'; }
  protected readonly requestObservationBoundary = 'physical_attempt' as const;
  // Only hard rejections survive requests. Attempt state remains request-local.

  protected override normalizeReasoning(reasoning?: boolean | KodaXReasoningRequest): KodaXNormalizedReasoningRequest {
    return super.normalizeReasoning(typeof reasoning !== 'boolean'
      && reasoning?.effort === undefined && reasoning?.enabled === undefined
      ? { ...reasoning, effort: 'auto' } : reasoning);
  }

  private reasoningAttempts(reasoning: KodaXNormalizedReasoningRequest, model: string) {
    const profile = this.getReasoningProfile(model);
    if (usesReasoningEffortLadder(profile)) {
      const requested = reasoning.effortSource === 'omitted' ? 'auto' : reasoning.effort;
      return buildReasoningEffortLadder(profile, requested).map(effort => ({
        capability: (effort === undefined ? 'none' : 'profile') as OpenAIReasoningAttempt,
        reasoning: { ...reasoning, effort: effort ?? 'none', enabled: effort !== 'none' && effort !== undefined },
      }));
    }
    this.validateExplicitReasoningEffort(reasoning, model);
    const capabilities: OpenAIReasoningAttempt[] = profile ? ['profile', 'none']
      : isReasoningEnabled(reasoning)
        ? this.getReasoningFallbackChain(this.getReasoningCapability(model)).filter(isOpenAIReasoningAttempt)
        : ['none'];
    return capabilities.map(capability => ({ capability, reasoning }));
  }

  private skipRejectedReasoning(
    params: object, model: string, options: KodaXProviderStreamOptions | undefined,
    resolution: KodaXReasoningResolution,
  ): boolean {
    const wire = params as Record<string, unknown>;
    const hasControl = ['reasoning_effort', 'reasoning', 'thinking', 'extra_body'].some(key => key in wire);
    if (!hasControl) return false;
    const effort = this.sentReasoningEffort(params);
    const rejected = [...this.knownReasoningRejections(model, options), ...(this.requestRejections.get(resolution) ?? [])];
    const rejectedParameter = rejected.some(value => value.startsWith('parameter:')
      && this.hasReasoningParameter(params, value.slice('parameter:'.length)));
    if (!rejectedParameter && !rejected.includes('*') && (effort === undefined || !rejected.includes(effort))) return false;
    if (!resolution.fallbacks.some(fallback => fallback.effort === effort)) {
      resolution.fallbacks.push({ effort, reason: 'cached-rejection' });
    }
    return true;
  }

  private hasReasoningParameter(params: object, parameter: string): boolean {
    const wire = params as Record<string, unknown>;
    return parameter in wire || ['thinking', 'reasoning', 'extra_body'].some(key => {
      const nested = wire[key];
      return nested !== null && typeof nested === 'object' && parameter in nested;
    });
  }

  private sentReasoningEffort(params: object): string | undefined {
    const wire = params as Record<string, unknown>;
    const thinking = wire.thinking as { type?: string; effort?: string } | undefined;
    const reasoning = wire.reasoning as { effort?: string } | undefined;
    return typeof wire.reasoning_effort === 'string' ? wire.reasoning_effort
      : reasoning?.effort ?? thinking?.effort ?? (thinking?.type === 'disabled' ? 'none' : undefined);
  }

  private recordReasoningRejection(
    error: unknown, params: object, model: string, options: KodaXProviderStreamOptions | undefined,
    resolution: KodaXReasoningResolution,
  ): boolean {
    const sent = this.sentReasoningEffort(params);
    const rejection = classifyReasoningEffortRejection(error, sent);
    if (!rejection) return false;
    if (rejection.parameter && !this.hasReasoningParameter(params, rejection.parameter)) return false;
    if (!rejection.parameter && sent === undefined) return false;
    const effort = rejection.parameterRejected
      ? ['budget_tokens', 'thinking_budget', 'enable_thinking'].includes(rejection.parameter ?? '')
        ? `parameter:${rejection.parameter}` : '*'
      : rejection.rejectedEffort;
    this.rememberReasoningRejection(model, effort, options);
    const current = this.requestRejections.get(resolution) ?? new Set<string>();
    current.add(effort); this.requestRejections.set(resolution, current);
    resolution.fallbacks.push({ effort: sent,
      reason: rejection.parameterRejected ? 'unsupported-parameter' : 'unsupported-effort' });
    return true;
  }

  abstract override readonly name: string;
  readonly supportsThinking = true;
  protected abstract override readonly config: KodaXProviderConfig;
  private _client?: OpenAI;
  private _clientPromise?: Promise<OpenAI>;

  override supportsEphemeralSuffix(): boolean {
    return true;
  }

  /**
   * The SDK client is built lazily on first use. Constructing it requires the
   * API key (`getApiKey()` throws when the env var is unset), so deferring it
   * lets callers construct a provider and read static metadata (context
   * window, model descriptors) without a key. This also keeps key-less unit
   * tests (which mock the actual LLM calls) from failing at construction time.
   */
  private clientCredentialFingerprint?: string;
  protected async getClient(): Promise<OpenAI> {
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
  protected set client(client: OpenAI) {
    this._client = client;
    this._clientPromise = undefined;
    this.clientCredentialFingerprint = undefined;
  }

  override getBaseUrl(): string { return this.config.baseUrl ?? requestEnvironment('OPENAI_BASE_URL') ?? 'https://api.openai.com/v1'; }
  override getProtocol(): string { return 'openai'; }

  protected buildClient(): OpenAI | Promise<OpenAI> {
    const defaultHeaders = getOpenAICompatDefaultHeaders(this.config);
    const key = this.getApiKey();
    const broker = hasProviderCredentialContext();
    const fetch = connectionAuthFetch(broker ? { ...this.config, credentialSource: 'broker' } : this.config, key, 'openai');
    return createOpenAISdkClient({
      apiKey: key,
      organization: broker ? null : requestEnvironment('OPENAI_ORG_ID') ?? null, project: broker ? null : requestEnvironment('OPENAI_PROJECT_ID') ?? null,
      baseURL: this.getBaseUrl(),
      ...(this.config.requestTimeoutMs !== undefined ? { timeout: this.config.requestTimeoutMs } : {}),
      // Some OpenAI-compatible gateways block the SDK's default
      // "OpenAI/JS ..." user agent even when the payload itself is valid.
      ...(defaultHeaders ? { defaultHeaders } : {}),
      ...(fetch ? { fetch, organization: null, project: null, logLevel: 'off' } : {}),
    });
  }

  private getEffectiveMaxOutputTokensField(
    model: string,
  ): KodaXOpenAICompatMaxOutputTokensField {
    return this.getModelDescriptor(model)?.maxOutputTokensField
      ?? this.config.maxOutputTokensField
      ?? 'max_completion_tokens';
  }

  protected override onStaleConnection(): void {
    // Drop the memoized client so the next call rebuilds it, discarding the
    // stale keep-alive socket pool.
    this._client = undefined;
  }

  /**
   * FEATURE_216 v0.7.45 — Lightweight credential verification.
   * Dispatches by `this.config.verifyStrategy`:
   *   - `models-list` (default for OpenAI protocol): 0-token
   *     `models.list()` — empirically reliable for openai-compat
   *     providers where `/v1/models` gates on auth (kimi / qwen /
   *     deepseek confirmed). Verified by opencode `setup-recording-env.ts`
   *     for OPENAI_API_KEY proper.
   *   - `minimal-message`: ~6-token `chat.completions.create({max_tokens:1})`
   *     fallback for OpenAI-compat providers whose `/v1/models` is
   *     publicly accessible (zhipu — false-positive risk).
   *   - `count-tokens`: NOT supported on OpenAI protocol. Custom provider
   *     validator rejects this combo at config time; built-in providers
   *     never declare it. Orchestrator returns `unsupported` if it slips
   *     through, surfacing the misconfiguration.
   */
  override async verifyCredential(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    model?: string;
  }): Promise<KodaXVerifyCredentialResult> {
    const model = opts?.model ?? this.config.model;
    const wireModel = this.getWireModelId(model);
    const runners: VerifyPrimitiveRunner[] = [
      {
        strategy: 'models-list',
        approxTokensSpent: 0,
        run: (signal) => withProviderRequestCredential(
          this,
          'utility',
          signal,
          async (requestSignal) => {
            const client = await this.getClient();
            await client.models.list({ signal: requestSignal });
          },
        ),
      },
      {
        strategy: 'minimal-message',
        approxTokensSpent: 6,
        run: (signal) => withProviderRequestCredential(
          this,
          'utility',
          signal,
          async (requestSignal) => {
            const client = await this.getClient();
            await client.chat.completions.create(
              {
                model: wireModel,
                ...serializeOpenAICompatMaxOutputTokens(
                  this.getEffectiveMaxOutputTokensField(model),
                  1,
                ),
                messages: [{ role: 'user', content: 'hi' }],
              },
              { signal: requestSignal },
            );
          },
        ),
      },
      // No 'count-tokens' runner: OpenAI protocol has no equivalent of
      // Anthropic's messages.countTokens(). Config-level validator
      // already prevents this combo; orchestrator surfaces a clear
      // "not implemented" if it slips through.
    ];
    return runVerifyCredential({
      strategy: this.config.verifyStrategy ?? 'models-list',
      runners,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
      providerName: this.name,
    });
  }

  /**
   * FEATURE_116 (v0.7.37) — Strip any `cache-boundary` markers from
   * KodaXMessage content arrays before they reach OpenAI wire
   * serialization. OpenAI / DeepSeek auto-cache prefix tokens
   * server-side, so the client has no marker to lower; Kimi/Zhipu/通义
   * self-cache via separate `cache_id` endpoints that are deferred to
   * v0.7.45+ (FEATURE_102). Stripping is the correct universal action
   * for this base class.
   *
   * Idempotent: a message whose content is a string or contains no
   * boundaries returns the same reference. Safe to call multiple times.
   */
  protected stripCacheBoundariesFromMessages(
    messages: KodaXMessage[],
  ): KodaXMessage[] {
    return messages.map((m) => {
      if (typeof m.content === 'string') return m;
      const stripped = stripCacheBoundaries(m.content);
      // Preserve identity when nothing changed — keeps downstream
      // memoization and === checks behaving as before.
      return stripped.length === m.content.length
        ? m
        : { ...m, content: stripped };
    });
  }

  /**
   * Collapse every `role: 'system'` message (the `system` parameter plus any
   * system messages embedded in `messages`) into a single top-of-wire system
   * content and return the remaining non-system messages. Some OpenAI-compat
   * gateways — notably third-party Qwen proxies — reject any system message
   * that is not at position 0, so this normalization guarantees the wire has
   * exactly one system entry regardless of what the upstream caller passed.
   *
   * Post-compact attachments, compaction summaries and handoff-time
   * `replaceSystemMessage` can all leave secondary `role: 'system'` entries
   * mid-transcript; merging here is the provider-layer bottleneck that keeps
   * callers from having to coordinate.
   */
  protected normalizeSystemForWire(
    system: string,
    messages: KodaXMessage[],
  ): { system: string; rest: KodaXMessage[] } {
    const parts: string[] = [];
    if (system && system.trim().length > 0) {
      parts.push(system);
    }
    const rest: KodaXMessage[] = [];
    for (const message of messages) {
      if (message.role !== 'system') {
        rest.push(message);
        continue;
      }
      const text = typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .filter((block): block is KodaXTextBlock =>
                typeof block === 'object'
                && block !== null
                && (block as { type?: string }).type === 'text'
                && typeof (block as { text?: unknown }).text === 'string')
              .map((block) => block.text)
              .join('\n')
          : '';
      if (text.trim().length > 0) {
        parts.push(text);
      }
    }
    return { system: parts.join('\n\n'), rest };
  }

  private appendExtraBody(
    params: Record<string, unknown>,
    extraBody: Record<string, unknown>,
  ): void {
    const current =
      typeof params.extra_body === 'object' && params.extra_body !== null
        ? params.extra_body as Record<string, unknown>
        : {};
    params.extra_body = {
      ...current,
      ...extraBody,
    };
  }

  private resetReasoningCapabilityParams(
    params: Record<string, unknown>,
  ): void {
    delete params.reasoning_effort;
    delete params.reasoning;
    delete params.thinking;

    const extraBody =
      typeof params.extra_body === 'object' && params.extra_body !== null
        ? { ...(params.extra_body as Record<string, unknown>) }
        : undefined;

    if (!extraBody) {
      return;
    }

    delete extraBody.enable_thinking;
    delete extraBody.thinking_budget;
    delete extraBody.thinking;

    if (Object.keys(extraBody).length === 0) {
      delete params.extra_body;
      return;
    }

    params.extra_body = extraBody;
  }

  private applyReasoningCapability(
    createParams: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
    model: string,
    capability: OpenAIReasoningAttempt,
    reasoning: KodaXNormalizedReasoningRequest,
    suppressReasoningEffort: boolean,
    maxOutputTokens: number,
  ): void {
    // Passive-learning self-heal retry: the prior attempt was rejected for its
    // reasoning-effort value, so drop ALL reasoning params and let the provider
    // use its default — the retried turn completes without the bad effort.
    if (suppressReasoningEffort) {
      return;
    }
    // Part 2 degradation rung (mirrors the anthropic ladder): the terminal 'none'
    // attempt emits NO reasoning param, even when a reasoningProfile exists. An
    // OpenAI-compat relay that rejected the profile's shape (thinking / reasoning_effort)
    // then completes the turn param-free instead of re-applying the same rejected shape
    // and hard-failing. reasoning_content is parsed unconditionally regardless. (native-
    // effort/budget/toggle stay in the attempt ladder as the primary, so the profile is
    // still applied first; only the post-rejection 'none' rung is param-free.)
    if (capability === 'none') {
      return;
    }
    // The OpenAI SDK types do not expose provider-specific extensions like
    // Qwen's extra_body or Zhipu's thinking block, so we intentionally attach
    // those fields on the raw request object here.
    const params = createParams as unknown as Record<string, unknown>;
    const requestedBudget = clampThinkingBudget(
      resolveThinkingBudget(
        this.config,
        effortToThinkingDepth(reasoning.effort),
        reasoning.taskType,
      ),
      maxOutputTokens,
    );
    const reasoningProfile = this.getReasoningProfile(model);
    if (reasoningProfile) {
      this.applyReasoningProfile(
        params,
        reasoningProfile,
        reasoning,
        model,
        requestedBudget,
      );
      return;
    }

    switch (capability) {
      case 'native-effort': {
        this.validateExplicitReasoningEffort(reasoning, model);
        const reasoningEffort = selectOpenAIReasoningEffort(reasoning);
        if (reasoningEffort) {
          params.reasoning_effort = reasoningEffort;
        }
        break;
      }
      case 'native-budget': {
        const providerIdentity = this.getEffectiveProviderIdentity();
        if (providerIdentity === 'qwen') {
          this.appendExtraBody(params, {
            enable_thinking: true,
            thinking_budget: requestedBudget,
          });
        } else if (providerIdentity === 'zhipu') {
          params.thinking = {
            type: 'enabled',
            budget_tokens: requestedBudget,
          };
        }
        break;
      }
      case 'native-toggle': {
        const providerIdentity = this.getEffectiveProviderIdentity();
        if (providerIdentity === 'qwen') {
          this.appendExtraBody(params, {
            enable_thinking: true,
          });
        } else if (providerIdentity === 'zhipu') {
          params.thinking = {
            type: 'enabled',
          };
        }
        break;
      }
      default:
        break;
    }
  }

  private applyReasoningProfile(
    params: Record<string, unknown>,
    capability: KodaXReasoningProfile,
    reasoning: KodaXNormalizedReasoningRequest,
    model: string,
    requestedBudget: number,
  ): void {
    if (!usesReasoningEffortLadder(capability)) this.validateExplicitReasoningEffort(reasoning, model);
    const intent = this.resolveReasoningProfileIntent(reasoning, capability, model);
    const preset = capability.reasoningPreset;

    // "Always-thinks" coding models (kimi-k2.7-code, minimax-m2-always): enable
    // thinking explicitly even though the effort LEVEL is prompt-only (mirrors
    // anthropic.ts — see the v0.7.57 regression note there). Matches what the
    // provider-toggle branch already sends for kimi on this path.
    if (preset === 'kimi-k2.7-code' || preset === 'minimax-m2-always') {
      params.thinking = { type: 'enabled' };
      return;
    }

    if (preset === 'kimi-k3.1') {
      // K3.1 always thinks; Chat Completions accepts top-level effort only.
      params.reasoning_effort = intent.effort ?? capability.defaultEffort;
      return;
    }

    // Legacy K3 routes retain their existing nested thinking.effort shape.
    if (preset === 'kimi-k3') {
      const useModelDefault =
        reasoning.effortSource === 'omitted' && reasoning.effort === 'none';
      if (intent.disabled && !useModelDefault) {
        params.thinking = { type: 'disabled' };
        return;
      }
      params.thinking = {
        type: 'enabled',
        effort: useModelDefault
          ? capability.defaultEffort ?? 'max'
          : intent.effort ?? capability.defaultEffort ?? 'max',
      };
      return;
    }

    if (
      preset === 'none' ||
      capability.effortStrategy === 'none' ||
      capability.effortStrategy === 'prompt-only'
    ) {
      return;
    }

    if (preset === 'qwen-hybrid-thinking') {
      if (intent.disabled) {
        this.appendExtraBody(params, { enable_thinking: false });
        return;
      }
      const budget = this.resolveReasoningProfileBudget(
        capability,
        intent.effort,
        model,
        requestedBudget,
      );
      this.appendExtraBody(params, {
        enable_thinking: true,
        ...(budget !== undefined ? { thinking_budget: budget } : {}),
      });
      return;
    }

    if (
      preset === 'deepseek-v4-flash-openai' ||
      preset === 'deepseek-v4-pro-openai' ||
      preset === 'deepseek-v4-openai' ||
      preset === 'zai-glm-5.3' ||
      preset === 'zai-glm-5.2'
    ) {
      if (preset === 'zai-glm-5.3' && intent.disabled) {
        params.thinking = { type: 'enabled' };
        params.reasoning_effort = 'low';
        return;
      }
      params.thinking = { type: intent.disabled ? 'disabled' : 'enabled' };
      if (!intent.disabled && intent.effort) {
        params.reasoning_effort = intent.effort;
      }
      return;
    }

    if (
      preset === 'zai-glm-toggle' ||
      preset === 'deepseek-toggle' ||
      preset === 'kimi-hybrid-toggle' ||
      capability.thinkingStrategy === 'provider-toggle'
    ) {
      params.thinking = { type: intent.disabled ? 'disabled' : 'enabled' };
      // A friendly-form provider that ALSO declares openai-chat-effort accepts a
      // reasoning_effort alongside the thinking toggle — send it instead of
      // dropping it by returning early (this block otherwise pre-empts the
      // openai-chat-effort branch below). Mirrors the deepseek-v4-openai block
      // above and the symmetric Anthropic-side handling.
      if (
        !intent.disabled &&
        intent.effort &&
        capability.effortStrategy === 'openai-chat-effort'
      ) {
        params.reasoning_effort = intent.effort;
      }
      return;
    }

    if (usesReasoningEffortLadder(capability)) {
      const disabledWire = capability.effortAliases?.none ?? 'none';
      const effort = intent.disabled ? disabledWire : intent.effort;
      if (capability.effortStrategy === 'openai-responses-effort') {
        if (effort) params.reasoning = { effort };
        return;
      }
      if (intent.disabled) {
        if (capability.supportsDisabledThinking !== false) {
          params.reasoning_effort = disabledWire;
        }
        return;
      }
      if (intent.effort) {
        params.reasoning_effort = intent.effort;
      }
      return;
    }

    if (capability.effortStrategy === 'provider-budget') {
      if (intent.disabled) {
        params.thinking = { type: 'disabled' };
        return;
      }
      const budget = this.resolveReasoningProfileBudget(
        capability,
        intent.effort,
        model,
        requestedBudget,
      );
      params.thinking = {
        type: 'enabled',
        ...(budget !== undefined ? { budget_tokens: budget } : {}),
      };
      return;
    }

    if (capability.effortStrategy === 'provider-toggle') {
      params.thinking = { type: intent.disabled ? 'disabled' : 'enabled' };
    }
  }

  private resolveReasoningProfileBudget(
    capability: KodaXReasoningProfile,
    effort: string | undefined,
    model: string,
    fallbackBudget: number,
  ): number | undefined {
    if (!capability.supportsManualThinkingBudget && capability.effortStrategy !== 'provider-budget') {
      return undefined;
    }
    const budget = effort && capability.budgetByEffort?.[effort] !== undefined
      ? capability.budgetByEffort[effort]
      : fallbackBudget;
    const cap = this.getEffectiveThinkingBudgetCap(model);
    if (cap !== undefined) {
      return Math.min(budget, cap);
    }
    return budget;
  }

  stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
    reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
    return this.withRequestContext(options, signal, requestSignal => this.streamInternal(messages, tools, system, reasoning, options, requestSignal));
  }
  override complete(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string,
    reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
    return this.withRequestContext(options, signal, requestSignal => this.completeInternal(messages, tools, system, reasoning, options, requestSignal));
  }
  private tryRetryWithoutToolChoiceNone(
    error: unknown,
    createParams: OpenAI.Chat.ChatCompletionCreateParams,
    blocked: boolean,
    shouldDisableToolChoice: boolean,
    signal: AbortSignal | undefined,
    singleAttempt: boolean | undefined,
  ): boolean {
    if (blocked || !shouldDisableToolChoice || signal?.aborted || !this.shouldFallbackForToolChoiceNoneError(error, singleAttempt)) {
      return false;
    }
    delete createParams.tool_choice;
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
    const model = streamOptions?.modelOverride ?? this.config.model;
    const normalizedReasoning = this.normalizeReasoning(reasoning);
    const reasoningResolution: KodaXReasoningResolution = {
      provider: this.name, model,
      requestedEffort: normalizedReasoning.effortSource === 'omitted' ? 'auto' : normalizedReasoning.effort ?? 'auto',
      verified: false, fallbacks: [],
    };
    return this.withRateLimit(async (retryState) => {
      const trackedOptions = this.trackDeliveredCallbacks(streamOptions, retryState);
      // FEATURE_116 (v0.7.37): strip any cache-boundary markers before
      // building the wire payload. OpenAI-compat path has no client-side
      // cache marker to lower; the markers are KodaX-internal only.
      const cleanMessages = this.stripCacheBoundariesFromMessages(messages);
      const { system: mergedSystem, rest: nonSystemMessages } =
        this.normalizeSystemForWire(system, cleanMessages);
      // Resolve the active model up front so the message serializer can
      // pick per-model replayReasoningContent overrides (KodaXModelDescriptor).
      const wireModel = this.getWireModelId(model);
      const fullMessages = appendOpenAIEphemeralSuffix([
        { role: 'system', content: mergedSystem },
        ...await this.convertMessages(nonSystemMessages, model),
      ], streamOptions?.ephemeralSuffix?.content);
      const openaiTools = openAIChatTools(withoutPreferredToolConstraints(tools, retryState.disablePreferredToolConstraints), this.getToolCapabilities(model), this.name);
      const forcedToolName = streamOptions?.forcedToolName;
      let shouldForceToolChoice = openaiTools.length > 0 && Boolean(forcedToolName);
      let shouldDisableToolChoice = openaiTools.length > 0 && !forcedToolName && streamOptions?.toolChoice === 'none';

      // 检查是否已被取消
      if (signal?.aborted) {
        throw new DOMException('Request aborted', 'AbortError');
      }

      const toolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();
      let textContent = '';
      const reasoningOutput = new OpenAIReasoningAccumulator();
      let usage: KodaXTokenUsage | undefined;
      let includeUsage = true;

      // Issue 084 fix: Track stream completion
      let finishReason: string | null = null;
      const streamStartTime = Date.now();

      // 传递 signal 给 SDK，确保底层 HTTP 请求能被取消
      const attempts = this.reasoningAttempts(normalizedReasoning, model);
      const requestMaxOutputTokens = this.getEffectiveMaxOutputTokens(model, streamOptions?.maxOutputTokensOverride);
      retryState.maxOutputTokensLimit ??= requestMaxOutputTokens;
      const maxOutputTokens = Math.min(retryState.maxOutputTokensOverride ?? requestMaxOutputTokens, requestMaxOutputTokens);
      const createParams: OpenAI.Chat.ChatCompletionCreateParamsStreaming = {
        model: wireModel,
        messages: fullMessages,
        ...(openaiTools.length > 0 ? { tools: openaiTools } : {}),
        ...serializeOpenAICompatMaxOutputTokens(
          this.getEffectiveMaxOutputTokensField(model),
          maxOutputTokens,
        ),
        stream: true,
        ...(this.config.promptCacheAffinity === true
          && streamOptions?.promptCacheKey
          && !resolvePromptCacheDisabled()
          ? { prompt_cache_key: streamOptions.promptCacheKey }
          : {}),
      };
      if (openaiTools.length > 0 && forcedToolName && shouldForceToolChoice) {
        createParams.tool_choice = {
          type: 'function',
          function: { name: forcedToolName },
        };
      } else if (shouldDisableToolChoice) {
        createParams.tool_choice = 'none';
      }

      const client = await this.getClient();
      let stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> | undefined;
      let lastError: unknown;

      for (const { capability, reasoning: attemptReasoning } of attempts) {
        while (!stream) {
          const attemptParams: OpenAI.Chat.ChatCompletionCreateParamsStreaming = {
            ...createParams,
          };

          if (includeUsage) {
            attemptParams.stream_options = { include_usage: true };
          }

          this.resetReasoningCapabilityParams(
            attemptParams as unknown as Record<string, unknown>,
          );
          this.applyReasoningCapability(
            attemptParams,
            model,
            capability,
            attemptReasoning,
            retryState.suppressReasoningEffort,
            maxOutputTokens,
          );

          if (this.skipRejectedReasoning(attemptParams, model, streamOptions, reasoningResolution)) break;
          reasoningResolution.sentEffort = this.sentReasoningEffort(attemptParams);
          try {
            const requestTimeout = streamOptions?.requestTimeoutMs ?? this.config.requestTimeoutMs;
            stream = await client.chat.completions.create(
              await prepareProviderPayload(attemptParams),
              { ...(signal ? { signal } : {}), ...(requestTimeout !== undefined ? { timeout: requestTimeout } : {}), maxRetries: 0 },
            ).catch(error => { recordRejectedImage(error, attemptParams); throw error; });
          } catch (error) {
            if (retryState.callerCallbackThrew || isCallerCallbackError(error)) throw error;
            const rejected = this.recordReasoningRejection(error, attemptParams, model, trackedOptions, reasoningResolution);
            const isStreamOptionsRejection = includeUsage
              && this.shouldFallbackForSpecificReasoningError(error, 'stream_options', 'include_usage');
            if (this.tryRetryWithoutToolChoiceNone(
              error,
              createParams,
              rejected || isStreamOptionsRejection,
              shouldDisableToolChoice,
              signal,
              streamOptions?.singleAttempt,
            )) {
              shouldDisableToolChoice = false;
              continue;
            }
            if (streamOptions?.singleAttempt) throw error;
            if (rejected) { lastError = error; break; }
            lastError = error;
            if (shouldForceToolChoice && this.shouldFallbackForForcedToolChoiceError(error)) {
              shouldForceToolChoice = false;
              delete createParams.tool_choice;
              this.logStreamDiagnostic(
                `[${this.name}] upstream rejected forced tool_choice; retrying without forced tool choice`,
              );
              continue;
            }
            if (isStreamOptionsRejection) {
              includeUsage = false;
              continue;
            }
            throw error;
          }
        }

        if (stream) {
          break;
        }
      }

      if (!stream) {
        throw lastError ?? new KodaXProviderError(
          'All reasoning capability attempts failed without a captured error',
          this.name,
        );
      }

      let prevChunkTime = Date.now();
      let stallCount = 0;
      let totalStallMs = 0;
      const STALL_THRESHOLD_MS = 30_000;

      for await (const chunk of stream) {
        providerStreamEvent(chunk);
        // 检查是否被中断 (双重保险)
        if (signal?.aborted) {
          throw new DOMException('Request aborted', 'AbortError');
        }

        // Stall detection: passive diagnostic logging when gap > 30s.
        const now = Date.now();
        const gapMs = now - prevChunkTime;
        if (gapMs > STALL_THRESHOLD_MS) {
          stallCount++;
          totalStallMs += gapMs;
          this.logStreamDiagnostic(`[Stream] stall detected: ${Math.round(gapMs / 1000)}s gap`, {
            stallCount, totalStallMs,
          });
        }
        prevChunkTime = now;

        // Keep idle timers alive on every SSE chunk.
        trackedOptions?.onHeartbeat?.();

        usage = withCacheWritePartition(normalizeOpenAIUsage(chunk.usage as OpenAIUsageLike)) ?? usage;

        const choice = chunk.choices[0];
        const delta = choice?.delta;

        // Issue 084 fix: Track finish_reason to detect stream completion
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
          if (process.env.KODAX_DEBUG_STREAM) {
            const duration = Date.now() - streamStartTime;
            this.logStreamDiagnostic(`[Stream] finish_reason: ${finishReason} after ${duration}ms`);
          }
        }

        if (delta?.content) {
          textContent += delta.content;
          trackedOptions?.onTextDelta?.(delta.content);
        }
        const reasoningDelta = reasoningOutput.append(delta, true);
        if (reasoningDelta) {
          trackedOptions?.onThinkingDelta?.(reasoningDelta);
        }
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            const existing = toolCallsMap.get(tc.index) ?? { id: '', name: '', arguments: '' };
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name = tc.function.name;
            if (tc.function?.arguments) {
              existing.arguments += tc.function.arguments;
              trackedOptions?.onToolInputDelta?.(
                existing.name,
                tc.function.arguments,
                existing.id ? { toolId: existing.id } : undefined,
              );
            }
            toolCallsMap.set(tc.index, existing);
          }
        }
      }

      // Issue 084 fix: Validate stream completed successfully
      // If finish_reason was never received, the stream was likely interrupted
      if (!finishReason) {
        const duration = Date.now() - streamStartTime;

        if (signal?.aborted) {
          const reason = signal.reason instanceof Error
            ? signal.reason.message
            : typeof signal.reason === 'string'
              ? signal.reason
              : 'Request aborted';
          this.logStreamDiagnostic('[Stream] Stream ended after abort before finish_reason:', {
            duration,
            reason,
            textContentLength: textContent.length,
            toolCallsCount: toolCallsMap.size
          });
          throw new DOMException(reason, 'AbortError');
        }

        const error = new Error(
          `Stream incomplete: finish_reason not received. ` +
          `Duration: ${duration}ms. ` +
          `This may indicate a network disconnection or API timeout.`
        );
        error.name = 'StreamIncompleteError';
        this.logStreamDiagnostic('[Stream] Incomplete stream detected:', {
          duration,
          textContentLength: textContent.length,
          toolCallsCount: toolCallsMap.size
        });
        throw error;
      }
      // Gateways such as OpenRouter end the stream this way when the upstream
      // model fails mid-reply; the partial content is not a finished answer.
      if (finishReason === 'error') {
        const error = new Error('Stream incomplete: the provider ended the stream with finish_reason "error".');
        error.name = 'StreamIncompleteError';
        throw error;
      }

      const textBlocks: KodaXTextBlock[] = textContent ? [{ type: 'text', text: textContent }] : [];
      const toolBlocks: KodaXToolUseBlock[] = [];
      const thinkingBlocks = reasoningOutput.blocks({ provider: this.name, model: wireModel, baseUrl: this.getBaseUrl(),
        ...(this.getRequestCredentialFingerprint() ? { credentialScope: this.getRequestCredentialFingerprint() } : {}) });
      if (reasoningOutput.text) trackedOptions?.onThinkingEnd?.(reasoningOutput.text);
      // `_salvaged` = strict parse failed (kept on a clean stop so a mutating
      // tool's malformed payload is still gated downstream). `_truncated` adds
      // "and the stop was NOT clean" (`length`/ambiguous), which is unsafe for
      // any tool. The execute-vs-retry decision (incl. the read-only clean-stop
      // allowance) is made by checkIncompleteToolCalls.
      const cleanStop = isCleanStop(finishReason ?? undefined);
      for (const [, tc] of toolCallsMap) {
        if (tc.id && tc.name) {
          const parsed = parseToolInputWithSalvageTracked(tc.arguments);
          const salvageFlags = parsed.salvaged
            ? (cleanStop ? { _salvaged: true } : { _salvaged: true, _truncated: true })
            : {};
          toolBlocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: parsed.value,
            ...salvageFlags,
          });
        } else {
          // Drop a tool_call missing id/name (cannot be paired with a
          // tool_result → would 400). Never drop silently: log it as an
          // anomaly (mirrors the Anthropic-side `[Tool Block Invalid]` log) so
          // a provider emitting malformed blocks is diagnosable. Gate behind
          // KODAX_DEBUG_TOOL_STREAM: a bare console.error mid-stream writes
          // below Ink's live region and corrupts the TUI (same class as the
          // compaction-stderr bug fixed in 123fba0f).
          if (process.env.KODAX_DEBUG_TOOL_STREAM) {
            console.error('[Tool Block Invalid] Dropped tool_call missing id or name:', {
              id: JSON.stringify(tc.id),
              name: JSON.stringify(tc.name),
              argsLength: tc.arguments?.length ?? 0,
            });
          }
        }
      }
      if (reasoningResolution.requestedEffort !== 'auto'
        && reasoningResolution.requestedEffort !== reasoningResolution.sentEffort
        && reasoningResolution.fallbacks.length === 0) {
        reasoningResolution.fallbacks.push({ effort: reasoningResolution.requestedEffort, reason: 'profile' });
      }
      trackedOptions?.onReasoningResolved?.(reasoningResolution);
      return { textBlocks, toolBlocks, thinkingBlocks, usage, stopReason: finishReason ?? undefined, reasoningResolution };
    }, signal, streamOptions?.singleAttempt ? 1 : 3, streamOptions?.onRateLimit, streamOptions?.onRetryAfter, { model, tools, sessionId: streamOptions?.sessionId });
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
    const model = streamOptions?.modelOverride ?? this.config.model;
    const normalizedReasoning = this.normalizeReasoning(reasoning);
    const reasoningResolution: KodaXReasoningResolution = {
      provider: this.name, model,
      requestedEffort: normalizedReasoning.effortSource === 'omitted' ? 'auto' : normalizedReasoning.effort ?? 'auto',
      verified: false, fallbacks: [],
    };
    return this.withRateLimit(async (retryState) => {
      const trackedOptions = this.trackDeliveredCallbacks(streamOptions, retryState);
      // FEATURE_116 (v0.7.37): strip cache-boundary markers (see stream()).
      const cleanMessages = this.stripCacheBoundariesFromMessages(messages);
      const { system: mergedSystem, rest: nonSystemMessages } =
        this.normalizeSystemForWire(system, cleanMessages);
      const wireModel = this.getWireModelId(model);
      const fullMessages = appendOpenAIEphemeralSuffix([
        { role: 'system', content: mergedSystem },
        ...await this.convertMessages(nonSystemMessages, model),
      ], streamOptions?.ephemeralSuffix?.content);
      const openaiTools = openAIChatTools(withoutPreferredToolConstraints(tools, retryState.disablePreferredToolConstraints), this.getToolCapabilities(model), this.name);
      const forcedToolName = streamOptions?.forcedToolName;
      let shouldForceToolChoice = openaiTools.length > 0 && Boolean(forcedToolName);
      let shouldDisableToolChoice = openaiTools.length > 0 && !forcedToolName && streamOptions?.toolChoice === 'none';

      const attempts = this.reasoningAttempts(normalizedReasoning, model);
      const requestMaxOutputTokens = this.getEffectiveMaxOutputTokens(model, streamOptions?.maxOutputTokensOverride);
      retryState.maxOutputTokensLimit ??= requestMaxOutputTokens;
      const maxOutputTokens = Math.min(retryState.maxOutputTokensOverride ?? requestMaxOutputTokens, requestMaxOutputTokens);
      const createParams: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
        model: wireModel,
        messages: fullMessages,
        ...(openaiTools.length > 0 ? { tools: openaiTools } : {}),
        ...serializeOpenAICompatMaxOutputTokens(
          this.getEffectiveMaxOutputTokensField(model),
          maxOutputTokens,
        ),
        ...(this.config.promptCacheAffinity === true
          && streamOptions?.promptCacheKey
          && !resolvePromptCacheDisabled()
          ? { prompt_cache_key: streamOptions.promptCacheKey }
          : {}),
      };
      if (openaiTools.length > 0 && forcedToolName && shouldForceToolChoice) {
        createParams.tool_choice = {
          type: 'function',
          function: { name: forcedToolName },
        };
      } else if (shouldDisableToolChoice) {
        createParams.tool_choice = 'none';
      }

      let response: OpenAI.Chat.Completions.ChatCompletion | undefined;
      let lastError: unknown;

      const client = await this.getClient();
      for (const { capability, reasoning: attemptReasoning } of attempts) {
        // Mirror the stream() path: an inner `while (!response)` so a
        // forced-tool-choice rejection retries the SAME capability without
        // tool_choice. A flat for+continue would instead skip to the next
        // capability — and with a single-element `attempts` (reasoning off)
        // the tool_choice fallback would never re-attempt at all.
        while (!response) {
          const attemptParams: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
            ...createParams,
          };

          this.resetReasoningCapabilityParams(
            attemptParams as unknown as Record<string, unknown>,
          );
          this.applyReasoningCapability(
            attemptParams as unknown as OpenAI.Chat.ChatCompletionCreateParamsStreaming,
            model,
            capability,
            attemptReasoning,
            retryState.suppressReasoningEffort,
            maxOutputTokens,
          );

          if (this.skipRejectedReasoning(attemptParams, model, streamOptions, reasoningResolution)) break;
          reasoningResolution.sentEffort = this.sentReasoningEffort(attemptParams);
          try {
            const requestTimeout = streamOptions?.requestTimeoutMs ?? this.config.requestTimeoutMs;
            response = await client.chat.completions.create(
              await prepareProviderPayload(attemptParams),
              { ...(signal ? { signal } : {}), ...(requestTimeout !== undefined ? { timeout: requestTimeout } : {}), maxRetries: 0 },
            ).catch(error => { recordRejectedImage(error, attemptParams); throw error; }) as OpenAI.Chat.Completions.ChatCompletion;
          } catch (error) {
            if (retryState.callerCallbackThrew || isCallerCallbackError(error)) throw error;
            const rejected = this.recordReasoningRejection(error, attemptParams, model, trackedOptions, reasoningResolution);
            if (this.tryRetryWithoutToolChoiceNone(
              error,
              createParams,
              rejected,
              shouldDisableToolChoice,
              signal,
              streamOptions?.singleAttempt,
            )) {
              shouldDisableToolChoice = false;
              continue;
            }
            if (streamOptions?.singleAttempt) throw error;
            if (rejected) { lastError = error; break; }
            lastError = error;
            if (shouldForceToolChoice && this.shouldFallbackForForcedToolChoiceError(error)) {
              shouldForceToolChoice = false;
              delete createParams.tool_choice;
              this.logStreamDiagnostic(
                `[${this.name}] upstream rejected forced tool_choice; retrying without forced tool choice`,
              );
              continue;
            }
            throw error;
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

      const choice = response.choices[0];
      const message = choice?.message;
      const textContent = extractOpenAIMessageText(message?.content);
      const reasoningOutput = new OpenAIReasoningAccumulator();
      const reasoningContent = reasoningOutput.append(message);
      const cleanStop = isCleanStop(choice?.finish_reason ?? undefined);
      const toolBlocks: KodaXToolUseBlock[] = (message?.tool_calls ?? [])
        .filter(isOpenAIFunctionToolCall)
        .map((toolCall) => {
          const parsed = parseToolInputWithSalvageTracked(toolCall.function.arguments);
          const salvageFlags = parsed.salvaged
            ? (cleanStop ? { _salvaged: true } : { _salvaged: true, _truncated: true })
            : {};
          return {
            type: 'tool_use' as const,
            id: toolCall.id,
            name: toolCall.function.name,
            input: parsed.value,
            ...salvageFlags,
          };
        });

      if (textContent) {
        trackedOptions?.onTextDelta?.(textContent);
      }

      const textBlocks: KodaXTextBlock[] = textContent ? [{ type: 'text', text: textContent }] : [];
      const thinkingBlocks = reasoningOutput.blocks({ provider: this.name, model: wireModel, baseUrl: this.getBaseUrl(),
        ...(this.getRequestCredentialFingerprint() ? { credentialScope: this.getRequestCredentialFingerprint() } : {}) });
      if (reasoningContent) {
        trackedOptions?.onThinkingDelta?.(reasoningContent);
        trackedOptions?.onThinkingEnd?.(reasoningContent);
      }

      if (reasoningResolution.requestedEffort !== 'auto'
        && reasoningResolution.requestedEffort !== reasoningResolution.sentEffort
        && reasoningResolution.fallbacks.length === 0) {
        reasoningResolution.fallbacks.push({ effort: reasoningResolution.requestedEffort, reason: 'profile' });
      }
      trackedOptions?.onReasoningResolved?.(reasoningResolution);
      return {
        reasoningResolution,
        textBlocks,
        toolBlocks,
        thinkingBlocks,
        usage: withCacheWritePartition(normalizeOpenAIUsage(response.usage as OpenAIUsageLike)),
        stopReason: choice?.finish_reason ?? undefined,
      };
    }, signal, streamOptions?.singleAttempt ? 1 : 3, streamOptions?.onRateLimit, streamOptions?.onRetryAfter, { model, tools, sessionId: streamOptions?.sessionId });
  }

  private serializeAssistantMessage(
    contentBlocks: KodaXContentBlock[],
    model?: string,
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    const text = contentBlocks
      .filter((block): block is KodaXTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    const toolCalls = contentBlocks
      .filter((block): block is KodaXToolUseBlock => block.type === 'tool_use')
      .map((block) => ({
        id: block.id,
        type: 'function' as const,
        function: {
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        },
      }));
    const thinking = contentBlocks
      .filter(
        (
          block,
        ): block is KodaXThinkingBlock | KodaXRedactedThinkingBlock =>
          block.type === 'thinking' || block.type === 'redacted_thinking',
      )
      .map((block) => block.type === 'thinking' ? replayableReasoning(block.thinking) : '')
      .filter(Boolean)
      .join('\n\n');

    // Track presence (not just non-empty thinking string) so that turns
    // carrying only a redacted_thinking block also survive — they have no
    // serializable content but must still occupy an assistant slot to keep
    // user/assistant alternation valid for cross-provider history replay.
    const hasAnyThinking = contentBlocks.some(
      (block) => block.type === 'thinking' || block.type === 'redacted_thinking',
    );

    // An empty-text marker (`{ type: 'text', text: '' }`) is the honest
    // in-history representation of a turn that produced no visible content
    // (hidden-tool-only turn, sanitized thinking-only turn). It must NOT be
    // dropped: returning [] erases the assistant slot and can leave
    // user,user adjacency that some gateways reject. "Has a text block (even
    // empty)" means the turn must occupy a slot and falls through to the
    // wire-only '...' fallback below — mirroring the Anthropic empty guard.
    const hasTextBlock = contentBlocks.some((block) => block.type === 'text');

    // Only a GENUINELY empty turn (no text block at all, no tools, no
    // thinking) is dropped. Thinking-only and empty-text-marker turns survive
    // — dropping them breaks user/assistant alternation and erases
    // reasoning_content the next replay needs.
    if (!text && toolCalls.length === 0 && !hasAnyThinking && !hasTextBlock) {
      return [];
    }

    // text → send text; tool-only → null (per OpenAI spec); thinking-only,
    // redacted-only, or empty-text-marker → '...' placeholder so gateways
    // don't reject null/empty content without tool_calls. The placeholder is
    // wire-only, never written back into KodaX history. The actual thinking,
    // if any, rides on reasoning_content below (redacted blocks contribute
    // none).
    let content: string | null;
    if (text) {
      content = text;
    } else if (toolCalls.length > 0) {
      content = null;
    } else {
      content = '...';
    }

    const message: Record<string, unknown> = {
      role: 'assistant',
      content,
    };

    if (toolCalls.length > 0) {
      message.tool_calls = toolCalls;
    }

    // DeepSeek V4 rejects replay turns that drop reasoning_content (400
    // "must be passed back to the API"). The strict reading of that
    // contract is *every* assistant turn in a thinking-mode request must
    // carry the field — including turns that produced no thinking
    // content (short text replies, follow-up tool turns, redacted-only
    // turns, pre-thinking history, cross-provider history before a
    // /model switch). Conditioning the attach on `thinking` being
    // non-empty was the original gap: it covered "history has thinking
    // → echo it" but missed "history has no thinking → still need the
    // field present". Always attach when the flag is set; default to
    // empty string when no thinking text is available, so any provider
    // opting into the flag (Qwen/Zhipu/Kimi/MiniMax all share the same
    // field convention) gets the same "field-present" invariant.
    if (this.getEffectiveReplayReasoningContent(model)) {
      message.reasoning_content = thinking || '';
    }

    const replay = contentBlocks.flatMap(block => block.type === 'thinking' && block.openaiReasoning
      ? [block.openaiReasoning] : []).filter(data => data.provider === this.name
        && data.model === this.getWireModelId(model) && data.baseUrl === this.getBaseUrl()
        && data.credentialScope === this.getRequestCredentialFingerprint());
    const details = replay.flatMap(data => data.details ?? []);
    if (details.length > 0) message.reasoning_details = details;
    if (replay.some(data => data.reasoning !== undefined)) {
      message.reasoning = replay.map(data => data.reasoning ?? '').join('');
    }
    return [message as unknown as OpenAI.Chat.ChatCompletionMessageParam];
  }

  private async serializeToolResult(
    block: KodaXToolResultBlock,
    attachments: ToolResultImages,
    model?: string,
  ): Promise<OpenAI.Chat.ChatCompletionToolMessageParam> {
    const text: string[] = [];
    const media: Array<Record<string, unknown>> = [];
    let hasImages = false;
    let hasVideos = false;
    const multimodal = this.getCapabilityProfile(model).multimodalSupport;
    const supportsImages = multimodal === 'image-input' || multimodal === 'full';
    const supportsVideos = this.supportsVideoInput(model);
    const maxVideoBytes = this.getMaxVideoBytes(model);
    if (typeof block.content === 'string') text.push(block.content);
    else for (const item of block.content) {
      if (item.type === 'text') {
        text.push(item.text);
      } else if (item.type === 'image') {
        if (supportsImages) {
          const image = await prepareImageBlock(item);
          if ('placeholder' in image) text.push(image.placeholder);
          else {
            if (image.notice) text.push(image.notice);
            media.push({ type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } });
            hasImages = true;
          }
        } else {
          text.push(await isImageFileMissing(item.path)
            ? MISSING_IMAGE_PLACEHOLDER : UNSUPPORTED_TOOL_RESULT_IMAGE_PLACEHOLDER);
        }
      } else if (item.type === 'video') {
        if (!supportsVideos) {
          text.push(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
        } else {
          const video = await prepareVideoBlock(item, maxVideoBytes);
          if ('placeholder' in video) {
            text.push(video.placeholder);
          } else {
            media.push({
              type: 'video_url',
              video_url: { url: `data:${video.mediaType};base64,${video.data}` },
            });
            hasVideos = true;
          }
        }
      }
    }
    if (hasImages && !hasVideos) {
      text.push('[Images from this tool result follow in a user message.]');
    } else if (hasVideos && !hasImages) {
      text.push('[Videos from this tool result follow in a user message.]');
    } else if (hasImages && hasVideos) {
      text.push('[Media from this tool result follow in a user message.]');
    }
    const message: OpenAI.Chat.ChatCompletionToolMessageParam = {
      role: 'tool', tool_call_id: block.tool_use_id, content: text.join('\n'),
    };
    if (media.length > 0) {
      const label = hasImages && !hasVideos
        ? `Images from tool result ${block.tool_use_id}:`
        : hasVideos && !hasImages
          ? `Videos from tool result ${block.tool_use_id}:`
          : `Media from tool result ${block.tool_use_id}:`;
      attachments.set(message, {
        role: 'user',
        content: [
          { type: 'text', text: label },
          ...media,
        ],
      } as unknown as OpenAI.Chat.ChatCompletionUserMessageParam);
    }
    return message;
  }

  private async serializeUserMessage(
    contentBlocks: KodaXContentBlock[],
    attachments: ToolResultImages,
    model?: string,
  ): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
    const results: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    const text = contentBlocks
      .filter((block): block is KodaXTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    const mediaBlocks = contentBlocks.filter(
      (block): block is Extract<KodaXContentBlock, { type: 'image' | 'video' }> =>
        block.type === 'image' || block.type === 'video',
    );

    for (const block of contentBlocks) {
      if (block.type === 'tool_result') {
        // Images travel only with the result selected by history repair;
        // orphan/duplicate results must not leave image-only user messages.
        results.push(await this.serializeToolResult(block, attachments, model));
      }
    }

    if (mediaBlocks.length === 0) {
      if (text) {
        results.push({
          role: 'user',
          content: text,
        });
      }
      return results;
    }

    const content: Array<Record<string, unknown>> = [];
    if (text) {
      content.push({
        type: 'text',
        text,
      });
    }
    const supportsVideo = this.supportsVideoInput(model);
    const maxVideoBytes = this.getMaxVideoBytes(model);
    for (const block of mediaBlocks) {
      if (block.type === 'video') {
        if (!supportsVideo) {
          content.push({ type: 'text', text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER });
          continue;
        }
        const video = await prepareVideoBlock(block, maxVideoBytes);
        if ('placeholder' in video) {
          content.push({ type: 'text', text: video.placeholder });
        } else {
          content.push({
            type: 'video_url',
            video_url: {
              url: `data:${video.mediaType};base64,${video.data}`,
            },
          });
        }
        continue;
      }
      if (this.getModelDescriptor(model)?.multimodalSupport === 'none') {
        content.push({ type: 'text', text: UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER });
        continue;
      }
      const image = await prepareImageBlock(block);
      if ('placeholder' in image) {
        content.push({
          type: 'text',
          text: image.placeholder,
        });
      } else {
        if (image.notice) content.push({ type: 'text', text: image.notice });
        content.push({
          type: 'image_url',
          image_url: {
            url: `data:${image.mediaType};base64,${image.data}`,
          },
        });
      }
    }

    results.push({
      role: 'user',
      content,
    } as unknown as OpenAI.Chat.ChatCompletionMessageParam);

    return results;
  }

  private serializeSystemMessage(
    content: string | KodaXContentBlock[],
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    if (typeof content === 'string') {
      return [{
        role: 'system',
        content,
      } as unknown as OpenAI.Chat.ChatCompletionMessageParam];
    }

    const text = content
      .filter((block): block is KodaXTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n');

    return text
      ? [{
          role: 'system',
          content: text,
        } as unknown as OpenAI.Chat.ChatCompletionMessageParam]
      : [];
  }

  private async convertMessages(
    messages: KodaXMessage[],
    model?: string,
  ): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
    const converted: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    const attachments: ToolResultImages = new Map();

    for (const message of withoutReplayArtifacts(messages)) {
      if (message.role === 'system') {
        converted.push(...this.serializeSystemMessage(message.content));
        continue;
      }

      if (typeof message.content === 'string') {
        converted.push({
          role: message.role,
          content: message.content,
          ...(message.role === 'assistant' && this.getEffectiveReplayReasoningContent(model)
            ? { reasoning_content: '' }
            : {}),
        } as unknown as OpenAI.Chat.ChatCompletionMessageParam);
        continue;
      }

      if (message.role === 'assistant') {
        converted.push(...this.serializeAssistantMessage(message.content, model));
        continue;
      }

      converted.push(...await this.serializeUserMessage(message.content, attachments, model));
    }

    return this.repairToolCallHistory(converted, attachments);
  }

  private repairToolCallHistory(
    messages: OpenAI.Chat.ChatCompletionMessageParam[],
    attachments: ToolResultImages,
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    // Pairing scope mirrors the Anthropic side: an assistant tool_calls turn
    // owns everything up to the NEXT assistant message. Real tool messages
    // are hoisted next to their calls in call order — real output is never
    // discarded; calls with no result anywhere in scope get the synthetic
    // "status unknown" tool message. Foreign/duplicate tool messages are
    // dropped. Never mutates the input array.
    const repaired: OpenAI.Chat.ChatCompletionMessageParam[] = [];
    let openCallIds = new Set<string>();
    let index = 0;

    while (index < messages.length) {
      const message = messages[index]!;
      const role = getWireRole(message);

      if (role === 'assistant') {
        const toolCalls = getAssistantWireToolCalls(message) ?? [];
        openCallIds = new Set(toolCalls.map((toolCall) => toolCall.id));
        const assistant = rewriteAssistantWireToolCalls(message, toolCalls);

        if (toolCalls.length === 0) {
          repaired.push(assistant);
          index += 1;
          continue;
        }

        const answerById = new Map<string, OpenAI.Chat.ChatCompletionMessageParam>();
        const carried: OpenAI.Chat.ChatCompletionMessageParam[] = [];
        let cursor = index + 1;
        while (cursor < messages.length && getWireRole(messages[cursor]!) !== 'assistant') {
          const m2 = messages[cursor]!;
          if (getWireRole(m2) === 'tool') {
            const toolCallId = getToolWireCallId(m2);
            if (toolCallId !== undefined && openCallIds.has(toolCallId)) {
              if (!answerById.has(toolCallId)) {
                answerById.set(toolCallId, m2);
                const images = attachments.get(m2);
                if (images) carried.push(images);
              }
            }
            // Foreign and duplicate results cannot be carried as user messages.
          } else {
            carried.push(m2);
          }
          cursor += 1;
        }

        repaired.push(assistant);
        for (const toolCall of toolCalls) {
          repaired.push(answerById.get(toolCall.id) ?? {
            role: 'tool',
            tool_call_id: toolCall.id,
            content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          } as OpenAI.Chat.ChatCompletionToolMessageParam);
        }
        repaired.push(...carried);
        index = cursor;
        continue;
      }

      // Tool messages that answer nothing are dropped; everything else
      // passes through.
      if (role === 'tool') {
        index += 1;
        continue;
      }

      repaired.push(message);
      index += 1;
    }

    return repaired;
  }
}
