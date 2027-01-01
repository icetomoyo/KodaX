/**
 * Contract test for CAP-002: cleanupIncompleteToolCalls + validateAndFixToolHistory
 * (Upgraded to 1A retain+synthesize in FEATURE_346 H01 / ADR-115)
 *
 * Inventory entry:
 * docs/features/v0.7.29-capability-inventory.md#cap-002
 *
 * Test obligations:
 * - CAP-HISTORY-CLEANUP-001 (orphan tool_use retained + paired synthetic tool_result)
 * - CAP-HISTORY-CLEANUP-002 (interleaved tool_use/tool_result preserved)
 * - CAP-HISTORY-CLEANUP-003 (validateAndFixToolHistory retains orphan tool_use + synthesizes result)
 * - CAP-HISTORY-CLEANUP-004 (validateAndFixToolHistory removes orphan tool_result)
 * - CAP-HISTORY-CLEANUP-005 (Kimi guard: empty-id stripping + non-substantive assistant gets empty-text marker)
 * - CAP-HISTORY-CLEANUP-006 (mid-history all-orphan assistant turn retained + paired synthetic tool_result)
 * - CAP-HISTORY-CLEANUP-007 (user turn emptied of only orphan tool_result held with empty-text marker)
 * - CAP-HISTORY-CLEANUP-008 (cross-turn reused tool_use_id regression — HC-01)
 */

import { describe, expect, it } from 'vitest';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER, type KodaXMessage } from '@kodax-ai/llm';

import {
  cleanupIncompleteToolCalls,
  validateAndFixToolHistory,
} from '@kodax-ai/agent';

