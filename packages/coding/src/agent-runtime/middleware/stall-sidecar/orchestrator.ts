/**
 * FEATURE_178 (v0.7.42) — runtime orchestrator wiring L1 detector → L2
 * sidecar → nudge injection.
 *
 * Building block consumed by `runner-driven.ts` (commit 4/4). Separated
 * from the runner so its lifecycle / state shape is unit-testable in
 * isolation.
 *
 * **Flow** (one tool call):
 *   1. `recordToolUse(call)` records the assistant tool_use into the
 *      detector (L1). On a stall signal, snapshots the recent transcript
 *      buffer and fires the sidecar invocation as a non-awaited Promise.
 *   2. The Promise resolves with a `SidecarVerdict`. If `isStuck=true`,
 *      the nudge text is stored in `pendingNudgeRef`.
 *   3. `consumePendingNudge(call)` is called by each tool call's
 *      `beforeTool` gate. If a nudge matches that call, it's returned as the
 *      block string — synthesizing the nudge as the tool_result text
 *      the model sees. The redundant tool dispatch is suppressed for
 *      that one call; unrelated calls continue. Existing progress boundaries
 *      invalidate queued and in-flight verdicts about preceding work.
 *   4. `recordToolResult(call, content)` records the tool_result into
 *      the transcript buffer so the next sidecar invocation has up-to-
 *      date evidence.
 *   5. `reset()` clears all state — called on compaction post-hook
 *      alongside detector reset.
 *
 * **One-cycle latency**: we let the FIRST repeated call run because
 * `recordToolUse` returns sync (no awaiting in `onToolCall`). The
 * sidecar verdict arrives later, for a matching call's `beforeTool` gate
 * to consume if repetition continues. Unrelated calls proceed normally;
 * an existing progress boundary expires the earlier inspection verdict.
 *
 * **Why not block in beforeTool**: blocking the first redundant tool
 * with an awaited sidecar call would add up to 5s to that call's
 * latency. With async fire-and-forget the cost is amortised — the
 * sidecar runs in parallel with the tool, and only a matching repeated
 * call sees the verdict-driven block.
 */

import type {
  KodaXMessage,
  KodaXToolDefinition,
  KodaXToolUseBlock,
} from '@kodax-ai/llm';
import type { KodaXBaseProvider } from '@kodax-ai/llm';

import {
  invokeStallSidecar,
  type SidecarVerdict,
} from './sidecar.js';
import {
  buildSidecarReportTool,
  buildSidecarSystemPrompt,
  buildSidecarUserMessage,
  isDefaultCodingToolSurface,
  resolveSidecarCandidateTools,
  type StallSidecarToolSpec,
} from './prompts.js';
import {
  matchesStallSignal,
  type StallDeterministicAction,
  type StallDetector,
  type StallSignal,
} from '../../../multi-instance/stall-detector.js';

import { STALL_CIRCUIT_BREAKER_WRAP_UP_INSTRUCTION } from '../../run-budget.js';

const CONSECUTIVE_INTERVENTION_END_RUN_THRESHOLD = 3;
const MAX_CONSECUTIVE_SIDECAR_TIMEOUTS = 2;

export interface StallIntervention {
  readonly text: string;
  readonly wrapUpRun?: { readonly reason: string; readonly instruction?: string };
}

/**
 * How many recent tool turns the orchestrator keeps for the sidecar
 * transcript. 8 turns = 16 messages (tool_use + tool_result pair per
 * turn). The F178 eval cases used 4-12 turns of history — 8 sits
 * comfortably in that range without bloating the sidecar prompt.
 */
export const TRANSCRIPT_WINDOW = 16;

export interface StallOrchestratorOptions {
  readonly detector: StallDetector;
  readonly provider: KodaXBaseProvider;
  /**
   * Specific model id on the provider. When omitted, the provider's
   * registered default model is used. FEATURE_187 Phase B threads this
   * through from `resolveStallSidecarProvider()` so `KODAX_STALL_MODEL`
   * env override takes effect at the underlying `provider.stream` call.
   */
  readonly model?: string;
  readonly systemPrompt: string;
  readonly reportTool: KodaXToolDefinition;
  /** Optional lazy accessor for live executable tools (names + sideEffect only). */
  readonly getAvailableTools?: () => readonly StallSidecarToolSpec[] | undefined;
  /** Sidecar timeout in ms. Default 5000. */
  readonly timeoutMs?: number;
  /**
   * Optional verdict callback for observability — fires every time a
   * sidecar verdict resolves (whether isStuck true or false). Used by
   * integration tests; production wiring uses this for FEATURE_187
   * Phase C opt-in stall log (`KODAX_STALL_LOG=1` gate inside the
   * factory's onVerdict wrapping). `elapsedMs` is wall-clock time from
   * sidecar invocation kickoff to verdict resolution — captured by the
   * orchestrator since the sidecar runs non-awaited from `recordToolUse`.
   */
  readonly onVerdict?: (
    signal: StallSignal,
    verdict: SidecarVerdict,
    elapsedMs: number,
  ) => void;
}

