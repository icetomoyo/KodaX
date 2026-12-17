import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KodaXCustomProviderConfig, KodaXMessage, KodaXReasoningProfile } from '../types.js';
import { KodaXProviderError } from '../errors.js';
import { getCostRate, getCostRateBasis } from '../cost-rates.js';
import { createCustomProvider } from './custom-provider.js';
import { runWithProviderCredential } from '../provider-credential-context.js';
import { setAmbientProviderKeySource } from '../ambient-provider-key.js';
import {
  getCustomProvider,
  getCustomProviderCapabilityProfile,
  getCustomProviderList,
  getCustomModelCapabilities,
  getCustomProviderModelDescriptors,
  getCustomProviderModels,
  getCustomProviderNames,
  isCustomProviderName,
  registerCustomProviders,
} from './custom-registry.js';
import {
  getAvailableProviderNames,
  isKnownProvider,
  resolveProvider,
} from './resolver.js';

const EXPECTED_NATIVE_CUSTOM_PROFILE = {
  transport: 'native-api',
  conversationSemantics: 'full-history',
  mcpSupport: 'native',
  contextFidelity: 'full',
  toolCallingFidelity: 'full',
  sessionSupport: 'full',
  longRunningSupport: 'full',
  multimodalSupport: 'none',
  evidenceSupport: 'full',
} as const;

const EXPECTED_NATIVE_DEFAULT_PROFILE = {
  transport: 'native-api',
  conversationSemantics: 'full-history',
  mcpSupport: 'none',
  contextFidelity: 'full',
  toolCallingFidelity: 'full',
  sessionSupport: 'full',
  longRunningSupport: 'full',
  multimodalSupport: 'none',
  evidenceSupport: 'full',
} as const;

const OPENAI_CUSTOM: KodaXCustomProviderConfig = {
  name: 'custom-openai',
  protocol: 'openai',
  baseUrl: 'https://example.test/v1',
  apiKeyEnv: 'CUSTOM_OPENAI_API_KEY',
  model: 'custom-main',
  models: ['custom-main', 'custom-alt'],
  supportsThinking: true,
  reasoningCapability: 'native-toggle',
  capabilityProfile: {
    transport: 'native-api',
    conversationSemantics: 'full-history',
    mcpSupport: 'native',
  },
  contextWindow: 123456,
  maxOutputTokens: 4096,
  thinkingBudgetCap: 2048,
};

const ANTHROPIC_CUSTOM: KodaXCustomProviderConfig = {
  name: 'custom-anthropic',
  protocol: 'anthropic',
  baseUrl: 'https://example.test/anthropic',
  apiKeyEnv: 'CUSTOM_ANTHROPIC_API_KEY',
  model: 'claude-custom',
  models: ['claude-custom-fast'],
  supportsThinking: true,
  reasoningCapability: 'native-budget',
};

function cloneConfig(config: KodaXCustomProviderConfig): KodaXCustomProviderConfig {
  return {
    ...config,
    models: config.models ? [...config.models] : undefined,
    capabilityProfile: config.capabilityProfile
      ? { ...config.capabilityProfile }
      : undefined,
  };
}

