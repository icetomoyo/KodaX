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
});
