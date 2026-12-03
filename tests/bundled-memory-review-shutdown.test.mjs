import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectEpisodeReviewJob, listPendingEpisodeReviews } from '../dist/sdk-agent.js';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { deriveCodingMemoryIdentity } from '../dist/sdk-coding.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';
import { createKodaXRuntime, ensureKodaXRuntime, getKodaXRuntimeOwnerState,
  waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

// This suite covers the legacy episode review job. Note memory is the default and
// has no such job, so pin the legacy plane, as vitest.config.ts does for its suites.
// The Hosts this suite starts inherit the setting.
process.env.KODAX_MEMORY_NOTES = '0';

const provider = 'bundle-memory-openai';
const keyEnv = 'KODAX_BUNDLE_MEMORY_TEST_KEY';
const reviewTool = 'commit_episode_learning_review';

async function eventually(read, accepts, label, signal) {
  const deadline = Date.now() + 10_000;
  do {
    signal.throwIfAborted();
    const value = await read();
    signal.throwIfAborted();
    if (accepts(value)) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${label}`);
}

function finishResponse(response, review) {
  const delta = review ? { tool_calls: [{ index: 0, id: 'review-call', type: 'function',
    function: { name: reviewTool, arguments: JSON.stringify({
      memoryPlan: { actions: [], warnings: [] },
    }) } }] } : { content: 'The requested inspection is complete.' };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ id: 'local-response', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: review ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
  })}\n\ndata: [DONE]\n\n`);
}

async function createModelEndpoint() {
  const state = { holdReview: true, holdPrimary: false, reviews: [], primaryRequests: 0,
    disconnected: 0, primaryDisconnected: 0, errors: [] };
  const held = new Map();
  const server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const input = JSON.parse(body);
      const review = input.tools?.some((tool) => tool.function?.name === reviewTool) === true;
      if (review) state.reviews.push(input);
      else state.primaryRequests += 1;
      if (review ? state.holdReview : state.holdPrimary) {
        held.set(response, review);
        response.on('close', () => {
          held.delete(response);
          if (!response.writableEnded) state[review ? 'disconnected' : 'primaryDisconnected'] += 1;
        });
        return;
      }
      finishResponse(response, review);
    })().catch((error) => {
      state.errors.push(error);
      response.destroy(error);
    });
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    server.closeAllConnections();
    if (server.listening) await closeHttpServer(server);
    throw error;
  }
  return { state, baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    releaseHeld() {
      state.holdReview = false;
      state.holdPrimary = false;
      for (const [response, review] of held) finishResponse(response, review);
    },
    async close() {
      server.closeAllConnections();
      await closeHttpServer(server);
    },
  };
}

function closeHttpServer(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function createFixture(t) {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-bundle-memory-close-'));
  const endpoint = await createModelEndpoint();
  const previousKey = process.env[keyEnv];
  process.env[keyEnv] = 'loopback-only-test-key';
  const configHome = path.join(homeDir, '.kodax');
  // Where a Host the v2 launcher starts keeps its Sessions; the v1 launchers are told explicitly.
  const sessionsDir = path.join(configHome, 'sessions');
  const handles = [];
  const evidence = { keep: false };
  t.after(async () => {
    // Release the synthetic response even when an assertion aborts the test.
    endpoint.releaseHeld();
    const closures = await Promise.allSettled(handles.map((handle) => handle.stop()));
    const errors = closures.filter((result) => result.status === 'rejected').map((result) => result.reason);
    try {
      await endpoint.close();
    } catch (error) {
      errors.push(error);
    } finally {
      if (previousKey === undefined) delete process.env[keyEnv];
      else process.env[keyEnv] = previousKey;
    }
    if (!evidence.keep && closures.every((result) => result.status === 'fulfilled')) {
      // mkdtemp owns exactly this absolute directory; never remove a caller root.
      assert.equal(path.dirname(homeDir), await realpath(os.tmpdir()));
      assert.ok(path.basename(homeDir).startsWith('kodax-bundle-memory-close-'));
      await rm(homeDir, { recursive: true, force: true });
    } else {
      t.diagnostic(`Retained test evidence or unverified Runtime profile: ${homeDir}`);
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Bundled review test cleanup failed');
  });
  await mkdir(configHome, { recursive: true });
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{
    name: provider, protocol: 'openai', baseUrl: endpoint.baseUrl, apiKeyEnv: keyEnv,
    model: 'local-model', contextWindow: 32768, maxOutputTokens: 1024,
  }] }));
  return { homeDir, configHome, sessionsDir, endpoint, handles, evidence, signal: t.signal,
    storage: new FileSessionStorage({ sessionsDir, configHome }) };
}