export interface StallOrchestrator {
  /**
   * Record a tool_use into the detector + transcript buffer. If the
   * detector fires a stall signal, kicks off the sidecar invocation
   * (non-awaited). Returns true when a stall signal was emitted (the
   * caller does not need to act on it — the orchestrator handles
   * verdict storage internally).
   */
  recordToolUse(call: { name: string; id: string; input: Record<string, unknown> }): boolean;

  /**
   * Record the tool_result string for a tool_use already passed to
   * `recordToolUse`. Enriches the sidecar transcript and updates L1
   * error/progress-boundary tracking.
   */
  recordToolResult(
    call: { id: string; name?: string; input?: Record<string, unknown> },
    content: string,
    isError?: boolean,
  ): void;

  /**
   * Record the settled outcome of an isolated entry tool (e.g. `script_exec`)
   * without adding it to the leaf ring buffer or invoking L2 sidecar.
   */
  recordIsolatedToolOutcome(
    call: { name: string; input?: Record<string, unknown> },
    isError?: boolean,
  ): void;

  /**
   * Consume a pending nudge text (backward-compatible helper).
   */
  consumePendingNudge(call: { name: string; input: Record<string, unknown> }): string | undefined;

  /**
   * Consume a pending intervention (L2 nudge or L1 deterministic block)
   * with escalation to `wrapUpRun` after repeated interventions without progress.
   */
  consumePendingIntervention(
    call: { id?: string; name: string; input: Record<string, unknown> },
  ): StallIntervention | undefined;

  /**
   * Drop all state. Called on compaction post-hook alongside
   * detector.reset() and readFileStateCache.clear().
   */
  reset(): void;

  /** Diagnostic / test accessor. */
  readonly debug: {
    readonly transcriptSize: () => number;
    readonly hasPendingNudge: () => boolean;
    readonly pendingSidecarPromises: () => readonly Promise<unknown>[];
  };
}

function buildDeterministicNudge(
  signal: Extract<StallSignal, { kind: 'stall' }>,
): string {
  if (signal.stallReason === 'consecutive_errors') {
    return `Tool "${signal.toolName}" has failed ${signal.occurrenceCount} times in a row without making progress. Stop repeating failing ${signal.toolName} calls; conclude with your final answer if you already have sufficient evidence, change strategy, or report the blocker clearly.`;
  }
  if (signal.stallReason === 'cycle') {
    return `Detected a repeated alternating tool-call cycle (${signal.occurrenceCount} rounds) without substantive progress. Stop cycling the same calls; conclude with your final answer if you already have sufficient evidence, take a concrete different action, or summarize what is blocked.`;
  }
  return `Detected ${signal.occurrenceCount} identical calls to "${signal.toolName}" without substantive progress. Do not repeat the same call again; conclude with your final answer if you already have sufficient evidence, change approach, or report the blocker.`;
}

function buildInvalidToolFallbackNudge(
  signal: Extract<StallSignal, { kind: 'stall' }>,
): string {
  return `Stop repeating "${signal.toolName}" without new progress. Either conclude directly with your final answer from the evidence already gathered, use a different available tool, or state the concrete blocker.`;
}

