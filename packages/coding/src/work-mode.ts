import type { KodaXOptions, KodaXToolMode, KodaXWorkMode } from './types.js';

type ModeOptions = Pick<KodaXOptions, 'workMode' | 'toolMode' | 'context'>;

const WORK_MODES: readonly string[] = ['agent', 'coding'];
const TOOL_MODES: readonly string[] = ['direct', 'code_mode', 'code_mode_only'];

function assertModeInputs(options: ModeOptions): void {
  if (options.workMode !== undefined && !WORK_MODES.includes(options.workMode)) {
    throw new Error(`Unsupported work mode: ${String(options.workMode)}. Supported modes: agent, coding.`);
  }
  if (options.toolMode !== undefined && !TOOL_MODES.includes(options.toolMode)) {
    throw new Error(`Unsupported tool mode: ${String(options.toolMode)}. Supported modes: direct, code_mode, code_mode_only.`);
  }
  const policy = options.context?.workModePolicy;
  if (policy !== undefined && policy !== 'intersect') {
    throw new Error(`Unsupported work mode policy: ${String(policy)}. Supported policy: intersect.`);
  }
}

/**
 * A specialist child owns its declaration even if a host copies its root context,
 * and an SDK profile, prompt override or visibility policy that did not opt in
 * through `workModePolicy` is read as a request for the coding surface.
 */
function usesOwnSurface(context: KodaXOptions['context']): boolean {
  if (context?.currentAgentId) return true;
  return context?.workModePolicy !== 'intersect'
    && Boolean(context?.agentProfile || context?.systemPromptOverride || context?.toolVisibilityPolicy);
}

/** Resolve the effective work surface from the final run options, without replacing host authority. */
export function resolveWorkMode(options: ModeOptions): KodaXWorkMode {
  assertModeInputs(options);
  if (usesOwnSurface(options.context)) return 'coding';
  return options.workMode ?? 'coding';
}

/** Resolve the effective tool orchestration shape. The surfaces that own their own tools stay direct. */
export function resolveToolMode(options: ModeOptions): KodaXToolMode {
  assertModeInputs(options);
  if (usesOwnSurface(options.context)) return 'direct';
  return options.toolMode ?? 'direct';
}

/**
 * Before the orthogonal split, `workMode: 'script'` was one mode. Records written then
 * are read as the coding surface with the script-only tool surface they actually had.
 */
export function migrateLegacyWorkMode(workMode: unknown, toolMode?: unknown): {
  readonly workMode?: KodaXWorkMode; readonly toolMode?: KodaXToolMode;
} {
  if (workMode === 'script') return { workMode: 'coding', toolMode: 'code_mode_only' };
  return {
    ...(typeof workMode === 'string' && WORK_MODES.includes(workMode) ? { workMode: workMode as KodaXWorkMode } : {}),
    ...(typeof toolMode === 'string' && TOOL_MODES.includes(toolMode) ? { toolMode: toolMode as KodaXToolMode } : {}),
  };
}

/** Local admission check, with no tools, effects or model requests. Never changes the selected mode. */
export async function assertWorkModeAvailable(options: ModeOptions): Promise<void> {
  if (resolveToolMode(options) !== 'direct') await assertScriptExecutorAvailable();
}

/** Mode-free QuickJS executor probe, with no tool authority. Fails closed with `script_executor_unavailable`. */
export async function assertScriptExecutorAvailable(): Promise<void> {
  const { runScriptCell } = await import('./agent-runtime/script/cell.js');
  const { SCRIPT_MODEL_LIMITS } = await import('./agent-runtime/script/model.js');
  try {
    const result = await runScriptCell({ code: 'return true;', toolNames: [],
      limits: { ...SCRIPT_MODEL_LIMITS, timeoutMs: 5_000 },
      invoke: async () => { throw new Error('Script readiness check has no tool authority.'); } });
    if (result.status !== 'completed' || result.value !== true) throw new Error(result.error ?? result.status);
  } catch (error) {
    // The code lets a Host answer `unavailable` with the cause, not an internal incident.
    throw Object.assign(new Error(`Script executor unavailable: ${error instanceof Error ? error.message : String(error)}`, { cause: error }),
      { code: 'script_executor_unavailable' });
  }
}
