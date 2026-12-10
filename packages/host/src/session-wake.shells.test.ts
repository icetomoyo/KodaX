import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { createKodaXRuntime } from '../../../tests/runtime-fixture.js';

/** A command that runs until the test creates its `go` file, then prints and exits 3. */
const WAITING_COMMAND = `const fs = require('fs');
const timer = setInterval(() => {
  if (!fs.existsSync(process.argv[2])) return;
  clearInterval(timer);
  console.log('built');
  process.exit(3);
}, 50);
`;

class ShellProvider extends KodaXBaseProvider {
  readonly name = 'session-shell-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_SESSION_SHELL_TEST_KEY', model: 'session-shell-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const messages = args[0];
    requests.push(structuredClone(messages));
    const last = messages.at(-1);
    if (typeof last?.content === 'string' && last.content.startsWith('Start the build')) {
      return { thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: `bash-${requests.length}`, name: 'bash',
        input: { command: `node "${script}" "${goFile}"`, run_in_background: true },
      }] };
    }
    if (typeof last?.content === 'string' && last.content.startsWith('Watch the build')) {
      return { thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: `bash-${requests.length}`, name: 'bash',
        input: { command: `node "${script}" "${goFile}"`, monitor: true },
      }] };
    }
    if (Array.isArray(last?.content)) await afterTool;
    return { thinkingBlocks: [], toolBlocks: [], textBlocks: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
let afterTool: Promise<void> | undefined;
let homeDir: string;
let script: string;
let goFile: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-session-shell-'));
  script = path.join(homeDir, 'build.cjs');
  goFile = path.join(homeDir, 'go');
  await fs.writeFile(script, WAITING_COMMAND);
  requests = [];
  afterTool = undefined;
  registerModelProvider('session-shell-test', () => new ShellProvider());
  vi.stubEnv('KODAX_SESSION_SHELL_TEST_KEY', 'test-only');
  runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'session-shell-test' });
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

const noticed = () => requests.some(frame => frame.some(message =>
  message._source === 'session-wake' && typeof message.content === 'string'
  && message.content.includes('<background-shell-ended') && message.content.includes('exit_code="3"')
  && message.content.includes('built')));

async function session(): Promise<string> {
  const created = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(created.id, { permissionMode: 'full-access' });
  return created.id;
}

async function ask(sessionId: string, inputId: string, text: string) {
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId, text });
  return runtime.runs.await(accepted.runId!);
}

async function view(sessionId: string): Promise<ClientSessionView | undefined> {
  let seen: ClientSessionView | undefined;
  const observation = await runtime.sessions.observeView(sessionId, next => { seen = next; });
  observation.close();
  return seen;
}

const shellCount = async (sessionId: string) =>
  (await view(sessionId))?.backgroundShells?.filter(shell => (shell.status ?? 'running') === 'running').length ?? 0;

it('keeps a background command past its turn and starts a turn that hears how it ended', async () => {
  const sessionId = await session();
  expect((await ask(sessionId, 'build', 'Start the build')).phase).toBe('completed');
  expect((await view(sessionId))?.backgroundShells).toEqual([
    expect.objectContaining({ command: `node "${script}" "${goFile}"` }),
  ]);
  await fs.writeFile(goFile, '');
  await expect.poll(noticed, { timeout: 30_000 }).toBe(true);
  await expect.poll(() => shellCount(sessionId)).toBe(0);
}, 90_000);

it('keeps the command through a Stop and hands its end to the next input', async () => {
  const sessionId = await session();
  let release!: () => void;
  afterTool = new Promise(resolve => { release = resolve; });
  const accepted = await runtime.runs.acceptInput({ sessionId, inputId: 'build', text: 'Start the build and wait' });
  await expect.poll(() => shellCount(sessionId), { timeout: 30_000 }).toBe(1);
  await runtime.runs.abort(accepted.runId!);
  release();
  await runtime.runs.await(accepted.runId!);
  afterTool = undefined;
  expect(await shellCount(sessionId)).toBe(1);
  await fs.writeFile(goFile, '');
  await expect.poll(async () => (await view(sessionId))?.wake, { timeout: 30_000 })
    .toEqual({ pending: 1, held: { reason: 'stop' } });
  expect(noticed()).toBe(false);
  await ask(sessionId, 'next', 'how did the build go?');
  expect(noticed()).toBe(true);
}, 90_000);

it('stops a background command on request without starting a turn for it', async () => {
  const sessionId = await session();
  await ask(sessionId, 'build', 'Start the build');
  const [shell] = (await view(sessionId))?.backgroundShells ?? [];
  // An idle Host waits for a running background command before it exits (memory work of the turn drains first).
  const pending = async () => (await runtime.status.preflight()).pendingBackgroundWork;
  await expect.poll(pending, { timeout: 30_000 }).toBe(1);
  expect(await runtime.sessions.stopBackground({ sessionId, shellId: 'sh_unknown' })).toEqual({ stopped: 0 });
  expect(await runtime.sessions.stopBackground({ sessionId, shellId: shell!.id })).toEqual({ stopped: 1 });
  await expect.poll(() => shellCount(sessionId), { timeout: 30_000 }).toBe(0);
  expect(await pending()).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect(requests.some(frame => frame.some(message => message._source === 'session-wake'))).toBe(false);
  expect((await view(sessionId))?.wake).toBeUndefined();
}, 90_000);

it('stops the background commands of a Session it archives', async () => {
  const sessionId = await session();
  await ask(sessionId, 'build', 'Start the build');
  const pending = async () => (await runtime.status.preflight()).pendingBackgroundWork;
  await expect.poll(pending, { timeout: 30_000 }).toBe(1);
  await runtime.sessions.archive(sessionId);
  await expect.poll(pending, { timeout: 30_000 }).toBe(0);
}, 90_000);

it('starts a turn with the lines a monitor printed, then tells the Session it ended', async () => {
  const sessionId = await session();
  expect((await ask(sessionId, 'watch', 'Watch the build')).phase).toBe('completed');
  expect((await view(sessionId))?.backgroundShells).toEqual([expect.objectContaining({ monitor: true })]);
  await fs.writeFile(goFile, '');
  const woken = () => requests.flatMap(frame => frame.filter(message => message._source === 'session-wake'))
    .map(message => String(message.content)).join('\n');
  await expect.poll(woken, { timeout: 30_000 }).toMatch(/<monitor-event id="mon_\w+">\s*built\s*<\/monitor-event>/);
  await expect.poll(woken, { timeout: 30_000 }).toMatch(/<monitor-ended id="mon_\w+" exit_code="3">/);
  await expect.poll(() => shellCount(sessionId)).toBe(0);
}, 90_000);
