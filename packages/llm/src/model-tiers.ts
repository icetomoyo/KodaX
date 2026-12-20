/**
 * Unified model tier resolution — pure, file-I/O-free model selection across
 * explicit overrides, per-provider tiers, provider-declared tiers, global tiers,
 * active model overrides, and provider defaults.
 *
 * Precedence (highest to lowest):
 *   1. Caller explicit override (`explicitProvider` / `explicitModel`)
 *   2. Provider-level tier config (`modelTiers.providers[currentProvider][tier]`)
 *   3. Provider-declared tier model (`providerDeclaredTiers[tier]`, e.g. custom provider `fastModel`/`deepModel`)
 *   4. Global tier config (`modelTiers[tier]`, falling back to `env` when enabled)
 *   5. Current effective model (`currentModel` / active `modelOverride`)
 *   6. Provider default model (`providerDefaultModel`)
 *
 * Built-in providers intentionally ship with no hardcoded fast/deep defaults:
 * unconfigured tiers always fall back to the active/default model.
 */

export type KodaXModelTier = 'fast' | 'default' | 'deep';

export interface KodaXProviderModelTierConfig {
  readonly fast?: string;
  readonly deep?: string;
}

export interface KodaXModelTierTarget {
  readonly provider?: string;
  readonly model?: string;
}

export interface KodaXModelTiersConfig {
  readonly fast?: KodaXModelTierTarget;
  readonly deep?: KodaXModelTierTarget;
  readonly providers?: Readonly<Record<string, KodaXProviderModelTierConfig>>;
}

export type KodaXModelTierResolutionSource =
  | 'explicit'
  | 'provider-tier'
  | 'provider-declared'
  | 'global-tier'
  | 'current'
  | 'provider-default';

export interface ResolveModelTierInput {
  readonly currentProvider: string;
  readonly currentModel?: string;
  readonly providerDefaultModel?: string;
  readonly tier?: KodaXModelTier;
  readonly explicitProvider?: string;
  readonly explicitModel?: string;
  /** Tier models declared directly on the provider (e.g. custom provider fastModel/deepModel). */
  readonly providerDeclaredTiers?: KodaXProviderModelTierConfig;
  /** Caller- or host-supplied tier configuration (preferred over process.env). */
  readonly modelTiers?: KodaXModelTiersConfig;
  /**
   * Optional env source for global `KODAX_FAST/DEEP_PROVIDER/MODEL` fallback.
   * Pass `null` to disable env fallback completely (strict request-level isolation).
   */
  readonly env?: Readonly<Record<string, string | undefined>> | null;
  /** Restrict model resolution to `currentProvider` without switching providers. */
  readonly sameProviderOnly?: boolean;
}

export interface ResolvedModelTier {
  readonly provider: string;
  readonly model?: string;
  readonly tier: KodaXModelTier;
  readonly source: KodaXModelTierResolutionSource;
}

function trimNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalize a `providerModelTiers` map by trimming keys/values and omitting empty entries.
 */
