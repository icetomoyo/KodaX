import { describe, expect, it } from 'vitest';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER, type KodaXMessage } from '@kodax-ai/llm';

import { canonicalTools, canonicalToolKey } from './client-canonical-tools.js';

describe('canonicalTools interrupted/unknown projection (FEATURE_346 H01)', () => {
  it('projects unanswered tool_use to status error with honest KODAX_INTERRUPTED_TOOL_RESULT_MARKER text', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'run deploy' },
      {
        role: 'assistant',
        outputId: 'out_1',
        content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'npm run deploy' } }],
      },
    ];

    const tools = canonicalTools(messages);
    const item = tools.get(canonicalToolKey('call_1', 'out_1'));

    expect(item).toBeDefined();
    expect(item!.tool!.status).toBe('error');
    expect(item!.text).toBe(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
    expect(item!.text).not.toContain('[Cancelled]');
  });

  it('checks outcomeUnknown and syntheticInterrupted BEFORE cancelled so unknown outcomes project as error', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'run tools' },
      {
        role: 'assistant',
        outputId: 'out_1',
        content: [
          { type: 'tool_use', id: 'call_unknown_cancelled', name: 'bash', input: {} },
          { type: 'tool_use', id: 'call_synthetic_cancelled', name: 'write', input: {} },
          { type: 'tool_use', id: 'call_pure_cancelled', name: 'read', input: {} },
          { type: 'tool_use', id: 'call_ok', name: 'read', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'call_unknown_cancelled',
            content: '[Tool Error] Timed out during cleanup; outcome is unknown.',
            is_error: true,
            metadata: { outcomeUnknown: true, cancelled: true },
          },
          {
            type: 'tool_result',
            tool_use_id: 'call_synthetic_cancelled',
            content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
            is_error: true,
            metadata: { syntheticInterrupted: true, cancelled: true },
          },
          {
            type: 'tool_result',
            tool_use_id: 'call_pure_cancelled',
            content: '[Cancelled] Operation cancelled by user',
            is_error: true,
            metadata: { cancelled: true },
          },
          {
            type: 'tool_result',
            tool_use_id: 'call_ok',
            content: 'file contents',
            is_error: false,
          },
        ],
      },
    ];

    const tools = canonicalTools(messages);

    expect(tools.get(canonicalToolKey('call_unknown_cancelled', 'out_1'))!.tool!.status).toBe('error');
    expect(tools.get(canonicalToolKey('call_synthetic_cancelled', 'out_1'))!.tool!.status).toBe('error');
    expect(tools.get(canonicalToolKey('call_pure_cancelled', 'out_1'))!.tool!.status).toBe('cancelled');
    expect(tools.get(canonicalToolKey('call_ok', 'out_1'))!.tool!.status).toBe('success');
  });

  it('preserves duplicate tool_use_id calls across turns without assistantOutputId and same-turn duplicates in order', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'turn 1' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo 1' } }],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok 1', is_error: false }],
      },
      { role: 'user', content: 'turn 2' },
      {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo 2' } }],
      },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
          is_error: true,
          metadata: { syntheticInterrupted: true, outcomeUnknown: true },
        }],
      },
    ];

    const tools = canonicalTools(messages);
    const items = [...tools.values()];
    expect(items).toHaveLength(2);
    expect(items.map((item) => [item.tool!.callId, item.tool!.status, item.text])).toEqual([
      ['call_1', 'success', 'ok 1'],
      ['call_1', 'error', KODAX_INTERRUPTED_TOOL_RESULT_MARKER],
    ]);
  });
});