// V1_WIRE: deleted with v1 at T15 (FEATURE_314). `create` and `ensure` are the v1
// launchers Space still embeds; `v2` opens the same Host through the v2 launcher.
async function openRuntime(fixture, launcher = 'ensure') {
  if (launcher === 'v2') return openHostClient(fixture);
  const common = { homeDir: fixture.homeDir, sessionsDir: fixture.sessionsDir, defaultProvider: provider };
  fixture.signal.throwIfAborted();
  const options = { ...common, daemonOrphanExitMs: 1000,
    clientInfo: { name: 'bundle-memory-close', instanceId: randomUUID(), instanceSecret: randomUUID() },
    requirements: { daemonManagement: 1 } };
  const opening = launcher === 'create'
    ? createKodaXRuntime({ ...options, mode: 'daemon' })
    : ensureKodaXRuntime(options);
  let owner;
  let stopped = false;
  const handle = { runtime: undefined,
    stopRun: (runId) => handle.runtime.runs.abort(runId),
    async stop() {
      if (stopped) return;
      const runtime = await opening;
      let stopError;
      try {
        const state = await runtime.daemon.inspect();
        owner ??= state.owner;
        await runtime.daemon.shutdown();
      } catch (error) { stopError = error; }
      await runtime.close();
      await assertDaemonStopped(fixture, owner);
      stopped = true;
      if (stopError !== undefined) throw stopError;
    },
  };
  // Register the startup promise before awaiting it, so timeout cleanup owns it.
  fixture.handles.push(handle);
  const runtime = await opening;
  handle.runtime = runtime;
  fixture.signal.throwIfAborted();
  owner = (await runtime.daemon.inspect()).owner;
  assert.notEqual(owner.pid, process.pid, 'Memory review must run in the independent Host');
  return handle;
}

async function openHostClient(fixture) {
  fixture.signal.throwIfAborted();
  const opening = ensureKodaXHostClient({ homeDir: fixture.homeDir, daemonStartupTimeoutMs: 30_000,
    client: { name: 'bundle-memory-close', version: '1.0.0', instanceId: randomUUID(), instanceSecret: randomUUID() } });
  let owner;
  let stopped = false;
  const handle = { client: undefined,
    stopRun: (runId) => handle.client.call('run.stop', { requestId: randomUUID(), runId }),
    async stop() {
      if (stopped) return;
      const client = await opening;
      let stopError;
      try { await client.call('host.stop', { requestId: randomUUID() }); } catch (error) { stopError = error; }
      client.close();
      await assertDaemonStopped(fixture, owner);
      stopped = true;
      if (stopError !== undefined) throw stopError;
    },
  };
  fixture.handles.push(handle);
  handle.client = await opening;
  fixture.signal.throwIfAborted();
  owner = JSON.parse(await readFile(path.join(fixture.configHome, 'runtime/daemon/default/daemon.lock'), 'utf8'));
  assert.equal(owner.runtimeId, handle.client.handshake.host.id);
  assert.notEqual(owner.pid, process.pid, 'Memory review must run in the independent Host');
  return handle;
}

async function assertDaemonStopped(fixture, owner) {
  assert.ok(owner, 'Cannot verify daemon shutdown without its exact owner identity');
  const verified = await waitForRuntimeDaemonShutdown({ configHome: fixture.configHome, owner });
  assert.equal(verified.status, 'succeeded', JSON.stringify(verified));
  const ownership = getKodaXRuntimeOwnerState({ homeDir: fixture.homeDir });
  assert.equal(ownership.ownerStatus, 'unowned');
  assert.equal(ownership.owner, null);
}

/** `ended()` answers how the Run ended: `completed` or `interrupted`. */
async function startTurn(fixture, handle) {
  fixture.signal.throwIfAborted();
  const turn = handle.client ? await startHostTurn(fixture, handle) : await startRuntimeTurn(fixture, handle);
  return { ...turn, identity: deriveCodingMemoryIdentity({ provider,
    context: { configHome: fixture.configHome, executionCwd: fixture.homeDir, gitRoot: fixture.homeDir },
  }, fixture.homeDir, turn.session.id) };
}

