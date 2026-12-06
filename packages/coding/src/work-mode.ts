import { KODAX_TOOL_MODES, KODAX_WORK_MODES } from './types.js';
import type { KodaXOptions, KodaXToolMode, KodaXWorkMode } from './types.js';

type ModeOptions = Pick<KodaXOptions, 'workMode' | 'toolMode' | 'context'>;

function assertModeInputs(options: ModeOptions): void {
  if (options.workMode !== undefined && !KODAX_WORK_MODES.includes(options.workMode)) {
    throw new Error(`Unsupported work mode: ${String(options.workMode)}. Supported modes: ${KODAX_WORK_MODES.join(', ')}.`);
  }
  if (options.toolMode !== undefined && !KODAX_TOOL_MODES.includes(options.toolMode)) {
    throw new Error(`Unsupported tool mode: ${String(options.toolMode)}. Supported modes: ${KODAX_TOOL_MODES.join(', ')}.`);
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
  return options.toolMode ?? 'script';
}

/**
 * Normalize retired mode names from persisted sessions or recovery checkpoints:
 * - pre-split `workMode: 'script'` -> `{ workMode: 'coding', toolMode: 'script' }`
 * - pre-v0.8.0 `toolMode: 'code_mode_only' | 'code_mode'` -> `toolMode: 'script'`
 */
export function migrateLegacyWorkMode(workMode: unknown, toolMode?: unknown): {
  readonly workMode?: KodaXWorkMode; readonly toolMode?: KodaXToolMode;
} {
  if (workMode === 'script') return { workMode: 'coding', toolMode: 'script' };
  const normalizedToolMode: KodaXToolMode | undefined =
    toolMode === 'code_mode_only' || toolMode === 'code_mode' ? 'script'
    : typeof toolMode === 'string' && KODAX_TOOL_MODES.includes(toolMode) ? toolMode as KodaXToolMode
    : undefined;
  return {
    ...(typeof workMode === 'string' && KODAX_WORK_MODES.includes(workMode) ? { workMode: workMode as KodaXWorkMode } : {}),
    ...(normalizedToolMode !== undefined ? { toolMode: normalizedToolMode } : {}),
  };
}

/** Local admission check, with no tools, effects or model requests. Never changes the selected mode. */
export async function assertWorkModeAvailable(options: ModeOptions): Promise<void> {
  if (resolveToolMode(options) !== 'direct') await assertScriptExecutorAvailable();
}

/** The executor that already ran a cell in this process, so the same one is not re-proven. */
let provenExecutor: unknown;

/** Mode-free QuickJS executor probe, with no tool authority. Fails closed with `script_executor_unavailable`. */
export async function assertScriptExecutorAvailable(): Promise<void> {
  const { runScriptCell } = await import('./agent-runtime/script/cell.js');
  // One Run reaches this up to three times — the mode gate, the Host's pre-Run refusal and the
  // invocation itself — and a working WASM executor does not stop working mid-process. A failure
  // is never remembered: the next call must say why it is still broken.
  if (provenExecutor === runScriptCell) return;
  const { SCRIPT_MODEL_LIMITS } = await import('./agent-runtime/script/model.js');
  try {
    const result = await runScriptCell({ code: 'return true;', toolNames: [],
      limits: { ...SCRIPT_MODEL_LIMITS, timeoutMs: 5_000 },
      invoke: async () => { throw new Error('Script readiness check has no tool authority.'); } });
    if (result.status !== 'completed' || result.value !== true) throw new Error(result.error ?? result.status);
    provenExecutor = runScriptCell;
  } catch (error) {
    // The code lets a Host answer `unavailable` with the cause, not an internal incident.
    throw Object.assign(new Error(`Script executor unavailable: ${error instanceof Error ? error.message : String(error)}`, { cause: error }),
      { code: 'script_executor_unavailable' });
  }
}
