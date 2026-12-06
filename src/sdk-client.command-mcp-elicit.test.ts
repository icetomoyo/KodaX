import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { parseMcpIntegrationDocument, writeIntegrationDocument } from '@kodax-ai/repl';
import { awaitLatestCodingMemoryReviewDrain, getActiveExtensionRuntime } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type HostSessionView } from './host-protocol/host-client.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';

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
    writeMessage({ jsonrpc: '2.0', id: elicId, method: 'elicitation/create', params: {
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
  constructor(private readonly results: string[]) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const last = args[0].at(-1);
    const calledMcp = args[0].some(message => Array.isArray(message.content)
      && message.content.some(block => block.type === 'tool_use' && block.name === 'mcp_call'));
    if (!calledMcp && args[0].some(message => message.role === 'user'
      && typeof message.content === 'string' && message.content.startsWith('/elicit-command'))) {
      return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
        toolBlocks: [{ type: 'tool_use', id: randomUUID(), name: 'mcp_call', input: { id: TOOL_ID, args: { text: 'please' } } }],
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

it.each(['checked-tool', 'sa-continuation'] as const)('retains the shared MCP Session context through a managed command %s', async (delivery) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-mcp-elicit-'));
  const scriptPath = path.join(homeDir, 'elicit-server.cjs');
  await writeFile(scriptPath, ELICIT_SERVER_SOURCE, 'utf8');
  const results: string[] = [];
  registerModelProvider('product-mcp-elicit-test', () => new ElicitProvider(results));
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
    const extensionPath = path.join(homeDir, 'elicit-command.mjs');
    await writeFile(extensionPath, `export default api => api.registerCommand({
      name: 'elicit-command', description: 'Elicit through a managed command',
      handler: async args => args[0] === 'checked-tool'
        ? { message: String(await api.getExecutionScope().invokeTool('mcp_call', { id: '${TOOL_ID}', args: { text: 'please' } })) }
        : { invocation: { prompt: 'Elicit from the shared server.' } }
    });`);
    await getActiveExtensionRuntime()!.loadExtension(extensionPath);
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const lock = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
    });
    if (!lock) throw new Error('Could not acquire the elicitation Host.');
    const endpoint = process.platform === 'win32'
      ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-mcp-elicit-${randomUUID()}` }
      : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
    const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
    const first = await connectTestHost(host, paths);
    const second = await connectTestHost(host, paths);
    try {
      const { session: active } = await first.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
      await first.call('session.settings.update', {
        requestId: createRequestId(), sessionId: active.id,
        patch: { provider: 'product-mcp-elicit-test', permissionMode: 'full-access', toolMode: 'direct' },
      });
      const { session: idle } = await first.call('session.create', { requestId: createRequestId(), projectRoot: homeDir });
      const activeViews: Array<HostSessionView<'local'>> = [];
      const idleViews: Array<HostSessionView<'local'>> = [];
      const activeObservation = await second.observeSession(active.id, { onView: view => activeViews.push(view) });
      const idleObservation = await second.observeSession(idle.id, { onView: view => idleViews.push(view) });
      const asked = (kind: string) => activeViews.flatMap(view => view.interactions).find(item => item.kind === kind);
      try {
        const { run } = await first.call('command.execute', {
          requestId: 'elicit-command-input', sessionId: active.id, name: 'elicit-command', args: [delivery],
        });
        if (run === undefined) throw new Error('Expected a managed command Run.');

        // The shared server's elicitation surfaces inside the ACTIVE Session
        // with the asking server identified — never in the idle Session.
        await expect.poll(() => asked('question_input') !== undefined, { timeout: 20_000 }).toBe(true);
        const inputView = asked('question_input')!;
        if (inputView.kind !== 'question_input') throw new Error('Expected a text question.');
        expect(inputView.sessionId).toBe(active.id);
        expect(inputView.request.question).toContain(SERVER_ID);
        expect(idleViews.flatMap(view => view.interactions)).toEqual([]);

        await first.call('interaction.respond', {
          requestId: createRequestId(), interactionId: inputView.id,
          response: { kind: 'question_input', text: 'kodax-shared-answer' },
        });

        await expect.poll(() => asked('question') !== undefined, { timeout: 20_000 }).toBe(true);
        const confirm = asked('question')!;
        expect(confirm.sessionId).toBe(active.id);
        await second.call('interaction.respond', {
          requestId: createRequestId(), interactionId: confirm.id, response: { kind: 'question', answer: 'send' },
        });

        const result = await runtime.runs.await(run.id);
        expect(result.phase).toBe('completed');
        expect(delivery === 'checked-tool' ? result.result?.lastText : results.join('\n')).toContain('elicit:accept:kodax-shared-answer');
        await expect.poll(() => activeViews.at(-1)!.interactions.length, { timeout: 20_000 }).toBe(0);
      } finally {
        activeObservation.close();
        idleObservation.close();
      }
    } finally {
      first.close();
      second.close();
      await host.close();
    }
  } finally {
    await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 120_000);