async function startRuntimeTurn(fixture, handle) {
  const session = await handle.runtime.sessions.create({ title: 'Review close', projectPath: fixture.homeDir });
  fixture.signal.throwIfAborted();
  const run = await handle.runtime.runs.start({ sessionId: session.id,
    prompt: 'Inspect the current implementation.', mode: 'managed_task',
    options: { provider, model: 'local-model', lsp: false, context: { repoIntelligenceMode: 'off' } },
    ...(handle.lease ? { credential: { leaseId: handle.lease.id, mode: 'scoped', providers: [provider] } } : {}),
  });
  return { session, runId: run.runId, ended: async () => (await run.result).phase };
}

async function startHostTurn(fixture, handle) {
  const { client } = handle;
  const { session } = await client.call('session.create', { requestId: randomUUID(), title: 'Review close', projectRoot: fixture.homeDir });
  await client.call('session.settings.update', { requestId: randomUUID(), sessionId: session.id,
    patch: { provider, model: 'local-model', repoIntelligenceMode: 'off' } });
  const inputId = randomUUID();
  let { input } = await client.call('input.submit', { requestId: inputId, sessionId: session.id,
    text: 'Inspect the current implementation.', ...(handle.lease ? { leases: { credential: handle.lease.id } } : {}) });
  for (let attempt = 0; input.runId === undefined && attempt < 400; attempt += 1) {
    await delay(25);
    ({ input } = await client.call('input.get', { sessionId: session.id, inputId }));
  }
  assert.ok(input.runId, JSON.stringify(input));
  return { session, runId: input.runId,
    ended: async () => (await client.call('run.wait', { runId: input.runId, timeoutMs: 30_000 })).run.outcome?.status };
}

async function completeTurn(fixture, handle) {
  const turn = await startTurn(fixture, handle);
  assert.equal(await turn.ended(), 'completed');
  return turn;
}

async function reviewReceipts(storage, sessionId) {
  const lineage = await storage.loadFullLineage(sessionId);
  return lineage?.entries.filter((entry) => entry.type === 'memory_review_receipt') ?? [];
}

async function assertDeferredReview(fixture, identity, session, jobId, expectedProviderAttempts = 0) {
  const snapshot = await inspectEpisodeReviewJob(identity, jobId);
  assert.equal(snapshot?.state.status, 'pending');
  assert.equal(snapshot.state.claimToken, undefined);
  assert.equal(snapshot.state.providerAttempts, expectedProviderAttempts);
  if (expectedProviderAttempts === 0) assert.equal(snapshot.state.nextAttemptAt, undefined);
  else assert.equal(Date.parse(snapshot.state.nextAttemptAt) - Date.parse(snapshot.state.updatedAt), 60_000);
  assert.equal(snapshot.state.applyAttempts, 0);
  assert.equal(snapshot.state.completionAttempts, 0);
  assert.ok(snapshot.input);
  assert.equal(snapshot.decision, undefined);
  assert.deepEqual(snapshot.actions, []);
  assert.deepEqual(await reviewReceipts(fixture.storage, session.id), []);
  return snapshot;
}

async function resumeReviewInReplacementHost(fixture, session, jobId, launcher) {
  fixture.endpoint.state.holdReview = false;
  fixture.endpoint.state.holdPrimary = false;
  const replacement = await openRuntime(fixture, launcher === 'v2' ? 'v2' : 'ensure');
  await completeTurn(fixture, replacement);
  const receipts = await eventually(() => reviewReceipts(fixture.storage, session.id),
    (entries) => entries.some((entry) => entry.jobId === jobId), 'recovered review receipt', fixture.signal);
  assert.equal(receipts.filter((entry) => entry.jobId === jobId).length, 1);
  await replacement.stop();
}

