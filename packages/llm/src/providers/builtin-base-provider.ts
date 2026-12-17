/**
 * Built-in provider endpoint specifications for verified `baseProvider` inheritance.
 *
 * A custom provider alias (e.g. multi-API-key host connections) may declare
 * `baseProvider?: KodaXBuiltinProviderName`. Inheritance activates ONLY when
 * both protocol/api and normalized `baseUrl` match the official built-in
 * endpoint; mismatches silently degrade to a plain custom provider so
 * self-hosted proxies or future upstream domain changes never break startup.
 */

import type {
  KodaXBuiltinProviderName,
  KodaXCustomProviderConfig,
  KodaXModelDescriptor,
  KodaXProviderUserAgentMode,
} from '../types.js';
import { getProviderSnapshots } from './provider-capabilities.loader.js';

type LoadedProviderSnapshot = ReturnType<typeof getProviderSnapshots>[string];

export interface BuiltinProviderEndpointSpec {
  readonly protocol: 'anthropic' | 'openai';
  readonly api?: 'chat-completions' | 'responses';
  /** Normalized official base URLs (lowercase origin + path without trailing slash). */
  readonly baseUrls: readonly string[];
  readonly runtimeExtras?: Readonly<{
    promptCacheAffinity?: boolean;
    replayReasoningContent?: boolean;
    strictThinkingSignature?: boolean;
    streamMaxDurationMs?: number;
    userAgentMode?: KodaXProviderUserAgentMode;
  }>;
}

export const BUILTIN_PROVIDER_ENDPOINT_SPECS: Readonly<
  Partial<Record<KodaXBuiltinProviderName, BuiltinProviderEndpointSpec>>
> = {
  anthropic: {
    protocol: 'anthropic',
    baseUrls: ['https://api.anthropic.com', 'https://api.anthropic.com/v1'],
    runtimeExtras: { strictThinkingSignature: true, userAgentMode: 'sdk' },
  },
  openai: {
    protocol: 'openai',
    baseUrls: ['https://api.openai.com/v1', 'https://api.openai.com'],
    runtimeExtras: { promptCacheAffinity: true },
  },
  deepseek: {
    protocol: 'anthropic',
    baseUrls: ['https://api.deepseek.com/anthropic'],
  },
  kimi: {
    protocol: 'openai',
    baseUrls: ['https://api.moonshot.cn/v1'],
    runtimeExtras: { promptCacheAffinity: true, replayReasoningContent: true },
  },
  'kimi-code': {
    protocol: 'anthropic',
    baseUrls: ['https://api.kimi.com/coding'],
    runtimeExtras: { promptCacheAffinity: true },
  },
  qwen: {
    protocol: 'openai',
    baseUrls: ['https://dashscope.aliyuncs.com/compatible-mode/v1'],
    runtimeExtras: { replayReasoningContent: true },
  },
  'qwen-token-plan': {
    protocol: 'anthropic',
    baseUrls: ['https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'],
  },
  zhipu: {
    protocol: 'openai',
    baseUrls: ['https://open.bigmodel.cn/api/paas/v4'],
    runtimeExtras: { replayReasoningContent: true },
  },
  'zhipu-coding': {
    protocol: 'anthropic',
    baseUrls: ['https://open.bigmodel.cn/api/anthropic'],
    runtimeExtras: { streamMaxDurationMs: 300_000 },
  },
  'zai-coding': {
    protocol: 'anthropic',
    baseUrls: ['https://api.z.ai/api/anthropic'],
    runtimeExtras: { streamMaxDurationMs: 300_000 },
  },
  'minimax-coding': {
    protocol: 'anthropic',
    baseUrls: ['https://api.minimax.cn/anthropic'],
  },
  'mimo-coding': {
    protocol: 'openai',
    baseUrls: ['https://token-plan-cn.xiaomimimo.com/v1'],
    runtimeExtras: { replayReasoningContent: true },
  },
  mimo: {
    protocol: 'anthropic',
    baseUrls: ['https://api.xiaomimimo.com/anthropic'],
  },
  'ark-coding': {
    protocol: 'anthropic',
    baseUrls: ['https://ark.cn-beijing.volces.com/api/coding'],
  },
};

export function normalizeProviderBaseUrl(baseUrl: string): string | undefined {
  const trimmed = baseUrl.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    const origin = parsed.origin.toLowerCase();
    const pathname = parsed.pathname.replace(/\/+$/, '');
    return `${origin}${pathname}`;
  } catch {
    return undefined;
  }
}

export function isOfficialAnthropicEndpoint(baseUrl: string | undefined): boolean {
  if (!baseUrl) return false;
  const normalized = normalizeProviderBaseUrl(baseUrl);
  const officialUrls = BUILTIN_PROVIDER_ENDPOINT_SPECS.anthropic?.baseUrls ?? [];
  return normalized !== undefined && officialUrls.includes(normalized);
}

