import { assertSessionRootsCompatible, normalizeReadOnlyRoots, normalizeSkillDirs, normalizeWritableRoots } from '../session-writable-roots.js';
import { createRuntimeInvalidInputError, RuntimeAutoModeConfigurationError } from './errors.js';
import type { RuntimeAdmittedSessionContext, RuntimeStringSettingKey } from './internal-types.js';
import type { RuntimeCompactionReasoning, RuntimeSessionSettings, RuntimeSessionSettingsPatch } from './types.js';
import { isRecord } from './validation.js';
import { isPathInsideDirectory, normalizeCompactionConfig } from '@kodax-ai/agent';
import {
  assertWorkModeAvailable,
  KODAX_TOOL_MODES,
  KODAX_WORK_MODES,
  type KodaXOptions,
  type KodaXSessionData,
  type KodaXShellExecutionContract,
  migrateLegacyWorkMode,
  normalizeKodaXAgentMode,
  normalizeShellExecutionContract,
  parseModelSpec,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import type { DeleteSessionResult } from '../headless.js';
import path from 'node:path';

export function assertSessionSettingsAllowed(
  session: RuntimeAdmittedSessionContext,
  settings: RuntimeSessionSettings,
): void {
  if (settings.executionCwd === undefined) return;
  const root = session.runtimeInfo?.workspaceRoot ?? session.gitRoot;
  if (!root) return;
  assertPathWithinRoot(settings.executionCwd, root, "executionCwd");
}

export function validatePatchedSessionSettings(
  sessionData: RuntimeAdmittedSessionContext,
  patch: RuntimeSessionSettingsPatch,
  settings: RuntimeSessionSettings,
): void {
  assertSessionSettingsAllowed(sessionData, settings);
  if (patch.writableRoots !== undefined || patch.readOnlyRoots !== undefined) {
    assertSessionRootsCompatible({
      workspaceRoot: sessionData.runtimeInfo?.workspaceRoot ?? sessionData.gitRoot,
      writableRoots: settings.writableRoots,
      readOnlyRoots: settings.readOnlyRoots,
    });
  }
}

export function assertPathWithinRoot(
  candidate: string,
  root: string,
  label: string,
): void {
  if (isPathInsideDirectory(candidate, root)) return;
  throw new Error(`${label} must stay within the session workspace root`);
}

export function applySessionSettingsPatch(
  current: RuntimeSessionSettings,
  patch: RuntimeSessionSettingsPatch,
): RuntimeSessionSettings {
  const next: RuntimeSessionSettings = { ...current };
  const defaults = capturedSessionDefaults(current);
  if (defaults !== undefined) {
    // Clearing a choice selects engine/provider defaults, never a peer's saved choice.
    const cleared = new Set<string>((['model', 'effort', 'planModeEffort'] as const).filter(key => patch[key] === null));
    withCapturedSessionDefaults(next, Object.fromEntries(Object.entries(defaults).filter(([key]) => !cleared.has(key))));
  }
  applyNullablePatch(next, 'repoIntelligenceMode', patch.repoIntelligenceMode);
  applyNullablePatch(next, 'repoIntelligenceTrace', patch.repoIntelligenceTrace);
  applyNullableStringPatch(next, "provider", patch.provider);
  applyNullableStringPatch(next, "model", patch.model);
  applyNullableStringPatch(next, "permissionMode", patch.permissionMode);
  applyNullableStringPatch(next, "executionCwd", patch.executionCwd, true);
  applyNullableShellExecutionPatch(next, patch.shellExecution);
  if (patch.skillDirs === null) deleteMutableSetting(next, "skillDirs");
  else if (patch.skillDirs !== undefined) setMutableSetting(next, "skillDirs", normalizeSkillDirs(patch.skillDirs));
  if (patch.writableRoots === null) deleteMutableSetting(next, "writableRoots");
  else if (patch.writableRoots !== undefined) setMutableSetting(next, "writableRoots", normalizeWritableRoots(patch.writableRoots));
  if (patch.readOnlyRoots === null) deleteMutableSetting(next, "readOnlyRoots");
  else if (patch.readOnlyRoots !== undefined) setMutableSetting(next, "readOnlyRoots", normalizeReadOnlyRoots(patch.readOnlyRoots));
  applyNullableStringPatch(
    next,
    "autoModeClassifierModel",
    patch.autoModeClassifierModel,
  );
  applyNullablePatch(next, "effort", patch.effort);
  applyNullablePatch(next, "planModeEffort", patch.planModeEffort);
  applyNullablePatch(next, "thinking", patch.thinking);
  applyNullablePatch(next, "reasoningMode", patch.reasoningMode);
  applyNullablePatch(next, "agentMode", patch.agentMode);
  applyNullablePatch(next, "workMode", patch.workMode);
  applyNullablePatch(next, "toolMode", patch.toolMode);
  applyNullableCompactionPercentPatch(next, patch.compactionTriggerPercent);
  applyNullableCompactionTokensPatch(next, patch.compactionTriggerTokens);
  applyNullablePatch(next, "maxIter", patch.maxIter);
  if (patch.compactionReasoning !== undefined) {
    applyNullablePatch(next, "compactionReasoning", patch.compactionReasoning === null
      ? null : parseRuntimeCompactionReasoning(patch.compactionReasoning));
  }
  return next;
}

/** JSON with object keys in a fixed order, so equal values give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value !== "object" || value === null) return JSON.stringify(value) ?? "null";
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter(key => record[key] !== undefined).sort()
    .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

const SETTINGS_PREFIX_INVALIDATION_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "model",
  "effort",
  "planModeEffort",
  "permissionMode",
  "workMode",
  "toolMode",
  "repoIntelligenceMode",
]);

export function settingsPatchInvalidatesPromptPrefix(
  patch: RuntimeSessionSettingsPatch,
): boolean {
  return Object.keys(patch).some((key) =>
    SETTINGS_PREFIX_INVALIDATION_KEYS.has(key),
  );
}

export function canonicalizeRuntimeSessionSettingsPatch(
  patch: RuntimeSessionSettingsPatch,
): RuntimeSessionSettingsPatch {
  // The retired `'script'` mode is a persisted record to read, never an input to accept:
  // the CLI and the REPL already map their `script` alias to the pair before calling.
  if (patch.workMode !== undefined && patch.workMode !== null && !KODAX_WORK_MODES.includes(patch.workMode)) {
    throw createRuntimeInvalidInputError(`workMode must be one of: ${KODAX_WORK_MODES.join(', ')}`);
  }
  if (patch.toolMode !== undefined && patch.toolMode !== null && !KODAX_TOOL_MODES.includes(patch.toolMode)) {
    throw createRuntimeInvalidInputError(`toolMode must be one of: ${KODAX_TOOL_MODES.join(', ')}`);
  }
  if (patch.planModeEffort !== undefined && patch.planModeEffort !== null
    && (typeof patch.planModeEffort !== 'string' || patch.planModeEffort.trim().length === 0)) {
    throw createRuntimeInvalidInputError('planModeEffort must be a nonempty effort string');
  }
  if (patch.repoIntelligenceMode !== undefined && patch.repoIntelligenceMode !== null
    && !['auto', 'off', 'light', 'full'].includes(patch.repoIntelligenceMode)) {
    throw new Error('repoIntelligenceMode must be one of: auto, off, light, full');
  }
  if (patch.repoIntelligenceTrace !== undefined && patch.repoIntelligenceTrace !== null
    && typeof patch.repoIntelligenceTrace !== 'boolean') {
    throw new Error('repoIntelligenceTrace must be a boolean');
  }
  if (
    patch.maxIter !== undefined &&
    patch.maxIter !== null &&
    !(Number.isSafeInteger(patch.maxIter) && patch.maxIter > 0)
  ) {
    throw new Error("maxIter must be a positive integer");
  }
  if (
    patch.permissionMode === undefined
    || patch.permissionMode === null
  ) {
    return patch;
  }
  const permissionMode = hostInfrastructure.normalizePermissionMode(
    patch.permissionMode,
  );
  if (permissionMode === undefined) {
    throw new Error(
      "permissionMode must be one of: plan, accept-edits, auto, full-access",
    );
  }
  return permissionMode === patch.permissionMode
    ? patch
    : { ...patch, permissionMode };
}

function applyNullableCompactionPercentPatch(
  target: RuntimeSessionSettings,
  value: number | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null) {
    deleteMutableSetting(target, "compactionTriggerPercent");
    return;
  }
  if (!Number.isFinite(value)) {
    throw new Error("compactionTriggerPercent must be a finite number");
  }
  setMutableSetting(
    target,
    "compactionTriggerPercent",
    normalizeCompactionConfig({ triggerPercent: value }).triggerPercent,
  );
}

function applyNullableShellExecutionPatch(
  target: RuntimeSessionSettings,
  value: KodaXShellExecutionContract | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null) {
    deleteMutableSetting(target, "shellExecution");
    return;
  }
  let contract: KodaXShellExecutionContract;
  try {
    contract = normalizeShellExecutionContract(value);
  } catch (error: unknown) {
    // A contract the client got wrong is its mistake to fix, not a Host failure.
    throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: "invalid_params" as const });
  }
  setMutableSetting(target, "shellExecution", contract);
}

function parseRuntimeCompactionReasoning(value: unknown): RuntimeCompactionReasoning {
  if (typeof value === "boolean") return value;
  if (isRecord(value) && typeof value.effort === "string" && value.effort.trim()) {
    return { effort: value.effort.trim() as NonNullable<KodaXOptions["effort"]> };
  }
  throw new Error('compactionReasoning must be a boolean or an object with a non-empty effort');
}

function applyNullableCompactionTokensPatch(
  target: RuntimeSessionSettings,
  value: number | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null || value === 0) {
    deleteMutableSetting(target, "compactionTriggerTokens");
    return;
  }
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      "compactionTriggerTokens must be a positive safe integer or zero",
    );
  }
  setMutableSetting(target, "compactionTriggerTokens", value);
}

function applyNullableStringPatch(
  target: RuntimeSessionSettings,
  key: RuntimeStringSettingKey,
  value: string | null | undefined,
  requireAbsolutePath = false,
): void {
  if (value === undefined) return;
  if (value === null) {
    deleteMutableSetting(target, key);
    return;
  }
  if (requireAbsolutePath && !path.isAbsolute(value)) {
    throw new Error(`${String(key)} must be an absolute path`);
  }
  const normalized =
    key === "autoModeClassifierModel"
      ? validateRuntimeAutoModeClassifierModel(value)
      : value;
  setMutableSetting(
    target,
    key,
    normalized as RuntimeSessionSettings[typeof key],
  );
}

function validateRuntimeAutoModeClassifierModel(value: string): string {
  const normalized = value.trim();
  if (normalized.length === 0) {
    throw new RuntimeAutoModeConfigurationError(
      "autoModeClassifierModel must be a non-empty classifier model spec.",
    );
  }
  try {
    parseModelSpec(normalized);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new RuntimeAutoModeConfigurationError(
      `autoModeClassifierModel must be a valid classifier model spec: ${detail}`,
    );
  }
  return normalized;
}

export function runtimeAutoModeClassifierModelError(
  settings: RuntimeSessionSettings,
  model: string | undefined,
): RuntimeAutoModeConfigurationError | undefined {
  if (hostInfrastructure.normalizePermissionMode(settings.permissionMode) !== "auto") {
    return undefined;
  }
  if (settings.autoModeClassifierModel !== undefined) {
    try {
      validateRuntimeAutoModeClassifierModel(settings.autoModeClassifierModel);
    } catch (error) {
      return error instanceof RuntimeAutoModeConfigurationError
        ? error
        : new RuntimeAutoModeConfigurationError(
            "Auto LLM classifier model configuration is invalid.",
          );
    }
    return undefined;
  }
  if (model?.trim().length) return undefined;
  return new RuntimeAutoModeConfigurationError(
    "Auto LLM requires a classifier model. Set autoModeClassifierModel, the Session/run model, or runtime defaultModel.",
  );
}

function applyNullablePatch<K extends keyof RuntimeSessionSettings>(
  target: RuntimeSessionSettings,
  key: K,
  value: RuntimeSessionSettings[K] | null | undefined,
): void {
  if (value === undefined) return;
  if (value === null) {
    deleteMutableSetting(target, key);
    return;
  }
  setMutableSetting(target, key, value);
}

function setMutableSetting<K extends keyof RuntimeSessionSettings>(
  target: RuntimeSessionSettings,
  key: K,
  value: RuntimeSessionSettings[K],
): void {
  (
    target as {
      -readonly [P in keyof RuntimeSessionSettings]: RuntimeSessionSettings[P];
    }
  )[key] = value;
}

function deleteMutableSetting<K extends keyof RuntimeSessionSettings>(
  target: RuntimeSessionSettings,
  key: K,
): void {
  delete (
    target as {
      -readonly [P in keyof RuntimeSessionSettings]?: RuntimeSessionSettings[P];
    }
  )[key];
}

// Host-only metadata: persisted beside the settings value and excluded from public JSON.
export const SESSION_DEFAULTS_CAPTURED = Symbol('sessionDefaultsCaptured');

export function capturedSessionDefaults(settings: RuntimeSessionSettings): RuntimeSessionSettings | undefined {
  return (settings as RuntimeSessionSettings & { [SESSION_DEFAULTS_CAPTURED]?: RuntimeSessionSettings })[SESSION_DEFAULTS_CAPTURED];
}

export function withCapturedSessionDefaults(settings: RuntimeSessionSettings, defaults: RuntimeSessionSettings): RuntimeSessionSettings {
  Object.defineProperty(settings, SESSION_DEFAULTS_CAPTURED, { value: defaults, configurable: true });
  return settings;
}

export function resolveEffectiveRuntimeSessionSettings(config: unknown, overrides: RuntimeSessionSettings,
  productSession = false): RuntimeSessionSettings {
  // Product defaults are effective facts only; raw overrides and low-level Run
  // callers retain their existing semantics when no permission was specified.
  // Work mode and tool mode are Session choices; stale profile fields must not alter their defaults.
  const defaults = capturedSessionDefaults(overrides);
  const retainDefaults = (value: RuntimeSessionSettings): RuntimeSessionSettings => defaults === undefined
    ? value : withCapturedSessionDefaults(value, defaults);
  // Writable and read-only roots are a Session's own choice; config.json sets none for every Session.
  const {
    workMode: _profileWorkMode,
    toolMode: _profileToolMode,
    skillDirs: _profileSkillDirs,
    writableRoots: _profileWritableRoots,
    readOnlyRoots: _profileReadOnlyRoots,
    ...profileSettings
  } = withCanonicalAgentMode(
    defaults ?? parseRuntimeConfigSessionDefaults(config));
  const settings: RuntimeSessionSettings = { ...(productSession ? { permissionMode: 'accept-edits' as const, agentMode: 'ama' as const } : {}),
    ...profileSettings, ...withCanonicalAgentMode(overrides) };
  if (settings.permissionMode === 'plan' && overrides.effort === undefined && overrides.planModeEffort !== undefined) {
    return retainDefaults({ ...settings, effort: overrides.planModeEffort });
  }
  if (settings.permissionMode === 'plan' && settings.effort === undefined
    && profileSettings.planModeEffort !== undefined) {
    return retainDefaults({ ...settings, effort: profileSettings.planModeEffort });
  }
  return retainDefaults(settings);
}

/**
 * config.json, captured profile defaults and stored Session settings may still
 * carry a retired agent mode written by an older REPL or SDK client. `amaw`
 * reads as `ama`. `sa` is dropped so the Product default applies instead of
 * silently routing every Session to the direct engine without Actors.
 */
export function withCanonicalAgentMode(settings: RuntimeSessionSettings): RuntimeSessionSettings {
  const agentMode = normalizeKodaXAgentMode(settings.agentMode);
  if (agentMode === settings.agentMode) return settings;
  const { agentMode: _retired, ...rest } = settings;
  return agentMode === undefined ? rest : { ...rest, agentMode };
}

/**
 * Session defaults from the Host's own config.json. The Auto reviewer is
 * documented there as `autoMode.classifierModel`; the Host process's
 * KODAX_AUTO_MODE_CLASSIFIER_MODEL wins over it. Both stay defaults, so a
 * Session's own reviewer choice still wins (Issue 469).
 */
export function parseRuntimeConfigSessionDefaults(config: unknown): RuntimeSessionSettings {
  const settings = parseRuntimeSessionSettings(config);
  const nested = isRecord(config) && isRecord(config.autoMode) ? config.autoMode.classifierModel : undefined;
  const reviewer = [process.env.KODAX_AUTO_MODE_CLASSIFIER_MODEL, nested]
    .find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
  return reviewer === undefined ? settings : { ...settings, autoModeClassifierModel: reviewer };
}

export function parseRuntimeSessionSettings(value: unknown): RuntimeSessionSettings {
  if (!isRecord(value)) return {};
  const settings: RuntimeSessionSettings = {};
  if (value.repoIntelligenceMode === 'auto' || value.repoIntelligenceMode === 'off'
    || value.repoIntelligenceMode === 'light' || value.repoIntelligenceMode === 'full') {
    setMutableSetting(settings, 'repoIntelligenceMode', value.repoIntelligenceMode);
  }
  if (typeof value.repoIntelligenceTrace === 'boolean') {
    setMutableSetting(settings, 'repoIntelligenceTrace', value.repoIntelligenceTrace);
  }
  setStringIfPresent(settings, "provider", value.provider);
  setStringIfPresent(settings, "model", value.model);
  if (typeof value.permissionMode === "string") {
    const permissionMode = hostInfrastructure.normalizePermissionMode(
      value.permissionMode === "default"
        ? "accept-edits"
        : value.permissionMode,
    );
    if (permissionMode !== undefined) {
      setMutableSetting(settings, "permissionMode", permissionMode);
    }
  }
  setStringIfPresent(settings, "executionCwd", value.executionCwd);
  if (value.shellExecution !== undefined) {
    setMutableSetting(
      settings,
      "shellExecution",
      normalizeShellExecutionContract(value.shellExecution),
    );
  }
  if (Array.isArray(value.skillDirs) && value.skillDirs.every(root => typeof root === "string")) {
    setMutableSetting(settings, "skillDirs", [...value.skillDirs]);
  }
  if (Array.isArray(value.writableRoots) && value.writableRoots.every(root => typeof root === "string")) {
    setMutableSetting(settings, "writableRoots", [...value.writableRoots]);
  }
  if (Array.isArray(value.readOnlyRoots) && value.readOnlyRoots.every(root => typeof root === "string")) {
    setMutableSetting(settings, "readOnlyRoots", [...value.readOnlyRoots]);
  }
  setStringIfPresent(
    settings,
    "autoModeClassifierModel",
    value.autoModeClassifierModel,
  );
  setStringIfPresent(settings, "effort", value.effort);
  setStringIfPresent(settings, "planModeEffort", value.planModeEffort);
  if (typeof value.thinking === "boolean") {
    setMutableSetting(settings, "thinking", value.thinking);
  }
  setStringIfPresent(settings, "reasoningMode", value.reasoningMode);
  setStringIfPresent(settings, "agentMode", value.agentMode);
  // A Session saved before the orthogonal split stored one `'script'` mode; read it as the pair it meant.
  const modes = migrateLegacyWorkMode(value.workMode, value.toolMode);
  if (modes.workMode !== undefined) setMutableSetting(settings, 'workMode', modes.workMode);
  if (modes.toolMode !== undefined) setMutableSetting(settings, 'toolMode', modes.toolMode);
  if (value.compactionReasoning !== undefined) {
    setMutableSetting(settings, "compactionReasoning", parseRuntimeCompactionReasoning(value.compactionReasoning));
  }
  if (typeof value.compactionTriggerPercent === "number") {
    applyNullableCompactionPercentPatch(
      settings,
      value.compactionTriggerPercent,
    );
  }
  if (
    Number.isSafeInteger(value.compactionTriggerTokens) &&
    Number(value.compactionTriggerTokens) > 0
  ) {
    setMutableSetting(
      settings,
      "compactionTriggerTokens",
      Number(value.compactionTriggerTokens),
    );
  }
  if (
    Number.isSafeInteger(value.maxIter) &&
    Number(value.maxIter) > 0
  ) {
    setMutableSetting(settings, "maxIter", Number(value.maxIter));
  }
  return settings;
}

function setStringIfPresent<K extends keyof RuntimeSessionSettings>(
  target: RuntimeSessionSettings,
  key: K,
  value: unknown,
): void {
  if (typeof value === "string" && value.length > 0) {
    setMutableSetting(target, key, value as RuntimeSessionSettings[K]);
  }
}

export function serializeSessionSettings(
  settings: RuntimeSessionSettings,
): RuntimeSessionSettings {
  const result: RuntimeSessionSettings = {};
  if (settings.repoIntelligenceMode !== undefined)
    setMutableSetting(result, 'repoIntelligenceMode', settings.repoIntelligenceMode);
  if (settings.repoIntelligenceTrace !== undefined)
    setMutableSetting(result, 'repoIntelligenceTrace', settings.repoIntelligenceTrace);
  if (settings.provider !== undefined)
    setMutableSetting(result, "provider", settings.provider);
  if (settings.model !== undefined)
    setMutableSetting(result, "model", settings.model);
  if (settings.effort !== undefined)
    setMutableSetting(result, "effort", settings.effort);
  if (settings.planModeEffort !== undefined)
    setMutableSetting(result, "planModeEffort", settings.planModeEffort);
  if (settings.thinking !== undefined)
    setMutableSetting(result, "thinking", settings.thinking);
  if (settings.reasoningMode !== undefined)
    setMutableSetting(result, "reasoningMode", settings.reasoningMode);
  if (settings.permissionMode !== undefined)
    setMutableSetting(result, "permissionMode", settings.permissionMode);
  if (settings.executionCwd !== undefined)
    setMutableSetting(result, "executionCwd", settings.executionCwd);
  if (settings.shellExecution !== undefined) {
    setMutableSetting(
      result,
      "shellExecution",
      normalizeShellExecutionContract(settings.shellExecution),
    );
  }
  if (settings.skillDirs !== undefined) setMutableSetting(result, "skillDirs", [...settings.skillDirs]);
  if (settings.writableRoots !== undefined)
    setMutableSetting(result, "writableRoots", [...settings.writableRoots]);
  if (settings.readOnlyRoots !== undefined)
    setMutableSetting(result, "readOnlyRoots", [...settings.readOnlyRoots]);
  if (settings.agentMode !== undefined)
    setMutableSetting(result, "agentMode", settings.agentMode);
  if (settings.workMode !== undefined)
    setMutableSetting(result, "workMode", settings.workMode);
  if (settings.toolMode !== undefined)
    setMutableSetting(result, "toolMode", settings.toolMode);
  if (settings.autoModeClassifierModel !== undefined) {
    setMutableSetting(
      result,
      "autoModeClassifierModel",
      settings.autoModeClassifierModel,
    );
  }
  if (settings.compactionTriggerPercent !== undefined) {
    setMutableSetting(
      result,
      "compactionTriggerPercent",
      settings.compactionTriggerPercent,
    );
  }
  if (settings.compactionReasoning !== undefined) {
    setMutableSetting(result, "compactionReasoning", parseRuntimeCompactionReasoning(settings.compactionReasoning));
  }
  if (settings.compactionTriggerTokens !== undefined) {
    setMutableSetting(
      result,
      "compactionTriggerTokens",
      settings.compactionTriggerTokens,
    );
  }
  if (settings.maxIter !== undefined) {
    setMutableSetting(result, "maxIter", settings.maxIter);
  }
  return result;
}

export function sessionHasWorkModeHistory(data: KodaXSessionData): boolean {
  // Only an explicit new-Session marker permits selection. Legacy/imported
  // Sessions keep their mode even when their admission history was pruned.
  return data.runtimeInfo?.workModeLocked !== false || data.messages.length > 0 || data.lineage?.entries.some(
    entry => entry.type === 'message' || entry.type === 'compaction',
  ) === true;
}

export function assertWorkModeUnchanged(locked: boolean, current: string, requested: string): void {
  if (locked && current !== requested) {
    throw Object.assign(new Error('Work mode is fixed after the first run. Start a new session to choose another mode.'),
      { code: 'conflict' });
  }
}

/**
 * The work surface is fixed after the first run; the tool mode stays selectable at any idle
 * boundary, so a Session can move between direct calls and Script without being restarted.
 */
export async function assertModePatchAllowed(
  patch: RuntimeSessionSettingsPatch,
  readCurrent: () => Promise<RuntimeSessionSettings>,
  locked: boolean,
  requireIdle: () => void | Promise<void>,
): Promise<void> {
  if (patch.workMode !== undefined || patch.toolMode !== undefined) {
    const current = await readCurrent();
    if (patch.workMode !== undefined && (current.workMode ?? 'coding') !== (patch.workMode ?? 'coding')) {
      await requireIdle();
      assertWorkModeUnchanged(locked, current.workMode ?? 'coding', patch.workMode ?? 'coding');
    }
    if (patch.toolMode !== undefined && (current.toolMode ?? 'script') !== (patch.toolMode ?? 'script')) {
      await requireIdle();
    }
  }
  if (patch.toolMode !== undefined && (patch.toolMode ?? 'script') !== 'direct') {
    await assertWorkModeAvailable({ toolMode: patch.toolMode ?? 'script' });
  }
}

export async function assertSessionMutationAllowed(
  sessionId: string,
  activeRunOwner: (
    candidateSessionId: string,
  ) => Promise<"local" | "foreign" | undefined> | "local" | "foreign" | undefined,
): Promise<void> {
  const owner = await activeRunOwner(sessionId);
  if (owner === undefined) return;
  const error = new Error(
    `Session has an active run and cannot be mutated: ${sessionId}`,
  );
  Object.defineProperty(error, "code", {
    configurable: true,
    enumerable: true,
    value: owner === "foreign" ? "actor_owner_conflict" : "conflict",
  });
  throw error;
}

export function assertDeleteSucceeded(
  sessionId: string,
  result: DeleteSessionResult,
): void {
  if ("ok" in result) return;
  if (result.error.code === "session_running") {
    throw new Error(`Session is running and cannot be deleted: ${sessionId}`);
  }
  throw Object.assign(
    new Error(`Session could not be deleted: ${sessionId}`),
    { code: "session_delete_failed" as const },
  );
}
