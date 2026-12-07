/**
 * Stream-handler wiring — CAP-067
 *
 * Capability inventory: docs/features/v0.7.29-capability-inventory.md#cap-067-stream-handler-wiring
 *
 * Class 1 (substrate). Assembles the 6-handler callback bag passed to
 * `streamProvider.stream(...)`. Each handler fans out to three sinks:
 *
 *   1. `streamTimers.resetIdleTimer()` (or `clearIdleTimer()` for the
 *      heartbeat-pause path) — keeps the idle watchdog alive while
 *      data is flowing
 *   2. `boundaryTracker` — marks the corresponding event class for
 *      stable-boundary failure-stage inference (CAP-068 territory)
 *   3. Extension event bus (`emitActiveExtensionEvent`) + consumer
 *      events (`events.onXyz?.()`)
 *
 * The fan-out order is load-bearing for two reasons:
 *
 *   - `resetIdleTimer` MUST run before anything that could throw or
 *     suspend (extension events are async and dispatched via `void`,
 *     but the `events.onXyz` hook may run synchronously and block).
 *     Keeping the timer reset first guarantees the watchdog is always
 *     refreshed on any inbound delta.
 *
 *   - `boundaryTracker.markX` is invoked synchronously before the
 *     extension event dispatch so the tracker's "first event seen"
 *     state is consistent with what observers downstream see. Failure
 *     stage inference (`inferFailureStage`) relies on which mark*
 *     methods fired before the stream fault.
 *
 * `onHeartbeat` is the one handler that does NOT call `resetIdleTimer`
 * unconditionally: when `pause: true`, it calls `clearIdleTimer()`
 * instead. The semantic is "between content blocks the server may be
 * silent while generating the next block; clear idle (the hard timeout
 * still guards) but DO NOT restart it because the silence is expected."
 *
 * Migration history: extracted from `agent.ts:852-893` —
 * pre-FEATURE_100 baseline — during FEATURE_100 P3.2c.
 */

import type { KodaXEvents } from '../types.js';
import { KodaXError, type KodaXProviderStreamOptions } from '@kodax-ai/llm';
import type { StableBoundaryTracker } from '../resilience/stable-boundary.js';
import type { ExtensionEventMap } from '../extensions/types.js';
import type { StreamTimers } from './stream-timers.js';
import { emitProviderRateLimit } from './event-emitter.js';
import { recordRejectedEffort } from '@kodax-ai/agent';

export const RUNAWAY_STREAM_MIN_CHARS = 16_384;
const RUNAWAY_WINDOW_CHARS = 4_096;
const RUNAWAY_PERIOD_WINDOW_CHARS = 2_048;
const RUNAWAY_MAX_PERIOD = 512;
const RUNAWAY_CHUNK_SIZE = 64;
const RUNAWAY_MAX_DISTINCT_CHUNKS = 4;
const RUNAWAY_CHECK_STRIDE = 512;

export class RunawayStreamError extends KodaXError {
  constructor(
    public readonly channel: 'text' | 'thinking' | 'tool_input',
    public readonly streamedChars: number,
  ) {
    super(
      `Aborted runaway repetitive ${channel} stream after ${streamedChars} characters.`,
      'RUNAWAY_STREAM',
    );
    this.name = 'RunawayStreamError';
  }
}

function isDegenerateRepetition(tail: string): boolean {
  if (tail.length >= RUNAWAY_PERIOD_WINDOW_CHARS) {
    const periodSlice = tail.slice(tail.length - RUNAWAY_PERIOD_WINDOW_CHARS);
    for (let period = 1; period <= RUNAWAY_MAX_PERIOD; period += 1) {
      if (periodSlice.slice(0, periodSlice.length - period) === periodSlice.slice(period)) {
        return true;
      }
    }
  }
  if (tail.length >= RUNAWAY_WINDOW_CHARS) {
    const chunkSlice = tail.slice(tail.length - RUNAWAY_WINDOW_CHARS);
    const seen = new Set<string>();
    for (let i = 0; i + RUNAWAY_CHUNK_SIZE <= chunkSlice.length; i += RUNAWAY_CHUNK_SIZE) {
      seen.add(chunkSlice.slice(i, i + RUNAWAY_CHUNK_SIZE));
      if (seen.size > RUNAWAY_MAX_DISTINCT_CHUNKS) return false;
    }
    return seen.size <= RUNAWAY_MAX_DISTINCT_CHUNKS;
  }
  return false;
}

export interface RunawayStreamWatch {
  observe(channel: 'text' | 'thinking' | 'tool_input', delta: string): RunawayStreamError | undefined;
}

export function createRunawayStreamWatch(
  minChars: number = RUNAWAY_STREAM_MIN_CHARS,
): RunawayStreamWatch {
  const state = {
    text: { total: 0, sinceCheck: 0, tail: '' },
    thinking: { total: 0, sinceCheck: 0, tail: '' },
    tool_input: { total: 0, sinceCheck: 0, tail: '' },
  };
  let tripped: RunawayStreamError | undefined;

  return {
    observe(channel, delta) {
      if (tripped) return tripped;
      if (delta.length === 0) return undefined;
      const bucket = state[channel];
      bucket.total += delta.length;
      bucket.sinceCheck += delta.length;
      const combined = bucket.tail + delta;
      bucket.tail = combined.length > RUNAWAY_WINDOW_CHARS
        ? combined.slice(combined.length - RUNAWAY_WINDOW_CHARS)
        : combined;
      if (bucket.total < minChars || bucket.sinceCheck < RUNAWAY_CHECK_STRIDE) {
        return undefined;
      }
      bucket.sinceCheck = 0;
      if (isDegenerateRepetition(bucket.tail)) {
        tripped = new RunawayStreamError(channel, bucket.total);
        return tripped;
      }
      return undefined;
    },
  };
}

