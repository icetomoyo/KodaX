import { describe, expect, it } from 'vitest';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER, type KodaXMessage } from '@kodax-ai/llm';

import {
  cleanupIncompleteToolCalls,
  validateAndFixToolHistory,
  wouldDowngradeRealToolResult,
} from './history-cleanup.js';

// De-identified minimal topology of the compaction-split transcript: an
// internal managed context envelope landed between an assistant's tool calls
// and the user message that carries their results.
const assistantWithTwoCalls: KodaXMessage = {
  role: 'assistant',
  content: [
    { type: 'text', text: 'checking both files' },
    { type: 'tool_use', id: 'call_a', name: 'read', input: { path: 'a.txt' } },
    { type: 'tool_use', id: 'call_b', name: 'read', input: { path: 'b.txt' } },
  ],
};
const managedContext: KodaXMessage = {
  role: 'user',
  content: 'managed task context',
  _synthetic: true,
  _source: 'managed-run-context',
};
const twoResults: KodaXMessage = {
  role: 'user',
  content: [
    { type: 'tool_result', tool_use_id: 'call_a', content: 'alpha' },
    { type: 'tool_result', tool_use_id: 'call_b', content: 'beta' },
  ],
};

describe('validateAndFixToolHistory pairing scope', () => {
  it('keeps calls whose results are separated by an internal context message', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'inspect the files' },
      assistantWithTwoCalls,
      managedContext,
      twoResults,
    ];

    const fixed = validateAndFixToolHistory(messages);

    // Results move next to their calls; the context envelope follows them.
    expect(fixed).toEqual([
      messages[0],
      assistantWithTwoCalls,
      twoResults,
      managedContext,
    ]);
    expect(fixed[3]).toBe(managedContext);
  });

  it('leaves an adjacent call/result pair untouched', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'inspect the files' },
      assistantWithTwoCalls,
      twoResults,
      managedContext,
    ];

    expect(validateAndFixToolHistory(messages)).toEqual(messages);
  });

  it('keeps results split across several carriers in the same scope', () => {
    const resultA: KodaXMessage = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'alpha' }],
    };
    const resultB: KodaXMessage = {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_b', content: 'beta' }],
    };
    const messages: KodaXMessage[] = [assistantWithTwoCalls, resultA, managedContext, resultB];

    expect(validateAndFixToolHistory(messages)).toEqual([
      assistantWithTwoCalls,
      resultA,
      resultB,
      managedContext,
    ]);
  });

  it('retains orphan calls with synthetic tool_result while still stripping foreign results in scope', () => {
    const messages: KodaXMessage[] = [
      assistantWithTwoCalls,
      managedContext,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_a', content: 'alpha' },
          { type: 'tool_result', tool_use_id: 'call_foreign', content: 'stale' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_b', content: 'late' }],
      },
    ];

    const fixed = validateAndFixToolHistory(messages);

    expect(fixed).toEqual([
      assistantWithTwoCalls,
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_a', content: 'alpha' },
          {
            type: 'tool_result',
            tool_use_id: 'call_b',
            content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
            is_error: true,
            metadata: { syntheticInterrupted: true, outcomeUnknown: true },
          },
        ],
      },
      managedContext,
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      // A result belongs to the scope of the latest assistant; a later
      // assistant closes the earlier scope.
      { role: 'user', content: [{ type: 'text', text: '' }] },
    ]);
  });

  it('preserves referential identity when history has no orphans or reordering', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'inspect the files' },
      assistantWithTwoCalls,
      twoResults,
      managedContext,
    ];

    expect(validateAndFixToolHistory(messages)).toBe(messages);
    expect(cleanupIncompleteToolCalls(messages)).toBe(messages);
  });

  it('HC-01: cleanupIncompleteToolCalls retains trailing orphan even when its ID was answered in an earlier turn', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'turn 1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: { path: 'a.txt' } }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
      { role: 'user', content: 'turn 2', turnId: 't2' },
      { role: 'assistant', turnId: 't2', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'b.txt' } }] },
    ];
    const snapshot = structuredClone(messages);

    const cleaned = cleanupIncompleteToolCalls(messages);

    expect(cleaned).not.toBe(messages);
    expect(cleaned).toHaveLength(6);
    expect(cleaned[4]).toEqual(messages[4]);
    expect(cleaned[5]).toEqual({
      role: 'user',
      turnId: 't2',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
          metadata: { syntheticInterrupted: true, outcomeUnknown: true },
        },
      ],
    });
    expect(messages).toEqual(snapshot);
  });

  it('strips empty-id tool_use blocks and keeps the Kimi empty-assistant guard', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'tool_use', id: '', name: 'broken', input: {} },
        ],
      },
    ];

    expect(validateAndFixToolHistory(messages)[1]!.content).toEqual([{ type: 'text', text: '' }]);
    expect(cleanupIncompleteToolCalls(messages)[1]!.content).toEqual([{ type: 'text', text: '' }]);
  });

  it('does not mutate its input', () => {
    const messages: KodaXMessage[] = [assistantWithTwoCalls, managedContext, twoResults];
    const snapshot = structuredClone(messages);

    validateAndFixToolHistory(messages);

    expect(messages).toEqual(snapshot);
  });
});

