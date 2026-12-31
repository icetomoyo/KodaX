

import type { KodaXBaseProvider } from '@kodax-ai/llm';
import type { RunnerToolObserver } from '@kodax-ai/agent';

import {
  createStallOrchestrator,
  type StallOrchestrator,
} from './orchestrator.js';
import type { SidecarVerdict } from './sidecar.js';
import type {
  StallDetector,
  StallSignal,
} from '../../../multi-instance/stall-detector.js';
import {
  REPORT_TOOL,
  SIDECAR_SYSTEM_PROMPT,
  STALL_NUDGE_FRAME,
  type StallSidecarToolSpec,
} from './prompts.js';

export interface CreateStallSidecarToolObserverOptions {
  /** Provider used for the L2 sidecar LLM call. Production wiring
   *  (`runner-driven.ts`) resolves this via `resolveStallSidecarProvider`
   *  — default inherit-main with `KODAX_STALL_PROVIDER` +
   *  `KODAX_STALL_MODEL` env override. Tests can pass a fake provider
   *  directly. */
  readonly provider: KodaXBaseProvider;
  /** Specific model id on the provider. When omitted, provider's
   *  registered default model is used. */
  readonly model?: string;
  /** L1 rule-based detector (lives in `multi-instance/stall-detector.ts`
   *  — not moved into this directory because its killswitch
   *  (`KODAX_STALL_DETECT=0`) is detector-scoped, not sidecar-scoped). */
  readonly detector: StallDetector;
  /** Observability sink — fires every time a sidecar verdict resolves
   *  (whether isStuck true or false). Phase C wires the env-gated
   *  `stallSidecarFired` ObserverBridge call through this. `elapsedMs`
   *  is wall-clock from sidecar invocation kickoff to verdict
   *  resolution; captured by the orchestrator (non-awaited path). */
  readonly onVerdict?: (
    signal: StallSignal,
    verdict: SidecarVerdict,
    elapsedMs: number,
  ) => void;
  /** Sidecar timeout in ms. Default 5000 (F178 eval baseline). */
  readonly timeoutMs?: number;
  /** Optional lazy accessor for live executable tools (names + sideEffect only). */
  readonly getAvailableTools?: () => readonly StallSidecarToolSpec[] | undefined;
}

/**
 * Returned by `createStallSidecarToolObserver`. `observer` slots into
 * any agent-layer `RunnerToolObserver` consumer; `reset` is called by
 * the coding layer on compaction post-hook (the one lifecycle event
 * the agent layer does not expose through the observer interface).
 */
export interface StallSidecarHandle {
  readonly observer: RunnerToolObserver;
  /**
   * Dedicated observer for `script_exec` itself: tracks consecutive cell
   * failures and consumes `script_exec` interventions without double-counting
   * leaf tool calls executed inside the cell.
   */
  readonly scriptEntryObserver: RunnerToolObserver;
  readonly reset: () => void;
}

/**
 * Build a `RunnerToolObserver` that runs the FEATURE_178 stall sidecar.
 * Phase D's `composeToolObservers` helper will let callers chain this
 * before their permission / extension observers without manual inlining;
 * in Phase A the coding layer composes by hand.
 */
export function createStallSidecarToolObserver(
  options: CreateStallSidecarToolObserverOptions,
): StallSidecarHandle {
  const orchestrator: StallOrchestrator = createStallOrchestrator({
    detector: options.detector,
    provider: options.provider,
    model: options.model,
    systemPrompt: SIDECAR_SYSTEM_PROMPT,
    reportTool: REPORT_TOOL,
    getAvailableTools: options.getAvailableTools,
    timeoutMs: options.timeoutMs,
    onVerdict: options.onVerdict,
  });

  const beforeToolGate: NonNullable<RunnerToolObserver['beforeTool']> = async (call) => {
    const intervention = orchestrator.consumePendingIntervention(call);
    if (intervention !== undefined) {
      const message = `${STALL_NUDGE_FRAME}\n${intervention.text}`;
      return intervention.wrapUpRun !== undefined
        ? { block: message, wrapUpRun: intervention.wrapUpRun }
        : message;
    }
    return true;
  };

  const observer: RunnerToolObserver = {
    beforeTool: beforeToolGate,
    onToolCall: (call) => {
      orchestrator.recordToolUse(call);
    },
    onToolResult: (call, result) => {
      const content =
        typeof result.content === 'string'
          ? result.content
          : result.content.map(item => (item.type === 'text' ? item.text : '[image]')).join('\n');
      orchestrator.recordToolResult(
        { id: call.id, name: call.name, input: call.input },
        content,
        result.isError === true,
      );
    },
  };

  const scriptEntryObserver: RunnerToolObserver = {
    beforeTool: beforeToolGate,
    onToolResult: (call, result) => {
      // Do not double-count cells that closed early due to an inner wrap-up stop
      // or cells whose only error was a stall-check block inside the cell.
      if (result.wrapUpRun !== undefined || result.metadata?.closedForWrapUp === true) {
        return;
      }
      orchestrator.recordIsolatedToolOutcome(
        { name: call.name, input: call.input },
        result.isError === true,
      );
    },
  };

  return {
    observer,
    scriptEntryObserver,
    reset: () => orchestrator.reset(),
  };
}

// Minimal public surface — the factory + its option/return types only.
// `SidecarVerdict` is re-exported because the `onVerdict` callback in
// `CreateStallSidecarToolObserverOptions` references it, so any caller
// supplying a typed callback needs the shape. Everything else (raw
// `invokeStallSidecar`, `createStallOrchestrator`, prompt assets,
// `TRANSCRIPT_WINDOW`, `ALLOWED_SUGGESTED_TOOLS`, `StallOrchestrator*`
// types, `StallSidecarOptions`, `SidecarVerdictTrace`) is intentionally
// NOT re-exported — those are implementation details whose invariants
// can only be safely honoured through this factory. Tests + future
// phase wiring import them via direct `./sidecar.js` / `./prompts.js`
// subpaths when truly needed.
export type { SidecarVerdict } from './sidecar.js';
export type { StallSidecarToolSpec } from './prompts.js';
