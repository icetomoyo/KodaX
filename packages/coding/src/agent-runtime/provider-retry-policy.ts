/**
 * Provider retry / recovery substrate — CAP-031 + CAP-065 + CAP-069 + CAP-070
 *
 * Capability inventory:
 *   - docs/features/v0.7.29-capability-inventory.md#cap-031-transient-provider-retry-description
 *   - docs/features/v0.7.29-capability-inventory.md#cap-065-resilience-config--recovery-coordinator-construction
 *   - docs/features/v0.7.29-capability-inventory.md#cap-069-recovery-pipeline-classify--decide
 *   - docs/features/v0.7.29-capability-inventory.md#cap-070-abort-error-translation
 *
 * Class 1 (substrate). Four pieces of the per-stream retry pipeline:
 *
 *   - `describeTransientProviderRetry` (CAP-031, P2): error → human label
 *     for the retry banner (REPL + runner-driven both consume).
 *
 *   - `buildResilienceSession` (CAP-065, P3.2e): create the per-turn
 *     `ResilienceConfig` + `ProviderRecoveryCoordinator` pair. The
 *     coordinator is constructed fresh per turn so single-shot latches
 *     (e.g., sanitize-thinking-and-retry) reset cleanly. The tracker is
 *     supplied externally so it shares ownership with
 *     `BoundaryTrackerSession` (CAP-068).
 *
 *   - `translateAbortError` (CAP-070, P3.2e): if the caught error is
 *     an AbortError that was caused by the retry-timer abort (NOT by
 *     the caller's abortSignal), rewrite it into a transient
 *     `KodaXNetworkError` so the recovery pipeline treats it as a
 *     stalled-stream rather than a clean cancel. Async (dynamic import
 *     of `@kodax-ai/llm/errors`).
 *
 *   - `runRecoveryPipeline` (CAP-069, P3.2e): single per-attempt
 *     decision pass — classifyResilienceError → telemetryClassify →
 *     decideRecoveryAction → telemetryDecision → emit
 *     onProviderRecovery + (conditional) onRetry. Returns the decision
 *     so the caller branches on `decision.action` /
 *     `decision.shouldUseNonStreaming`.
 */

import type { KodaXBaseProvider } from '@kodax-ai/llm';
import type { KodaXEvents } from '../types.js';
import { RunawayStreamError } from './stream-handler-wiring.js';
import {
  classifyResilienceError,
  resolveResilienceConfig,
  ProviderRecoveryCoordinator,
  type ProviderResilienceConfig,
  type RecoveryDecision,
  type ResilienceClassification,
} from '../resilience/index.js';
import { telemetryClassify, telemetryDecision } from '../resilience/telemetry.js';
import type { StableBoundaryTracker } from '../resilience/stable-boundary.js';
import {
  providerResilienceConfigFromTimeouts,
  type KodaXTimeoutConfig,
} from '../timeouts.js';

// ── CAP-031 ──────────────────────────────────────────────────────────────

export function describeTransientProviderRetry(error: Error): string {
  const message = error.message.toLowerCase();
  if (error.name === 'StreamIncompleteError' || message.includes('stream incomplete')) {
    return 'Stream interrupted before completion';
  }
  if (message.includes('stream stalled') || message.includes('delayed response') || message.includes('60s idle')) {
    return 'Stream stalled';
  }
  if (message.includes('hard timeout') || message.includes('10 minutes')) {
    return 'Provider response timed out';
  }
  if (
    message.includes('socket hang up')
    || message.includes('connection error')
    || message.includes('econnrefused')
    || message.includes('enotfound')
    || message.includes('fetch failed')
    || message.includes('network')
  ) {
    return 'Provider connection error';
  }
  if (message.includes('timed out') || message.includes('timeout') || message.includes('etimedout')) {
    return 'Provider request timed out';
  }
  if (message.includes('aborted')) {
    return 'Provider stream aborted';
  }
  return 'Transient provider error';
}

// ── CAP-065 ──────────────────────────────────────────────────────────────

export interface ResilienceSession {
  readonly resilienceCfg: Required<ProviderResilienceConfig>;
  readonly recoveryCoordinator: ProviderRecoveryCoordinator;
}

/**
 * Build the per-turn resilience session: resolve the
 * `ProviderResilienceConfig` for the current provider and construct a
 * fresh `ProviderRecoveryCoordinator` bound to the supplied tracker.
 *
 * The coordinator's single-shot latches (e.g.,
 * `sanitize-thinking-and-retry`) reset cleanly because each turn
 * builds a new session. Sharing the tracker with `BoundaryTrackerSession`
 * (CAP-068) is mandatory — `decideRecoveryAction` reads the same
 * tracker that stream-handler-wiring marks via `markX`, so passing a
 * different instance silently corrupts failure-stage classification.
 */
