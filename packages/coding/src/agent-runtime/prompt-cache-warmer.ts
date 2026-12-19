/**
 * FEATURE_316: keep the provider's prompt cache warm, after pi's cache warmer.
 *
 * Each completed model request is remembered. When no newer request goes out
 * before its cache entry would expire, the request is resent with a one-token
 * output cap. Each refresh must be expected to save at least five cents: certain
 * to pay off while the Run is active, worth a 15% chance once a root Run has
 * ended and the Session waits for its next message. The resend goes out as
 * purpose `cache_refresh`, so Session statistics count it apart from model
 * turns, and its reply never reaches the transcript or the model context.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  CACHE_WARMING_MAX_RUN_AGE_MS,
  cacheRefreshDelayMs,
  cacheRefreshMaxOutputTokens,
  cacheRefreshPrices,
  decideCacheWarming,
  getCostRate,
  getCostRateBasis,
  getRunScopedConfig,
  hasScopedProviderCredentialAuthority,
  isLocalProviderBaseUrl,
  promptCacheLifetime,
  promptCacheLifetimeMs,
  replaysWithOutputCap,
  resolveCacheWarmingMode,
  resolvePromptCacheDisabled,
  withProviderRequestCredential,
  type CacheRefreshPrices,
  type CacheWarmingPhase,
  type KodaXBaseProvider,
  type KodaXContentBlock,
  type KodaXGenerationSource,
  type KodaXMessage,
  type KodaXProviderStreamOptions,
  type KodaXReasoningRequest,
  type KodaXStreamResult,
  type KodaXTokenUsage,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';
import type { KodaXOptions } from '../types.js';

type WarmableProvider = Pick<KodaXBaseProvider, 'name' | 'stream' | 'getModel' | 'getCacheCapabilities'
  | 'getReasoningCapability' | 'getReasoningProfile'> & {
  readonly getBaseProvider?: () => string | undefined;
  readonly getBaseUrl?: () => string | undefined;
  readonly getGenerationSource?: (model?: string) => KodaXGenerationSource | undefined;
};

type RunContext = <R>(fn: () => R) => R;

interface ModelRequest {
  readonly provider: WarmableProvider;
  readonly messages: KodaXMessage[];
  readonly tools: KodaXToolDefinition[];
  readonly system: string;
  readonly reasoning: boolean | KodaXReasoningRequest | undefined;
  readonly options: KodaXProviderStreamOptions;
}

/** Last completed root model request for a Session, reused by next-step suggestions for cache hits. */
export interface RecordedSessionModelRequest {
  readonly provider: WarmableProvider;
  readonly messages: readonly KodaXMessage[];
  readonly tools: readonly KodaXToolDefinition[];
  readonly system: string;
  readonly reasoning: boolean | KodaXReasoningRequest | undefined;
  readonly options: KodaXProviderStreamOptions;
  readonly usage?: KodaXTokenUsage;
  readonly sentAt: number;
  readonly completedAt: number;
  readonly assistantContent: readonly KodaXContentBlock[];
}

interface WarmTarget extends ModelRequest {
  readonly sentAt: number;
  readonly lifetimeMs: number;
  readonly delayMs: number;
  readonly prices: CacheRefreshPrices;
  readonly maxOutputTokens: number;
  /** The async context of the Run that sent the request: its credentials, config and observers. */
  readonly context: RunContext;
  /** When the entry was last read or written: the real request, then each refresh. */
  touchedAt: number;
  /** Idle refreshes completed and cumulative idle USD spent since the Run settled. */
  idleRefreshCount: number;
  idleSpentUsd: number;
}

interface PromptCacheWarmer {
  /** Session id for root warmers (undefined for child/nested warmers). */
  readonly sessionId?: string;
  /** True while the warmer is keeping an idle Session warm after its Run settled. */
  readonly idle: boolean;
  /** A Run starts using this warmer; refreshes run in its async context. */
  enter(context: RunContext): void;
  /** A real request starts: it reads the entry itself, so no refresh goes out meanwhile. */
  requestStarted(): void;
  /** The request ended; when it completed, its entry is the one to keep warm. */
  requestEnded(completed?: { request: ModelRequest; sentAt: number; promptTokens: number | undefined }): void;
  /** The Run ended. `idle` keeps warming while the Session waits for its next Run. */
  settle(idle: boolean): void;
  cancel(): void;
  readonly active: boolean;
}

