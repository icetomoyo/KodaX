import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXProviderConfig, type KodaXStreamResult, type KodaXProviderStreamOptions, type KodaXMessage,
  type KodaXToolDefinition, type KodaXReasoningRequest } from '@kodax-ai/llm';
import { readKodaXClientExits } from '@kodax-ai/kodax/client';
import { createKodaXRuntime, type RuntimeSubmitInput } from "../tests/runtime-fixture.js";
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import { writeRuntimeDaemonShutdownOutcome } from '@kodax-ai/host/internal/runtime-daemon/state';
import { runtimeClientPrincipal } from '@kodax-ai/host/internal/runtime-daemon/client-lifecycle';
import { readProcessStartIdentity } from '@kodax-ai/agent';
import type { ClientExitReceipt } from '@kodax-ai/coding/client-contract';

type TestHost = Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
type HostClient = KodaXHostClient<'local'>;

/** A v2 client of the test Host as one stable client instance: its exits are kept under that identity. */
function connectAs(host: TestHost, homeDir: string, client: { readonly name: string; readonly instanceId: string; readonly instanceSecret?: string }): Promise<HostClient> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The test Host published no token.');
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(host.endpoint), {
      client: { ...client, version: '1.0.0' }, auth: { scheme: 'ipc', token },
    }),
  });
}

async function startSession(client: HostClient, homeDir: string, provider: string): Promise<string> {
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await client.call('session.settings.update', {
    requestId: createRequestId(), sessionId: session.id, patch: { provider, permissionMode: 'full-access' },
  });
  return session.id;
}

async function phaseOf(client: HostClient, runId: string): Promise<string> {
  return (await client.call('run.get', { runId })).run.phase;
}

