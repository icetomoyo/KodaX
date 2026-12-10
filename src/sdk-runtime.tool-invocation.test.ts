import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { withKodaXFileLock } from '@kodax-ai/agent';
import { createExtensionRuntime } from '@kodax-ai/coding';
import { executeCommand } from '@kodax-ai/repl';
import { KodaXBaseProvider, registerModelProvider, type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../packages/llm/src/providers/capability-profile.js';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { createReplClientPlane } from './repl-host/plane.js';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import type { RuntimeDaemonEndpoint } from '@kodax-ai/host/internal/runtime-daemon/transport';

/** The engine of a home served as a real Host over IPC, with a v2 owner client attached. */
async function serveHost(root: string, sessionsDir: string, defaultProvider?: string) {
  const runtime = await createKodaXRuntime({ homeDir: root, sessionsDir, sharedDaemonHost: true,
    ...(defaultProvider !== undefined ? { defaultProvider } : {}) });
  const paths = resolveRuntimeDaemonPaths(root, 'default');
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId,
    pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) { await runtime.close(); throw new Error('Expected isolated Host owner lock.'); }
  const endpoint: RuntimeDaemonEndpoint = process.platform === 'win32'
    ? { kind: 'pipe', path: `\\\\.\\pipe\\kodax-explicit-tools-${randomUUID()}` }
    : { kind: 'unix', path: path.join(root, `host-${randomUUID().slice(0, 8)}.sock`) };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const client = await connectTestHost(host, paths);
  return { client, close: async () => { client.close(); await host.close(); await runtime.close(); } };
}

async function waitRun(client: KodaXHostClient<'local'>, runId: string) {
  return (await client.call('run.wait', { runId })).run;
}

function conversation(items: readonly { type: string; text: string; tool?: { name: string; status: string } }[]) {
  return items.map(item => ({ type: item.type, text: item.text, tool: item.tool && { name: item.tool.name, status: item.tool.status } }));
}