export function buildResilienceSession(
  providerName: string,
  streamProvider: KodaXBaseProvider,
  tracker: StableBoundaryTracker,
  timeouts?: KodaXTimeoutConfig,
): ResilienceSession {
  const providerRequestTimeoutMs = streamProvider.getRequestTimeoutMs?.();
  const explicitTimeouts = providerResilienceConfigFromTimeouts(timeouts);
  const effectiveTimeouts =
    providerRequestTimeoutMs !== undefined || explicitTimeouts !== undefined
      ? {
          ...(providerRequestTimeoutMs !== undefined ? { requestTimeoutMs: providerRequestTimeoutMs } : {}),
          ...(explicitTimeouts ?? {}),
        }
      : undefined;
  const resilienceCfg = resolveResilienceConfig(
    providerName,
    effectiveTimeouts,
  );
  const recoveryCoordinator = new ProviderRecoveryCoordinator(tracker, {
    ...resilienceCfg,
    enableNonStreamingFallback:
      resilienceCfg.enableNonStreamingFallback && streamProvider.supportsNonStreamingFallback(),
  });
  return { resilienceCfg, recoveryCoordinator };
}

// ── CAP-070 ──────────────────────────────────────────────────────────────

/**
 * Translate an `AbortError` caused by the retry timer (NOT by the
 * caller's abort signal) into a transient `KodaXNetworkError`. This
 * routes the recovery pipeline through the normal "stalled stream"
 * path rather than treating it as a clean user-cancel.
 *
 * If the error is not an AbortError, or if the caller's abort signal
 * fired (i.e. the user pressed Ctrl+C), the original error is returned
 * unchanged so the catch path can distinguish user-cancel from
 * timer-driven aborts.
 *
 * Async because `KodaXNetworkError` is loaded via dynamic import to
 * avoid pulling the full `@kodax-ai/llm` provider surface into the agent
 * substrate eagerly.
 */
export async function translateAbortError(
  error: Error,
  retryTimeoutController: AbortController,
  callerAbortSignal: AbortSignal | undefined,
): Promise<Error> {
  if (
    error.name === 'AbortError'
    && retryTimeoutController.signal.aborted
    && !callerAbortSignal?.aborted
  ) {
    if (retryTimeoutController.signal.reason instanceof RunawayStreamError) {
      return retryTimeoutController.signal.reason;
    }
    const reason = (retryTimeoutController.signal.reason as Error | undefined)?.message ?? 'Stream stalled';
    const { KodaXNetworkError } = await import('@kodax-ai/llm/errors');
    return new KodaXNetworkError(reason, true);
  }
  return error;
}

export interface PhysicalAttemptBudget {
  readonly limit: number | undefined;
  readonly bounded: boolean;
  readonly used: number;
  canConsume(): boolean;
  consume(): number;
  remaining(): number;
  exhausted(): boolean;
  reset(): void;
}

/**
 * Monotonic per-logical-generation physical request counter.
 * Never decrements on L1/empty/sanitize retries and survives overflow re-entry
 * until the logical generation actually completes.
 */
export function createPhysicalAttemptBudget(limit?: number): PhysicalAttemptBudget {
  const normalized = typeof limit === 'number' && Number.isInteger(limit) && limit >= 1
    ? limit : undefined;
  let used = 0;
  return {
    limit: normalized,
    bounded: normalized !== undefined,
    get used() { return used; },
    canConsume() { return normalized === undefined || used < normalized; },
    consume() { used += 1; return used; },
    remaining() { return normalized === undefined ? Infinity : Math.max(0, normalized - used); },
    exhausted() { return normalized !== undefined && used >= normalized; },
    reset() { used = 0; },
  };
}

export function extractProviderHttpStatus(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const meta = 'metadata' in error && error.metadata !== null && typeof error.metadata === 'object'
    ? (error.metadata as { readonly httpStatus?: unknown }) : undefined;
  if (typeof meta?.httpStatus === 'number' && Number.isInteger(meta.httpStatus)) return meta.httpStatus;
  if ('status' in error && typeof error.status === 'number' && Number.isInteger(error.status)) return error.status;
  return undefined;
}

/**
 * Applies the physical attempt budget BEFORE emitting recovery events so an
 * exhausted budget never publishes a retry countdown that will not execute,
 * and reported `attempt < maxAttempts` stays exact across mixed recovery paths.
 */
