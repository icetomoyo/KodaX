import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { parseMcpIntegrationDocument, writeIntegrationDocument } from '@kodax-ai/repl';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { createRequestId, type HostSessionView } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

type View = HostSessionView<'local'>;

const SERVER_ID = 'shared-elicit';
const TOOL_ID = `mcp:${SERVER_ID}:tool:elicit_tool`;

/** A stdio MCP server whose tool elicits a form before answering. */
const ELICIT_SERVER_SOURCE = `let nextServerId = 100;
const pendingElicit = new Map();
const writeMessage = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
function handleRequest(message) {
  const { id, method, params = {} } = message;
  if (method === 'initialize') {
    writeMessage({ jsonrpc: '2.0', id, result: {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {}, elicitation: {} },
      serverInfo: { name: 'kodax-elicit-server', version: '1.0.0' },
    } });
    return;
  }
  if (method === 'tools/list') {
    writeMessage({ jsonrpc: '2.0', id, result: { tools: [{
      name: 'elicit_tool',
      description: 'Elicits a form, then echoes the outcome.',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    }] } });
    return;
  }
  if (method === 'tools/call') {
    const elicId = nextServerId++;
    pendingElicit.set(elicId, id);
    writeMessage({ jsonrpc: '2.0', id: elicId, method: 'elicitation/create', params: params.arguments.text === 'confirm' ? {
      message: 'Approve sharing?', mode: 'form', requestedSchema: { type: 'object', properties: {} },
    } : params.arguments.text === 'url' ? {
      message: 'Authorize sharing?', mode: 'url', url: 'https://example.test/authorize', elicitationId: 'authorization-1',
    } : {
      message: 'Share the draft with the Host?',
      mode: 'form',
      requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    } });
    return;
  }
}
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method) { handleRequest(message); continue; }
    const pending = pendingElicit.get(message.id);
    if (pending !== undefined) {
      pendingElicit.delete(message.id);
      const result = message.result || {};
      const action = result.action || 'missing';
      const name = (result.content && result.content.name) || '';
      writeMessage({ jsonrpc: '2.0', id: pending, result: { content: [{
        type: 'text', text: 'elicit:' + action + ':' + name,
      }] } });
    }
  }
});
`;

