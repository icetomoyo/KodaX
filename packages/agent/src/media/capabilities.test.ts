import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_VIDEO_BYTES,
  registerCustomProviders,
} from '@kodax-ai/llm';

import { getModelInputCapabilities } from './capabilities.js';

const ARK_CODING_IMAGE_MODELS = [
  'deepseek-v4.1-flash',
  'deepseek-v4.1-flash-economy',
  'glm-5.3-flash',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2.8-preview',
  'doubao-seed-2.0-code',
  'doubao-seed-2.0-pro',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'MiniMax-M3',
] as const;

const QWEN_TOKEN_PLAN_IMAGE_MODELS = [
  'qwen3.8-max',
  'qwen3.8-flash',
  'qwen3.7-plus',
  'deepseek-v4.1-flash',
  'qwen3.6-flash',
] as const;

const QWEN_TOKEN_PLAN_TEXT_MODELS = [
  'qwen3.7-max',
  'glm-5.3',
  'glm-5.2',
  'deepseek-v4-pro',
] as const;

describe('getModelInputCapabilities', () => {
  it('supports official OpenAI image input from provider-specific capability metadata', () => {
    const caps = getModelInputCapabilities({ provider: 'openai' });
    expect(caps.image.status).toBe('supported');
    expect(caps.image.sdkSupported).toBe(true);
    expect(caps.video.status).toBe('unsupported');
    expect(caps.file.status).toBe('unsupported');
  });

  it('supports documented Kimi model aliases', () => {
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'kimi-k3.2-flash' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'kimi-k3.2-flash' }).video.status).toBe('provider-native-unwired');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'k3.2-flash' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3.2-flash' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3.2-flash' }).video.status).toBe('provider-native-unwired');
    expect(getModelInputCapabilities({ provider: 'minimax-coding', model: 'DeepSeek-Flash' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'minimax-coding', model: 'DeepSeek-Flash' }).video.status).toBe('unsupported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'kimi-k3' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'kimi-k3' }).video.status).toBe('provider-native-unwired');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'k2.6' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'k2.7-code' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'k2.7-code-highspeed' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi', model: 'kimi-k2.5' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3-256k' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3' }).video.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3' }).video.maxBytes).toBe(DEFAULT_MAX_VIDEO_BYTES);
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'kimi-for-coding' }).video.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'kimi-for-coding-highspeed' }).video.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'k3-256k' }).video.status).toBe('unsupported');
    expect(getModelInputCapabilities({ provider: 'kimi-code' }).video.status).toBe('unsupported');
    expect(getModelInputCapabilities({ provider: 'kimi-code', model: 'kimi-for-coding-highspeed' }).image.status).toBe('supported');
  });

  it.each(ARK_CODING_IMAGE_MODELS)(
    'supports image but not video input for verified Ark Coding route %s',
    (model) => {
      const caps = getModelInputCapabilities({ provider: 'ark-coding', model });
      expect(caps.image.status).toBe('supported');
      expect(caps.video.status).toBe('unsupported');
    },
  );

  it.each(['doubao-seed-2.0-lite', 'MiniMax-M2.7', 'deepseek-v4-pro'])(
    'keeps unverified nearby Ark Coding route %s image-unsupported',
    (model) => {
      expect(getModelInputCapabilities({ provider: 'ark-coding', model }).image.status).toBe('unsupported');
    },
  );

  it.each(QWEN_TOKEN_PLAN_IMAGE_MODELS)(
    'supports image input for verified Qwen Token Plan route %s',
    (model) => {
      const caps = getModelInputCapabilities({ provider: 'qwen-token-plan', model });
      expect(caps.image.status).toBe('supported');
      expect(caps.video.status).toBe(model === 'qwen3.8-flash' ? 'supported' : 'unsupported');
    },
  );

  it.each(QWEN_TOKEN_PLAN_TEXT_MODELS)(
    'keeps Qwen Token Plan text-only route %s image-unsupported',
    (model) => {
      expect(getModelInputCapabilities({ provider: 'qwen-token-plan', model }).image.status)
        .toBe('unsupported');
    },
  );

  it('supports image but not video input for the DeepSeek vision route', () => {
    // deepseek-flash (DeepSeek-V4.1-Flash) has native image understanding.
    const caps = getModelInputCapabilities({ provider: 'deepseek', model: 'deepseek-flash' });
    expect(caps.image.status).toBe('supported');
    expect(caps.video.status).toBe('unsupported');
  });

  it.each(['deepseek-v4-flash', 'deepseek-v4-pro', 'deepseek-v4-flash-vision-exp'])(
    'keeps DeepSeek legacy route %s image-unsupported',
    (model) => {
      expect(getModelInputCapabilities({ provider: 'deepseek', model }).image.status)
        .toBe('unsupported');
    },
  );

  it('supports image input for the DeepSeek provider default model (deepseek-flash)', () => {
    expect(getModelInputCapabilities({ provider: 'deepseek' }).image.status).toBe('supported');
  });

  it('supports documented non-official image & verified native video models while keeping unwired routes fail-closed', () => {
    const supported = getModelInputCapabilities({
      provider: 'minimax-coding',
      model: 'minimax-m4',
    });
    expect(supported.image.status).toBe('supported');
    expect(supported.video.status).toBe('supported');
    expect(supported.video.nativeSupported).toBe(true);
    expect(supported.video.sdkSupported).toBe(true);
    expect(supported.video.mediaTypes).toContain('video/mp4');
    expect(supported.video.maxBytes).toBe(DEFAULT_MAX_VIDEO_BYTES);
    expect(supported.file.maxCount).toBe(0);

    const unwired = getModelInputCapabilities({
      provider: 'mimo',
      model: 'mimo-v2.6-pro',
    });
    expect(unwired.image.status).toBe('supported');
    expect(unwired.video.status).toBe('provider-native-unwired');
    expect(unwired.video.nativeSupported).toBe(true);
    expect(unwired.video.sdkSupported).toBe(false);
    expect(unwired.video.mediaTypes).toEqual([]);
    expect(unwired.video.nativeMediaTypes).toContain('video/mp4');
    expect(unwired.video.reason).toContain('not wired');

    expect(getModelInputCapabilities({ provider: 'minimax-coding' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'minimax-coding' }).video.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'mimo-coding' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'anthropic', model: 'claude-sonnet-5-5' }).video.status).toBe('unsupported');
  });

  it.each(['mimo-v2.6-pro', 'mimo-v2.6-flash'])('supports images on both %s routes without assuming Token Plan video', (model) => {
    for (const provider of ['mimo', 'mimo-coding']) {
      const caps = getModelInputCapabilities({ provider, model });
      expect(caps.image.status).toBe('supported');
      expect(caps.video.status).toBe(provider === 'mimo' ? 'provider-native-unwired' : 'unsupported');
      expect(caps.video.sdkSupported).toBe(false);
    }
  });

  it.each(['MiniMax-M4', 'MiniMax-M3.1-Flash'])('supports documented %s images and live-verified native video', (model) => {
    const caps = getModelInputCapabilities({ provider: 'minimax-coding', model });
    expect(caps.image.status).toBe('supported');
    expect(caps.video.status).toBe('supported');
    expect(caps.video.sdkSupported).toBe(true);
    expect(caps.video.maxBytes).toBe(DEFAULT_MAX_VIDEO_BYTES);
  });

  it.each([
    { provider: 'zai-coding', model: 'glm-5.3-flash' },
    { provider: 'zhipu-coding', model: 'glm-5.3-flash' },
    { provider: 'zhipu', model: 'glm-5.3-flash' },
  ] as const)(
    'supports image and live-verified native video for the GLM-5.3 Flash multimodal route $provider/$model',
    ({ provider, model }) => {
      const caps = getModelInputCapabilities({ provider, model });
      expect(caps.image.status).toBe('supported');
      expect(caps.video.status).toBe('supported');
      expect(caps.video.nativeSupported).toBe(true);
      expect(caps.video.sdkSupported).toBe(true);
      expect(caps.video.maxBytes).toBe(DEFAULT_MAX_VIDEO_BYTES);
    },
  );

  it.each(['glm-5.3', 'glm-5.2'])(
    'keeps GLM text-only flagship route zai-coding/%s image-unsupported',
    (model) => {
      expect(getModelInputCapabilities({ provider: 'zai-coding', model }).image.status).toBe('unsupported');
    },
  );
});