/** Generic extension-event emitter signature shared with `runtime.emitEvent` etc. */
export type ExtensionEventEmitter = <TEvent extends keyof ExtensionEventMap>(
  event: TEvent,
  payload: ExtensionEventMap[TEvent],
) => Promise<void>;

export interface StreamHandlerWiringInput {
  readonly configHome?: string;
  readonly events: KodaXEvents;
  readonly boundaryTracker: StableBoundaryTracker;
  readonly streamTimers: StreamTimers;
  readonly emitActiveExtensionEvent: ExtensionEventEmitter;
  /**
   * Provider name carried into the `provider:rate-limit` extension event
   * payload (the rate-limit handler is the only one that needs it).
   */
  readonly providerName: string;
}

/**
 * Subset of `KodaXProviderStreamOptions` produced by the wiring step.
 * The caller still supplies `modelOverride` and `signal` directly when
 * passing this to `streamProvider.stream(...)`.
 */
export type StreamHandlerCallbacks = Pick<
  KodaXProviderStreamOptions,
  | 'onTextDelta'
  | 'onThinkingDelta'
  | 'onThinkingEnd'
  | 'onToolInputDelta'
  | 'onRateLimit'
  | 'onRetryAfter'
  | 'onReasoningEffortRejected'
  | 'onReasoningResolved'
  | 'onHeartbeat'
>;

export function buildStreamHandlers(input: StreamHandlerWiringInput): StreamHandlerCallbacks {
  const { events, boundaryTracker, streamTimers, emitActiveExtensionEvent, providerName } = input;
  const runawayWatch = createRunawayStreamWatch();
  const checkRunaway = (channel: 'text' | 'thinking' | 'tool_input', delta: string): void => {
    const runaway = runawayWatch.observe(channel, delta);
    if (runaway && !streamTimers.retryTimeoutController.signal.aborted) {
      streamTimers.retryTimeoutController.abort(runaway);
    }
  };
  return {
    onTextDelta: (text: string) => {
      streamTimers.resetIdleTimer();
      boundaryTracker.markTextDelta(text);
      checkRunaway('text', text);
      void emitActiveExtensionEvent('text:delta', { text });
      events.onTextDelta?.(text);
    },
    onThinkingDelta: (text: string) => {
      streamTimers.resetIdleTimer();
      boundaryTracker.markThinkingDelta(text);
      checkRunaway('thinking', text);
      void emitActiveExtensionEvent('thinking:delta', { text });
      events.onThinkingDelta?.(text);
    },
    onThinkingEnd: (thinking: string) => {
      streamTimers.resetIdleTimer();
      void emitActiveExtensionEvent('thinking:end', { thinking });
      events.onThinkingEnd?.(thinking);
    },
    onToolInputDelta: (name, json, meta) => {
      streamTimers.resetIdleTimer();
      boundaryTracker.markToolInputStart(meta?.toolId ?? `pending:${name}`);
      checkRunaway('tool_input', json);
      events.onToolInputDelta?.(name, json, meta);
    },
    onRateLimit: (rateAttempt, max, delay) => {
      streamTimers.resetIdleTimer();
      void emitActiveExtensionEvent('provider:rate-limit', {
        provider: providerName,
        attempt: rateAttempt,
        maxRetries: max,
        delayMs: delay,
      });
      emitProviderRateLimit(events, rateAttempt, max, delay);
    },
    // FEATURE_130 (v0.7.36) — structured retry-after callback. Fires
    // alongside onRateLimit (legacy flat shape stays wired for the
    // existing rate-limit extension events). UI surfaces (InkREPL
    // spinner) read the structured shape so they can show the parsed
    // source of the wait — "provider asked for 45s" vs "we're guessing
    // 4s exp-backoff". Per-call passthrough; the provider invokes this
    // immediately before the retry sleep so the spinner countdown is
    // accurate.
    onRetryAfter: (event) => {
      streamTimers.resetIdleTimer();
      events.onRetryAfter?.(event);
    },
    // Passive capability learning — forward a reasoning-effort rejection so the
    // REPL records it in the capability cache and narrows the ladder.
    onReasoningEffortRejected: (event) => {
      // FEATURE_222 (R5) — record the hard rejection in the runtime capability
      // cache unconditionally, so it survives across turns even for a host that
      // does NOT wire onReasoningEffortRejected. The provider instance is rebuilt
      // each turn (its in-instance suppression is lost), so without this the same
      // rejected effort is re-sent every turn. Idempotent (dedupes).
      recordRejectedEffort(event.provider, event.model, event.effort, 'observed', new Date().toISOString(), input.configHome, event.cacheScope);
      events.onReasoningEffortRejected?.(event);
    },
    onReasoningResolved: (event) => events.onReasoningResolved?.(event),
    onHeartbeat: (pause) => {
      if (pause) {
        // Between content blocks: server may be silent while generating
        // the next block. Clear idle timer but do NOT restart it — the
        // hard request timeout (10 min) still guards against stuck
        // connections.
        streamTimers.clearIdleTimer();
      } else {
        streamTimers.resetIdleTimer();
      }
    },
  };
}