export interface OfficialAnthropicRouteCandidate {
  readonly name?: string;
  readonly protocol?: string;
  readonly baseProvider?: string;
  readonly rawBaseProvider?: string;
  readonly oauth?: string;
  readonly baseUrl?: string;
}

/**
 * Shared guard identifying whether a built-in or custom route targets official Anthropic (Claude).
 * Used consistently across config validation, keyless capability queries, and runtime providers.
 */
export function isOfficialAnthropicRoute(
  candidate: OfficialAnthropicRouteCandidate,
): boolean {
  if (candidate.protocol !== undefined && candidate.protocol !== 'anthropic') {
    return false;
  }
  return (
    candidate.name === 'anthropic'
    || candidate.baseProvider === 'anthropic'
    || candidate.rawBaseProvider === 'anthropic'
    || candidate.oauth === 'anthropic'
    || isOfficialAnthropicEndpoint(candidate.baseUrl)
  );
}

export interface VerifiedBaseProviderResolution {
  readonly baseProvider: KodaXBuiltinProviderName;
  readonly spec: BuiltinProviderEndpointSpec;
  readonly snapshot: LoadedProviderSnapshot;
}

/**
 * Resolve verified built-in inheritance for a custom provider config.
 * Returns `undefined` (silent degradation) when `baseProvider` is unset,
 * unknown, or its protocol / normalized `baseUrl` does not match the official
 * built-in endpoint.
 */
export function resolveVerifiedBaseProvider(
  custom: Pick<KodaXCustomProviderConfig, 'baseProvider' | 'protocol' | 'api' | 'baseUrl'>,
): VerifiedBaseProviderResolution | undefined {
  const candidate = custom.baseProvider;
  if (!candidate) return undefined;
  const spec = BUILTIN_PROVIDER_ENDPOINT_SPECS[candidate];
  if (!spec) return undefined;
  if (custom.protocol !== spec.protocol) return undefined;
  if (spec.api !== undefined && (custom.api ?? 'chat-completions') !== spec.api) return undefined;
  const normalizedUrl = normalizeProviderBaseUrl(custom.baseUrl);
  if (!normalizedUrl || !spec.baseUrls.includes(normalizedUrl)) return undefined;
  const snapshot = getProviderSnapshots()[candidate];
  if (!snapshot) return undefined;
  return { baseProvider: candidate, spec, snapshot };
}

/** A relay can speak a built-in model's dialect without being the built-in endpoint. */
export function resolveCapabilityPreset(custom: KodaXCustomProviderConfig, entry: KodaXModelDescriptor): KodaXModelDescriptor {
  const preset = entry.capabilityPreset;
  if (preset === undefined) return entry;
  const provider = preset?.provider;
  const spec = typeof provider === 'string' && Object.hasOwn(BUILTIN_PROVIDER_ENDPOINT_SPECS, provider)
    ? BUILTIN_PROVIDER_ENDPOINT_SPECS[provider] : undefined;
  if (!spec || spec.protocol !== custom.protocol || (spec.api ?? 'chat-completions') !== (custom.api ?? 'chat-completions')) {
    throw new Error(`Custom model "${entry.id}": capabilityPreset requires a built-in provider with matching protocol and API.`);
  }
  const snapshot = getProviderSnapshots()[provider];
  const model = snapshot?.models?.find(candidate => candidate.id === preset.model);
  if (!snapshot || !model) throw new Error(`Custom model "${entry.id}": unknown capabilityPreset model for ${provider}.`);

  // Only portable model fields. In particular, keep wireModel, cache, pricing,
  // verification, reasoning replay and all authentication on the custom route.
  // A model preset supplies its own reasoning dialect even on a mixed relay
  // whose other models default to reasoning: 'none'. Partial overrides merge later.
  const explicitReasoning = entry.reasoning === 'none' || (entry.reasoning && 'efforts' in entry.reasoning)
    || entry.reasoningProfile !== undefined || entry.reasoningPreset !== undefined || entry.reasoningCapability !== undefined;
  return {
    ...entry,
    contextWindow: entry.contextWindow ?? custom.contextWindow ?? model.contextWindow ?? snapshot.contextWindow,
    maxOutputTokens: entry.maxOutputTokens ?? custom.maxOutputTokens ?? model.maxOutputTokens ?? snapshot.maxOutputTokens,
    outputTokenLimit: entry.outputTokenLimit ?? custom.outputTokenLimit ?? model.outputTokenLimit ?? snapshot.outputTokenLimit,
    maxOutputTokensField: entry.maxOutputTokensField ?? custom.maxOutputTokensField ?? model.maxOutputTokensField ?? snapshot.maxOutputTokensField,
    thinkingBudgetCap: entry.thinkingBudgetCap ?? custom.thinkingBudgetCap ?? model.thinkingBudgetCap ?? snapshot.thinkingBudgetCap,
    imagePixelCap: entry.imagePixelCap ?? model.imagePixelCap,
    multimodalSupport: entry.multimodalSupport ?? (custom.imageInput !== undefined || custom.capabilityProfile !== undefined
      ? undefined : model.multimodalSupport ?? snapshot.capabilityProfile.multimodalSupport),
    ...(!explicitReasoning ? {
      reasoningCapability: model.reasoningCapability ?? snapshot.reasoningCapability,
      reasoningProfile: structuredClone(model.reasoningProfile ?? snapshot.reasoningProfile),
    } : {}),
  };
}

