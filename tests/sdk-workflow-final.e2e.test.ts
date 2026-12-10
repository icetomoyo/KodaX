import { mkdir, mkdtemp, readFile, realpath, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createKodaXRuntime } from './runtime-fixture.js';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '@kodax-ai/host/internal/runtime-daemon/state';

/**
 * Workflows run in an independent Host process (tests/sdk-contract-host.fixture.ts)
 * so the Host can be killed. A v2 client starts, stops and reads them; the
 * engine reads what only it keeps, such as the result's artifact references,
 * and resumes cleanup after a cold restart.
 */
const execFileAsync = promisify(execFile);
// A Run started over v2 names its run directory with a 64-hex id, and Git for
// Windows refuses a worktree path over about 215 characters, so the fixture
// homes and tree names stay short.
type Client = KodaXHostClient<'local'>;
type HostProcess = { readonly child: ReturnType<typeof spawn>; readonly endpoint: string };

async function fixtureHome(prefix: string, gitProject?: string): Promise<{ homeDir: string; git: (args: string[]) => Promise<unknown> }> {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), prefix));
  await mkdir(path.join(homeDir, '.kodax'), { recursive: true });
  await writeFile(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({ provider: 'workflow-fixture', model: 'fixture',
    customProviders: [{ name: 'workflow-fixture', protocol: 'openai', model: 'fixture',
      baseUrl: 'http://127.0.0.1:1/v1', apiKeyEnv: 'KODAX_UNUSED_WORKFLOW_FIXTURE_KEY' }] }));
  const git = (args: string[]) => execFileAsync('git', args, { cwd: homeDir, windowsHide: true });
  if (gitProject !== undefined) {
    await git(['init']); await git(['config', 'user.name', 'Fixture']); await git(['config', 'user.email', 'fixture@example.invalid']);
    await writeFile(path.join(homeDir, 'project.txt'), gitProject);
    await git(['add', 'project.txt']); await git(['commit', '-m', 'fixture']);
  }
  return { homeDir, git };
}

async function launchHost(homeDir: string, children: ReturnType<typeof spawn>[], crash = false): Promise<HostProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', path.resolve('tests/sdk-contract-host.fixture.ts'),
    homeDir, ...(crash ? ['crash-on-workflow-terminal'] : [])], { cwd: process.cwd(), windowsHide: true,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(API_KEY|TOKEN|SECRET|PASSWORD)$/.test(key))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.push(child); child.stdout!.resume(); child.stderr!.resume();
  const ready = await Promise.race([
    once(child, 'message').then(([value]) => value as { endpoint: string; pid: number }),
    once(child, 'exit').then(([code]) => { throw new Error(`Workflow fixture Host exited before ready: ${String(code)}`); }),
  ]);
  expect(ready.pid).not.toBe(process.pid);
  return { child, endpoint: ready.endpoint };
}

async function stopHost(host: HostProcess): Promise<void> {
  if (host.child.exitCode !== null || host.child.signalCode !== null) return;
  const exited = once(host.child, 'exit'); host.child.send('close'); await exited;
}

async function killHosts(children: ReturnType<typeof spawn>[]): Promise<void> {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited;
  }
}

async function connect(homeDir: string, host: HostProcess): Promise<Client> {
  const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
  if (token === undefined) throw new Error('The fixture Host published no token.');
  const endpoint = { kind: process.platform === 'win32' ? 'pipe' as const : 'unix' as const, path: host.endpoint };
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(endpoint), {
      client: { name: 'workflow-final', version: '1.0.0', instanceId: `workflow-final-${randomUUID()}` },
      auth: { scheme: 'ipc', token },
    }),
  });
}

const waitingSource = 'async function run(wf) { wf.log("waiting"); await new Promise(() => {}); return "unexpected"; }';
const manifest = (name: string, phase: string) => ({ name, description: `Fixture ${name}.`, phases: [phase],
  readOnly: true, maxAgents: 1, maxConcurrency: 1, patterns: ['fan-out-and-synthesize'] });