describe('custom providers', () => {
  afterEach(() => {
    registerCustomProviders([]);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('creates OpenAI-compatible custom providers with the expected metadata', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider(cloneConfig(OPENAI_CUSTOM));

    expect(provider.name).toBe('custom-openai');
    expect(provider.isConfigured()).toBe(true);
    expect(provider.getModel()).toBe('custom-main');
    expect(provider.getBaseUrl()).toBe('https://example.test/v1');
    expect(provider.getAvailableModels()).toEqual(['custom-main', 'custom-alt']);
    expect(provider.getConfiguredReasoningCapability()).toBe('native-toggle');
    // Undeclared OpenAI capability probes effort without inventing a thinking toggle.
    expect(provider.getReasoningProfile()).toEqual({ effortStrategy: 'openai-chat-effort', allowCustomEffort: true });
    expect(provider.getCapabilityProfile()).toEqual(EXPECTED_NATIVE_CUSTOM_PROFILE);
    expect(provider.getContextWindow()).toBe(123456);
  });

  it('legacy native-toggle uses the protocol-specific compatible strategy', () => {
    vi.stubEnv('CUSTOM_TOGGLE_OPENAI_API_KEY', 'test-key');
    vi.stubEnv('CUSTOM_TOGGLE_ANTHROPIC_API_KEY', 'test-key');

    // OpenAI-compatible gateways use reasoning_effort, not an Anthropic thinking object.
    const openai = createCustomProvider({
      name: 'toggle-openai',
      protocol: 'openai',
      baseUrl: 'https://toggle.example/v1',
      apiKeyEnv: 'CUSTOM_TOGGLE_OPENAI_API_KEY',
      model: 'toggle-model',
      supportsThinking: true,
      reasoningCapability: 'native-toggle',
    });
    expect(openai.getReasoningProfile()).toEqual({ effortStrategy: 'openai-chat-effort', allowCustomEffort: true });

    // anthropic-compat: bare thinking:{type:'enabled'} is the correct non-Claude
    // shape (matches built-in zhipu/kimi/minimax), so the toggle profile stays.
    const anthropic = createCustomProvider({
      name: 'toggle-anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://toggle.example/anthropic',
      apiKeyEnv: 'CUSTOM_TOGGLE_ANTHROPIC_API_KEY',
      model: 'toggle-model',
      supportsThinking: true,
      reasoningCapability: 'native-toggle',
    });
    expect(anthropic.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'generic-thinking-toggle',
      thinkingStrategy: 'provider-toggle',
    });
  });

  it('bare supportsThinking uses effort on openai and enable-toggle on anthropic', () => {
    vi.stubEnv('CUSTOM_BARE_OPENAI_API_KEY', 'test-key');
    vi.stubEnv('CUSTOM_BARE_ANTHROPIC_API_KEY', 'test-key');

    const openai = createCustomProvider({
      name: 'bare-openai',
      protocol: 'openai',
      baseUrl: 'https://bare.example/v1',
      apiKeyEnv: 'CUSTOM_BARE_OPENAI_API_KEY',
      model: 'bare-model',
      supportsThinking: true,
    });
    expect(openai.getReasoningProfile()).toEqual({ effortStrategy: 'openai-chat-effort', allowCustomEffort: true });

    const anthropic = createCustomProvider({
      name: 'bare-anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://bare.example/anthropic',
      apiKeyEnv: 'CUSTOM_BARE_ANTHROPIC_API_KEY',
      model: 'bare-model',
      supportsThinking: true,
    });
    expect(anthropic.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'generic-thinking-toggle',
      thinkingStrategy: 'provider-toggle',
    });
  });

  it('creates custom provider reasoning profiles from reasoningPreset templates', () => {
    vi.stubEnv('CUSTOM_GLM_API_KEY', 'test-key');
    const provider = createCustomProvider({
      name: 'custom-glm',
      protocol: 'openai',
      baseUrl: 'https://glm.example/v1',
      apiKeyEnv: 'CUSTOM_GLM_API_KEY',
      model: 'glm-5.2',
      reasoningPreset: 'zai-glm-5.2',
      reasoning: { defaultEffort: 'high' },
      models: [
        { id: 'kimi-code', reasoningPreset: 'kimi-k2.7-code' },
        { id: 'k3', reasoningPreset: 'kimi-k3' },
      ],
    });

    expect(provider.getConfiguredReasoningCapability()).toBe('native-effort');
    expect(provider.getReasoningProfile('glm-5.2')).toMatchObject({
      reasoningPreset: 'zai-glm-5.2',
      effortStrategy: 'openai-chat-effort',
      defaultEffort: 'high',
    });
    expect(provider.getReasoningProfile('kimi-code')).toMatchObject({
      reasoningPreset: 'kimi-k2.7-code',
      effortStrategy: 'prompt-only',
      localRejectEfforts: ['none', 'minimal'],
    });
    expect(provider.getReasoningProfile('k3')).toMatchObject({
      reasoningPreset: 'kimi-k3',
      effortStrategy: 'provider-toggle',
      defaultEffort: 'high',
      supportedEfforts: expect.arrayContaining([
        expect.objectContaining({ value: 'low' }),
        expect.objectContaining({ value: 'high', isDefault: true }),
        expect.objectContaining({ value: 'max' }),
      ]),
    });
  });

  it('migrates the legacy DeepSeek preset according to the configured model', () => {
    const flash = createCustomProvider({
      name: 'custom-deepseek-flash',
      protocol: 'openai',
      baseUrl: 'https://deepseek.example/v1',
      apiKeyEnv: 'CUSTOM_DEEPSEEK_FLASH_API_KEY',
      model: 'deepseek-v4-flash',
      reasoningPreset: 'deepseek-v4-openai',
    });
    // The official V4.1-Flash id gets the same flash effort ladder.
    const flashOfficial = createCustomProvider({
      name: 'custom-deepseek-flash-official',
      protocol: 'openai',
      baseUrl: 'https://deepseek.example/v1',
      apiKeyEnv: 'CUSTOM_DEEPSEEK_FLASH_OFFICIAL_API_KEY',
      model: 'deepseek-flash',
      reasoningPreset: 'deepseek-v4-openai',
    });
    const pro = createCustomProvider({
      name: 'custom-deepseek-pro',
      protocol: 'openai',
      baseUrl: 'https://deepseek.example/v1',
      apiKeyEnv: 'CUSTOM_DEEPSEEK_PRO_API_KEY',
      model: 'deepseek-v4-pro',
      reasoningPreset: 'deepseek-v4-openai',
    });
    const mixed = createCustomProvider({
      name: 'custom-deepseek-mixed',
      protocol: 'openai',
      baseUrl: 'https://deepseek.example/v1',
      apiKeyEnv: 'CUSTOM_DEEPSEEK_MIXED_API_KEY',
      model: 'deepseek-v4-flash',
      models: ['deepseek-v4-pro'],
      reasoningPreset: 'deepseek-v4-openai',
    });

    expect(flash.getReasoningProfile()?.effortAliases).toEqual({
      medium: 'high',
      xhigh: 'high',
    });
    expect(flashOfficial.getReasoningProfile()?.effortAliases).toEqual({
      medium: 'high',
      xhigh: 'high',
    });
    expect(pro.getReasoningProfile()?.effortAliases).toEqual({
      low: 'high',
      medium: 'high',
      xhigh: 'max',
    });
    expect(mixed.getReasoningProfile('deepseek-v4-pro')?.effortAliases).toEqual({
      low: 'high',
      medium: 'high',
      xhigh: 'max',
    });

    registerCustomProviders([{
      name: 'custom-deepseek-mixed',
      protocol: 'openai',
      baseUrl: 'https://deepseek.example/v1',
      apiKeyEnv: 'CUSTOM_DEEPSEEK_MIXED_API_KEY',
      model: 'deepseek-v4-flash',
      models: ['deepseek-v4-pro'],
      reasoningPreset: 'deepseek-v4-openai',
    }]);
    expect(
      getCustomModelCapabilities('custom-deepseek-mixed', 'deepseek-v4-pro')
        ?.reasoningProfile?.effortAliases,
    ).toEqual({
      low: 'high',
      medium: 'high',
      xhigh: 'max',
    });
  });

  it('loads deprecated reasoningCapabilityV2 custom-provider fields as reasoningProfile', () => {
    vi.stubEnv('CUSTOM_LEGACY_PROFILE_API_KEY', 'test-key');
    const legacyConfig: KodaXCustomProviderConfig & {
      reasoningCapabilityV2: KodaXReasoningProfile;
    } = {
      name: 'custom-legacy-profile',
      protocol: 'openai',
      baseUrl: 'https://legacy.example/v1',
      apiKeyEnv: 'CUSTOM_LEGACY_PROFILE_API_KEY',
      model: 'legacy-model',
      reasoningCapability: 'native-effort',
      reasoningCapabilityV2: {
        reasoningPreset: 'openai-chat-reasoning',
        effortStrategy: 'openai-chat-effort',
        defaultEffort: 'medium',
      },
    };

    const provider = createCustomProvider(legacyConfig);

    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'openai-chat-reasoning',
      effortStrategy: 'openai-chat-effort',
    });
  });

  it('creates Anthropic-compatible custom providers with the expected metadata', () => {
    vi.stubEnv('CUSTOM_ANTHROPIC_API_KEY', 'test-key');
    const provider = createCustomProvider(cloneConfig(ANTHROPIC_CUSTOM));

    expect(provider.name).toBe('custom-anthropic');
    expect(provider.isConfigured()).toBe(true);
    expect(provider.getModel()).toBe('claude-custom');
    expect(provider.getBaseUrl()).toBe('https://example.test/anthropic');
    expect(provider.getAvailableModels()).toEqual(['claude-custom', 'claude-custom-fast']);
    expect(provider.getConfiguredReasoningCapability()).toBe('native-budget');
    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'anthropic-budget',
      effortStrategy: 'provider-budget',
      thinkingStrategy: 'anthropic-budget',
    });
  });

  it('maps legacy supportsThinking false to a disabled reasoning profile', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      supportsThinking: false,
      reasoningCapability: undefined,
    });

    expect(provider.getConfiguredReasoningCapability()).toBe('none');
    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });
  });

  it('builds a profile from the friendly reasoning { efforts, default } form (off → disable)', () => {
    vi.stubEnv('CUSTOM_SIMPLE_API_KEY', 'test-key');
    const provider = createCustomProvider({
      name: 'custom-simple',
      protocol: 'openai',
      baseUrl: 'https://simple.example/v1',
      apiKeyEnv: 'CUSTOM_SIMPLE_API_KEY',
      model: 'simple-model',
      reasoning: { efforts: ['off', 'low', 'high', 'max'], default: 'high' },
    });

    const profile = provider.getReasoningProfile();
    expect(profile?.effortStrategy).toBe('openai-chat-effort');
    expect(profile?.supportedEfforts?.map((p) => p.value)).toEqual([
      'none', 'low', 'high', 'max',
    ]);
    expect(profile?.defaultEffort).toBe('high');
    expect(profile?.supportsDisabledThinking).toBe(true);
    expect(profile?.disabledEfforts).toEqual(['none']);
    expect(profile?.supportsReasoningEffort).toBe(true);
  });

  it('B1: friendly form on anthropic-compat maps to enabled+reasoning_effort (non-Claude), not adaptive', () => {
    vi.stubEnv('CUSTOM_SIMPLE_ANT_API_KEY', 'test-key');
    const provider = createCustomProvider({
      name: 'custom-simple-ant',
      protocol: 'anthropic',
      baseUrl: 'https://simple-ant.example',
      apiKeyEnv: 'CUSTOM_SIMPLE_ANT_API_KEY',
      model: 'glm-simple',
      reasoning: { efforts: ['low', 'high'], default: 'high' },
    });
    // Non-Claude anthropic-compat endpoints (zhipu/deepseek) take {type:'enabled'} +
    // reasoning_effort, not Claude's adaptive shape. Omitting `off` means the
    // friendly declaration explicitly says thinking cannot be disabled.
    expect(provider.getReasoningProfile()).toMatchObject({
      effortStrategy: 'anthropic-reasoning-effort',
      thinkingStrategy: 'provider-toggle',
      supportsDisabledThinking: false,
      localRejectEfforts: ['none'],
    });
  });

  it('maps reasoning: "none" to a disabled profile', () => {
    vi.stubEnv('CUSTOM_NONE_API_KEY', 'test-key');
    const provider = createCustomProvider({
      name: 'custom-none',
      protocol: 'openai',
      baseUrl: 'https://none.example/v1',
      apiKeyEnv: 'CUSTOM_NONE_API_KEY',
      model: 'none-model',
      reasoning: 'none',
    });
    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });
  });

  it('prefers the friendly reasoning form over a deprecated reasoningPreset', () => {
    vi.stubEnv('CUSTOM_PREC_API_KEY', 'test-key');
    const provider = createCustomProvider({
      name: 'custom-prec',
      protocol: 'openai',
      baseUrl: 'https://prec.example/v1',
      apiKeyEnv: 'CUSTOM_PREC_API_KEY',
      model: 'prec-model',
      reasoningPreset: 'zai-glm-5.2', // deprecated; should be overridden
      reasoning: { efforts: ['low', 'medium'], default: 'low' },
    });
    const profile = provider.getReasoningProfile();
    expect(profile?.reasoningPreset).toBeUndefined(); // built fresh, not from preset
    expect(profile?.supportedEfforts?.map((p) => p.value)).toEqual(['low', 'medium']);
    expect(profile?.defaultEffort).toBe('low');
  });

  it('rejects invalid custom provider definitions up front', () => {
    expect(() =>
      createCustomProvider({
        ...cloneConfig(OPENAI_CUSTOM),
        model: '',
      }),
    ).toThrowError(/requires name, baseUrl, and model/i);

    expect(() =>
      createCustomProvider({
        ...cloneConfig(OPENAI_CUSTOM),
        protocol: 'bogus' as KodaXCustomProviderConfig['protocol'],
      }),
    ).toThrowError(/unknown protocol/i);

    expect(() =>
      createCustomProvider({
        ...cloneConfig(OPENAI_CUSTOM),
        userAgentMode: 'official' as KodaXCustomProviderConfig['userAgentMode'],
      }),
    ).toThrowError(/unknown useragentmode/i);

    expect(() =>
      createCustomProvider({
        ...cloneConfig(OPENAI_CUSTOM),
        promptCacheAffinity: 'yes' as unknown as boolean,
      }),
    ).toThrowError(/promptcacheaffinity must be a boolean/i);

    expect(() =>
      createCustomProvider({
        ...cloneConfig(OPENAI_CUSTOM),
        maxOutputTokensField: 'completion_limit' as unknown as KodaXCustomProviderConfig['maxOutputTokensField'],
      }),
    ).toThrowError(/maxoutputtokensfield must be "max_tokens" or "max_completion_tokens"/i);

    expect(() =>
      createCustomProvider({
        ...cloneConfig(ANTHROPIC_CUSTOM),
        maxOutputTokensField: 'max_tokens',
      }),
    ).toThrowError(/maxoutputtokensfield is only valid for protocol="openai"/i);
  });

  it('carries a custom model image pixel cap and rejects a non-positive one', () => {
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      models: [{ id: 'glm-route', imagePixelCap: 6_100_000 }],
    });
    expect(provider.getModelDescriptor('glm-route')?.imagePixelCap).toBe(6_100_000);
    expect(() => createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      models: [{ id: 'glm-route', imagePixelCap: -1 }],
    })).toThrowError(/imagePixelCap must be a positive finite number/);
  });

  it('tracks registered custom providers without instantiating them', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM), cloneConfig(ANTHROPIC_CUSTOM)]);

    expect(isCustomProviderName('custom-openai')).toBe(true);
    expect(getCustomProviderNames()).toEqual(['custom-openai', 'custom-anthropic']);
    expect(getCustomProviderModels('custom-openai')).toEqual(['custom-main', 'custom-alt']);
    expect(getCustomProviderModels('missing-provider')).toBeUndefined();

    const providers = getCustomProviderList();
    expect(providers).toEqual([
      {
        name: 'custom-openai',
        model: 'custom-main',
        models: ['custom-main', 'custom-alt'],
        configured: true,
        protocol: 'openai',
        baseUrl: 'https://example.test/v1',
        apiKeyEnv: 'CUSTOM_OPENAI_API_KEY',
        reasoningCapability: 'native-toggle',
        capabilityProfile: EXPECTED_NATIVE_CUSTOM_PROFILE,
        custom: true,
      },
      {
        name: 'custom-anthropic',
        model: 'claude-custom',
        models: ['claude-custom', 'claude-custom-fast'],
        configured: false,
        protocol: 'anthropic',
        baseUrl: 'https://example.test/anthropic',
        apiKeyEnv: 'CUSTOM_ANTHROPIC_API_KEY',
        reasoningCapability: 'native-budget',
        capabilityProfile: EXPECTED_NATIVE_DEFAULT_PROFILE,
        custom: true,
      },
    ]);

    providers[0]!.capabilityProfile.mcpSupport = 'none';
    expect(getCustomProviderList()[0]!.capabilityProfile.mcpSupport).toBe('native');

    // Undeclared capabilities use effort negotiation without an Anthropic thinking object.
    expect(getCustomModelCapabilities('custom-openai', 'custom-main')).toMatchObject({
      reasoningCapability: 'native-effort',
      reasoningProfile: { effortStrategy: 'openai-chat-effort', allowCustomEffort: true },
      thinkingBudgetCap: 2048,
    });
    expect(getCustomModelCapabilities('custom-anthropic', 'claude-custom')).toMatchObject({
      reasoningCapability: 'native-budget',
      reasoningProfile: {
        reasoningPreset: 'anthropic-budget',
        effortStrategy: 'provider-budget',
      },
    });
  });

  it('instantiates registered custom providers on demand', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM)]);

    const provider = getCustomProvider('custom-openai');

    expect(provider?.name).toBe('custom-openai');
    expect(provider?.getModel()).toBe('custom-main');
    expect(getCustomProvider('missing-provider')).toBeUndefined();
  });

  it('defaults the two-layer cascade fields when the custom config omits them', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider(cloneConfig(OPENAI_CUSTOM));
    // No flags set in OPENAI_CUSTOM → all three cascade getters fall
    // through to provider-level default → safe defaults (legacy behaviour).
    expect(provider.getEffectiveReplayReasoningContent()).toBe(false);
    expect(provider.getEffectiveStrictThinkingSignature()).toBe(false);
    expect(provider.getStreamMaxDurationMs()).toBeUndefined();
  });

  it('passes through provider-level cascade fields from custom config', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      replayReasoningContent: true,
      strictThinkingSignature: true,
      streamMaxDurationMs: 250_000,
    });
    expect(provider.getEffectiveReplayReasoningContent()).toBe(true);
    expect(provider.getEffectiveStrictThinkingSignature()).toBe(true);
    expect(provider.getStreamMaxDurationMs()).toBe(250_000);
  });

  it('passes through requestTimeoutMs to provider getter and SDK client timeout, and rejects invalid values', async () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    vi.stubEnv('CUSTOM_ANTHROPIC_API_KEY', 'test-key');
    const openaiProvider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      requestTimeoutMs: 1_200_000,
    }) as any;
    expect(openaiProvider.getRequestTimeoutMs()).toBe(1_200_000);
    expect((await openaiProvider.getClient()).timeout).toBe(1_200_000);

    const anthropicProvider = createCustomProvider({
      ...cloneConfig(ANTHROPIC_CUSTOM),
      requestTimeoutMs: 900_000,
    }) as any;
    expect(anthropicProvider.getRequestTimeoutMs()).toBe(900_000);
    expect((await anthropicProvider.getClient()).timeout).toBe(900_000);

    for (const bad of [0, -1, 1.5, Number.NaN, 2_147_483_648]) {
      expect(() =>
        createCustomProvider({ ...cloneConfig(OPENAI_CUSTOM), requestTimeoutMs: bad }),
      ).toThrow(/requestTimeoutMs/);
    }
  });

  it('forwards effortAliases from friendly reasoning config and honors effortAliases.none on OpenAI Chat and Responses', async () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');

    const chatBodies: Array<Record<string, unknown>> = [];
    const chatFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      chatBodies.push(JSON.parse(String(init?.body)));
      return Response.json({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });
    });

    const chatWithAlias = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      reasoning: {
        efforts: ['off', 'low', 'high'],
        default: 'high',
        effortAliases: { none: 'off' },
      },
    });
    expect(chatWithAlias.getReasoningProfile()?.effortAliases).toEqual({ none: 'off' });
    await chatWithAlias.complete([{ role: 'user', content: 'hi' }], [], 'sys', false, { fetch: chatFetch });
    expect(chatBodies[0]?.reasoning_effort).toBe('off');

    const chatDefault = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      reasoning: { efforts: ['off', 'low', 'high'], default: 'high' },
    });
    await chatDefault.complete([{ role: 'user', content: 'hi' }], [], 'sys', false, { fetch: chatFetch });
    expect(chatBodies[1]?.reasoning_effort).toBe('none');

    const respBodies: Array<Record<string, unknown>> = [];
    const respFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      respBodies.push(JSON.parse(String(init?.body)));
      return Response.json({ status: 'completed', output: [] });
    });
    const respWithAlias = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      api: 'responses',
      reasoning: {
        efforts: ['off', 'low', 'high'],
        default: 'high',
        effortAliases: { none: 'off' },
      },
    });
    await respWithAlias.complete([{ role: 'user', content: 'hi' }], [], 'sys', false, { fetch: respFetch });
    expect(respBodies[0]?.reasoning).toEqual({ effort: 'off' });
  });

  it('honours per-model overrides of cascade fields above provider defaults', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    // Real-world shape: a single gateway routing models that need
    // different settings. Provider default replayReasoningContent=true
    // (e.g. DeepSeek V4 alias) — but the gateway also exposes an
    // openai-proper passthrough that must NOT echo reasoning_content.
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      models: [
        { id: 'deepseek-v4-flash' },
        { id: 'gpt-5', replayReasoningContent: false, streamMaxDurationMs: 0 },
        { id: 'glm-5.1', streamMaxDurationMs: 300_000 },
      ],
      replayReasoningContent: true,
      streamMaxDurationMs: 120_000,
    });
    // Inheriting model picks up the provider defaults.
    expect(provider.getEffectiveReplayReasoningContent('deepseek-v4-flash')).toBe(true);
    expect(provider.getStreamMaxDurationMs('deepseek-v4-flash')).toBe(120_000);
    // gpt-5 forces both off — verifies per-model `false` beats `true`
    // at provider level (the load-bearing case).
    expect(provider.getEffectiveReplayReasoningContent('gpt-5')).toBe(false);
    expect(provider.getStreamMaxDurationMs('gpt-5')).toBe(0);
    // glm-5.1 only overrides the duration, inherits replay from provider.
    expect(provider.getEffectiveReplayReasoningContent('glm-5.1')).toBe(true);
    expect(provider.getStreamMaxDurationMs('glm-5.1')).toBe(300_000);
  });

  it('overrides the OpenAI SDK user agent for compatibility gateways', async () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    const provider = createCustomProvider(cloneConfig(OPENAI_CUSTOM)) as any;

    const request = await (await provider.getClient()).buildRequest({
      method: 'post',
      path: '/chat/completions',
      body: {
        model: provider.getModel(),
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      },
    });

    expect(request.req.headers.get('user-agent')).toBe('KodaX');
  });

  it('keeps the OpenAI SDK user agent when custom providers opt into sdk mode', async () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    const provider = createCustomProvider(
      cloneConfig({
        ...OPENAI_CUSTOM,
        userAgentMode: 'sdk',
      }),
    ) as any;

    const request = await (await provider.getClient()).buildRequest({
      method: 'post',
      path: '/chat/completions',
      body: {
        model: provider.getModel(),
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      },
    });

    expect(request.req.headers.get('user-agent')).toMatch(/^OpenAI\/JS/i);
  });

  it('overrides the Anthropic SDK user agent for compatibility gateways', async () => {
    vi.stubEnv('CUSTOM_ANTHROPIC_API_KEY', 'configured-key');
    const provider = createCustomProvider(cloneConfig(ANTHROPIC_CUSTOM)) as any;

    const request = await (await provider.getClient()).buildRequest({
      method: 'post',
      path: '/v1/messages',
      body: {
        model: provider.getModel(),
        max_tokens: 128,
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      },
    });

    expect(request.req.headers.get('user-agent')).toBe('KodaX');
  });

  it('keeps the Anthropic SDK user agent when custom providers opt into sdk mode', async () => {
    vi.stubEnv('CUSTOM_ANTHROPIC_API_KEY', 'configured-key');
    const provider = createCustomProvider(
      cloneConfig({
        ...ANTHROPIC_CUSTOM,
        userAgentMode: 'sdk',
      }),
    ) as any;

    const request = await (await provider.getClient()).buildRequest({
      method: 'post',
      path: '/v1/messages',
      body: {
        model: provider.getModel(),
        max_tokens: 128,
        messages: [{ role: 'user', content: 'hello' }],
        stream: false,
      },
    });

    expect(request.req.headers.get('user-agent')).toMatch(/^Anthropic\/JS/i);
  });

  it('accepts KodaXModelDescriptor objects in models[] for per-model context windows', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      contextWindow: 200_000,
      maxOutputTokens: 32_000,
      // Mixed array: legacy string + descriptor object on the same provider
      models: [
        'custom-main',
        { id: 'small-window-alt', contextWindow: 32_000, maxOutputTokens: 4_000 },
      ],
    } as KodaXCustomProviderConfig);

    expect(provider.getAvailableModels()).toEqual(['custom-main', 'small-window-alt']);
    expect(provider.getEffectiveContextWindow('custom-main')).toBe(200_000);
    expect(provider.getEffectiveContextWindow('small-window-alt')).toBe(32_000);
    expect(provider.getEffectiveMaxOutputTokens('small-window-alt')).toBe(4_000);
    expect(provider.getEffectiveMaxOutputTokens('custom-main')).toBe(32_000);
  });

  it('exposes descriptor-form custom models through the registry helpers as id strings', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    registerCustomProviders([
      {
        ...cloneConfig(OPENAI_CUSTOM),
        models: [
          'custom-main',
          { id: 'small-window-alt', contextWindow: 32_000 },
        ],
      } as KodaXCustomProviderConfig,
    ]);

    expect(getCustomProviderModels('custom-openai')).toEqual([
      'custom-main',
      'small-window-alt',
    ]);

    const list = getCustomProviderList();
    expect(list[0]?.models).toEqual(['custom-main', 'small-window-alt']);
  });

  it('rejects duplicate custom provider names during registration', () => {
    expect(() =>
      registerCustomProviders([
        cloneConfig(OPENAI_CUSTOM),
        cloneConfig({ ...OPENAI_CUSTOM, baseUrl: 'https://duplicate.test/v1' }),
      ]),
    ).toThrowError(/duplicate custom provider name/i);
  });

  it('rejects invalid userAgentMode during registration without mutating the existing registry', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM)]);

    expect(() =>
      registerCustomProviders([
        cloneConfig({
          ...ANTHROPIC_CUSTOM,
          userAgentMode: 'official' as KodaXCustomProviderConfig['userAgentMode'],
        }),
      ]),
    ).toThrowError(/unknown useragentmode/i);

    expect(getCustomProviderNames()).toEqual(['custom-openai']);
    expect(getCustomProvider('custom-openai')?.getModel()).toBe('custom-main');
  });

  it('warns when a custom provider shadows a built-in one, while the built-in still wins', () => {
    vi.stubEnv('OPENAI_API_KEY', 'built-in-key');
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'custom-key');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    registerCustomProviders([
      {
        ...cloneConfig(OPENAI_CUSTOM),
        name: 'openai',
        model: 'shadow-model',
      },
    ]);

    const provider = resolveProvider('openai');

    expect(provider.getModel()).toBe('gpt-6.2-sol');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('shadows a built-in provider'),
    );
  });

  it('F2: warns when reasoningCapability is set but supportsThinking is false (ignored)', () => {
    vi.stubEnv('CUSTOM_F2_API_KEY', 'test-key');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    registerCustomProviders([{
      name: 'f2-contradiction',
      protocol: 'openai',
      baseUrl: 'https://f2.example/v1',
      apiKeyEnv: 'CUSTOM_F2_API_KEY',
      model: 'f2-model',
      supportsThinking: false,
      reasoningCapability: 'native-toggle',
    }]);

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('is ignored because supportsThinking is false'),
    );
  });

  it('F2: does NOT warn on a bare supportsThinking:true config (valid default)', () => {
    vi.stubEnv('CUSTOM_F2OK_API_KEY', 'test-key');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    registerCustomProviders([{
      name: 'f2-ok',
      protocol: 'openai',
      baseUrl: 'https://f2ok.example/v1',
      apiKeyEnv: 'CUSTOM_F2OK_API_KEY',
      model: 'f2ok-model',
      supportsThinking: true,
    }]);

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('is ignored because supportsThinking is false'),
    );
  });

  it('reports reasoningCapability as none when supportsThinking is false (surface matches runtime)', () => {
    vi.stubEnv('CUSTOM_NOTHINK_API_KEY', 'test-key');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: KodaXCustomProviderConfig = {
      name: 'no-think',
      protocol: 'openai',
      baseUrl: 'https://no-think.example/v1',
      apiKeyEnv: 'CUSTOM_NOTHINK_API_KEY',
      model: 'nt-model',
      supportsThinking: false,
      reasoningCapability: 'native-toggle',
    };
    registerCustomProviders([cloneConfig(config)]);

    // supportsThinking:false makes runtime resolve to 'none'; every capability surface
    // must agree, not advertise the configured (but ignored) 'native-toggle'.
    expect(getCustomProviderList().find((p) => p.name === 'no-think')?.reasoningCapability).toBe('none');
    expect(getCustomModelCapabilities('no-think', 'nt-model')?.reasoningCapability).toBe('none');

    const provider = createCustomProvider(cloneConfig(config));
    expect(provider.getConfiguredReasoningCapability()).toBe('none');
    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });
  });

  it('supportsThinking:false overrides an explicit reasoningProfile (no metadata contradiction)', () => {
    vi.stubEnv('CUSTOM_OVERRIDE_API_KEY', 'test-key');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: KodaXCustomProviderConfig = {
      name: 'override-think',
      protocol: 'openai',
      baseUrl: 'https://override.example/v1',
      apiKeyEnv: 'CUSTOM_OVERRIDE_API_KEY',
      model: 'ot-model',
      supportsThinking: false,
      reasoningProfile: {
        reasoningPreset: 'deepseek-v4-openai',
        effortStrategy: 'openai-chat-effort',
        thinkingStrategy: 'provider-toggle',
        supportedEfforts: [{ value: 'high', isDefault: true }],
        supportsReasoningEffort: true,
      },
    };
    registerCustomProviders([cloneConfig(config)]);

    // supportsThinking:false is the master off-switch: the explicit thinking profile is
    // overridden to 'none' across EVERY surface, so nothing contradicts the runtime
    // (previously the capability read 'none' while the profile still drove thinking).
    expect(getCustomProviderList().find((p) => p.name === 'override-think')?.reasoningCapability).toBe('none');
    const caps = getCustomModelCapabilities('override-think', 'ot-model');
    expect(caps?.reasoningCapability).toBe('none');
    expect(caps?.reasoningProfile).toMatchObject({ reasoningPreset: 'none', effortStrategy: 'none' });
    expect(caps?.supportsThinking).toBe(false);

    const provider = createCustomProvider(cloneConfig(config));
    expect(provider.getConfiguredReasoningCapability()).toBe('none');
    expect(provider.getReasoningProfile()).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });

    // The user is warned their (now-ignored) reasoning config conflicts with the switch.
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('is ignored because supportsThinking is false'),
    );
  });

  it('supportsThinking:false overrides a PER-MODEL reasoningProfile at runtime AND every surface', () => {
    vi.stubEnv('CUSTOM_PERMODEL_API_KEY', 'test-key');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: KodaXCustomProviderConfig = {
      name: 'permodel-nothink',
      protocol: 'openai',
      baseUrl: 'https://permodel.example/v1',
      apiKeyEnv: 'CUSTOM_PERMODEL_API_KEY',
      model: 'main',
      supportsThinking: false,
      models: [
        'main',
        {
          id: 'alt',
          reasoningProfile: {
            reasoningPreset: 'deepseek-v4-openai',
            effortStrategy: 'openai-chat-effort',
            thinkingStrategy: 'provider-toggle',
            supportedEfforts: [{ value: 'high', isDefault: true }],
            supportsReasoningEffort: true,
          },
        },
      ],
    };
    registerCustomProviders([cloneConfig(config)]);

    // RUNTIME: the per-model thinking profile must be overridden to 'none' at the SOURCE,
    // otherwise the request would send thinking despite supportsThinking:false while the
    // query surfaces report 'none' — the exact surface/runtime split this guards against.
    const provider = createCustomProvider(cloneConfig(config));
    expect(provider.getReasoningProfile('alt')).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });

    // QUERY SURFACES: per-model capabilities + descriptor list both agree with runtime.
    expect(getCustomModelCapabilities('permodel-nothink', 'alt')).toMatchObject({
      reasoningCapability: 'none',
      reasoningProfile: { reasoningPreset: 'none', effortStrategy: 'none' },
    });
    const alt = getCustomProviderModelDescriptors('permodel-nothink')?.find((d) => d.id === 'alt');
    expect(alt?.reasoningProfile).toMatchObject({ reasoningPreset: 'none', effortStrategy: 'none' });

    // The per-model thinking config is flagged at startup (warning inspects models[]).
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('is ignored because supportsThinking is false'),
    );
  });

  it('supportsThinking:false normalizes a PER-MODEL deprecated reasoningCapability on every surface', () => {
    // Regression: the deprecated per-model `reasoningCapability` field survived the
    // descriptor spread, so provider.getConfiguredReasoningCapability('alt') reported
    // the stale label ('native-effort') even though supportsThinking:false forces the
    // runtime profile to 'none'. That surface/runtime split masks the
    // 'reasoning-control-limited' user warning. Every surface must agree on 'none'.
    vi.stubEnv('CUSTOM_PMCAP_API_KEY', 'test-key');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: KodaXCustomProviderConfig = {
      name: 'permodel-cap',
      protocol: 'openai',
      baseUrl: 'https://permodelcap.example/v1',
      apiKeyEnv: 'CUSTOM_PMCAP_API_KEY',
      model: 'main',
      supportsThinking: false,
      models: ['main', { id: 'alt', reasoningCapability: 'native-effort' }],
    };
    registerCustomProviders([cloneConfig(config)]);

    const provider = createCustomProvider(cloneConfig(config));
    // The stale label must be normalized to 'none' at the descriptor source.
    expect(provider.getConfiguredReasoningCapability('alt')).toBe('none');
    expect(provider.getReasoningProfile('alt')).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });

    // Query surfaces already forced 'none' — assert they still agree (no regression).
    expect(getCustomModelCapabilities('permodel-cap', 'alt')?.reasoningCapability).toBe('none');
    const alt = getCustomProviderModelDescriptors('permodel-cap')?.find((d) => d.id === 'alt');
    expect(alt?.reasoningCapability).toBe('none');
  });

  it('supportsThinking:false overrides a per-model reasoningProfile on ANTHROPIC-compat too', () => {
    vi.stubEnv('CUSTOM_PMANT_API_KEY', 'test-key');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const config: KodaXCustomProviderConfig = {
      name: 'permodel-ant',
      protocol: 'anthropic',
      baseUrl: 'https://pmant.example',
      apiKeyEnv: 'CUSTOM_PMANT_API_KEY',
      model: 'main',
      supportsThinking: false,
      models: [
        'main',
        {
          id: 'alt',
          reasoningProfile: {
            reasoningPreset: 'anthropic-budget',
            effortStrategy: 'provider-budget',
            thinkingStrategy: 'anthropic-budget',
            supportedEfforts: [{ value: 'high', isDefault: true }],
          },
        },
      ],
    };
    registerCustomProviders([cloneConfig(config)]);

    const provider = createCustomProvider(cloneConfig(config));
    expect(provider.getReasoningProfile('alt')).toMatchObject({
      reasoningPreset: 'none',
      effortStrategy: 'none',
    });
    expect(getCustomModelCapabilities('permodel-ant', 'alt')).toMatchObject({
      reasoningCapability: 'none',
      reasoningProfile: { reasoningPreset: 'none', effortStrategy: 'none' },
    });
  });

  it('undeclared OpenAI effort uses the compatible strategy across every surface', () => {
    vi.stubEnv('CUSTOM_PASSIVE_API_KEY', 'test-key');
    const config: KodaXCustomProviderConfig = {
      name: 'passive-openai',
      protocol: 'openai',
      baseUrl: 'https://passive.example/v1',
      apiKeyEnv: 'CUSTOM_PASSIVE_API_KEY',
      model: 'p-model',
      supportsThinking: true,
    };
    registerCustomProviders([cloneConfig(config)]);

    const provider = createCustomProvider(cloneConfig(config));
    // The wire strategy is known; support for specific efforts is still unknown.
    expect(provider.getConfiguredReasoningCapability()).toBe('native-effort');
    expect(provider.getReasoningProfile()).toEqual({ effortStrategy: 'openai-chat-effort', allowCustomEffort: true });
    expect(getCustomProviderList().find((p) => p.name === 'passive-openai')?.reasoningCapability).toBe('native-effort');
    expect(getCustomModelCapabilities('passive-openai', 'p-model')?.reasoningCapability).toBe('native-effort');
    // The model is still thinking-capable — reflected by supportsThinking, not the label.
    expect(getCustomModelCapabilities('passive-openai', 'p-model')?.supportsThinking).toBe(true);
  });

  it('resolves custom providers after checking the built-in registry first', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'configured-key');
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM)]);

    expect(isKnownProvider('custom-openai')).toBe(true);
    expect(isKnownProvider('openai')).toBe(true);
    expect(isKnownProvider('missing-provider')).toBe(false);

    const provider = resolveProvider('custom-openai');

    expect(provider.name).toBe('custom-openai');
    expect(provider.getModel()).toBe('custom-main');
    expect(getAvailableProviderNames()).toContain('custom-openai');
  });

  it('reports both built-in and custom providers when resolution fails', () => {
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM)]);

    const error: unknown = (() => {
      try {
        resolveProvider('missing-provider');
        return undefined;
      } catch (caught: unknown) {
        return caught;
      }
    })();
    expect(error).toBeInstanceOf(KodaXProviderError);
    expect(error).toMatchObject({
      message: expect.stringMatching(/Unknown provider: missing-provider\. Available:/),
      metadata: {
        failureCode: 'provider_not_registered',
        stage: 'catalog',
      },
    });
    expect(() => resolveProvider('missing-provider')).toThrowError(/custom-openai/);
    expect(() => resolveProvider('missing-provider')).toThrowError(/openai/);
  });
});