describe('getModelInputCapabilities: custom providers', () => {
  afterEach(() => {
    registerCustomProviders([]);
  });

  it('supports image input for a custom provider declared with imageInput:true', () => {
    registerCustomProviders([{
      name: 'my-vllm',
      protocol: 'openai',
      baseUrl: 'http://localhost:8000/v1',
      apiKeyEnv: 'MY_VLLM_API_KEY',
      model: 'Qwen/Qwen3.8-27B-Instruct',
      imageInput: true,
    }]);

    const caps = getModelInputCapabilities({
      provider: 'my-vllm',
      model: 'Qwen/Qwen3.8-27B-Instruct',
    });
    expect(caps.image.status).toBe('supported');
    expect(caps.image.sdkSupported).toBe(true);
    expect(caps.video.status).toBe('unsupported');
  });

  it('matches the custom provider name case-insensitively', () => {
    registerCustomProviders([{
      name: 'My-VLLM',
      protocol: 'openai',
      baseUrl: 'http://localhost:8000/v1',
      apiKeyEnv: 'MY_VLLM_API_KEY',
      model: 'qwen-vl',
      imageInput: true,
    }]);

    expect(getModelInputCapabilities({ provider: 'my-vllm', model: 'qwen-vl' }).image.status)
      .toBe('supported');
  });

  it('keeps custom providers without imageInput image-unsupported', () => {
    registerCustomProviders([{
      name: 'my-relay',
      protocol: 'openai',
      baseUrl: 'http://localhost:8000/v1',
      apiKeyEnv: 'MY_RELAY_API_KEY',
      model: 'some-text-model',
    }]);

    expect(getModelInputCapabilities({ provider: 'my-relay', model: 'some-text-model' }).image.status)
      .toBe('unsupported');
  });

  it('also honors an explicit capabilityProfile multimodalSupport image-input', () => {
    registerCustomProviders([{
      name: 'my-explicit-profile',
      protocol: 'anthropic',
      baseUrl: 'https://example.test/anthropic',
      apiKeyEnv: 'MY_EXPLICIT_API_KEY',
      model: 'some-vision-model',
      capabilityProfile: {
        transport: 'native-api',
        conversationSemantics: 'full-history',
        mcpSupport: 'none',
        multimodalSupport: 'image-input',
      },
    }]);

    expect(getModelInputCapabilities({ provider: 'my-explicit-profile', model: 'some-vision-model' }).image.status)
      .toBe('supported');
  });

  it('does not treat unregistered names as custom image routes', () => {
    expect(getModelInputCapabilities({ provider: 'not-a-provider', model: 'x' }).image.status)
      .toBe('unsupported');
  });

  it('honors per-model multimodalSupport overrides on mixed custom providers', () => {
    registerCustomProviders([{
      name: 'mixed-deepseek',
      protocol: 'openai',
      baseUrl: 'http://localhost:8000/v1',
      apiKeyEnv: 'MIXED_DEEPSEEK_KEY',
      model: 'deepseek-v4-pro',
      imageInput: false,
      models: [
        { id: 'deepseek-v4-pro', multimodalSupport: 'none' },
        { id: 'deepseek-flash', multimodalSupport: 'image-input' },
        { id: 'deepseek-omni', multimodalSupport: 'full' },
      ],
    }, {
      name: 'mixed-vision-default',
      protocol: 'anthropic',
      baseUrl: 'http://localhost:8001/anthropic',
      apiKeyEnv: 'MIXED_VISION_KEY',
      model: 'vision-main',
      imageInput: true,
      models: [
        { id: 'vision-main', multimodalSupport: 'image-input' },
        { id: 'text-only-sub', multimodalSupport: 'none' },
      ],
    }]);

    expect(getModelInputCapabilities({ provider: 'mixed-deepseek', model: 'deepseek-v4-pro' }).image.status).toBe('unsupported');
    expect(getModelInputCapabilities({ provider: 'mixed-deepseek', model: 'deepseek-flash' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'mixed-deepseek', model: 'deepseek-omni' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'mixed-deepseek', model: 'unlisted-model' }).image.status).toBe('unsupported');

    expect(getModelInputCapabilities({ provider: 'mixed-vision-default', model: 'vision-main' }).image.status).toBe('supported');
    expect(getModelInputCapabilities({ provider: 'mixed-vision-default', model: 'text-only-sub' }).image.status).toBe('unsupported');
    expect(getModelInputCapabilities({ provider: 'mixed-vision-default', model: 'unlisted-model' }).image.status).toBe('supported');
  });

  it('supports native video input for custom OpenAI-compat providers declaring videoInput:true with per-model overrides and maxBytes', () => {
    registerCustomProviders([{
      name: 'Qwen4-Local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN4_KEY',
      model: 'qwen4-35b-a3b',
      videoInput: true,
      maxVideoBytes: 15 * 1024 * 1024,
      models: [
        { id: 'qwen4-35b-a3b', maxVideoBytes: 10 * 1024 * 1024 },
        { id: 'qwen4-text', videoInput: false },
      ],
    }, {
      name: 'legacy-full-custom',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8001/v1',
      apiKeyEnv: 'LEGACY_FULL_KEY',
      model: 'legacy-model',
      capabilityProfile: {
        transport: 'native-api',
        conversationSemantics: 'full-history',
        mcpSupport: 'none',
        multimodalSupport: 'full',
      },
    }]);

    const mainCaps = getModelInputCapabilities({ provider: 'qwen4-local', model: 'qwen4-35b-a3b' });
    expect(mainCaps.video.status).toBe('supported');
    expect(mainCaps.video.nativeSupported).toBe(true);
    expect(mainCaps.video.sdkSupported).toBe(true);
    expect(mainCaps.video.mediaTypes).toContain('video/mp4');
    expect(mainCaps.video.maxBytes).toBe(10 * 1024 * 1024);

    const unlistedCaps = getModelInputCapabilities({ provider: 'qwen4-local', model: 'qwen4-other' });
    expect(unlistedCaps.video.status).toBe('supported');
    expect(unlistedCaps.video.maxBytes).toBe(15 * 1024 * 1024);

    const disabledCaps = getModelInputCapabilities({ provider: 'qwen4-local', model: 'qwen4-text' });
    expect(disabledCaps.video.status).toBe('unsupported');
    expect(disabledCaps.video.sdkSupported).toBe(false);

    // Legacy multimodalSupport:'full' must NOT implicitly enable video input
    const legacyCaps = getModelInputCapabilities({ provider: 'legacy-full-custom', model: 'legacy-model' });
    expect(legacyCaps.image.status).toBe('supported');
    expect(legacyCaps.video.status).toBe('unsupported');
    expect(legacyCaps.video.sdkSupported).toBe(false);
  });

  it('supports native video input for custom Anthropic-compat, Google Native, and Bedrock Converse providers while keeping official Anthropic disabled', () => {
    registerCustomProviders([
      {
        name: 'my-anthropic-compat',
        protocol: 'anthropic',
        baseUrl: 'https://compat.example/anthropic',
        apiKeyEnv: 'COMPAT_KEY',
        model: 'compat-video',
        videoInput: true,
        maxVideoBytes: 12 * 1024 * 1024,
      },
      {
        name: 'my-official-claude-alias',
        protocol: 'anthropic',
        baseProvider: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        model: 'claude-sonnet-5-5',
      },
      {
        name: 'my-gemini',
        protocol: 'google',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKeyEnv: 'KODAX_CLOUD_BROKER_ONLY',
        cloud: { service: 'gemini' },
        model: 'gemini-2.5-pro',
        videoInput: true,
        maxVideoBytes: 18 * 1024 * 1024,
      },
      {
        name: 'my-bedrock',
        protocol: 'bedrock',
        baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
        apiKeyEnv: 'KODAX_CLOUD_BROKER_ONLY',
        cloud: { service: 'bedrock', region: 'us-east-1' },
        model: 'amazon.nova-pro-v1:0',
        videoInput: true,
        maxVideoBytes: 16 * 1024 * 1024,
      },
    ]);

    const compatCaps = getModelInputCapabilities({ provider: 'my-anthropic-compat', model: 'compat-video' });
    expect(compatCaps.video.status).toBe('supported');
    expect(compatCaps.video.sdkSupported).toBe(true);
    expect(compatCaps.video.maxBytes).toBe(12 * 1024 * 1024);

    const claudeAliasCaps = getModelInputCapabilities({ provider: 'my-official-claude-alias', model: 'claude-sonnet-5-5' });
    expect(claudeAliasCaps.video.status).toBe('unsupported');
    expect(claudeAliasCaps.video.sdkSupported).toBe(false);

    const geminiCaps = getModelInputCapabilities({ provider: 'my-gemini', model: 'gemini-2.5-pro' });
    expect(geminiCaps.video.status).toBe('supported');
    expect(geminiCaps.video.sdkSupported).toBe(true);
    expect(geminiCaps.video.maxBytes).toBe(18 * 1024 * 1024);

    const bedrockCaps = getModelInputCapabilities({ provider: 'my-bedrock', model: 'amazon.nova-pro-v1:0' });
    expect(bedrockCaps.video.status).toBe('supported');
    expect(bedrockCaps.video.sdkSupported).toBe(true);
    expect(bedrockCaps.video.maxBytes).toBe(16 * 1024 * 1024);
  });
});
