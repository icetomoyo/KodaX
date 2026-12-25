import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitNoteWork, runKodaX, type KodaXExtensionAPI } from '@kodax-ai/coding';
import { createCustomProvider, registerModelProvider } from '@kodax-ai/llm';

import { parseHostRpcFrame } from './host-protocol/codec.js';
import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { openKodaXHost } from './kodax-host.js';
import { createHostMemoryTransport } from './runtime-daemon/host-memory.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

type MockHttpResponse = (req: IncomingMessage, body: Record<string, unknown>, res: ServerResponse) => void;

function sseChunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-test',
    object: 'chat.completion.chunk',
    created: 1700000000,
    model: 'mock-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
}

function sendSseText(res: ServerResponse, text: string, finishReason: 'stop' | 'length' = 'stop'): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  if (text.length > 0) res.write(sseChunk({ role: 'assistant', content: text }, null));
  res.write(sseChunk({}, finishReason));
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendSseToolCall(res: ServerResponse, id: string, name: string, args: string): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  res.write(sseChunk({
    role: 'assistant',
    tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: args } }],
  }, null));
  res.write(sseChunk({}, 'tool_calls'));
  res.write('data: [DONE]\n\n');
  res.end();
}

async function startMockOpenAiServer() {
  let receivedModelRequests = 0;
  let queue: MockHttpResponse[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      } catch {
        // Ignore malformed bodies in tests.
      }
      const tools = Array.isArray(body.tools) ? body.tools as Array<{ function?: { name?: string } }> : [];
      if (tools.some((t) => t.function?.name === 'memory_reflect')) {
        sendSseText(res, '');
        return;
      }
      receivedModelRequests += 1;
      const next = queue.shift();
      if (next) {
        next(req, body, res);
        return;
      }
      sendSseText(res, 'default-ok');
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Mock HTTP server failed to bind.');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get count() { return receivedModelRequests; },
    reset(handlers: MockHttpResponse[]) {
      receivedModelRequests = 0;
      queue = [...handlers];
    },
  };
}

async function setupHttpHost(providerName: string, baseUrl: string, extensions?: ReadonlyArray<(api: KodaXExtensionAPI) => void>) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-rev13-budget-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_REV13_HTTP_KEY', 'sk-test-local');
  const unregister = registerModelProvider(providerName, () => createCustomProvider({
    name: providerName,
    protocol: 'openai',
    model: 'mock-model',
    baseUrl,
    apiKeyEnv: 'KODAX_REV13_HTTP_KEY',
    supportsThinking: false,
  }));
  cleanup.push(async () => {
    await awaitNoteWork(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });

  let memoryTransport: ReturnType<typeof createHostMemoryTransport> | undefined;
  const host = await openKodaXHost({
    home,
    defaultProvider: providerName,
    ...(extensions ? { extensions: [...extensions] } : {}),
  }, {
    serve: (core) => {
      memoryTransport = createHostMemoryTransport(core);
      core.addListener(memoryTransport.listener);
    },
  });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: 'rev13-budget-client', version: '1.0.0' } });
  cleanup.push(() => client.close());
  return { root, home, workspace, host, client, memoryTransport: memoryTransport! };
}

async function createSession(
  client: KodaXHostClient<'local'>,
  projectRoot: string,
  providerName: string,
  policy?: Parameters<KodaXHostClient<'local'>['call']>[1] extends infer _ ? Record<string, unknown> : never,
) {
  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot,
    policy: {
      tools: [],
      mcpServers: [],
      skills: [],
      prompt: { kodaxGuidance: 'omit' },
      ...(policy ?? {}),
    },
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { permissionMode: 'full-access', provider: providerName, model: 'mock-model', workMode: 'agent', toolMode: 'direct' },
  });
  return session;
}

