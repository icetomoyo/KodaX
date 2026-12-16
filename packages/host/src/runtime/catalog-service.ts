import { discoverSessionSkills } from '../runtime-invocations.js';
import { toClientConfig } from '../client-settings.js';
import { listInstalledAgents } from '../session-agent.js';
import { isSideId, sideRequester } from '../side-chat.js';
import { listRuntimeCommands, listRuntimeModels, toRuntimeSkillDescription, toRuntimeSkillSummary } from './catalog-discovery.js';
import {
  listRuntimeCustomProviders,
  readRuntimeConfig,
  removeRuntimeCustomProvider,
  upsertRuntimeCustomProvider,
} from './config-values.js';
import { createRuntimeCredentialUnavailableError } from './errors.js';
import {
  createSkillResolutionEvidenceStore,
  normalizeSkillTarget,
  type NormalizedSkillTarget,
  type SkillResolutionEvidenceStore,
} from './skill-resolution-evidence.js';
import type {
  RuntimeCatalogService,
  RuntimeSkillResolveRequester,
  RuntimeSkillResolveResult,
  RuntimeSkillResolveScope,
} from './types.js';
import {
  clearCapabilityCache,
  computeSkillRevision,
  emitKodaXDiagnostic,
  getDefaultSkillPaths,
  SkillRegistry,
  type PluginSkillPathEntry,
  type Skill,
} from '@kodax-ai/agent';
import { isSameFilesystemPath, type KodaXExtensionRuntime } from '@kodax-ai/coding';
import type { ClientProviderInfo } from '@kodax-ai/coding/client-contract';
import * as hostInfrastructure from '../headless.js';
import { getProviderList } from '../headless.js';
import {
  createProviderCredentialLeaseScope,
  getRuntimeModelProviderNames,
  type ProviderCredentialLeaseAccess,
  resolveProvider,
  runWithProviderCredentialLeaseScope,
} from '@kodax-ai/llm';
import path from 'node:path';

async function discoverProjectSkills(
  projectRoot: string | undefined,
  configHome: string,
  pluginEntries?: readonly PluginSkillPathEntry[],
): Promise<SkillRegistry> {
  const sharedPaths = getDefaultSkillPaths(projectRoot).userPaths.filter(
    (skillPath) => path.basename(path.dirname(skillPath)) === '.agents',
  );
  const registry = new SkillRegistry(projectRoot, {
    userPaths: [path.join(configHome, 'skills'), ...sharedPaths],
    ...(pluginEntries !== undefined ? { pluginEntries } : {}),
  });
  await registry.discover();
  return registry;
}

