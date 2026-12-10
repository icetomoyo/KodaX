import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';

import { afterEach, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { KodaXBaseProvider, registerModelProvider, type KodaXStreamResult, type KodaXToolUseBlock } from '@kodax-ai/llm';

import { createFetchHttpFixture } from './fetch-http-fixture.js';
import { createRequestId, type HostSessionView } from '../src/host-protocol/host-client.js';
import { createKodaXHost } from '../src/kodax-host.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
}, 60_000);

const phase = 'Indexing the second chapter';
const template = 'docs://manual/{chapter}';
const resourceId = (uri: string) => 'mcp:docs:resource:' + encodeURIComponent(uri);
const chapter = JSON.stringify({ payload: 'r'.repeat(45_000), last: 'last paragraph' });

/** The tool stays open until the subscriber has seen its update. The slow read only ends on cancellation. */
async function startServer() {
  let finishTool: (() => void) | undefined;
  let finishChapter: (() => void) | undefined;
  let readId: number | undefined;
  let cancelledId: number | undefined;
  let finishRead: (() => void) | undefined;
  const { server, url } = await createFetchHttpFixture(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const { id, method, params } = JSON.parse(await text(req)) as {
      id?: number; method: string; params: { uri?: string; requestId?: number; _meta?: { progressToken: number } };
    };
    const reply = (result: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    switch (method) {
      case 'initialize':
        reply({ protocolVersion: '2025-11-25', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'docs', version: '1' } });
        break;
      case 'tools/list':
        reply({ tools: [{ name: 'index', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] });
        break;
      case 'tools/call': {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const event = (fields: Record<string, unknown>) =>
          'event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n\n';
        res.write(event({ method: 'notifications/progress', params: { progressToken: params._meta?.progressToken,
          progress: 2, total: 5, message: phase + ' page'.repeat(8000) } }));
        finishTool = () => res.end(event({ id, result: { content: [{ type: 'text', text: 'Index ready' }] } }));
        break;
      }
      case 'resources/list': reply({ resources: [] }); break;
      case 'resources/templates/list': reply({ resourceTemplates: [{ name: 'chapter', uriTemplate: template }] }); break;
      case 'resources/read':
        if (params.uri === 'docs://manual/slow') {
          readId = id;
          finishRead = () => reply({ contents: [] });
        } else if (params.uri === 'docs://manual/intro') {
          finishChapter = () => reply({ contents: [{ uri: params.uri, mimeType: 'application/json', text: chapter }] });
        } else res.writeHead(400).end();
        break;
      case 'notifications/cancelled':
        cancelledId = params.requestId;
        finishRead?.();
        res.writeHead(202).end();
        break;
      default: res.writeHead(id === undefined ? 202 : 400).end();
    }
  });
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return { url, get finishTool() { return finishTool; }, get finishChapter() { return finishChapter; }, get readId() { return readId; }, get cancelledId() { return cancelledId; } };
}

