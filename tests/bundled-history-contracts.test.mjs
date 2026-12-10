import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { loadAgentsFiles, loadInstructionFiles } from '../dist/sdk-coding.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';
import { getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

test('built Host SDK loads tagged instructions and derives complete history through its Host', { timeout: 90_000 }, async () => {
  const temporary = await realpath(os.tmpdir());
  const homeDir = await mkdtemp(path.join(temporary, 'kodax-bundled-history-'));
  const configHome = path.join(homeDir, '.kodax');
  let client;
  try {
    await mkdir(path.join(configHome, 'rules'), { recursive: true });
    await writeFile(path.join(homeDir, 'AGENTS.md'), 'project instruction');
    await writeFile(path.join(configHome, 'rules', 'fixture.md'), 'fragment instruction');
    const options = { cwd: homeDir, projectRoot: homeDir, kodaxDir: configHome };
    assert.ok(loadAgentsFiles(options).every(file => path.basename(file.path) === 'AGENTS.md'));
    assert.ok(loadInstructionFiles(options).some(file => file.kind === 'rule' && file.content === 'fragment instruction'));
    client = await ensureKodaXHostClient({
      homeDir,
      daemonStartupTimeoutMs: 30_000,
      client: { name: 'bundled-history-contracts', version: '1.0.0' },
    });
    const { session } = await client.call('session.create', { requestId: randomUUID(), projectRoot: homeDir });
    const storage = new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome });
    const saved = await storage.load(session.id);
    assert.ok(saved);
    saved.messages = [
      { role: 'user', content: 'first query' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'saved-call', name: 'read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'saved-call', content: 'saved result' }] },
      { role: 'user', content: 'second query' }, { role: 'assistant', content: 'second answer' },
    ];
    delete saved.lineage;
    await storage.save(session.id, saved);
    const newest = await client.call('history.read', { sessionId: session.id, limit: 1 });
    const older = await client.call('history.read', { sessionId: session.id, limit: 1, cursor: newest.nextCursor });
    assert.ok(older.newerCursor);
    assert.deepEqual((await client.call('history.read', { sessionId: session.id, limit: 1, cursor: older.newerCursor })).items, newest.items);
    const { turn } = await client.call('history.resolveTurn', { sessionId: session.id, turn: { kind: 'previous' } });
    assert.ok(turn.ref);
    const { session: fork } = await client.call('session.fork', { requestId: randomUUID(), sessionId: session.id, turn: turn.ref });
    assert.deepEqual((await storage.load(fork.id)).messages[2].content,
      [{ type: 'tool_result', tool_use_id: 'saved-call', content: 'saved result' }]);
    const { session: retry } = await client.call('session.fork', { requestId: randomUUID(), sessionId: session.id, turn: turn.ref, before: true });
    assert.equal((await storage.load(retry.id)).messages.length, 0);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(client.call('history.read', { sessionId: session.id }, { signal: controller.signal }), { kodaxCode: 'cancelled' });
  } finally {
    if (client) {
      const owner = getKodaXRuntimeOwnerState({ homeDir }).owner;
      try { await client.call('host.stop', { requestId: randomUUID() }); } finally { client.close(); }
      if (owner) assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
    }
    assert.equal(path.dirname(homeDir), temporary);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
