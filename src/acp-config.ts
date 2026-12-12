import type { SessionConfigOption, SessionMode, SetSessionConfigOptionRequest } from '@agentclientprotocol/sdk';
import { KODAX_DEFAULT_PROVIDER } from '@kodax-ai/coding';
import { createRequestId, type HostCallParams, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { ACP_PERMISSION_MODE_IDS, type AcpPermissionMode } from './acp_events.js';

const { RequestError } = await import('@agentclientprotocol/sdk');

const ACP_PERMISSION_MODE_DEFINITIONS: SessionMode[] = [
  {
    id: 'plan',
    name: 'Plan',
    description: 'Read-only planning mode. File modifications are blocked except the plan-mode whitelist.',
  },
  {
    id: 'accept-edits',
    name: 'Edits',
    description: 'Uses the sandbox first and asks only at a real host boundary.',
  },
  {
    id: 'auto',
    name: 'Auto[LLM]',
    description: 'Uses the sandbox first and reviews only a real host-boundary operation.',
  },
  {
    id: 'full-access',
    name: 'Full Access',
    description: 'Executes directly on the host without sandbox; asks only before deleting an important folder.',
  },
];

function tryParseSessionMode(mode: string | undefined): AcpPermissionMode | undefined {
  if (mode === 'auto-in-project') return 'auto';
  if (mode && ACP_PERMISSION_MODE_IDS.includes(mode as AcpPermissionMode)) return mode as AcpPermissionMode;
  return undefined;
}

function toThoughtLevel(effort: string | undefined): string {
  return effort === 'none' ? 'off' : effort ?? 'auto';
}

function fromThoughtLevel(value: string): string | null {
  if (value === 'auto') return null;
  if (value === 'off') return 'none';
  return value;
}

export function normalizeAcpPermissionMode(
  mode: string | undefined,
  fallback: AcpPermissionMode = 'accept-edits',
): AcpPermissionMode {
  return tryParseSessionMode(mode) ?? fallback;
}

export function buildModeState(currentModeId: AcpPermissionMode) {
  return {
    availableModes: ACP_PERMISSION_MODE_DEFINITIONS,
    currentModeId,
  };
}

export async function readAcpConfig(client: KodaXHostClient<'local'>, sessionId: string, defaultMode: AcpPermissionMode) {
  const [{ settings, revision }, { effective, config }, { items: providers }] = await Promise.all([
    client.call('session.settings.get', { sessionId }), client.call('config.get', {}), client.call('provider.list', {}),
  ]);
  function configured(key: 'provider' | 'model' | 'permissionMode') {
    const value = effective.entries[key]?.value ?? config[key];
    return typeof value === 'string' ? value : undefined;
  }
  const globalProvider = configured('provider') ?? KODAX_DEFAULT_PROVIDER;
  const provider = settings.provider ?? globalProvider;
  // A runtime or environment override can change the provider while the saved model still belongs to the old one.
  const modelProvider = effective.entries.model?.source === 'persisted' ? config.provider ?? globalProvider : globalProvider;
  const model = settings.model ?? (provider === modelProvider ? configured('model') : undefined)
    ?? providers.find(item => item.name === provider)?.model;
  if (!model) throw new Error(`Host has no default model for provider ${provider}.`);
  const currentModelId = `${provider}/${model}`;
  const ids = new Set<string>();
  for (const item of providers) {
    if (!item.configured) continue;
    for (const name of [item.model, ...item.models]) ids.add(`${item.name}/${name}`);
  }
  ids.add(currentModelId);
  const availableModels = Array.from(ids, modelId => ({ modelId, name: modelId }));
  const modes = buildModeState(normalizeAcpPermissionMode(settings.permissionMode ?? configured('permissionMode'), defaultMode));
  const { items: efforts } = await client.call('provider.reasoning.efforts', { provider, model });
  const currentEffort = toThoughtLevel(settings.effort);
  const configOptions: SessionConfigOption[] = [
    { id: 'mode', category: 'mode', name: 'Mode', type: 'select', currentValue: modes.currentModeId,
      options: modes.availableModes.map(({ id, name, description }) => ({ value: id, name, description })) },
    { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: currentModelId,
      options: availableModels.map(({ modelId, name }) => ({ value: modelId, name })) },
    { id: 'thought_level', category: 'thought_level', name: 'Reasoning effort', type: 'select', currentValue: currentEffort,
      options: Array.from(new Set([...efforts, currentEffort]), value => ({ value, name: value })) },
  ];
  return { state: { modes, models: { currentModelId, availableModels }, configOptions }, settings, revision };
}

export function parseSessionMode(mode: string | undefined): AcpPermissionMode {
  const parsed = tryParseSessionMode(mode);
  if (parsed !== undefined) return parsed;

  throw RequestError.invalidParams(
    { modeId: mode },
    'Invalid session mode. Expected one of: plan, accept-edits, auto, full-access.',
  );
}

export async function updateAcpConfig(client: KodaXHostClient<'local'>,
  { sessionId, configId, value }: SetSessionConfigOptionRequest, defaultMode: AcpPermissionMode) {
  const { state, settings, revision } = await readAcpConfig(client, sessionId, defaultMode);
  const option = state.configOptions.find(item => item.id === configId);
  if (!option?.options.some(choice => 'value' in choice && choice.value === value)) {
    throw RequestError.invalidParams({ details: `Unknown session configuration option or value: ${configId}=${value}` });
  }

  let patch: HostCallParams<'session.settings.update'>['patch'];
  if (configId === 'model') {
    const slash = value.indexOf('/');
    const provider = value.slice(0, slash);
    const model = value.slice(slash + 1);
    const { items } = await client.call('provider.reasoning.efforts', { provider, model });
    const effort = settings.effort === undefined ? undefined : toThoughtLevel(settings.effort);
    patch = { provider, model, ...(effort && !items.includes(effort) ? { effort: null } : {}) };
  } else if (configId === 'thought_level') {
    patch = { effort: fromThoughtLevel(value) };
  } else {
    patch = { permissionMode: parseSessionMode(value) };
  }
  await client.call('session.settings.update', { sessionId, requestId: createRequestId(), ifRevision: revision, patch });
  return (await readAcpConfig(client, sessionId, defaultMode)).state;
}
