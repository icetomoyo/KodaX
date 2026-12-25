export { parseGenerationCheckpoint } from '@kodax-ai/coding';
import { migrateLegacyWorkMode, resolveToolMode, resolveWorkMode } from '@kodax-ai/coding';
import type { RuntimeKodaXOptions } from './embedded-runtime.js';
import { createExecutionToolPolicy, executionToolPolicyCeiling, intersectExecutionToolCeilings } from './execution-profile.js';

export interface RuntimeGenerationResume {
  readonly prompt: string;
  readonly options: RuntimeKodaXOptions;
  readonly requiredBindings: readonly { readonly path: string; readonly type: string }[];
}

/** Recover the admitted effective modes, including callbacks omitted from JSON. */
export function resolveGenerationRecoveryModes(resume: RuntimeGenerationResume,
  persistedMode?: RuntimeKodaXOptions['workMode'] | 'script'): {
    readonly workMode: ReturnType<typeof resolveWorkMode>;
    readonly toolMode: ReturnType<typeof resolveToolMode>;
  } {
  const hadToolPolicy = resume.requiredBindings.some(binding => binding.path === 'context.toolVisibilityPolicy');
  // A recovery record written before the split carries one `'script'` mode; read it as the pair it meant.
  const options = { ...resume.options, ...migrateLegacyWorkMode(resume.options.workMode, resume.options.toolMode),
    context: { ...resume.options.context,
      // The resolver tests presence only. Never execute or return this placeholder.
      ...(hadToolPolicy ? { toolVisibilityPolicy: () => false } : {}),
    } };
  const modes = { workMode: resolveWorkMode(options), toolMode: resolveToolMode(options) };
  const persisted = persistedMode === undefined ? undefined : migrateLegacyWorkMode(persistedMode).workMode;
  if (persisted !== undefined && persisted !== modes.workMode) {
    throw Object.assign(new Error('Generation recovery mode does not match the persisted Run.'), { code: 'conflict' });
  }
  return modes;
}

const OPTION_KEYS = new Set(['provider', 'model', 'modelOverride', 'effort', 'thinking', 'reasoningMode',
  'agentMode', 'workMode', 'toolMode', 'maxIter', 'maxProviderAttempts', 'maxDurationMs', 'maxTokens', 'wrapUpOnLastIter', 'soleInput', 'workflowHostPolicy', 'workflowRunsBaseDir', 'modelTiers', 'maxOutputTokens',
  'disablePromptCache', 'cacheWarming', 'lsp', 'workflow', 'selfManual', 'compaction', 'timeouts', 'sandbox', 'maxConcurrentThreadsPerSession',
  'executionToolCeiling', 'executionBinding', 'executionWorkMode']);
const CONTEXT_KEYS = new Set(['gitRoot', 'executionCwd', 'shellExecution', 'contextTokenSnapshot',
  'projectSnapshot', 'longRunning', 'providerPolicyHints', 'repoRoutingSignals', 'repoIntelligenceMode',
  'repoIntelligenceTrace', 'contextDiagnostics', 'disableAutoTaskReroute', 'toolConstructionMode',
  'skillsPrompt', 'allowedMcpServers', 'allowedSkills', 'skillExecution', 'allowBackgroundShell', 'allowPrivateNetwork', 'maxBashTimeoutSeconds', 'temporary', 'cacheAffinityKey', 'rawUserInput', 'skillInvocation', 'commandInvocation', 'repoIntelligenceContext',
  'inputArtifacts', 'promptOverlay', 'taskSurface', 'liveTurn', 'managedTaskWorkspaceDir',
  'managedProtocolEmission', 'excludeTools', 'systemPromptOverride', 'taskMetadata', 'taskVerification',
  'agentProfile', 'prompt', 'workModePolicy', 'currentAgentId', 'parentAgentId', 'workflowIntent']);

