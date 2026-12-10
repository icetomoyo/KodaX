import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';
import { waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const summary = '## Goal\nContinue implementing the requested feature.\n## Progress\n'
  + 'The earlier investigation identified the affected components and preserved the user requirements.\n'
  + '## Next Steps\nFinish implementation and verify the behavior with regression tests.';

/** A local model endpoint that answers every request with the summary, or refuses the key while `reject` is set. */
async function startModelEndpoint() {
  const endpoint = { reject: false, receivedKeys: [] };
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain the local test request. */ }
    endpoint.receivedKeys.push(request.headers.authorization ?? request.headers['x-api-key']);
    if (endpoint.reject) {
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'daemon-test-auth-rejection' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({
      id: 'test-summary', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: summary }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5000, completion_tokens: 80, total_tokens: 5080 },
    })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  endpoint.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  endpoint.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  };
  return endpoint;
}

/** One keyless custom provider per protocol, and a long Session for each of them plus one for a managed Run. */
async function seedHome(homeDir, sessionsDir, baseUrl) {
  const customProviders = ['openai', 'anthropic'].map((protocol) => ({
    name: `daemon-test-${protocol}`, protocol, baseUrl,
    apiKeyEnv: 'KODAX_DAEMON_TEST_UNSET_KEY', model: 'test-model',
    contextWindow: 32768, maxOutputTokens: 1024,
  }));
  await mkdir(path.join(homeDir, '.kodax'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({ customProviders }));
  const storage = new FileSessionStorage({ sessionsDir });
  for (const name of [...customProviders.map(({ name }) => name), 'managed-session']) {
    await storage.save(name, {
      title: name, gitRoot: homeDir,
      messages: Array.from({ length: 24 }, (_, index) => ({
        role: index % 2 === 0 ? 'user' : 'assistant',
        content: index % 2 === 0 ? `Please continue step ${index}.` : 'Earlier implementation evidence. '.repeat(180),
      })),
    });
  }
  return customProviders;
}

test('the bundled Host compacts with keys a v2 client lends, by command and inside a Run', { timeout: 60_000 }, async (t) => {
  // macOS /var tmp paths are symlinks; the Runtime requires canonical roots.
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-bundle-compaction-v2-'));
  const configHome = path.join(homeDir, '.kodax');
  let client;
  const endpoint = await startModelEndpoint();
  t.after(async () => {
    try {
      if (client) {
        const owner = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.lock'), 'utf8'));
        try { await client.call('host.stop', { requestId: randomUUID() }); }
        finally { client.close(); }
        assert.equal((await waitForRuntimeDaemonShutdown({ configHome, owner })).status, 'succeeded');
      }
    } finally {
      await endpoint.close();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
  // The launched Host keeps its Sessions in the home's .kodax/sessions.
  const customProviders = await seedHome(homeDir, path.join(configHome, 'sessions'), endpoint.baseUrl);
  client = await ensureKodaXHostClient({ homeDir, daemonStartupTimeoutMs: 30_000,
    client: { name: 'bundle-compaction-v2', version: '1.0.0', instanceId: 'bundle-compaction-v2', instanceSecret: randomUUID() } });
  const leaseRequests = [];
  client.answerLeaseRequests(async (request) => {
    leaseRequests.push(request);
    return 'daemon-test-scoped-key';
  });
  const { lease } = await client.call('lease.register', {
    requestId: randomUUID(), kind: 'credential', providers: customProviders.map(({ name }) => name),
  });
  const leases = { credential: lease.id };
  const settings = { model: 'test-model', compactionTriggerTokens: 2000, compactionReasoning: { effort: 'low' } };
  for (const { name, protocol } of customProviders) {
    await client.call('session.settings.update', { requestId: randomUUID(), sessionId: name, patch: { ...settings, provider: name } });
    endpoint.reject = protocol === 'anthropic';
    const compacting = client.call('session.compact', { requestId: randomUUID(), sessionId: name, leases });
    if (endpoint.reject) {
      await assert.rejects(compacting, { kodaxCode: 'unavailable', reason: 'compaction_failed' });
    } else {
      const result = await compacting;
      assert.equal(result.compacted, true);
      assert.ok(result.tokensAfter < result.tokensBefore, JSON.stringify(result));
    }
    const request = leaseRequests.at(-1);
    assert.equal(request.leaseId, lease.id);
    assert.equal(request.provider, name);
    assert.equal(request.sessionId, name);
    assert.equal(request.purpose, 'compaction');
    assert.equal(request.target.kind, 'operation');
    assert.equal(request.target.operation, 'session.compact');
    assert.match(request.target.operationId, /^compact_[a-f0-9]+$/);
  }
  assert.equal(leaseRequests.length, 2);
  assert.equal(new Set(leaseRequests.map(({ target }) => target.operationId)).size, 2);
  assert.deepEqual(endpoint.receivedKeys, ['Bearer daemon-test-scoped-key', 'daemon-test-scoped-key']);
  // v2 reports each summary request as a model request; its timings and reasoning are not part of v2.
  const summaries = (await client.call('stats.requests', { sessionId: 'daemon-test-openai' })).items
    .filter(item => item.purpose === 'compaction');
  assert.ok(summaries.length > 0);
  for (const request of summaries) {
    assert.equal(request.provider, 'daemon-test-openai');
    assert.equal(request.model, 'test-model');
    assert.equal(request.state, 'succeeded');
    assert.equal(request.usage?.outputTokens, 80);
  }

  endpoint.reject = false;
  await client.call('session.settings.update', { requestId: randomUUID(), sessionId: 'managed-session',
    patch: { ...settings, provider: 'daemon-test-openai' } });
  const inputId = randomUUID();
  let { input } = await client.call('input.submit', { requestId: inputId, sessionId: 'managed-session', text: 'Continue the task.', leases });
  for (let attempt = 0; input.runId === undefined && attempt < 200; attempt += 1) {
    await delay(25);
    ({ input } = await client.call('input.get', { sessionId: 'managed-session', inputId }));
  }
  assert.ok(input.runId, JSON.stringify(input));
  const { run } = await client.call('run.wait', { runId: input.runId, timeoutMs: 30_000 });
  assert.equal(run.outcome?.status, 'completed', JSON.stringify(run));
  const managedRequests = leaseRequests.filter((request) => request.sessionId === 'managed-session');
  assert.ok(managedRequests.some((request) => request.purpose === 'compaction'), JSON.stringify(managedRequests));
  assert.ok(managedRequests.some((request) => request.purpose === 'primary'));
  for (const request of managedRequests) assert.deepEqual(request.target, { kind: 'run', runId: run.id });
  const managedSummaries = (await client.call('stats.requests', { sessionId: 'managed-session' })).items
    .filter(item => item.purpose === 'compaction');
  assert.ok(managedSummaries.length > 0);
  for (const request of managedSummaries) {
    assert.equal(request.state, 'succeeded');
    assert.deepEqual(request.target, { kind: 'run', runId: run.id });
  }
  // The 24 seeded messages were summarised before the Run's own turn was added.
  const { session } = await client.call('session.get', { sessionId: 'managed-session' });
  assert.ok(session.messageCount < 24, JSON.stringify(session));
});