export function createStallOrchestrator(
  options: StallOrchestratorOptions,
): StallOrchestrator {
  const transcript: KodaXMessage[] = [];
  let pendingNudge:
    | {
        readonly text: string;
        readonly signal: Extract<StallSignal, { kind: 'stall' }>;
        readonly deterministicAction?: StallDeterministicAction;
      }
    | undefined;
  let generation = 0;
  let progressGeneration = 0;
  let consecutiveInterventions = 0;
  let interventionCountedInBatch = false;
  let batchInterventionNudge: typeof pendingNudge;
  let consecutiveTimeouts = 0;
  let sidecarPausedForTimeouts = false;
  let inFlightSignal: Extract<StallSignal, { kind: 'stall' }> | undefined;
  const activeBatchCallIds = new Set<string>();
  const stallBlockedCallIds = new Set<string>();
  const pendingPromises: Promise<unknown>[] = [];

  function pushTranscript(message: KodaXMessage): void {
    transcript.push(message);
    if (transcript.length > TRANSCRIPT_WINDOW) {
      transcript.splice(0, transcript.length - TRANSCRIPT_WINDOW);
    }
  }

  function snapshotTranscript(): readonly KodaXMessage[] {
    return transcript.map((m) => ({ ...m }));
  }

  function armDeterministic(signal: Extract<StallSignal, { kind: 'stall' }>): void {
    if (!signal.deterministicAction) return;
    pendingNudge = {
      text: buildDeterministicNudge(signal),
      signal,
      deterministicAction: signal.deterministicAction,
    };
  }

  function consumeInternal(
    call: { id?: string; name: string; input: Record<string, unknown> },
  ): StallIntervention | undefined {
    const activeNudge =
      (pendingNudge && matchesStallSignal(pendingNudge.signal, call.name, call.input) ? pendingNudge : undefined)
      ?? (call.id !== undefined
        && activeBatchCallIds.has(call.id)
        && batchInterventionNudge
        && matchesStallSignal(batchInterventionNudge.signal, call.name, call.input)
        ? batchInterventionNudge
        : undefined);
    if (!activeNudge) {
      return undefined;
    }
    const nudge = activeNudge;
    if (pendingNudge === nudge) pendingNudge = undefined;
    if (nudge.deterministicAction !== undefined && activeBatchCallIds.size > 0) {
      batchInterventionNudge = nudge;
    }
    // Blocked calls never execute: retract them from the L1 window so they do
    // not double-count into exact_repeat or consecutive_errors.
    if (call.id) {
      options.detector.retractToolUse(call.id);
      stallBlockedCallIds.add(call.id);
    }
    if (!interventionCountedInBatch) {
      consecutiveInterventions += 1;
      interventionCountedInBatch = true;
    }
    const shouldWrapUp =
      nudge.deterministicAction === 'end_run'
      || consecutiveInterventions >= CONSECUTIVE_INTERVENTION_END_RUN_THRESHOLD;
    return {
      text: nudge.text,
      ...(shouldWrapUp
        ? {
            wrapUpRun: {
              reason: 'stall_circuit_breaker',
              instruction: STALL_CIRCUIT_BREAKER_WRAP_UP_INSTRUCTION,
            },
          }
        : {}),
    };
  }

  return {
    recordToolUse(call) {
      if (call.id) activeBatchCallIds.add(call.id);
      // Reuse the detector's progress boundaries. Planning alone does not
      // discard an inspection warning, but an actual repair must not receive
      // a delayed verdict about inspection that preceded it.
      if (options.detector.isProgressBoundary(call.name, call.input)) {
        if (pendingNudge && !matchesStallSignal(pendingNudge.signal, call.name, call.input)) pendingNudge = undefined;
        if (inFlightSignal && !matchesStallSignal(inFlightSignal, call.name, call.input)) progressGeneration++;
      }
      const useBlock: KodaXToolUseBlock = {
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.input,
      };
      pushTranscript({ role: 'assistant', content: [useBlock] });

      const signal = options.detector.recordToolUse(call.name, call.input, false, call.id);
      if (signal.kind !== 'stall') return false;
      if (signal.deterministicAction) {
        armDeterministic(signal);
        return true;
      }
      if (sidecarPausedForTimeouts) {
        if (signal.stallReason === 'consecutive_errors') {
          armDeterministic({ ...signal, deterministicAction: 'block' });
        }
        return true;
      }
      if (inFlightSignal) return true;

      const snapshot = snapshotTranscript();
      const availableTools = options.getAvailableTools?.();
      const useDynamicSurface = availableTools !== undefined && !isDefaultCodingToolSurface(availableTools);
      const effectiveSystemPrompt = availableTools !== undefined
        ? buildSidecarSystemPrompt(availableTools)
        : options.systemPrompt;
      const effectiveReportTool = availableTools !== undefined
        ? buildSidecarReportTool(availableTools)
        : options.reportTool;
      const allowedSuggestedTools = availableTools !== undefined
        ? resolveSidecarCandidateTools(availableTools)
        : undefined;
      const userMessage = buildSidecarUserMessage({
        signalEnvelope: signal.envelope,
        recentMessages: snapshot,
        ...(availableTools !== undefined ? { availableTools } : {}),
      });

      const sidecarStartedAt = Date.now();
      const signalGeneration = generation;
      const signalProgressGeneration = progressGeneration;
      inFlightSignal = signal;
      const promise = invokeStallSidecar({
        provider: options.provider,
        model: options.model,
        userMessage,
        systemPrompt: effectiveSystemPrompt,
        reportTool: effectiveReportTool,
        timeoutMs: options.timeoutMs,
        ...(allowedSuggestedTools !== undefined ? { allowedSuggestedTools } : {}),
        allowEmptySuggestedTool: useDynamicSurface,
      })
        .then((verdict) => {
          if (signalGeneration !== generation) return;
          const elapsedMs = Date.now() - sidecarStartedAt;
          options.onVerdict?.(signal, verdict, elapsedMs);
          if (verdict.trace === 'timeout') {
            consecutiveTimeouts += 1;
            if (consecutiveTimeouts >= MAX_CONSECUTIVE_SIDECAR_TIMEOUTS) {
              sidecarPausedForTimeouts = true;
              if (
                signal.stallReason === 'consecutive_errors'
                && signalProgressGeneration === progressGeneration
                && !pendingNudge
              ) {
                armDeterministic({ ...signal, deterministicAction: 'block' });
              }
            }
            return;
          }
          consecutiveTimeouts = 0;
          if (
            verdict.isStuck
            && verdict.nudge
            && signalProgressGeneration === progressGeneration
            && !pendingNudge?.deterministicAction
          ) {
            // Hallucination firewall: never forward a sidecar nudge that recommended
            // a tool outside the live session's allowed tool set.
            const safeNudge = verdict.trace === 'invalid_suggested_tool'
              ? buildInvalidToolFallbackNudge(signal)
              : verdict.nudge;
            pendingNudge = { text: safeNudge, signal };
          }
        })
        .catch(() => {
          // invokeStallSidecar already swallows all errors and returns
          // safe-default verdicts. Defensive belt-and-suspenders catch
          // here in case the contract ever changes.
        })
        .finally(() => {
          if (signalGeneration === generation) inFlightSignal = undefined;
        });
      pendingPromises.push(promise);
      return true;
    },

    recordToolResult(call, content, isError = false) {
      if (call.id) activeBatchCallIds.delete(call.id);
      if (activeBatchCallIds.size === 0) {
        interventionCountedInBatch = false;
        batchInterventionNudge = undefined;
      }
      pushTranscript({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: call.id,
            content,
            ...(isError ? { is_error: true } : {}),
          },
        ],
      });
      // Calls blocked by stall-check never ran; skip L1 error/boundary accounting
      // so self-blocks cannot trigger consecutive_errors escalation.
      if (stallBlockedCallIds.delete(call.id)) {
        return;
      }
      const resultSignal = options.detector.recordToolResult(call.id, isError);
      if (resultSignal.kind === 'stall' && resultSignal.deterministicAction) {
        armDeterministic(resultSignal);
        return;
      }
      if (!isError && call.name !== undefined && options.detector.isProgressBoundary(call.name, call.input ?? {})) {
        consecutiveInterventions = 0;
      }
    },

    recordIsolatedToolOutcome(call, isError = false) {
      interventionCountedInBatch = false;
      const outcomeSignal = options.detector.recordIsolatedToolOutcome(
        call.name,
        call.input ?? {},
        isError,
      );
      if (outcomeSignal.kind === 'stall' && outcomeSignal.deterministicAction) {
        armDeterministic(outcomeSignal);
        return;
      }
      if (!isError) {
        if (pendingNudge && pendingNudge.signal.toolName === call.name) {
          pendingNudge = undefined;
        }
        consecutiveInterventions = 0;
      }
    },

    consumePendingNudge(call) {
      return consumeInternal(call)?.text;
    },

    consumePendingIntervention(call) {
      return consumeInternal(call);
    },

    reset() {
      transcript.length = 0;
      pendingNudge = undefined;
      generation += 1;
      progressGeneration = 0;
      consecutiveInterventions = 0;
      interventionCountedInBatch = false;
      batchInterventionNudge = undefined;
      consecutiveTimeouts = 0;
      sidecarPausedForTimeouts = false;
      inFlightSignal = undefined;
      activeBatchCallIds.clear();
      stallBlockedCallIds.clear();
    },

    debug: {
      transcriptSize: () => transcript.length,
      hasPendingNudge: () => pendingNudge !== undefined,
      pendingSidecarPromises: () => [...pendingPromises],
    },
  };
}
