import { toClientConfig } from '../client-settings.js';
import { listInstalledAgents } from '../session-agent.js';
import { listRuntimeCommands, listRuntimeModels, toRuntimeSkillDescription, toRuntimeSkillSummary } from './catalog-discovery.js';
import {
  listRuntimeCustomProviders,
  readRuntimeConfig,
  removeRuntimeCustomProvider,
  upsertRuntimeCustomProvider,
} from './config-values.js';
import { createRuntimeCredentialUnavailableError } from './errors.js';
import type { RuntimeCatalogService } from './types.js';
import { clearCapabilityCache, initializeSkillRegistry } from '@kodax-ai/agent';
import type { KodaXExtensionRuntime } from '@kodax-ai/coding';
import type { ClientProviderInfo } from '@kodax-ai/coding/client-contract';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import { getProviderList } from '@kodax-ai/host/headless';
import {
  createProviderCredentialLeaseScope,
  getRuntimeModelProviderNames,
  type ProviderCredentialLeaseAccess,
  resolveProvider,
  runWithProviderCredentialLeaseScope,
} from '@kodax-ai/llm';
import path from 'node:path';

export function createRuntimeCatalogService(
  ensureOpen: () => void,
  configFile: string | undefined,
  configHome: string,
  runtime: KodaXExtensionRuntime,
): RuntimeCatalogService {
  return {
    async reasoningEfforts(input) {
      ensureOpen();
      return hostInfrastructure.getProviderReasoningEffortOptions(input.provider, input.model, configFile === undefined ? undefined : path.dirname(configFile));
    },

    async probeReasoningEfforts(input) {
      ensureOpen();
      const access = (input as typeof input & { readonly providerCredentialAccess?: ProviderCredentialLeaseAccess }).providerCredentialAccess;
      if (input.credential && !access) throw createRuntimeCredentialUnavailableError('Provider probing requires a current Host broker binding.');
      const scope = access ? createProviderCredentialLeaseScope(access) : undefined;
      const probe = () => hostInfrastructure.probeProviderReasoningEfforts({
        ...input, configHome: configFile === undefined ? undefined : path.dirname(configFile),
        resolve: resolveProvider, now: () => new Date().toISOString(), signal: access?.signal,
      });
      try { return await (scope ? runWithProviderCredentialLeaseScope(scope, probe) : probe()); }
      finally { scope?.close(); }
    },

    async forgetCapabilities(input) {
      ensureOpen();
      clearCapabilityCache(input?.provider, input?.model, configFile === undefined ? undefined : path.dirname(configFile));
    },

    async providers() {
      ensureOpen();
      const providers: ClientProviderInfo[] = getProviderList(toClientConfig(readRuntimeConfig(configFile)).providerModels ?? {})
        .map((provider) => ({ ...provider, source: provider.custom ? "config" as const : "builtin" as const }));
      for (const name of getRuntimeModelProviderNames()) {
        const provider = resolveProvider(name);
        const protocol = provider.getProtocol();
        const baseUrl = provider.getBaseUrl();
        const apiKeyEnv = provider.getApiKeyEnv() || undefined;
        providers.push({ name, model: provider.getModel(), models: [provider.getModel()], configured: provider.isConfigured(), source: "runtime",
          ...(protocol !== undefined ? { protocol } : {}),
          ...(baseUrl !== undefined ? { baseUrl } : {}),
          ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
          reasoningCapability: provider.getReasoningCapability(), capabilityProfile: provider.getCapabilityProfile() });
      }
      return providers;
    },

    async models(filter) {
      ensureOpen();
      return listRuntimeModels(getProviderList(), filter);
    },

    async commands(projectRoot) {
      ensureOpen();
      return listRuntimeCommands(projectRoot);
    },

    async resolveCommand(input) {
      ensureOpen();
      const normalized = input.name.trim().toLowerCase();
      return (
        listRuntimeCommands(input.projectRoot).find(
          (command) =>
            command.name.trim().toLowerCase() === normalized ||
            (command.aliases ?? []).some(
              (alias) => alias.trim().toLowerCase() === normalized,
            ),
        ) ?? null
      );
    },

    async skills(filter) {
      ensureOpen();
      const registry = await initializeSkillRegistry(filter?.projectRoot);
      const skills =
        filter?.userInvocableOnly === true
          ? registry.listUserInvocable()
          : registry.list();
      return skills.map(toRuntimeSkillSummary);
    },

    async describeSkill(input) {
      ensureOpen();
      const registry = await initializeSkillRegistry(input.projectRoot);
      if (!registry.has(input.name)) return null;
      return toRuntimeSkillDescription(await registry.loadFull(input.name));
    },

    async agents() {
      ensureOpen();
      return listInstalledAgents(configHome);
    },

    async customProviders() {
      ensureOpen();
      return listRuntimeCustomProviders(configFile);
    },

    async upsertCustomProvider(config) {
      ensureOpen();
      return upsertRuntimeCustomProvider(configFile, config);
    },

    async deleteCustomProvider(name) {
      ensureOpen();
      return removeRuntimeCustomProvider(configFile, name);
    },

    async extensions() {
      ensureOpen();
      if (!runtime) {
        return { active: false, extensions: [] };
      }
      const diagnostics = runtime.getDiagnostics();
      return {
        active: true,
        extensions: diagnostics.loadedExtensions,
        diagnostics,
      };
    },

    async reloadExtensions() {
      ensureOpen();
      if (!runtime) {
        return { ok: true, active: false };
      }
      await runtime.reloadExtensions({ continueOnError: true });
      return {
        ok: true,
        active: true,
        diagnostics: runtime.getDiagnostics(),
      };
    },
  };
}