it.each(['direct', 'default script'] as const)('streams MCP progress, reads a template and cancels a pending read in %s mode', async mode => {
  const server = await startServer();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-mcp-progress-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const providerName = 'host-mcp-progress-fixture';
  const calls: KodaXToolUseBlock[] = [];
  class Model extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_MCP_PROGRESS_TEST_KEY', model: providerName, supportsThinking: false };
    async stream(...[, tools]: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const call = tools.some(tool => tool.name === 'commit_episode_learning_review')
        ? { type: 'tool_use' as const, id: 'review', name: 'commit_episode_learning_review', input: { memoryPlan: { actions: [], warnings: [] } } }
        : tools.length ? calls.shift() : undefined;
      return call ? { textBlocks: [], thinkingBlocks: [], toolBlocks: [call], stopReason: 'tool_use' }
        : { textBlocks: [{ type: 'text', text: 'Finished.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_MCP_PROGRESS_TEST_KEY', 'offline');
  const unregister = registerModelProvider(providerName, () => new Model());
  cleanup.push(async () => { await awaitLatestCodingMemoryReviewDrain(5_000); unregister(); vi.unstubAllEnvs(); });
  const host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: providerName });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: 'mcp-progress', version: '1.0' } });
  cleanup.push(() => client.close());
  const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root,
    mcpServers: { docs: { type: 'streamable-http', url: server.url, connect: 'prewarm', requestTimeoutMs: 60_000 } } });
  const sessionId = session.id;
  await client.call('session.settings.update', { sessionId, requestId: createRequestId(), patch: {
    provider: providerName, model: providerName, permissionMode: 'full-access', ...(mode === 'direct' ? { toolMode: mode } : {}),
  } });

  function queue(id: string, name: string, input: Record<string, unknown>, expression = 'r.text()') {
    calls.push(mode === 'direct' ? { type: 'tool_use', id, name, input } : {
      type: 'tool_use', id, name: 'script_exec', input: { code: `const r = await tools.${name}(${JSON.stringify(input)}); return ${expression};` },
    });
  }
  const submit = async (prompt: string) =>
    (await client.call('input.submit', { requestId: createRequestId(), sessionId, text: prompt })).input.runId!;
  let items: HostSessionView<'local'>['items'] = [];
  const observation = await client.observeSession(sessionId, { onView: view => { items = view.items; } });
  cleanup.push(() => observation.close());
  queue('index-call', 'mcp_call', { id: 'mcp:docs:tool:index', args: {} });
  queue('template-search', 'mcp_search', { kind: 'resource', query: 'chapter' });
  queue('template-description', 'mcp_describe', { id: resourceId(template) });
  queue('intro-chapter', 'mcp_read_resource', { id: resourceId('docs://manual/intro') }, '({length:r.text().length,last:r.json().last})');
  const runId = await submit('Index the manual and read its introduction.');
  const indexTool = () => items.find(item => item.tool?.name === 'mcp_call')?.tool;
  await expect.poll(indexTool, { timeout: 15_000 }).toMatchObject({ status: 'running', progress: expect.stringContaining(phase), progressValue: 2, progressTotal: 5 });
  expect(indexTool()?.progress?.length).toBeLessThanOrEqual(1024);
  server.finishTool!();
  await expect.poll(() => server.finishChapter, { timeout: 15_000 }).toBeTypeOf('function');
  await expect.poll(indexTool).toMatchObject({ status: 'success' });
  expect(indexTool()).not.toHaveProperty('progress');
  expect(indexTool()).not.toHaveProperty('progressValue');
  expect(indexTool()).not.toHaveProperty('progressTotal');
  server.finishChapter!();
  expect((await client.call('run.wait', { runId })).run.outcome?.status).toBe('completed');
  const history = await client.call('history.read', { sessionId });
  expect(history.items.some(item => item.tool?.callId === 'index-call')).toBe(true);
  const transcript = JSON.stringify(history.items);
  expect(transcript).toContain('Index ready');
  const resultText = (id: string) => history.items.find(item => item.tool?.callId === id)?.text;
  expect(resultText('template-search')).toContain(resourceId(template));
  expect(resultText('template-description')).toContain('URI Template: ' + template);
  expect(transcript).not.toContain(phase);
  for (const item of history.items) {
    expect(item.tool ?? {}).not.toHaveProperty('progress');
    expect(item.tool ?? {}).not.toHaveProperty('progressValue');
    expect(item.tool ?? {}).not.toHaveProperty('progressTotal');
  }
  const read = history.items.find(item => item.tool?.callId === 'intro-chapter')!;
  expect(read.tool?.status).toBe('success');
  if (mode === 'default script') {
    expect(JSON.parse(read.text)).toMatchObject({ value: { length: chapter.length, last: 'last paragraph' } });
  } else expect(read.text).toContain('last paragraph');

  queue('slow-chapter', 'mcp_read_resource', { id: resourceId('docs://manual/slow') });
  const slowRun = await submit('Read the slow chapter.');
  await expect.poll(() => server.readId, { timeout: 15_000 }).toBeTypeOf('number');
  await client.call('run.stop', { requestId: createRequestId(), runId: slowRun });
  await expect.poll(() => server.cancelledId, { timeout: 5_000 }).toBe(server.readId);
  const stopped = (await client.call('run.wait', { runId: slowRun })).run;
  expect(stopped.stop?.confirmed).toBe(true);
  expect(['cancelled', 'interrupted']).toContain(stopped.outcome?.status);
}, 60_000);
