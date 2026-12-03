import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  emitKodaXDiagnostic,
  getAgentConfigHome,
  registerManagedChildProcess,
  setKodaXDiagnosticSink,
  withManagedChildProcessConfigHome,
} from '@kodax-ai/agent';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { KodaXBaseProvider, registerModelProvider, type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';

import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { readDaemonStatusSnapshot } from './cli/host.js';
import { acquireRuntimeDaemonLease, claimRuntimePrivateHostHome } from './runtime-daemon/manager.js';
import { acquireRuntimeDaemonProcessLease } from './runtime-daemon/process.js';
import { readRuntimeDaemonLockOwner, resolveRuntimeDaemonPathsFromConfigHome } from './runtime-daemon/state.js';

const MODEL = 'in-process-host-model';
/** The home the test setup gave this file before anything was imported, so the one any import-time constant froze. */
const IMPORT_TIME_HOME = process.env.KODAX_HOME!;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
}, 60_000);

/** Asks the person one question, then answers with what they chose. */
class AskingProvider extends KodaXBaseProvider {
  readonly name = MODEL;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_IN_PROCESS_HOST_KEY', model: MODEL, supportsThinking: false };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'review', name: 'commit_episode_learning_review',
        input: { memoryPlan: { actions: [], warnings: [] } },
      }] };
    }
    const last = messages.at(-1)?.content;
    if (!(Array.isArray(last) && last.some(block => block.type === 'tool_result'))) {
      return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: 'ask-1', name: 'ask_user_question',
        input: { question: 'Which colour?', options: [{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue' }] },
      }] };
    }
    return { textBlocks: [{ type: 'text', text: 'done' }], toolBlocks: [], thinkingBlocks: [] };
  }
}

async function temporaryHome(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-in-process-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_IN_PROCESS_HOST_KEY', 'offline-test');
  const unregister = registerModelProvider(MODEL, () => new AskingProvider());
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  return path.join(root, 'home');
}

describe('createKodaXHost', () => {
  it('serves Sessions, Runs, views and questions to an in-memory owner client, with no token or endpoint', async () => {
    const home = await temporaryHome();
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    let hostClosed = false;
    cleanup.push(async () => { if (!hostClosed) await host.close(); });
    const client = await host.connect({ client: { name: 'in-process-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    expect(client.handshake.role).toBe('owner');
    const { status, views } = await converse(client, home);
    expect(status).toBe('completed');
    expect(views).toBeGreaterThan(0);

    // The transport proved who the client is, so the Host published nothing for other processes to find it by.
    const paths = resolveRuntimeDaemonPathsFromConfigHome(home, 'default');
    expect(existsSync(paths.tokenFile)).toBe(false);
    expect(existsSync(paths.stateFile)).toBe(false);
    expect(existsSync(paths.lockFile)).toBe(true);

    // An in-process Host does not come back, so its client stops instead of reconnecting.
    await host.close();
    hostClosed = true;
    await expect(client.closed).resolves.toBeUndefined();
    await expect(client.call('session.list', {})).rejects.toMatchObject({ kodaxCode: 'unavailable', retryable: false });
    expect(existsSync(paths.lockFile)).toBe(false);
  });

  it('writes only its own home, whatever KODAX_HOME names', async () => {
    const home = await temporaryHome();
    const elsewhere = path.join(path.dirname(home), 'elsewhere');
    vi.stubEnv('KODAX_HOME', elsewhere);
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'in-process-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // The memory review the Run started is still writing when close begins; close waits for it.
    expect((await converse(client, home)).status).toBe('completed');
    await host.close();

    expect(existsSync(elsewhere)).toBe(false);
    expect(await readdir(IMPORT_TIME_HOME, { recursive: true })).toEqual([]);
    // Closed, the Host gives the process its data root back.
    expect(getAgentConfigHome()).toBe(elsewhere);
  });

  it('refuses a second Host in the same process, naming the home of the first', async () => {
    const home = await temporaryHome();
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());

    const other = path.join(path.dirname(home), 'other');
    await expect(createKodaXHost({ home: other })).rejects.toThrow(home);
    expect(existsSync(other)).toBe(false);
  });

  it('sends diagnostics to its own log and to the sink the embedder already had', async () => {
    const home = await temporaryHome();
    const seen: string[] = [];
    const restore = setKodaXDiagnosticSink(diagnostic => { seen.push(diagnostic.message); });
    cleanup.push(restore);
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());

    emitKodaXDiagnostic({ source: 'embedder-test', level: 'warn', message: 'seen by both' });

    expect(seen).toContain('seen by both');
    const { logFile } = resolveRuntimeDaemonPathsFromConfigHome(home, 'default');
    expect(await readFile(logFile, 'utf8')).toContain('seen by both');
  });

  it('ends only the child processes started under its home when it closes', async () => {
    const home = await temporaryHome();
    const embedderHome = path.join(path.dirname(home), 'embedder');
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());
    const hostChild = startManagedChild(home);
    const embedderChild = startManagedChild(embedderHome);

    await host.close();

    await expect.poll(() => hostChild.exitCode !== null || hostChild.signalCode !== null, { timeout: 10_000 }).toBe(true);
    expect(embedderChild.exitCode).toBeNull();
    expect(embedderChild.signalCode).toBeNull();
  });

  it('closes cleanly after a sandboxed shell command ended', async () => {
    const home = await temporaryHome();
    const project = path.join(path.dirname(home), 'project');
    // A Skill's dynamic context runs a read-only command in the Session's sandbox before the model starts.
    const skillDir = path.join(project, '.kodax', 'skills', 'with-context');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: with-context\ndescription: d\n---\nMETHOD\n!`echo DYNAMIC-CONTEXT`\n');
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'in-process-test', version: '1.0.0' } });
    cleanup.push(() => client.close());
    const { session } = await client.call('session.create', {
      requestId: createRequestId(), projectRoot: project, policy: { defaultSkill: { name: 'with-context' } },
    });
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Pick a colour.' });
    await expect.poll(async () => (await client.call('interaction.list', { sessionId: session.id })).items.length).toBe(1);
    const [question] = (await client.call('interaction.list', { sessionId: session.id })).items;
    await client.call('interaction.respond', {
      requestId: createRequestId(), interactionId: question!.id, response: { kind: 'question', answer: 'blue' },
    });
    expect((await client.call('run.wait', { runId: input.runId! })).run.outcome?.status).toBe('completed');

    // The sandbox proved the command's whole process tree ended, so nothing is left for close to confirm.
    await expect(host.close()).resolves.toBeUndefined();
  });

  it('records that it serves only this program, so launchers, `host serve` and `host status` name it at once', async () => {
    const home = await temporaryHome();
    const host = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => host.close());
    const paths = resolveRuntimeDaemonPathsFromConfigHome(home, 'default');
    const program = readRuntimeDaemonLockOwner(paths.lockFile)?.privateTo;
    expect(program).toBeTruthy();
    const holder = new RegExp(`${escapeRegExp(program!)}.*PID ${process.pid}`);

    const started = Date.now();
    await expect(acquireRuntimeDaemonProcessLease({ configHome: home, startupTimeoutMs: 30_000 }))
      .rejects.toMatchObject({ reason: 'home_private', retryable: false, message: expect.stringMatching(holder) });
    expect(Date.now() - started).toBeLessThan(1_000);

    await expect(acquireRuntimeDaemonLease({
      configHome: home, startupTimeoutMs: 30_000,
      createRuntime: () => Promise.reject(new Error('A held home builds no runtime.')),
    })).rejects.toThrow(holder);
    await expect(claimRuntimePrivateHostHome(home)).rejects.toThrow(holder);

    expect(await readDaemonStatusSnapshot(paths)).toMatchObject({
      health: 'unreachable', privateHost: { pid: process.pid, program },
    });
  });

  it('can be created again in the same process after it closed', async () => {
    const home = await temporaryHome();
    const first = await createKodaXHost({ home, defaultProvider: MODEL });
    await first.close();
    const second = await createKodaXHost({ home, defaultProvider: MODEL });
    cleanup.push(() => second.close());
    const client = await second.connect({ client: { name: 'in-process-test', version: '1.0.0' } });
    cleanup.push(() => client.close());
    expect((await client.call('host.get', {})).host.id).toBeTruthy();
  });
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A long-lived child registered the way a tool registers one, under `configHome`. */
function startManagedChild(configHome: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const unregister = withManagedChildProcessConfigHome(configHome, () =>
    registerManagedChildProcess(child, { kind: 'test', command: process.execPath }));
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await exited;
    }
    unregister();
  });
  return child;
}

