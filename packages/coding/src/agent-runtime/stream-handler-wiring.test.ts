import { describe, expect, it, vi } from 'vitest';
import {
  buildStreamHandlers,
  createRunawayStreamWatch,
  RUNAWAY_STREAM_MIN_CHARS,
  RunawayStreamError,
} from './stream-handler-wiring.js';
import { translateAbortError } from './provider-retry-policy.js';
import { buildStreamTimers } from './stream-timers.js';
import { StableBoundaryTracker } from '../resilience/stable-boundary.js';

describe('P2-6 RunawayStreamWatch', () => {
  it('does not trigger below 16K chars even when input is repetitive', () => {
    const watch = createRunawayStreamWatch();
    const chunk = 'I will check this again. ';
    let total = 0;
    while (total + chunk.length < RUNAWAY_STREAM_MIN_CHARS) {
      expect(watch.observe('text', chunk)).toBeUndefined();
      total += chunk.length;
    }
  });

  it('does not trigger on large legitimate varied output (>24K chars)', () => {
    const watch = createRunawayStreamWatch();
    for (let i = 0; i < 400; i += 1) {
      const line = `export function handler_${i}(input_${i}: string): number { return input_${i}.length + ${i * 17}; }\n`;
      expect(watch.observe('text', line)).toBeUndefined();
    }
  });

  it('aborts the stream with RunawayStreamError when text exceeds 16K and repeats degenerately', () => {
    const streamTimers = buildStreamTimers({
      hardTimeoutMs: 60_000,
      idleTimeoutMs: 60_000,
      streamMaxDurationMs: 0,
      callerAbortSignal: undefined,
    });
    try {
      const handlers = buildStreamHandlers({
        events: {},
        boundaryTracker: new StableBoundaryTracker(),
        streamTimers,
        emitActiveExtensionEvent: vi.fn(async () => undefined),
        providerName: 'ollama',
      });
      const phrase = 'Let me double check the configuration file now. ';
      for (let i = 0; i < 450; i += 1) {
        handlers.onTextDelta?.(phrase);
      }
      expect(streamTimers.retryTimeoutController.signal.aborted).toBe(true);
      expect(streamTimers.retryTimeoutController.signal.reason).toBeInstanceOf(RunawayStreamError);
      const reason = streamTimers.retryTimeoutController.signal.reason as RunawayStreamError;
      expect(reason.channel).toBe('text');
      expect(reason.streamedChars).toBeGreaterThanOrEqual(RUNAWAY_STREAM_MIN_CHARS);
    } finally {
      streamTimers.clearAll();
    }
  });

  it('keeps text, thinking, and tool_input channels independent and catches thinking loops', () => {
    const watch = createRunawayStreamWatch();
    const phrase = 'Wait, maybe I should re-verify this step. ';
    let detected: RunawayStreamError | undefined;
    for (let i = 0; i < 450; i += 1) {
      detected = watch.observe('thinking', phrase);
      if (detected) break;
    }
    expect(detected).toBeInstanceOf(RunawayStreamError);
    expect(detected?.channel).toBe('thinking');
  });

  it('preserves RunawayStreamError in translateAbortError instead of wrapping as retryable network error', async () => {
    const controller = new AbortController();
    const runaway = new RunawayStreamError('text', 18_000);
    controller.abort(runaway);
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' });

    const translated = await translateAbortError(abortErr, controller, undefined);
    expect(translated).toBe(runaway);
  });
});