export function createRuntimeCatalogService(
  ensureOpen: () => void,
  configFile: string | undefined,
  configHome: string,
  runtime: KodaXExtensionRuntime,
  sessionSkills: (id: string) => Promise<{ root: string; dirs?: readonly string[]; allowed?: readonly string[] }>,
  skillEvidence: SkillResolutionEvidenceStore = createSkillResolutionEvidenceStore({ hostId: 'local' }),
): RuntimeCatalogService {
  const catalog = async (sessionId?: string, projectRoot?: string) => {
    const pluginEntries = runtime?.listSkillPathRegistrations?.();
    if (!sessionId) {
      return {
        registry: await discoverProjectSkills(projectRoot, configHome, pluginEntries),
        allowed: undefined,
      };
    }
    const { root, dirs, allowed } = await sessionSkills(sessionId);
    if (projectRoot !== undefined && !isSameFilesystemPath(projectRoot, root)) {
      throw Object.assign(new Error('Skill project must match the Session workspace.'), { code: 'invalid_params' });
    }
    return {
      registry: await discoverSessionSkills(root, configHome, dirs, pluginEntries),
      allowed,
    };
  };

  const resolveFromRegistry = async (options: {
    readonly registry: SkillRegistry;
    readonly target: NormalizedSkillTarget;
    readonly scope: RuntimeSkillResolveScope;
    readonly allowed?: readonly string[];
    readonly sessionId?: string;
    readonly requester?: RuntimeSkillResolveRequester;
  }): Promise<RuntimeSkillResolveResult> => {
    const { registry, target, scope, allowed, sessionId, requester } = options;
    const lookup = registry.findExact({
      origin: target.origin,
      ...(target.provider !== undefined ? { provider: target.provider } : {}),
      key: target.key,
    });

    if (lookup.status === 'not_found') {
      return {
        state: registry.discoveryIncomplete ? 'unavailable' : 'not_found',
        scope,
      };
    }

    if (allowed !== undefined && !allowed.includes(target.key)) {
      return { state: 'policy_blocked', scope };
    }

    if (lookup.status === 'ambiguous') {
      return { state: 'ambiguous', scope };
    }

    const { candidate } = lookup;
    let skill: Skill;
    let revision: string;
    try {
      skill = await registry.loadCandidate(candidate);
      revision = await computeSkillRevision(skill, {
        origin: candidate.origin,
        ...(candidate.provider !== undefined ? { providerId: candidate.provider } : {}),
        key: candidate.key,
      });
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: 'host:skill-resolve',
        level: 'warn',
        message: `Exact skill resolution could not read candidate "${candidate.key}".`,
        detail: error instanceof Error ? error.message : String(error),
      });
      return { state: 'unavailable', scope };
    }

    const resolvedTarget: NormalizedSkillTarget = {
      kind: 'skill',
      origin: candidate.origin,
      ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
      key: candidate.key,
    };
    const resolved = {
      target: resolvedTarget,
      description: candidate.metadata.description,
      ...(candidate.metadata.argumentHint !== undefined ? { argumentHint: candidate.metadata.argumentHint } : {}),
      menuVisible: candidate.metadata.hideFromCommandMenu !== true,
      provenance: {
        origin: candidate.origin,
        ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
        verification: candidate.verification,
        ...(candidate.origin === 'extension' && candidate.label !== undefined ? { label: candidate.label } : {}),
      },
      revision,
      eligibility: {
        explicit: true,
        model: candidate.metadata.disableModelInvocation !== true,
      },
      path: candidate.canonicalRoot,
    };

    if (scope !== 'session' || sessionId === undefined) {
      return { state: 'ready', scope, resolved };
    }

    const activeRequester = requester ?? sideRequester.getStore();
    const issued = skillEvidence.issue({
      sessionId,
      principalId: activeRequester?.principalId ?? 'embedded',
      ...(activeRequester?.subject !== undefined ? { subject: activeRequester.subject } : {}),
      target: resolvedTarget,
      canonicalSkillRoot: candidate.canonicalRoot,
      revision,
      ...(candidate.registrationGeneration !== undefined
        ? { registrationGeneration: candidate.registrationGeneration }
        : {}),
    });

    return {
      state: 'ready',
      scope,
      resolved,
      evidence: issued.evidence,
      expiresAt: issued.expiresAt,
    };
  };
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
      const { registry, allowed } = await catalog(filter?.sessionId, filter?.projectRoot);
      const skills =
        filter?.userInvocableOnly === true
          ? registry.listUserInvocable()
          : registry.list();
      return skills.filter(skill => allowed === undefined || allowed.includes(skill.name)).map(toRuntimeSkillSummary);
    },

    async describeSkill(input) {
      ensureOpen();
      const { registry, allowed } = await catalog(input.sessionId, input.projectRoot);
      const metadata = registry.get(input.name);
      if (!metadata || (allowed && !allowed.includes(input.name))) return null;
      return { ...toRuntimeSkillDescription(await registry.loadFull(input.name)),
        ...(metadata.hideFromCommandMenu ? { hideFromCommandMenu: true } : {}) };
    },

    async resolveSkill(input) {
      ensureOpen();
      const target = normalizeSkillTarget(input.target);
      const scope: RuntimeSkillResolveScope = input.sessionId !== undefined ? 'session' : 'project';
      const pluginEntries = runtime?.listSkillPathRegistrations?.();

      if (input.sessionId !== undefined) {
        const { root, dirs, allowed } = await sessionSkills(input.sessionId);
        if (input.projectRoot !== undefined && !isSameFilesystemPath(input.projectRoot, root)) {
          throw Object.assign(new Error('Skill project must match the Session workspace.'), { code: 'invalid_params' });
        }
        if (isSideId(input.sessionId)) {
          return { state: 'unsupported_in_scope', scope };
        }
        const registry = await discoverSessionSkills(root, configHome, dirs, pluginEntries);
        return resolveFromRegistry({
          registry,
          target,
          scope,
          allowed,
          sessionId: input.sessionId,
          requester: input.requester,
        });
      }

      const registry = await discoverProjectSkills(input.projectRoot, configHome, pluginEntries);
      return resolveFromRegistry({ registry, target, scope });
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