function mergeInheritedModels(
  customModels: KodaXCustomProviderConfig['models'],
  snapshotModels: readonly KodaXModelDescriptor[] | undefined,
): Array<string | KodaXModelDescriptor> | undefined {
  if (!snapshotModels?.length) return customModels;
  if (!customModels?.length) return snapshotModels.map((entry) => structuredClone(entry));
  const byId = new Map(snapshotModels.map((entry) => [entry.id, entry]));
  return customModels.map((entry) => {
    if (typeof entry !== 'string' && entry.capabilityPreset) return entry;
    const id = typeof entry === 'string' ? entry : entry.id;
    const inherited = byId.get(id);
    if (!inherited) return entry;
    return typeof entry === 'string'
      ? structuredClone(inherited)
      : { ...structuredClone(inherited), ...entry };
  });
}

/**
 * Return the effective custom provider config with verified built-in defaults
 * merged beneath explicit custom fields. When `baseProvider` is unset or does
 * not match protocol + normalized official `baseUrl`, `baseProvider` is cleared
 * on the returned view so callers silently degrade to a plain custom provider.
 */
export function resolveEffectiveCustomProviderConfig(
  custom: KodaXCustomProviderConfig,
): KodaXCustomProviderConfig {
  if (custom.models?.some(entry => typeof entry !== 'string' && entry.capabilityPreset !== undefined)) {
    custom = { ...custom, models: custom.models.map(entry =>
      typeof entry === 'string' ? entry : resolveCapabilityPreset(custom, entry)) };
  }
  const verified = resolveVerifiedBaseProvider(custom);
  if (!verified) {
    return custom.baseProvider !== undefined
      ? { ...custom, baseProvider: undefined }
      : custom;
  }
  const { baseProvider, spec, snapshot } = verified;
  const extras = spec.runtimeExtras;
  const hasExplicitReasoning = custom.supportsThinking !== undefined
    || custom.reasoning !== undefined
    || custom.reasoningProfile !== undefined
    || custom.reasoningPreset !== undefined
    || custom.reasoningCapability !== undefined;
  const mergedModels = mergeInheritedModels(custom.models, snapshot.models);

  return {
    ...custom,
    baseProvider,
    cacheCapabilities: custom.cacheCapabilities ?? snapshot.cacheCapabilities,
    toolCapabilities: custom.toolCapabilities ?? snapshot.toolCapabilities,
    capabilityProfile: custom.capabilityProfile ?? snapshot.capabilityProfile,
    ...(baseProvider !== 'anthropic' && (custom.videoInput ?? snapshot.videoInput) !== undefined
      ? { videoInput: custom.videoInput ?? snapshot.videoInput }
      : {}),
    ...(baseProvider !== 'anthropic' && (custom.maxVideoBytes ?? snapshot.maxVideoBytes) !== undefined
      ? { maxVideoBytes: custom.maxVideoBytes ?? snapshot.maxVideoBytes }
      : {}),
    contextWindow: custom.contextWindow ?? snapshot.contextWindow,
    maxOutputTokens: custom.maxOutputTokens ?? snapshot.maxOutputTokens,
    outputTokenLimit: custom.outputTokenLimit ?? snapshot.outputTokenLimit,
    maxOutputTokensField: custom.maxOutputTokensField ?? snapshot.maxOutputTokensField,
    thinkingBudgetCap: custom.thinkingBudgetCap ?? snapshot.thinkingBudgetCap,
    verifyStrategy: custom.verifyStrategy ?? snapshot.verifyStrategy,
    ...(mergedModels !== undefined ? { models: mergedModels } : {}),
    ...(!hasExplicitReasoning
      ? {
          supportsThinking: snapshot.supportsThinking ?? false,
          reasoningCapability: snapshot.reasoningCapability,
          ...(snapshot.reasoningProfile ? { reasoningProfile: structuredClone(snapshot.reasoningProfile) } : {}),
        }
      : {}),
    promptCacheAffinity: custom.promptCacheAffinity ?? extras?.promptCacheAffinity,
    replayReasoningContent: custom.replayReasoningContent ?? extras?.replayReasoningContent,
    strictThinkingSignature: custom.strictThinkingSignature ?? extras?.strictThinkingSignature,
    streamMaxDurationMs: custom.streamMaxDurationMs ?? extras?.streamMaxDurationMs,
    userAgentMode: custom.userAgentMode ?? extras?.userAgentMode,
  };
}
