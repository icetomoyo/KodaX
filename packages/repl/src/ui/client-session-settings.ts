import { migrateLegacyWorkMode } from '@kodax-ai/coding';
import type { ClientSessionSettingsPatch, ClientSessionView } from '@kodax-ai/coding/client-contract';
import type { CurrentConfig } from '../commands/types.js';
import { canonicalizePermissionMode } from '../permission/types.js';

/** Apply known Host selections to display state, without resolving local defaults. */
export function applyClientSessionViewSettings(
  config: CurrentConfig,
  view: Pick<ClientSessionView, 'settings' | 'contextBudget'>,
  locallyConfirmed: ClientSessionSettingsPatch = {},
): CurrentConfig {
  const { settings, contextBudget } = view;
  const hostSettings = { ...settings, ...Object.fromEntries(Object.entries(locallyConfirmed).map(([key, value]) => [key, value ?? undefined])) };
  const provider = settings.provider ?? contextBudget?.provider;
  const known = Object.fromEntries(Object.entries({
    provider,
    model: settings.model ?? contextBudget?.model,
    effort: settings.effort,
    effortOverride: settings.effort !== undefined,
    thinking: settings.thinking,
    reasoningMode: settings.reasoningMode,
    agentMode: settings.agentMode,
    workMode: settings.workMode ?? 'coding',
    toolMode: settings.toolMode ?? 'script',
    permissionMode: settings.permissionMode,
    repoIntelligenceMode: settings.repoIntelligenceMode,
    repoIntelligenceTrace: settings.repoIntelligenceTrace,
  }).filter(([key, value]) => (value !== undefined || key === 'effort'
    || (key === 'model' && provider !== undefined && provider !== config.provider))
    && !Object.hasOwn(locallyConfirmed, key === 'effortOverride' ? 'effort' : key)));
  if (Object.entries(known).every(([key, value]) => Object.is(config[key as keyof CurrentConfig], value))
    && JSON.stringify(config.hostSettings) === JSON.stringify(hostSettings)) return config;
  return { ...config, ...known, hostSettings };
}

/** Keep startup, commands, and keyboard selections on the same Host settings face. */
export function clientSessionSettings(
  config: CurrentConfig,
  maxIter?: number,
): ClientSessionSettingsPatch {
  const modes = config.workMode === undefined ? undefined : migrateLegacyWorkMode(config.workMode);
  return {
    provider: config.provider,
    model: config.model ?? null,
    effort: config.effort ?? null,
    thinking: config.thinking,
    reasoningMode: config.reasoningMode,
    agentMode: config.agentMode,
    // The Host retired `script` as a work mode: it maps to coding + script tool mode;
    // changing workMode between `agent` and `coding` leaves the orthogonal toolMode independent.
    ...(modes === undefined ? {} : { workMode: modes.workMode }),
    ...(modes?.toolMode !== undefined
      ? { toolMode: modes.toolMode }
      : config.toolMode !== undefined ? { toolMode: config.toolMode } : {}),
    permissionMode: canonicalizePermissionMode(config.permissionMode),
    maxIter: maxIter ?? null,
    repoIntelligenceMode: config.repoIntelligenceMode ?? null,
    repoIntelligenceTrace: config.repoIntelligenceTrace ?? null,
  };
}

/** A local selection must not overwrite unrelated changes made by another client. */
export function changedClientSessionSettings(
  previous: ClientSessionSettingsPatch,
  next: ClientSessionSettingsPatch,
  explicit: readonly (keyof ClientSessionSettingsPatch)[] = [],
): ClientSessionSettingsPatch {
  return Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    explicit.includes(key as keyof ClientSessionSettingsPatch)
    || !Object.is(previous[key as keyof ClientSessionSettingsPatch], value)));
}