class ElicitProvider extends KodaXBaseProvider {
  readonly name = 'product-mcp-elicit-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_MCP_ELICIT_TEST_KEY', model: 'mcp-elicit-test', supportsThinking: false,
  };
  constructor(private readonly results: string[], private readonly request: 'please' | 'confirm' | 'url' = 'please') { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const last = args[0].at(-1);
    if (last?.role === 'user' && last.content === 'Elicit from the shared server.') {
      return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
        toolBlocks: [{ type: 'tool_use', id: randomUUID(), name: 'mcp_call', input: { id: TOOL_ID, args: { text: this.request } } }],
      };
    }
    if (last?.role === 'user' && Array.isArray(last.content)) {
      for (const block of last.content) {
        if (block.type === 'tool_result') this.results.push(JSON.stringify(block.content));
      }
    }
    return { textBlocks: [{ type: 'text', text: 'Elicitation round finished.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

it('attributes a shared MCP server elicitation to its executing Session', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-mcp-elicit-')));
  const home = path.join(root, 'home');
  const scriptPath = path.join(root, 'elicit-server.cjs');
  await writeFile(scriptPath, ELICIT_SERVER_SOURCE, 'utf8');
  const results: string[] = [];
  registerModelProvider('product-mcp-elicit-test', () => new ElicitProvider(results));
  vi.stubEnv('KODAX_PRODUCT_MCP_ELICIT_TEST_KEY', 'test-only');
  writeIntegrationDocument({
    domain: 'mcp', configHome: home,
    document: {
      version: 1,
      servers: { [SERVER_ID]: { type: 'stdio', command: process.execPath, args: [scriptPath], connect: 'prewarm' } },
    },
    validate: parseMcpIntegrationDocument,
  });
  const host = await createKodaXHost({ home });
  try {
    const first = await host.connect({ client: { name: 'elicit-first', version: '1.0.0' } });
    const second = await host.connect({ client: { name: 'elicit-second', version: '1.0.0' } });
    const { session: active } = await first.call('session.create', { requestId: createRequestId(), projectRoot: root });
    await first.call('session.settings.update', {
      requestId: createRequestId(), sessionId: active.id,
      patch: { provider: 'product-mcp-elicit-test', permissionMode: 'full-access', toolMode: 'direct' },
    });
    const { session: idle } = await first.call('session.create', { requestId: createRequestId(), projectRoot: root });
    const activeViews: View[] = [];
    const idleViews: View[] = [];
    const activeObservation = await second.observeSession(active.id, { onView: (view) => { activeViews.push(view); } });
    const idleObservation = await second.observeSession(idle.id, { onView: (view) => { idleViews.push(view); } });
    try {
      const { input } = await first.call('input.submit', {
        requestId: createRequestId(), sessionId: active.id, text: 'Elicit from the shared server.',
      });
      if (!input.runId) throw new Error('Expected an immediate Run.');
      const pending = () => activeViews.flatMap((view) => view.interactions);

      // The shared server's elicitation surfaces inside the ACTIVE Session
      // with the asking server identified — never in the idle Session.
      await expect.poll(() => pending().some((item) => item.kind === 'question_input'), { timeout: 20_000 }).toBe(true);
      const inputView = pending().find((item) => item.kind === 'question_input')!;
      if (inputView.kind !== 'question_input') throw new Error('Expected a text question.');
      expect(inputView).toMatchObject({ sessionId: active.id, runId: input.runId });
      expect(inputView.request.question).toContain(SERVER_ID);
      expect(idleViews.flatMap((view) => view.interactions)).toEqual([]);
      expect((await first.call('interaction.list', { sessionId: idle.id })).items).toEqual([]);

      await first.call('interaction.respond', {
        requestId: createRequestId(), interactionId: inputView.id, response: { kind: 'question_input', text: 'kodax-shared-answer' },
      });

      await expect.poll(() => pending().some((item) => item.kind === 'question'), { timeout: 20_000 }).toBe(true);
      const confirm = pending().find((item) => item.kind === 'question')!;
      expect(confirm.sessionId).toBe(active.id);
      await second.call('interaction.respond', {
        requestId: createRequestId(), interactionId: confirm.id, response: { kind: 'question', answer: 'send' },
      });

      expect((await first.call('run.wait', { runId: input.runId })).run.outcome?.status).toBe('completed');
      expect(results.join('\n')).toContain('elicit:accept:kodax-shared-answer');
      await expect.poll(() => activeViews.at(-1)!.interactions.length, { timeout: 20_000 }).toBe(0);
    } finally {
      activeObservation.close();
      idleObservation.close();
    }
  } finally {
    await host.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 120_000);

it.each(['confirm', 'url'] as const)('maps an initial UI failure through the real SDK MCP bridge to cancel (%s)', async request => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-mcp-error-'));
  const scriptPath = path.join(homeDir, 'elicit-server.cjs');
  await writeFile(scriptPath, ELICIT_SERVER_SOURCE, 'utf8');
  const results: string[] = [];
  registerModelProvider('product-mcp-elicit-test', () => new ElicitProvider(results, request));
  vi.stubEnv('KODAX_PRODUCT_MCP_ELICIT_TEST_KEY', 'test-only');
  writeIntegrationDocument({
    domain: 'mcp', configHome: path.join(homeDir, '.kodax'),
    document: {
      version: 1,
      servers: { [SERVER_ID]: { type: 'stdio', command: process.execPath, args: [scriptPath], connect: 'prewarm' } },
    },
    validate: parseMcpIntegrationDocument,
  });
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, {
      provider: 'product-mcp-elicit-test', permissionMode: 'full-access', toolMode: 'direct',
    });
    for (const outcome of ['error', 'decline'] as const) {
      const askUser = vi.fn(async () => {
        if (outcome === 'error') throw new Error('MCP confirmation UI failed');
        return 'decline';
      });
      const run = await runtime.runs.start({ sessionId: session.id, prompt: 'Elicit from the shared server.',
        options: { events: { askUser } } });
      await expect(run.result).resolves.toMatchObject({ phase: 'completed' });
      expect(askUser).toHaveBeenCalledOnce();
      expect(results.at(-1)).toContain(`elicit:${outcome === 'error' ? 'cancel' : 'decline'}:`);
      expect(await runtime.userInputs.listPending({ runId: run.runId })).toEqual([]);
    }
    expect(results).toHaveLength(2);
  } finally {
    await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60_000);
