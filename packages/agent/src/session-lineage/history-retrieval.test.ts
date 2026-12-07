import { describe, expect, it } from 'vitest';
import type { KodaXMessage } from '@kodax-ai/llm';

import { COMPACTED_HISTORY_RECOVERY_GUIDANCE, COMPACTION_SUMMARY_PREFIX } from './compaction/compaction.js';
import {
  applySessionCompaction,
  createSessionLineage,
  forkSessionLineage,
  getSessionMessagesFromLineage,
  rewindSessionLineage,
  setSessionLineageActiveEntry,
} from './kodax-session-lineage.js';
import type { KodaXSessionMessageEntry } from '../types.js';
import {
  readSessionHistoryEntry,
  searchSessionHistory,
  searchSessionHistoryCooperatively,
} from './history-retrieval.js';

function compactedFixture() {
  const oldMessages: KodaXMessage[] = [
    { role: 'user', content: '请检查权限测试输出捕获为什么失败' },
    {
      role: 'assistant',
      content: '根因是 Windows 管道重定向与测试进程退出码组合错误。',
    },
    {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'tool-old',
        name: 'bash',
        input: { command: 'npx vitest run permission' },
      }],
    },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tool-old',
        content: 'Test Files 2 passed; Tests 17 passed',
      }],
    },
  ];
  const lineage = applySessionCompaction(
    createSessionLineage(oldMessages),
    [
      {
        role: 'user',
        content: '[对话历史摘要]\n\n已检查权限测试。',
        _synthetic: true,
        _source: 'compaction-checkpoint',
      },
      { role: 'user', content: '继续检查当前实现' },
    ],
    { summary: '已检查权限测试。', tokensBefore: 90_000, tokensAfter: 20_000 },
  );
  return { lineage, oldMessages };
}

