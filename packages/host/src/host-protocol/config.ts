/**
 * The Host's saved configuration and the providers a person added: the
 * defaults every Session starts from. The owner and the person (`user`) may
 * change them; a platform locks items with `server.userLocks`.
 *
 * Secrets never come back: a field whose name says it holds a key, token or
 * password reads as `[redacted]`.
 */
import { z } from 'zod/v4';

import { hostCommandParams, hostList, hostParams, hostResult, type HostMethodRegistry } from './schema.js';
import { CredentialLeases } from './lease.js';

/** A saved document as the Host keeps it, with its secrets redacted. */
const Document = z.record(z.string(), z.unknown());

/**
 * The saved configuration, and its `revision` for `ifRevision`. The revision
 * covers what a client can read, so a change to a secret alone keeps it.
 */
const SavedConfig = hostResult({ config: Document, revision: z.string() });

const Name = z.string().min(1).max(256);

/** A change to the saved configuration. A field set to `null` is removed, so its default applies again. */
const ConfigPatch = z.strictObject({
  provider: Name.nullable(),
  model: Name.nullable(),
  effort: Name.nullable(),
  planModeEffort: Name.nullable(),
  thinking: z.boolean().nullable(),
  reasoningMode: z.enum(['off', 'auto', 'quick', 'balanced', 'deep']).nullable(),
  permissionMode: z.enum(['plan', 'accept-edits', 'auto', 'full-access']).nullable(),
  locale: Name.nullable(),
  /** The models offered for each provider, by provider name. */
  providerModels: z.record(Name, z.array(Name)).nullable(),
  /** Fast and deep model ids per provider, by provider name. */
  providerModelTiers: z.record(Name, z.strictObject({
    fast: Name.optional(),
    deep: Name.optional(),
  })).nullable(),
  /** Extension modules the Host loads, as paths or package names on the Host. */
  extensions: z.array(z.string().min(1).max(4096)).nullable(),
  repoIntelligenceMode: z.enum(['auto', 'off', 'light', 'full']).nullable(),
  repoIntelligenceTrace: z.boolean().nullable(),
  stallLog: z.boolean().nullable(),
  /** Providers a child Agent turns to, in order, when its own fails. */
  fallbackProviders: z.array(Name).nullable(),
  fastProvider: Name.nullable(),
  fastModel: Name.nullable(),
  deepProvider: Name.nullable(),
  deepModel: Name.nullable(),
  maxOutputTokens: z.int().positive().nullable(),
  disablePromptCache: z.boolean().nullable(),
  /** When prompt cache entries are kept warm: `off`, `run` (while a Run is active) or `idle` (also while a Session waits for its next Run). */
  cacheWarming: z.enum(['off', 'run', 'idle']).nullable(),
  /** Whether the Host suggests a next prompt after a completed Run. Default true. */
  nextStepSuggestion: z.boolean().nullable(),
  /** Whether the Host generates a session title automatically on first input. Default true. */
  autoTitle: z.boolean().nullable(),
  lsp: z.boolean().nullable(),
  lspAutoDownload: z.boolean().nullable(),
  acpLogLevel: Name.nullable(),
  sessionRetentionDays: z.int().positive().nullable(),
  repoIntelligence: z.strictObject({
    toolWaitMs: z.int().nonnegative(),
    workerTimeoutMs: z.int().positive(),
    workerOldSpaceMb: z.int().positive(),
    /** Where the code index is kept, as a path on the Host. */
    storageDir: z.string().min(1).max(4096),
  }).partial().nullable(),
  /**
   * Limits on each Workflow a Run starts. Where the Run brings a limit of its
   * own, the lower one holds. `tokenBudget` counts output tokens; 0 sets no limit.
   */
  workflow: z.strictObject({
    maxConcurrency: z.int().positive(),
    maxAgents: z.int().positive(),
    tokenBudget: z.int().nonnegative(),
  }).partial().nullable(),
}).partial();

/** Where a setting in effect comes from, highest first: `runtime_override`, `environment`, `persisted`, `unset`. */
const EffectiveEntry = z.object({
  present: z.boolean(),
  /** Whether the value is in effect now. A saved value some take only at the next Run or restart is not yet. */
  applied: z.boolean(),
  source: z.string(),
  priority: z.int(),
  value: z.unknown().optional(),
});

const ConfigGetResult = hostResult({
  config: Document,
  revision: z.string(),
  effective: z.object({
    /** `loaded`, `missing` or `invalid`: whether the saved configuration could be read. */
    persisted: z.string(),
    /** What is in effect, by setting name. */
    entries: z.record(z.string(), EffectiveEntry),
    /** Which provider keys the Host's environment holds, by variable name. Never their values. */
    credentials: z.record(z.string(), z.object({ present: z.boolean(), source: z.string() })),
    /** When a changed setting takes effect: `immediate`, `next_run`, `restart` or `extension_reload`. */
    application: z.record(z.string(), z.string()).optional(),
  }),
});

/**
 * A provider a person added, as the Host keeps it: at least `name`,
 * `protocol`, `baseUrl` and `model`; `apiKeyEnv` (the Host environment
 * variable that holds its key) is optional when keys come from
 * `provider.key.set` or a credential lease. The Host checks the rest.
 */
const CustomProvider = z.record(z.string(), z.unknown());

