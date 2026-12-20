import { describe, expect, it } from 'vitest';
import {
  normalizeProviderModelTiers,
  resolveModelTier,
} from './model-tiers.js';
import { createCustomProvider, validateCustomProviderConfig } from './providers/custom-provider.js';

describe('resolveModelTier', () => {
  it('follows strict precedence: explicit -> provider tier -> provider declared -> global tier -> currentModel -> providerDefault', () => {
    const base = {
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-custom',
      providerDefaultModel: 'deepseek-v4',
      tier: 'fast' as const,
      providerDeclaredTiers: { fast: 'deepseek-declared-fast', deep: 'deepseek-declared-deep' },
      modelTiers: {
        providers: { deepseek: { fast: 'deepseek-provider-fast', deep: 'deepseek-provider-deep' } },
        fast: { provider: 'openai', model: 'gpt-5-mini' },
        deep: { provider: 'anthropic', model: 'claude-opus-5' },
      },
      env: { KODAX_FAST_PROVIDER: 'env-provider', KODAX_FAST_MODEL: 'env-fast' },
    };

    // 1. Explicit model wins over everything
    expect(resolveModelTier({ ...base, explicitModel: 'explicit-model' })).toEqual({
      provider: 'deepseek',
      model: 'explicit-model',
      tier: 'fast',
      source: 'explicit',
    });

    // 1b. Explicit provider + model
    expect(resolveModelTier({ ...base, explicitProvider: 'openai', explicitModel: 'gpt-5' })).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      tier: 'fast',
      source: 'explicit',
    });

    // 1c. Explicit provider without model does NOT leak currentModel from another provider
    expect(resolveModelTier({ ...base, explicitProvider: 'openai' })).toEqual({
      provider: 'openai',
      tier: 'fast',
      source: 'explicit',
    });

    // 2. Provider-level configured tier beats provider-declared and global tier
    expect(resolveModelTier(base)).toEqual({
      provider: 'deepseek',
      model: 'deepseek-provider-fast',
      tier: 'fast',
      source: 'provider-tier',
    });

    // 3. Provider-declared tier (e.g. custom provider fastModel) beats global tier
    expect(resolveModelTier({
      ...base,
      modelTiers: { fast: { provider: 'openai', model: 'gpt-5-mini' } },
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-declared-fast',
      tier: 'fast',
      source: 'provider-declared',
    });

    // 4. Global configured tier beats env fallback and currentModel
    expect(resolveModelTier({
      ...base,
      providerDeclaredTiers: undefined,
      modelTiers: { fast: { provider: 'openai', model: 'gpt-5-mini' } },
    })).toEqual({
      provider: 'openai',
      model: 'gpt-5-mini',
      tier: 'fast',
      source: 'global-tier',
    });

    // 4b. Env fallback works when modelTiers has no fast target and env is provided
    expect(resolveModelTier({
      ...base,
      providerDeclaredTiers: undefined,
      modelTiers: undefined,
    })).toEqual({
      provider: 'env-provider',
      model: 'env-fast',
      tier: 'fast',
      source: 'global-tier',
    });

    // 5. Current model override is preserved when tier is unconfigured
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-custom',
      providerDefaultModel: 'deepseek-v4',
      tier: 'fast',
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-custom',
      tier: 'fast',
      source: 'current',
    });

    // 6. Provider default is used when currentModel is absent
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      providerDefaultModel: 'deepseek-v4',
      tier: 'fast',
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4',
      tier: 'fast',
      source: 'provider-default',
    });
  });

  it('keeps currentModel (modelOverride) for tier="default" or omitted tier without applying fast/deep', () => {
    const resolved = resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      providerDefaultModel: 'deepseek-v4',
      tier: 'default',
      providerDeclaredTiers: { fast: 'deepseek-flash', deep: 'deepseek-deep' },
      modelTiers: {
        providers: { deepseek: { fast: 'deepseek-flash', deep: 'deepseek-deep' } },
        fast: { provider: 'openai', model: 'gpt-5-mini' },
      },
      env: null,
    });
    expect(resolved).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      tier: 'default',
      source: 'current',
    });
  });

  it('enforces sameProviderOnly by ignoring cross-provider global tiers and falling back to currentModel', () => {
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      providerDefaultModel: 'deepseek-v4',
      tier: 'fast',
      modelTiers: {
        fast: { provider: 'openai', model: 'gpt-5-mini' },
      },
      sameProviderOnly: true,
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      tier: 'fast',
      source: 'current',
    });

    // Same-provider global tier is still honored under sameProviderOnly
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'fast',
      modelTiers: {
        fast: { provider: 'deepseek', model: 'deepseek-flash' },
      },
      sameProviderOnly: true,
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-flash',
      tier: 'fast',
      source: 'global-tier',
    });

    // Bare global model without provider is ignored under sameProviderOnly
    // because its owning provider is unspecified and could mismatch currentProvider.
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'fast',
      modelTiers: {
        fast: { model: 'gpt-5-mini' },
      },
      sameProviderOnly: true,
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      tier: 'fast',
      source: 'current',
    });

    // Without sameProviderOnly, a bare global model retains legacy fallback onto currentProvider.
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'fast',
      modelTiers: {
        fast: { model: 'deepseek-flash' },
      },
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-flash',
      tier: 'fast',
      source: 'global-tier',
    });
  });

  it('resolves global tier atomically per source without mixing config provider with env model (or vice versa)', () => {
    // Explicit global provider with no model must NOT borrow model from env
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'fast',
      modelTiers: {
        fast: { provider: 'local' },
      },
      env: {
        KODAX_FAST_PROVIDER: 'deepseek',
        KODAX_FAST_MODEL: 'deepseek-flash',
      },
    })).toEqual({
      provider: 'local',
      tier: 'fast',
      source: 'global-tier',
    });

    // Explicit global model with no provider must NOT borrow provider from env
    expect(resolveModelTier({
      currentProvider: 'local',
      currentModel: 'local-pro',
      tier: 'fast',
      modelTiers: {
        fast: { model: 'local-mini' },
      },
      env: {
        KODAX_FAST_PROVIDER: 'deepseek',
        KODAX_FAST_MODEL: 'deepseek-flash',
      },
    })).toEqual({
      provider: 'local',
      model: 'local-mini',
      tier: 'fast',
      source: 'global-tier',
    });

    // Explicit global provider matching currentProvider with no model must NOT borrow env model
    expect(resolveModelTier({
      currentProvider: 'local',
      currentModel: 'local-pro',
      tier: 'fast',
      modelTiers: {
        fast: { provider: 'local' },
      },
      env: {
        KODAX_FAST_PROVIDER: 'deepseek',
        KODAX_FAST_MODEL: 'deepseek-flash',
      },
    })).toEqual({
      provider: 'local',
      model: 'local-pro',
      tier: 'fast',
      source: 'current',
    });
  });

  it('rejects explicitProvider pointing to another provider when sameProviderOnly is true', () => {
    expect(() => resolveModelTier({
      currentProvider: 'deepseek',
      explicitProvider: 'openai',
      explicitModel: 'gpt-5-mini',
      sameProviderOnly: true,
      env: null,
    })).toThrow(/sameProviderOnly/i);
  });

  it('does not leak currentModel across a global provider switch that omits model', () => {
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'deep',
      modelTiers: {
        deep: { provider: 'anthropic' },
      },
      env: null,
    })).toEqual({
      provider: 'anthropic',
      tier: 'deep',
      source: 'global-tier',
    });
  });

  it('disables process.env fallback when env is null or when explicit modelTiers is supplied without env', () => {
    expect(resolveModelTier({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      tier: 'fast',
      modelTiers: {},
      env: null,
    })).toEqual({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
      tier: 'fast',
      source: 'current',
    });
  });

  it('normalizes providerModelTiers entries by trimming whitespace and dropping empty records', () => {
    expect(normalizeProviderModelTiers({
      ' deepseek ': { fast: ' deepseek-flash ', deep: '  ' },
      empty: { fast: '   ' },
      '   ': { fast: 'ignored' },
    })).toEqual({
      deepseek: { fast: 'deepseek-flash' },
    });
    expect(normalizeProviderModelTiers({})).toBeUndefined();
  });
});