export function normalizeProviderModelTiers(
  raw: Readonly<Record<string, KodaXProviderModelTierConfig | undefined>> | undefined,
): Readonly<Record<string, KodaXProviderModelTierConfig>> | undefined {
  if (!raw) return undefined;
  const result: Record<string, KodaXProviderModelTierConfig> = {};
  for (const [providerName, entry] of Object.entries(raw)) {
    const provider = trimNonEmpty(providerName);
    if (!provider || !entry) continue;
    const fast = trimNonEmpty(entry.fast);
    const deep = trimNonEmpty(entry.deep);
    if (fast !== undefined || deep !== undefined) {
      result[provider] = {
        ...(fast !== undefined ? { fast } : {}),
        ...(deep !== undefined ? { deep } : {}),
      };
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function resolveGlobalTierTarget(
  tier: 'fast' | 'deep',
  modelTiers: KodaXModelTiersConfig | undefined,
  env: Readonly<Record<string, string | undefined>> | null | undefined,
): KodaXModelTierTarget | undefined {
  // Resolve the global target atomically per source so a configured provider is
  // never paired with an unrelated env model (or vice versa).
  const configured = modelTiers?.[tier];
  const configuredProvider = trimNonEmpty(configured?.provider);
  const configuredModel = trimNonEmpty(configured?.model);
  if (configuredProvider !== undefined || configuredModel !== undefined) {
    return {
      ...(configuredProvider !== undefined ? { provider: configuredProvider } : {}),
      ...(configuredModel !== undefined ? { model: configuredModel } : {}),
    };
  }

  const envSource = env === null ? undefined : (env ?? process.env);
  if (envSource === undefined) return undefined;
  const providerEnv = tier === 'fast' ? 'KODAX_FAST_PROVIDER' : 'KODAX_DEEP_PROVIDER';
  const modelEnv = tier === 'fast' ? 'KODAX_FAST_MODEL' : 'KODAX_DEEP_MODEL';
  const envProvider = trimNonEmpty(envSource[providerEnv]);
  const envModel = trimNonEmpty(envSource[modelEnv]);
  if (envProvider === undefined && envModel === undefined) return undefined;
  return {
    ...(envProvider !== undefined ? { provider: envProvider } : {}),
    ...(envModel !== undefined ? { model: envModel } : {}),
  };
}

export function resolveModelTier(input: ResolveModelTierInput): ResolvedModelTier {
  const currentProvider = trimNonEmpty(input.currentProvider);
  if (currentProvider === undefined) {
    throw new Error('resolveModelTier: currentProvider must be a non-empty string.');
  }

  const tier: KodaXModelTier = input.tier ?? 'default';
  const currentModel = trimNonEmpty(input.currentModel);
  const providerDefaultModel = trimNonEmpty(input.providerDefaultModel);
  const explicitProvider = trimNonEmpty(input.explicitProvider);
  const explicitModel = trimNonEmpty(input.explicitModel);

  // 1. Caller explicit override
  if (explicitProvider !== undefined || explicitModel !== undefined) {
    if (input.sameProviderOnly === true && explicitProvider !== undefined && explicitProvider !== currentProvider) {
      throw new Error(
        `resolveModelTier: explicitProvider "${explicitProvider}" violates sameProviderOnly for provider "${currentProvider}".`,
      );
    }
    const provider = explicitProvider ?? currentProvider;
    const model = explicitModel
      ?? (provider === currentProvider ? (currentModel ?? providerDefaultModel) : undefined);
    return {
      provider,
      ...(model !== undefined ? { model } : {}),
      tier,
      source: 'explicit',
    };
  }

  // 2-4. Tier lookup for fast / deep
  if (tier === 'fast' || tier === 'deep') {
    // 2. Provider-level configured tier
    const providerTierModel = trimNonEmpty(input.modelTiers?.providers?.[currentProvider]?.[tier]);
    if (providerTierModel !== undefined) {
      return {
        provider: currentProvider,
        model: providerTierModel,
        tier,
        source: 'provider-tier',
      };
    }

    // 3. Provider-declared tier (e.g. custom provider fastModel/deepModel)
    const declaredModel = trimNonEmpty(input.providerDeclaredTiers?.[tier]);
    if (declaredModel !== undefined) {
      return {
        provider: currentProvider,
        model: declaredModel,
        tier,
        source: 'provider-declared',
      };
    }

    // 4. Global tier config (+ optional env fallback)
    const globalTarget = resolveGlobalTierTarget(tier, input.modelTiers, input.env);
    if (globalTarget !== undefined) {
      // Under sameProviderOnly, only accept a global tier that explicitly names
      // currentProvider. An unattributed global model (no provider) cannot be
      // trusted to belong to currentProvider and safely falls back to current/default.
      const allowedUnderSameProvider =
        input.sameProviderOnly !== true || globalTarget.provider === currentProvider;
      if (allowedUnderSameProvider) {
        const targetProvider = globalTarget.provider ?? currentProvider;
        const crossesProvider = targetProvider !== currentProvider;
        if (globalTarget.model !== undefined) {
          return {
            provider: targetProvider,
            model: globalTarget.model,
            tier,
            source: 'global-tier',
          };
        }
        if (crossesProvider) {
          // Switching providers without a paired model: never leak currentModel across providers.
          return {
            provider: targetProvider,
            tier,
            source: 'global-tier',
          };
        }
        // Global provider explicitly matches currentProvider with no model -> fall through to current/default.
      }
    }
  }

  // 5. Preserve active currentModel (modelOverride)
  if (currentModel !== undefined) {
    return {
      provider: currentProvider,
      model: currentModel,
      tier,
      source: 'current',
    };
  }

  // 6. Fallback to provider default model
  return {
    provider: currentProvider,
    ...(providerDefaultModel !== undefined ? { model: providerDefaultModel } : {}),
    tier,
    source: 'provider-default',
  };
}