/** One Run that asks the person a question, answered by this client. */
async function converse(
  client: KodaXHostClient<'local'>,
  projectRoot: string,
): Promise<{ status: string | undefined; views: number }> {
  const { session } = await client.call('session.create', { requestId: createRequestId(), title: 'In process', projectRoot });
  let views = 0;
  const observation = await client.observeSession(session.id, { onView: () => { views += 1; } });
  cleanup.push(() => observation.close());
  const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Pick a colour.' });

  await expect.poll(async () => (await client.call('interaction.list', { sessionId: session.id })).items.length).toBe(1);
  const [question] = (await client.call('interaction.list', { sessionId: session.id })).items;
  await client.call('interaction.respond', {
    requestId: createRequestId(), interactionId: question!.id, response: { kind: 'question', answer: 'blue' },
  });
  const { run } = await client.call('run.wait', { runId: input.runId! });
  return { status: run.outcome?.status, views };
}

describe('the Host library source', () => {
  // Modules on the import path that hold code for other processes, never run by an in-process Host.
  const OTHER_PROCESS_CODE: Record<string, string> = {
    'sandbox-runtime.ts': 'child-process scripts and the sandbox broker command',
    'runtime-daemon/windows-job-supervisor.ts': 'the supervisor process script',
    'runtime-daemon/startup-progress.ts': 'writes only inside `kodax host serve`',
  };
  const PROCESS_OWNERSHIP = /process\.exit\(|process\.(on|once|addListener|prependListener)\(\s*['"](SIG\w+|exit|beforeExit|uncaughtException|unhandledRejection)['"]|console\.(log|error|warn|info|debug)\(|process\.(stdout|stderr)\.write\(/;

  it('neither ends the process, nor handles its signals, nor writes to its console', () => {
    const srcRoot = path.resolve(import.meta.dirname);
    const offending: string[] = [];
    for (const file of relativeImportGraph(path.join(srcRoot, 'kodax-host.ts'))) {
      const name = path.relative(srcRoot, file).replaceAll('\\', '/');
      if (name in OTHER_PROCESS_CODE) continue;
      readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
        if (PROCESS_OWNERSHIP.test(line)) offending.push(`${name}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offending).toEqual([]);
  });
});

/** Every source file `entry` reaches through relative imports. */
function relativeImportGraph(entry: string): Set<string> {
  const seen = new Set<string>();
  const pending = [entry];
  while (pending.length > 0) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/(?:^|\n)\s*(?:import|export)[^'"]*?from\s+['"](\.[^'"]+)['"]|import\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
      const target = path.resolve(path.dirname(file), (match[1] ?? match[2]!).replace(/\.js$/, '.ts'));
      if (existsSync(target)) pending.push(target);
    }
  }
  return seen;
}