describe('custom provider imageInput', () => {
  afterEach(() => {
    registerCustomProviders([]);
    vi.unstubAllEnvs();
  });

  it('imageInput:true forces multimodalSupport image-input on the provider instance', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      imageInput: true,
    });

    const profile = provider.getCapabilityProfile();
    expect(profile.multimodalSupport).toBe('image-input');
    // Explicit partial-profile fields survive the merge.
    expect(profile.mcpSupport).toBe('native');
  });

  it('keeps multimodalSupport none when imageInput is absent', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider(cloneConfig(OPENAI_CUSTOM));

    expect(provider.getCapabilityProfile().multimodalSupport).toBe('none');
  });

  it('imageInput:true overrides an explicit capabilityProfile multimodalSupport none', () => {
    vi.stubEnv('CUSTOM_OPENAI_API_KEY', 'test-key');
    const provider = createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      imageInput: true,
      capabilityProfile: {
        ...cloneConfig(OPENAI_CUSTOM).capabilityProfile!,
        multimodalSupport: 'none',
      },
    });

    expect(provider.getCapabilityProfile().multimodalSupport).toBe('image-input');
  });

  it('getCustomProviderList reflects the merged profile', () => {
    registerCustomProviders([{ ...cloneConfig(OPENAI_CUSTOM), imageInput: true }]);

    const entry = getCustomProviderList().find((p) => p.name === 'custom-openai');
    expect(entry?.capabilityProfile.multimodalSupport).toBe('image-input');
  });

  it('getCustomProviderCapabilityProfile is keyless and case-insensitive', () => {
    // No CUSTOM_OPENAI_API_KEY stubbed — the lookup must not require the key.
    registerCustomProviders([{ ...cloneConfig(OPENAI_CUSTOM), imageInput: true }]);

    expect(getCustomProviderCapabilityProfile('custom-openai')?.multimodalSupport)
      .toBe('image-input');
    expect(getCustomProviderCapabilityProfile('CUSTOM-OPENAI')?.multimodalSupport)
      .toBe('image-input');
    // Default profile (no flag) still resolves, keyless.
    registerCustomProviders([cloneConfig(OPENAI_CUSTOM)]);
    expect(getCustomProviderCapabilityProfile('custom-openai')?.multimodalSupport)
      .toBe('none');
    expect(getCustomProviderCapabilityProfile('not-registered')).toBeUndefined();
  });

  it('rejects a non-boolean imageInput', () => {
    expect(() => createCustomProvider({
      ...cloneConfig(OPENAI_CUSTOM),
      imageInput: 'yes' as unknown as boolean,
    })).toThrowError(/imageInput/);
  });
});

