import type { SessionConfigOption, SessionMode, SetSessionConfigOptionRequest } from '@agentclientprotocol/sdk';
import { KODAX_DEFAULT_PROVIDER } from '@kodax-ai/coding';
import { createRequestId, type HostCallParams, type HostCallResult, type KodaXHostClient } from '@kodax-ai/host/host-client';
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

type SettingsState = HostCallResult<'session.settings.get', 'local'>;

export function acpConfigKey({ permissionMode, provider, model, effort }: SettingsState['effective']) {
  return JSON.stringify([permissionMode, provider, model, effort]);
}

async function sessionModels(client: KodaXHostClient<'local'>, sessionId: string) {
  const [snapshot, { items: providers }] = await Promise.all([
    client.call('session.settings.get', { sessionId }), client.call('provider.list', {}),
  ]);
  const { effective } = snapshot;
  const provider = effective.provider ?? KODAX_DEFAULT_PROVIDER;
  const model = effective.model ?? providers.find(item => item.name === provider)?.model;
  if (!model) throw new Error(`Host has no default model for provider ${provider}.`);
  const currentModelId = `${provider}/${model}`;
  const ids = new Set<string>();
  for (const item of providers) {
    if (!item.configured) continue;
    for (const name of [item.model, ...item.models]) ids.add(`${item.name}/${name}`);
  }
  ids.add(currentModelId);
  return { snapshot, ids, provider, model };
}

function incompatibleEfforts(efforts: string[], base?: string, plan?: string) {
  const unsupported = (value?: string) => value !== undefined && !efforts.includes(toThoughtLevel(value));
  return {
    ...(unsupported(base) ? { effort: null } : {}),
    ...(unsupported(plan) ? { planModeEffort: null } : {}),
  };
}

export async function readAcpConfig(client: KodaXHostClient<'local'>, sessionId: string, source: 'open' | 'observe') {
  const { snapshot, ids, provider, model } = await sessionModels(client, sessionId);
  const { items: efforts } = await client.call('provider.reasoning.efforts', { provider, model });
  // Repair stale explicit choices on open only. A view notification never writes back to a shared session.
  if (source === 'open') {
    const { settings, revision } = snapshot;
    const patch = incompatibleEfforts(efforts, settings.effort, settings.planModeEffort);
    if (Object.keys(patch).length) {
      const updated = await client.call('session.settings.update', { sessionId, requestId: createRequestId(), ifRevision: revision, patch });
      return projectAcpConfig(updated, ids, `${provider}/${model}`, efforts);
    }
  }
  return projectAcpConfig(snapshot, ids, `${provider}/${model}`, efforts);
}

function projectAcpConfig({ settings, effective }: SettingsState, ids: Set<string>, currentModelId: string, efforts: string[]) {
  const availableModels = Array.from(ids, modelId => ({ modelId, name: modelId }));
  const modes = buildModeState(normalizeAcpPermissionMode(effective.permissionMode));
  const selected = toThoughtLevel(settings.effort);
  const currentEffort = efforts.includes(selected) ? selected : 'auto';
  const configOptions: SessionConfigOption[] = [
    { id: 'mode', category: 'mode', name: 'Mode', type: 'select', currentValue: modes.currentModeId,
      options: modes.availableModes.map(({ id, name, description }) => ({ value: id, name, description })) },
    { id: 'model', category: 'model', name: 'Model', type: 'select', currentValue: currentModelId,
      options: availableModels.map(({ modelId, name }) => ({ value: modelId, name })) },
    { id: 'thought_level', category: 'thought_level', name: 'Reasoning effort', type: 'select', currentValue: currentEffort,
      options: efforts.map(value => ({ value, name: value })) },
  ];
  return { state: { modes, models: { currentModelId, availableModels }, configOptions }, observed: acpConfigKey(effective) };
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
  { sessionId, configId, value }: SetSessionConfigOptionRequest) {
  const { snapshot: { effective, revision }, ids, provider, model } = await sessionModels(client, sessionId);
  const invalid = () => RequestError.invalidParams({ details: `Unknown session configuration option or value: ${configId}=${value}` });
  const target = configId === 'model' ? value : `${provider}/${model}`;
  if (!ids.has(target)) throw invalid();
  const slash = target.indexOf('/');
  const selection = { provider: target.slice(0, slash), model: target.slice(slash + 1) };
  const { items } = await client.call('provider.reasoning.efforts', selection);
  let patch: HostCallParams<'session.settings.update'>['patch'];
  if (configId === 'model') {
    patch = { ...selection, ...incompatibleEfforts(items, effective.baseEffort, effective.planModeEffort) };
  } else if (configId === 'thought_level' && items.includes(value)) {
    patch = { effort: fromThoughtLevel(value) };
  } else if (configId === 'mode') {
    const permissionMode = ACP_PERMISSION_MODE_IDS.find(mode => mode === value);
    if (!permissionMode) throw invalid();
    patch = { permissionMode };
  } else throw invalid();
  const updated = await client.call('session.settings.update', { sessionId, requestId: createRequestId(), ifRevision: revision, patch });
  // On a retried write the Host may return a more recent revision with another model.
  if ((updated.effective.provider ?? KODAX_DEFAULT_PROVIDER) !== selection.provider ||
      (updated.effective.model ?? model) !== selection.model) return readAcpConfig(client, sessionId, 'observe');
  return projectAcpConfig(updated, ids, target, items);
}