async function readBlob(client: KodaXHostClient<'local'>, sessionId: string, blobId: string): Promise<Buffer> {
  const parts: Buffer[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.call('blob.read', { sessionId, blobId, ...(cursor !== undefined ? { cursor } : {}) });
    parts.push(Buffer.from(page.data, 'base64'));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return Buffer.concat(parts);
}

it('executes explicit tools over v2 with permissions, view items and durable history without a model', async () => {
  // Plan mode intentionally permits writes under the system temp directory.
  const root = await realpath(await mkdtemp(path.join(process.cwd(), '.kodax-daemon-tools-')));
  const sessionsDir = path.join(root, 'sessions');
  const providerCalls = vi.fn();
  class NoModelProvider extends KodaXBaseProvider {
    readonly name = 'daemon-explicit-tools';
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_EXPLICIT_TOOLS_TEST_KEY', model: 'offline', supportsThinking: false,
      // `read` admits an image only for a model with image input.
      capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE, multimodalSupport: 'image-input' },
    };
    async stream(): Promise<KodaXStreamResult> {
      providerCalls();
      throw new Error('Explicit tool execution must not call a model.');
    }
  }
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  vi.stubEnv('KODAX_EXPLICIT_TOOLS_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider('daemon-explicit-tools', () => new NoModelProvider());
  let served = await serveHost(root, sessionsDir, 'daemon-explicit-tools');
  try {
    let { client } = served;
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'plan' } });
    // The live view stands for the tool events a client follows: each tool item names its Run.
    const settledToolRuns = new Set<string>();
    const observation = await client.observeSession(session.id, { onView: (view) => {
      for (const item of view.items) if (item.tool !== undefined && item.state === 'settled' && item.runId !== undefined) settledToolRuns.add(item.runId);
    } });
    const target = path.join(root, 'read.txt');
    await writeFile(target, 'durable explicit read');
    const startTool = async (tool: string, input: Record<string, unknown>, text: string) =>
      (await client.call('run.startTool', { requestId: createRequestId(), sessionId: session.id, tool, input, text })).run.id;

    const read = await startTool('read', { path: target }, 'read without model');
    expect((await waitRun(client, read)).outcome).toMatchObject({
      status: 'completed', finalText: expect.stringContaining('durable explicit read'),
    });

    // An image a tool read is an attachment of its view item, read back by blob.
    const imagePath = path.join(root, 'image.png'), bytes = await readFile('tests/fixtures/images/valid-png.png');
    await writeFile(imagePath, bytes);
    const imageRun = await startTool('read', { path: imagePath }, 'image attachment read');
    const imageOutcome = (await waitRun(client, imageRun)).outcome;
    expect(imageOutcome?.status, imageOutcome?.finalText).toBe('completed');
    const imageItem = (await client.call('history.read', { sessionId: session.id })).items
      .find(item => item.attachments?.some(attachment => attachment.kind === 'image'));
    expect(imageItem).toBeDefined();
    const attachment = imageItem!.attachments!.find(entry => entry.kind === 'image')!;
    expect(attachment.sha256 ?? createHash('sha256').update(bytes).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await readBlob(client, session.id, attachment.blobId)).toEqual(bytes);

    const denied = await startTool('write', { path: target, content: 'must not write' }, 'deny write in plan mode');
    expect((await waitRun(client, denied)).outcome).toMatchObject({ status: 'failed' });
    await expect(readFile(target, 'utf8')).resolves.toBe('durable explicit read');
    expect(JSON.stringify((await client.call('history.read', { sessionId: session.id })).items)).toContain('[Blocked]');
    await expect(client.call('session.cancel', { requestId: createRequestId(), sessionId: session.id, ifRunId: read }))
      .rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'stale_run' });

    await vi.waitFor(() => expect([...settledToolRuns]).toEqual(expect.arrayContaining([read, denied])));
    observation.close();

    const history = await client.call('history.read', { sessionId: session.id });
    expect(JSON.stringify(history.items)).toContain('durable explicit read');
    expect(JSON.stringify(history.items)).toContain('deny write in plan mode');
    await served.close();
    served = await serveHost(root, sessionsDir);
    ({ client } = served);
    // History item ids anchor to the conversation revision, so the durable facts are compared without them.
    expect(conversation((await client.call('history.read', { sessionId: session.id })).items)).toEqual(conversation(history.items));
    await expect(client.call('run.get', { runId: read })).resolves.toMatchObject({ run: { outcome: { status: 'completed' } } });
    await expect(client.call('run.get', { runId: denied })).resolves.toMatchObject({ run: { outcome: { status: 'failed' } } });
    expect(providerCalls).not.toHaveBeenCalled();
  } finally {
    await served.close();
    unregister(); vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it('owns explicit Shell effects and confirms process cleanup through a v2 Session Stop', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-owned-shell-')));
  const extensions = createExtensionRuntime().activate();
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  const sessionsDir = path.join(root, 'sessions');
  const served = await serveHost(root, sessionsDir, 'openai');
  const { client } = served;
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: { permissionMode: 'full-access' } });
  const lock = path.join(sessionsDir, '.write-locks', `${createHash('sha256').update(session.id).digest('hex')}.lock`);
  const startTool = async (tool: string, input: Record<string, unknown>, text: string) =>
    (await client.call('run.startTool', { requestId: createRequestId(), sessionId: session.id, tool, input, text })).run.id;
  let childPid: number | undefined;
  let testFailure: unknown;
  try {
    const extensionFile = path.join(root, 'managed-command.mjs');
    await writeFile(extensionFile, `export default api => api.registerCommand({ name: 'managed-stop', description: 'managed Stop test',
      handler: async args => ({ message: String(await api.getExecutionScope().invokeTool('bash', { command: args[0] })) }) });`);
    await extensions.loadExtension(extensionFile);
    await writeFile(path.join(root, 'read.txt'), 'owned invocation');
    const read = await startTool('read', { path: path.join(root, 'read.txt') }, 'read explicitly');
    expect((await waitRun(client, read)).outcome).toMatchObject({ status: 'completed',
      finalText: expect.stringContaining('owned invocation') });
    for (const command of ['node -e "process.exit(7)"', 'kodax_nonexistent_command_299']) {
      const failed = await startTool('bash', { command }, `!${command}`);
      expect((await waitRun(client, failed)).outcome).toMatchObject({ status: 'failed' });
    }
    const pidFile = path.join(root, 'child.pid');
    const command = `node -e "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)" "${pidFile}"`;
    const run = await startTool('bash', { command }, '!owned shell');
    await vi.waitFor(async () => { childPid = Number(await readFile(pidFile, 'utf8')); expect(childPid).toBeGreaterThan(0); }, { timeout: 15_000 });
    // Acquire after any Host write finishes, then retain the foreign-writer
    // fence while Stop is accepted. The helper releases only our own token.
    await withKodaXFileLock(lock, () => client.call('session.cancel', {
      requestId: createRequestId(), sessionId: session.id, ifRunId: run,
    }));
    expect((await waitRun(client, run)).outcome).toMatchObject({ status: 'interrupted' });
    expect(() => process.kill(childPid!, 0)).toThrow();
    await rm(pidFile);
    // The REPL runs an extension command as a named tool through its v2 plane.
    const plane = createReplClientPlane(client, async () => undefined);
    let commandRunId: string | undefined;
    const commandResult = executeCommand({ command: 'managed-stop', args: [command] },
      { sessionId: session.id, gitRoot: root } as never,
      { executeToolInvocation: async (toolInvocation: { name: string; input: Record<string, unknown> }, prompt: string) => {
        const handle = await plane.executeTool({ sessionId: session.id, inputId: createRequestId(), ...toolInvocation, rawInput: prompt });
        commandRunId = handle.runId;
        const outcome = await plane.awaitRun(session.id, handle.runId);
        return outcome.result ?? { success: false, lastText: '[Cancelled] stopped', messages: [], sessionId: session.id };
      } } as never, {} as never);
    await vi.waitFor(async () => { childPid = Number(await readFile(pidFile, 'utf8')); expect(commandRunId).toBeDefined(); }, { timeout: 15_000 });
    await withKodaXFileLock(lock, () => client.call('session.cancel', {
      requestId: createRequestId(), sessionId: session.id, ifRunId: commandRunId!,
    }));
    await expect(commandResult).resolves.toBe(false);
    expect(() => process.kill(childPid!, 0)).toThrow();
  } catch (error: unknown) {
    testFailure = error;
    throw error;
  } finally {
    const cleanupFailures: unknown[] = [];
    for (const cleanup of [
      () => served.close(),
      () => extensions.dispose(),
      () => { vi.unstubAllEnvs(); },
      () => rm(root, { recursive: true, force: true, maxRetries: 3 }),
    ]) {
      try { await cleanup(); } catch (error: unknown) { cleanupFailures.push(error); }
    }
    if (cleanupFailures.length > 0) {
      throw new AggregateError(testFailure === undefined ? cleanupFailures : [testFailure, ...cleanupFailures],
        'Owned Shell test cleanup failed.', { cause: testFailure });
    }
  }
}, 60_000);