export function applyPhysicalBudgetToRecoveryDecision(input: {
  readonly decision: RecoveryDecision;
  readonly errorAttempt: number;
  readonly policyMaxRetries: number;
  readonly physicalBudget?: PhysicalAttemptBudget;
}): {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly exhaustedByBudget: boolean;
} {
  const { decision, errorAttempt, policyMaxRetries, physicalBudget } = input;
  if (!physicalBudget?.bounded) {
    return { attempt: errorAttempt, maxAttempts: policyMaxRetries, exhaustedByBudget: false };
  }
  const budgetRemaining = physicalBudget.remaining();
  if (budgetRemaining <= 0) {
    decision.action = 'manual_continue';
    decision.shouldUseNonStreaming = false;
    decision.delayMs = 0;
    return { attempt: physicalBudget.used, maxAttempts: physicalBudget.limit!, exhaustedByBudget: true };
  }
  if (decision.action === 'manual_continue') {
    return { attempt: physicalBudget.used, maxAttempts: physicalBudget.limit!, exhaustedByBudget: false };
  }
  const policyRemaining = decision.action === 'sanitize_thinking_and_retry'
    ? 1
    : Math.max(0, policyMaxRetries - errorAttempt);
  const effectiveRemaining = Math.min(policyRemaining, budgetRemaining);
  if (effectiveRemaining <= 0) {
    decision.action = 'manual_continue';
    decision.shouldUseNonStreaming = false;
    decision.delayMs = 0;
    return { attempt: physicalBudget.used, maxAttempts: physicalBudget.limit!, exhaustedByBudget: true };
  }
  return {
    attempt: physicalBudget.used,
    maxAttempts: physicalBudget.used + effectiveRemaining,
    exhaustedByBudget: false,
  };
}

// ── CAP-069 ──────────────────────────────────────────────────────────────

export interface RecoveryPipelineInput {
  readonly error: Error;
  readonly failureStage: ReturnType<StableBoundaryTracker['inferFailureStage']>;
  readonly attempt: number;
  readonly events: KodaXEvents;
  readonly resilienceCfg: Required<ProviderResilienceConfig>;
  readonly recoveryCoordinator: ProviderRecoveryCoordinator;
  readonly physicalBudget?: PhysicalAttemptBudget;
}

export interface RecoveryPipelineResult {
  readonly classified: ResilienceClassification;
  readonly decision: RecoveryDecision;
}

/**
 * Per-attempt recovery decision pass. Runs the 4-step pipeline:
 *
 *   1. `classifyResilienceError(error, failureStage)` →
 *      `telemetryClassify`
 *   2. `recoveryCoordinator.decideRecoveryAction(...)` →
 *      `telemetryDecision`
 *   3. Emit `events.onProviderRecovery` (always, when defined)
 *   4. Emit `events.onRetry` ONLY when there is no
 *      `onProviderRecovery` listener AND the decision is not
 *      `manual_continue` (the legacy fallback banner — `onProviderRecovery`
 *      supersedes it for hosts that handle the richer event)
 *
 * Returns the classified error + decision so the caller can branch on
 * `decision.action` / `decision.shouldUseNonStreaming` /
 * `decision.delayMs`.
 */
export function runRecoveryPipeline(
  input: RecoveryPipelineInput,
): RecoveryPipelineResult {
  const classified = classifyResilienceError(input.error, input.failureStage);
  telemetryClassify(input.error, classified);
  const decision = input.recoveryCoordinator.decideRecoveryAction(
    input.error,
    classified,
    input.attempt,
  );
  const budget = applyPhysicalBudgetToRecoveryDecision({
    decision,
    errorAttempt: input.attempt,
    policyMaxRetries: input.resilienceCfg.maxRetries,
    physicalBudget: input.physicalBudget,
  });
  telemetryDecision(decision, budget.attempt);

  const httpStatus = extractProviderHttpStatus(input.error);
  input.events.onProviderRecovery?.({
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    stage: decision.failureStage,
    errorClass: decision.reasonCode,
    attempt: budget.attempt,
    maxAttempts: budget.maxAttempts,
    delayMs: decision.delayMs,
    recoveryAction: decision.action,
    ladderStep: decision.ladderStep,
    fallbackUsed: decision.shouldUseNonStreaming,
    serverRetryAfterMs: decision.serverRetryAfterMs,
  });

  if (!input.events.onProviderRecovery && decision.action !== 'manual_continue') {
    input.events.onRetry?.(
      `${describeTransientProviderRetry(input.error)} · retry ${budget.attempt}/${budget.maxAttempts} in ${Math.round(decision.delayMs / 1000)}s`,
      budget.attempt,
      budget.maxAttempts,
    );
  }

  return { classified, decision };
}
