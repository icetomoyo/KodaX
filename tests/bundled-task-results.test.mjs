import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';
import { getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const xml = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const tasks = items => items.filter(item => item.task);
async function readAll(client, sessionId, itemId) {
  let body = '';
  let cursor;
  for (;;) {
    const chunk = await client.call('item.read', { sessionId, itemId, part: 'text', ...(cursor ? { cursor } : {}) });
    assert.ok(chunk);
    body += chunk.text;
    if (chunk.nextCursor === undefined) return body;
    cursor = chunk.nextCursor;
  }
}

test('built Host SDK preserves task reports through independent daemon IPC and restart', { timeout: 120_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-bundled-task-results-'));
  const configHome = path.join(root, '.kodax');
  const storage = new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome, cwd: root });
  const bodies = ['\n# Failed child\n```xml\n<tag value="&amp; literal"/>\n```\n' + '图文🙂'.repeat(40_000), '# Same report', '# Same report', 'failed: prose alone'];
  const metadata = ['failed', 'cancelled', 'completed'].map((status, index) => ({ type: 'task_result',
    source: index === 2 ? 'workflow' : 'child_task', taskId: `task-${index}`, status, summary: bodies[index],
    ...(index === 2 ? { runId: 'workflow-run' } : {}) }));
  const envelope = index => `<agent-completed turn_id="task-${index}" state="${metadata[index].status}">\n${xml(bodies[index])}\n</agent-completed>`;
  const messages = [{ role: 'user', content: 'Saved task reports.' },
    { role: 'user', _synthetic: true, _source: 'agent-completed', inputId: 'task-input', turnId: 'parent-turn',
      content: envelope(0), _taskResult: metadata[0] },
    { role: 'user', _synthetic: true, _source: 'agent-completed', content: envelope(1) + '\n' + envelope(2), _taskResults: metadata.slice(1) },
    { role: 'user', _synthetic: true, _source: 'task-completed', content: `<task-completed task_id="legacy">${bodies[3]}</task-completed>` }];
  let client;
  try {
    await storage.save('reports', { title: 'Reports', gitRoot: root, scope: 'user', messages,
      uiHistory: [
        { id: 'task-mirror', type: 'info', inputId: 'task-input', sourceTurnId: 'parent-turn', text: envelope(0), presentationOnly: true },
        { id: 'report-mirror', type: 'event', inputId: 'task-input', sourceTurnId: 'parent-turn', text: bodies[0], presentationOnly: true },
        { id: 'independent-notice', type: 'info', sourceRunId: 'notice-run', sourceTurnId: 'notice-turn', text: envelope(0), presentationOnly: true },
        { id: 'same-report-notice', type: 'event', text: bodies[1], presentationOnly: true },
      ] });
    let identities;
    for (let restart = 0; restart < 2; restart++) {
      client = await ensureKodaXHostClient({
        homeDir: root,
        daemonStartupTimeoutMs: 60_000,
        client: { name: 'bundled-task-results', version: '1.0.0' },
      });
      const owner = getKodaXRuntimeOwnerState({ homeDir: root }).owner;
      let latestView;
      const observation = await client.observeSession('reports', { onView: view => { latestView = view; } });
      try {
        const items = latestView.items;
        assert.ok(!items.some(item => item.id === 'task-mirror'));
        assert.ok(!items.some(item => item.id === 'report-mirror'));
        assert.ok(items.some(item => item.id === 'independent-notice'));
        assert.ok(items.some(item => item.id === 'same-report-notice' && item.text === bodies[1]));
        const view = tasks(items);
        assert.equal(view.length, 4);
        assert.deepEqual(view.map(item => item.task.status), ['failed', 'cancelled', 'completed', 'unknown']);
        if (identities) assert.deepEqual(view.map(item => item.id), identities);
        else identities = view.map(item => item.id);
        const page = await client.call('history.read', { sessionId: 'reports', limit: 20 });
        const history = tasks(page.items);
        assert.deepEqual(history.map(item => item.task), view.map(item => item.task));
        for (let index = 0; index < 4; index++) {
          assert.equal(hash(await readAll(client, 'reports', history[index].id)), hash(bodies[index]));
          assert.equal(hash(await readAll(client, 'reports', view[index].id)), hash(bodies[index]));
        }
      } finally { observation.close(); }
      await client.call('host.stop', { requestId: randomUUID() });
      client.close();
      client = undefined;
      if (owner) assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
    }
  } finally {
    if (client) {
      const owner = getKodaXRuntimeOwnerState({ homeDir: root }).owner;
      try { await client.call('host.stop', { requestId: randomUUID() }); } finally { client.close(); }
      if (owner) await waitForRuntimeDaemonShutdown({ configHome, owner });
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
