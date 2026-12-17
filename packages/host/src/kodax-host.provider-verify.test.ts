import { existsSync, mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  isKnownProvider,
  KodaXBaseProvider,
  registerCustomProviders,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import type { LocalSessionView } from './host-protocol/view.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
  registerCustomProviders([]);
}, 60_000);

interface MockLlmServer {
  readonly baseUrl: string;
  readonly authHeaders: string[];
  readonly paths: string[];
}

async function startMockOpenAIServer(validTokens: ReadonlySet<string>,
  reply?: (body: Record<string, unknown>) => { text?: string; thinking?: string; finish: string },
): Promise<MockLlmServer> {
  const authHeaders: string[] = [];
  const paths: string[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const auth = req.headers.authorization ?? '';
    authHeaders.push(auth);
    paths.push(req.url ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : '';
    if (!validTokens.has(token)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Unauthorized credential: ${token}` } }));
      return;
    }
    if ((req.url ?? '').includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'gpt-local' }] }));
      return;
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const parsed = rawBody ? JSON.parse(rawBody) as { stream?: boolean } : {};
    if (parsed.stream) {
      const { text, thinking, finish } = reply?.(parsed) ?? { text: 'Hello from keyless custom!', finish: 'stop' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: { role: 'assistant', content: text, reasoning_content: thinking }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ id: 'chatcmpl-1', choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'chatcmpl-1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP port');
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    authHeaders,
    paths,
  };
}

async function createTempHost() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-e4-host-')));
  const configHome = path.join(root, 'home');
  const workspaceRoot = path.join(root, 'workspace');
  mkdirSync(configHome, { recursive: true });
  mkdirSync(workspaceRoot, { recursive: true });
  const host = await createKodaXHost({
    home: configHome,
  });
  const client = await host.connect({
    client: { name: 'e4-e2e', version: '1.0.0', instanceId: 'e4-e2e-instance' },
  });
  cleanup.push(async () => {
    client.close();
    await host.close();
    await awaitNoteWork(5_000);
    await rm(root, { recursive: true, force: true });
  });
  return { root, configHome, workspaceRoot, host, client };
}

describe('FEATURE_329 E4 — createKodaXHost + KodaXHostClient E2E', () => {
  it('verifies drafts with apiKey and leases without writing disk or mutating registry, and upserts custom provider without apiKeyEnv', async () => {
    const server = await startMockOpenAIServer(new Set(['one-shot-key', 'leased-key', 'stored-auth-key']));
    const { configHome, client } = await createTempHost();
    const configFile = path.join(configHome, 'config.json');
    const authFile = path.join(configHome, 'auth.json');
    const configBefore = existsSync(configFile) ? await readFile(configFile, 'utf8') : undefined;
    const authBefore = existsSync(authFile) ? await readFile(authFile, 'utf8') : undefined;

    const draft = {
      name: 'e4-draft-openai',
      protocol: 'openai',
      baseUrl: server.baseUrl,
      model: 'gpt-local',
      verifyStrategy: 'minimal-message',
    };

    // 1. Ephemeral draft with one-shot apiKey.
    const verified = await client.call('provider.verify', {
      requestId: createRequestId(),
      draft,
      apiKey: 'one-shot-key',
    });
    expect(verified.ok).toBe(true);
    expect(verified.latencyMs).toBeGreaterThanOrEqual(0);
    expect(verified.error).toBeUndefined();

    // 2. Ephemeral draft failure scrubs raw secret and includes httpStatus.
    const badKey = 'never-leak-this-raw-secret';
    const failed = await client.call('provider.verify', {
      requestId: createRequestId(),
      draft,
      apiKey: badKey,
    });
    expect(failed.ok).toBe(false);
    expect(failed.error?.code).toBe('unauthorized');
    expect(failed.error?.httpStatus).toBe(401);
    expect(failed.error?.message).not.toContain(badKey);

    // 3. Ephemeral draft with credential lease via KodaXHostClient.answerLeaseRequests.
    const leaseId = createRequestId();
    await client.call('lease.register', {
      requestId: leaseId,
      kind: 'credential',
      providers: ['e4-draft-openai'],
    });
    const leaseRequests: string[] = [];
    client.answerLeaseRequests(async (request) => {
      leaseRequests.push(`${request.provider}:${request.target.operation ?? ''}`);
      return 'leased-key';
    });
    const leasedResult = await client.call('provider.verify', {
      requestId: createRequestId(),
      draft,
      leases: { credential: leaseId },
    });
    expect(leasedResult.ok).toBe(true);
    expect(leaseRequests).toEqual(['e4-draft-openai:provider.verify']);

    // Verify zero disk writes and zero global registry mutation after draft verifications.
    expect(existsSync(configFile) ? await readFile(configFile, 'utf8') : undefined).toBe(configBefore);
    expect(existsSync(authFile) ? await readFile(authFile, 'utf8') : undefined).toBe(authBefore);
    expect(isKnownProvider('e4-draft-openai')).toBe(false);

    // 4. Upsert custom provider omitting apiKeyEnv, store key via provider.key.set, verify & list.
    const savedCustom = {
      name: 'e4-keyless-custom',
      protocol: 'openai',
      baseUrl: server.baseUrl,
      model: 'gpt-local',
      verifyStrategy: 'minimal-message',
    };
    const upserted = await client.call('provider.custom.upsert', {
      requestId: createRequestId(),
      provider: savedCustom,
    });
    expect(upserted.provider).toEqual(savedCustom);

    // Before key is set, provider.verify reports unconfigured cleanly without crashing.
    const unconfigured = await client.call('provider.verify', {
      requestId: createRequestId(),
      provider: 'e4-keyless-custom',
    });
    expect(unconfigured).toMatchObject({ ok: false, error: { code: 'unconfigured' } });

    // Store key in auth.json via provider.key.set and verify without apiKey or lease.
    const keyStatus = await client.call('provider.key.set', {
      requestId: createRequestId(),
      provider: 'e4-keyless-custom',
      key: 'stored-auth-key',
    });
    expect(keyStatus).toMatchObject({ provider: 'e4-keyless-custom', apiKeyEnv: '', stored: true, source: 'file' });

    const verifiedStored = await client.call('provider.verify', {
      requestId: createRequestId(),
      provider: 'e4-keyless-custom',
    });
    expect(verifiedStored.ok).toBe(true);

    // 5. Local owner provider.list exposes protocol, baseUrl, and apiKeyEnv (omitting apiKeyEnv when custom omits it).
    const listed = await client.call('provider.list');
    const anthropic = listed.items.find((item) => item.name === 'anthropic');
    expect(anthropic).toMatchObject({
      name: 'anthropic',
      protocol: 'anthropic',
      baseUrl: expect.stringContaining('anthropic'),
      apiKeyEnv: 'ANTHROPIC_API_KEY',
    });
    const customItem = listed.items.find((item) => item.name === 'e4-keyless-custom');
    expect(customItem).toMatchObject({
      name: 'e4-keyless-custom',
      source: 'config',
      protocol: 'openai',
      baseUrl: server.baseUrl,
      configured: true,
    });
    expect(customItem?.apiKeyEnv).toBeUndefined();
  });

  it.each(['resume', 'exhaust'])('handles thinking-only OpenAI length responses through a GLM relay (%s)', async scenario => {
    const requests: Record<string, unknown>[] = [];
    const server = await startMockOpenAIServer(new Set(['relay-test-key']), body => {
      requests.push(body);
      if (scenario === 'exhaust' || requests.length === 1) return { thinking: 'private thought', finish: 'length' };
      return requests.length === 2 ? { text: '  one', finish: 'length' }
        : requests.length === 3 ? { text: ' two\n', finish: 'length' } : { text: 'three\n', finish: 'stop' };
    });
    const { client } = await createTempHost();
    const provider = {
      name: 'glm-relay', protocol: 'openai', baseUrl: server.baseUrl, model: 'glm-5.3',
      reasoning: 'none',
      models: [{ id: 'glm-5.3', capabilityPreset: { provider: 'zhipu', model: 'glm-5.3' } }],
    };
    await expect(client.call('provider.custom.upsert', { requestId: createRequestId(),
      provider: { ...provider, protocol: 'anthropic' } })).rejects.toThrow(/capabilityPreset/);
    expect((await client.call('provider.custom.upsert', { requestId: createRequestId(), provider })).provider).toEqual(provider);
    await client.call('provider.key.set', { requestId: createRequestId(), provider: provider.name, key: 'relay-test-key' });
    const { session } = await client.call('session.create', { requestId: createRequestId() });
    await client.call('session.settings.update', { requestId: createRequestId(), sessionId: session.id,
      patch: { provider: provider.name, model: provider.model, effort: 'none' } });
    const views: LocalSessionView[] = [];
    const observation = await client.observeSession(session.id, { onView: view => { views.push(view); } });
    cleanup.push(() => observation.close());
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Count to three.' });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    if (scenario === 'exhaust') {
      expect(run.outcome).toMatchObject({ status: 'interrupted', code: 'output_limit' });
      expect(run.outcome?.finalText).toBeUndefined();
      expect(requests).toHaveLength(4);
      await expect.poll(() => views.at(-1)?.items.some(item => item.notice?.code === 'output_limit_exhausted')).toBe(true);
      return;
    }
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: '  one two\nthree\n' });
    for (const request of requests.slice(0, 4)) {
      expect(request).toMatchObject({ model: 'glm-5.3', reasoning_effort: 'low', max_tokens: 131_072 });
    }
    const history = requests[3]?.messages as Array<{ role: string; content: unknown }>;
    expect(history.filter(m => m.role === 'assistant').map(m => m.content)).toEqual(['  one two\n']);
  });

  it('distinguishes output continuation, exhaustion and refusal through observeSession and run.wait', async () => {
    const providerName = `e4-notice-provider-${Date.now()}`;
    let longAnswerCalls = 0;
    const prefix = 'ab'.repeat(35_000);

    class NoticeScriptProvider extends KodaXBaseProvider {
      readonly name = providerName;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'notice-model',
        supportsThinking: false,
      };
      override isConfigured(): boolean {
        return true;
      }
      async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
        const [messages, tools] = args;
        if (tools.some((tool) => tool.name === 'memory_reflect')) {
          return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
        }
        const joined = JSON.stringify(messages);
        if (joined.includes('Exhaust continuations')) {
          return { textBlocks: [{ type: 'text', text: 'cut' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'length' };
        }
        if (joined.includes('Trigger refusal')) {
          return {
            textBlocks: [{ type: 'text', text: 'I cannot help with that.' }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'refusal',
          };
        }
        if (joined.includes('Write a long answer')) {
          longAnswerCalls += 1;
          if (longAnswerCalls === 1) {
            return {
              textBlocks: [{ type: 'text', text: prefix }],
              thinkingBlocks: [],
              toolBlocks: [],
              stopReason: 'max_tokens',
            };
          }
          return {
            textBlocks: [{ type: 'text', text: 'done' }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'end_turn',
          };
        }
        return { textBlocks: [{ type: 'text', text: 'ok' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
    }

    cleanup.push(registerModelProvider(providerName, () => new NoticeScriptProvider()));
    const { client } = await createTempHost();

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Notice Code E2E',
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { provider: providerName, model: 'notice-model' },
    });

    const views: LocalSessionView[] = [];
    const observation = await client.observeSession(session.id, {
      onView: (view) => { views.push(view); },
    });
    cleanup.push(() => observation.close());

    // Turn 1: resume the partial answer without inserting whitespace.
    const first = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Write a long answer',
    });
    const firstRun = await client.call('run.wait', { runId: first.input.runId! });
    expect(firstRun.run.phase).toBe('completed');
    expect(firstRun.run.outcome?.finalTextTruncated).toBe(true);
    expect(firstRun.run.outcome?.finalText).toBe(prefix.slice(0, 64_000));
    await expect.poll(() => views.at(-1)?.items.filter(item => item.type === 'assistant' && item.state === 'settled')).toHaveLength(1);
    const assistant = views.at(-1)!.items.find(item => item.type === 'assistant')!;
    let fullText = '';
    let pages = 0;
    let cursor: string | undefined;
    do {
      const page = await client.call('item.read', { sessionId: session.id, itemId: assistant.id, cursor });
      fullText += page.text;
      pages++;
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages).toBeGreaterThan(1);
    expect(fullText.length).toBe(prefix.length + 4);
    expect(fullText).toBe(prefix + 'done');

    // Turn 2: model returns stopReason: 'refusal' -> emits provider_declined notice.
    const second = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Trigger refusal',
    });
    const secondRun = await client.call('run.wait', { runId: second.input.runId! });
    expect(secondRun.run.phase).toBe('completed');

    const third = await client.call('input.submit', {
      requestId: createRequestId(), sessionId: session.id, text: 'Exhaust continuations',
    });
    const exhausted = await client.call('run.wait', { runId: third.input.runId! });
    expect(exhausted.run.outcome).toMatchObject({
      status: 'interrupted', code: 'output_limit', finalText: 'cutcutcutcut',
    });
    expect(exhausted.run.outcome?.signal).toBeUndefined();
    expect((await client.call('run.get', { runId: third.input.runId! })).run.outcome).toEqual(exhausted.run.outcome);
    await expect.poll(() => (views.at(-1)?.items ?? []).map((item) => item.notice), { timeout: 10_000 }).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'retry', code: 'output_limit_continuing' }),
        expect.objectContaining({ code: 'output_limit_exhausted' }),
        expect.objectContaining({ kind: 'output', code: 'provider_declined' }),
      ]),
    );
    const items = views.at(-1)!.items;
    expect(items.filter(item => item.notice?.code === 'output_limit_continuing')).toHaveLength(4);
    expect(items.some(item => item.notice?.code === 'output_limit')).toBe(false);
    expect(views.some(view => view.items.some(item => item.type === 'user' && item.text.includes('Resume directly')))).toBe(false);
  });
});