describe('FEATURE_272 durable Session history retrieval', () => {
  it('reads the same searched evidence after normal tool-message appends without weakening the global snapshot check', () => {
    const { lineage } = compactedFixture();
    const found = searchSessionHistory(lineage, { query: 'Tests 17 passed' });
    const hit = found.hits[0]!;
    const extended = createSessionLineage([
      ...getSessionMessagesFromLineage(lineage),
      { role: 'assistant', content: [{ type: 'tool_use', id: 'history-search', name: 'session_history_search', input: { query: 'Tests 17 passed' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'history-search', content: JSON.stringify(found) }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'history-read', name: 'session_history_read', input: { entry_id: hit.entryId } }] },
    ], lineage);
    const read = readSessionHistoryEntry(extended, { entryId: hit.entryId, revision: hit.entryRevision ?? found.revision });
    expect(read).toMatchObject({ status: 'ok', content: expect.stringContaining('Tests 17 passed') });
    expect(hit.entryRevision).toMatch(/^entry:sha256:/);
    expect(readSessionHistoryEntry(extended, { entryId: hit.entryId, revision: found.revision })).toMatchObject({ status: 'stale' });
  });

  it.each<{ label: string; change: (entry: KodaXSessionMessageEntry) => KodaXSessionMessageEntry }>([
    { label: 'content', change: entry => ({ ...entry, message: { ...entry.message, content: 'corrected public evidence' } }) },
    { label: 'physical origin', change: entry => ({ ...entry, sourceEntryId: 'different-source-entry' }) },
    { label: 'logical identity', change: entry => ({ ...entry, logicalId: 'different-logical-entry' }) },
    { label: 'timestamp', change: entry => ({ ...entry, timestamp: '2026-10-31T00:00:00.000Z' }) },
    { label: 'parent', change: entry => ({ ...entry, parentId: null }) },
    { label: 'message source', change: entry => ({ ...entry, message: { ...entry.message, _source: 'tool-feedback' } }) },
  ])('rejects changed entry $label and supplies a version only for a new explicit read', ({ change }) => {
    const { lineage } = compactedFixture();
    const hit = searchSessionHistory(lineage, { query: 'Tests 17 passed' }).hits[0]!;
    const changed = { ...lineage, entries: lineage.entries.map(entry => entry.id === hit.entryId && entry.type === 'message' ? change(entry) : entry) };
    const stale = readSessionHistoryEntry(changed, { entryId: hit.entryId, revision: hit.entryRevision });
    expect(stale.status).toBe('stale');
    expect(stale).not.toHaveProperty('content');
    if (stale.status !== 'stale') throw new Error('Expected changed evidence rejection');
    expect(stale.entryRevision).toMatch(/^entry:sha256:/);
    expect(stale.entryRevision).not.toBe(hit.entryRevision);
    expect(readSessionHistoryEntry(changed, { entryId: hit.entryId, revision: stale.entryRevision }).status).toBe('ok');
  });

  it('keeps an entry version across appends while paging and rejects amended later chunks', () => {
    const { lineage } = compactedFixture();
    const hit = searchSessionHistory(lineage, { query: 'Tests 17 passed' }).hits[0]!;
    const first = readSessionHistoryEntry(lineage, { entryId: hit.entryId, revision: hit.entryRevision, maxChars: 18 });
    if (first.status !== 'ok') throw new Error('Expected first chunk');
    const extended = createSessionLineage([...getSessionMessagesFromLineage(lineage), { role: 'assistant', content: 'First chunk received.' }], lineage);
    const second = readSessionHistoryEntry(extended, { entryId: hit.entryId, revision: first.entryRevision, offset: first.nextOffset! });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') throw new Error('Expected continuation');
    expect(first.content + second.content).toBe('[tool_result tool-old] Test Files 2 passed; Tests 17 passed');
    expect(second.entryRevision).toBe(first.entryRevision);
    const amended = { ...extended, entries: extended.entries.map(entry => entry.id === hit.entryId && entry.type === 'message'
      ? { ...entry, message: { ...entry.message, content: 'replaced evidence' } } : entry) };
    expect(readSessionHistoryEntry(amended, { entryId: hit.entryId, revision: first.entryRevision, offset: first.nextOffset! })).toMatchObject({ status: 'stale' });
  });

  it('does not let entry versions recover removed, forked or newly hidden evidence', () => {
    const lineage = createSessionLineage([{ role: 'user', content: 'first evidence' }, { role: 'assistant', content: 'target evidence' }]);
    const hit = searchSessionHistory(lineage, { query: 'target evidence', scope: 'all', role: 'assistant' }).hits[0]!;
    const forked = forkSessionLineage(lineage)!;
    expect(readSessionHistoryEntry(forked, { entryId: hit.entryId, revision: hit.entryRevision }).status).toBe('not_found');
    const clone = searchSessionHistory(forked, { query: 'target evidence', scope: 'all', role: 'assistant' }).hits[0]!;
    expect(readSessionHistoryEntry(forked, { entryId: clone.entryId, revision: hit.entryRevision }).status).toBe('stale');
    const rewound = rewindSessionLineage(lineage, lineage.entries[0]!.id)!;
    expect(readSessionHistoryEntry(rewound, { entryId: hit.entryId, revision: hit.entryRevision }).status).toBe('not_found');
    for (const message of [{ role: 'system' as const, content: 'target evidence' },
      { role: 'assistant' as const, content: '[compacted]' },
      { role: 'assistant' as const, _source: 'compaction-checkpoint' as const, content: 'target evidence' }]) {
      const hidden = { ...lineage, entries: lineage.entries.map(entry => entry.id === hit.entryId ? { ...entry, message } : entry) };
      expect(readSessionHistoryEntry(hidden, { entryId: hit.entryId, revision: hit.entryRevision })).toMatchObject({ status: 'not_found' });
    }
  });

  it('retains entry evidence across compaction without changing legacy global revisions', () => {
    const lineage = createSessionLineage([{ role: 'user', content: 'retained exact evidence' }]);
    const found = searchSessionHistory(lineage, { query: 'retained exact evidence', scope: 'all' });
    const hit = found.hits[0]!;
    const compacted = applySessionCompaction(lineage, [{ role: 'user', content: 'active tail' }], { summary: 'Earlier evidence archived' });
    expect(readSessionHistoryEntry(compacted, { entryId: hit.entryId, revision: hit.entryRevision })).toMatchObject({ status: 'ok', content: 'retained exact evidence' });
    expect(readSessionHistoryEntry(compacted, { entryId: hit.entryId, revision: found.revision })).toMatchObject({ status: 'stale' });
    expect(searchSessionHistory(compacted, { query: 'retained exact evidence' }).hits[0]?.entryRevision).toBe(hit.entryRevision);
  });

  it('ranks compacted Unicode phrase, assistant explanation, and tool evidence with stable citations', () => {
    const { lineage } = compactedFixture();

    const user = searchSessionHistory(lineage, { query: '权限测试输出捕获', limit: 5 });
    expect(user.hits[0]).toMatchObject({
      role: 'user',
      active: false,
      snippet: expect.stringContaining('权限测试输出捕获'),
      citation: expect.stringMatching(/^session-history:entry_/),
    });

    const assistant = searchSessionHistory(lineage, {
      query: 'Windows 管道重定向',
      role: 'assistant',
    });
    expect(assistant.hits[0]?.snippet).toContain('Windows 管道重定向');

    const tool = searchSessionHistory(lineage, { query: 'Tests 17 passed' });
    expect(tool.hits[0]).toMatchObject({ source: 'tool', active: false });
    const oldUser = lineage.entries.find(
      (entry) => entry.type === 'message' && entry.message.content === '请检查权限测试输出捕获为什么失败',
    );
    expect(oldUser?.logicalId).toBeTruthy();
    expect(searchSessionHistory(lineage, { query: oldUser?.logicalId ?? '' }).hits[0]).toMatchObject({
      entryId: oldUser?.id,
      logicalId: oldUser?.logicalId,
    });
    expect(user.revision).toMatch(/^sha256:/);
  });

  it('defaults to compacted history but can include the active tail explicitly', () => {
    const { lineage } = compactedFixture();

    expect(searchSessionHistory(lineage, { query: '继续检查当前实现' }).hits).toEqual([]);
    expect(searchSessionHistory(lineage, {
      query: '继续检查当前实现',
      scope: 'all',
    }).hits[0]).toMatchObject({ active: true });
  });

  it('reads cited entry content in bounded chunks and rejects a stale revision', () => {
    const { lineage } = compactedFixture();
    const found = searchSessionHistory(lineage, { query: '管道重定向' });
    const entryId = found.hits[0]!.entryId;

    const first = readSessionHistoryEntry(lineage, {
      entryId,
      revision: found.revision,
      offset: 0,
      maxChars: 18,
    });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') throw new Error('expected readable history entry');
    expect(first.content.length).toBeGreaterThan(0);
    expect(first.nextOffset).toBe(18);

    const stale = readSessionHistoryEntry(lineage, {
      entryId,
      revision: 'sha256:stale',
    });
    expect(stale).toMatchObject({ status: 'stale', revision: found.revision });
  });

  it('invalidates a revision when lineage topology or source metadata changes', () => {
    const { lineage } = compactedFixture();
    const found = searchSessionHistory(lineage, { query: 'Tests 17 passed' });
    const entryId = found.hits[0]!.entryId;
    const changed = {
      ...lineage,
      entries: lineage.entries.map((entry) => entry.id === entryId
        ? { ...entry, sourceEntryId: 'entry_changed_source' }
        : entry),
    };
    const changedRevision = searchSessionHistory(changed, { query: 'Tests 17 passed' }).revision;

    expect(changedRevision).not.toBe(found.revision);
    expect(readSessionHistoryEntry(changed, {
      entryId,
      revision: found.revision,
    })).toMatchObject({ status: 'stale', revision: changedRevision });
  });

  it('does not make hidden reasoning searchable or readable through the model evidence plane', () => {
    const lineage = applySessionCompaction(
      createSessionLineage([{
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'private chain secret phrase', signature: 'sig' },
          { type: 'text', text: 'public conclusion' },
        ],
      }]),
      [{ role: 'user', content: '[对话历史摘要]\n\nDone', _synthetic: true }],
      { summary: 'Done' },
    );

    expect(searchSessionHistory(lineage, { query: 'private chain secret phrase' }).hits).toEqual([]);
    const publicHit = searchSessionHistory(lineage, { query: 'public conclusion' }).hits[0]!;
    const read = readSessionHistoryEntry(lineage, { entryId: publicHit.entryId });
    expect(read.status).toBe('ok');
    if (read.status === 'ok') {
      expect(read.content).toContain('public conclusion');
      expect(read.content).not.toContain('private chain secret phrase');
      expect(read.redactedBlockCount).toBe(1);
    }
  });

  it('excludes host instructions and old synthetic checkpoints from recovery search', () => {
    const first = applySessionCompaction(
      createSessionLineage([
        { role: 'system', content: 'host-only marker SYS-44' },
        {
          role: 'user',
          content: '[对话历史摘要]\nlegacy synthetic marker LEGACY-CHECKPOINT-44',
          _synthetic: true,
        },
        { role: 'user', content: 'genuine marker USER-44' },
      ]),
      [{
        role: 'user',
        content: '[Conversation compacted]\nsynthetic marker CHECKPOINT-44',
        _synthetic: true,
        _source: 'compaction-checkpoint',
      }],
      { summary: 'synthetic marker CHECKPOINT-44' },
    );
    const lineage = applySessionCompaction(
      first,
      [{ role: 'user', content: 'active tail' }],
      { summary: 'second summary' },
    );

    expect(searchSessionHistory(lineage, { query: 'SYS-44', scope: 'all' }).hits).toEqual([]);
    expect(searchSessionHistory(lineage, { query: 'CHECKPOINT-44', scope: 'all' }).hits).toEqual([]);
    expect(searchSessionHistory(lineage, {
      query: 'LEGACY-CHECKPOINT-44',
      scope: 'all',
    }).hits).toEqual([]);
    expect(searchSessionHistory(lineage, { query: 'USER-44' }).hits[0]).toMatchObject({ role: 'user' });

    const excludedEntries = lineage.entries.filter(
      (entry) => entry.type === 'message'
        && (entry.message.role === 'system'
          || (typeof entry.message.content === 'string'
            && entry.message.content.includes('CHECKPOINT-44'))),
    );
    expect(excludedEntries.length).toBeGreaterThan(0);
    for (const entry of excludedEntries) {
      expect(readSessionHistoryEntry(lineage, { entryId: entry.id })).toMatchObject({
        status: 'not_found',
      });
    }
  });

  it('does not score legacy placeholders through short random entry-id fragments', () => {
    const lineage = applySessionCompaction(
      createSessionLineage([{
        role: 'assistant',
        content: [{ type: 'text', text: '[compacted]' }],
      }]),
      [{ role: 'user', content: 'active tail' }],
      { summary: 'summary' },
    );
    const placeholder = lineage.entries.find(
      (entry) => entry.type === 'message'
        && Array.isArray(entry.message.content)
        && entry.message.content[0]?.type === 'text'
        && entry.message.content[0].text === '[compacted]',
    );
    expect(placeholder).toBeDefined();
    expect(searchSessionHistory(lineage, { query: '0.7.74', scope: 'all' }).hits).toEqual([]);
    expect(readSessionHistoryEntry(lineage, { entryId: placeholder!.id })).toMatchObject({
      status: 'not_found',
    });
  });

  it('cooperatively observes cancellation during history indexing and scoring', async () => {
    const lineage = createSessionLineage(Array.from(
      { length: 200 },
      (_, index): KodaXMessage => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: `search checkpoint ${index} ${'evidence '.repeat(100)}`,
      }),
    ));
    const cancelled = new Error('search cancelled');
    let shouldCancel = false;
    let yields = 0;
    let checkpoints = 0;
    let cancellationArmed = false;

    await expect(searchSessionHistoryCooperatively(
      lineage,
      { query: 'search checkpoint', scope: 'all' },
      {
        revision: 'test-revision',
        checkpoint() {
          checkpoints += 1;
          if (checkpoints === 100) {
            cancellationArmed = true;
            setTimeout(() => {
              shouldCancel = true;
            }, 0);
          }
          if (shouldCancel) throw cancelled;
        },
        async yieldControl() {
          yields += 1;
          await new Promise<void>((resolve) => setImmediate(resolve));
        },
      },
    )).rejects.toBe(cancelled);
    expect(cancellationArmed).toBe(true);
    expect(yields).toBeGreaterThan(1);
  });

  it('keeps cooperative search results identical to the synchronous API', async () => {
    const timestamp = '2026-07-30T01:02:03.000Z';
    const lineage = createSessionLineage([
      { role: 'user', content: 'same score search target', timestamp },
      { role: 'assistant', content: 'same score search target', timestamp },
      {
        role: 'assistant',
        content: [{
          type: 'tool_use',
          id: 'tool-parity',
          name: 'read',
          input: { path: 'same score search target' },
        }],
        timestamp,
      },
    ]);
    const options = {
      query: 'same score search target',
      scope: 'all' as const,
      limit: 20,
    };
    const expected = searchSessionHistory(lineage, options);
    const actual = await searchSessionHistoryCooperatively(
      lineage,
      options,
      {
        revision: expected.revision,
        checkpoint() {},
        async yieldControl() {
          await new Promise<void>((resolve) => setImmediate(resolve));
        },
      },
    );

    expect(actual).toEqual(expected);
  });

  it('rejects unbounded cooperative queries without limiting large transcript entries', async () => {
    const control = {
      revision: 'test-revision',
      checkpoint() {},
      async yieldControl() {
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };
    const lineage = createSessionLineage([{
      role: 'assistant',
      content: 'searchable',
    }]);
    await expect(searchSessionHistoryCooperatively(
      lineage,
      { query: 'x'.repeat(16 * 1024 + 1), scope: 'all' },
      control,
    )).rejects.toMatchObject({
      code: 'invalid_params',
      data: { resource: 'query' },
    });
    await expect(searchSessionHistoryCooperatively(
      lineage,
      {
        query: Array.from({ length: 129 }, (_, index) => `term${index}`).join(' '),
        scope: 'all',
      },
      control,
    )).rejects.toMatchObject({
      code: 'invalid_params',
      data: { resource: 'query_terms' },
    });

    const largeEntry = createSessionLineage([{
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: 'large-tool',
        name: 'read',
        input: { content: `${'x'.repeat(512 * 1024)} searchable-tail` },
      }],
    }]);
    await expect(searchSessionHistoryCooperatively(
      largeEntry,
      { query: 'searchable-tail', scope: 'all' },
      control,
    )).resolves.toMatchObject({
      hits: [{ entryId: largeEntry.entries[0]?.id }],
    });
  });

  it('reports how many entries match beyond the returned hits', async () => {
    const lineage = createSessionLineage([
      { role: 'assistant', content: 'build failed on lint' },
      { role: 'assistant', content: 'build failed on typecheck' },
      { role: 'assistant', content: 'build failed on tests' },
      { role: 'assistant', content: 'build started' },
      { role: 'assistant', content: 'the build is green' },
      { role: 'assistant', content: 'unrelated note' },
    ]);
    const options = { query: 'build failed', scope: 'all' as const, limit: 1 };
    const result = searchSessionHistory(lineage, options);
    expect(result.hits).toHaveLength(1);
    expect(result).toMatchObject({ totalHits: 5, exactHits: 3 });
    const cooperative = await searchSessionHistoryCooperatively(lineage, options, {
      revision: result.revision,
      checkpoint() {},
      async yieldControl() {},
    });
    expect(cooperative).toMatchObject({ totalHits: 5, exactHits: 3 });
  });

  it('can leave earlier history-tool calls and results out of the searched evidence', () => {
    const historyTools = ['session_history_search', 'session_history_read'];
    const lineage = applySessionCompaction(
      createSessionLineage([
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'Tests 17 passed' }] },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Looking up Tests 17 passed again.' },
            { type: 'tool_use', id: 'echo-search', name: 'session_history_search', input: { query: 'Tests 17 passed' } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'echo-search', content: '{"hits":[{"snippet":"Tests 17 passed"}]}' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'echo-read', name: 'session_history_read', input: { entry_id: 'Tests 17 passed' } }] },
      ]),
      [{ role: 'user', content: 'active tail', _synthetic: true, _source: 'compaction-checkpoint' }],
      { summary: 'checked tests' },
    );

    expect(searchSessionHistory(lineage, { query: 'Tests 17 passed' }).totalHits).toBe(4);
    const filtered = searchSessionHistory(lineage, { query: 'Tests 17 passed', excludeToolNames: historyTools });
    expect(filtered.totalHits).toBe(2);
    expect(filtered.hits.map(hit => hit.snippet)).toEqual(
      expect.arrayContaining(['[tool_result bash-1] Tests 17 passed', 'Looking up Tests 17 passed again.']),
    );
    const mixed = filtered.hits.find(hit => hit.snippet === 'Looking up Tests 17 passed again.')!;
    expect(readSessionHistoryEntry(lineage, { entryId: mixed.entryId, revision: mixed.entryRevision }))
      .toMatchObject({ status: 'ok', content: expect.stringContaining('[tool_use session_history_search]') });
  });

  it('excludes abandoned sibling branches from search, cooperative search, and entry reads', async () => {
    const base = createSessionLineage([
      { role: 'user', content: 'shared prompt BASE-101' },
      { role: 'assistant', content: 'abandoned secret draft ABANDONED-202' },
    ]);
    const abandonedHit = searchSessionHistory(base, { query: 'ABANDONED-202', scope: 'all' }).hits[0]!;
    expect(abandonedHit).toBeDefined();

    const switched = setSessionLineageActiveEntry(base, base.entries[0]!.id)!;
    const activeBranch = createSessionLineage([
      ...getSessionMessagesFromLineage(switched),
      { role: 'assistant', content: 'replacement answer ACTIVE-303' },
    ], switched);

    expect(searchSessionHistory(activeBranch, { query: 'ABANDONED-202', scope: 'compacted' }).hits).toEqual([]);
    expect(searchSessionHistory(activeBranch, { query: 'ABANDONED-202', scope: 'all' }).hits).toEqual([]);
    expect(searchSessionHistory(activeBranch, { query: 'ACTIVE-303', scope: 'all' }).hits).toHaveLength(1);

    const control = {
      revision: 'branch-revision',
      checkpoint() {},
      async yieldControl() {},
    };
    await expect(searchSessionHistoryCooperatively(
      activeBranch,
      { query: 'ABANDONED-202', scope: 'compacted' },
      control,
    )).resolves.toMatchObject({ hits: [], totalHits: 0 });
    await expect(searchSessionHistoryCooperatively(
      activeBranch,
      { query: 'ABANDONED-202', scope: 'all' },
      control,
    )).resolves.toMatchObject({ hits: [], totalHits: 0 });

    expect(readSessionHistoryEntry(activeBranch, { entryId: abandonedHit.entryId }))
      .toMatchObject({ status: 'not_found', entryId: abandonedHit.entryId });
    expect(readSessionHistoryEntry(activeBranch, {
      entryId: abandonedHit.entryId,
      revision: abandonedHit.entryRevision,
    })).toMatchObject({ status: 'not_found', entryId: abandonedHit.entryId });
  });

  it('keeps multi-round compacted active ancestors searchable while hiding branches abandoned before and after compaction', async () => {
    const start = createSessionLineage([
      { role: 'user', content: 'root context ROOT-1' },
      { role: 'assistant', content: 'pre-compaction abandoned PRE-DEAD-1' },
    ]);
    const preDeadId = start.entries[1]!.id;

    const selectedPre = setSessionLineageActiveEntry(start, start.entries[0]!.id)!;
    const preKept = createSessionLineage([
      ...getSessionMessagesFromLineage(selectedPre),
      { role: 'assistant', content: 'round one kept fact ROUND1-KEEP' },
    ], selectedPre);

    const compacted1 = applySessionCompaction(
      preKept,
      [{ role: 'user', content: 'round two kept fact ROUND2-KEEP' }],
      { summary: 'summary 1' },
    );

    const midWithAbandoned = createSessionLineage([
      ...getSessionMessagesFromLineage(compacted1),
      { role: 'assistant', content: 'mid abandoned MID-DEAD-2' },
    ], compacted1);
    const midDeadId = midWithAbandoned.activeEntryId!;

    const selectedMid = setSessionLineageActiveEntry(midWithAbandoned, compacted1.activeEntryId!)!;
    const midKept = createSessionLineage([
      ...getSessionMessagesFromLineage(selectedMid),
      { role: 'assistant', content: 'round two final fact ROUND2-FINAL' },
    ], selectedMid);

    const compacted2 = applySessionCompaction(
      midKept,
      [{ role: 'user', content: 'post-compaction active tail TAIL-NOW' }],
      { summary: 'summary 2' },
    );

    const postWithAbandoned = createSessionLineage([
      ...getSessionMessagesFromLineage(compacted2),
      { role: 'assistant', content: 'post abandoned POST-DEAD-3' },
    ], compacted2);
    const postDeadId = postWithAbandoned.activeEntryId!;

    const selectedPost = setSessionLineageActiveEntry(postWithAbandoned, compacted2.activeEntryId!)!;
    const finalLineage = createSessionLineage([
      ...getSessionMessagesFromLineage(selectedPost),
      { role: 'assistant', content: 'current live answer LIVE-NOW' },
    ], selectedPost);

    // Every compacted active ancestor across both compaction rounds stays reachable.
    for (const token of ['ROOT-1', 'ROUND1-KEEP', 'ROUND2-KEEP', 'ROUND2-FINAL']) {
      const found = searchSessionHistory(finalLineage, { query: token, scope: 'compacted' });
      expect(found.hits, `expected compacted hit for ${token}`).toHaveLength(1);
      expect(found.hits[0]?.active).toBe(false);
      expect(readSessionHistoryEntry(finalLineage, {
        entryId: found.hits[0]!.entryId,
        revision: found.hits[0]!.entryRevision,
      })).toMatchObject({ status: 'ok', content: expect.stringContaining(token) });
    }

    // Active tail entries remain in scope='all' only.
    expect(searchSessionHistory(finalLineage, { query: 'LIVE-NOW', scope: 'compacted' }).hits).toEqual([]);
    expect(searchSessionHistory(finalLineage, { query: 'LIVE-NOW', scope: 'all' }).hits).toHaveLength(1);

    // Abandoned branches from before, between, and after compactions stay invisible.
    for (const [token, deadId] of [
      ['PRE-DEAD-1', preDeadId],
      ['MID-DEAD-2', midDeadId],
      ['POST-DEAD-3', postDeadId],
    ] as const) {
      expect(searchSessionHistory(finalLineage, { query: token, scope: 'compacted' }).hits).toEqual([]);
      expect(searchSessionHistory(finalLineage, { query: token, scope: 'all' }).hits).toEqual([]);
      expect(readSessionHistoryEntry(finalLineage, { entryId: deadId })).toMatchObject({
        status: 'not_found',
        entryId: deadId,
      });
    }

    const cooperative = await searchSessionHistoryCooperatively(
      finalLineage,
      { query: 'ROUND1-KEEP', scope: 'compacted' },
      {
        revision: 'multi-round-rev',
        checkpoint() {},
        async yieldControl() {},
      },
    );
    expect(cooperative.hits).toHaveLength(1);
  });

  it('retains pre-compaction entries for legacy compactions lacking compactedFromEntryId while excluding later abandoned branches', () => {
    const { lineage } = compactedFixture();
    const legacy = {
      ...lineage,
      entries: lineage.entries.map((entry) => entry.type === 'compaction'
        ? { ...entry, compactedFromEntryId: undefined }
        : entry),
    };
    const compactionEntry = legacy.entries.find((entry) => entry.type === 'compaction')!;
    const withPostAbandoned = createSessionLineage([
      ...getSessionMessagesFromLineage(legacy),
      { role: 'assistant', content: 'legacy post abandoned LEGACY-DEAD' },
    ], legacy);
    const switchedBack = setSessionLineageActiveEntry(withPostAbandoned, compactionEntry.id)!;
    const finalLegacy = createSessionLineage([
      ...getSessionMessagesFromLineage(switchedBack),
      { role: 'assistant', content: 'legacy replacement LEGACY-LIVE' },
    ], switchedBack);

    expect(searchSessionHistory(finalLegacy, { query: 'Tests 17 passed', scope: 'compacted' }).hits).toHaveLength(1);
    expect(searchSessionHistory(finalLegacy, { query: 'LEGACY-DEAD', scope: 'all' }).hits).toEqual([]);
    expect(searchSessionHistory(finalLegacy, { query: 'LEGACY-LIVE', scope: 'all' }).hits).toHaveLength(1);
  });

  it('scopes attached compaction-checkpoint islands strictly to active branch ancestors', () => {
    const start = createSessionLineage([
      { role: 'user', content: 'attached root ATTACHED-ROOT' },
      { role: 'assistant', content: 'attached dead sibling ATTACHED-PRE-DEAD' },
    ]);
    const preDeadId = start.entries[1]!.id;
    const keptBranch = createSessionLineage([
      ...getSessionMessagesFromLineage(setSessionLineageActiveEntry(start, start.entries[0]!.id)!),
      { role: 'assistant', content: 'attached kept answer ATTACHED-KEPT' },
    ], setSessionLineageActiveEntry(start, start.entries[0]!.id)!);

    const summary = 'Attached checkpoint summary';
    const compacted = applySessionCompaction(
      keptBranch,
      [
        {
          role: 'user',
          content: `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTED_HISTORY_RECOVERY_GUIDANCE}`,
          _synthetic: true,
          _source: 'compaction-checkpoint',
        },
        { role: 'user', content: 'post checkpoint user ATTACHED-TAIL' },
      ],
      { summary },
    );
    const withPostDead = createSessionLineage([
      ...getSessionMessagesFromLineage(compacted),
      { role: 'assistant', content: 'post checkpoint dead ATTACHED-POST-DEAD' },
    ], compacted);
    const postDeadId = withPostDead.activeEntryId!;
    const switched = setSessionLineageActiveEntry(withPostDead, compacted.activeEntryId!)!;
    const finalLineage = createSessionLineage([
      ...getSessionMessagesFromLineage(switched),
      { role: 'assistant', content: 'post checkpoint live ATTACHED-LIVE' },
    ], switched);

    expect(searchSessionHistory(finalLineage, { query: 'ATTACHED-ROOT', scope: 'compacted' }).hits).toHaveLength(1);
    expect(searchSessionHistory(finalLineage, { query: 'ATTACHED-KEPT', scope: 'compacted' }).hits).toHaveLength(1);
    expect(searchSessionHistory(finalLineage, { query: 'ATTACHED-PRE-DEAD', scope: 'all' }).hits).toEqual([]);
    expect(searchSessionHistory(finalLineage, { query: 'ATTACHED-POST-DEAD', scope: 'all' }).hits).toEqual([]);
    expect(readSessionHistoryEntry(finalLineage, { entryId: preDeadId })).toMatchObject({ status: 'not_found' });
    expect(readSessionHistoryEntry(finalLineage, { entryId: postDeadId })).toMatchObject({ status: 'not_found' });
  });
});