describe('wouldDowngradeRealToolResult', () => {
  const syntheticBlock = {
    type: 'tool_result' as const,
    tool_use_id: 'call_1',
    content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
    is_error: true,
    metadata: { syntheticInterrupted: true, outcomeUnknown: true },
  };

  it('detects synthetic placeholder overwriting a persisted real result for the same (outputId, tool_use_id)', () => {
    const existing: KodaXMessage[] = [
      { role: 'user', content: 'run', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'real output' }] },
    ];
    const incoming: KodaXMessage[] = [
      { role: 'user', content: 'run', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't1', content: [syntheticBlock] },
    ];

    expect(wouldDowngradeRealToolResult(incoming, existing)).toBe(true);
  });

  it('allows a synthetic placeholder on a newer output/turn that reuses an earlier tool_use_id', () => {
    const existing: KodaXMessage[] = [
      { role: 'user', content: 'turn 1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'real output' }] },
    ];
    const incoming: KodaXMessage[] = [
      ...existing,
      { role: 'user', content: 'turn 2', turnId: 't2' },
      { role: 'assistant', turnId: 't2', outputId: 'out_2', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: {} }] },
      { role: 'user', turnId: 't2', content: [syntheticBlock] },
    ];

    expect(wouldDowngradeRealToolResult(incoming, existing)).toBe(false);
  });

  it('catches cross-tier scope mismatches (Cases 2A-2E) without false positives on distinct explicit IDs', () => {
    const existingWithTurn: KodaXMessage[] = [
      { role: 'user', content: 'run', turnId: 'turn_1' },
      { role: 'assistant', turnId: 'turn_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }] },
      { role: 'user', turnId: 'turn_1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL WRITE OK' }] },
    ];
    const existingWithOutput: KodaXMessage[] = [
      { role: 'user', content: 'run', turnId: 'turn_1' },
      { role: 'assistant', outputId: 'out_1', turnId: 'turn_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }] },
      { role: 'user', turnId: 'turn_1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL WRITE OK' }] },
    ];
    const existingNoIds: KodaXMessage[] = [
      { role: 'user', content: 'run' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL WRITE OK' }] },
    ];
    const incomingNoIds = cleanupIncompleteToolCalls([
      { role: 'user', content: 'run' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }] },
    ]);
    const incomingWithTurn = cleanupIncompleteToolCalls([
      { role: 'user', content: 'run', turnId: 'turn_1' },
      { role: 'assistant', turnId: 'turn_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'x' } }] },
    ]);

    // 2A: existing has turnId, incoming lacks turnId
    expect(wouldDowngradeRealToolResult(incomingNoIds, existingWithTurn)).toBe(true);
    // 2B: existing has outputId + turnId, incoming has turnId only
    expect(wouldDowngradeRealToolResult(incomingWithTurn, existingWithOutput)).toBe(true);
    // 2C: existing has no IDs, incoming has turnId
    expect(wouldDowngradeRealToolResult(incomingWithTurn, existingNoIds)).toBe(true);
    // 2D: both have turnId, no outputId
    expect(wouldDowngradeRealToolResult(incomingWithTurn, existingWithTurn)).toBe(true);
    // 2E: existing assistant has outputId, incoming assistant/user omit turnId & outputId while user msg carries turn_1
    expect(
      wouldDowngradeRealToolResult(
        [
          { role: 'user', content: 'run', turnId: 'turn_1' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: {} }] },
          { role: 'user', content: [syntheticBlock] },
        ],
        [
          { role: 'user', content: 'run', turnId: 'turn_1' },
          { role: 'assistant', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: {} }] },
          { role: 'user', turnId: 'turn_1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL' }] },
        ],
      ),
    ).toBe(true);

    // Negative guard: distinct explicit turnIds at same ordinal do NOT false-positive
    const incomingTurn2 = cleanupIncompleteToolCalls([
      { role: 'user', content: 'run', turnId: 'turn_2' },
      { role: 'assistant', turnId: 'turn_2', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: {} }] },
    ]);
    expect(wouldDowngradeRealToolResult(incomingTurn2, existingWithOutput)).toBe(false);

    // Negative guard: distinct explicit outputIds in same turnId do NOT false-positive
    const incomingOut2: KodaXMessage[] = [
      { role: 'user', content: 'run', turnId: 'turn_1' },
      { role: 'assistant', outputId: 'out_2', turnId: 'turn_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: {} }] },
      { role: 'user', turnId: 'turn_1', content: [syntheticBlock] },
    ];
    expect(wouldDowngradeRealToolResult(incomingOut2, existingWithOutput)).toBe(false);

    // Negative guard: second round inside same turnId reusing call_1 does NOT false-positive when round 1 real result is preserved
    const incomingSecondRoundSameTurn: KodaXMessage[] = [
      ...existingWithTurn,
      { role: 'assistant', turnId: 'turn_1', content: [{ type: 'tool_use', id: 'call_1', name: 'write', input: { path: 'y' } }] },
      { role: 'user', turnId: 'turn_1', content: [syntheticBlock] },
    ];
    expect(wouldDowngradeRealToolResult(incomingSecondRoundSameTurn, existingWithOutput)).toBe(false);
  });

  it('catches carrier turnId mismatch, duplicate-ID partial downgrades, stray same-bucket synthetics, and unanchored compacted ordinal shifts without false positives', () => {
    const synth = (id: string) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
      is_error: true,
      metadata: { syntheticInterrupted: true, outcomeUnknown: true },
    });

    // 2e: mismatched turnId on user tool_result carrier cannot mask matching assistant.turnId
    const existing2e: KodaXMessage[] = [
      { role: 'user', content: 'do it', turnId: 't1' },
      { role: 'assistant', turnId: 't1', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL OK' }] },
    ];
    const incoming2e: KodaXMessage[] = [
      { role: 'user', content: 'do it', turnId: 't1' },
      { role: 'assistant', turnId: 't1', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't2', content: [synth('call_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2e, existing2e)).toBe(true);

    // 2d: duplicate tool_use_id partial downgrade (2 real -> 1 real + 1 synthetic) in same bucket
    const existing2d: KodaXMessage[] = [
      { role: 'user', content: 'dup' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }, { type: 'tool_use', id: 'dup_1', name: 'b', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' }, { type: 'tool_result', tool_use_id: 'dup_1', content: 'R2' }] },
    ];
    const incoming2d: KodaXMessage[] = [
      { role: 'user', content: 'dup' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }, { type: 'tool_use', id: 'dup_1', name: 'b', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' }, synth('dup_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2d, existing2d)).toBe(true);

    // 2d-post-validate: validated incoming disambiguated second dup_1 to dup_1__dup2
    const incoming2dValidated = validateAndFixToolHistory([
      { role: 'user', content: 'dup' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }, { type: 'tool_use', id: 'dup_1', name: 'b', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' }] },
    ]);
    expect(wouldDowngradeRealToolResult(incoming2dValidated, existing2d)).toBe(true);

    // 2d-same-outputId-and-turnId
    const existing2dOut: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }, { type: 'tool_use', id: 'dup_1', name: 'b', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' }, { type: 'tool_result', tool_use_id: 'dup_1', content: 'R2' }] },
    ];
    const incoming2dOut: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }, { type: 'tool_use', id: 'dup_1', name: 'b', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' }, synth('dup_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2dOut, existing2dOut)).toBe(true);

    // 2g: stray synthetic appended alongside already-settled real result in the same output/turn bucket
    const existing2g: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'a', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'R1' }] },
    ];
    const incoming2g: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', outputId: 'out_1', content: [{ type: 'tool_use', id: 'call_1', name: 'a', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'R1' }, synth('call_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2g, existing2g)).toBe(true);

    // 2b: unanchored compacted ordinal shift (Turn 1 dropped + turnId stripped so call_1 shifts ordinal 2 -> 1)
    const existing2b: KodaXMessage[] = [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_0', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_0', content: 'res_0' }] },
      { role: 'assistant', turnId: 't2', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'deploy' } }] },
      { role: 'user', turnId: 't2', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'REAL OK' }] },
    ];
    const incoming2b: KodaXMessage[] = [
      { role: 'user', content: 'compacted summary' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'deploy' } }] },
      { role: 'user', content: [synth('call_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2b, existing2b)).toBe(true);

    // Negative guard: unanchored append preserving Turn 1 real result does NOT false-positive
    const existingNoIds: KodaXMessage[] = [
      { role: 'user', content: 't1' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'R1' }] },
    ];
    const incomingUnanchoredAppend: KodaXMessage[] = [
      ...existingNoIds,
      { role: 'user', content: 't2' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', content: [synth('call_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incomingUnanchoredAppend, existingNoIds)).toBe(false);
  });

  it('catches asymmetric-anchor baseId downgrade, validated-existing vs unvalidated-incoming dup downgrade, and compacted turnId stray synthetic without false positives', () => {
    const synth = (id: string) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
      is_error: true,
      metadata: { syntheticInterrupted: true, outcomeUnknown: true },
    });

    // Spec #1: existing has coarser anchor (turnId only, no outputId) with [dup_1: R1, dup_1: R2];
    // validated incoming carries finer anchor (outputId + turnId) with [dup_1: R1, dup_1__dup2: synth].
    const existingCoarse: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      {
        role: 'assistant',
        turnId: 't1',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1', name: 'b', input: {} },
        ],
      },
      {
        role: 'user',
        turnId: 't1',
        content: [
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' },
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'R2' },
        ],
      },
    ];
    const incomingFineValidated: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      {
        role: 'assistant',
        turnId: 't1',
        outputId: 'out_1',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1__dup2', name: 'b', input: {} },
        ],
      },
      {
        role: 'user',
        turnId: 't1',
        content: [
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'R1' },
          synth('dup_1__dup2'),
        ],
      },
    ];
    expect(wouldDowngradeRealToolResult(incomingFineValidated, existingCoarse)).toBe(true);

    // Spec #2: existing is already validated [synth(dup_1), real(dup_1__dup2)];
    // stale unvalidated incoming carries [synth(dup_1), synth(dup_1)] (both anchored and unanchored).
    const existingValidatedDup: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      {
        role: 'assistant',
        turnId: 't1',
        outputId: 'out_1',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1__dup2', name: 'b', input: {} },
        ],
      },
      {
        role: 'user',
        turnId: 't1',
        content: [
          synth('dup_1'),
          { type: 'tool_result', tool_use_id: 'dup_1__dup2', content: 'R2' },
        ],
      },
    ];
    const incomingUnvalidatedDup: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      {
        role: 'assistant',
        turnId: 't1',
        outputId: 'out_1',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1', name: 'b', input: {} },
        ],
      },
      { role: 'user', turnId: 't1', content: [synth('dup_1'), synth('dup_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incomingUnvalidatedDup, existingValidatedDup)).toBe(true);

    const existingValidatedUnanchored: KodaXMessage[] = [
      { role: 'user', content: 't1' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1__dup2', name: 'b', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          synth('dup_1'),
          { type: 'tool_result', tool_use_id: 'dup_1__dup2', content: 'R2' },
        ],
      },
    ];
    const incomingUnvalidatedUnanchored: KodaXMessage[] = [
      { role: 'user', content: 'compacted' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'a', input: {} },
          { type: 'tool_use', id: 'dup_1', name: 'b', input: {} },
        ],
      },
      { role: 'user', content: [synth('dup_1'), synth('dup_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incomingUnvalidatedUnanchored, existingValidatedUnanchored)).toBe(true);

    // Spec #3: compacted turnId-only snapshot (ordinal 2 -> 1, no outputId) appending a stray synthetic to clean real
    const existingTurnCompacted: KodaXMessage[] = [
      { role: 'user', content: 't1', turnId: 't1' },
      { role: 'assistant', turnId: 't1', content: [{ type: 'tool_use', id: 'call_0', name: 'read', input: {} }] },
      { role: 'user', turnId: 't1', content: [{ type: 'tool_result', tool_use_id: 'call_0', content: 'R0' }] },
      { role: 'assistant', turnId: 't2', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't2', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'R1' }] },
    ];
    const incomingTurnCompactedStray: KodaXMessage[] = [
      { role: 'user', content: 'summary' },
      { role: 'assistant', turnId: 't2', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: {} }] },
      { role: 'user', turnId: 't2', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'R1' }, synth('call_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incomingTurnCompactedStray, existingTurnCompacted)).toBe(true);

    // Negative guard: distinct turn reusing dup_1 while preserving prior validated [dup_1: synth, dup_1__dup2: R2]
    const incomingFreshTurnWithPriorDup: KodaXMessage[] = [
      ...existingValidatedDup,
      { role: 'user', content: 't2', turnId: 't2' },
      { role: 'assistant', turnId: 't2', outputId: 'out_2', content: [{ type: 'tool_use', id: 'dup_1', name: 'a', input: {} }] },
      { role: 'user', turnId: 't2', content: [synth('dup_1')] },
    ];
    expect(wouldDowngradeRealToolResult(incomingFreshTurnWithPriorDup, existingValidatedDup)).toBe(false);
  });

  it('fixes round-3 FN/FP cases (2a outputId mismatch in turnId tier, 2c multi-round mixed dup, 2d literal __dup2, 2i renamed dup stray synth, 2m unanchored compaction)', () => {
    const synth = (id: string) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
      is_error: true,
      metadata: { syntheticInterrupted: true, outcomeUnknown: true },
    });
    const real = (id: string, text = 'REAL_OK') => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: text,
    });
    const use = (id: string) => ({
      type: 'tool_use' as const,
      id,
      name: 'bash',
      input: {},
    });

    // 2a / 6a (FN): existing (t1, o1) real MUST NOT be satisfied by incoming (t1, o2) real when unanchored synth appears in t1.
    const existing2a: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_O1')] },
    ];
    const incoming2a: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o2', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_O2')] },
      { role: 'assistant', turnId: 't1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [synth('c1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2a, existing2a)).toBe(true);

    // 2c / 6b / S1(b) (FP): same-turn Round 1 clean real intact, Round 2 has mixed dup real + synth -> NOT a downgrade.
    const existing2c: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_R1')] },
    ];
    const incoming2c: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_R1')] },
      { role: 'assistant', turnId: 't1', content: [use('c1'), use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_R2'), synth('c1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2c, existing2c)).toBe(false);

    // 2c-bis (FP): Round 1 has explicit outputId o1 intact, Round 2 lacks outputId with mixed dup real + synth -> NOT a downgrade.
    const incoming2cBis: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_R1')] },
      { role: 'assistant', turnId: 't1', content: [use('c1'), use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'REAL_R2'), synth('c1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2cBis, existing2a)).toBe(false);

    // 2d (FP): standalone literal foo__dup2 in existing (no foo sibling in same round) must not poison unrelated foo.
    const existing2dLiteral: KodaXMessage[] = [
      { role: 'assistant', content: [use('foo__dup2')] },
      { role: 'user', content: [real('foo__dup2', 'LITERAL_DUP2_REAL')] },
    ];
    const incoming2dUnrelated: KodaXMessage[] = [
      { role: 'assistant', content: [use('foo')] },
      { role: 'user', content: [synth('foo')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2dUnrelated, existing2dLiteral)).toBe(false);

    // 2i (FN): existing has clean real dup, incoming renames to dup__dup2 with real + stray synth -> downgrade.
    const existing2i: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('dup')] },
      { role: 'user', turnId: 't1', content: [real('dup', 'R1')] },
    ];
    const incoming2i: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('dup__dup2'), use('dup__dup2')] },
      { role: 'user', turnId: 't1', content: [real('dup__dup2', 'R1'), synth('dup__dup2')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2i, existing2i)).toBe(true);

    // 2e-1 negative guard: 3 real dups -> 3 real + 1 disambiguated synth dup__dup4 -> NOT a downgrade.
    const existing3Dup = validateAndFixToolHistory([
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('dup'), use('dup'), use('dup')] },
      { role: 'user', turnId: 't1', content: [real('dup', 'R1'), real('dup', 'R2'), real('dup', 'R3')] },
    ]);
    const incoming4Dup = validateAndFixToolHistory([
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('dup'), use('dup'), use('dup'), use('dup')] },
      { role: 'user', turnId: 't1', content: [real('dup', 'R1'), real('dup', 'R2'), real('dup', 'R3'), synth('dup')] },
    ]);
    expect(wouldDowngradeRealToolResult(incoming4Dup, existing3Dup)).toBe(false);

    // 2m (FP): unanchored compaction dropping Turn 1 (c1 real) while Turn 2 was ALREADY c1 synth -> NOT a downgrade.
    const existing2m: KodaXMessage[] = [
      { role: 'assistant', content: [use('c1')] },
      { role: 'user', content: [real('c1', 'R1')] },
      { role: 'assistant', content: [use('c1')] },
      { role: 'user', content: [synth('c1')] },
    ];
    const incoming2m: KodaXMessage[] = [
      { role: 'assistant', content: [use('c1')] },
      { role: 'user', content: [synth('c1')] },
    ];
    expect(wouldDowngradeRealToolResult(incoming2m, existing2m)).toBe(false);
  });
});