/** `onIdleStop` runs when warming ends after the Run, so the Session can let the warmer go. */
function createPromptCacheWarmer(
  onIdleStop?: (warmer: PromptCacheWarmer) => void,
  sessionId?: string,
): PromptCacheWarmer {
  let target: WarmTarget | undefined;
  let context: RunContext | undefined;
  let phase: CacheWarmingPhase = 'run';
  let requests = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: AbortController | undefined;

  const disarm = (): void => {
    if (timer) clearTimeout(timer);
    timer = undefined;
  };
  const stop = (): void => {
    target = undefined;
    disarm();
    if (phase === 'idle') onIdleStop?.(self);
  };
  const arm = (): void => {
    disarm();
    const armed = target;
    if (!armed || requests > 0 || inFlight) return;
    const due = armed.touchedAt + armed.delayMs;
    // Refreshes never extend this window: it counts from the last real request.
    const maxAge = phase === 'idle' ? CACHE_WARMING_MAX_IDLE_AGE_MS : CACHE_WARMING_MAX_RUN_AGE_MS;
    if (due > armed.sentAt + maxAge) { stop(); return; }
    timer = setTimeout(() => { void armed.context(() => refresh(armed)); }, Math.max(0, due - Date.now()));
    timer.unref?.();
  };
  const refresh = async (armed: WarmTarget): Promise<void> => {
    timer = undefined;
    if (target !== armed || requests > 0) return;
    // A timer that fires late (sleep, a blocked event loop) keeps half the margin for the
    // request itself; later than that the entry is likely gone and a resend would rewrite it.
    if (Date.now() > armed.touchedAt + armed.delayMs + (armed.lifetimeMs - armed.delayMs) / 2) { stop(); return; }
    const mode = resolveCacheWarmingMode();
    if (mode === 'off' || (mode === 'run' && phase === 'idle')) { stop(); return; }
    if (decideCacheWarming(armed.prices, phase, {
      spentUsd: armed.idleSpentUsd,
      refreshCount: armed.idleRefreshCount,
    }).action === 'stop') { stop(); return; }
    // A borrowed key ends with the Run or operation that borrowed it; asking for it would only fail.
    if (hasScopedProviderCredentialAuthority(armed.provider.name) === false) { stop(); return; }
    const controller = new AbortController();
    inFlight = controller;
    const startedAt = Date.now();
    try {
      await withProviderRequestCredential(armed.provider, 'cache_refresh', controller.signal, signal =>
        armed.provider.stream(armed.messages, armed.tools, armed.system, armed.reasoning,
          { ...armed.options, maxOutputTokensOverride: armed.maxOutputTokens, singleAttempt: true, signal }, signal));
      armed.touchedAt = startedAt;
      if (phase === 'idle') {
        armed.idleRefreshCount += 1;
        armed.idleSpentUsd += armed.prices.refresh;
      }
    } catch {
      // Best effort: the provider observation already records the failed request in the
      // Session statistics, and the Run must not notice. A retry would come after the entry
      // expired and pay for a rewrite, so warming stops here.
      if (target === armed) stop();
      return;
    } finally {
      if (inFlight === controller) inFlight = undefined;
    }
    arm();
  };

  const self: PromptCacheWarmer = {
    sessionId,
    get idle() {
      return phase === 'idle';
    },
    enter(runContext) {
      context = runContext;
      phase = 'run';
      if (target) {
        target.idleRefreshCount = 0;
        target.idleSpentUsd = 0;
      }
    },
    requestStarted() {
      requests += 1;
      disarm();
    },
    requestEnded(completed) {
      requests = Math.max(0, requests - 1);
      if (completed && context) {
        // The newest request replaces the older entry even when it cannot be warmed itself.
        const entry = rememberable(completed.request, completed.promptTokens);
        target = entry && {
          ...completed.request,
          ...entry,
          context,
          sentAt: completed.sentAt,
          touchedAt: completed.sentAt,
          idleRefreshCount: 0,
          idleSpentUsd: 0,
        };
      }
      arm();
    },
    settle(idle) {
      context = undefined;
      if (!idle || !target || resolveCacheWarmingModeIn(target) !== 'idle') { stop(); return; }
      phase = 'idle';
      target.idleRefreshCount = 0;
      target.idleSpentUsd = 0;
      arm();
    },
    cancel() {
      stop();
      inFlight?.abort();
    },
    get active() {
      return target !== undefined || inFlight !== undefined;
    },
  };
  return self;
}

