import { setKodaXDiagnosticSink } from '@kodax-ai/agent';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER } from '@kodax-ai/llm';
import { expect, it, vi } from 'vitest';
import { projectConversationHistoryPage, projectHistoryEntry, readConversationHistoryEntry } from './client-history.js';
import type { RuntimeConversationHistorySlice } from './embedded-runtime.js';

it.each(['page', 'original'] as const)('reports a corrupt %s once through the caller’s diagnostic owner', async kind => {
  const owner = vi.fn();
  const otherBundle = vi.fn();
  const restore = setKodaXDiagnosticSink(otherBundle);
  const revision = 'sha256:12345678';
  const page: RuntimeConversationHistorySlice = {
    revision, sourceRevision: 'source', status: 'resolved', issues: [], hasMore: false,
    entries: [{ index: 0, oversized: true, byteLength: 80000 }],
  };
  const read = async () => ({
    revision, entryIndex: 0, encoding: 'base64-json' as const,
    data: Buffer.from('private malformed history bytes').toString('base64'), hasMore: false,
  });
  try {
    const result = kind === 'page'
      ? projectConversationHistoryPage('session', page, read, owner)
      : readConversationHistoryEntry('session', `session:history:${revision}:0`, read, { part: 'original' }, 'history', owner);
    await expect(result).rejects.toMatchObject({ code: 'internal_error' });
    expect(owner.mock.calls).toEqual([[{
      source: 'client.history', level: 'error', message: 'History entry chunk stream for session entry 0 did not decode.',
    }]]);
    expect(otherBundle).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});

it('stops an unterminated original body stream and reports the failure once', async () => {
  const revision = 'sha256:12345678';
  const read = vi.fn(async () => ({
    revision, entryIndex: 0, encoding: 'base64-json' as const,
    data: '', hasMore: true, nextCursor: 'repeated',
  }));
  const owner = vi.fn();
  await expect(readConversationHistoryEntry('session', `session:history:${revision}:0`,
    read, { part: 'original' }, 'history', owner)).rejects.toMatchObject({ code: 'internal_error' });
  expect(read).toHaveBeenCalledTimes(512);
  expect(owner.mock.calls).toEqual([[{
    source: 'client.history', level: 'error', message: 'History entry chunk stream for session entry 0 exceeded 512 chunks.',
  }]]);
});

it('returns KODAX_INTERRUPTED_TOOL_RESULT_MARKER when reading part text of an unrepaired orphan tool_use', async () => {
  const revision = 'sha256:abcdef0123456789';
  const orphanAssistant = {
    role: 'assistant' as const,
    outputId: 'out-orphan',
    content: [
      { type: 'text' as const, text: 'Running deploy...' },
      { type: 'tool_use' as const, id: 'call-orphan', name: 'bash', input: { command: 'echo deploy' } },
    ],
  };
  const projected = projectHistoryEntry('sess-orphan', revision, 1, [orphanAssistant]);
  const toolItem = projected.find((item) => item.type === 'tool');
  expect(toolItem).toBeDefined();
  expect(toolItem?.text).toBe(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);

  const readChunk = async ({ entryIndex }: { readonly entryIndex: number }) => {
    if (entryIndex === 1) {
      return {
        revision,
        entryIndex: 1,
        encoding: 'base64-json' as const,
        data: Buffer.from(JSON.stringify({ message: orphanAssistant })).toString('base64'),
        hasMore: false,
      };
    }
    return null;
  };

  const textPart = await readConversationHistoryEntry('sess-orphan', toolItem!.id, readChunk, { part: 'text' });
  expect(textPart).toEqual({
    id: toolItem!.id,
    text: KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
    offset: 0,
    totalLength: KODAX_INTERRUPTED_TOOL_RESULT_MARKER.length,
  });

  const inputPart = await readConversationHistoryEntry('sess-orphan', toolItem!.id, readChunk, { part: 'input' });
  expect(inputPart?.text).toBe('{"command":"echo deploy"}');

  const originalPart = await readConversationHistoryEntry('sess-orphan', toolItem!.id, readChunk, { part: 'original' });
  expect(originalPart).toBeNull();
});

it('preserves duplicate tool_use_id calls across turns without outputId in projectHistoryEntry', () => {
  const revision = 'sha256:abcdef0123456789';
  const projected = projectHistoryEntry('sess-dup', revision, 0, [
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo 1' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok 1', is_error: false }] },
    { role: 'user', content: 'turn 2' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'bash', input: { command: 'echo 2' } }] },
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
  ]);
  const toolItems = projected.filter((item) => item.type === 'tool');
  expect(toolItems.map((item) => [item.tool?.callId, item.tool?.status, item.text])).toEqual([
    ['call_1', 'success', 'ok 1'],
    ['call_1', 'error', KODAX_INTERRUPTED_TOOL_RESULT_MARKER],
  ]);
});