async function startWorkflow(client: Client, sessionId: string, name: string, source: string, args?: Record<string, unknown>) {
  return client.call('workflow.start', { requestId: createRequestId(), sessionId,
    script: { manifest: manifest(name, 'wait'), source }, ...(args === undefined ? {} : { args }) });
}

async function workflowOf(client: Client, sessionId: string, workflowId: string) {
  return (await client.call('workflow.get', { sessionId, workflowId })).workflow;
}

async function outcomeOf(client: Client, runId: string) {
  for (;;) {
    const { run } = await client.call('run.wait', { runId, timeoutMs: 30_000 }).catch((error: unknown) => {
      if ((error as { kodaxCode?: string }).kodaxCode === 'timeout') return { run: undefined };
      throw error;
    });
    if (run?.outcome) return run.outcome;
  }
}

async function workflowReports(client: Client, sessionId: string) {
  return (await client.call('history.read', { sessionId })).items.filter(item => item.task?.source === 'workflow');
}

it.each(['success', 'failure', 'cancel', 'partial-cleanup', 'crash'] as const)('persists Workflow %s after disconnect and a cold Host restart', async outcome => {
  const worktrees = outcome === 'partial-cleanup' || outcome === 'crash';
  const { homeDir, git } = await fixtureHome('kodax-wf-', worktrees ? 'Preserved project original.' : undefined);
  const children: ReturnType<typeof spawn>[] = [];
  let host = await launchHost(homeDir, children);
  const client = await connect(homeDir, host);
  let peer = await connect(homeDir, host);
  let cleanupPaths: { scratch: string; locked: string; referenced: string; unknown: string; runDir: string } | undefined;
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const started = await startWorkflow(client, session.id, 'durable-final', outcome === 'success'
      ? 'async function run(wf, args) { return { synthesis: "Durable workflow answer", details: [1,2,3] }; }'
      : outcome === 'failure'
        ? 'async function run(wf, args) { if (args.fail) throw new Error("Durable workflow failure"); return "unexpected success"; }'
        : 'async function run(wf, args) { await wf.artifact("reference", { originalPath: "worktrees/ref/project.txt" }); wf.log("waiting for Stop"); await new Promise(() => {}); return "unexpected success"; }',
    { fail: true });
    client.close();
    const runDir = async () => {
      const workflow = await workflowOf(peer, session.id, started.workflowId);
      if (workflow.runDir === undefined) throw new Error('The owner did not receive the Workflow run directory.');
      return workflow.runDir;
    };
    if (outcome === 'cancel' || worktrees) {
      await expect.poll(async () => (await workflowOf(peer, session.id, started.workflowId)).latestMessage, { timeout: 10_000 }).toBe('waiting for Stop');
      if (worktrees) {
        const dir = await runDir();
        cleanupPaths = { runDir: dir, scratch: path.join(dir, 'worktrees', 'scratch'),
          locked: path.join(dir, 'worktrees', 'locked'), referenced: path.join(dir, 'worktrees', 'ref'),
          unknown: path.join(path.dirname(dir), 'unknown-run', 'worktrees', 'unknown') };
        for (const target of [cleanupPaths.scratch, cleanupPaths.locked, cleanupPaths.referenced, cleanupPaths.unknown]) {
          await git(['worktree', 'add', '--detach', target, 'HEAD']);
        }
        await git(['worktree', 'lock', cleanupPaths.locked, '--reason', 'fixture cleanup interruption']);
      }
      if (outcome === 'crash') {
        const beforeCrash = await readFile(path.join(cleanupPaths!.runDir, 'events.jsonl'), 'utf8');
        peer.close();
        const exited = once(host.child, 'exit'); host.child.kill('SIGKILL'); await exited;
        host = await launchHost(homeDir, children);
        peer = await connect(homeDir, host);
        expect((await peer.call('run.get', { runId: started.runId })).run.outcome)
          .toMatchObject({ status: 'interrupted', effects: 'unknown', code: 'daemon_crashed' });
        expect(await workflowReports(peer, session.id)).toEqual([]);
        for (const target of [cleanupPaths!.scratch, cleanupPaths!.locked, cleanupPaths!.referenced, cleanupPaths!.unknown]) {
          expect(existsSync(target)).toBe(true);
        }
        expect(await readFile(path.join(cleanupPaths!.runDir, 'events.jsonl'), 'utf8')).toBe(beforeCrash);
        expect(existsSync(path.join(cleanupPaths!.runDir, 'cleanup.json'))).toBe(false);
        return;
      }
      await peer.call('workflow.stop', { requestId: createRequestId(), sessionId: session.id, workflowId: started.workflowId });
    }
    const status = outcome === 'success' ? 'completed' : outcome === 'failure' ? 'failed' : 'cancelled';
    expect((await outcomeOf(peer, started.runId)).status).toBe(outcome === 'success' || outcome === 'failure' ? status : 'interrupted');
    const reports = await workflowReports(peer, session.id);
    expect(reports).toMatchObject([{ task: { source: 'workflow', status, runId: started.runId } }]);
    const text = reports[0]!.text;
    const resultFile = path.join(await runDir(), 'result.json');
    if (outcome === 'success') {
      expect(text).toContain('Durable workflow answer');
      expect((await workflowOf(peer, session.id, started.workflowId)).result).toContain('Durable workflow answer');
      expect(JSON.parse(await readFile(resultFile, 'utf8'))).toEqual({ version: 1,
        value: { synthesis: 'Durable workflow answer', details: [1, 2, 3] } });
    } else if (outcome === 'failure') {
      expect(text).toContain('Durable workflow failure');
    }
    expect(text).not.toContain(homeDir);
    if (cleanupPaths) {
      const receipt = path.join(cleanupPaths.runDir, 'cleanup.json');
      await expect.poll(() => existsSync(receipt), { timeout: 10_000 }).toBe(true);
      expect(JSON.parse(await readFile(receipt, 'utf8')).completed).toBe(false);
      expect(existsSync(cleanupPaths.scratch)).toBe(false);
      expect(existsSync(cleanupPaths.locked)).toBe(true);
      expect(existsSync(cleanupPaths.referenced)).toBe(true);
      expect(existsSync(cleanupPaths.unknown)).toBe(true);
    }
    peer.close(); await stopHost(host);
    if (cleanupPaths) await git(['worktree', 'unlock', cleanupPaths.locked]);
    // Cold restart: the engine resumes the interrupted cleanup and keeps the report.
    const engine = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
    try {
      if (cleanupPaths) {
        await expect.poll(() => existsSync(cleanupPaths!.locked), { timeout: 10_000 }).toBe(false);
        await expect.poll(async () => JSON.parse(await readFile(path.join(cleanupPaths!.runDir, 'cleanup.json'), 'utf8')).completed,
          { timeout: 10_000 }).toBe(true);
        expect(existsSync(cleanupPaths.referenced)).toBe(true);
        expect(existsSync(cleanupPaths.unknown)).toBe(true);
        expect(await readFile(path.join(homeDir, 'project.txt'), 'utf8')).toBe('Preserved project original.');
        expect(await readdir(path.join(homeDir, '.kodax', 'runtime', 'workflow-cleanups'))).toEqual([]);
      }
      const recovered = (await engine.sessions.readHistory(session.id)).items.filter(item => item.taskResult?.source === 'workflow');
      expect(recovered.map(item => item.text)).toEqual([text]);
      const refs = recovered[0]!.taskResult?.artifactRefs ?? [];
      expect(refs.some(ref => path.basename(ref) === 'run.json')).toBe(true);
      expect(refs.includes(resultFile)).toBe(outcome === 'success');
    } finally { await engine.close(); }
  } finally {
    client.close(); peer.close();
    await killHosts(children);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it.each([
  { peerActive: false, projectAlias: false },
  { peerActive: true, projectAlias: false },
  { peerActive: true, projectAlias: true },
])('preserves another client project worktree through Workflow cleanup and cold retry (peer active: $peerActive, project alias: $projectAlias)', async ({ peerActive, projectAlias }) => {
  const { homeDir, git } = await fixtureHome('kodax-wfp-', 'Peer project original.');
  const children: ReturnType<typeof spawn>[] = [];
  const first = await launchHost(homeDir, children);
  const client = await connect(homeDir, first);
  const peer = await connect(homeDir, first);
  let releasePeer = () => {};
  const peerGate = new Promise<void>(resolve => { releasePeer = resolve; });
  let peerEntered = false;
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const started = await startWorkflow(client, session.id, 'peer-project', waitingSource);
    await expect.poll(async () => (await workflowOf(client, session.id, started.workflowId)).latestMessage, { timeout: 10_000 }).toBe('waiting');
    const runDir = (await workflowOf(client, session.id, started.workflowId)).runDir;
    if (runDir === undefined) throw new Error('Missing peer project Workflow run directory.');
    const shared = path.join(runDir, 'worktrees', 'shared');
    const scratch = path.join(runDir, 'worktrees', 'scratch');
    const locked = path.join(runDir, 'worktrees', 'locked');
    for (const target of [shared, scratch, locked]) await git(['worktree', 'add', '--detach', target, 'HEAD']);
    await git(['worktree', 'lock', locked, '--reason', 'Resume cleanup after cold Host restart']);
    const peerProjectRoot = projectAlias ? path.join(homeDir, 'peer-project-alias') : shared;
    if (projectAlias) await symlink(shared, peerProjectRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const { session: peerSession } = await peer.call('session.create', { requestId: createRequestId(), projectRoot: peerProjectRoot });
    let peerRunId: string | undefined;
    if (peerActive) {
      peer.answerLeaseRequests(async () => 'fixture-only');
      peer.answerToolCalls(async () => { peerEntered = true; await peerGate; return { content: 'Peer task finished.' }; });
      const { lease: credential } = await peer.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['workflow-fixture'] });
      const { lease: tools } = await peer.call('lease.register', { requestId: createRequestId(), kind: 'host_tool',
        tools: [{ name: 'hold_peer_project', description: 'Hold a read-only peer task.', inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' }] });
      await peer.call('session.settings.update', { requestId: createRequestId(), sessionId: peerSession.id,
        patch: { workMode: 'coding', permissionMode: 'full-access' } });
      peerRunId = (await peer.call('run.startTool', { requestId: createRequestId(), sessionId: peerSession.id, tool: 'hold_peer_project',
        input: {}, text: 'Keep working in this project checkout.', leases: { credential: credential.id, hostTools: tools.id } })).run.id;
      await expect.poll(() => peerEntered, { timeout: 10_000 }).toBe(true);
      expect((await peer.call('run.get', { runId: peerRunId })).run.phase).toBe('running');
    }
    await client.call('workflow.stop', { requestId: createRequestId(), sessionId: session.id, workflowId: started.workflowId });
    expect((await outcomeOf(client, started.runId)).status).toBe('interrupted');
    await expect.poll(() => existsSync(scratch), { timeout: 10_000 }).toBe(false);
    const cleanupReceipt = path.join(runDir, 'cleanup.json');
    await expect.poll(() => existsSync(cleanupReceipt), { timeout: 10_000 }).toBe(true);
    expect(JSON.parse(await readFile(cleanupReceipt, 'utf8')).completed).toBe(false);
    expect(await readFile(path.join(shared, 'project.txt'), 'utf8')).toBe('Peer project original.');
    expect(existsSync(locked)).toBe(true);
    if (peerRunId) {
      expect((await peer.call('run.get', { runId: peerRunId })).run.phase).toBe('running');
      releasePeer();
      expect((await outcomeOf(peer, peerRunId)).status).toBe('completed');
    }
    // A saved project remains a project after its Session is removed. Cold
    // cleanup may retry the unrelated locked tree without reclaiming it.
    await peer.call('session.delete', { requestId: createRequestId(), sessionId: peerSession.id });
    client.close(); peer.close(); await stopHost(first);
    await git(['worktree', 'unlock', locked]);
    await launchHost(homeDir, children);
    await expect.poll(() => existsSync(locked), { timeout: 10_000 }).toBe(false);
    expect(await readFile(path.join(shared, 'project.txt'), 'utf8')).toBe('Peer project original.');
    expect(await readFile(path.join(homeDir, 'project.txt'), 'utf8')).toBe('Peer project original.');
    await expect.poll(async () => JSON.parse(await readFile(cleanupReceipt, 'utf8')).completed,
      { timeout: 10_000 }).toBe(true);
    expect(await readdir(path.join(homeDir, '.kodax', 'runtime', 'workflow-cleanups'))).toEqual([]);
  } finally {
    releasePeer(); client.close(); peer.close();
    await killHosts(children);
    if (path.dirname(homeDir) !== await realpath(os.tmpdir()) || !path.basename(homeDir).startsWith('kodax-wfp-')) {
      throw new Error('Unsafe peer project fixture cleanup.');
    }
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);

it('registers cleanup before the terminal event even if the independent Host crashes inside its listener', async () => {
  const { homeDir, git } = await fixtureHome('kodax-wft-', 'Project remains.');
  const children: ReturnType<typeof spawn>[] = [];
  const host = await launchHost(homeDir, children, true);
  const client = await connect(homeDir, host);
  let reader: Client | undefined;
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const started = await startWorkflow(client, session.id, 'crash-boundary', waitingSource);
    await expect.poll(async () => (await workflowOf(client, session.id, started.workflowId)).latestMessage, { timeout: 10_000 }).toBe('waiting');
    const runDir = (await workflowOf(client, session.id, started.workflowId)).runDir;
    if (runDir === undefined) throw new Error('Missing crash boundary Workflow run directory.');
    const worktree = path.join(runDir, 'worktrees', 'scratch');
    await git(['worktree', 'add', '--detach', worktree, 'HEAD']);
    const exited = once(host.child, 'exit');
    // The Host dies inside the terminal event, so the Stop may never be answered.
    const stop = client.call('workflow.stop', { requestId: createRequestId(), sessionId: session.id, workflowId: started.workflowId })
      .then(() => 'answered' as const, (error: unknown) => error);
    expect((await exited)[0]).toBe(99);
    client.close();
    const stopped = await stop;
    if (stopped !== 'answered') expect(stopped).toBeInstanceOf(HostProtocolError);
    expect(existsSync(worktree)).toBe(true);
    const pendingDir = path.join(homeDir, '.kodax', 'runtime', 'workflow-cleanups');
    expect(await readdir(pendingDir)).toHaveLength(1);
    const replacement = await launchHost(homeDir, children);
    reader = await connect(homeDir, replacement);
    await expect.poll(() => existsSync(worktree), { timeout: 10_000 }).toBe(false);
    await expect.poll(async () => {
      const receipt = JSON.parse(await readFile(path.join(runDir, 'cleanup.json'), 'utf8')) as { completed: boolean };
      return receipt.completed;
    }, { timeout: 10_000 }).toBe(true);
    expect(await readdir(pendingDir)).toEqual([]);
    expect(await workflowReports(reader, session.id)).toMatchObject([
      { text: 'Workflow stopped.', task: { runId: started.runId, status: 'cancelled' } },
    ]);
    expect(await readFile(path.join(homeDir, 'project.txt'), 'utf8')).toBe('Project remains.');
  } finally {
    client.close(); reader?.close();
    await killHosts(children);
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
