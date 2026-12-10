import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider } from '@kodax-ai/llm';
import type { KodaXProviderConfig, KodaXStreamResult } from '@kodax-ai/llm';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { createRequestId } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

const MANIFEST = {
  name: 'audit-default', description: 'Write one temporary fixture file.', readOnly: false,
  maxAgents: 2, maxConcurrency: 1, phases: ['implement'], patterns: ['fan-out-and-synthesize'],
};
const SCRIPT = 'async function run(wf) { const result = await wf.runAgent({ name: "writer", prompt: "Write the requested temporary fixture file once.", readOnly: false }); return { synthesis: result.finalText }; }';

async function contentOf(file: string): Promise<string> {
  return readFile(file, 'utf8').catch((error: unknown) => {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  });
}

it('product workflows honor the same implicit and explicit Edits permission mode', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-audit-workflow-default-'));
  const target = path.join(homeDir, 'workflow-write.txt');
  class Provider extends KodaXBaseProvider {
    readonly name = 'audit-workflow-default';
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_AUDIT_WORKFLOW_KEY', model: 'audit', supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const hasResult = args[0].some(message => Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result'));
      return hasResult ? { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' }
        : { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: randomUUID(), name: 'write', input: { path: target, content: 'written' } }], stopReason: 'tool_use' };
    }
  }
  const unregister = registerModelProvider('audit-workflow-default', () => new Provider());
  vi.stubEnv('KODAX_AUDIT_WORKFLOW_KEY', 'test-only');
  // The engine runtime stays reachable for the low-level start, which a v2 client cannot make.
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'audit-workflow-default' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Missing isolated Host lock.');
  const endpointPath = process.platform === 'win32' ? `\\\\.\\pipe\\kodax-audit-workflow-${randomUUID()}` : path.join(homeDir, 'host.sock');
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint: { kind: process.platform === 'win32' ? 'pipe' : 'unix', path: endpointPath } });
  const client = await connectTestHost(host, paths);
  const pending = async (sessionId: string) => (await client.call('interaction.list', { sessionId })).items;
  const waitRun = (runId: string) => client.call('run.wait', { runId });
  try {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
    const update = (patch: { provider?: string; permissionMode?: 'accept-edits' | null; toolMode?: 'direct' | 'script' | null }) =>
      client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch });
    await update({ provider: 'audit-workflow-default', toolMode: 'direct' });
    let displayedMode: string | undefined;
    const observation = await client.observeSession(session.id, { onView: view => { displayedMode = view.settings.permissionMode; } });
    expect(displayedMode).toBe('accept-edits');
    observation.close();
    const start = () => client.call('workflow.start', { requestId: createRequestId(), sessionId: session.id, script: { manifest: MANIFEST, source: SCRIPT } });

    // Implicit Edits: the Host default the view shows.
    const first = await start();
    await expect.poll(() => contentOf(target), { timeout: 5000 }).toBe('written');
    expect(await pending(session.id)).toEqual([]);
    await waitRun(first.runId);
    // The client watches the Workflow it started, so its end starts no turn in the Session.
    await new Promise(resolve => setTimeout(resolve, 500));
    expect((await runtime.runs.list({ sessionId: session.id })).filter(run => run.runId !== first.runId)).toEqual([]);
    await rm(target);

    // Explicit Edits on the Session.
    await update({ permissionMode: 'accept-edits' });
    const second = await start();
    await expect.poll(() => contentOf(target), { timeout: 20000 }).toBe('written');
    expect(await pending(session.id)).toEqual([]);
    await waitRun(second.runId);
    await rm(target);

    // Without product defaults the engine's own default asks before the write.
    await update({ permissionMode: null });
    const lowLevel = await runtime.workflows.start({ sessionId: session.id, projectRoot: homeDir, source: { kind: 'inline', manifest: MANIFEST, source: SCRIPT } });
    if (lowLevel.kind !== 'started') throw new Error(lowLevel.reason);
    await expect.poll(async () => (await pending(session.id))
      .some(request => request.kind === 'permission' && request.request.toolName === 'write'), { timeout: 10_000 }).toBe(true);
    await expect(readFile(target)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const request of await pending(session.id)) {
      await client.call('interaction.respond', { requestId: createRequestId(), interactionId: request.id, response: { kind: 'dismiss' } });
    }
    await runtime.runs.await(lowLevel.runId);

    // An input and a person's tool call in a fresh Session do not ask either.
    for (const entry of ['input', 'tool'] as const) {
      const { session: other } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
      await client.call('session.settings.update', { requestId: createRequestId(), sessionId: other.id, patch: { provider: 'audit-workflow-default', toolMode: 'direct' } });
      const runId = entry === 'input'
        ? (await client.call('input.submit', { requestId: createRequestId(), sessionId: other.id, text: 'Write the fixture file.' })).input.runId
        : (await client.call('run.startTool', { requestId: createRequestId(), sessionId: other.id, text: 'Write the fixture file.',
          tool: 'write', input: { path: target, content: 'written' } })).run.id;
      expect(runId).toBeDefined();
      await waitRun(runId!);
      expect(await readFile(target, 'utf8')).toBe('written');
      expect(await pending(other.id)).toEqual([]);
      await rm(target);
    }
  } finally {
    for (const run of await runtime.runs.list()) if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(run.phase)) await runtime.runs.abort(run.runId);
    await client.close(); await host.close(); await runtime.close();
    unregister(); vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60000);