describe('interrupted tool-turn repair reaches custom providers (cross-provider switching)', () => {
  function anthropicStream(): AsyncIterable<unknown> {
    return {
      [Symbol.asyncIterator]() {
        let index = 0;
        const events = [{ type: 'message_start' }, { type: 'message_stop' }];
        return {
          next: async () => (index >= events.length
            ? { done: true, value: undefined }
            : { done: false, value: events[index++] }),
        };
      },
    };
  }

  const interruptedHistory: KodaXMessage[] = [
    { role: 'user', content: 'Run the checks.' },
    {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Running both checks.' },
        { type: 'tool_use', id: 'call_a', name: 'bash', input: { command: 'a' } },
        { type: 'tool_use', id: 'call_b', name: 'bash', input: { command: 'b' } },
      ],
    },
    { role: 'user', content: 'continue' },
  ];

  it('synthesizes tool_results on anthropic-protocol custom providers', async () => {
    vi.stubEnv('CUSTOM_DS_ANTHROPIC_KEY', 'test-key');
    const create = vi.fn().mockResolvedValue(anthropicStream());
    const provider = createCustomProvider({
      name: 'custom-ds-anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKeyEnv: 'CUSTOM_DS_ANTHROPIC_KEY',
      model: 'deepseek-flash',
    });
    Reflect.set(provider, '_client', { messages: { create } });

    await provider.stream(interruptedHistory, [], 'system', undefined);

    const wire = create.mock.calls[0]?.[0];
    const assistant = wire.messages.find((m: { role: string }) => m.role === 'assistant');
    expect(assistant.content.filter((b: any) => b.type === 'tool_use').map((b: any) => b.id))
      .toEqual(['call_a', 'call_b']);
    const followUp = wire.messages[wire.messages.length - 1];
    expect(followUp.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_a',
      is_error: true,
    });
    expect(followUp.content[1]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_b',
      is_error: true,
    });
  });

  it('synthesizes tool messages on openai-protocol custom providers', async () => {
    vi.stubEnv('CUSTOM_DS_OPENAI_KEY', 'test-key');
    async function* streamChunks() {
      yield { choices: [{ delta: {}, finish_reason: 'stop' }] };
    }
    const create = vi.fn().mockImplementation((params: { stream?: boolean }) => (
      params.stream
        ? Promise.resolve(streamChunks())
        : Promise.resolve({
            choices: [
              { message: { role: 'assistant', content: 'ok', tool_calls: [] }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })
    ));
    const provider = createCustomProvider({
      name: 'custom-ds-openai',
      protocol: 'openai',
      baseUrl: 'https://api.deepseek.com',
      apiKeyEnv: 'CUSTOM_DS_OPENAI_KEY',
      model: 'deepseek-flash',
      maxOutputTokensField: 'max_tokens',
    });
    Reflect.set(provider, '_client', { chat: { completions: { create } } });

    await provider.stream(interruptedHistory, [], 'system', undefined);

    const wire = create.mock.calls[0]?.[0];
    expect(wire.messages.map((m: any) => m.role)).toEqual([
      'system',
      'user',
      'assistant',
      'tool',
      'tool',
      'user',
    ]);
    expect(wire.messages[2].tool_calls.map((tc: any) => tc.id)).toEqual(['call_a', 'call_b']);
    expect(wire.messages[3]).toMatchObject({
      tool_call_id: 'call_a',
      content: expect.stringContaining('[Tool Error]'),
    });
    expect(wire.messages[4]).toMatchObject({
      tool_call_id: 'call_b',
      content: expect.stringContaining('[Tool Error]'),
    });
  });
});

