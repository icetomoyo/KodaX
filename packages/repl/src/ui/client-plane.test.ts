import { describe, expect, it } from 'vitest';
import type {
  ClientInteraction,
  ClientInteractionResponse,
  ClientSessionView,
  ClientViewItem,
} from '@kodax-ai/coding/client-contract';
import { CANCELLED_TOOL_RESULT_MESSAGE, isSessionRecoveryCandidateError, type AskUserAnswer } from '@kodax-ai/coding';
import { ToolCallStatus } from './types.js';
import { isTranscriptItemVisible, resolveTranscriptSelectionOffset } from './utils/transcript-scroll-controller.js';
import { buildTranscriptToolInputCopyText, buildTranscriptCopyText, searchTranscriptItems } from './utils/transcript-search.js';
import { buildTranscriptRows, buildHistoryItemTranscriptSections, buildTranscriptRenderModel, getVisibleTranscriptRows } from './utils/transcript-layout.js';
import {
  answerClientPlaneInteraction,
  clientViewToHistoryItems,
  ClientRunDetachedError,
  isClientRunDetachedError,
  readClientPlaneItemText,
  readClientPlaneHistory,
  readLastAssistantReply,
  readFrozenClientPlaneItems,
  runClientPlaneRound,
  followClientPlaneRun,
  formatRunSummary,
  trackRunSummaryAnchors,
  viewCarriesInput,
  viewRunsActive,
  withPendingClientEcho,
  type ClientPlaneDialogSurface,
  type ClientRoundOutcome,
  type InkClientPlane,
} from './client-plane.js';

function viewItem(overrides: Partial<ClientViewItem> & Pick<ClientViewItem, 'id' | 'type' | 'text'>): ClientViewItem {
  return { timestamp: 1_700_000_000_000, ...overrides };
}

describe('Run summary line', () => {
  it('says how long the Run worked, on which model and how much it wrote, and when it was stopped', () => {
    const summary = { startedAt: 0, endedAt: 242_000, model: 'glm-5.3', outputTokens: 41_200 };
    expect(formatRunSummary({ phase: 'completed', summary })).toBe('Worked for 4m 02s · glm-5.3 · ↓41k');
    expect(formatRunSummary({ phase: 'cancelled', summary: { startedAt: 0, endedAt: 9_000 } })).toBe('Worked for 9.0s · interrupted');
    expect(formatRunSummary({ phase: 'completed' })).toBeUndefined();
  });

  it('follows the last item of its Run', () => {
    const line = { id: 'r1:summary', type: 'info' as const, text: 'Worked for 2s', timestamp: 0 };
    const items = clientViewToHistoryItems([
      viewItem({ id: 'u1', type: 'user', text: 'a', sourceRunId: 'r1' }),
      viewItem({ id: 'a1', type: 'assistant', text: 'b', sourceRunId: 'r1' }),
      viewItem({ id: 'u2', type: 'user', text: 'c', sourceRunId: 'r2' }),
    ], { runSummaries: new Map([['r1', { item: line }]]) });
    expect(items.map(item => item.id)).toEqual(['u1', 'a1', 'r1:summary', 'u2']);
  });

  // Saved items lose their Run id once the next Run starts, while a tool item
  // may keep it; placing by Run id then moved or dropped the line.
  it('stays under its answer after the saved items lose their Run id', () => {
    const lines = new Map([['r1', { item: { id: 'r1:summary', type: 'info' as const, text: 'Worked for 2s', timestamp: 0 } }]]);
    trackRunSummaryAnchors(lines, [
      viewItem({ id: 'u1', type: 'user', text: 'a' }),
      viewItem({ id: 't1', type: 'tool', text: 'ran', sourceRunId: 'r1' }),
      viewItem({ id: 'a1', type: 'assistant', text: 'b', sourceRunId: 'r1' }),
    ]);
    const saved = [
      viewItem({ id: 'u1', type: 'user', text: 'a' }),
      viewItem({ id: 't1', type: 'tool', text: 'ran', sourceRunId: 'r1' }),
      viewItem({ id: 'a1', type: 'assistant', text: 'b' }),
      viewItem({ id: 'u2', type: 'user', text: 'c' }),
      viewItem({ id: 'a2', type: 'assistant', text: 'd', sourceRunId: 'r2' }),
    ];
    trackRunSummaryAnchors(lines, saved);
    expect(clientViewToHistoryItems(saved, { runSummaries: lines }).map(item => item.id))
      .toEqual(['u1', 't1', 'a1', 'r1:summary', 'u2', 'a2']);
  });
});

