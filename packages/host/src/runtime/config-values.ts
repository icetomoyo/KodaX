import { CLIENT_CONFIG_APPLICATION } from '../client-settings.js';
import { RUN_CONFIG_KEYS } from '../execution-config.js';
import { runtimeConfigRevision } from '../runtime-config-revision.js';
import { createRuntimeInvalidParamsError, createRuntimeStaleRevisionError } from './errors.js';
import type { ReplRuntimeConfigPatch, RuntimeConfigPatchKey } from './internal-types.js';
import { resolveRuntimeConfigHome } from './paths.js';
import type {
  CreateKodaXHostRuntimeOptions,
  RuntimeConfigPatch,
  RuntimeEffectiveConfigEntry,
  RuntimeEffectiveConfigSnapshot,
  RuntimeEffectiveConfigSource,
  RuntimeExecPolicyOptions,
} from './types.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic, getAgentConfigPath, type McpServerConfig } from '@kodax-ai/agent';
import { type KodaXCustomProviderConfig, registerCustomProviders, validateCustomProviderConfig } from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import {
  CoreConfigReadError,
  getMcpServerConfig,
  listCustomProviders,
  listMcpServers,
  loadConfig,
  removeCustomProvider,
  removeMcpServer,
  saveConfig,
  upsertCustomProvider,
  upsertMcpServer,
  withCoreConfigWriteLock,
  writeCoreConfigAtomically,
} from '../headless.js';
import { getProviderCredentialEnvironmentNames } from '@kodax-ai/llm';
import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const RUNTIME_CONFIG_PATCH_KEYS = [
  "provider",
  "model",
  "effort",
  "planModeEffort",
  "thinking",
  "reasoningMode",
  "agentMode",
  "permissionMode",
  "locale",
  "providerModels",
  "providerModelTiers",
  "extensions",
  "repoIntelligenceMode",
  "repoIntelligenceTrace",
  "stallLog",
  "fallbackProviders",
  "fastProvider",
  "fastModel",
  "deepProvider",
  "deepModel",
  "maxOutputTokens",
  "disablePromptCache",
  "cacheWarming",
  "nextStepSuggestion",
  "autoTitle",
  "lsp",
  "lspAutoDownload",
  "acpLogLevel",
  "sessionRetentionDays",
  "repoIntelligence",
  "workflow",
] as const satisfies readonly (keyof ReplRuntimeConfigPatch)[];

export const CODER_DAEMON_SESSION_SURFACES = new Set([
  "code",
  "cli",
  "repl",
  "acp",
  "a2a",
  "sdk",
  "ide",
  "space-desktop",
]);

export function sanitizeRuntimeConfigPatch(
  patch: Record<string, unknown>,
): Partial<Pick<ReplRuntimeConfigPatch, RuntimeConfigPatchKey>> {
  const allowedKeys: ReadonlySet<string> = new Set(RUNTIME_CONFIG_PATCH_KEYS);
  for (const key of Object.keys(patch)) {
    if (!allowedKeys.has(key)) {
      throw new Error(
        `runtime.config.patch does not support config key: ${key}`,
      );
    }
  }
  return Object.fromEntries(Object.entries(patch).map(([key, value]) => [
    key, value === null ? undefined : value,
  ])) as Partial<Pick<ReplRuntimeConfigPatch, RuntimeConfigPatchKey>>;
}

export function resolveRuntimeConfigFile(
  options: Pick<CreateKodaXHostRuntimeOptions, 'homeDir' | 'configHome'>,
): string | undefined {
  const configHome = resolveRuntimeConfigHome(options);
  return configHome === undefined ? undefined : path.join(configHome, "config.json");
}

/** The saved configuration of a Host's data root. Throws when the file is unreadable or invalid. */
export function readHostRuntimeConfig(configHome: string): Record<string, unknown> {
  return readRuntimeConfig(path.join(configHome, "config.json"));
}

export function readRuntimeConfig(
  configFile: string | undefined,
): Record<string, unknown> {
  const document = readRuntimeConfigDocument(configFile);
  if (document.state === 'invalid') {
    throw new CoreConfigReadError(configFile ?? getAgentConfigPath("config.json"));
  }
  return document.config;
}