describe('non-adjacent results reach custom providers (cross-provider switching)', () => {
  it('preserves real non-adjacent results on anthropic-protocol custom providers', async () => {
    vi.stubEnv('CUSTOM_DS_ANTHROPIC_KEY', 'test-key');
    let index = 0;
    const events = [{ type: 'message_start' }, { type: 'message_stop' }];
    const create = vi.fn().mockResolvedValue({
      [Symbol.asyncIterator]() {
        return {
          next: async () => (index >= events.length
            ? { done: true, value: undefined }
            : { done: false, value: events[index++] }),
        };
      },
    });
    const provider = createCustomProvider({
      name: 'custom-ds-anthropic-nonadjacent',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      apiKeyEnv: 'CUSTOM_DS_ANTHROPIC_KEY',
      model: 'deepseek-flash',
    });
    Reflect.set(provider, '_client', { messages: { create } });

    await provider.stream(
      [
        { role: 'user', content: 'do x' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'call_a', name: 'bash', input: {} },
            { type: 'tool_use', id: 'call_b', name: 'bash', input: {} },
          ],
        },
        { role: 'user', content: 'hold on' },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'call_a', content: 'real-a' },
            { type: 'tool_result', tool_use_id: 'call_b', content: 'real-b' },
          ],
        },
      ] as never[],
      [],
      'system',
      undefined,
    );

    const wire = create.mock.calls[0]?.[0];
    const resultsTurn = wire.messages[wire.messages.length - 1];
    expect(resultsTurn.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_a',
      content: 'real-a',
    });
    expect(resultsTurn.content[1]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_b',
      content: 'real-b',
    });
    expect(JSON.stringify(wire)).not.toContain('[Tool Error]');
  });

  it('allows omitting apiKeyEnv and resolves keys via credential scope or stored ambient source', () => {
    const config: KodaXCustomProviderConfig = {
      name: 'keyless-custom',
      protocol: 'openai',
      baseUrl: 'https://keyless.example/v1',
      model: 'gpt-keyless',
    };
    registerCustomProviders([config]);

    const provider = createCustomProvider(config);
    expect(provider.getApiKeyEnv()).toBe('');
    expect(provider.isConfigured()).toBe(false);
    expect(getCustomProviderList().find((p) => p.name === 'keyless-custom')?.configured).toBe(false);

    // Scoped credential (e.g. one-shot apiKey or credential lease) marks it configured.
    const scopedConfigured = runWithProviderCredential('keyless-custom', 'sk-leased', () => provider.isConfigured());
    expect(scopedConfigured).toBe(true);

    // Ambient stored key (e.g. provider.key.set / auth.json) marks it configured without env var.
    const uninstall = setAmbientProviderKeySource((name) => (name === 'keyless-custom' ? 'sk-stored' : undefined));
    try {
      expect(provider.isConfigured()).toBe(true);
      expect(getCustomProviderList().find((p) => p.name === 'keyless-custom')?.configured).toBe(true);
    } finally {
      uninstall();
    }

    // Explicitly passing empty apiKeyEnv is rejected.
    expect(() =>
      createCustomProvider({
        ...config,
        apiKeyEnv: '   ',
      }),
    ).toThrowError(/apiKeyEnv/i);
  });

  it('inherits built-in capabilities, runtime extras, and cost rates when baseProvider matches protocol and official baseUrl', () => {
    vi.stubEnv('KBOT_KEY_1', 'sk-test');
    const config: KodaXCustomProviderConfig = {
      name: 'kbot-connection-zhipu',
      baseProvider: 'zhipu-coding',
      protocol: 'anthropic',
      baseUrl: 'https://OPEN.BIGMODEL.CN/api/anthropic///',
      apiKeyEnv: 'KBOT_KEY_1',
      model: 'glm-5.4',
    };
    registerCustomProviders([config]);

    const provider = createCustomProvider(config);
    const builtinZhipu = resolveProvider('zhipu-coding');
    expect(provider.getBaseProvider()).toBe('zhipu-coding');
    expect(provider.getStreamMaxDurationMs('glm-5.4')).toBe(300_000);
    expect(provider.getReasoningProfile('glm-5.4')).toEqual(builtinZhipu.getReasoningProfile('glm-5.4'));
    expect(provider.getEffectiveContextWindow('glm-5.4')).toBe(builtinZhipu.getEffectiveContextWindow('glm-5.4'));
    expect(getCostRate('kbot-connection-zhipu', 'glm-5.4')).toEqual(getCostRate('zhipu-coding', 'glm-5.4'));
    expect(getCostRateBasis('kbot-connection-zhipu', 'glm-5.4')).toBe('nominal');

    // Anthropic official alias inherits strictThinkingSignature, cacheCapabilities, and estimate cost rate.
    const anthAlias: KodaXCustomProviderConfig = {
      name: 'kbot-connection-anth',
      baseProvider: 'anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/',
      apiKeyEnv: 'KBOT_KEY_1',
      model: 'claude-sonnet-5-5',
    };
    registerCustomProviders([anthAlias]);
    const anthProvider = createCustomProvider(anthAlias);
    expect(anthProvider.getBaseProvider()).toBe('anthropic');
    expect(anthProvider.getEffectiveStrictThinkingSignature('claude-sonnet-5-5')).toBe(true);
    expect(anthProvider.getCacheCapabilities('claude-sonnet-5-5')).toBeDefined();
    expect(getCostRate('kbot-connection-anth', 'claude-sonnet-5-5')).toEqual(getCostRate('anthropic', 'claude-sonnet-5-5'));
    expect(getCostRateBasis('kbot-connection-anth', 'claude-sonnet-5-5')).toBe('estimate');
  });

  it('applies a model capability preset on a relay without assuming official endpoint identity', async () => {
    vi.stubEnv('KBOT_PROXY_KEY', 'test-key');
    const capabilityPreset = { provider: 'zhipu', model: 'glm-5.3' } as const;
    const config: KodaXCustomProviderConfig = {
      name: 'kbot-relay', protocol: 'openai', baseUrl: 'https://proxy.example.com/v1',
      apiKeyEnv: 'KBOT_PROXY_KEY', model: 'relay-glm',
      reasoning: 'none',
      models: [{ id: 'relay-glm', capabilityPreset }, 'plain'],
    };
    registerCustomProviders([config]);
    const provider = createCustomProvider(config);
    expect(provider.getEffectiveContextWindow()).toBe(1_000_000);
    expect(provider.getEffectiveMaxOutputTokens()).toBe(131_072);
    expect(provider.getReasoningProfile()).toMatchObject({
      supportsDisabledThinking: false, effortAliases: { none: 'low' },
    });
    expect(getCustomModelCapabilities(config.name, config.model)).toMatchObject({
      contextWindow: 1_000_000, maxOutputTokens: 131_072, reasoningProfile: provider.getReasoningProfile(),
    });
    expect(provider.getBaseProvider()).toBeUndefined();
    expect(getCostRate(config.name, config.model)).toBeUndefined();
    expect(provider.getEffectiveReplayReasoningContent()).toBe(false);
    expect(provider.getReasoningProfile('plain')?.effortStrategy).toBe('none');
    expect(getCustomModelCapabilities(config.name, 'plain')?.multimodalSupport).toBe('none');
    const requests: Record<string, unknown>[] = [];
    await provider.complete([{ role: 'user', content: 'hi' }], [], 'sys', { effort: 'none' }, {
      fetch: async (url, init) => {
        expect(String(url)).toContain(config.baseUrl);
        requests.push(JSON.parse(String(init?.body)));
        return Response.json({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] });
      },
    });
    expect(requests[0]).toMatchObject({ model: 'relay-glm', reasoning_effort: 'low' });
  });

  it('treats undefined SDK fields as omitted when applying a capability preset', () => {
    const relay = createCustomProvider({
      name: 'relay', protocol: 'openai', baseUrl: 'https://proxy.example.com/v1', model: 'glm',
      models: [{
        id: 'glm', capabilityPreset: { provider: 'zhipu', model: 'glm-5.3' },
        contextWindow: undefined, maxOutputTokens: undefined, reasoningProfile: undefined,
      }],
    });
    expect(relay.getEffectiveMaxOutputTokens()).toBe(131_072);
    expect(relay.getEffectiveContextWindow()).toBe(1_000_000);
    expect(relay.getReasoningProfile()?.reasoningPreset).toBe('zai-glm-5.3');
  });

  it('validates capability presets and gives explicit model and connection fields priority', () => {
    const capabilityPreset = { provider: 'zhipu', model: 'glm-5.3' } as const;
    const config: KodaXCustomProviderConfig = {
      name: 'custom-relay', protocol: 'openai', baseUrl: 'https://proxy.example.com/v1',
      model: 'relay', maxOutputTokens: 5000, contextWindow: 60_000,
      models: [{ id: 'relay', capabilityPreset, maxOutputTokens: 4000, reasoning: 'none' }],
    };
    const relay = createCustomProvider(config);
    expect(relay.getEffectiveMaxOutputTokens()).toBe(4000);
    expect(relay.getEffectiveContextWindow()).toBe(60_000);
    expect(relay.getReasoningProfile()?.effortStrategy).toBe('none');
    const adjusted = createCustomProvider({ ...config, models: [
      { id: 'relay', capabilityPreset, reasoning: { defaultEffort: 'low' } },
    ] });
    expect(adjusted.getReasoningProfile()).toMatchObject({ defaultEffort: 'low', reasoningPreset: 'zai-glm-5.3' });
    expect(() => createCustomProvider({ ...config, models: [
      { id: 'relay', capabilityPreset: { ...capabilityPreset, model: 'unknown' } },
    ] })).toThrow(/capabilityPreset/);
    expect(() => createCustomProvider({ ...config, api: 'responses' })).toThrow(/capabilityPreset/);
  });

  it('silently degrades to a plain custom provider when baseProvider protocol or baseUrl does not match official values', () => {
    vi.stubEnv('KBOT_PROXY_KEY', 'sk-proxy');
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const proxyConfig: KodaXCustomProviderConfig = {
      name: 'kbot-proxy-anth',
      baseProvider: 'anthropic',
      protocol: 'anthropic',
      baseUrl: 'https://proxy.corp.local/anthropic',
      apiKeyEnv: 'KBOT_PROXY_KEY',
      model: 'claude-sonnet-5-5',
    };
    const wrongProtocol: KodaXCustomProviderConfig = {
      name: 'kbot-wrong-proto',
      baseProvider: 'anthropic',
      protocol: 'openai',
      baseUrl: 'https://api.anthropic.com',
      apiKeyEnv: 'KBOT_PROXY_KEY',
      model: 'claude-sonnet-5-5',
    };

    expect(() => registerCustomProviders([proxyConfig, wrongProtocol])).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('did not match protocol/official baseUrl'));

    const proxyProvider = createCustomProvider(proxyConfig);
    expect(proxyProvider.getBaseProvider()).toBeUndefined();
    expect(proxyProvider.getEffectiveStrictThinkingSignature('claude-sonnet-5-5')).toBe(false);
    expect(getCostRate('kbot-proxy-anth', 'claude-sonnet-5-5')).toBeUndefined();

    const wrongProtoProvider = createCustomProvider(wrongProtocol);
    expect(wrongProtoProvider.getBaseProvider()).toBeUndefined();
    expect(getCostRate('kbot-wrong-proto', 'claude-sonnet-5-5')).toBeUndefined();
  });
});