function resolveCacheWarmingModeIn(target: WarmTarget): ReturnType<typeof resolveCacheWarmingMode> {
  return target.context(() => resolveCacheWarmingMode());
}

/** Lifetime, timing and prices of a request's entry; undefined when it cannot or should not be warmed. */
function rememberable(request: ModelRequest, promptTokens: number | undefined) {
  if (resolveCacheWarmingMode() === 'off') return undefined;
  if (isLocalProviderBaseUrl(request.provider.getBaseUrl?.())) return undefined;
  const model = request.options.modelOverride ?? request.provider.getModel();
  const lifetime = promptCacheLifetime(request.provider.getCacheCapabilities(model),
    request.options.cacheRetention, resolvePromptCacheDisabled());
  if (!lifetime || !replaysWithOutputCap(request.provider, model, request.reasoning)) return undefined;
  const lifetimeMs = promptCacheLifetimeMs(lifetime);
  const delayMs = cacheRefreshDelayMs(lifetimeMs);
  const userOverrides = getRunScopedConfig()?.costRateOverrides;
  const baseProvider = request.provider.getBaseProvider?.();
  // Never run background warming on subscription/nominal-plan providers.
  if (getCostRateBasis(request.provider.name, model, userOverrides, baseProvider) === 'nominal') return undefined;
  const maxOutputTokens = cacheRefreshMaxOutputTokens(request.provider, model);
  const rate = getCostRate(request.provider.name, model, userOverrides, baseProvider);
  const prices = rate && promptTokens !== undefined ? cacheRefreshPrices(rate, promptTokens, lifetime, maxOutputTokens) : undefined;
  if (delayMs === undefined || !prices) return undefined;
  return { lifetimeMs, delayMs, prices, maxOutputTokens };
}

const warmerStorage = new AsyncLocalStorage<PromptCacheWarmer>();

/** Warmers that outlive their root Run, one per Session, while they keep an entry warm. */
const sessionWarmers = new Map<string, PromptCacheWarmer>();
export const MAX_SESSION_WARMERS = 16;

function rememberSessionWarmer(sessionId: string, warmer: PromptCacheWarmer): void {
  sessionWarmers.delete(sessionId);
  sessionWarmers.set(sessionId, warmer);
  while (sessionWarmers.size > MAX_SESSION_WARMERS) {
    let victimId: string | undefined;
    for (const [candidateId, candidate] of sessionWarmers) {
      if (candidateId !== sessionId && candidate.idle) {
        victimId = candidateId;
        break;
      }
    }
    if (victimId === undefined) {
      for (const candidateId of sessionWarmers.keys()) {
        if (candidateId !== sessionId) {
          victimId = candidateId;
          break;
        }
      }
    }
    if (victimId === undefined) break;
    const victim = sessionWarmers.get(victimId);
    sessionWarmers.delete(victimId);
    victim?.cancel();
  }
}

/**
 * Last completed root model request per Session, recorded even when cache warming is off.
 * Each entry holds a whole conversation, so the map forgets the oldest Sessions past a few.
 */
const lastSessionRequests = new Map<string, RecordedSessionModelRequest>();
export const MAX_RECORDED_SESSION_REQUESTS = 16;

function recordSessionRequest(sessionId: string, request: RecordedSessionModelRequest): void {
  lastSessionRequests.delete(sessionId);
  lastSessionRequests.set(sessionId, request);
  for (const oldest of lastSessionRequests.keys()) {
    if (lastSessionRequests.size <= MAX_RECORDED_SESSION_REQUESTS) break;
    lastSessionRequests.delete(oldest);
  }
}

/** Read the last completed root model request of a Session without clearing it. */
export function peekLastSessionModelRequest(sessionId: string): RecordedSessionModelRequest | undefined {
  return lastSessionRequests.get(sessionId);
}

/** Forget the recorded last model request for a Session (e.g., after history compaction rewrites it). */
export function clearLastSessionModelRequest(sessionId: string): void {
  lastSessionRequests.delete(sessionId);
}