/** integrations/extensions.json, while it exists: the Host then loads extensions from it and ignores config.json's. */
function managedExtensionsFile(configFile: string | undefined): string | undefined {
  const file = hostInfrastructure.resolveIntegrationConfigPath('extensions', path.dirname(configFile ?? getAgentConfigPath("config.json")));
  return fs.existsSync(file) ? file : undefined;
}

/** The saved configuration with the `extensions` the Host actually loads from, so a client reads and writes those. */
export function withManagedExtensions(config: Record<string, unknown>, configFile: string | undefined): Record<string, unknown> {
  if (managedExtensionsFile(configFile) === undefined) return config;
  const { extensions: _ignored, ...rest } = config;
  try {
    const { paths } = hostInfrastructure.readExtensionsIntegration(path.dirname(configFile ?? getAgentConfigPath("config.json"))).document;
    return { ...rest, extensions: [...paths] };
  } catch (error: unknown) {
    // A broken file must not hide every other setting; the extension watcher reports it in its own status.
    emitKodaXDiagnostic({ source: 'runtime.config', level: 'warn', message: 'integrations/extensions.json cannot be read, so the saved configuration shows no extensions.', detail: error });
    return rest;
  }
}

export function readRuntimeConfigView(configFile: string | undefined): Record<string, unknown> {
  return withManagedExtensions(readRuntimeConfig(configFile), configFile);
}

/** Writes `extensions` to integrations/extensions.json when the Host loads them from there; says whether it did. */
function writeManagedExtensions(
  configFile: string | undefined,
  patch: Partial<Pick<ReplRuntimeConfigPatch, RuntimeConfigPatchKey>>,
): boolean {
  if (!Object.hasOwn(patch, 'extensions') || managedExtensionsFile(configFile) === undefined) return false;
  hostInfrastructure.writeIntegrationDocument({
    domain: 'extensions',
    configHome: path.dirname(configFile ?? getAgentConfigPath("config.json")),
    // Cleared, the file stays and lists none: removing it would bring config.json's copy back.
    document: { version: 1, paths: patch.extensions ?? [] },
    validate: hostInfrastructure.parseExtensionsIntegrationDocument,
  });
  return true;
}

