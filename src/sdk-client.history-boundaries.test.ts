import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type { KodaXMessage } from '@kodax-ai/agent';
import { FileSessionStorage } from '@kodax-ai/repl';
import { createKodaXRuntime, type KodaXRuntime } from "../tests/runtime-fixture.js";

async function withHistory(
  messages: KodaXMessage[],
  check: (runtime: KodaXRuntime, sessionId: string, storage: FileSessionStorage) => Promise<void>,
): Promise<void> {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-history-boundaries-'));
  const runtime = await createKodaXRuntime({ homeDir });
  try {
    const session = await runtime.sessions.create({ title: '', projectPath: homeDir });
    const storage = new FileSessionStorage({
      sessionsDir: path.join(homeDir, '.kodax', 'sessions'), configHome: path.join(homeDir, '.kodax'),
    });
    const data = (await storage.load(session.id))!;
    data.messages = messages;
    delete data.lineage;
    await storage.save(session.id, data);
    await check(runtime, session.id, storage);
  } finally {
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

async function readBody(runtime: KodaXRuntime, sessionId: string, itemId: string): Promise<string> {
  let body = '';
  let offset = 0;
  for (let page = 0; page < 30; page += 1) {
    const chunk = await runtime.sessions.readHistoryEntry(sessionId, itemId, { offset });
    expect(chunk).not.toBeNull();
    expect(chunk).toMatchObject({ id: itemId, offset });
    body += chunk!.text;
    if (chunk!.nextOffset === undefined) {
      expect(body.length).toBe(chunk!.totalLength);
      return body;
    }
    expect(chunk!.nextOffset).toBeGreaterThan(offset);
    offset = chunk!.nextOffset;
  }
  throw new Error('History body did not finish within the test read budget.');
}

it('refuses to copy an earlier incomplete tool exchange into a later-turn fork', async () => {
  await withHistory([
    { role: 'user', content: 'first query' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'unfinished', name: 'read', input: {} }] },
    { role: 'user', content: 'later query' },
    { role: 'assistant', content: 'later answer' },
  ], async (runtime, sessionId) => {
    const turn = await runtime.sessions.resolveHistoryTurn(sessionId, { kind: 'latest' });
    if (turn.status !== 'ready') throw new Error('Expected the later complete turn.');
    await expect(runtime.sessions.fork({ sessionId, turn })).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(runtime.sessions.fork({ sessionId, turn, before: true })).rejects.toMatchObject({ code: 'invalid_params' });
  });
});

it('preserves structured input attachments in canonical Product history', async () => {
  const attachments = [{ kind: 'image' as const, path: '/fixture/image.png', mediaType: 'image/png' }];
  await withHistory([{ role: 'user', inputId: 'attached', content: [
    { type: 'text', text: 'Inspect the image.' }, { type: 'image', path: '/fixture/image.png', mediaType: 'image/png' },
  ] }, { role: 'assistant', content: [{ type: 'tool_use', id: 'image-read', name: 'read', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'image-read', content: [
    { type: 'image', path: '/fixture/image.png', mediaType: 'image/png' },
  ] }] }], async (runtime, sessionId) => {
    const page = await runtime.sessions.readHistory(sessionId);
    expect(page.items[0]).toMatchObject({ type: 'user', inputId: 'attached', attachments });
    expect(page.items.find(item => item.type === 'tool')).toMatchObject({ attachments });
  });
});

it.each([
  ['below 256 KiB', 'x'.repeat(256 * 1024 - 512)],
  ['at 256 KiB', 'x'.repeat(256 * 1024)],
  ['above 256 KiB', 'x'.repeat(300 * 1024)],
  // Seven-byte repetitions across at least two 256 KiB boundaries guarantee
  // that a multi-byte character spans a chunk, regardless of the JSON prefix.
  ['UTF-8 across three chunks', '中🙂'.repeat(90_000)],
])('reads oversized history and search references: %s', async (_label, text) => {
  const body = `BOUNDARY-NEEDLE ${text}`;
  await withHistory([{ role: 'assistant', outputId: 'large', content: body }], async (runtime, sessionId) => {
    const page = await runtime.sessions.readHistory(sessionId);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ text: body.slice(0, 8192), totalTextLength: body.length });
    expect(page.oversized).toHaveLength(1);
    expect(await readBody(runtime, sessionId, page.items[0]!.id)).toBe(body);
    expect(await readBody(runtime, sessionId, page.oversized[0]!.itemId)).toBe(body);
    const search = await runtime.sessions.searchHistory(sessionId, { query: 'BOUNDARY-NEEDLE' });
    expect(search.hits).toHaveLength(1);
    expect(await readBody(runtime, sessionId, search.hits[0]!.itemId)).toBe(body);
  });
});