describe('duplicate tool_result deduplication for a single tool_use', () => {
  const synth = (id: string) => ({
    type: 'tool_result' as const,
    tool_use_id: id,
    content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
    is_error: true,
    metadata: { syntheticInterrupted: true, outcomeUnknown: true },
  });
  const real = (id: string, text: string) => ({
    type: 'tool_result' as const,
    tool_use_id: id,
    content: text,
  });
  const use = (id: string) => ({
    type: 'tool_use' as const,
    id,
    name: 'bash',
    input: {},
  });

  it('deduplicates duplicate tool_result blocks for a single tool_use, preferring real over synthetic and keeping first real', () => {
    // real then synthetic -> keeps real, drops synthetic
    const realThenSynth: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'R1'), synth('c1')] },
    ];
    const fixed1 = validateAndFixToolHistory(realThenSynth);
    expect(fixed1).not.toBe(realThenSynth);
    expect(fixed1[1]!.content).toEqual([real('c1', 'R1')]);

    // synthetic then real -> upgrades to real, drops synthetic
    const synthThenReal: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [synth('c1'), real('c1', 'R1')] },
    ];
    const fixed2 = validateAndFixToolHistory(synthThenReal);
    expect(fixed2).not.toBe(synthThenReal);
    expect(fixed2[1]!.content).toEqual([real('c1', 'R1')]);

    // two reals -> keeps first real
    const twoReals: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [real('c1', 'R1'), real('c1', 'R2')] },
    ];
    const fixed3 = validateAndFixToolHistory(twoReals);
    expect(fixed3).not.toBe(twoReals);
    expect(fixed3[1]!.content).toEqual([real('c1', 'R1')]);

    // two synthetics -> keeps single synthetic
    const twoSynths: KodaXMessage[] = [
      { role: 'assistant', turnId: 't1', outputId: 'o1', content: [use('c1')] },
      { role: 'user', turnId: 't1', content: [synth('c1'), synth('c1')] },
    ];
    const fixed4 = validateAndFixToolHistory(twoSynths);
    expect(fixed4).not.toBe(twoSynths);
    expect(fixed4[1]!.content).toEqual([synth('c1')]);
  });
});