describe('custom provider declared fastModel / deepModel', () => {
  it('validates and exposes fastModel and deepModel on custom provider instances', () => {
    const custom = {
      name: 'my-deepseek-relay',
      protocol: 'openai' as const,
      baseUrl: 'https://relay.example.com/v1',
      apiKeyEnv: 'MY_RELAY_KEY',
      model: 'deepseek-v4-pro',
      fastModel: 'deepseek-flash',
      deepModel: 'deepseek-v4-deep',
    };
    expect(() => validateCustomProviderConfig(custom)).not.toThrow();

    const provider = createCustomProvider(custom);
    expect(provider.getTierModel('fast')).toBe('deepseek-flash');
    expect(provider.getTierModel('deep')).toBe('deepseek-v4-deep');
    expect(provider.getTierModels()).toEqual({
      fast: 'deepseek-flash',
      deep: 'deepseek-v4-deep',
    });
  });

  it('rejects empty or non-string fastModel / deepModel on custom providers', () => {
    const base = {
      name: 'bad-relay',
      protocol: 'openai' as const,
      baseUrl: 'https://relay.example.com/v1',
      model: 'm1',
    };
    expect(() => validateCustomProviderConfig({ ...base, fastModel: '   ' })).toThrow(/fastModel/i);
    expect(() => validateCustomProviderConfig({ ...base, deepModel: '' })).toThrow(/deepModel/i);
  });
});