describe('kodax/2 rev 13 budget.maxProviderAttempts and activity.providerRetry (real HTTP server)', () => {
  it('strictly caps actual HTTP requests at 1 for 500 errors, HTTP 200 empty completions, and length truncation with zero fake providerRetry', async () => {
    const server = await startMockOpenAiServer();
    const providerName = 'rev13-http-cap1-provider';
    const { workspace, client } = await setupHttpHost(providerName, server.baseUrl);
    expect(client.handshake.revision).toBe(13);

    const session = await createSession(client, workspace, providerName);
    const observedRetries: unknown[] = [];
    const sub = await client.observeSession(session.id, {
      onView: (view) => {
        const activity = view.activity as { providerRetry?: unknown; retryAt?: number } | undefined;
        if (activity?.providerRetry !== undefined || activity?.retryAt !== undefined) {
          observedRetries.push(structuredClone(activity));
        }
      },
    });
    cleanup.push(() => sub.close());

    // 1. HTTP 500 with maxProviderAttempts=1 -> exactly 1 HTTP request, zero fake retry countdown.
    server.reset([
      (_req, _body, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'boom-500' } }));
      },
    ]);
    const r500 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Trigger 500',
      budget: { maxProviderAttempts: 1 },
    });
    const out500 = await client.call('run.wait', { runId: r500.input.runId!, timeoutMs: 20_000 });
    expect(out500.run.outcome?.status).toBe('failed');
    expect(server.count).toBe(1);
    expect(observedRetries).toEqual([]);

    // 2. HTTP 200 empty completion with maxProviderAttempts=1 -> strictly 1 HTTP request (never 3).
    server.reset([
      (_req, _body, res) => sendSseText(res, '', 'stop'),
      (_req, _body, res) => sendSseText(res, 'unexpected-second-call', 'stop'),
    ]);
    const rEmpty = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Trigger empty 200',
      budget: { maxProviderAttempts: 1 },
    });
    const outEmpty = await client.call('run.wait', { runId: rEmpty.input.runId!, timeoutMs: 20_000 });
    expect(outEmpty.run.outcome?.status).toBe('failed');
    expect(server.count).toBe(1);

    // 3. Truncated response (finish_reason='length') with maxProviderAttempts=1 -> strictly 1 HTTP request (no L1/L5 resend).
    server.reset([
      (_req, _body, res) => sendSseText(res, 'truncated-partial-answer', 'length'),
      (_req, _body, res) => sendSseText(res, 'unexpected-l5-continuation', 'stop'),
    ]);
    const rTrunc = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Trigger truncation',
      budget: { maxProviderAttempts: 1 },
    });
    const outTrunc = await client.call('run.wait', { runId: rTrunc.input.runId!, timeoutMs: 20_000 });
    expect(outTrunc.run.outcome?.status).toBe('interrupted');
    expect(outTrunc.run.outcome?.code).toBe('output_limit');
    expect(outTrunc.run.outcome?.finalText).toBe('truncated-partial-answer');
    expect(server.count).toBe(1);
  }, 60_000);

  it('publishes structured activity.providerRetry during a real 429 retry under maxProviderAttempts=2 and clears it on completion', async () => {
    const server = await startMockOpenAiServer();
    const providerName = 'rev13-http-retry-view-provider';
    const { workspace, client } = await setupHttpHost(providerName, server.baseUrl);
    const session = await createSession(client, workspace, providerName);

    const seenProviderRetries: Array<Record<string, unknown>> = [];
    let latestActivity: Record<string, unknown> | undefined;
    const sub = await client.observeSession(session.id, {
      onView: (view) => {
        const activity = view.activity as Record<string, unknown> | undefined;
        latestActivity = activity ? structuredClone(activity) : undefined;
        if (activity?.providerRetry && typeof activity.providerRetry === 'object') {
          seenProviderRetries.push(structuredClone(activity.providerRetry as Record<string, unknown>));
        }
      },
    });
    cleanup.push(() => sub.close());

    server.reset([
      (_req, _body, res) => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
      },
      (_req, _body, res) => sendSseText(res, 'recovered-on-attempt-2', 'stop'),
    ]);

    const submitted = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Retry once on 429',
      budget: { maxProviderAttempts: 2 },
    });
    const waited = await client.call('run.wait', { runId: submitted.input.runId!, timeoutMs: 20_000 });
    expect(waited.run.outcome?.status).toBe('completed');
    expect(waited.run.outcome?.finalText).toBe('recovered-on-attempt-2');
    expect(server.count).toBe(2);

    expect(seenProviderRetries.length).toBeGreaterThanOrEqual(1);
    expect(seenProviderRetries[0]).toMatchObject({
      attempt: 1,
      maxAttempts: 2,
      errorClass: 'rate_limit',
      httpStatus: 429,
    });
    expect(typeof seenProviderRetries[0]!.delayMs).toBe('number');
    // Must be cleared once the settled view.patch arrives.
    await vi.waitFor(() => {
      expect(latestActivity?.providerRetry).toBeUndefined();
      expect(latestActivity?.retryAt).toBeUndefined();
    }, { timeout: 5_000, interval: 25 });
  }, 60_000);

  it('resets physical budget after normal tool turns, narrows SessionPolicy budget, enforces rev 12 rejection, and matches runKodaX direct engine', async () => {
    const server = await startMockOpenAiServer();
    const providerName = 'rev13-http-tools-policy-provider';
    const echoTool = (api: KodaXExtensionAPI) => {
      api.registerTool({
        name: 'echo_budget_probe',
        description: 'Return static probe value',
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        input_schema: { type: 'object', properties: {} },
        handler: async () => 'probe-ok',
      });
    };
    const { workspace, client, memoryTransport } = await setupHttpHost(providerName, server.baseUrl, [echoTool]);

    // 1. Normal tool turn resets maxProviderAttempts=1 for the next generation (2 turns = 2 HTTP requests).
    const toolSession = await createSession(client, workspace, providerName, {
      tools: ['echo_budget_probe'],
      budget: { maxProviderAttempts: 1 },
    });
    server.reset([
      (_req, _body, res) => sendSseToolCall(res, 'call-1', 'echo_budget_probe', '{}'),
      (_req, _body, res) => sendSseText(res, 'after-tool-ok', 'stop'),
    ]);
    // Input requests higher budget (3), but SessionPolicy (1) must narrow it down to 1.
    const toolReqId = createRequestId();
    const toolSub = await client.call('input.submit', {
      requestId: toolReqId,
      sessionId: toolSession.id,
      text: 'Run probe tool',
      budget: { maxProviderAttempts: 3 },
    });
    const toolDone = await client.call('run.wait', { runId: toolSub.input.runId!, timeoutMs: 20_000 });
    expect(toolDone.run.outcome?.status).toBe('completed');
    expect(toolDone.run.outcome?.finalText).toBe('after-tool-ok');
    expect(server.count).toBe(2);

    // Same requestId with different maxProviderAttempts -> conflict/request_id_reused.
    await expect(client.call('input.submit', {
      requestId: toolReqId,
      sessionId: toolSession.id,
      text: 'Run probe tool',
      budget: { maxProviderAttempts: 2 },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    // Confirm SessionPolicy maxProviderAttempts=1 actually overrides input budget=3 on HTTP 500!
    server.reset([
      (_req, _body, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'policy-capped-500' } }));
      },
    ]);
    const capped = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: toolSession.id,
      text: 'Try to widen policy cap',
      budget: { maxProviderAttempts: 3 },
    });
    expect((await client.call('run.wait', { runId: capped.input.runId!, timeoutMs: 20_000 })).run.outcome?.status).toBe('failed');
    expect(server.count).toBe(1);

    // 2. Negotiated rev 12 link rejects budget.maxProviderAttempts on session.create and input.submit with 0 Runs.
    const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: unknown) => void }>();
    let nextId = 1;
    const rev12Link = await memoryTransport.dial({
      frame: (text) => {
        const parsed = parseHostRpcFrame(text);
        if (parsed.kind === 'success' && typeof parsed.message.id === 'number') {
          const w = pending.get(parsed.message.id);
          if (w) { pending.delete(parsed.message.id); w.resolve(parsed.message.result); }
        } else if (parsed.kind === 'failure' && typeof parsed.message.id === 'number') {
          const w = pending.get(parsed.message.id);
          if (w) { pending.delete(parsed.message.id); w.reject(parsed.message.error); }
        }
      },
      end: () => undefined,
    });
    cleanup.push(() => rev12Link.close());
    const rev12Request = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        rev12Link.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
      });
    const hs = await rev12Request('initialize', {
      protocol: 'kodax/2',
      revision: 12,
      client: { name: 'rev12-client', version: '0.8.0-alpha.6', instanceId: 'rev12-cap-test' },
    });
    expect(hs.revision).toBe(12);

    await expect(rev12Request('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { budget: { maxProviderAttempts: 1 } },
    })).rejects.toMatchObject({
      data: { kodaxCode: 'invalid_params', reason: 'provider_attempts_budget_unsupported' },
    });
    await expect(rev12Request('input.submit', {
      requestId: createRequestId(),
      sessionId: toolSession.id,
      text: 'Rev 12 budget attempt',
      budget: { maxProviderAttempts: 1 },
    })).rejects.toMatchObject({
      data: { kodaxCode: 'invalid_params', reason: 'provider_attempts_budget_unsupported' },
    });

    // 3. Direct runKodaX (run-substrate.ts) parity: maxProviderAttempts=1 caps real HTTP 500 at 1 request.
    server.reset([
      (_req, _body, res) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'direct-substrate-500' } }));
      },
    ]);
    const directResult = await runKodaX({
      provider: providerName,
      model: 'mock-model',
      agentMode: 'direct',
      maxProviderAttempts: 1,
      context: {
        gitRoot: workspace,
        executionCwd: workspace,
        repoIntelligenceMode: 'off',
        toolVisibilityPolicy: () => false,
      },
    }, 'Direct engine HTTP 500 check');
    expect(directResult.success).toBe(false);
    expect(directResult.failure?.httpStatus).toBe(500);
    expect(server.count).toBe(1);
  }, 60_000);
});