function readRuntimeConfigDocument(
  configFile: string | undefined,
): {
  readonly config: Record<string, unknown>;
  readonly state: "loaded" | "missing" | "invalid";
} {
  if (configFile === undefined) {
    return {
      config: loadConfig() as unknown as Record<string, unknown>,
      state: "loaded",
    };
  }
  let present = false;
  try {
    fs.lstatSync(configFile);
    present = true;
    const parsed = JSON.parse(fs.readFileSync(configFile, "utf8")) as unknown;
    return isRecord(parsed)
      ? { config: parsed, state: "loaded" }
      : { config: {}, state: "invalid" };
  } catch (error) {
    return { config: {}, state: !present && (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid' };
  }
}

export function buildRuntimeEffectiveConfigSnapshot(options: {
  readonly configFile: string | undefined;
  readonly defaultProvider?: string;
  readonly execPolicy?: RuntimeExecPolicyOptions;
  readonly defaultModel?: string;
}): RuntimeEffectiveConfigSnapshot {
  const persisted = readRuntimeConfigDocument(
    options.configFile ?? getAgentConfigPath("config.json"),
  );
  const bindings = new Map(
    hostInfrastructure.KODAX_CONFIG_ENV_BINDINGS.map((binding) => [
      binding.configPath,
      binding.env,
    ] as const),
  );
  const paths = new Set([...bindings.keys(), "model"]);
  const entries: Record<string, RuntimeEffectiveConfigEntry> = {};
  for (const configPath of paths) {
    const override = configPath === "provider"
      ? options.defaultProvider
      : configPath === "model"
        ? options.defaultModel
        : undefined;
    const envName = bindings.get(configPath);
    const environmentValue = envName === undefined ? undefined : process.env[envName];
    const persistedValue = runtimeConfigPathValue(persisted.config, configPath);
    if (override !== undefined) {
      entries[configPath] = effectiveConfigEntry(
        override,
        "runtime_override",
        true,
        400,
        configPath,
      );
      continue;
    }
    if (environmentValue !== undefined && envName !== undefined) {
      const source = hostInfrastructure.inspectConfigEnvironmentSource(envName);
      entries[configPath] = effectiveConfigEntry(
        environmentValue,
        source === "persisted" ? "persisted" : "environment",
        true,
        source === "persisted" ? 200 : 300,
        configPath,
      );
      continue;
    }
    if (persistedValue !== undefined) {
      entries[configPath] = effectiveConfigEntry(
        persistedValue,
        "persisted",
        false,
        200,
        configPath,
      );
      continue;
    }
    entries[configPath] = {
      present: false,
      applied: false,
      source: "unset",
      priority: 0,
    };
  }
  for (const key of RUN_CONFIG_KEYS) {
    const value = runtimeConfigPathValue(persisted.config, key);
    const env = bindings.get(key);
    if (value !== undefined && (!env || hostInfrastructure.inspectConfigEnvironmentSource(env) !== 'environment')) {
      entries[key] = effectiveConfigEntry(value, 'persisted', true, 200, key);
    }
  }
  const credentials = Object.fromEntries(
    getProviderCredentialEnvironmentNames().map((envName) => [
      envName,
      process.env[envName] === undefined
        ? { present: false, source: "unset" as const }
        : { present: true, source: "environment" as const },
    ]),
  );
  return {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    application: CLIENT_CONFIG_APPLICATION,
    persistedConfig: { state: persisted.state },
    entries,
    credentials,
  };
}

function effectiveConfigEntry(
  value: unknown,
  source: RuntimeEffectiveConfigSource,
  applied: boolean,
  priority: number,
  configPath: string,
): RuntimeEffectiveConfigEntry {
  return {
    present: true,
    applied,
    source,
    priority,
    ...(isSensitiveConfigKey(configPath)
      ? {}
      : { value: redactRuntimeConfig(value) }),
  };
}

function runtimeConfigPathValue(
  config: Record<string, unknown>,
  configPath: string,
): unknown {
  let current: unknown = config;
  for (const segment of configPath.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

export function patchRuntimeConfig(
  configFile: string | undefined,
  patch: Partial<Pick<ReplRuntimeConfigPatch, RuntimeConfigPatchKey>>,
  expectedRevision?: string,
): void {
  /** Whether the patch still has to be written: false when the configuration already holds it. */
  const mustWrite = (current: Record<string, unknown>): boolean => {
    const view = withManagedExtensions(current, configFile);
    // Cleared extensions kept in their own file stay listed there as none.
    const written = (key: string, value: unknown) => key === 'extensions' && view !== current ? value ?? [] : value;
    const holds = Object.entries(patch).every(([key, value]) => isDeepStrictEqual(view[key], written(key, value)));
    if (expectedRevision !== undefined && runtimeConfigRevision(redactRuntimeConfig(view)) !== expectedRevision) {
      // A change already in place, as when it is sent again after it applied, is answered rather than refused.
      if (holds) return false;
      throw createRuntimeStaleRevisionError('The saved configuration changed since it was read.', 0);
    }
    return true;
  };
  const corePatch = (): typeof patch => {
    if (!writeManagedExtensions(configFile, patch)) return patch;
    const { extensions: _managed, ...rest } = patch;
    return rest;
  };
  if (configFile === undefined) {
    // The global configuration is written under its own lock, so this check comes just before it, not inside it.
    if (mustWrite(readRuntimeConfig(undefined))) saveConfig(corePatch());
    return;
  }
  mutateRuntimeConfig(configFile, (current) => {
    if (!mustWrite(current)) return { result: undefined };
    const rest = corePatch();
    const merged: Record<string, unknown> = { ...current, ...rest };
    for (const key of Object.keys(rest) as Array<keyof RuntimeConfigPatch>) {
      if (rest[key] === undefined) delete merged[key];
    }
    return { config: merged, result: undefined };
  });
}

function writeRuntimeConfigUnlocked(
  configFile: string,
  config: Record<string, unknown>,
): void {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  writeCoreConfigAtomically(configFile, `${JSON.stringify(config, null, 2)}\n`);
}

function mutateRuntimeConfig<T>(
  configFile: string,
  mutation: (current: Record<string, unknown>) => {
    readonly config?: Record<string, unknown>;
    readonly result: T;
  },
): T {
  return withCoreConfigWriteLock(configFile, () => {
    const next = mutation(readRuntimeConfig(configFile));
    if (next.config) writeRuntimeConfigUnlocked(configFile, next.config);
    return next.result;
  });
}

export function listRuntimeCustomProviders(
  configFile: string | undefined,
): readonly KodaXCustomProviderConfig[] {
  if (configFile === undefined) return listCustomProviders();
  return cloneCustomProviders(
    extractRuntimeCustomProviders(readRuntimeConfig(configFile)),
  );
}

export function upsertRuntimeCustomProvider(
  configFile: string | undefined,
  config: KodaXCustomProviderConfig,
): KodaXCustomProviderConfig {
  try {
    validateCustomProviderConfig(config);
  } catch (error) {
    throw createRuntimeInvalidParamsError(error);
  }
  if (configFile === undefined) return upsertCustomProvider(config);
  const next = mutateRuntimeConfig(configFile, (whole) => {
    const providers = upsertConfigEntry(
      extractRuntimeCustomProviders(whole),
      config,
      (item) => item.name === config.name,
    );
    return {
      config: { ...whole, customProviders: providers },
      result: providers,
    };
  });
  registerCustomProviders(next);
  return structuredClone(config);
}

export function removeRuntimeCustomProvider(
  configFile: string | undefined,
  name: string,
): boolean {
  if (configFile === undefined) return removeCustomProvider(name);
  if (typeof name !== "string" || name.length === 0) return false;
  const next = mutateRuntimeConfig(configFile, (whole) => {
    const existing = extractRuntimeCustomProviders(whole);
    const providers = existing.filter((provider) => provider.name !== name);
    return providers.length === existing.length
      ? { result: undefined }
      : {
          config: { ...whole, customProviders: providers },
          result: providers,
        };
  });
  if (!next) return false;
  registerCustomProviders(next);
  return true;
}

export function registerRuntimeConfiguredCustomProviders(
  configFile: string | undefined,
): void {
  if (configFile === undefined) return;
  registerCustomProviders(
    extractRuntimeCustomProviders(readRuntimeConfig(configFile)),
  );
}

function extractRuntimeCustomProviders(
  config: Record<string, unknown>,
): KodaXCustomProviderConfig[] {
  if (config.customProviders === undefined) return [];
  if (!Array.isArray(config.customProviders)) throw new CoreConfigReadError('config.json');
  try {
    const names = new Set<string>();
    for (const provider of config.customProviders) {
      validateCustomProviderConfig(provider);
      if (names.has(provider.name)) throw new CoreConfigReadError('config.json');
      names.add(provider.name);
    }
  }
  catch { throw new CoreConfigReadError('config.json'); }
  return structuredClone(config.customProviders as KodaXCustomProviderConfig[]);
}

function cloneCustomProviders(
  providers: readonly KodaXCustomProviderConfig[],
): readonly KodaXCustomProviderConfig[] {
  return structuredClone(providers);
}

export function listRuntimeMcpServers(
  configFile: string | undefined,
): Record<string, McpServerConfig> {
  return listMcpServers(configFile === undefined ? undefined : path.dirname(configFile));
}

export function getRuntimeMcpServer(
  configFile: string | undefined,
  name: string,
): McpServerConfig | undefined {
  return getMcpServerConfig(name, configFile === undefined ? undefined : path.dirname(configFile));
}

export function upsertRuntimeMcpServer(
  configFile: string | undefined,
  name: string,
  config: McpServerConfig,
): McpServerConfig {
  return upsertMcpServer(name, config, configFile === undefined ? undefined : path.dirname(configFile));
}

export function removeRuntimeMcpServer(
  configFile: string | undefined,
  name: string,
): boolean {
  return removeMcpServer(name, configFile === undefined ? undefined : path.dirname(configFile));
}

function upsertConfigEntry<T>(
  entries: readonly T[],
  next: T,
  matches: (entry: T) => boolean,
): T[] {
  const existingIndex = entries.findIndex(matches);
  if (existingIndex < 0) return [...entries, structuredClone(next)];
  return entries.map((entry, index) =>
    index === existingIndex ? structuredClone(next) : structuredClone(entry),
  );
}

export function redactRuntimeConfig(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactRuntimeConfig(item));
  }
  if (!isRecord(value)) {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveConfigKey(key) ? "[redacted]" : redactRuntimeConfig(item),
    ]),
  );
}

function isSensitiveConfigKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (['maxoutputtokens', 'compactiontriggertokens', 'triggertokens', 'tokenbudget'].includes(lower)) return false;
  return (
    lower.includes("apikey") ||
    lower.includes("api_key") ||
    lower === "key" ||
    lower.endsWith("key") ||
    lower.includes("token") ||
    lower.includes("secret") ||
    lower.includes("password")
  );
}
