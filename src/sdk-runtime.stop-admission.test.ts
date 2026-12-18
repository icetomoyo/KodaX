import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { FileSessionStorage } from '@kodax-ai/repl';
import { awaitNoteWork } from '@kodax-ai/coding';
import { KodaXBaseProvider, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

async function fixture(sharedDaemonHost: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-stop-admission-'));
  const sessionsDir = path.join(root, 'sessions');
  const providerName = 'runtime-stop-admission-provider';
  let entered!: () => void;
  let release!: () => void;
  let releaseNext: (() => void) | undefined;
  let signal: AbortSignal | undefined;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let gate = new Promise<void>((resolve) => { release = resolve; });
  class StopProvider extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_STOP_TEST_KEY', model: 'stop-test', supportsThinking: false,
    };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      signal = args[5];
      entered();
      await gate;
      signal?.throwIfAborted();
      return { textBlocks: [{ type: 'text', text: 'finished' }], toolBlocks: [], thinkingBlocks: [] };
    }
  }
  vi.stubEnv('KODAX_STOP_TEST_KEY', 'offline-test');
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  const unregister = registerModelProvider(providerName, () => new StopProvider());
  const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir,
    sharedDaemonHost, defaultProvider: providerName });
  const session = await runtime.sessions.create({ title: 'Stop while saving', projectPath: root });
  const run = await runtime.runs.start({ sessionId: session.id, prompt: 'wait for stop',
    mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
  await started;
  const key = createHash('sha256').update(session.id, 'utf8').digest('hex');
  const lock = path.join(sessionsDir, '.write-locks', `${key}.lock`);
  return { root, sessionsDir, runtime, session, run, release, signal: () => signal,
    pauseNextRun() {
      const started = new Promise<void>((resolve) => { entered = resolve; });
      gate = new Promise<void>((resolve) => { releaseNext = resolve; });
      return { started, release: () => releaseNext?.() };
    },
    async hold() {
      await mkdir(path.dirname(lock), { recursive: true });
      // A save of the running Run may hold the lock for a moment; take it once that save ends.
      await vi.waitFor(() => writeFile(lock, `${process.pid} stop-admission-test\n`, { flag: 'wx' }), { timeout: 5_000, interval: 20 });
    },
    async unlock() { await rm(lock, { force: true }); },
    async close() {
      await rm(lock, { force: true });
      release();
      releaseNext?.();
      await run.result;
      await runtime.close();
      // Natural completion can leave the existing review drain reading workspace
      // metadata. Keep its provider/env alive during the bounded drain wait;
      // directory removal below still fails if resources remain locked.
      await awaitNoteWork(5_000);
      unregister();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

it.each([false, true])('accepts and repeats Stop under a real Session write lock (shared=%s)', async (shared) => {
  const f = await fixture(shared);
  try {
    await f.hold();
    // Positive control: this is the real storage lock, not a mocked read failure.
    await expect(new FileSessionStorage({ sessionsDir: f.sessionsDir }).read(f.session.id))
      .rejects.toMatchObject({ code: 'data_changed' });
    await expect(f.runtime.runs.get(f.run.runId)).resolves.toMatchObject({ sessionId: f.session.id });
    const receipt = await f.runtime.runs.abort(f.run.runId);
    expect(receipt).toMatchObject({ accepted: true, state: 'unknown', outcome: 'unknown' });
    expect(f.signal()?.aborted).toBe(true);
    await expect(f.runtime.runs.abort(f.run.runId)).resolves.toEqual({ ...receipt, accepted: false });
    await f.unlock();
    f.release();
    await expect(f.run.result).resolves.toMatchObject({ stop: { state: 'confirmed', outcome: 'interrupted' } });
    // A terminal transition between the client's get and abort must stay readable.
    await f.hold();
    await expect(f.runtime.runs.get(f.run.runId)).resolves.toMatchObject({ phase: 'interrupted' });
    await expect(f.runtime.runs.abort(f.run.runId)).resolves.toMatchObject({ accepted: false, state: 'confirmed' });
  } finally { await f.close(); }
});

it.each([false, true])('rejects an unaccepted Stop bound to a completed Run without stopping its successor (shared=%s)', async (shared) => {
  const f = await fixture(shared);
  let later: Awaited<ReturnType<typeof f.runtime.runs.start>> | undefined;
  try {
    const input = { sessionId: f.session.id, expectedRunId: f.run.runId, requestId: 'lost-before-admission' };
    // The first transport attempt never arrived, so this request has no receipt.
    f.release();
    await expect(f.run.result).resolves.toMatchObject({ phase: 'completed' });
    const next = f.pauseNextRun();
    later = await f.runtime.runs.start({ sessionId: f.session.id, prompt: 'later explicit input',
      mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    await next.started;
    const queued = await f.runtime.runs.start({ sessionId: f.session.id, prompt: 'later queued input',
      mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    await f.hold();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(f.runtime.sessions.cancel(input)).rejects.toMatchObject({
        code: 'conflict', denialSource: 'stale_run', retryable: false,
      });
    }
    expect(f.signal()?.aborted).toBe(false);
    await expect(f.runtime.runs.get(queued.runId)).resolves.toMatchObject({ phase: 'queued' });
    await f.unlock();
    next.release();
    await expect(later.result).resolves.toMatchObject({ phase: 'completed' });
    await expect(queued.result).resolves.toMatchObject({ phase: 'completed' });
  } finally { await f.close(); await later?.result; }
});

it('retains natural completion when Stop loses the terminal race under a real write lock', async () => {
  const f = await fixture(true);
  try {
    f.release();
    await expect(f.run.result).resolves.toMatchObject({ phase: 'completed' });
    await f.hold();
    await expect(f.runtime.runs.get(f.run.runId)).resolves.toMatchObject({ phase: 'completed' });
    await expect(f.runtime.runs.abort(f.run.runId)).resolves.toMatchObject({
      accepted: false, state: 'confirmed', outcome: 'completed', phase: 'completed',
    });
    expect(f.signal()?.aborted).toBe(false);
  } finally { await f.close(); }
});

it('rejects a first Session Stop when its queued target terminates during admission', async () => {
  const f = await fixture(true);
  try {
    const target = await f.runtime.runs.start({ sessionId: f.session.id, prompt: 'queued target',
      mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    // Start Session Stop first; the single-Run abort settles its target while
    // Session Stop yields for the admitted identity check.
    const stopped = expect(f.runtime.sessions.cancel({ sessionId: f.session.id,
      expectedRunId: target.runId, requestId: 'terminal-during-admission' }))
      .rejects.toMatchObject({ code: 'conflict', denialSource: 'stale_run' });
    await expect(f.runtime.runs.abort(target.runId)).resolves.toMatchObject({
      accepted: true, state: 'confirmed', phase: 'cancelled',
    });
    await stopped;
    await expect(target.result).resolves.toMatchObject({ phase: 'cancelled' });
    expect(f.signal()?.aborted).toBe(false);
    f.release();
    await expect(f.run.result).resolves.toMatchObject({ phase: 'completed' });
  } finally { await f.close(); }
});

it.each(['hydrated', 'persisted-only'] as const)('rejects another live owner for a %s Run before reading locked Session history', async (record) => {
  const f = await fixture(true);
  // Product Hosts cannot share a Session writer. Share only durable Run controls;
  // the foreign observer has no Session history and must reject by Run ownership first.
  const observer = await createKodaXRuntime({ homeDir: f.root, sessionsDir: path.join(f.root, 'observer-sessions'), sharedDaemonHost: true });
  let target = f.run;
  try {
    // The second Run did not exist when the observer hydrated its Run records.
    target = record === 'hydrated' ? f.run : await f.runtime.runs.start({
      sessionId: f.session.id, prompt: 'queued after observer started', mode: 'managed_task',
      options: { model: 'stop-test', lsp: false },
    });
    await f.hold();
    await expect(observer.runs.abort(target.runId)).rejects.toMatchObject({ code: 'conflict' });
    await expect(observer.sessions.cancel({ sessionId: f.session.id, expectedRunId: target.runId, requestId: 'foreign-owner' }))
      .rejects.toMatchObject({ code: 'conflict', denialSource: 'run_ownership' });
    expect(f.signal()?.aborted).toBe(false);
  } finally {
    await observer.close();
    // Do not release the first Run while this fixture-only queued Run can start.
    if (target !== f.run) {
      await f.runtime.runs.abort(target.runId);
      await target.result;
    }
    await f.close();
  }
});

it('atomically stops a bound Session frontier under a write lock without consuming later Runs', async () => {
  const f = await fixture(true);
  try {
    const queued = await f.runtime.runs.start({ sessionId: f.session.id,
      prompt: 'must never execute', mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    const input = { sessionId: f.session.id, expectedRunId: f.run.runId, requestId: 'stop-frontier' };
    await f.hold();
    await expect(f.runtime.sessions.cancel({ ...input, sessionId: 'wrong-session' }))
      .rejects.toMatchObject({ code: 'conflict', denialSource: 'session_binding' });
    expect(f.signal()?.aborted).toBe(false);
    const stopped = await f.runtime.sessions.cancel(input);
    expect(stopped.receipts).toEqual([
      expect.objectContaining({ runId: queued.runId, accepted: true, state: 'confirmed', outcome: 'cancelled' }),
      expect.objectContaining({ runId: f.run.runId, accepted: true, state: 'unknown' }),
    ]);
    expect(f.signal()?.aborted).toBe(true);
    await expect(queued.result).resolves.toMatchObject({ phase: 'cancelled' });
    await f.unlock();
    const later = await f.runtime.runs.start({ sessionId: f.session.id,
      prompt: 'new explicit input', mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    const repeated = await f.runtime.sessions.cancel(input);
    expect(repeated.frontier).toBe(stopped.frontier);
    expect(repeated.receipts.map((receipt) => receipt.runId)).not.toContain(later.runId);
    expect(repeated.receipts.every((receipt) => !receipt.accepted)).toBe(true);
    f.release();
    await expect(later.result).resolves.toMatchObject({ phase: 'completed' });
  } finally { await f.close(); }
});

it('keeps a partially delivered Stop fenced when an older successful request is replayed', async () => {
  const f = await fixture(true);
  let controlLock: string | undefined;
  try {
    // A Stop abandons the provider call (Issue 421), so the stopped Run settles on
    // its own shortly after. Keep it unconfirmed under the Session write lock until
    // the partial Stop below is published: once it has settled, a new Stop bound to
    // it is stale and nothing is fenced.
    await f.hold();
    const old = { sessionId: f.session.id, expectedRunId: f.run.runId, requestId: 'old-stop' };
    await f.runtime.sessions.cancel(old);
    const queued = await f.runtime.runs.start({ sessionId: f.session.id, prompt: 'must stay fenced',
      mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    controlLock = path.join(f.root, '.kodax', 'runtime', 'profiles', 'default', 'runs', queued.runId, 'status.json.lock');
    await writeFile(controlLock, JSON.stringify({ pid: process.pid, token: 'held-stop-test' }), { flag: 'wx' });
    const current = { ...old, requestId: 'current-stop' };
    await expect(f.runtime.sessions.cancel(current)).rejects.toThrow('Runtime status lock timed out');
    await rm(controlLock);
    await f.unlock();
    await f.runtime.sessions.cancel(old);
    f.release();
    await f.run.result;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await f.runtime.runs.get(queued.runId)).phase).toBe('queued');
    await f.runtime.sessions.cancel(current);
    await expect(queued.result).resolves.toMatchObject({ phase: 'cancelled' });
  } finally { if (controlLock) await rm(controlLock, { force: true }); await f.close(); }
});

it('accepts locked Session Stop and replays its frontier after Runtime restart', async () => {
  const f = await fixture(true);
  const input = { sessionId: f.session.id, expectedRunId: f.run.runId, requestId: 'restart-replay' };
  try {
    await f.hold();
    const receipt = await f.runtime.sessions.cancel(input);
    expect(receipt.receipts[0]).toMatchObject({ runId: f.run.runId, accepted: true });
    expect(f.signal()?.aborted).toBe(true);
    await f.unlock();
    f.release();
    await f.run.result;
    const next = f.pauseNextRun();
    const later = await f.runtime.runs.start({ sessionId: f.session.id, prompt: 'after accepted Stop settled',
      mode: 'managed_task', options: { model: 'stop-test', lsp: false } });
    await next.started;
    await f.hold();
    await expect(f.runtime.sessions.cancel(input)).resolves.toMatchObject({ frontier: receipt.frontier,
      receipts: [expect.objectContaining({ runId: f.run.runId, accepted: false, outcome: 'interrupted' })] });
    await expect(f.runtime.sessions.cancel({ ...input, requestId: 'unaccepted-after-settlement' }))
      .rejects.toMatchObject({ code: 'conflict', denialSource: 'stale_run' });
    expect(f.signal()?.aborted).toBe(false);
    await f.unlock();
    next.release();
    await expect(later.result).resolves.toMatchObject({ phase: 'completed' });
    await f.runtime.close();
    const restarted = await createKodaXRuntime({ homeDir: f.root, sessionsDir: f.sessionsDir, sharedDaemonHost: true });
    try {
      await f.hold();
      await expect(restarted.sessions.cancel(input)).resolves.toMatchObject({ frontier: receipt.frontier,
        receipts: [expect.objectContaining({ accepted: false, state: 'confirmed', outcome: 'interrupted' })] });
      await expect(restarted.sessions.cancel({ ...input, expectedRunId: 'another-run' }))
        .rejects.toMatchObject({ code: 'conflict', denialSource: 'session_binding' });
    } finally { await f.unlock(); await restarted.close(); }
  } finally { await f.close(); }
});
