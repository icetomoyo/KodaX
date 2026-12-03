import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { registerCustomProviders } from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { createRequestId, type HostSessionView } from './host-protocol/host-client.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';

it('exposes bounded live thinking and tool input facts from the real Provider through the Host', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-streaming-'));
  let releaseThinking!: () => void;
  let releaseTool!: () => void;
  const thinkingGate = new Promise<void>(resolve => { releaseThinking = resolve; });
  const toolGate = new Promise<void>(resolve => { releaseTool = resolve; });
  let firstRequest = true;
  const thought = 'Checking the existing file.';
  const answer = 'The file documents `Tool policy:` and `[Managed Task Protocol Retry]`.\nFinal finding: these are quoted examples.';
  const toolInput = JSON.stringify({ path: 'fixture.txt' });
  const providerServer = createServer(async (request, response) => {
    for await (const _chunk of request) { /* Drain the real request before replying. */ }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) => response.write(`data: ${JSON.stringify({
      id: 'stream-fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`);
    if (firstRequest) {
      firstRequest = false;
      chunk({ reasoning_content: thought });
      await thinkingGate;
      chunk({ tool_calls: [{ index: 0, id: 'read-fixture', type: 'function', function: { name: 'read', arguments: toolInput.slice(0, 8) } }] });
      chunk({ tool_calls: [{ index: 0, function: { arguments: toolInput.slice(8) } }] });
      await toolGate;
      chunk({}, 'tool_calls');
    } else chunk({ content: answer }, 'stop');
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => providerServer.listen(0, '127.0.0.1', resolve));
  const address = providerServer.address();
  if (!address || typeof address === 'string') throw new Error('Local fixture port unavailable');
  await mkdir(path.join(homeDir, '.kodax'));
  await writeFile(path.join(homeDir, 'fixture.txt'), 'Fixture content');
  await writeFile(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({ customProviders: [{
    name: 'streaming-facts-test', protocol: 'openai', model: 'stream-model',
    apiKeyEnv: 'KODAX_STREAMING_FACTS_TEST_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1`,
    reasoning: { efforts: ['low', 'medium', 'high'], default: 'medium' },
  }] }));
  vi.stubEnv('KODAX_STREAMING_FACTS_TEST_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId,
    pid: process.pid, createdAt: runtime.identity.startedAt });
  if (!lock) throw new Error('Isolated Host lock unavailable');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-streaming-${randomUUID()}` }
    : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  const client = await connectTestHost(host, paths);
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
  await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id, patch: {
    provider: 'streaming-facts-test', model: 'stream-model', permissionMode: 'full-access', effort: 'high' } });
  const views: HostSessionView<'local'>[] = [];
  const observation = await client.observeSession(session.id, { onView: view => { views.push(view); } });
  let runId: string | undefined;
  let completed = false;
  try {
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Read fixture.txt and finish.' });
    runId = input.runId;
    await expect.poll(() => views.at(-1)?.activity?.streaming, { timeout: 15_000 })
      .toMatchObject({ kind: 'thinking', charCount: thought.length, estimatedTokenCount: 7 });
    const thinking = views.at(-1)!.activity!.streaming!;
    expect(thinking.providerRequestId).toBeTruthy();
    if (thinking.kind !== 'thinking') throw new Error('Expected a thinking item');
    expect(views.at(-1)!.items.find(item => item.id === thinking.itemId)?.text).toBe(thought);
    releaseThinking();
    await expect.poll(() => views.at(-1)?.activity?.streaming).toEqual({ kind: 'tool-input',
      providerRequestId: thinking.providerRequestId, toolName: 'read', callId: 'read-fixture',
      charCount: toolInput.length, estimatedTokenCount: 6 });
    expect(JSON.stringify(views.at(-1)?.activity?.streaming)).not.toContain('fixture.txt');
    releaseTool();
    const { run } = await client.call('run.wait', { runId: runId! });
    completed = true;
    expect(run.outcome?.status).toBe('completed');
    await expect.poll(() => views.at(-1)?.activity?.streaming).toBeUndefined();
    await expect.poll(() => views.at(-1)?.items.filter(item => item.type === 'assistant').at(-1)?.text).toBe(answer);
  } finally {
    releaseThinking(); releaseTool(); observation.close();
    if (runId && !completed) await client.call('run.stop', { requestId: createRequestId(), runId });
    await client.close(); await host.close(); await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    registerCustomProviders([]); vi.unstubAllEnvs();
    await new Promise<void>((resolve, reject) => providerServer.close(error => error ? reject(error) : resolve()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 30_000);