describe('duplicate tool_use.id disambiguation in the same assistant turn', () => {
  it('disambiguates duplicate unanswered tool_use ids in both validateAndFixToolHistory and cleanupIncompleteToolCalls', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'do two things' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'read', input: { path: 'a' } },
          { type: 'tool_use', id: 'dup_1', name: 'write', input: { path: 'b', content: 'x' } },
        ],
      },
    ];

    for (const fixed of [validateAndFixToolHistory(messages), cleanupIncompleteToolCalls(messages)]) {
      expect(fixed).toHaveLength(3);
      const asstBlocks = fixed[1]!.content as Array<{ type: string; id?: string }>;
      expect(asstBlocks.map((b) => b.id)).toEqual(['dup_1', 'dup_1__dup2']);
      const resultBlocks = fixed[2]!.content as Array<{ type: string; tool_use_id?: string; metadata?: Record<string, unknown> }>;
      expect(resultBlocks.map((b) => b.tool_use_id)).toEqual(['dup_1', 'dup_1__dup2']);
      expect(resultBlocks.every((b) => b.metadata?.syntheticInterrupted === true && b.metadata?.outcomeUnknown === true)).toBe(true);
    }
  });

  it('keeps the single real result on dup_1 and synthesizes unknown outcome for dup_1__dup2 without cloning', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_x', name: 'read', input: { path: '1' } },
          { type: 'tool_use', id: 'dup_x', name: 'write', input: { path: '2', content: 'y' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'dup_x', content: 'only one result' }],
      },
    ];

    for (const fixed of [validateAndFixToolHistory(messages), cleanupIncompleteToolCalls(messages)]) {
      expect(fixed).not.toBe(messages);
      const asstBlocks = fixed[1]!.content as Array<{ type: string; id?: string }>;
      expect(asstBlocks.map((b) => b.id)).toEqual(['dup_x', 'dup_x__dup2']);
      const resultBlocks = fixed[2]!.content as Array<{ type: string; tool_use_id?: string; content?: string; metadata?: Record<string, unknown> }>;
      expect(resultBlocks).toHaveLength(2);
      expect(resultBlocks[0]).toMatchObject({ tool_use_id: 'dup_x', content: 'only one result' });
      expect(resultBlocks[1]).toMatchObject({
        tool_use_id: 'dup_x__dup2',
        content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
        is_error: true,
        metadata: { syntheticInterrupted: true, outcomeUnknown: true },
      });
    }
  });

  it('avoids collisions when __dup2 already exists and remaps paired duplicate tool_results', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'read', input: { path: '1' } },
          { type: 'tool_use', id: 'dup_1__dup2', name: 'read', input: { path: '2' } },
          { type: 'tool_use', id: 'dup_1', name: 'read', input: { path: '3' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'r1' },
          { type: 'tool_result', tool_use_id: 'dup_1__dup2', content: 'r2' },
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'r3' },
        ],
      },
    ];

    for (const fixed of [validateAndFixToolHistory(messages), cleanupIncompleteToolCalls(messages)]) {
      const asstBlocks = fixed[1]!.content as Array<{ type: string; id?: string }>;
      expect(asstBlocks.map((b) => b.id)).toEqual(['dup_1', 'dup_1__dup2', 'dup_1__dup3']);
      const resultBlocks = fixed[2]!.content as Array<{ type: string; tool_use_id?: string; content?: string }>;
      expect(resultBlocks.map((b) => [b.tool_use_id, b.content])).toEqual([
        ['dup_1', 'r1'],
        ['dup_1__dup2', 'r2'],
        ['dup_1__dup3', 'r3'],
      ]);
    }
  });

  it('avoids cross-turn __dup2 collisions in both validateAndFixToolHistory and cleanupIncompleteToolCalls', () => {
    const turn1DupTurn2ExistingDup2: KodaXMessage[] = [
      { role: 'user', content: 'turn 1' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'read', input: {} },
          { type: 'tool_use', id: 'dup_1', name: 'write', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'T1_R1' },
          { type: 'tool_result', tool_use_id: 'dup_1', content: 'T1_R2' },
        ],
      },
      { role: 'user', content: 'turn 2' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'dup_1__dup2', name: 'bash', input: { cmd: 'ls' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'dup_1__dup2', content: 'T2_R1' }],
      },
    ];

    const validated = validateAndFixToolHistory(turn1DupTurn2ExistingDup2);
    const t1Asst = validated[1]!.content as Array<{ type: string; id?: string }>;
    const t1Res = validated[2]!.content as Array<{ type: string; tool_use_id?: string }>;
    const t2Asst = validated[4]!.content as Array<{ type: string; id?: string }>;
    expect(t1Asst.map((b) => b.id)).toEqual(['dup_1', 'dup_1__dup3']);
    expect(t1Res.map((b) => b.tool_use_id)).toEqual(['dup_1', 'dup_1__dup3']);
    expect(t2Asst.map((b) => b.id)).toEqual(['dup_1__dup2']);

    // Reverse direction: Turn 1 already has dup_1__dup2, Turn 2 (tail) has duplicate [dup_1, dup_1]
    const turn1ExistingDup2Turn2Dup: KodaXMessage[] = [
      { role: 'user', content: 'turn 1' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'dup_1__dup2', name: 'bash', input: { cmd: 'ls' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'dup_1__dup2', content: 'T1_R1' }],
      },
      { role: 'user', content: 'turn 2' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'dup_1', name: 'read', input: {} },
          { type: 'tool_use', id: 'dup_1', name: 'write', input: {} },
        ],
      },
    ];

    for (const repaired of [
      validateAndFixToolHistory(turn1ExistingDup2Turn2Dup),
      cleanupIncompleteToolCalls(turn1ExistingDup2Turn2Dup),
    ]) {
      const tailAsst = repaired[4]!.content as Array<{ type: string; id?: string }>;
      const tailRes = repaired[5]!.content as Array<{ type: string; tool_use_id?: string }>;
      expect(tailAsst.map((b) => b.id)).toEqual(['dup_1', 'dup_1__dup3']);
      expect(tailRes.map((b) => b.tool_use_id)).toEqual(['dup_1', 'dup_1__dup3']);
    }
  });
});
