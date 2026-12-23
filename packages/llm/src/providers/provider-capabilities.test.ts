/**
 * FEATURE_198 v0.7.44 — Provider capability JSON loader tests.
 *
 * Coverage:
 *   - JSON file schema validation (happy path)
 *   - Validator rejects each major failure mode (missing required,
 *     wrong type, unknown profile, cliBridge contradiction)
 *   - Loader cache behavior (single read per process)
 *   - `_resetProviderSnapshotsCache` test hook
 *   - Profile-name → object resolution
 *   - CLI-bridge dynamic fill (gemini-cli / codex-cli)
 *   - **Drift guard**: every known KODAX provider exists in JSON with
 *     the right shape (catches accidental field deletions in JSON edits)
 *   - **Cross-check**: loader output identity for selected providers
 *     against hard-coded expected values (catches data mis-transcription
 *     during the F198 split)
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE,
  IMAGE_INPUT_CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE,
  IMAGE_INPUT_NATIVE_PROVIDER_CAPABILITY_PROFILE,
} from './capability-profile.js';
import { KODAX_PROVIDER_SNAPSHOTS } from './registry.js';
import {
  _resetProviderSnapshotsCache,
  getProviderSnapshots,
} from './provider-capabilities.loader.js';
import { validateProviderCapabilitiesJson } from './provider-capabilities.types.js';
import { getCodexCliKnownModels } from './cli-bridge-models.js';

describe('FEATURE_198 — provider-capabilities loader', () => {
  it('retains explicit cache/tool declarations and native reasoning dialects in catalog validation', () => {
    const raw = { version: 1, updatedAt: '2026-10-30', providers: { declared: {
      apiKeyEnv: 'UNUSED', model: 'm', reasoningCapability: 'native-effort', capabilityProfile: 'native', verifyStrategy: 'minimal-message',
      toolCapabilities: { strict: true }, cacheCapabilities: { dialect: 'bedrock', longTtl: '1h' },
      models: [{ id: 'm', toolCapabilities: { grammar: ['lark'] }, cacheCapabilities: { dialect: 'openai-options', longTtl: '12h' },
        reasoningProfile: { effortStrategy: 'bedrock-openai-effort' } }],
    } } };
    const entry = validateProviderCapabilitiesJson(raw).providers.declared;
    expect(entry?.toolCapabilities).toEqual({ strict: true }); expect(entry?.cacheCapabilities?.longTtl).toBe('1h');
    expect(entry?.models?.[0]?.cacheCapabilities?.longTtl).toBe('12h'); expect(entry?.models?.[0]?.toolCapabilities?.grammar).toEqual(['lark']);
  });
  beforeEach(() => {
    _resetProviderSnapshotsCache();
  });

  describe('basic loading', () => {
    it('reads JSON from disk and produces the expected provider keys', () => {
      const snapshots = getProviderSnapshots();
      const names = Object.keys(snapshots).sort();
      expect(names).toEqual(
        [
          'anthropic',
          'ark-coding',
          'codex-cli',
          'deepseek',
          'gemini-cli',
          'kimi',
          'kimi-code',
          'minimax-coding',
          'mimo',
          'mimo-coding',
          'openai',
          'qwen',
          'qwen-token-plan',
          'zai-coding',
          'zhipu',
          'zhipu-coding',
        ].sort(),
      );
    });

    it('caches the snapshot — second call returns the same object identity', () => {
      const a = getProviderSnapshots();
      const b = getProviderSnapshots();
      expect(a).toBe(b);
    });

    it('_resetProviderSnapshotsCache forces a fresh load', () => {
      const a = getProviderSnapshots();
      _resetProviderSnapshotsCache();
      const b = getProviderSnapshots();
      expect(a).not.toBe(b);
      // Same data, different identity
      expect(b).toEqual(a);
    });
  });

  describe('profile-name resolution', () => {
    it('resolves "image-input-native" to the imported profile object', () => {
      const anthropic = getProviderSnapshots().anthropic;
      expect(anthropic.capabilityProfile).toBe(
        IMAGE_INPUT_NATIVE_PROVIDER_CAPABILITY_PROFILE,
      );
    });

    it('resolves "image-input-cli-bridge" for gemini-cli', () => {
      const gemini = getProviderSnapshots()['gemini-cli'];
      expect(gemini.capabilityProfile).toBe(
        IMAGE_INPUT_CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE,
      );
    });

    it('resolves "cli-bridge" for codex-cli', () => {
      const codex = getProviderSnapshots()['codex-cli'];
      expect(codex.capabilityProfile).toBe(CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE);
    });
  });

  describe('CLI-bridge dynamic fill', () => {
    it('gemini-cli has a non-empty model string filled from cli-bridge-models', () => {
      const gemini = getProviderSnapshots()['gemini-cli'];
      expect(typeof gemini.model).toBe('string');
      expect(gemini.model.length).toBeGreaterThan(0);
      expect(Array.isArray(gemini.models)).toBe(true);
      // models[] excludes the default
      for (const m of gemini.models ?? []) {
        expect(m.id).not.toBe(gemini.model);
      }
    });

    it('codex-cli has a non-empty model string filled from cli-bridge-models', () => {
      const codex = getProviderSnapshots()['codex-cli'];
      expect(typeof codex.model).toBe('string');
      expect(codex.model.length).toBeGreaterThan(0);
      expect(Array.isArray(codex.models)).toBe(true);
      for (const m of codex.models ?? []) {
        expect(m.id).not.toBe(codex.model);
      }
    });

    it('codex-cli offers models a ChatGPT-account Codex accepts', () => {
      const known = getCodexCliKnownModels();
      expect(known).toContain('gpt-6.3-astra');
      expect(known).toContain('gpt-6.2-sol');
      // Codex rejects Spark for ChatGPT accounts ("not supported when using Codex with a ChatGPT account").
      expect(known).not.toContain('gpt-5.3-codex-spark');
    });
  });

  describe('snapshot frozen', () => {
    it('top-level snapshot map is frozen', () => {
      const snap = getProviderSnapshots();
      expect(Object.isFrozen(snap)).toBe(true);
    });

    it('per-provider snapshot object is frozen', () => {
      const snap = getProviderSnapshots();
      expect(Object.isFrozen(snap.anthropic)).toBe(true);
    });

    it('models array is frozen', () => {
      const snap = getProviderSnapshots();
      const models = snap.anthropic.models;
      expect(Array.isArray(models)).toBe(true);
      expect(Object.isFrozen(models)).toBe(true);
      // each descriptor frozen too
      if (models) {
        for (const m of models) {
          expect(Object.isFrozen(m)).toBe(true);
        }
      }
    });
  });

  describe('registry KODAX_PROVIDER_SNAPSHOTS export', () => {
    it('exports the same snapshot the loader produced', () => {
      const fromLoader = getProviderSnapshots();
      // KODAX_PROVIDER_SNAPSHOTS was initialized at module load; loader
      // cache reset above means a fresh `getProviderSnapshots()` is a
      // DIFFERENT object identity. But the data must be deep-equal.
      expect(KODAX_PROVIDER_SNAPSHOTS).toEqual(fromLoader);
    });
  });

  describe('field-level cross-check (catches data mis-transcription)', () => {
    // The following block hard-codes the EXPECTED values for each
    // statically-known field. If a JSON edit drops or mis-types a value,
    // this fails immediately. CLI-bridge dynamic fields (model/models)
    // are NOT asserted here — they're verified separately above.

    it('anthropic: full field set matches expected', () => {
      const a = getProviderSnapshots().anthropic;
      expect(a.apiKeyEnv).toBe('ANTHROPIC_API_KEY');
      expect(a.model).toBe('claude-sonnet-5-5');
      expect(a.reasoningCapability).toBe('native-adaptive');
      expect(a.reasoningProfile).toMatchObject({
        reasoningPreset: 'claude-adaptive-max',
        effortStrategy: 'anthropic-output-effort',
        thinkingStrategy: 'anthropic-adaptive',
        defaultEffort: 'high',
      });
      expect(a.supportsThinking).toBe(true);
      expect(a.contextWindow).toBe(200000);
      expect(a.maxOutputTokens).toBe(64000);
      expect(a.thinkingBudgetCap).toBe(28000);
      expect(a.models).toEqual([
        ...['opus', 'sonnet'].map(family => expect.objectContaining({
          id: `claude-${family}-5-6`, displayName: `${family[0]!.toUpperCase()}${family.slice(1)} 5.6`,
          contextWindow: 1000000, outputTokenLimit: 128000, reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({ defaultEffort: 'medium' }),
        })),
        expect.objectContaining({
          id: 'claude-fable-5-2', displayName: 'Fable 5.2', contextWindow: 1000000, outputTokenLimit: 128000,
          reasoningCapability: 'native-adaptive', reasoningProfile: expect.objectContaining({ defaultEffort: 'high' }),
        }),
        ...['opus', 'sonnet', 'haiku'].map(family => expect.objectContaining({
          id: `claude-${family}-5-5`, displayName: `${family[0]!.toUpperCase()}${family.slice(1)} 5.5`,
          contextWindow: 1000000, outputTokenLimit: 128000, reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({ defaultEffort: family === 'sonnet' ? 'high' : 'medium' }),
        })),
        ...['opus', 'sonnet'].map(family => expect.objectContaining({
          id: `claude-${family}-5`, contextWindow: 1000000, outputTokenLimit: 128000, reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({ defaultEffort: 'high' }),
        })),
        expect.objectContaining({
          id: 'claude-opus-4-8',
          displayName: 'Opus 4.8',
          reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'claude-adaptive-xhigh',
            effortStrategy: 'anthropic-output-effort',
            thinkingStrategy: 'anthropic-adaptive',
            defaultEffort: 'high',
          }),
          contextWindow: 1000000,
          maxOutputTokens: 128000,
        }),
        expect.objectContaining({
          id: 'claude-opus-4-7',
          displayName: 'Opus 4.7',
          reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'claude-adaptive-xhigh',
            effortStrategy: 'anthropic-output-effort',
            thinkingStrategy: 'anthropic-adaptive',
            defaultEffort: 'high',
          }),
          contextWindow: 1000000,
          maxOutputTokens: 128000,
        }),
        expect.objectContaining({
          id: 'claude-opus-4-6',
          displayName: 'Opus 4.6',
          reasoningCapability: 'native-adaptive',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'claude-adaptive-max',
          }),
          thinkingBudgetCap: 28000,
          contextWindow: 1000000,
          outputTokenLimit: 128000,
        }),
        expect.objectContaining({
          id: 'claude-haiku-4-5',
          displayName: 'Haiku 4.5',
          reasoningCapability: 'native-budget',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'anthropic-budget',
            effortStrategy: 'provider-budget',
          }),
          thinkingBudgetCap: 10000,
        }),
        expect.objectContaining({ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', contextWindow: 1000000, outputTokenLimit: 128000 }),
      ]);
    });

    it('exposes effort-first reasoning metadata for OpenAI and Codex CLI', () => {
      const snap = getProviderSnapshots();
      expect(snap.openai.reasoningProfile).toMatchObject({
        effortStrategy: 'openai-chat-effort',
        defaultEffort: 'medium',
        supportsReasoningEffort: true,
      });
      expect(snap.openai.reasoningProfile?.supportedEfforts?.map((preset) => preset.value)).toEqual([
        'none',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
      ]);
      expect(snap['codex-cli'].reasoningProfile).toMatchObject({
        effortStrategy: 'codex-cli-config',
        defaultEffort: 'medium',
        allowCustomEffort: true,
      });
    });

    it('deepseek: separates its 128K request budget from the 384K service ceiling', () => {
      const d = getProviderSnapshots().deepseek;
      expect(d.model).toBe('deepseek-flash');
      expect(d.maxOutputTokens).toBe(128_000);
      expect(d.outputTokenLimit).toBe(384_000);
      expect(d.contextWindow).toBe(1_000_000);
      // Only the officially-listed ids stay selectable. The retired
      // deepseek-v4-flash / vision-exp ids are NOT re-declared —
      // deepseek-flash supersedes both (native vision, same backing model).
      const ids = d.models?.map((m) => m.id);
      expect(ids).toContain('deepseek-v4-pro');
      expect(ids).not.toContain('deepseek-v4-flash');
      expect(ids).not.toContain('deepseek-v4-flash-vision-exp');
    });

    it('kimi-code: defaults to the direct K3 256K route and retains both K2.7 Code routes', () => {
      const k = getProviderSnapshots()['kimi-code'];
      expect(k.model).toBe('k3-256k');
      expect(k.maxOutputTokens).toBe(32000);
      expect(k.contextWindow).toBe(262_144);
      expect(k.models?.map((model) => model.id)).toEqual([
        'k3.2-flash',
        'k3.1-pro',
        'k3.1-pro-highspeed',
        'k3',
        'k3-256k',
        'kimi-for-coding',
        'kimi-for-coding-highspeed',
      ]);
      expect(k.models?.find((model) => model.id === 'k3')).toEqual(
        expect.objectContaining({
          displayName: 'Kimi K3 (1M, Allegretto+)',
          contextWindow: 1_048_576,
          reasoningCapability: 'native-effort',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'kimi-k3',
            defaultEffort: 'high',
            disabledEfforts: ['none'],
          }),
        }),
      );
      expect(k.models?.find((model) => model.id === 'k3-256k')).toEqual(
        expect.objectContaining({
          displayName: 'Kimi K3 (256K, Moderato)',
          contextWindow: 262_144,
          reasoningCapability: 'native-effort',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'kimi-k3',
            defaultEffort: 'high',
            disabledEfforts: ['none'],
          }),
        }),
      );
      expect(k.models?.find((model) => model.id === 'k3-256k')).not.toHaveProperty('wireModel');
    });

    it('kimi: retains the K2.7 default and exposes public K3 with the Kimi Code K3 parameters', () => {
      const k = getProviderSnapshots().kimi;
      expect(k.model).toBe('kimi-k2.7-code');
      expect(k.contextWindow).toBe(262_144);
      expect(k.reasoningProfile).toEqual(expect.objectContaining({
        reasoningPreset: 'kimi-k2.7-code',
        effortStrategy: 'prompt-only',
        localRejectEfforts: ['none', 'minimal'],
      }));
      expect(k.models?.map((model) => model.id)).toEqual([
        'kimi-k3.2-flash',
        'kimi-k3.1-pro',
        'kimi-k3.1-pro-highspeed',
        'kimi-k3',
        'kimi-k2.7-code-highspeed',
        'kimi-k2.6',
        'kimi-k2.5',
      ]);
      expect(k.models?.find((model) => model.id === 'kimi-k3')).toEqual(
        expect.objectContaining({
          displayName: 'Kimi K3',
          contextWindow: 1_048_576,
          maxOutputTokens: 32_000,
          reasoningCapability: 'native-effort',
          reasoningProfile: expect.objectContaining({
            reasoningPreset: 'kimi-k3',
            defaultEffort: 'high',
            disabledEfforts: ['none'],
          }),
        }),
      );
      expect(k.models?.find((model) => model.id === 'kimi-k2.7-code-highspeed')).toEqual(
        expect.objectContaining({ displayName: 'Kimi K2.7 Code HighSpeed' }),
      );
    });

    it('zhipu: GLM-5.3 model descriptor carries the documented 1M / 128K limits', () => {
      const z = getProviderSnapshots().zhipu;
      expect(z.models?.find((m) => m.id === 'glm-5.3')).toEqual(expect.objectContaining({
        id: 'glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        reasoningCapability: 'native-effort',
        reasoningProfile: expect.objectContaining({
          reasoningPreset: 'zai-glm-5.3',
          effortStrategy: 'openai-chat-effort',
          defaultEffort: 'max',
          effortAliases: expect.objectContaining({
            minimal: 'low',
            light: 'low',
            medium: 'high',
            xhigh: 'max',
            ultra: 'max',
          }),
        }),
      }));
      // The ordinary BigModel API is still marked "coming soon" for GLM-5.3;
      // registering the model must not silently promote it to the live default.
      expect(z.model).toBe('glm-5');
    });

    it('GLM models declare their measured image pixel cap on every route', () => {
      const snapshots = getProviderSnapshots();
      const glm = Object.entries(snapshots).flatMap(([name, snapshot]) =>
        (snapshot.models ?? []).filter((model) => model.id.startsWith('glm-')).map((model) => ({ name, model })));
      expect(glm.length).toBeGreaterThan(0);
      for (const { name, model } of glm) expect([name, model.id, model.imagePixelCap]).toEqual([name, model.id, 6_100_000]);
      expect(snapshots.anthropic.models?.some((model) => model.imagePixelCap !== undefined)).toBe(false);
    });

    it('rejects a non-positive image pixel cap', () => {
      const raw = JSON.parse(JSON.stringify({ version: 1, updatedAt: '2026-11-28', providers: {
        p: { apiKeyEnv: 'P_KEY', model: 'm', reasoningCapability: 'none', verifyStrategy: 'unsupported', capabilityProfile: 'image-input-native',
          models: [{ id: 'm', imagePixelCap: 0 }] },
      } }));
      expect(() => validateProviderCapabilitiesJson(raw)).toThrow(/imagePixelCap/);
    });

    it('zhipu-coding: bench-tuned 16K maxOutputTokens + thinkingBudgetCap', () => {
      const z = getProviderSnapshots()['zhipu-coding'];
      expect(z.maxOutputTokens).toBe(16000);
      expect(z.thinkingBudgetCap).toBe(16000);
      expect(z.contextWindow).toBe(200000);
      expect(z.models?.find((m) => m.id === 'glm-5.3')).toEqual(expect.objectContaining({
        id: 'glm-5.3',
        displayName: 'GLM-5.3',
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        reasoningCapability: 'native-effort',
        reasoningProfile: expect.objectContaining({
          reasoningPreset: 'zai-glm-5.3',
          effortStrategy: 'openai-chat-effort',
          defaultEffort: 'max',
        }),
      }));
      expect(z.models?.find((m) => m.id === 'glm-5.2')).toEqual(expect.objectContaining({
        id: 'glm-5.2',
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        reasoningProfile: expect.objectContaining({ reasoningPreset: 'zai-glm-5.2' }),
      }));
      // GLM-5.2 remains an explicit rollback choice during the 5.3 rollout;
      // glm-5.3-flash (2026-08-26, native multimodal) sits right after 5.3.
      // glm-5.4 (2026-11-23, Coding Plan only, no official doc yet) leads the list.
      expect(z.model).toBe('glm-5.3');
      expect(z.models?.map((m) => m.id)).toEqual(['glm-5.4', 'glm-5.3','glm-5.3-highspeed', 'glm-5.3-flash', 'glm-5.2', 'glm-5-turbo', 'glm-4.7']);
      expect(z.models?.find((m) => m.id === 'glm-4.7')).toEqual(expect.objectContaining({
        id: 'glm-4.7',
        displayName: 'GLM-4.7',
        contextWindow: 200_000,
        reasoningCapability: 'native-toggle',
        reasoningProfile: expect.objectContaining({
          reasoningPreset: 'zai-glm-toggle',
          effortStrategy: 'provider-toggle',
        }),
      }));
    });

    it('zai-coding defaults to GLM-5.3 while retaining GLM-5.2 and listing GLM-5.4', () => {
      const z = getProviderSnapshots()['zai-coding'];
      expect(z.model).toBe('glm-5.3');
      expect(z.models?.map((m) => m.id)).toEqual(['glm-5.4', 'glm-5.3', 'glm-5.3-highspeed', 'glm-5.3-flash', 'glm-5.2', 'glm-5-turbo', 'glm-4.7']);
      expect(z.reasoningProfile).toMatchObject({
        reasoningPreset: 'zai-glm-5.3',
        supportsDisabledThinking: false,
      });
      expect(z.models?.find((m) => m.id === 'glm-5.3-flash')).toEqual(expect.objectContaining({
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        reasoningProfile: expect.objectContaining({ reasoningPreset: 'zai-glm-5.3' }),
      }));
      expect(z.models?.find((m) => m.id === 'glm-5.2')).toEqual(expect.objectContaining({
        contextWindow: 1_000_000,
        maxOutputTokens: 131_072,
        reasoningProfile: expect.objectContaining({ reasoningPreset: 'zai-glm-5.2' }),
      }));
    });

    it('minimax-coding defaults future sessions to MiniMax-M3.1-Flash', () => {
      const minimax = getProviderSnapshots()['minimax-coding'];
      expect(minimax.model).toBe('MiniMax-M3.1-Flash');
      expect(minimax.contextWindow).toBe(1_000_000);
      expect(minimax.reasoningCapability).toBe('native-effort');
    });

    it('ark-coding: per-model contextWindow overrides preserved', () => {
      const a = getProviderSnapshots()['ark-coding'];
      expect(a.contextWindow).toBe(200000);
      expect(a.maxOutputTokens).toBe(32000);
      // 2026-07-03 catalog refresh: retired glm-5.1 / glm-4.7 /
      // deepseek-v3.2 (wire returns UnsupportedModel 404); GLM-5.2
      // promoted to default with 1M/128K override (wire alias
      // glm-latest); Doubao Seed Code (next-gen, no "2.0") added.
      // 2026-08-15: GLM-5.3 added and promoted to default (same 1M/128K
      // pin); glm-5.2 retained as an explicit rollback route.
      const glm53 = a.models?.find((m) => m.id === 'glm-5.3');
      const glm52 = a.models?.find((m) => m.id === 'glm-5.2');
      const v4pro = a.models?.find((m) => m.id === 'deepseek-v4-pro');
      const m3 = a.models?.find((m) => m.id === 'MiniMax-M3');
      const m27 = a.models?.find((m) => m.id === 'MiniMax-M2.7');
      const seedCode = a.models?.find((m) => m.id === 'doubao-seed-code');
      expect(glm53?.contextWindow).toBe(1_000_000);
      expect(glm53?.maxOutputTokens).toBe(128_000);
      expect(glm52?.contextWindow).toBe(1_000_000);
      expect(glm52?.maxOutputTokens).toBe(128_000);
      expect(v4pro?.contextWindow).toBe(1_000_000);
      expect(m3?.contextWindow).toBe(1_000_000);
      expect(m27?.contextWindow).toBe(204_800);
      expect(seedCode?.contextWindow).toBe(256_000);
    });
  });

  // FEATURE_216 v0.7.45 — per-provider verifyStrategy drift guard.
  // Distribution (updated 2026-09-10: deepseek moved to the official
  // Anthropic-compat wire; count_tokens verified live):
  //   count-tokens (7):    anthropic + deepseek + qwen-token-plan + 4 anthropic-coding (zhipu/kimi/minimax/ark)
  //   models-list (3):     openai, kimi, qwen
  //   minimal-message (3): zhipu, mimo, mimo-coding (each empirical reason)
  //   unsupported (2):     gemini-cli, codex-cli
  describe('FEATURE_216 verifyStrategy per-provider', () => {
    it('count-tokens providers (7): anthropic + deepseek + 5 anthropic-compatible plans', () => {
      const snap = getProviderSnapshots();
      for (const name of ['anthropic', 'deepseek', 'zhipu-coding', 'kimi-code', 'minimax-coding', 'ark-coding', 'qwen-token-plan']) {
        expect(snap[name].verifyStrategy).toBe('count-tokens');
      }
    });

    it('models-list providers (3): openai-compat with auth-gated /v1/models', () => {
      const snap = getProviderSnapshots();
      for (const name of ['openai', 'kimi', 'qwen']) {
        expect(snap[name].verifyStrategy).toBe('models-list');
      }
    });

    it('minimal-message providers (3): zhipu (public /models false-positive) + mimo+mimo-coding (count_tokens 404)', () => {
      const snap = getProviderSnapshots();
      for (const name of ['zhipu', 'mimo', 'mimo-coding']) {
        expect(snap[name].verifyStrategy).toBe('minimal-message');
      }
    });

    it('cli-bridge providers (2) MUST be unsupported (credentials in CLI binary)', () => {
      const snap = getProviderSnapshots();
      for (const name of ['gemini-cli', 'codex-cli']) {
        expect(snap[name].verifyStrategy).toBe('unsupported');
      }
    });

    it('all 16 providers have an explicit verifyStrategy (no silent default)', () => {
      const snap = getProviderSnapshots();
      const expected = new Set(['count-tokens', 'models-list', 'minimal-message', 'unsupported']);
      let total = 0;
      for (const [, s] of Object.entries(snap)) {
        expect(expected.has(s.verifyStrategy)).toBe(true);
        total++;
      }
      expect(total).toBe(16);
    });
  });
});

describe('FEATURE_198 — validator failure modes', () => {
  function shouldThrow(raw: unknown, matcher: RegExp | string): void {
    expect(() => validateProviderCapabilitiesJson(raw)).toThrow(matcher);
  }

  it('rejects non-object root', () => {
    shouldThrow(null, /root must be an object/);
    shouldThrow('foo', /root must be an object/);
  });

  it('rejects wrong version', () => {
    shouldThrow({ version: 2, updatedAt: 'x', providers: {} }, /version must be 1/);
  });

  it('rejects missing updatedAt', () => {
    shouldThrow({ version: 1, providers: {} }, /updatedAt/);
  });

  it('rejects missing providers', () => {
    shouldThrow({ version: 1, updatedAt: 'x' }, /providers must be an object/);
  });

  it('rejects unknown reasoningCapability', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'magic',
            capabilityProfile: 'native',
          },
        },
      },
      /reasoningCapability must be one of/,
    );
  });

  it('rejects unknown capabilityProfile', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'super-deluxe',
          },
        },
      },
      /capabilityProfile must be one of/,
    );
  });

  it('rejects static entry missing model', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
          },
        },
      },
      /model is required/,
    );
  });

  it('rejects cliBridge entry that defines model', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          'foo-cli': {
            apiKeyEnv: 'F',
            model: 'should-not-be-here',
            reasoningCapability: 'none',
            capabilityProfile: 'cli-bridge',
            cliBridge: true,
            verifyStrategy: 'unsupported',
          },
        },
      },
      /cliBridge entry but defines model/,
    );
  });

  it('rejects negative contextWindow', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
            contextWindow: -1,
          },
        },
      },
      /contextWindow must be a non-negative/,
    );
  });

  it('rejects non-array models', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
            models: 'not-an-array',
          },
        },
      },
      /models must be an array/,
    );
  });

  it('rejects model descriptor missing id', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
            models: [{ displayName: 'missing-id' }],
          },
        },
      },
      /id must be a non-empty string/,
    );
  });

  it('rejects a wireModel alias whose target is not declared', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'stable',
            models: [{ id: 'tier-alias', wireModel: 'missing-target' }],
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
          },
        },
      },
      /wireModel.*must reference a declared model/,
    );
  });

  it('accepts minimal valid static entry', () => {
    const result = validateProviderCapabilitiesJson({
      version: 1,
      updatedAt: 'x',
      providers: {
        foo: {
          apiKeyEnv: 'F',
          model: 'm',
          reasoningCapability: 'none',
          capabilityProfile: 'native',
          verifyStrategy: 'models-list',
        },
      },
    });
    expect(result.providers.foo.model).toBe('m');
    expect(result.providers.foo.verifyStrategy).toBe('models-list');
  });

  it('validates provider- and model-level output-token field capabilities', () => {
    const result = validateProviderCapabilitiesJson({
      version: 1,
      updatedAt: 'x',
      providers: {
        foo: {
          apiKeyEnv: 'F',
          model: 'openai-model',
          models: [
            { id: 'deepseek-model', maxOutputTokensField: 'max_tokens' },
          ],
          maxOutputTokensField: 'max_completion_tokens',
          reasoningCapability: 'none',
          capabilityProfile: 'native',
          verifyStrategy: 'models-list',
        },
      },
    });

    expect(result.providers.foo.maxOutputTokensField).toBe('max_completion_tokens');
    expect(result.providers.foo.models?.[0]?.maxOutputTokensField).toBe('max_tokens');

    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            maxOutputTokensField: 'completion_limit',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
          },
        },
      },
      /maxOutputTokensField.*must be one of max_tokens, max_completion_tokens/,
    );
  });

  it('accepts deprecated reasoningCapabilityV2 as a compatibility alias', () => {
    const result = validateProviderCapabilitiesJson({
      version: 1,
      updatedAt: 'x',
      providers: {
        foo: {
          apiKeyEnv: 'F',
          model: 'm',
          reasoningCapability: 'native-effort',
          reasoningCapabilityV2: {
            reasoningPreset: 'openai-chat-reasoning',
            effortStrategy: 'openai-chat-effort',
            defaultEffort: 'medium',
          },
          capabilityProfile: 'native',
          verifyStrategy: 'models-list',
        },
      },
    });

    expect(result.providers.foo.reasoningProfile).toMatchObject({
      reasoningPreset: 'openai-chat-reasoning',
      effortStrategy: 'openai-chat-effort',
    });
  });

  it('rejects mixed reasoningProfile and deprecated reasoningCapabilityV2', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'native-effort',
            reasoningProfile: {
              reasoningPreset: 'openai-chat-reasoning',
              effortStrategy: 'openai-chat-effort',
            },
            reasoningCapabilityV2: {
              reasoningPreset: 'openai-chat-reasoning',
              effortStrategy: 'openai-chat-effort',
            },
            capabilityProfile: 'native',
            verifyStrategy: 'models-list',
          },
        },
      },
      /must not define both reasoningProfile and deprecated reasoningCapabilityV2/,
    );
  });

  it('accepts minimal valid cliBridge entry', () => {
    const result = validateProviderCapabilitiesJson({
      version: 1,
      updatedAt: 'x',
      providers: {
        'foo-cli': {
          apiKeyEnv: 'F',
          cliBridge: true,
          reasoningCapability: 'prompt-only',
          capabilityProfile: 'cli-bridge',
          verifyStrategy: 'unsupported',
        },
      },
    });
    expect(result.providers['foo-cli'].cliBridge).toBe(true);
    expect(result.providers['foo-cli'].model).toBeUndefined();
    expect(result.providers['foo-cli'].verifyStrategy).toBe('unsupported');
  });

  // FEATURE_216 v0.7.45 — verifyStrategy validator
  it('rejects missing verifyStrategy', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
          },
        },
      },
      /verifyStrategy must be one of/,
    );
  });

  it('rejects unknown verifyStrategy', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          foo: {
            apiKeyEnv: 'F',
            model: 'm',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'send-postcard',
          },
        },
      },
      /verifyStrategy must be one of/,
    );
  });

  it('rejects cliBridge entry whose verifyStrategy is not "unsupported"', () => {
    shouldThrow(
      {
        version: 1,
        updatedAt: 'x',
        providers: {
          'foo-cli': {
            apiKeyEnv: 'F',
            cliBridge: true,
            reasoningCapability: 'prompt-only',
            capabilityProfile: 'cli-bridge',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /cliBridge entry but verifyStrategy=/,
    );
  });

  // FEATURE_338 MV02 — provider/model videoInput & maxVideoBytes validation
  it('validates provider- and model-level videoInput and maxVideoBytes and forbids videoInput on official anthropic', () => {
    const valid = validateProviderCapabilitiesJson({
      version: 1,
      updatedAt: '2026-12-09',
      providers: {
        compat: {
          apiKeyEnv: 'COMPAT_KEY',
          model: 'm1',
          videoInput: true,
          maxVideoBytes: 10 * 1024 * 1024,
          models: [
            { id: 'm1', videoInput: true, maxVideoBytes: 8 * 1024 * 1024 },
            { id: 'm2', videoInput: false },
          ],
          reasoningCapability: 'none',
          capabilityProfile: 'image-input-native',
          verifyStrategy: 'count-tokens',
        },
      },
    });
    expect(valid.providers.compat.videoInput).toBe(true);
    expect(valid.providers.compat.maxVideoBytes).toBe(10 * 1024 * 1024);
    expect(valid.providers.compat.models?.[0]?.videoInput).toBe(true);
    expect(valid.providers.compat.models?.[0]?.maxVideoBytes).toBe(8 * 1024 * 1024);
    expect(valid.providers.compat.models?.[1]?.videoInput).toBe(false);

    shouldThrow(
      {
        version: 1,
        updatedAt: '2026-12-09',
        providers: {
          compat: {
            apiKeyEnv: 'COMPAT_KEY',
            model: 'm1',
            videoInput: 'yes',
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /videoInput must be a boolean/,
    );

    shouldThrow(
      {
        version: 1,
        updatedAt: '2026-12-09',
        providers: {
          compat: {
            apiKeyEnv: 'COMPAT_KEY',
            model: 'm1',
            maxVideoBytes: 0,
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /maxVideoBytes must be a positive integer/,
    );

    shouldThrow(
      {
        version: 1,
        updatedAt: '2026-12-09',
        providers: {
          compat: {
            apiKeyEnv: 'COMPAT_KEY',
            model: 'm1',
            models: [{ id: 'm1', maxVideoBytes: 12.5 }],
            reasoningCapability: 'none',
            capabilityProfile: 'native',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /maxVideoBytes must be a positive integer/,
    );

    shouldThrow(
      {
        version: 1,
        updatedAt: '2026-12-09',
        providers: {
          anthropic: {
            apiKeyEnv: 'ANTHROPIC_API_KEY',
            model: 'claude-sonnet-5-5',
            videoInput: true,
            reasoningCapability: 'native-adaptive',
            capabilityProfile: 'image-input-native',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /anthropic.*videoInput/i,
    );

    shouldThrow(
      {
        version: 1,
        updatedAt: '2026-12-09',
        providers: {
          anthropic: {
            apiKeyEnv: 'ANTHROPIC_API_KEY',
            model: 'claude-sonnet-5-5',
            models: [{ id: 'claude-sonnet-5-5', videoInput: true }],
            reasoningCapability: 'native-adaptive',
            capabilityProfile: 'image-input-native',
            verifyStrategy: 'count-tokens',
          },
        },
      },
      /anthropic.*videoInput/i,
    );
  });

  it('exposes videoInput only on live-verified built-in routes in provider-capabilities.json', () => {
    const snap = getProviderSnapshots();
    expect(snap.anthropic.videoInput).toBeUndefined();
    expect(snap.anthropic.models?.some((m) => m.videoInput === true)).toBe(false);

    expect(snap['kimi-code'].videoInput).toBeUndefined();
    expect(snap['kimi-code'].models?.find((m) => m.id === 'k3')?.videoInput).toBe(true);
    expect(snap['kimi-code'].models?.find((m) => m.id === 'kimi-for-coding')?.videoInput).toBe(true);
    expect(snap['kimi-code'].models?.find((m) => m.id === 'kimi-for-coding-highspeed')?.videoInput).toBe(true);
    expect(snap['kimi-code'].models?.find((m) => m.id === 'k3-256k')?.videoInput).toBeUndefined();

    expect(snap['zhipu-coding'].models?.find((m) => m.id === 'glm-5.3-flash')?.videoInput).toBe(true);
    expect(snap['zhipu-coding'].models?.find((m) => m.id === 'glm-5.3')?.videoInput).toBeUndefined();
    expect(snap['zai-coding'].models?.find((m) => m.id === 'glm-5.3-flash')?.videoInput).toBe(true);
    expect(snap.zhipu.models?.find((m) => m.id === 'glm-5.3-flash')?.videoInput).toBe(true);

    expect(snap['minimax-coding'].videoInput).toBe(true);

    expect(snap['qwen-token-plan'].videoInput).toBeUndefined();
    expect(snap['qwen-token-plan'].models?.find((m) => m.id === 'qwen3.8-flash')?.videoInput).toBe(true);
    expect(snap['qwen-token-plan'].models?.find((m) => m.id === 'qwen3.7-max')?.videoInput).toBeUndefined();

    // Unverified routes remain without videoInput
    for (const provider of ['mimo', 'mimo-coding', 'ark-coding', 'kimi', 'openai', 'deepseek'] as const) {
      expect(snap[provider].videoInput).toBeUndefined();
      expect(snap[provider].models?.some((m) => m.videoInput === true)).toBeFalsy();
    }
  });
});