it('retains tool blocks, results and inputs when an entry expands past the display window', async () => {
  const content = Array.from({ length: 80 }, (_, index) => [
    { type: 'tool_use' as const, id: `call-${index}`, name: 'bash', input: { command: `echo ${index}` } },
    { type: 'text' as const, text: `after-${index}` },
  ]).flat();
  const results = Array.from({ length: 80 }, (_, index) => ({
    type: 'tool_result' as const, tool_use_id: `call-${index}`, content: `result-${index}`,
    ...(index % 3 === 0 ? {} : { is_error: true }),
    ...(index % 3 === 2 ? { metadata: { cancelled: true } } : {}),
  }));
  await withHistory([
    { role: 'assistant', outputId: 'many-tools', content }, { role: 'user', content: results },
  ], async (runtime, sessionId) => {
    const latest = await runtime.sessions.readHistory(sessionId, { limit: 1 });
    expect(latest.items).toEqual([]);
    expect(latest.nextCursor).toBeDefined();
    const page = await runtime.sessions.readHistory(sessionId, { limit: 1, cursor: latest.nextCursor });
    expect(page.nextCursor).toBeUndefined();
    expect(page.revision).toBe(latest.revision);
    expect(page.items).toHaveLength(160);
    const tools = page.items.filter(item => item.type === 'tool');
    expect(tools.map(item => item.tool?.callId)).toEqual(Array.from({ length: 80 }, (_, index) => `call-${index}`));
    expect(page.items.filter(item => item.type === 'assistant').map(item => item.text))
      .toEqual(Array.from({ length: 80 }, (_, index) => `after-${index}`));
    for (const [index, item] of tools.entries()) {
      expect(item.tool?.status).toBe(['success', 'error', 'cancelled'][index % 3]);
      expect(await readBody(runtime, sessionId, item.id)).toBe(`result-${index}`);
      const input = await runtime.sessions.readHistoryEntry(sessionId, item.id, { part: 'input' });
      expect(input?.text).toBe(`{"command":"echo ${index}"}`);
    }
    // Live tool references must remain readable even when their canonical
    // message expands beyond the observation window.
    expect(await runtime.sessions.readViewItem(sessionId, 'tool:call-0')).toMatchObject({ text: 'result-0' });
    expect(await runtime.sessions.readViewItem(sessionId, 'tool:call-0', { part: 'input' }))
      .toMatchObject({ text: '{"command":"echo 0"}' });
    expect(await runtime.sessions.readViewItem(sessionId, 'tool:call-79')).toMatchObject({ text: 'result-79' });
  });
});

it('keeps every ordered block of a single message through history page and item reads', async () => {
  const content = Array.from({ length: 80 }, (_, index) => [
    { type: 'thinking' as const, thinking: ` thought-${index}\n` },
    { type: 'text' as const, text: ` answer-${index}\n\n` },
  ]).flat();
  await withHistory([{ role: 'assistant', outputId: 'many-blocks', content }], async (runtime, sessionId) => {
    const page = await runtime.sessions.readHistory(sessionId, { limit: 1 });
    expect(page.nextCursor).toBeUndefined();
    expect(page.items).toHaveLength(160);
    expect(page.items.map(item => [item.type, item.text])).toEqual(Array.from({ length: 80 }, (_, index) => [
      ['thinking', ` thought-${index}\n`], ['assistant', ` answer-${index}\n\n`],
    ]).flat());
    for (const item of page.items) {
      expect(item).toMatchObject({ outputId: 'many-blocks', outputState: 'committed', textRevision: 0 });
      expect(await readBody(runtime, sessionId, item.id)).toBe(item.text);
    }
  });
});

it('keeps observed block identities and bodies consistent after a large output leaves the window', async () => {
  const content = Array.from({ length: 80 }, (_, index) => [
    { type: 'thinking' as const, thinking: `thought-${index}` },
    { type: 'text' as const, text: `answer-${index}` },
  ]).flat();
  await withHistory([{ role: 'assistant', outputId: 'many-blocks', content }], async (runtime, sessionId, storage) => {
    let visible: readonly { id: string; text: string }[] = [];
    const observation = await runtime.sessions.observeView(sessionId, view => { visible = view.items; });
    try {
      expect(visible).toHaveLength(150);
      const captured = visible.filter(item => ['thought-5', 'answer-5', 'thought-79', 'answer-79'].includes(item.text));
      expect(captured).toHaveLength(4);
      const data = (await storage.load(sessionId))!;
      data.messages.push(...Array.from({ length: 85 }, (_, index): KodaXMessage =>
        ({ role: 'user', inputId: `later-${index}`, content: `question-${index}` })));
      delete data.lineage;
      await storage.save(sessionId, data);
      await runtime.sessions.appendNotice({ sessionId, content: 'refresh' });
      await expect.poll(() => visible.some(item => item.id === captured[0]!.id)).toBe(false);
      for (const item of captured) {
        expect(await runtime.sessions.readViewItem(sessionId, item.id)).toMatchObject({
          id: item.id, text: item.text, outputState: 'committed', textRevision: 0,
        });
      }
    } finally { observation.close(); }
  });
});