describe('clientViewToHistoryItems (T17)', () => {
  it('scrolls a search hit inside folded reads to their Explored line', () => {
    const items = clientViewToHistoryItems([
      ...Array.from({ length: 20 }, (_, index) => viewItem({
        id: `tool-${index}`, type: 'tool', text: `unique-result-${index}`,
        tool: { callId: `call-${index}`, name: 'read', status: 'success', inputText: JSON.stringify({ path: `file-${index}.ts` }) },
      })),
      viewItem({ id: 'later', type: 'assistant', text: 'Later output\n'.repeat(30) }),
    ]);
    const [match] = searchTranscriptItems(items, 'unique-result-19');
    expect(match?.itemId).toBe('tool-19');
    const renderModel = buildTranscriptRenderModel({ items, viewportWidth: 100, windowed: true });
    const options = { items, renderModel, terminalWidth: 100, transcriptMaxLines: 1000,
      viewportRows: 8, itemId: match!.itemId };
    expect(renderModel.sections[0]!.rows[0]).toMatchObject({ text: 'Explored read 20 files' });
    const offset = resolveTranscriptSelectionOffset(options);
    const visibleRows = getVisibleTranscriptRows(renderModel.rows, 8, offset);
    expect(visibleRows.find(row => row.itemIds?.includes('tool-19'))?.text).toBe('Explored read 20 files');
    expect(isTranscriptItemVisible({ ...options, visibleRows })).toBe(true);
  });
  it('locates, expands, and copies the middle original item in a Ran 3 commands digest', () => {
    const tools = clientViewToHistoryItems(['first', 'middle', 'last'].map(id => viewItem({
      id, type: 'tool', text: `needle-${id}`,
      tool: { callId: `call-${id}`, name: 'bash', status: 'success', inputText: '{"command":"git status"}' },
    })));
    const items = [...tools, ...clientViewToHistoryItems([viewItem({
      id: 'later', type: 'assistant', text: 'Later output\n'.repeat(30),
    })])];
    const [match] = searchTranscriptItems(items, 'needle-middle');
    expect(match?.itemId).toBe('middle');
    const renderModel = buildTranscriptRenderModel({ items, viewportWidth: 100, windowed: true });
    expect(renderModel.rows.map(row => row.text).join('\n')).toContain('Ran 3 commands');
    const options = { items, renderModel, terminalWidth: 100, transcriptMaxLines: 1000,
      viewportRows: 8, itemId: match!.itemId };
    const offset = resolveTranscriptSelectionOffset(options);
    expect(offset).toBeGreaterThan(0);
    const visibleRows = getVisibleTranscriptRows(renderModel.rows, 8, offset);
    expect(isTranscriptItemVisible({ ...options, visibleRows })).toBe(true);
    expect(visibleRows.find(row => row.text.includes('Ran 3 commands'))?.itemIds).toContain('middle');
    const selected = items.find(item => item.id === match!.itemId);
    expect(buildTranscriptCopyText(selected)).toContain('Output: needle-middle');
    expect(buildTranscriptCopyText(selected)).not.toContain('needle-last');
    expect(buildTranscriptToolInputCopyText(selected)).toBe('Tool: bash\n{"command":"git status"}');
    const expanded = buildHistoryItemTranscriptSections(items, 100, 1000, false, new Set([match!.itemId]));
    expect(expanded.find(section => section.itemIds?.includes('middle'))?.rows.map(row => row.text).join('\n'))
      .toContain('needle-middle');
  });
  it('folds adjacent Host tool items into one digest while keeping item reads separate', async () => {
    const source = ['first', 'second'].map(id => viewItem({
      id, type: 'tool', text: 'same output', totalTextLength: 16,
      tool: { callId: `call-${id}`, name: 'bash', status: 'success',
        inputText: '{"command":"git status"}' },
    }));
    const items = clientViewToHistoryItems(source);
    expect(items.map(item => item.id)).toEqual(['first', 'second']);
    const rows = buildHistoryItemTranscriptSections(items, 100).flatMap(section => section.rows);
    expect(rows.filter(row => row.text === 'Ran 2 commands')).toHaveLength(1);
    const digestRow = rows.find(row => row.text === 'Ran 2 commands');
    expect(digestRow).toMatchObject({ itemId: 'first', itemIds: ['first', 'second'] });
    expect(buildTranscriptToolInputCopyText(items.find(item => item.id === digestRow?.itemId)))
      .toBe('Tool: bash\n{"command":"git status"}');
    const expandedText = buildHistoryItemTranscriptSections(items, 100, 1000, false, new Set(['second']))
      .flatMap(section => section.rows).map(row => row.text);
    expect(expandedText.filter(text => text === 'Ran git status')).toHaveLength(2);
    const separated = buildHistoryItemTranscriptSections([items[0]!, { id: 'answer', type: 'assistant', text: 'Between tools', timestamp: 0 }, items[1]!], 100);
    expect(separated.flatMap(section => section.rows).filter(row => row.text === 'Ran git status')).toHaveLength(2);
    const readIds: string[] = [];
    const expanded = await readFrozenClientPlaneItems({ readItem: async (_session, id) => {
      readIds.push(id);
      return { id, text: `full ${id} body`.padEnd(16), offset: 0, totalLength: 16 };
    } }, 'session', items);
    expect(readIds).toEqual(['first', 'second']);
    expect(expanded[0]?.type === 'tool_group' && expanded[0].tools[0]?.output).toBe('full first body ');
    expect(expanded[1]?.type === 'tool_group' && expanded[1].tools[0]?.output).toBe('full second body');
  });
  it('searches and copies the complete frozen stream without later appended characters', async () => {
    const items = clientViewToHistoryItems([viewItem({
      id: 'stream', type: 'assistant', text: 'snapshot', textOffset: 6, totalTextLength: 14,
    })], { activeRunId: 'run' });
    const expanded = await readFrozenClientPlaneItems({ readItem: async () => ({
      id: 'stream', text: 'Early snapshot LATER', offset: 0, totalLength: 20,
    }) }, 'session', items);
    expect(expanded).toMatchObject([{ id: 'stream', text: 'Early snapshot', isStreaming: true }]);
    expect(expanded[0]?.totalTextLength).toBeUndefined();
    expect(items).toMatchObject([{ text: 'snapshot', textOffset: 6, totalTextLength: 14 }]);
  });
  it('reads a captured multi-page prefix while the live stream continues to grow', async () => {
    const prefix = 'a'.repeat(65_536);
    const items = clientViewToHistoryItems([viewItem({ id: 'growing', type: 'assistant',
      text: 'frozen-tail', textOffset: prefix.length, totalTextLength: prefix.length + 11,
    })]);
    let reads = 0;
    const expanded = await readFrozenClientPlaneItems({ readItem: async (_session, id, options) => {
      reads += 1;
      return typeof options === 'object' && options.offset === prefix.length
        ? { id, text: 'frozen-tailLATER', offset: prefix.length, totalLength: prefix.length + 16 }
        : { id, text: prefix, offset: 0, totalLength: prefix.length + 11, nextOffset: prefix.length };
    } }, 'session', items);
    expect(expanded).toMatchObject([{ text: `${prefix}frozen-tail` }]);
    expect(reads).toBe(2);
  });
  it('stops frozen content paging when transcript browsing is cancelled', async () => {
    const controller = new AbortController();
    let reads = 0;
    const items = clientViewToHistoryItems([viewItem({ id: 'cancelled-read', type: 'assistant',
      text: 'tail', textOffset: 65_536, totalTextLength: 65_540,
    })]);
    await expect(readFrozenClientPlaneItems({ readItem: async (_session, id) => {
      reads += 1;
      controller.abort(new Error('Left transcript'));
      return { id, text: 'a'.repeat(65_536), offset: 0, totalLength: 65_540, nextOffset: 65_536 };
    } }, 'session', items, controller.signal)).rejects.toThrow('Left transcript');
    expect(reads).toBe(1);
  });
  it('rejects a changed captured suffix rather than replacing the frozen text', async () => {
    const items = clientViewToHistoryItems([viewItem({ id: 'changed', type: 'assistant',
      text: 'old', textOffset: 7, totalTextLength: 10,
    })]);
    await expect(readFrozenClientPlaneItems({ readItem: async () => ({
      id: 'changed', text: 'prefix new', offset: 0, totalLength: 10,
    }) }, 'session', items)).rejects.toThrow('Frozen transcript content changed');
  });
  it.each(['before-read', 'between-pages'] as const)('rejects hidden-prefix revisions %s while expanding a frozen item', async stage => {
    const prefix = 'a'.repeat(65_536);
    const items = clientViewToHistoryItems([viewItem({ id: 'revised-prefix', type: 'assistant',
      text: 'tail', textOffset: prefix.length, totalTextLength: prefix.length + 4, textRevision: 0,
    })]);
    let reads = 0;
    await expect(readFrozenClientPlaneItems({ readItem: async (_session, id, options) => {
      reads += 1;
      const offset = typeof options === 'object' ? options.offset ?? 0 : 0;
      return { id, text: offset === 0 ? prefix : 'tail', offset, totalLength: prefix.length + 4,
        ...(offset === 0 ? { nextOffset: prefix.length } : {}),
        ...{ textRevision: stage === 'before-read' || offset > 0 ? 1 : 0 },
      };
    } }, 'session', items)).rejects.toThrow('Transcript content changed');
    expect(reads).toBe(stage === 'before-read' ? 1 : 2);
  });
  it('rejects a frozen draft after restart when the committed body has revision zero again', async () => {
    const memo = { entries: new Map() };
    const draft = viewItem({ id: 'restarted', type: 'assistant', text: 'tail', textOffset: 4, totalTextLength: 8,
      outputState: 'draft', textRevision: 0 });
    const frozen = clientViewToHistoryItems([draft], { memo });
    const current = clientViewToHistoryItems([{ ...draft, outputState: 'committed' }], { memo });
    expect(current[0]).not.toBe(frozen[0]);
    const reader = { readItem: async () => ({ id: 'restarted', text: 'NEW tail', offset: 0, totalLength: 8,
      textRevision: 0, ...{ outputState: 'committed' as const },
    }) };
    await expect(readFrozenClientPlaneItems(reader, 'session', frozen)).rejects.toThrow('Transcript content changed');
    await expect(readFrozenClientPlaneItems(reader, 'session', current)).resolves.toMatchObject([{ text: 'NEW tail' }]);
  });
  it('renders a Host command and, expanded, its result', () => {
    const items = clientViewToHistoryItems([viewItem({
      id: 'bash-details', type: 'tool', text: 'Command: git status\nExit: 0\nworking tree clean',
      tool: { callId: 'bash-call', name: 'bash', status: 'success',
        inputText: JSON.stringify({ command: 'git status', description: 'Inspect working tree' }),
        startedAt: 1000, endedAt: 3800 },
    })]);
    const text = buildTranscriptRows({ items, viewportWidth: 100 })
      .map((row) => row.text).join('\n');
    expect(text).toContain('Ran git status');
    expect(text).not.toContain('working tree clean');
    const expanded = buildTranscriptRows({ items, viewportWidth: 100, showDetailedTools: true })
      .map((row) => row.text).join('\n');
    expect(expanded).toContain('working tree clean');
  });
  it('loads older pages and full bounded text for transcript search', async () => {
    const plane = {
      readItem: async () => null,
      readHistory: async (_sessionId: string, options?: { cursor?: string }) => options?.cursor
        ? { revision: 'r', items: [viewItem({ id: 'old', type: 'user', text: 'old question' })], oversized: [] }
        : { revision: 'r', nextCursor: 'older', items: [viewItem({ id: 'new', type: 'assistant', text: 'tail', totalTextLength: 18 })], oversized: [] },
      readHistoryEntry: async () => ({ id: 'new', text: 'middle needle tail', offset: 0, totalLength: 18 }),
    };
    const items = await readClientPlaneHistory(plane, 's');
    expect(items.map((item) => item.id)).toEqual(['old', 'new']);
    expect(items[1]).toMatchObject({ text: 'middle needle tail', historyItemId: 'new' });
  });
  it('keeps full tool arguments in a frozen history snapshot for later copying', async () => {
    const plane = {
      readItem: async () => null,
      readHistory: async () => ({ revision: 'r', oversized: [], items: [viewItem({
        id: 'tool', type: 'tool', text: 'done', tool: { callId: 'c', name: 'read', status: 'success',
          inputText: '{"p', totalInputLength: 19 },
      })] }),
      readHistoryEntry: async () => ({ id: 'tool', text: '{"path":"full.txt"}', offset: 0, totalLength: 19 }),
    };
    const [item] = await readClientPlaneHistory(plane, 's');
    expect(buildTranscriptToolInputCopyText(item)).toBe('Tool: read\n{"path":"full.txt"}');
    expect(item?.totalInputLength).toBeUndefined();
  });
  it('reads the newest assistant reply in full, from the Host when the view holds its tail', async () => {
    const view = (items: ClientViewItem[]) => ({ session: { id: 's' }, items }) as unknown as ClientSessionView;
    const readItem = async (_sessionId: string, itemId: string) =>
      ({ id: itemId, text: 'the whole reply', offset: 0, totalLength: 15 });
    expect(await readLastAssistantReply({ readItem }, view([
      viewItem({ id: 'u', type: 'user', text: 'q' }),
      viewItem({ id: 'a1', type: 'assistant', text: 'first' }),
      viewItem({ id: 'a2', type: 'assistant', text: 'reply', textOffset: 10, totalTextLength: 15 }),
      viewItem({ id: 'i', type: 'info', text: 'a notice after the reply' }),
    ]))).toBe('the whole reply');
    expect(await readLastAssistantReply({ readItem }, view([
      viewItem({ id: 'a', type: 'assistant', text: 'short' }),
    ]))).toBe('short');
    // The newest turn has no reply yet: an older reply is not the one to copy.
    expect(await readLastAssistantReply({ readItem }, view([
      viewItem({ id: 'a', type: 'assistant', text: 'old' }),
      viewItem({ id: 'u', type: 'user', text: 'next question' }),
    ]))).toBeUndefined();
  });
  it('rejects incomplete content instead of returning a successfully copied preview', async () => {
    const readItem = async (_sessionId: string, itemId: string, options?: { offset?: number }) =>
      options?.offset ? null : { id: itemId, text: 'first', offset: 0, totalLength: 10, nextOffset: 5 };
    await expect(readClientPlaneItemText({ readItem }, 's', 'a')).rejects.toThrow('unavailable');
  });
  it('preserves bounded content coordinates and copyable raw tool arguments', () => {
    const items = clientViewToHistoryItems([
      viewItem({ id: 'long-answer', type: 'assistant', text: 'last words', textOffset: 8990, totalTextLength: 9000 }),
      viewItem({ id: 'tool-raw', type: 'tool', text: '', tool: {
        callId: 'call-raw', name: 'read', status: 'success', inputText: '{"path":"a.txt"}',
      } }),
    ]);
    expect(items[0]).toMatchObject({ textOffset: 8990, totalTextLength: 9000 });
    expect(buildTranscriptToolInputCopyText(items[1])).toBe('Tool: read\n{"path":"a.txt"}');
  });
  it('maps every display item kind onto the Ink render model', () => {
    const items = clientViewToHistoryItems([
      viewItem({ id: 'u1', type: 'user', text: 'Ship it.' }),
      viewItem({ id: 'a1', type: 'assistant', text: 'Done.', compactText: 'Done…' }),
      viewItem({ id: 't1', type: 'thinking', text: 'Reasoning…' }),
      viewItem({ id: 'e1', type: 'error', text: 'Provider failed.' }),
      viewItem({ id: 'v1', type: 'event', text: 'Retried.', icon: '↻' }),
      viewItem({ id: 'i1', type: 'info', text: 'Context compacted.' }),
      viewItem({ id: 'h1', type: 'hint', text: 'Press ? for help.' }),
      viewItem({ id: 's1', type: 'sidecar', text: 'Verifier says revise.' }),
      viewItem({ id: 'm1', type: 'system', text: 'Session resumed.' }),
    ]);

    expect(items.map((item) => [item.type, item.id])).toEqual([
      ['user', 'u1'],
      ['assistant', 'a1'],
      ['thinking', 't1'],
      ['error', 'e1'],
      ['event', 'v1'],
      ['info', 'i1'],
      ['hint', 'h1'],
      ['sidecar', 's1'],
      ['system', 'm1'],
    ]);
    expect(items[1]).toMatchObject({ text: 'Done.', compactText: 'Done…', timestamp: 1_700_000_000_000 });
    expect(items[4]).toMatchObject({ icon: '↻' });
  });

  it('carries when thinking ended, and marks thinking of the active Run that has not ended', () => {
    const items = clientViewToHistoryItems([
      viewItem({ id: 'done', type: 'thinking', text: 'Earlier', sourceRunId: 'run', endedAt: 1_700_000_002_100 }),
      viewItem({ id: 'old', type: 'thinking', text: 'Saved without a span', sourceRunId: 'old-run' }),
      viewItem({ id: 'live', type: 'thinking', text: 'Still going', sourceRunId: 'run' }),
    ], { activeRunId: 'run' });
    expect(items[0]).toMatchObject({ endedAt: 1_700_000_002_100 });
    expect(items[0]).not.toHaveProperty('isStreaming');
    expect(items[1]).not.toHaveProperty('isStreaming');
    expect(items[2]).toMatchObject({ isStreaming: true });
    const settled = clientViewToHistoryItems([viewItem({ id: 'live', type: 'thinking', text: 'Still going', sourceRunId: 'run' })]);
    expect(settled[0]).not.toHaveProperty('isStreaming');
  });

  it('maps a tool item to a tool group with the view tool status and preview', () => {
    const [group] = clientViewToHistoryItems([
      viewItem({
        id: 'tool-1',
        type: 'tool',
        text: 'npm test output',
        tool: {
          callId: 'call-1',
          name: 'bash',
          status: 'success',
          inputText: 'npm test',
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_001_000,
        },
      }),
    ]);
    expect(group).toMatchObject({
      id: 'tool-1',
      type: 'tool_group',
      timestamp: 1_700_000_000_000,
      tools: [{
        id: 'call-1',
        name: 'bash',
        status: ToolCallStatus.Success,
        preview: 'npm test',
        output: 'npm test output',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_001_000,
      }],
    });
  });

  it('maps running tools to executing with live progress', () => {
    const [group] = clientViewToHistoryItems([
      viewItem({
        id: 'tool-2',
        type: 'tool',
        text: '',
        tool: { callId: 'call-2', name: 'bash', status: 'running', inputText: 'npm run dev', progress: 'booting' },
      }),
    ]);
    expect(group?.type === 'tool_group' && group.tools[0]).toMatchObject({
      id: 'call-2',
      status: ToolCallStatus.Executing,
      preview: 'npm run dev',
      progressLines: ['booting'],
    });
  });

  it('renders the MCP phase and percentage together on a running tool row', () => {
    const items = clientViewToHistoryItems([viewItem({ id: 'upload', type: 'tool', text: '',
      tool: { callId: 'one', name: 'mcp_call', status: 'running', progress: 'Uploading',
        progressValue: 1, progressTotal: 4 } })]);
    const rows = buildTranscriptRows({ items, viewportWidth: 100 });
    expect(rows.map(row => row.text).join('\n')).toContain('Uploading (25%)');
  });

  it.each([
    ['Indexing', 'Indexing (7)'], ['Progress 7', 'Progress 7'],
  ])('renders a counter without a total for %s', (message, expected) => {
    const [group] = clientViewToHistoryItems([viewItem({ id: 'scan', type: 'tool', text: '',
      tool: { callId: 'one', name: 'mcp_call', status: 'running', progress: message, progressValue: 7 } })]);
    expect(group?.type === 'tool_group' && group.tools[0]?.progressLines).toEqual([expected]);
  });

  it('maps awaiting_approval tools to the approval status', () => {
    const [group] = clientViewToHistoryItems([
      viewItem({
        id: 'tool-3',
        type: 'tool',
        text: '',
        tool: { callId: 'call-3', name: 'bash', status: 'awaiting_approval', inputText: 'rm -rf /tmp/x' },
      }),
    ]);
    expect(group?.type === 'tool_group' && group.tools[0]?.status).toBe(ToolCallStatus.AwaitingApproval);
  });

  describe('pending input echo', () => {
    const echo = { sessionId: 's1', inputId: 'in-1', text: 'show me now' };
    const sessionView = (overrides: Partial<ClientSessionView> = {}): ClientSessionView => ({
      session: { id: 's1', title: 't' },
      items: [viewItem({ id: 'a1', type: 'assistant', text: 'earlier answer' })],
      settings: {}, queue: [], interactions: [], runs: [], ...overrides,
    }) as unknown as ClientSessionView;

    it('shows the submitted text under the Host row identity until the Host view carries the input', () => {
      const view = sessionView();
      const items = withPendingClientEcho(clientViewToHistoryItems(view.items), view, echo);
      expect(items.at(-1)).toMatchObject({ id: 's1:input:in-1', type: 'user', text: 'show me now', inputId: 'in-1' });
      expect(viewCarriesInput(view, 'in-1')).toBe(false);
    });

    it.each([
      ['as its own user item', { items: [viewItem({ id: 's1:input:in-1', type: 'user', text: 'show me now', inputId: 'in-1' })] }],
      ['merged into another user item', { items: [viewItem({ id: 's1:input:in-0', type: 'user', text: 'a\nb', inputId: 'in-0', inputIds: ['in-0', 'in-1'] })] }],
      ['as a queued input', { queue: [{ inputId: 'in-1', text: 'show me now', enqueuedAt: 1 }] }],
    ])('steps aside once the Host view carries the input %s', (_label, overrides) => {
      const view = sessionView(overrides as Partial<ClientSessionView>);
      const history = clientViewToHistoryItems(view.items);
      expect(viewCarriesInput(view, 'in-1')).toBe(true);
      expect(withPendingClientEcho(history, view, echo)).toBe(history);
    });

    it('never shows an echo in another session view', () => {
      const view = sessionView({ session: { id: 's2', title: 't' } } as Partial<ClientSessionView>);
      const history = clientViewToHistoryItems(view.items);
      expect(withPendingClientEcho(history, view, echo)).toBe(history);
      expect(withPendingClientEcho(history, view, undefined)).toBe(history);
    });
  });

  it('marks streaming only on the trailing assistant item while a run is active', () => {
    const view: ClientSessionView = {
      session: { id: 's1', title: 't' },
      items: [
        viewItem({ id: 'a1', type: 'assistant', text: 'earlier answer' }),
        viewItem({ id: 'u1', type: 'user', text: 'again?' }),
        viewItem({ id: 'a2', type: 'assistant', text: 'partial answer' }),
      ],
      settings: {},
      queue: [],
      interactions: [],
      runs: [{ runId: 'r1', phase: 'running' }],
    } as unknown as ClientSessionView;
    const items = clientViewToHistoryItems(view.items, { activeRunId: 'r1' });
    expect(items[0]).not.toHaveProperty('isStreaming');
    expect(items[2]).toMatchObject({ type: 'assistant', isStreaming: true });
  });

  it('marks bounded suffix text so truncation is visible', () => {
    const [group] = clientViewToHistoryItems([
      viewItem({
        id: 'tool-9',
        type: 'tool',
        text: 'tail of a long output',
        totalTextLength: 9_999,
        tool: { callId: 'call-9', name: 'bash', status: 'success', inputText: 'npm run build' },
      }),
    ]);
    expect(group?.type === 'tool_group' && group.tools[0]?.output).toBe(
      'tail of a long output' + String.fromCharCode(10) + '[truncated]',
    );
  });

  it('reuses mapped items while their fingerprint is unchanged', () => {
    const memo = { entries: new Map() };
    const source = [
      viewItem({ id: 'a1', type: 'assistant', text: 'answer' }),
      viewItem({ id: 'e1', type: 'error', text: 'boom' }),
    ];
    const first = clientViewToHistoryItems(source, { memo });
    // Structurally equal clones (fresh identities, same content) reuse the
    // mapped HistoryItem references instead of allocating new ones.
    const cloned = source.map((item) => ({ ...item, tool: item.tool ? { ...item.tool } : undefined }));
    const second = clientViewToHistoryItems(cloned, { memo });
    expect(second[0]).toBe(first[0]);
    expect(second[1]).toBe(first[1]);
    // A changed item remaps.
    const grown = [{ ...source[0]!, text: 'answer grows' }, source[1]!];
    const third = clientViewToHistoryItems(grown, { memo });
    expect(third[0]).not.toBe(first[0]);
    expect(third[1]).toBe(first[1]);
  });

  it('invalidates only the revised item when a bounded hidden prefix changes', async () => {
    const memo = { entries: new Map() };
    const stable = viewItem({ id: 'stable', type: 'assistant', text: 'previous answer' });
    const bounded = viewItem({ id: 'revised', type: 'assistant', text: 'tail', textOffset: 4, totalTextLength: 8,
      outputId: 'logical-output', textRevision: 0 });
    const first = clientViewToHistoryItems([stable, bounded], { memo });
    const next = clientViewToHistoryItems([stable, { ...bounded, textRevision: 1 }], { memo });
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
    expect(next[1]).toMatchObject({ outputId: 'logical-output', textRevision: 1 });
    const repeated = clientViewToHistoryItems([stable, { ...bounded, textRevision: 1 }], { memo });
    expect(repeated[1]).toBe(next[1]);
    const expanded = await readFrozenClientPlaneItems({ readItem: async () => ({
      id: 'revised', text: 'NEW tail', offset: 0, totalLength: 8, ...{ textRevision: 1 },
    }) }, 'session', next.slice(1));
    expect(expanded[0]).toMatchObject({ text: 'NEW tail', textRevision: 1 });
  });

  it('remaps the trailing assistant item when its run turns terminal (T27 review)', () => {
    const memo = { entries: new Map() };
    const streaming = clientViewToHistoryItems(
      [viewItem({ id: 'a1', type: 'assistant', text: 'abc' })],
      { memo, activeRunId: 'r1' },
    );
    expect(streaming[0]).toMatchObject({ isStreaming: true });
    // Same text, same length — but the run ended, so the stale
    // streaming-marked item must not be reused.
    const terminal = clientViewToHistoryItems(
      [viewItem({ id: 'a1', type: 'assistant', text: 'abc' })],
      { memo },
    );
    expect(terminal[0]).not.toBe(streaming[0]);
    expect(terminal[0]).not.toMatchObject({ isStreaming: true });
  });

  it('remaps items whose text changed with an equal length (T27 review)', () => {
    const memo = { entries: new Map() };
    const first = clientViewToHistoryItems(
      [viewItem({ id: 'u1', type: 'user', text: 'abcdef' })],
      { memo },
    );
    const swapped = clientViewToHistoryItems(
      [viewItem({ id: 'u1', type: 'user', text: 'xyzklm' })],
      { memo },
    );
    expect(swapped[0]).not.toBe(first[0]);
    expect(swapped[0]).toMatchObject({ text: 'xyzklm' });
  });
});

