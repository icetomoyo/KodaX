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
import { connectKodaXRuntime, ensureKodaXRuntime, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const summary = '## Goal\nContinue implementing the requested feature.\n## Progress\n'
  + 'The earlier investigation identified the affected components and preserved the user requirements.\n'
  + '## Next Steps\nFinish implementation and verify the behavior with regression tests.';

function assertCompactionMetrics(report) {
  assert.ok(Number.isFinite(report?.commitMs) && report.commitMs >= 0);
  assert.ok(report.summaryRequests.length > 0);
  for (const request of report.summaryRequests) {
    assert.deepEqual(request.reasoning, { effort: 'low' });
    assert.equal(request.provider, 'daemon-test-openai');
    assert.equal(request.model, 'test-model');
    assert.equal(request.outcome, 'succeeded');
    assert.equal(request.usage.outputTokens, 80);
    for (const field of ['prepareMs', 'credentialMs', 'providerMs']) {
      assert.ok(Number.isFinite(request[field]) && request[field] >= 0, field);
    }
    assert.ok(!JSON.stringify(request).includes('Earlier implementation evidence'));
    assert.ok(!JSON.stringify(request).includes('Finish implementation'));
  }
}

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

async function reconnectAfterTakeover(original, options, leaseId, broker) {
  const replacement = await connectKodaXRuntime(options);
  try {
    for (let attempt = 0; attempt < 40 && original.connection.current().state !== 'disconnected'; attempt += 1) {
      await delay(25);
    }
    assert.equal(original.connection.current().state, 'disconnected');
    assert.equal(original.connection.current().reconnectable, true);
    await replacement.close();
    await assert.rejects(original.credentials.registerScoped(
      { providers: ['daemon-test-openai'] }, broker,
    ), /transport.*closed/i);
    const resumed = await connectKodaXRuntime(options);
    await original.close();
    try {
      await resumed.credentials.resumeScoped(leaseId, broker);
      return resumed;
    } catch (error) {
      await resumed.close();
      throw error;
    }
  } finally {
    await replacement.close();
  }
}

// V1_WIRE: deleted with v1 at T15 (FEATURE_314). Space lends its keys through
// this v1 broker until then; the next test is the v2 form of the same compaction.
test('bundled daemon routes manual and managed compaction through the v2 broker', { timeout: 60_000 }, async (t) => {
  // macOS /var tmp paths are symlinks; the Runtime requires canonical roots.
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-bundle-compaction-'));
  const sessionsDir = path.join(homeDir, 'sessions');
  let runtime;
  let owner;
  const endpoint = await startModelEndpoint();
  t.after(async () => {
    try {
      // Test timeout does not unwind an unresolved run.result; this hook must
      // release the client even if the test body's finally was never reached.
      await runtime?.close();
      if (owner) {
        const stopped = await waitForRuntimeDaemonShutdown({
          configHome: path.join(homeDir, '.kodax'), owner,
        });
        assert.equal(stopped.status, 'succeeded');
      }
    } finally {
      await endpoint.close();
      await rm(homeDir, { recursive: true, force: true });
    }
  });
  const customProviders = await seedHome(homeDir, sessionsDir, endpoint.baseUrl);
  const connectionOptions = {
    homeDir, sessionsDir, daemonOrphanExitMs: 1000,
    clientInfo: { name: 'bundle-compaction-test', instanceId: 'bundle-compaction', instanceSecret: randomUUID() },
    requirements: { providerCredentialBroker: 2, daemonManagement: 1 },
  };
  runtime = await ensureKodaXRuntime(connectionOptions);
  try {
    owner = (await runtime.daemon.inspect()).owner;
    const brokerRequests = [];
    const broker = async (request) => {
      brokerRequests.push(request);
      return 'daemon-test-scoped-key';
    };
    const lease = await runtime.credentials.registerScoped(
      { providers: customProviders.map(({ name }) => name) },
      broker,
    );
    runtime = await reconnectAfterTakeover(runtime, connectionOptions, lease.id, broker);
    for (const { name, protocol } of customProviders) {
      await runtime.sessions.updateSettings(name, { compactionReasoning: { effort: 'low' } });
      endpoint.reject = protocol === 'anthropic';
      const operation = runtime.sessions.compact({
        sessionId: name, provider: name, contextWindow: 32768, triggerTokens: 2000,
        credential: { leaseId: lease.id, mode: 'scoped', providers: [name] },
      });
      if (endpoint.reject) await assert.rejects(operation, /daemon-test-auth-rejection/);
      else {
        const result = await operation;
        assert.equal(result.compacted, true);
        assertCompactionMetrics(result.report);
      }
      const request = brokerRequests.at(-1);
      assert.equal(request.provider, name);
      assert.equal(request.sessionId, name);
      assert.equal(request.purpose, 'compaction');
      assert.equal(request.target.kind, 'operation');
      assert.equal(request.target.operation, 'session.compact');
      assert.match(request.target.operationId, /^compact_[a-f0-9]+$/);
    }
    assert.equal(brokerRequests.length, 2);
    assert.equal(new Set(brokerRequests.map(({ target }) => target.operationId)).size, 2);
    assert.deepEqual(endpoint.receivedKeys, ['Bearer daemon-test-scoped-key', 'daemon-test-scoped-key']);
    endpoint.reject = false;
    await runtime.sessions.updateSettings('managed-session', {
      compactionTriggerTokens: 2000, compactionReasoning: { effort: 'low' },
    });
    const events = [];
    const subscription = runtime.events.subscribe({
      sessionId: 'managed-session', type: 'context.compaction.finished',
    }, (event) => events.push(event));
    await subscription.ready;
    const run = await runtime.runs.start({
      sessionId: 'managed-session', prompt: 'Continue the task.', mode: 'managed_task',
      options: { provider: 'daemon-test-openai', model: 'test-model' },
      credential: { leaseId: lease.id, mode: 'scoped', providers: ['daemon-test-openai'] },
    });
    const managedResult = await run.result;
    assert.equal(managedResult.phase, 'completed', JSON.stringify(managedResult));
    const managedRequests = brokerRequests.filter((request) => request.sessionId === 'managed-session');
    assert.ok(managedRequests.some((request) => request.purpose === 'compaction'), JSON.stringify(managedRequests));
    assert.ok(managedRequests.some((request) => request.purpose === 'primary'));
    for (const request of managedRequests) assert.deepEqual(request.target, {
      kind: 'run', runId: run.runId,
    });
    subscription.close();
    assert.ok(events.some((event) => event.runId === run.runId && event.payload.committed === true), JSON.stringify(events));
    for (const event of events.filter(event => event.runId === run.runId && event.payload.committed === true)) {
      assertCompactionMetrics(event.payload);
    }
  } finally {
    try {
      const state = await runtime.daemon.inspect();
      owner ??= state.owner;
      await runtime.daemon.shutdown();
    } finally {
      // A failed shutdown RPC must not leave the client attached and disable
      // orphan exit. Close before the server/home cleanup registered above.
      await runtime.close();
    }
  }
});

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