for (const launcher of ['create', 'ensure', 'v2']) {
  // Use the SDK's ambient credential mode with a loopback-only key. Run-scoped
  // broker authority may already be closed when terminal review begins.
  test(`bundled ${launcher} launcher cancels ambient-credential production review HTTP and the replacement Host resumes its durable job`,
    { timeout: 60_000 }, async (t) => {
      const fixture = await createFixture(t);
      try {
        const original = await openRuntime(fixture, launcher);
        const { identity, session } = await completeTurn(fixture, original);
        await eventually(() => fixture.endpoint.state.reviews.length, (count) => count === 1, 'review HTTP request', t.signal);
        const [job] = await listPendingEpisodeReviews(identity);
        assert.equal(job?.version, 2);
        const started = performance.now();
        await original.stop();
        t.diagnostic(`${launcher} close and shutdown verification: ${Math.round(performance.now() - started)}ms`);
        // Shutdown must disconnect the production reviewer before recovery begins.
        await eventually(() => fixture.endpoint.state.disconnected, (count) => count === 1, 'HTTP peer disconnect', t.signal);
        const deferred = await assertDeferredReview(fixture, identity, session, job.jobId);
        await delay(100);
        assert.deepEqual(await assertDeferredReview(fixture, identity, session, job.jobId), deferred);
        await resumeReviewInReplacementHost(fixture, session, job.jobId, launcher);
        assert.ok(fixture.endpoint.state.reviews.length >= 2);
        assert.deepEqual(fixture.endpoint.state.errors, []);
      } catch (error) {
        fixture.evidence.keep = true;
        t.diagnostic(JSON.stringify({ reviewRequests: fixture.endpoint.state.reviews.length }));
        throw error;
      }
    });
}

async function lendKey(handle) {
  if (!handle.client) {
    return handle.runtime.credentials.registerScoped({ providers: [provider] }, async () => 'loopback-only-test-key');
  }
  handle.client.answerLeaseRequests(async () => 'loopback-only-test-key');
  return (await handle.client.call('lease.register', { requestId: randomUUID(), kind: 'credential', providers: [provider] })).lease;
}

for (const launcher of ['ensure', 'v2']) test(launcher === 'v2'
  ? 'bundled v2 Host stops a Run with a lent key and an active startup review before quit and recovery'
  : 'bundled scoped daemon aborts a Run with an active startup review before quit and recovery',
  { timeout: 100_000 }, async (t) => {
    const fixture = await createFixture(t);
    try {
      const original = await openRuntime(fixture, launcher);
      original.lease = await lendKey(original);
      const first = await completeTurn(fixture, original);
      const [job] = await listPendingEpisodeReviews(first.identity);
      assert.equal(job?.version, 2);
      // A settled Run's closed authority leaves its terminal review recoverable.
      await eventually(() => inspectEpisodeReviewJob(first.identity, job.jobId),
        (snapshot) => snapshot?.state.status === 'pending'
          && snapshot.state.lastError?.includes('provider is not configured'), 'deferred terminal review', t.signal);
      const primaryBefore = fixture.endpoint.state.primaryRequests;
      fixture.endpoint.state.holdPrimary = true;
      const second = await startTurn(fixture, original);
      await eventually(() => fixture.endpoint.state.reviews.length, (count) => count === 1, 'scoped startup review HTTP', t.signal);
      await eventually(() => fixture.endpoint.state.primaryRequests, (count) => count > primaryBefore, 'active primary HTTP', t.signal);
      // Space stops its active Run before requesting the daemon's safe quit.
      await original.stopRun(second.runId);
      assert.equal(await second.ended(), 'interrupted');
      await eventually(() => inspectEpisodeReviewJob(first.identity, job.jobId),
        (snapshot) => snapshot?.state.status === 'pending' && snapshot.state.providerAttempts === 1,
        'Run-scoped cancellation settlement before quit', t.signal);
      await original.stop();
      await eventually(() => fixture.endpoint.state.disconnected, (count) => count === 1, 'review HTTP peer disconnect', t.signal);
      assert.ok(fixture.endpoint.state.primaryDisconnected > 0);
      const deferred = await assertDeferredReview(fixture, first.identity, first.session, job.jobId, 1);
      // Run lease revocation has an existing provider-error backoff. Runtime-close
      // cancellation above has zero attempts; do not conflate the two contracts.
      const waitMs = Math.max(0, Date.parse(deferred.state.nextAttemptAt) - Date.now()) + 25;
      t.diagnostic(`Waiting ${waitMs}ms for the existing scoped-provider retry deadline`);
      await delay(waitMs, undefined, { signal: t.signal });
      await resumeReviewInReplacementHost(fixture, first.session, job.jobId, launcher);
      assert.deepEqual(fixture.endpoint.state.errors, []);
    } catch (error) {
      fixture.evidence.keep = true;
      t.diagnostic(JSON.stringify({ reviewRequests: fixture.endpoint.state.reviews.length,
        disconnected: fixture.endpoint.state.disconnected, primaryDisconnected: fixture.endpoint.state.primaryDisconnected }));
      throw error;
    }
  });