describe('viewRunsActive (T17)', () => {
  const base: ClientSessionView = {
    session: { id: 's1', title: 't' },
    items: [],
    settings: {},
    queue: [],
    interactions: [],
    runs: [],
  } as unknown as ClientSessionView;

  it('reports no active run for an empty or terminal-only run list', () => {
    expect(viewRunsActive(base)).toBeUndefined();
    expect(viewRunsActive({
      ...base,
      runs: [
        { runId: 'r1', phase: 'completed' },
        { runId: 'r2', phase: 'failed' },
      ],
    } as unknown as ClientSessionView)).toBeUndefined();
  });

  it('reports the active run id for live phases', () => {
    const active = viewRunsActive({
      ...base,
      runs: [
        { runId: 'r1', phase: 'completed' },
        { runId: 'r2', phase: 'running' },
      ],
    } as unknown as ClientSessionView);
    expect(active).toBe('r2');
    expect(viewRunsActive({
      ...base,
      runs: [{ runId: 'r3', phase: 'waiting_user_input' }],
    } as unknown as ClientSessionView)).toBe('r3');
  });
});

describe('answerClientPlaneInteraction (T17)', () => {
  function interaction(kind: 'question', options: { question: string; options?: string[] }): ClientInteraction;
  function interaction(kind: 'question_input', options: { question: string; default?: string }): ClientInteraction;
  function interaction(kind: 'permission', options: {
    toolName: string; reason?: string; grantSuggestions?: { id: string; kind: 'session' | 'persistent'; label: string }[];
  }): ClientInteraction;
  function interaction(kind: 'question_multi', options: { questions: { question: string }[] }): ClientInteraction;
  function interaction(kind: ClientInteraction['kind'], options: unknown): ClientInteraction {
    return {
      requestId: `req-${kind}`,
      sessionId: 's1',
      runId: 'r1',
      createdAt: '2026-09-07T00:00:00.000Z',
      kind,
      options,
      ...(kind === 'permission' ? {} : { expiresAt: '2026-09-07T00:05:00.000Z' }),
    } as ClientInteraction;
  }

  function planeWith(responses: ClientInteractionResponse[], accepted = true): InkClientPlane & { calls: ClientInteractionResponse[] } {
    const calls: ClientInteractionResponse[] = [];
    return {
      calls,
      executeTool: async () => { throw new Error('Unexpected tool invocation'); },
      cancelSession: async () => { throw new Error('Unexpected Session Stop'); },
      activeRun: async () => undefined,
      submit: () => Promise.resolve({}),
      withdraw: () => Promise.resolve(undefined),
      awaitRun: () => Promise.resolve({ phase: 'completed' }),
      stop: () => Promise.resolve(undefined),
      observe: () => Promise.resolve(() => undefined),
      readItem: () => Promise.resolve(null),
      respondInteraction: (_requestId, response) => {
        calls.push(response);
        responses.push(response);
        return Promise.resolve(accepted);
      },
    };
  }

  const baseSurface: ClientPlaneDialogSurface = {
    question: () => Promise.resolve('yes' as AskUserAnswer),
    questionMulti: () => Promise.resolve({ 'Deploy?' : 'later' }),
    questionInput: () => Promise.resolve('typed'),
    permission: () => Promise.resolve({ confirmed: true }),
  };

  it.each(['question', 'question_multi', 'question_input'] as const)(
    'submits explicit skip but never a local timeout for %s', async kind => {
      for (const reason of ['skipped', 'non_interactive', 'timeout'] as const) {
        const plane = planeWith([]);
        const surface: ClientPlaneDialogSurface = {
          ...baseSurface,
          question: async () => ({ unanswered: true, reason }),
          questionMulti: async () => ({ unanswered: true, reason }),
          questionInput: async () => ({ unanswered: true, reason }),
        };
        const pending = kind === 'question_multi'
          ? interaction(kind, { questions: [] })
          : kind === 'question_input' ? interaction(kind, { question: 'Optional?' })
            : interaction(kind, { question: 'Optional?' });
        expect(await answerClientPlaneInteraction(plane, pending, surface)).toBe(reason !== 'timeout');
        expect(plane.calls).toEqual(reason === 'timeout' ? []
          : reason === 'non_interactive' ? [{ kind: 'skip', reason }] : [{ kind: 'skip' }]);
      }
    },
  );

  it.each(['question', 'question_multi', 'question_input', 'permission'] as const)(
    'does not submit a %s answer when observation cleanup aborts the dialog', async (kind) => {
      const plane = planeWith([]);
      const controller = new AbortController();
      const surface: ClientPlaneDialogSurface = {
        question: async () => { controller.abort(); return CANCELLED_TOOL_RESULT_MESSAGE as AskUserAnswer; },
        questionMulti: async () => { controller.abort(); return undefined; },
        questionInput: async () => { controller.abort(); return undefined; },
        permission: async () => { controller.abort(); return { confirmed: false }; },
      };
      const pending = kind === 'permission' ? interaction(kind, { toolName: 'bash' })
        : kind === 'question_multi' ? interaction(kind, { questions: [{ question: 'A?' }] })
          : kind === 'question_input' ? interaction(kind, { question: 'Name?' })
            : interaction(kind, { question: 'Ship?' });
      expect(await answerClientPlaneInteraction(plane, pending, surface, controller.signal)).toBe(false);
      expect(plane.calls).toEqual([]);
    },
  );

  it('does not open an interaction after its observation has already closed', async () => {
    const plane = planeWith([]);
    const question = vi.fn(baseSurface.question);
    const controller = new AbortController();
    controller.abort();
    expect(await answerClientPlaneInteraction(plane, interaction('question', { question: 'Ship?' }),
      { ...baseSurface, question }, controller.signal)).toBe(false);
    expect(question).not.toHaveBeenCalled();
    expect(plane.calls).toEqual([]);
  });

  it('answers a question with the dialog selection', async () => {
    const plane = planeWith([]);
    const accepted = await answerClientPlaneInteraction(
      plane, interaction('question', { question: 'Ship?' }), baseSurface,
    );
    expect(accepted).toBe(true);
    expect(plane.calls[0]).toEqual({ kind: 'question', answer: 'yes' });
  });

  it('maps a dismissed question dialog to skip', async () => {
    const plane = planeWith([]);
    await answerClientPlaneInteraction(
      plane,
      interaction('question', { question: 'Ship?' }),
      { ...baseSurface, question: () => Promise.resolve(CANCELLED_TOOL_RESULT_MESSAGE as AskUserAnswer) },
    );
    expect(plane.calls[0]).toEqual({ kind: 'skip' });
  });

  it('maps multi-question ESC to skip and answers to the record', async () => {
    const cancelledPlane = planeWith([]);
    await answerClientPlaneInteraction(
      cancelledPlane,
      interaction('question_multi', { questions: [{ question: 'A?' }, { question: 'B?' }] }),
      { ...baseSurface, questionMulti: () => Promise.resolve(undefined) },
    );
    expect(cancelledPlane.calls[0]).toEqual({ kind: 'skip' });

    const plane = planeWith([]);
    await answerClientPlaneInteraction(
      plane,
      interaction('question_multi', { questions: [{ question: 'A?' }] }),
      baseSurface,
    );
    expect(plane.calls[0]).toEqual({ kind: 'question_multi', answers: { 'Deploy?': 'later' } });
  });

  it('maps a text question answer and its ESC to skip', async () => {
    const plane = planeWith([]);
    await answerClientPlaneInteraction(
      plane, interaction('question_input', { question: 'Name?' }), baseSurface,
    );
    expect(plane.calls[0]).toEqual({ kind: 'question_input', text: 'typed' });

    const cancelledPlane = planeWith([]);
    await answerClientPlaneInteraction(
      cancelledPlane,
      interaction('question_input', { question: 'Name?' }),
      { ...baseSurface, questionInput: () => Promise.resolve(undefined) },
    );
    expect(cancelledPlane.calls[0]).toEqual({ kind: 'skip' });
  });

  it('resolves a permission decision from the confirm result and suggestions', async () => {
    const plane = planeWith([]);
    await answerClientPlaneInteraction(
      plane,
      interaction('permission', {
        toolName: 'bash',
        grantSuggestions: [
          { id: 'g1', kind: 'session', label: 'npm scripts' },
          { id: 'g2', kind: 'persistent', label: 'npm scripts forever' },
        ],
      }),
      { ...baseSurface, permission: () => Promise.resolve({ confirmed: true, runtimeGrantKind: 'session' }) },
    );
    expect(plane.calls[0]).toEqual({
      kind: 'permission',
      decision: { type: 'allow_session', suggestionId: 'g1' },
    });

    const rejectedPlane = planeWith([]);
    await answerClientPlaneInteraction(
      rejectedPlane,
      interaction('permission', { toolName: 'bash' }),
      { ...baseSurface, permission: () => Promise.resolve({ confirmed: false }) },
    );
    expect(rejectedPlane.calls[0]).toEqual({
      kind: 'permission',
      decision: { type: 'reject', reason: 'User rejected the tool call.' },
    });
  });

  it('propagates a not-accepted response as false', async () => {
    const plane = planeWith([], false);
    await expect(answerClientPlaneInteraction(
      plane, interaction('question', { question: 'Ship?' }), baseSurface,
    )).resolves.toBe(false);
  });
});