/** The state of the key the Host keeps for a provider. The key itself is never sent back. */
const ProviderKeyStatus = hostResult({
  provider: z.string(),
  /** The environment variable that supplies the key instead, when it is set where the Host runs. */
  apiKeyEnv: z.string(),
  /** Whether a key is saved on the Host for the provider's current connection. */
  stored: z.boolean(),
  /** Where the Host takes the key from now: `environment` (used first), `file`, `cloud`, `oauth`, `external` or `missing`. */
  source: z.string(),
  /** Opaque. Send it as `ifRevision` to change the key only while nobody else has. */
  revision: z.string(),
});
const KeyRevision = z.string().min(1).max(128);
const ProviderKey = z.string().min(1).max(65_536).regex(/^[^\r\n]+$/);
const ProviderVerifyError = z.object({
  code: z.string(),
  message: z.string(),
  httpStatus: z.int().optional(),
});

export const CONFIG_METHODS = {
  /** The Host's saved configuration with its `revision`, and what is in effect. */
  'config.get': { primitive: 'query', plane: 'settings', params: hostParams({}), result: ConfigGetResult },
  /** Fails with `conflict` when `ifRevision` is not the saved configuration's revision. */
  'config.update': {
    primitive: 'command',
    resend: 'auto',
    plane: 'settings',
    params: hostCommandParams({ patch: ConfigPatch, ifRevision: z.string().min(1).max(128).optional() }),
    result: SavedConfig,
  },
  /** Reads the saved configuration again after something other than the Host changed it. */
  'config.reload': { primitive: 'command', resend: 'auto', plane: 'settings', params: hostCommandParams({}), result: SavedConfig },
  /** The custom providers saved in the Host's configuration. */
  'provider.custom.list': { primitive: 'query', plane: 'settings', params: hostParams({}), result: hostList(CustomProvider) },
  /** Adds a provider, or replaces the one of the same `name`. Fails with `invalid_params` when the Host cannot use it. */
  'provider.custom.upsert': {
    primitive: 'command',
    resend: 'auto',
    plane: 'settings',
    params: hostCommandParams({
      /** Every field, with examples, is in `public_docs/configuration/custom-providers.md`. */
      provider: CustomProvider,
    }),
    result: hostResult({ provider: CustomProvider }),
  },
  /** Answers the same whether or not the provider was there, so it is safe to send again. */
  'provider.custom.remove': {
    primitive: 'command', resend: 'auto', plane: 'settings', params: hostCommandParams({ name: Name }), result: hostResult({}),
  },
  /**
   * Asks the provider which of `efforts` a model accepts, by sending one small
   * request for each, and remembers the answers for the model picker. Costs a
   * request per effort.
   */
  'provider.reasoning.probe': {
    primitive: 'command',
    // Each probe is a paid provider request.
    resend: 'never',
    plane: 'settings',
    params: hostCommandParams({ provider: Name, model: Name.optional(), efforts: z.array(Name).min(1).max(16), leases: CredentialLeases.optional() }),
    restricted: { leases: 'trusted' },
    result: hostList(z.object({
      effort: z.string(),
      /** `accepted`, `rejected` or `error`. */
      status: z.string(),
      error: z.string().optional(),
    })),
  },
  /**
   * Checks connectivity and credentials for a registered provider or an unsaved
   * custom provider `draft`, without writing to disk or modifying the global
   * provider registry. Sends one minimal probe request to the upstream.
   */
  'provider.verify': {
    primitive: 'command',
    // Each verification makes an upstream provider request.
    resend: 'never',
    plane: 'settings',
    params: hostCommandParams({
      provider: Name.optional(),
      draft: CustomProvider.optional(),
      model: Name.optional(),
      /** One-shot API key used only for this verification request; never saved. */
      apiKey: ProviderKey.optional(),
      leases: CredentialLeases.optional(),
    }),
    restricted: { leases: 'trusted' },
    result: hostResult({
      ok: z.boolean(),
      latencyMs: z.int().nonnegative().optional(),
      error: ProviderVerifyError.optional(),
    }),
  },
  /** Whether the Host keeps a key for a provider, and where it takes the key from. */
  'provider.key.get': { primitive: 'query', plane: 'settings', params: hostParams({ provider: Name }), result: ProviderKeyStatus },
  /**
   * Saves a key for the provider on the Host, bound to the provider's current
   * connection. The Host uses it when its environment holds no key. Fails with
   * `conflict` when `ifRevision` is out of date, unless the same key is saved
   * already; with `not_found` for a provider the Host does not know; and with
   * `invalid_params` for one that signs in another way.
   */
  'provider.key.set': {
    primitive: 'command',
    resend: 'auto',
    plane: 'settings',
    params: hostCommandParams({
      provider: Name,
      /** On one line. Kept in the Host's `auth.json` and never sent back. */
      key: ProviderKey,
      /** The `revision` the change was made against. */
      ifRevision: KeyRevision.optional(),
    }),
    result: ProviderKeyStatus,
  },
  /** Deletes the saved key. Answers with the state when none is saved, so it is safe to send again. */
  'provider.key.remove': {
    primitive: 'command',
    resend: 'auto',
    plane: 'settings',
    params: hostCommandParams({
      provider: Name,
      /** The `revision` the change was made against. */
      ifRevision: KeyRevision.optional(),
    }),
    result: ProviderKeyStatus,
  },
  /** Forgets what probing learned, for one model, one provider, or all of them. */
  'provider.reasoning.forget': {
    primitive: 'command',
    resend: 'auto',
    plane: 'settings',
    params: hostCommandParams({ provider: Name.optional(), model: Name.optional() }),
    result: hostResult({}),
  },
} as const satisfies HostMethodRegistry;
