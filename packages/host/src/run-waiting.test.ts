import { describe, expect, it } from 'vitest';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import type { KodaXResult } from '@kodax-ai/coding';
import { contextWaiting } from './run-waiting.js';
import { SessionViewOwner } from './session-view.js';
import { createRunTerminalResult } from './runtime/run-terminal-result.js';
import { parseRuntimeRunStatus } from './runtime/persisted-run-status.js';
import { RunWaiting } from './host-protocol/run.js';
import type { RuntimeRunRecord } from './runtime/internal-types.js';

describe('Host waiting reason/detail, stall terminal codes, and compactionFailure view state', () => {
  it('propagates reason and sanitized detail on kind="context" waits and validates against RunWaiting schema', () => {
    const waiting = contextWaiting({
      waitingSince: '2026-12-11T07:00:00.000Z',
      requiredTokens: 270_000,
      availableTokens: 262_144,
      reason: 'input_retention_failed',
      detail: 'Cannot safely retain paged user requirements: invalid JSON',
    });

    expect(waiting).toEqual({
      kind: 'context',
      since: '2026-12-11T07:00:00.000Z',
      reason: 'input_retention_failed',
      detail: 'Cannot safely retain paged user requirements: invalid JSON',
      requiredTokens: 270_000,
      availableTokens: 262_144,
    });

    const parsed = RunWaiting.parse({
      ...waiting,
      since: Date.parse(waiting!.since),
    });
    expect(parsed.reason).toBe('input_retention_failed');
    expect(parsed.detail).toContain('Cannot safely retain');

    // A parent wait carrying only a reason/detail must not mask a child wait's token counts.
    const childCountWait = contextWaiting({
      waitingSince: '2026-12-11T07:00:00.000Z',
      reason: 'compaction_failed',
      children: [{
        waitingSince: '2026-12-11T07:00:01.000Z',
        requiredTokens: 135_000,
        availableTokens: 128_000,
        reason: 'capacity_exceeded',
      }],
    });
    expect(childCountWait).toEqual({
      kind: 'context',
      since: '2026-12-11T07:00:01.000Z',
      reason: 'capacity_exceeded',
      requiredTokens: 135_000,
      availableTokens: 128_000,
    });
  });

  it('maps stall_wrapped_up and stall_circuit_breaker terminal codes cleanly and accepts both in persisted run status', () => {
    const helpers = createRunTerminalResult(
      {} as Parameters<typeof createRunTerminalResult>[0],
      {
        ownership: {} as Parameters<typeof createRunTerminalResult>[1]['ownership'],
        settlement: {} as Parameters<typeof createRunTerminalResult>[1]['settlement'],
        actors: {} as Parameters<typeof createRunTerminalResult>[1]['actors'],
      },
    );
    const dummyRecord = { runId: 'r1', sessionId: 's1' } as RuntimeRunRecord;

    const wrappedResult: KodaXResult = {
      success: true,
      lastText: 'Synthesized final answer.',
      messages: [],
      sessionId: 's1',
      signal: 'COMPLETE',
      signalReason: 'stall_circuit_breaker',
      limitReached: true,
      wrappedUpByCircuitBreaker: true,
      tokenLimitReached: true,
    };
    expect(helpers.terminalFromExecutorResult(dummyRecord, wrappedResult, 'completed')).toEqual({
      code: 'stall_wrapped_up',
      effectOutcome: 'known',
    });

    const blockedResult: KodaXResult = {
      success: false,
      lastText: '',
      messages: [],
      sessionId: 's1',
      signal: 'BLOCKED',
      signalReason: 'stall_circuit_breaker',
      limitReached: true,
      tokenLimitReached: true,
    };
    expect(helpers.terminalFromExecutorResult(dummyRecord, blockedResult, 'failed')).toEqual({
      code: 'stall_circuit_breaker',
      effectOutcome: 'known',
      message: 'stall_circuit_breaker',
    });

    for (const code of ['stall_wrapped_up', 'stall_circuit_breaker'] as const) {
      const parsed = parseRuntimeRunStatus({
        runId: 'r1',
        sessionId: 's1',
        provider: 'openai',
        phase: code === 'stall_wrapped_up' ? 'completed' : 'failed',
        startedAt: '2026-12-11T07:00:00.000Z',
        terminal: {
          revision: 1,
          kind: code === 'stall_wrapped_up' ? 'completed' : 'failed',
          code,
          effectOutcome: 'known',
        },
        contextRecovery: {
          waitingSince: '2026-12-11T07:00:00.000Z',
          reason: 'compaction_failed',
          detail: 'Managed history compaction',
          requiredTokens: 270000,
          availableTokens: 262144,
        },
      });
      expect(parsed?.terminal?.code).toBe(code);
      expect(parsed?.contextRecovery?.reason).toBe('compaction_failed');
      expect(parsed?.contextRecovery?.detail).toBe('Managed history compaction');
    }
  });

  it('tracks root automatic compactionFailure in SessionView activity, ignores child failures, and clears on success', async () => {
    const owner = new SessionViewOwner(
      async () => ({
        session: { id: 'session-comp', title: 'Compaction failure view' },
        settings: {},
        items: [],
        queue: [],
        interactions: [],
        runs: [],
      }),
      async () => {},
    );
    const views: ClientSessionView[] = [];
    const observation = await owner.observe('session-comp', view => views.push(view));
    const events = owner.events('session-comp', 'run-1');

    try {
      // Child failure must not pollute root session compactionFailure.
      events.onCompactEnd?.(
        { childAgentId: 'child-1', contextKind: 'child' },
        {
          outcome: 'failed',
          reason: 'summary_generation_failed',
          failurePhase: 'summary_generation',
          currentTokens: 1000,
          compactableTokens: 1000,
          consecutiveFailures: 2,
          circuitBreakerLimit: 3,
          circuitBreakerState: 'closed',
          cooldownTurnsRemaining: 0,
        },
      );
      await expect.poll(() => views.at(-1)?.activity?.compacting).toBe(false);
      expect(views.at(-1)?.activity?.compactionFailure).toBeUndefined();

      // Root compaction failure surfaces count, circuitOpen, and reason.
      events.onCompactStart?.();
      events.onCompactEnd?.(undefined, {
        outcome: 'failed',
        reason: 'summary_generation_failed',
        failurePhase: 'summary_generation',
        currentTokens: 220_000,
        compactableTokens: 215_000,
        consecutiveFailures: 3,
        circuitBreakerLimit: 3,
        circuitBreakerState: 'open',
        cooldownTurnsRemaining: 2,
      });
      await expect.poll(() => views.at(-1)?.activity?.compactionFailure).toEqual({
        count: 3,
        circuitOpen: true,
        reason: 'summary_generation_failed',
      });

      // Successful compaction clears compactionFailure.
      events.onCompactEnd?.(undefined, {
        outcome: 'compacted',
        currentTokens: 220_000,
        compactableTokens: 215_000,
        consecutiveFailures: 0,
        circuitBreakerLimit: 3,
        circuitBreakerState: 'closed',
        cooldownTurnsRemaining: 0,
      });
      await expect.poll(() => views.at(-1)?.activity?.compactionFailure).toBeUndefined();
    } finally {
      observation.close();
      await owner.close();
    }
  });
});