it('keeps replacement Host work alive across reconnects and replays of a verified old unknown exit', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-exit-replacement-'));
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  let entered = false;
  class Provider extends KodaXBaseProvider {
    readonly name = 'exit-replacement-test'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_EXIT_REPLACEMENT_TEST', model: 'fixture', supportsThinking: false };
    async stream(): Promise<KodaXStreamResult> {
      entered = true;
      await done;
      return { textBlocks: [{ type: 'text', text: 'replacement complete' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_EXIT_REPLACEMENT_TEST', 'fixture');
  registerModelProvider('exit-replacement-test', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'exit-replacement-test' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid,
    createdAt: runtime.identity.startedAt, kind: 'daemon', processStartIdentity: readProcessStartIdentity(process.pid) });
  if (!lock) throw new Error('Missing replacement Host lock');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const,
    path: process.platform === 'win32' ? `\\\\.\\pipe\\kodax-exit-replacement-${randomUUID()}` : path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const info = { name: 'Space', instanceId: 'space-old-exit', instanceSecret: 'old-exit-recovery-secret-32-characters' };
  let client = await connectAs(host, homeDir, info);
  try {
    const old: ClientExitReceipt = { requestId: 'old-quit', clientId: runtimeClientPrincipal(info.instanceId, info.instanceSecret),
      runtimeId: 'rt_old_exit', accepted: true, requestedAt: '2026-10-26T00:00:00.000Z', updatedAt: '2026-10-26T00:00:00.000Z',
      cleanup: { state: 'unknown', runIds: ['old-run'], operationIds: [], actorTurns: [], withdrawnInputs: [],
        issues: ['Client memory work remains unconfirmed.'] },
      host: { requested: true, state: 'accepted', owner: { runtimeId: 'rt_old_exit', pid: 2_147_483_647, kind: 'daemon',
        processStartIdentity: 'gone-host-generation', processContainment: 'windows-job', supervisorPid: 2_147_483_646,
        supervisorProcessStartIdentity: 'gone-supervisor-generation' } } };
    const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
    const dir = path.join(paths.rootDir, 'client-exits', digest(old.clientId));
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${digest(old.requestId)}.json`);
    const original = JSON.stringify(old);
    await writeFile(file, original);
    writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: old.runtimeId, pid: old.host.owner.pid,
      status: 'succeeded', completedAt: '2026-10-26T00:01:00.000Z' });
    const sessionId = await startSession(client, homeDir, 'exit-replacement-test');
    const { input } = await client.call('input.submit', { requestId: 'replacement-work', sessionId, text: 'Keep working.' });
    await expect.poll(() => entered, { timeout: 15_000 }).toBe(true);
    for (let restart = 0; restart < 3; restart += 1) {
      client.close();
      expect((await readKodaXClientExits({ homeDir, clientInfo: info }))[0]).toMatchObject({
        cleanup: old.cleanup, host: { replacementRunning: true }, recovery: { state: 'ready' },
      });
      client = await connectAs(host, homeDir, info);
      expect((await client.call('client.exit.list')).items).toEqual([]);
      // Asking again for the old exit answers with it, and stops nothing of the replacement Host.
      expect((await client.call('client.exit.request', { requestId: old.requestId, shutdownHost: true })).exit).toMatchObject({
        id: old.requestId, runtimeId: old.runtimeId, cleanup: old.cleanup, recovery: { state: 'ready' },
      });
      expect(await phaseOf(client, input.runId!)).toBe('running');
      expect(await readFile(file, 'utf8')).toBe(original);
    }
    release();
    await expect(client.call('run.wait', { runId: input.runId! })).resolves.toMatchObject({ run: { phase: 'completed' } });
  } finally {
    release(); client.close(); await host.close(); await runtime.close();
    clearRuntimeModelProviders(); vi.unstubAllEnvs(); await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it('durably settles only this client work, protects the other client, and resumes the receipt after disconnect', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-exit-'));
  let release!: () => void;
  const done = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  class Provider extends KodaXBaseProvider {
    readonly name = 'exit-test'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_EXIT_TEST', model: 'test', supportsThinking: false };
    async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], _system: string,
      _reasoning?: boolean | KodaXReasoningRequest, _options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
      calls += 1;
      await Promise.race([done, new Promise<never>((_, reject) => signal?.addEventListener('abort',
        () => reject(new DOMException('Cancelled', 'AbortError')), { once: true }))]);
      return { textBlocks: [{ type: 'text', text: 'done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_EXIT_TEST', 'fixture');
  registerModelProvider('exit-test', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'exit-test' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid,
    createdAt: runtime.identity.startedAt, kind: 'daemon', processStartIdentity: readProcessStartIdentity(process.pid) });
  if (!lock) throw new Error('Missing Host lock');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const,
    path: process.platform === 'win32' ? `\\\\.\\pipe\\kodax-exit-${randomUUID()}` : path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const info = { name: 'Space', instanceId: 'space-exit', instanceSecret: 's'.repeat(32) };
  const first = await connectAs(host, homeDir, info);
  const other = await connectAs(host, homeDir, { name: 'other', instanceId: `other-${randomUUID()}` });
  try {
    const a = await startSession(first, homeDir, 'exit-test');
    const b = await startSession(other, homeDir, 'exit-test');
    const { input: own } = await first.call('input.submit', { requestId: 'own', sessionId: a, text: 'Wait.' });
    const { input: foreign } = await other.call('input.submit', { requestId: 'foreign', sessionId: b, text: 'Keep working.' });
    await expect.poll(async () => {
      for (const id of [own.runId!, foreign.runId!]) {
        const { run } = await first.call('run.get', { runId: id });
        if (run.outcome?.status === 'failed') throw new Error(run.outcome.message ?? run.outcome.code);
      }
      return calls;
    }, { timeout: 10_000 }).toBe(2);
    const spawn = (client: HostClient, taskName: string, objective: string) => client.call('actor.spawn', {
      requestId: createRequestId(), sessionId: a, taskName, objective, capabilities: { providers: ['exit-test'], tools: [] },
    });
    const ownActor = await spawn(first, 'own-actor', 'Wait independently.');
    const foreignActor = await spawn(other, 'foreign-actor', 'Keep inspecting independently.');
    await expect.poll(() => calls, { timeout: 10_000 }).toBe(4);
    await first.call('input.submit', { requestId: 'queued', sessionId: a, text: 'Never consume.', delivery: 'after_turn' });
    await other.call('input.submit', { requestId: 'foreign-queued', sessionId: a, text: 'Keep this client work.', delivery: 'after_turn' });
    const { exit: receipt } = await first.call('client.exit.request', { requestId: 'quit-space', shutdownHost: true });
    expect(receipt).toMatchObject({ id: 'quit-space', cleanup: { state: 'pending' } });
    await expect(first.call('client.exit.request', { requestId: 'quit-space' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    await expect(other.call('client.exit.request', { requestId: ' ' })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    // Another client sees none of this client's exits.
    await expect(other.call('client.exit.get', { exitId: 'quit-space' })).rejects.toMatchObject({ kodaxCode: 'not_found' });
    expect((await other.call('client.exit.list')).items).toEqual([]);
    const readExit = async () => (await first.call('client.exit.get', { exitId: 'quit-space' })).exit;
    await expect.poll(async () => {
      const result = await readExit();
      if (result.cleanup.state === 'failed') throw new Error(result.cleanup.issues.join('; '));
      return result.cleanup.state;
    }).toBe('succeeded');
    await expect(other.call('host.preflight')).resolves.toMatchObject({
      canStop: false, activeRunIds: expect.arrayContaining([foreign.runId]),
      activeAgentTurns: expect.arrayContaining([expect.objectContaining({ actorPath: foreignActor.actorPath, turnId: foreignActor.turnId })]),
    });
    await expect.poll(async () => (await readExit()).host.state).toBe('protected');
    expect(await readExit()).toMatchObject({ cleanup: { runIds: expect.arrayContaining([own.runId]),
      actorTurns: [{ actorPath: ownActor.actorPath, turnId: ownActor.turnId }],
      withdrawnInputs: [{ sessionId: a, inputId: 'queued' }] }, host: { state: 'protected' } });
    expect((await other.call('actor.output', { sessionId: a, actorPath: foreignActor.actorPath })).state).toBe('running');
    expect(await phaseOf(other, foreign.runId!)).toBe('running');
    const queuedForeignRun = async () => (await other.call('input.get', { sessionId: a, inputId: 'foreign-queued' })).input.runId;
    await expect.poll(queuedForeignRun).toBeTruthy();
    expect(await phaseOf(other, (await queuedForeignRun())!)).toBe('running');
    // The exited identity starts nothing new.
    await expect(first.call('input.submit', { requestId: 'late', sessionId: a, text: 'Too late.' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    await expect(first.call('session.compact', { requestId: createRequestId(), sessionId: a })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    await expect(first.call('workflow.start', { requestId: createRequestId(), sessionId: a, name: 'research' })).rejects.toMatchObject({ kodaxCode: 'conflict' });
    first.close();
    const resumed = await connectAs(host, homeDir, info);
    try {
      expect((await resumed.call('client.exit.get', { exitId: 'quit-space' })).exit)
        .toMatchObject({ runtimeId: receipt.runtimeId, host: { state: 'protected' } });
      expect((await resumed.call('client.exit.list')).items).toHaveLength(1);
      expect(await readKodaXClientExits({ homeDir, clientInfo: info })).toHaveLength(1);
      expect(await readKodaXClientExits({ homeDir, clientInfo: { ...info, instanceSecret: 'x'.repeat(32) } })).toEqual([]);
    } finally { resumed.close(); }
    release();
    expect((await other.call('run.wait', { runId: foreign.runId! })).run.phase).toBe('completed');
  } finally {
    release(); first.close(); other.close(); await host.close(); await runtime.close();
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it('rechecks the trusted Host fence after asynchronous access and before interrupt enqueue', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-exit-interrupt-fence-'));
  let signalEntered: () => void = () => {};
  const providerEntered = new Promise<void>((resolve) => { signalEntered = resolve; });
  class Provider extends KodaXBaseProvider {
    readonly name = 'interrupt-fence'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_INTERRUPT_FENCE', model: 'fixture', supportsThinking: false };
    async stream(_messages: KodaXMessage[], _tools: KodaXToolDefinition[], _system: string,
      _reasoning?: boolean | KodaXReasoningRequest, _options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
      signalEntered();
      await new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true }));
      throw new Error('Unreachable after cancellation.');
    }
  }
  vi.stubEnv('KODAX_INTERRUPT_FENCE', 'fixture'); registerModelProvider('interrupt-fence', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'interrupt-fence' });
  try {
    const session = await runtime.sessions.create({ gitRoot: homeDir });
    await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
    const active = await runtime.runs.start({ sessionId: session.id, input: { type: 'text', text: 'Wait.' },
      options: { agentMode: 'ama' } });
    // Cold Actor preparation may exceed the poll helper's default deadline.
    // Leave time for cleanup even if the fixture never reaches the Provider.
    let readinessTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        providerEntered,
        active.result.then((result) => { throw new Error(`Fixture ended before Provider entry: ${result.phase}`); }),
        new Promise<never>((_, reject) => {
          readinessTimer = setTimeout(() => reject(new Error('Fixture Provider did not enter.')), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(readinessTimer);
    }
    let allowed = true;
    let checks = 0;
    const assertAdmission = () => {
      checks += 1;
      if (!allowed) throw Object.assign(new Error('Client exit accepted'), { code: 'conflict' });
      queueMicrotask(() => { allowed = false; });
    };
    // The callback is supplied by the trusted Host, never serialized from a client.
    await expect(runtime.runs.submitInput({ sessionId: session.id, afterRunId: active.runId,
      delivery: 'interrupt', input: { type: 'text', text: 'Late intent.' }, assertAdmission } as RuntimeSubmitInput))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(checks).toBe(2);
    await runtime.runs.abort(active.runId);
    // The session write-lock queue releases its directory slightly after the
    // runtime closes; give the removal the same retry budget the other cases
    // in this file use.
  } finally { await runtime.close(); clearRuntimeModelProviders(); vi.unstubAllEnvs(); await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}, 30_000);

it('cancels ordinary owned work while an uncooperative compaction stays unknown and recoverable', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-exit-compaction-'));
  let finishCompact!: () => void;
  const compactHold = new Promise<void>(resolve => { finishCompact = resolve; });
  let compactEntered = false;
  let runEntered = false;
  class Provider extends KodaXBaseProvider {
    readonly name = 'uncooperative-compact'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_EXIT_COMPACT_FIXTURE', model: 'test', supportsThinking: false };
    async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[], system: string,
      _reasoning?: boolean | KodaXReasoningRequest, _options?: KodaXProviderStreamOptions, signal?: AbortSignal): Promise<KodaXStreamResult> {
      const prompt = system + JSON.stringify(messages);
      if (prompt.includes('HOLD-COMPACTION')) { compactEntered = true; await compactHold; }
      else if (prompt.includes('CANCEL-ORDINARY-RUN')) {
        runEntered = true;
        await new Promise<never>((_, reject) => signal!.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true }));
      }
      return { textBlocks: [{ type: 'text', text: 'Fixture evidence.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_EXIT_COMPACT_FIXTURE', 'fixture');
  registerModelProvider('uncooperative-compact', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'uncooperative-compact' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Missing Host lock');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const,
    path: process.platform === 'win32' ? `\\\\.\\pipe\\kodax-exit-compact-${randomUUID()}` : path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const client = await connectAs(host, homeDir, { name: 'exit-compaction', instanceId: `exit-compaction-${randomUUID()}`, instanceSecret: randomUUID() });
  let compact: Promise<unknown> | undefined;
  try {
    const session = await startSession(client, homeDir, 'uncooperative-compact');
    const busy = await startSession(client, homeDir, 'uncooperative-compact');
    for (let index = 0; index < 3; index += 1) {
      const { input: warm } = await client.call('input.submit', { requestId: `warm-${index}`, sessionId: session, text: 'Preserve ownership evidence. '.repeat(700) });
      expect((await client.call('run.wait', { runId: warm.runId! })).run.phase).toBe('completed');
    }
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session, patch: { compactionTriggerTokens: 5000 } });
    const history = async () => (await client.call('history.read', { sessionId: session })).items.map(({ id, text }) => ({ id, text }));
    const before = await history();
    const { input: active } = await client.call('input.submit', { requestId: 'busy', sessionId: busy, text: 'CANCEL-ORDINARY-RUN' });
    // Submission acknowledges admission, not provider entry; allow the Host startup budget under suite load.
    await expect.poll(() => runEntered, { timeout: 10_000 }).toBe(true);
    compact = client.call('session.compact', { requestId: createRequestId(), sessionId: session, instructions: 'HOLD-COMPACTION' })
      .then(result => result, error => error as Error);
    await expect.poll(() => compactEntered).toBe(true);
    await client.call('client.exit.request', { requestId: 'quit' });
    await expect.poll(() => phaseOf(client, active.runId!), { timeout: 4_000 }).not.toBe('running');
    const readExit = async () => (await client.call('client.exit.get', { exitId: 'quit' })).exit;
    await expect.poll(async () => (await readExit()).cleanup.state, { timeout: 5_000 }).toBe('unknown');
    expect((await readExit()).cleanup.operationIds).toHaveLength(1);
    expect((await client.call('client.exit.list')).items)
      .toContainEqual(expect.objectContaining({ id: 'quit', cleanup: expect.objectContaining({ state: 'unknown' }) }));
    finishCompact(); await compact;
    // The compaction finished after the exit, so it did not rewrite the conversation.
    expect(await history()).toEqual(before);
    await client.call('client.exit.request', { requestId: 'quit' });
    await expect.poll(async () => (await readExit()).cleanup.state).toBe('succeeded');
  } finally {
    finishCompact(); await compact; client.close(); await host.close(); await runtime.close();
    clearRuntimeModelProviders(); vi.unstubAllEnvs(); await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
