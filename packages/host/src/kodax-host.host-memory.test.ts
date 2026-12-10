import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

// A Session whose policy leaves the memory tools out runs without the Host
// owner's memory: no index in the prompt, no memory tool.

const MODEL = 'host-memory-policy-model';
/** The first line of the note-memory prompt section. */
const NOTE_INDEX_MARKER = 'The index below lists notes saved in earlier sessions.';

const requests: Array<{ prompt: string; tools: string[] }> = [];
class RecordingProvider extends KodaXBaseProvider {
  readonly name = MODEL;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_HOST_MEMORY_POLICY_KEY', model: MODEL, supportsThinking: false };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    requests.push({ prompt: `${system}\n${JSON.stringify(messages)}`, tools: tools.map(tool => tool.name) });
    return { textBlocks: [{ type: 'text', text: 'done' }], toolBlocks: [], thinkingBlocks: [] };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
  requests.length = 0;
}, 60_000);

async function firstRequest(policy: { tools: string[] } | undefined) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-memory-policy-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_MEMORY_NOTES', '0');
  vi.stubEnv('KODAX_HOST_MEMORY_POLICY_KEY', 'offline-test');
  cleanup.push(() => { vi.unstubAllEnvs(); });
  cleanup.push(registerModelProvider(MODEL, () => new RecordingProvider()));
  const projectRoot = path.join(root, 'project');
  await mkdir(projectRoot, { recursive: true });
  const host = await createKodaXHost({ home: path.join(root, 'home'), defaultProvider: MODEL });
  cleanup.push(() => host.close());
  const client = await host.connect({ client: { name: 'host-memory-policy-test', version: '1.0.0' } });
  cleanup.push(() => client.close());
  const { session } = await client.call('session.create', {
    requestId: createRequestId(), projectRoot, ...(policy === undefined ? {} : { policy }),
  });
  const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Reply briefly.' });
  await client.call('run.wait', { runId: input.runId! });
  expect(requests.length).toBeGreaterThan(0);
  return requests[0]!;
}

it('gives an ordinary Session the Host memory index and tool', async () => {
  const request = await firstRequest(undefined);
  expect(request.prompt).toContain(NOTE_INDEX_MARKER);
  expect(request.tools).toContain('memory');
  expect(request.tools).not.toContain('memory_intent');
  expect(request.tools).not.toContain('memory_recall');
});

it('leaves Host memory out of a Session whose policy omits the memory tools', async () => {
  const request = await firstRequest({ tools: ['read', 'grep'] });
  expect(request.tools).not.toContain('memory');
  expect(request.prompt).not.toContain(NOTE_INDEX_MARKER);
});