/** Drop per-Run ephemeral reference entries from a prompt spec so recovery never replays stale snapshots. */
export function stripEphemeralPromptSpec<T>(prompt: T): T | undefined {
  if (!prompt || typeof prompt !== 'object' || Array.isArray(prompt)) return prompt;
  const entries = Object.entries(prompt).filter(([key, value]) => key !== 'ephemeral' && value !== undefined);
  return entries.length === 0 ? undefined : Object.fromEntries(entries) as T;
}

/** Persist resolved input/configuration; process-local authority must be rebound. */
export function captureGenerationResume(input: { readonly prompt: string; readonly options: RuntimeKodaXOptions }): RuntimeGenerationResume {
  const values: Record<string, unknown> = {};
  const required: Array<{ path: string; type: string }> = [];
  const visiting = new WeakSet<object>();
  const policyCeiling = executionToolPolicyCeiling(input.options.context?.toolVisibilityPolicy);
  const requireBinding = (path: string, value: unknown): void => {
    if (path !== 'extensionRuntime' && value !== null && typeof value === 'object' && Object.keys(value).length > 0) {
      if (visiting.has(value)) throw new Error('Generation recovery contains a cyclic authority binding.');
      visiting.add(value);
      for (const [key, item] of Object.entries(value)) if (item !== undefined) requireBinding(`${path}.${key}`, item);
      visiting.delete(value);
    } else required.push({ path, type: path === 'context.toolVisibilityPolicy' && policyCeiling !== undefined
      ? 'execution-profile' : typeof value });
  };
  for (const [key, value] of Object.entries(input.options)) {
    if (value === undefined || key === 'toolInvocation' || key === 'session' || key === 'sessionControl' || key === 'abortSignal') continue;
    if (key === 'context' && value !== null && typeof value === 'object') {
      const context: Record<string, unknown> = {};
      for (const [name, item] of Object.entries(value)) {
        if (item === undefined) continue;
        if (name === 'prompt') {
          const persistedPrompt = stripEphemeralPromptSpec(item);
          if (persistedPrompt !== undefined) context[name] = persistedPrompt;
        } else if (CONTEXT_KEYS.has(name)) context[name] = item;
        else requireBinding(`context.${name}`, item);
      }
      values.context = context;
    } else if (OPTION_KEYS.has(key)) values[key] = value;
    else requireBinding(key, value);
  }
  if (policyCeiling !== undefined) values.executionToolCeiling = intersectExecutionToolCeilings(input.options.executionToolCeiling, policyCeiling);
  // A supposedly declarative option containing callbacks cannot silently lose them.
  const serialized = JSON.stringify(values, (_key, value: unknown) => {
    if (typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
      throw new Error('Generation recovery configuration contains nonserializable values.');
    }
    return value;
  });
  return { prompt: input.prompt, options: JSON.parse(serialized) as RuntimeKodaXOptions, requiredBindings: required };
}

export function rebindGenerationOptions(resume: RuntimeGenerationResume, supplied: RuntimeKodaXOptions | undefined): RuntimeKodaXOptions {
  const profilePolicy = resume.requiredBindings.some(binding => binding.path === 'context.toolVisibilityPolicy' && binding.type === 'execution-profile');
  if (profilePolicy && resume.options.executionToolCeiling === undefined) throw new Error('Generation recovery is missing its execution profile ceiling.');
  const source = profilePolicy && supplied?.context?.toolVisibilityPolicy === undefined
    ? { ...supplied, context: { ...supplied?.context, toolVisibilityPolicy: createExecutionToolPolicy(resume.options.executionToolCeiling!) } }
    : supplied;
  const rebound: Record<string, unknown> = {};
  for (const binding of resume.requiredBindings) {
    let value: unknown = source;
    const parts = binding.path.split('.');
    for (const key of parts) {
      if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) { value = undefined; break; }
      value = (value as Record<string, unknown>)[key];
    }
    if (typeof value !== (binding.type === 'execution-profile' ? 'function' : binding.type) || value === undefined) throw new Error(`Generation recovery requires a new ${binding.path} binding.`);
    const root = parts[0]! as keyof RuntimeKodaXOptions;
    rebound[root] = source?.[root];
  }
  return rebound;
}