describe('runClientPlaneRound queue chain (T17)', () => {
  interface ScriptedPlaneLog {
    readonly stops: string[];
    readonly withdraws: string[];
    readonly submissions: { readonly inputId: string; readonly delivery?: string }[];
  }

  function scriptedPlane(script: {
    readonly firstAcceptance: { readonly runId?: string };
    readonly activeRun: readonly (string | undefined)[];
    readonly outcomes: Readonly<Record<string, ClientRoundOutcome>>;
    readonly onAwait?: (runId: string) => void;
  }): InkClientPlane & ScriptedPlaneLog {
    const stops: string[] = [];
    const withdraws: string[] = [];
    const submissions: { inputId: string; delivery?: string }[] = [];
    let activeRunIndex = 0;
    return {
      stops,
      executeTool: async () => { throw new Error('Unexpected tool invocation'); },
      cancelSession: async () => { throw new Error('Unexpected Session Stop'); },
      withdraws,
      submissions,
      submit: (input) => {
        submissions.push({
          inputId: input.inputId,
          ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
          ...(input.inputArtifacts !== undefined ? { inputArtifacts: input.inputArtifacts } : {}),
        });
        return Promise.resolve(script.firstAcceptance);
      },
      withdraw: (_sessionId, inputId) => {
        withdraws.push(inputId);
        return Promise.resolve('withdrawn input');
      },
      awaitRun: (_sessionId, runId) => {
        script.onAwait?.(runId);
        const outcome = script.outcomes[runId];
        if (!outcome) throw new Error(`No scripted outcome for run ${runId}`);
        return Promise.resolve(outcome);
      },
      stop: (runId) => {
        stops.push(runId);
        return Promise.resolve(undefined);
      },
      activeRun: () => {
        const value = script.activeRun[activeRunIndex];
        if (activeRunIndex < script.activeRun.length - 1) activeRunIndex += 1;
        return Promise.resolve(value);
      },
      observe: () => Promise.resolve(() => undefined),
      readItem: () => Promise.resolve(null),
      respondInteraction: () => Promise.resolve(true),
    };
  }

  it('waits for the queued input to start its run and returns that result', async () => {
    const plane = scriptedPlane({
      firstAcceptance: {},
      activeRun: [undefined, 'r9'],
      outcomes: { r9: { phase: 'completed', result: { success: true, lastText: 'queued answer', messages: [], sessionId: 's1' } } },
    });
    const result = await runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Later.' });
    expect(plane.submissions[0]).toMatchObject({ inputId: expect.stringMatching(/^ink-/) });
    expect(result.lastText).toBe('queued answer');
  });

  it('reports each Run it follows once that Run ends', async () => {
    const summary = { startedAt: 0, endedAt: 1_000, model: 'm' };
    const plane = scriptedPlane({ firstAcceptance: { runId: 'r1' }, activeRun: [undefined],
      outcomes: { r1: { phase: 'completed', summary, result: { success: true, lastText: 'ok', messages: [], sessionId: 's1' } } } });
    const settled: [string, ClientRoundOutcome][] = [];
    await runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Go.', onRunSettled: (runId, outcome) => settled.push([runId, outcome]) });
    expect(settled).toEqual([['r1', expect.objectContaining({ summary })]]);
  });

  it('announces the input identity and text before the submission reaches the Host', async () => {
    const plane = scriptedPlane({ firstAcceptance: { runId: 'r1' }, activeRun: [undefined],
      outcomes: { r1: { phase: 'completed', result: { success: true, lastText: 'ok', messages: [], sessionId: 's1' } } } });
    const announced: { inputId: string; text: string; submittedBefore: number }[] = [];
    await runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Echo me.',
      onSubmitting: (input) => announced.push({ ...input, submittedBefore: plane.submissions.length }) });
    expect(announced).toEqual([{ inputId: plane.submissions[0]!.inputId, text: 'Echo me.', submittedBefore: 0 }]);
  });

  it('follows a command Run without another submission and stops that same Run on Escape', async () => {
    const controller = new AbortController();
    const plane = scriptedPlane({ firstAcceptance: { runId: 'duplicate' }, activeRun: ['unrelated'],
      outcomes: { command: { phase: 'cancelled' } }, onAwait: () => controller.abort() });
    const result = await followClientPlaneRun({ plane, sessionId: 's1', runId: 'command',
      abortSignal: controller.signal });
    expect(result.interrupted).toBe(true);
    expect(plane.submissions).toEqual([]);
    expect(plane.withdraws).toEqual([]);
    expect(plane.stops).toEqual(['command']);
  });

  it('keeps following a command while a queued input runs, and stops the continuation', async () => {
    const controller = new AbortController();
    const awaited: string[] = [];
    const plane = scriptedPlane({ firstAcceptance: {}, activeRun: ['continuation'],
      outcomes: {
        command: { phase: 'completed', result: { success: true, lastText: 'first', messages: [], sessionId: 's1' } },
        continuation: { phase: 'cancelled' },
      }, onAwait: (runId) => {
        awaited.push(runId);
        if (runId === 'command') {
          void plane.submit({ sessionId: 's1', inputId: 'follow-up', text: 'Next task', delivery: 'after_turn' });
        } else controller.abort();
      } });
    const result = await followClientPlaneRun({ plane, sessionId: 's1', runId: 'command',
      abortSignal: controller.signal });
    expect(awaited).toEqual(['command', 'continuation']);
    expect(plane.submissions).toEqual([{ inputId: 'follow-up', delivery: 'after_turn' }]);
    expect(plane.stops).toEqual(['continuation']);
    expect(result.interrupted).toBe(true);
  });

  it.each([
    { mode: 'command', displayedAtAbort: 'continuation', accepted: true },
    { mode: 'command', displayedAtAbort: 'continuation', accepted: false },
    { mode: 'command', displayedAtAbort: 'command', accepted: false },
    { mode: 'input', displayedAtAbort: 'continuation', accepted: true },
    { mode: 'input', displayedAtAbort: 'continuation', accepted: false },
    { mode: 'input', displayedAtAbort: 'command', accepted: false },
  ])('freezes the displayed $displayedAtAbort in $mode at abort when stop accepted=$accepted despite a later unrelated Run', async ({ mode, displayedAtAbort, accepted }) => {
    const controller = new AbortController();
    const plane = scriptedPlane({ firstAcceptance: { runId: 'command' }, activeRun: ['unrelated'], outcomes: {} });
    let displayed = displayedAtAbort;
    let finishCommand: ((outcome: ClientRoundOutcome) => void) | undefined;
    const completed: ClientRoundOutcome = { phase: 'completed',
      result: { success: true, lastText: 'first', messages: [], sessionId: 's1' } };
    const awaited: string[] = [];
    plane.awaitRun = (_sessionId, runId) => {
      awaited.push(runId);
      return runId !== 'command' ? Promise.resolve({ phase: 'cancelled' })
        : new Promise((resolve) => { finishCommand = resolve; });
    };
    plane.stop = async (runId) => {
      plane.stops.push(runId);
      finishCommand?.(completed);
      displayed = 'unrelated';
      return { runId, sessionId: 's1', accepted,
        state: 'submitted', outcome: 'stopped', phase: runId === 'command' ? 'completed' : 'running' };
    };
    const input = { plane, sessionId: 's1', abortSignal: controller.signal, getDisplayedRunId: () => displayed };
    const pending = mode === 'command' ? followClientPlaneRun({ ...input, runId: 'command' })
      : runClientPlaneRound({ ...input, prompt: 'Run task' });
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(plane.stops).toEqual([displayedAtAbort]);
    expect(awaited).toEqual(displayedAtAbort === 'command' ? ['command'] : ['command', 'continuation']);
    expect(result.interrupted === true).toBe(displayedAtAbort === 'continuation');
    expect(plane.submissions).toHaveLength(mode === 'command' ? 0 : 1);
  });

  it.each([
    { mode: 'command', phase: 'failed' }, { mode: 'command', phase: 'unknown' },
    { mode: 'input', phase: 'failed' }, { mode: 'input', phase: 'unknown' },
  ])('preserves $phase errors even with a residual result in the $mode path', async ({ mode, phase }) => {
    const plane = scriptedPlane({ firstAcceptance: { runId: 'r1' }, activeRun: [], outcomes: {
      r1: { phase, error: 'Settlement could not be confirmed',
        result: { success: true, lastText: 'Residual output', messages: [], sessionId: 's1' } },
    } });
    const pending = mode === 'command'
      ? followClientPlaneRun({ plane, sessionId: 's1', runId: 'r1' })
      : runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Run task' });
    await expect(pending).rejects.toThrow('Settlement could not be confirmed');
  });

  // Issue 450: the REPL's recovery offer reads the Host's history-rejection fact from the thrown error.
  it.each(['command', 'input'])('carries a history rejection on the %s error', async mode => {
    const plane = scriptedPlane({ firstAcceptance: { runId: 'r1' }, activeRun: [], outcomes: {
      r1: { phase: 'failed', error: 'Provider rejected the request.', failureDetail: { failureKind: 'upstream', stage: 'transport',
        providerErrorCode: 'upstream_client_error', safeMessage: 'Provider rejected the request.', historyRejected: true } },
    } });
    const pending = mode === 'command'
      ? followClientPlaneRun({ plane, sessionId: 's1', runId: 'r1' })
      : runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Run task' });
    const error = await pending.then(() => undefined, (reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(isSessionRecoveryCandidateError(error as Error, 5)).toBe(true);
  });

  it('forwards prompt input artifacts with the submission (T27 review)', async () => {
    const plane = scriptedPlane({
      firstAcceptance: { runId: 'r1' },
      activeRun: [],
      outcomes: { r1: { phase: 'completed', result: { success: true, lastText: 'ok', messages: [], sessionId: 's1' } } },
    });
    await runClientPlaneRound({
      plane,
      sessionId: 's1',
      prompt: 'describe the screenshot',
      inputArtifacts: [{
        kind: 'image',
        path: 'C:/shots/screen.png',
        mediaType: 'image/png',
        source: 'clipboard',
      }],
    });
    expect(plane.submissions[0]).toMatchObject({ inputId: expect.stringMatching(/^ink-/) });
    expect((plane.submissions[0] as { inputArtifacts?: unknown }).inputArtifacts).toEqual([{
      kind: 'image',
      path: 'C:/shots/screen.png',
      mediaType: 'image/png',
      source: 'clipboard',
    }]);
  });

  it('follows the continuation run the Host starts for queued batches', async () => {
    const plane = scriptedPlane({
      firstAcceptance: { runId: 'r1' },
      activeRun: ['r2'],
      outcomes: {
        r1: { phase: 'completed', result: { success: true, lastText: 'first', messages: [], sessionId: 's1' } },
        r2: { phase: 'completed', result: { success: true, lastText: 'second', messages: [], sessionId: 's1' } },
      },
    });
    const result = await runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Go.' });
    expect(result.lastText).toBe('second');
  });

  it('stops the run currently in the chain when aborted mid-continuation', async () => {
    const controller = new AbortController();
    const plane = scriptedPlane({
      firstAcceptance: { runId: 'r1' },
      activeRun: ['r2'],
      outcomes: {
        r1: { phase: 'completed', result: { success: true, lastText: 'first', messages: [], sessionId: 's1' } },
        r2: { phase: 'cancelled' },
      },
      onAwait: (runId) => {
        if (runId === 'r2' && !controller.signal.aborted) controller.abort();
      },
    });
    const result = await runClientPlaneRound({
      plane, sessionId: 's1', prompt: 'Go.', abortSignal: controller.signal,
    });
    expect(result.interrupted).toBe(true);
    expect(plane.stops).toEqual(['r2']);
  });

  it('withdraws the queued input when aborted before any run starts', async () => {
    const controller = new AbortController();
    const plane = scriptedPlane({
      firstAcceptance: {},
      activeRun: [undefined],
      outcomes: {},
    });
    controller.abort();
    const result = await runClientPlaneRound({
      plane, sessionId: 's1', prompt: 'Later.', abortSignal: controller.signal,
    });
    expect(result.interrupted).toBe(true);
    expect(plane.withdraws).toEqual([plane.submissions[0]!.inputId]);
    expect(plane.stops).toEqual([]);
  });

  it('withdraws its queued input instead of stopping the displayed unrelated Run before admission', async () => {
    const controller = new AbortController();
    const plane = scriptedPlane({ firstAcceptance: {}, activeRun: [], outcomes: {} });
    plane.activeRun = async () => { controller.abort(); return 'unrelated'; };
    const pending = runClientPlaneRound({ plane, sessionId: 's1', prompt: 'Later.',
      abortSignal: controller.signal, getDisplayedRunId: () => 'unrelated' });
    await expect(pending).resolves.toMatchObject({ interrupted: true });
    expect(plane.withdraws).toEqual([plane.submissions[0]!.inputId]);
    expect(plane.stops).toEqual([]);
  });

  it('detaches runClientPlaneRound mid-run without stopping or withdrawing the Host run', async () => {
    const detach = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const plane = scriptedPlane({ firstAcceptance: { runId: 'r-live' }, activeRun: [], outcomes: {} });
    plane.awaitRun = async (_sessionId, _runId, signal) => {
      seenSignal = signal;
      return await new Promise<ClientRoundOutcome>(() => {
        // Simulates a long-running Host run that continues in background after client detaches.
      });
    };

    const pending = runClientPlaneRound({
      plane,
      sessionId: 's1',
      prompt: 'Long task',
      detachSignal: detach.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach.abort();

    const err = await pending.then(() => undefined, (reason: unknown) => reason);
    expect(err).toBeInstanceOf(ClientRunDetachedError);
    expect(isClientRunDetachedError(err)).toBe(true);
    expect(seenSignal).toBe(detach.signal);
    expect(plane.stops).toEqual([]);
    expect(plane.withdraws).toEqual([]);
  });

  it('detaches followClientPlaneRun mid-run without stopping the Host run', async () => {
    const detach = new AbortController();
    const plane = scriptedPlane({ firstAcceptance: {}, activeRun: [], outcomes: {} });
    plane.awaitRun = async () => await new Promise<ClientRoundOutcome>(() => {});

    const pending = followClientPlaneRun({
      plane,
      sessionId: 's1',
      runId: 'r-cmd',
      detachSignal: detach.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    detach.abort();

    await expect(pending).rejects.toBeInstanceOf(ClientRunDetachedError);
    expect(plane.stops).toEqual([]);
    expect(plane.withdraws).toEqual([]);
  });

  it('detaches a queued input before run admission without withdrawing it from the Host queue', async () => {
    const detach = new AbortController();
    const plane = scriptedPlane({ firstAcceptance: {}, activeRun: [], outcomes: {} });
    plane.activeRun = async () => {
      detach.abort();
      return undefined;
    };

    const pending = runClientPlaneRound({
      plane,
      sessionId: 's1',
      prompt: 'Queued follow-up',
      detachSignal: detach.signal,
    });
    await expect(pending).rejects.toBeInstanceOf(ClientRunDetachedError);
    expect(plane.stops).toEqual([]);
    expect(plane.withdraws).toEqual([]);
  });
});