describe('CAP-002: history cleanup contract', () => {
  it('CAP-HISTORY-CLEANUP-001: orphan tool_use is retained and paired with a synthetic interrupted tool_result', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will use tool A' },
          { type: 'tool_use', id: 'call_1', name: 'tool_a', input: {} },
        ],
      },
      // <-- no tool_result for call_1; this is an orphan
    ];

    const cleaned = cleanupIncompleteToolCalls(messages);

    expect(cleaned).toHaveLength(3);
    expect(cleaned[1]!.role).toBe('assistant');
    expect(cleaned[1]!.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', id: 'call_1' }),
    );
    expect(cleaned[2]).toEqual({
      role: 'user',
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
    // Original messages array NOT mutated (immutability contract)
    expect(messages).toHaveLength(2);
    expect(messages[1]!.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', id: 'call_1' }),
    );
  });

  it('CAP-HISTORY-CLEANUP-002: interleaved tool_use/tool_result pairs preserved with referential identity', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'tool_a', input: {} },
          { type: 'tool_use', id: 'call_2', name: 'tool_b', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'result_1' },
          { type: 'tool_result', tool_use_id: 'call_2', content: 'result_2' },
        ],
      },
    ];

    const cleaned = cleanupIncompleteToolCalls(messages);

    expect(cleaned).toBe(messages);
    expect(validateAndFixToolHistory(messages)).toBe(messages);
  });

  it('CAP-HISTORY-CLEANUP-003: validateAndFixToolHistory retains orphan tool_use and synthesizes paired tool_result', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'tool_a', input: {} },
          { type: 'tool_use', id: 'call_2', name: 'tool_b', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          // Only one tool_result — call_2 is orphaned in the assistant message
          { type: 'tool_result', tool_use_id: 'call_1', content: 'result_1' },
        ],
      },
    ];

    const fixed = validateAndFixToolHistory(messages);
    const assistantBlock = fixed[1]!;
    const userBlock = fixed[2]!;

    expect(assistantBlock.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', id: 'call_1' }),
    );
    expect(assistantBlock.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', id: 'call_2' }),
    );
    expect(userBlock.content).toEqual([
      { type: 'tool_result', tool_use_id: 'call_1', content: 'result_1' },
      {
        type: 'tool_result',
        tool_use_id: 'call_2',
        content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
        is_error: true,
        metadata: { syntheticInterrupted: true, outcomeUnknown: true },
      },
    ]);
  });

  it('CAP-HISTORY-CLEANUP-004: validateAndFixToolHistory removes orphan tool_result in user message', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_1', name: 'tool_a', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'ok' },
          // call_99 has no preceding tool_use — orphan
          { type: 'tool_result', tool_use_id: 'call_99', content: 'orphan' },
        ],
      },
    ];

    const fixed = validateAndFixToolHistory(messages);
    const userBlock = fixed[2]!;

    expect(userBlock.content).toContainEqual(
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_1' }),
    );
    expect(userBlock.content).not.toContainEqual(
      expect.objectContaining({ type: 'tool_result', tool_use_id: 'call_99' }),
    );
  });

  it('CAP-HISTORY-CLEANUP-005: assistant message emptied by empty-id stripping + non-substantive thinking gets empty-text marker', () => {
    const emptyIdMessages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '' }, // non-substantive (compacted)
          { type: 'tool_use', id: '', name: 'tool_a', input: {} }, // empty id stripped
        ],
      },
    ];

    const fixedEmpty = validateAndFixToolHistory(emptyIdMessages);
    expect(fixedEmpty[1]!.role).toBe('assistant');
    expect(fixedEmpty[1]!.content).toEqual([{ type: 'text', text: '' }]);

    // Valid-id orphan tool_use is substantive and retained with a paired synthetic result.
    const validOrphanMessages: KodaXMessage[] = [
      { role: 'user', content: 'do x' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'tool_use', id: 'call_1', name: 'tool_a', input: {} },
        ],
      },
    ];
    const fixedValid = validateAndFixToolHistory(validOrphanMessages);
    expect(fixedValid).toHaveLength(3);
    expect(fixedValid[1]!.content).toContainEqual(
      expect.objectContaining({ type: 'tool_use', id: 'call_1' }),
    );
    expect(fixedValid[2]!.content).toContainEqual(
      expect.objectContaining({
        type: 'tool_result',
        tool_use_id: 'call_1',
        is_error: true,
        metadata: { syntheticInterrupted: true, outcomeUnknown: true },
      }),
    );
  });

  it('CAP-HISTORY-CLEANUP-006: an all-orphan valid-id assistant turn is retained and paired before the following user message', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'orphan_1', name: 'read', input: {} }] },
      { role: 'user', content: 'never mind' },
    ];

    const fixed = validateAndFixToolHistory(messages);

    expect(fixed).toHaveLength(4);
    expect(fixed.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'user']);
    expect(fixed[1]!.content).toEqual([{ type: 'tool_use', id: 'orphan_1', name: 'read', input: {} }]);
    expect(fixed[2]!.content).toEqual([
      {
        type: 'tool_result',
        tool_use_id: 'orphan_1',
        content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
        is_error: true,
        metadata: { syntheticInterrupted: true, outcomeUnknown: true },
      },
    ]);
    expect(fixed[3]).toEqual({ role: 'user', content: 'never mind' });
  });

  it('CAP-HISTORY-CLEANUP-007: a user turn emptied of its only (orphan) tool_result is held with a marker, not dropped', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'go' },
      { role: 'assistant', content: 'sure' },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'x' }] },
    ];

    const fixed = validateAndFixToolHistory(messages);

    expect(fixed.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(fixed[2]!.content).toEqual([{ type: 'text', text: '' }]);
  });

  it('CAP-HISTORY-CLEANUP-008: cross-turn reused tool_use_id is NOT masked by an earlier turn tool_result (HC-01)', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'turn 1' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_reused', name: 'read', input: { path: 'a.ts' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_reused', content: 'ok' }] },
      { role: 'user', content: 'turn 2' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_reused', name: 'bash', input: { command: 'deploy' } }] },
    ];
    const snapshot = structuredClone(messages);

    const cleaned = cleanupIncompleteToolCalls(messages);

    expect(cleaned).toHaveLength(6);
    expect(cleaned[4]!.content).toEqual([
      { type: 'tool_use', id: 'call_reused', name: 'bash', input: { command: 'deploy' } },
    ]);
    expect(cleaned[5]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_reused',
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
          metadata: { syntheticInterrupted: true, outcomeUnknown: true },
        },
      ],
    });
    expect(messages).toEqual(snapshot);
  });
});