/** Hand over the last completed root model request of a Session and forget it. */
export function takeLastSessionModelRequest(sessionId: string): RecordedSessionModelRequest | undefined {
  const request = lastSessionRequests.get(sessionId);
  lastSessionRequests.delete(sessionId);
  return request;
}

/**
 * Stop warming timers for a Session (or every Session) without discarding
 * recorded last-request snapshots (used when settings change without altering
 * the cached prompt prefix).
 */
export function stopPromptCacheWarming(sessionId?: string): void {
  const warmers = sessionId === undefined ? [...sessionWarmers.values()] : [sessionWarmers.get(sessionId)];
  for (const warmer of warmers) warmer?.cancel();
  if (sessionId === undefined) {
    sessionWarmers.clear();
  } else {
    sessionWarmers.delete(sessionId);
  }
}

/** Stop warming a Session's entry and forget its recorded request snapshot: its conversation or model changed, or it closed. */
export function cancelPromptCacheWarming(sessionId?: string): void {
  stopPromptCacheWarming(sessionId);
  if (sessionId === undefined) {
    lastSessionRequests.clear();
  } else {
    lastSessionRequests.delete(sessionId);
  }
}

/**
 * Run one Run with a warmer. A root Run of a Session shares the Session's warmer, which keeps
 * warming after the Run ends; a nested Run, or one without a Session, gets its own.
 */
export async function runWithPromptCacheWarming<T extends Pick<KodaXOptions, 'session'>, R>(
  options: T,
  run: (options: T) => Promise<R>,
): Promise<R> {
  const sessionId = warmerStorage.getStore() ? undefined : options.session?.id;
  const warmer = (sessionId !== undefined ? sessionWarmers.get(sessionId) : undefined)
    ?? createPromptCacheWarmer(sessionId === undefined ? undefined : stopped => forget(sessionId, stopped), sessionId);
  if (sessionId !== undefined) rememberSessionWarmer(sessionId, warmer);
  warmer.enter(AsyncLocalStorage.snapshot());
  try {
    return await warmerStorage.run(warmer, () => run(options));
  } finally {
    warmer.settle(sessionId !== undefined);
    if (sessionId !== undefined && !warmer.active) forget(sessionId, warmer);
  }
}

function forget(sessionId: string, warmer: PromptCacheWarmer): void {
  if (sessionWarmers.get(sessionId) === warmer) sessionWarmers.delete(sessionId);
}

/** `provider.stream` for a Run's own model turns: a completed request becomes the one to keep warm. */
export async function streamKeepingCacheWarm(
  provider: WarmableProvider,
  messages: KodaXMessage[],
  tools: KodaXToolDefinition[],
  system: string,
  reasoning: boolean | KodaXReasoningRequest | undefined,
  options: KodaXProviderStreamOptions,
  signal: AbortSignal | undefined,
): Promise<KodaXStreamResult> {
  const warmer = warmerStorage.getStore();
  const sentAt = Date.now();
  warmer?.requestStarted();
  let result: KodaXStreamResult | undefined;
  try {
    result = await provider.stream(messages, tools, system, reasoning, options, signal);
    return result;
  } finally {
    const request = result
      ? { provider, messages: [...messages], tools: [...tools], system, reasoning, options: replayOptions(options) }
      : undefined;
    if (result && request && warmer?.sessionId !== undefined) {
      const assistantContent: KodaXContentBlock[] = result.contentBlocks
        ? [...result.contentBlocks]
        : [...result.thinkingBlocks, ...result.textBlocks, ...result.toolBlocks];
      recordSessionRequest(warmer.sessionId, {
        ...request,
        usage: result.usage,
        sentAt,
        completedAt: Date.now(),
        assistantContent,
      });
    }
    warmer?.requestEnded(result && request ? {
      request,
      sentAt,
      promptTokens: result.usage?.inputTokens,
    } : undefined);
  }
}

/** The request's own options without its event callbacks, signal, retries, output cap, or ephemeral suffix. */
function replayOptions(options: KodaXProviderStreamOptions): KodaXProviderStreamOptions {
  const {
    signal: _signal,
    maxOutputTokensOverride: _cap,
    singleAttempt: _single,
    ephemeralSuffix: _ephemeralSuffix,
    ...rest
  } = options;
  return Object.fromEntries(Object.entries(rest).filter(([key, value]) =>
    !(key.startsWith('on') && typeof value === 'function'))) as KodaXProviderStreamOptions;
}
