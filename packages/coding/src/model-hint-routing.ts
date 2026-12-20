/**
 * FEATURE_102 Phase 1 (P1-auto, v0.7.45) — translate the dormant `model_hint`
 * field into a real per-child provider/model choice.
 *
 * Minimalist scope (KodaX 极简): rather than a speculative 5-name capability
 * alias layer, a hint maps to an operator-configured *tier* read from env. A
 * tier left unconfigured resolves to `undefined`, so the child falls back to
 * the parent provider/model — i.e. routing is OFF by default and turns on only
 * when the operator points a tier at a concrete model. No separate toggle.
 *
 *   model_hint 'fast'     → cheap tier  (KODAX_FAST_PROVIDER / KODAX_FAST_MODEL)
 *   model_hint 'deep'     → strong tier (KODAX_DEEP_PROVIDER / KODAX_DEEP_MODEL)
 *   model_hint 'balanced' / unset       → parent (no routing)
 *
 * `fast`→cheap only applies to read-only children: the F102 gating eval
 * (`tests/feature-102-model-tier-quality.eval.ts`) validated that a cheap floor
 * model preserves quality on read-only investigation, but did NOT cover
 * write/codegen children — those stay on the parent tier until separately
 * cleared. `deep`→strong is unrestricted (a stronger model never lowers
 * quality).
 *
 * Priority in `child-executor` is: explicit bundle.provider/model (FEATURE_102
 * P2) > specialist's declared model (FEATURE_191) > this hint tier > parent.
 */
import {
  getCustomProviderTierModels,
  getRunScopedConfig,
  resolveModelTier,
} from '@kodax-ai/llm';

import type { KodaXChildModelHint } from './types.js';

export interface ResolvedHintTier {
  readonly provider?: string;
  readonly model?: string;
}

const UNSPECIFIED_CURRENT_PROVIDER = '__kodax_unspecified_provider__';

/**
 * Resolve the operator-configured tier for a child's `model_hint`. Returns
 * `undefined` when no concrete tier is configured; the caller records that
 * outcome and safely inherits the parent provider/model.
 *
 * When `currentProvider` is supplied, provider-level tiers
 * (`modelTiers.providers[currentProvider]` and custom-provider `fastModel` /
 * `deepModel`) take precedence over global `fastProvider`/`fastModel` and
 * `deepProvider`/`deepModel`.
 */
export function resolveModelHintTier(
  hint: KodaXChildModelHint | undefined,
  readOnly: boolean,
  currentProvider?: string,
): ResolvedHintTier | undefined {
  if (hint !== 'fast' && hint !== 'deep') return undefined;
  // Cheap tier is read-only-gated per the F102 gating eval caveat.
  if (hint === 'fast' && !readOnly) return undefined;

  const trimmedProvider = currentProvider?.trim() || undefined;
  const tiers = getRunScopedConfig()?.modelTiers;
  const resolved = resolveModelTier({
    currentProvider: trimmedProvider ?? UNSPECIFIED_CURRENT_PROVIDER,
    tier: hint,
    ...(trimmedProvider !== undefined
      ? { providerDeclaredTiers: getCustomProviderTierModels(trimmedProvider) }
      : {}),
    modelTiers: tiers,
    env: process.env,
  });

  if (resolved.source === 'current' || resolved.source === 'provider-default') {
    return undefined;
  }

  return {
    provider: resolved.provider === UNSPECIFIED_CURRENT_PROVIDER ? undefined : resolved.provider,
    model: resolved.model,
  };
}
