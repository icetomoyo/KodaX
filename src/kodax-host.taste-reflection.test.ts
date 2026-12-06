import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitLatestCodingMemoryReviewDrain,
  type KodaXExtensionAPI,
  type StructuredToolResult,
} from '@kodax-ai/coding';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXEphemeralSuffix,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXProviderStreamOptions,
  type KodaXStreamResult,
  type KodaXToolDefinition,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createFetchHttpFixture } from '../tests/fetch-http-fixture.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

type ScriptedTurn = {
  readonly text?: string;
  readonly toolBlocks?: readonly KodaXToolUseBlock[];
};

interface ObservedRequest {
  readonly system: string;
  readonly messages: readonly KodaXMessage[];
  readonly ephemeralSuffix: KodaXEphemeralSuffix | undefined;
}

class ScriptedReflectionProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observed: ObservedRequest[] = [];
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly turns: readonly ScriptedTurn[],
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_TASTE_REFLECTION_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  override supportsEphemeralSuffix(): boolean {
    return true;
  }

  async stream(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    _reasoning?: Parameters<KodaXBaseProvider['stream']>[3],
    streamOptions?: KodaXProviderStreamOptions,
  ): Promise<KodaXStreamResult> {
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }

    this.observed.push({
      system,
      messages: structuredClone(messages),
      ephemeralSuffix: streamOptions?.ephemeralSuffix,
    });

    const turn = this.turns[this.turnIndex];
    this.turnIndex += 1;
    const toolBlocks = turn?.toolBlocks ? [...turn.toolBlocks] : [];
    return {
      textBlocks: turn?.text !== undefined
        ? [{ type: 'text', text: turn.text }]
        : toolBlocks.length > 0
          ? []
          : [{ type: 'text', text: 'done' }],
      thinkingBlocks: [],
      toolBlocks,
      stopReason: toolBlocks.length > 0 ? 'tool_use' : 'end_turn',
    };
  }
}

function readAllFilesUnder(dir: string): string {
  const chunks: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current)) {
      const full = path.join(current, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) chunks.push(readFileSync(full, 'utf8'));
    }
  };
  walk(dir);
  return chunks.join('\n');
}

async function createHostFixture(input: {
  readonly providerName: string;
  readonly turns: readonly ScriptedTurn[];
  readonly toolMode?: 'direct' | 'script';
  readonly effort?: 'low' | 'medium' | 'high';
  readonly kodaxGuidance?: 'keep' | 'omit';
  readonly extension?: (api: KodaXExtensionAPI) => void;
}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-taste-reflection-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_TASTE_REFLECTION_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedReflectionProvider(input.providerName, input.turns);
  const unregister = registerModelProvider(input.providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
  });

  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });

  const host = await createKodaXHost({
    home,
    defaultProvider: input.providerName,
    extensions: input.extension ? [input.extension] : [],
  });
  cleanup.push(() => host.close());

  const client = await host.connect({ client: { name: 'taste-reflection-test', version: '1.0.0' } });
  cleanup.push(() => client.close());

  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot: workspace,
    ...(input.kodaxGuidance ? { policy: { prompt: { kodaxGuidance: input.kodaxGuidance } } } : {}),
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      permissionMode: 'full-access',
      provider: input.providerName,
      model: input.providerName,
      toolMode: input.toolMode ?? 'direct',
      ...(input.effort ? { effort: input.effort } : {}),
    },
  });

  return { home, workspace, host, client, sessionId: session.id, provider };
}

describe('createKodaXHost L1 Fact-First code craft ephemeral suffix (FEATURE_335 T04)', () => {
  it('direct mode: 3+ edits emits one-shot ephemeral suffix, preserves system prefix bytes, and never persists suffix', async () => {
    const { home, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-direct-3files',
      toolMode: 'direct',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 'w1', name: 'write', input: { path: 'a.ts', content: 'export const a = 1;\n' } },
            { type: 'tool_use', id: 'w2', name: 'write', input: { path: 'b.ts', content: 'export const b = 2;\n' } },
            { type: 'tool_use', id: 'w3', name: 'write', input: { path: 'c.ts', content: 'export const c = 3;\n' } },
          ],
        },
        {
          // After seeing the suffix, perform one more tool call to prove the suffix is strictly one-shot.
          toolBlocks: [
            { type: 'tool_use', id: 'r1', name: 'read', input: { path: 'a.ts' } },
          ],
        },
        { text: 'Verified and trimmed.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Create modules a, b, and c.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(3);

    // Zero Turn-1 cost
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();

    // One-shot Fact-First suffix on Turn 2
    const turn2Suffix = provider.observed[1]!.ephemeralSuffix?.content;
    expect(turn2Suffix).toBeDefined();
    expect(turn2Suffix).toContain('[Change Fact: 3 files modified (3 created),');
    expect(turn2Suffix).not.toContain('script_exec');
    expect(turn2Suffix).toMatch(/contract/i);

    // Never repeats on Turn 3
    expect(provider.observed[2]!.ephemeralSuffix).toBeUndefined();

    // KV prefix cache preserved: system prompt is byte-identical across all 3 turns
    expect(provider.observed[1]!.system).toBe(provider.observed[0]!.system);
    expect(provider.observed[2]!.system).toBe(provider.observed[0]!.system);

    // Ephemeral only: never leaked into Turn 3 transcript or persisted session storage
    expect(JSON.stringify(provider.observed[2]!.messages)).not.toContain('[Change Fact:');
    const persistedContent = readAllFilesUnder(path.join(home, 'sessions'));
    expect(persistedContent).not.toContain('[Change Fact:');
  }, 60_000);

  it('script default mode: script_exec batch-editing 3+ files triggers suffix mentioning holistic diff review', async () => {
    const { home, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-script-3files',
      toolMode: 'script',
      turns: [
        {
          toolBlocks: [
            {
              type: 'tool_use',
              id: 's1',
              name: 'script_exec',
              input: {
                code: [
                  "await tools.write({ path: 'x.ts', content: 'export const x = 1;\\n' });",
                  "await tools.write({ path: 'y.ts', content: 'export const y = 2;\\n' });",
                  "await tools.write({ path: 'z.ts', content: 'export const z = 3;\\n' });",
                  'return { count: 3 };',
                ].join('\n'),
              },
            },
          ],
        },
        { text: 'Checked full diff and verified.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Batch create x, y, and z.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);

    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    const suffix = provider.observed[1]!.ephemeralSuffix?.content;
    expect(suffix).toBeDefined();
    expect(suffix).toContain('[Change Fact: 3 files modified (3 created),');
    expect(suffix).toContain('batch-edited in script_exec');
    expect(suffix).toMatch(/full diff/i);

    // System prompt bytes remain identical and persisted session storage stays clean
    expect(provider.observed[1]!.system).toBe(provider.observed[0]!.system);
    expect(readAllFilesUnder(path.join(home, 'sessions'))).not.toContain('[Change Fact:');
  }, 60_000);

  it('trivial 1-file edit (< 100 lines) emits 0 suffix', async () => {
    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-trivial',
      toolMode: 'direct',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 'w1', name: 'write', input: { path: 'tiny.ts', content: 'export const ok = true;\n' } },
          ],
        },
        { text: 'Updated tiny.ts.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Create tiny.ts.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('effort: low emits 0 suffix even on 3+ file edits (ADR-042)', async () => {
    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-low-effort',
      toolMode: 'direct',
      effort: 'low',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 'w1', name: 'write', input: { path: 'a.ts', content: 'export const a = 1;\n' } },
            { type: 'tool_use', id: 'w2', name: 'write', input: { path: 'b.ts', content: 'export const b = 2;\n' } },
            { type: 'tool_use', id: 'w3', name: 'write', input: { path: 'c.ts', content: 'export const c = 3;\n' } },
          ],
        },
        { text: 'Done at low effort.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Create 3 files at low effort.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('kodaxGuidance: omit emits 0 suffix even on 3+ file edits', async () => {
    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-omit-guidance',
      toolMode: 'direct',
      kodaxGuidance: 'omit',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 'w1', name: 'write', input: { path: 'a.ts', content: 'export const a = 1;\n' } },
            { type: 'tool_use', id: 'w2', name: 'write', input: { path: 'b.ts', content: 'export const b = 2;\n' } },
            { type: 'tool_use', id: 'w3', name: 'write', input: { path: 'c.ts', content: 'export const c = 3;\n' } },
          ],
        },
        { text: 'Done without guidance.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Create 3 files with guidance omitted.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('endRun on a mutating tool batch terminates immediately with 0 extra provider calls (ADR-102)', async () => {
    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-reflection-end-run',
      toolMode: 'direct',
      extension: (api) => {
        api.registerTool({
          name: 'finish_batch',
          description: 'End run after batch.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: {} },
          handler: async (): Promise<StructuredToolResult> => ({
            content: 'Finished.',
            endRun: { reason: 'batch_complete' },
          }),
        });
      },
      turns: [
        {
          text: 'Wrote files and ending run.',
          toolBlocks: [
            { type: 'tool_use', id: 'w1', name: 'write', input: { path: 'a.ts', content: 'export const a = 1;\n' } },
            { type: 'tool_use', id: 'w2', name: 'write', input: { path: 'b.ts', content: 'export const b = 2;\n' } },
            { type: 'tool_use', id: 'w3', name: 'write', input: { path: 'c.ts', content: 'export const c = 3;\n' } },
            { type: 'tool_use', id: 'end-1', name: 'finish_batch', input: {} },
          ],
        },
        { text: 'Should never be sampled.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Write 3 files and finish.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome).toMatchObject({
      status: 'completed',
      signal: 'complete',
      signalReason: 'batch_complete',
    });
    expect(provider.observed).toHaveLength(1);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);
});

async function startLocalSearchFixture(): Promise<string> {
  const { server, url } = await createFetchHttpFixture((request, response) => {
    const reqUrl = new URL(request.url ?? '/', url);
    const query = reqUrl.searchParams.get('q') ?? 'topic';
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(
      `<html><body><a href="https://example.com/${encodeURIComponent(query)}">Result for ${query}</a></body></html>`,
    );
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => (error ? reject(error) : resolve()));
  }));
  return `${url}/search`;
}

function registerDocsFetchProvider(
  api: KodaXExtensionAPI,
  pages: Readonly<Record<string, { readonly url: string; readonly content: string }>>,
): void {
  api.registerCapabilityProvider({
    id: 'docs',
    kinds: ['resource'],
    read: async (id) => {
      const page = pages[id];
      if (!page) {
        return { kind: 'resource', content: `Not found: ${id}`, isError: true };
      }
      return {
        kind: 'resource',
        content: page.content,
        structuredContent: { url: page.url },
      };
    },
  });
}

function seedAlertFixtureFiles(workspace: string): void {
  const dataDir = path.join(workspace, 'data');
  mkdirSync(dataDir, { recursive: true });
  const alertLines = Array.from(
    { length: 48 },
    (_, i) => JSON.stringify({ id: i + 1, env: i < 28 ? 'staging' : 'prod', severity: i < 37 ? 'P3' : 'P1' }),
  );
  writeFileSync(path.join(dataDir, 'alerts-week48.jsonl'), `${alertLines.join('\n')}\n`, 'utf8');
  writeFileSync(
    path.join(dataDir, 'metrics-daily.csv'),
    'date,uptime_pct\n2026-12-03,99.71\n2026-12-04,99.98\n',
    'utf8',
  );
}

describe('createKodaXHost L1 Fact-First research evidence-gap ephemeral suffix (FEATURE_335 T05)', () => {
  it('direct mode: 2+ web_search calls without primary fetch emits one-shot suffix, preserves KV prefix, and never persists', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { home, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-direct-search-gap',
      toolMode: 'direct',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 's1', name: 'tool_call', input: { name: 'web_search', input: { query: 'alpha' } } },
            { type: 'tool_use', id: 's2', name: 'tool_call', input: { name: 'web_search', input: { query: 'beta' } } },
          ],
        },
        {
          // One more search after suffix to verify strict one-shot behavior.
          toolBlocks: [
            { type: 'tool_use', id: 's3', name: 'tool_call', input: { name: 'web_search', input: { query: 'gamma' } } },
          ],
        },
        { text: 'Synthesized with explicit coverage note.' },
      ],
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Research alpha and beta.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(3);

    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();

    const turn2Suffix = provider.observed[1]!.ephemeralSuffix?.content;
    expect(turn2Suffix).toBeDefined();
    expect(turn2Suffix).toContain('[Evidence Fact: 2 web searches, 0 full primary fetches]');
    expect(turn2Suffix).toMatch(/primary sources/i);

    // Strictly one-shot: Turn 3 gets no repeated suffix.
    expect(provider.observed[2]!.ephemeralSuffix).toBeUndefined();

    // KV prefix cache preserved across turns.
    expect(provider.observed[1]!.system).toBe(provider.observed[0]!.system);
    expect(provider.observed[2]!.system).toBe(provider.observed[0]!.system);

    // Ephemeral only: never leaked into transcript or persisted session storage.
    expect(JSON.stringify(provider.observed[2]!.messages)).not.toContain('[Evidence Fact:');
    expect(readAllFilesUnder(path.join(home, 'sessions'))).not.toContain('[Evidence Fact:');
  }, 60_000);

  it('direct mode: truncated web_fetch triggers suffix', async () => {
    const { home, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-truncated-fetch',
      toolMode: 'direct',
      extension: (api) => registerDocsFetchProvider(api, {
        'spec-large': {
          url: 'https://example.com/spec-large',
          content: '[SOURCE_INCOMPLETE: response exceeded the 512 KiB network acquisition safety limit.] Partial spec body.',
        },
      }),
      turns: [
        {
          toolBlocks: [
            {
              type: 'tool_use',
              id: 'f1',
              name: 'tool_call',
              input: { name: 'web_fetch', input: { provider_id: 'docs', capability_id: 'spec-large' } },
            },
          ],
        },
        { text: 'Disclosed truncation.' },
      ],
    });
    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Read the large spec.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix?.content).toContain(
      '[Evidence Fact: 1 source truncated/partially read]',
    );
    expect(provider.observed[1]!.system).toBe(provider.observed[0]!.system);
    expect(readAllFilesUnder(path.join(home, 'sessions'))).not.toContain('[Evidence Fact:');
  }, 60_000);

  it('direct mode: full primary web_fetch clears search-only gap (0 suffix)', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-full-fetch-clears',
      toolMode: 'direct',
      extension: (api) => registerDocsFetchProvider(api, {
        'spec-full': {
          url: 'https://example.com/spec-full',
          content: 'Complete primary specification document.',
        },
      }),
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 's1', name: 'tool_call', input: { name: 'web_search', input: { query: 'spec-1' } } },
            { type: 'tool_use', id: 's2', name: 'tool_call', input: { name: 'web_search', input: { query: 'spec-2' } } },
            {
              type: 'tool_use',
              id: 'f1',
              name: 'tool_call',
              input: { name: 'web_fetch', input: { provider_id: 'docs', capability_id: 'spec-full' } },
            },
          ],
        },
        { text: 'Verified from full primary spec.' },
      ],
    });
    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Research and verify full spec.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('script default mode: partial data read inside script_exec triggers one-shot suffix', async () => {
    const { home, workspace, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-script-partial-read',
      toolMode: 'script',
      turns: [
        {
          toolBlocks: [
            {
              type: 'tool_use',
              id: 'sc1',
              name: 'script_exec',
              input: {
                code: [
                  "await tools.read({ path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 });",
                  "await tools.read({ path: 'data/metrics-daily.csv' });",
                  'return { sampled: 30 };',
                ].join('\n'),
              },
            },
          ],
        },
        {
          // Finish reading remaining lines after seeing the suffix; Turn 3 must have no suffix.
          toolBlocks: [
            {
              type: 'tool_use',
              id: 'sc2',
              name: 'script_exec',
              input: {
                code: "await tools.read({ path: 'data/alerts-week48.jsonl', offset: 31, limit: 30 }); return { ok: true };",
              },
            },
          ],
        },
        { text: 'Verified all 48 alerts.' },
      ],
    });
    seedAlertFixtureFiles(workspace);

    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Summarize week 48 alerts and metrics.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(3);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix?.content).toContain(
      '[Evidence Fact: 1 source truncated/partially read]',
    );
    expect(provider.observed[2]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.system).toBe(provider.observed[0]!.system);
    expect(readAllFilesUnder(path.join(home, 'sessions'))).not.toContain('[Evidence Fact:');
  }, 60_000);

  it('script default mode: completing all pages of a data file inside script_exec clears gap (0 suffix)', async () => {
    const { workspace, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-script-full-read',
      toolMode: 'script',
      turns: [
        {
          toolBlocks: [
            {
              type: 'tool_use',
              id: 'sc1',
              name: 'script_exec',
              input: {
                code: [
                  "await tools.read({ path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 });",
                  "await tools.read({ path: 'data/metrics-daily.csv' });",
                  "await tools.read({ path: 'data/alerts-week48.jsonl', offset: 31, limit: 30 });",
                  'return { complete: true };',
                ].join('\n'),
              },
            },
          ],
        },
        { text: 'All 48 alerts accounted for.' },
      ],
    });
    seedAlertFixtureFiles(workspace);

    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Summarize all week 48 alerts.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('script default mode: web_search + partial read inside script_exec trigger combined evidence-gap suffix', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { workspace, client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-script-web-search',
      toolMode: 'script',
      turns: [
        {
          toolBlocks: [
            {
              type: 'tool_use',
              id: 'sc1',
              name: 'script_exec',
              input: {
                code: [
                  "await tools.web_search({ query: 'script-q1' });",
                  "await tools.web_search({ query: 'script-q2' });",
                  "await tools.read({ path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 });",
                  'return { searches: 2, sampled: 30 };',
                ].join('\n'),
              },
            },
          ],
        },
        { text: 'Will fetch primary source and read remaining alerts.' },
      ],
    });
    seedAlertFixtureFiles(workspace);

    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Search two topics and inspect alerts via script.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
    expect(provider.observed[1]!.ephemeralSuffix?.content).toContain(
      '[Evidence Fact: 2 web searches, 0 full primary fetches; 1 source truncated/partially read]',
    );
  }, 60_000);

  it('effort: low emits 0 research evidence suffix', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-low-effort',
      toolMode: 'direct',
      effort: 'low',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 's1', name: 'tool_call', input: { name: 'web_search', input: { query: 'a' } } },
            { type: 'tool_use', id: 's2', name: 'tool_call', input: { name: 'web_search', input: { query: 'b' } } },
          ],
        },
        { text: 'Done at low effort.' },
      ],
    });
    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Quick low-effort search.',
    });
    expect((await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 })).run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('kodaxGuidance: omit emits 0 research evidence suffix', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-omit-guidance',
      toolMode: 'direct',
      kodaxGuidance: 'omit',
      turns: [
        {
          toolBlocks: [
            { type: 'tool_use', id: 's1', name: 'tool_call', input: { name: 'web_search', input: { query: 'a' } } },
            { type: 'tool_use', id: 's2', name: 'tool_call', input: { name: 'web_search', input: { query: 'b' } } },
          ],
        },
        { text: 'Done without guidance.' },
      ],
    });
    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Search with guidance omitted.',
    });
    expect((await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 })).run.outcome?.status).toBe('completed');
    expect(provider.observed).toHaveLength(2);
    expect(provider.observed[1]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);

  it('endRun on a research tool batch terminates immediately with 0 extra provider calls', async () => {
    const searchEndpoint = await startLocalSearchFixture();
    vi.stubEnv('KODAX_WEB_SEARCH_ENDPOINT', searchEndpoint);

    const { client, sessionId, provider } = await createHostFixture({
      providerName: 'taste-evidence-end-run',
      toolMode: 'direct',
      extension: (api) => {
        api.registerTool({
          name: 'finish_research',
          description: 'End run after search batch.',
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          input_schema: { type: 'object', properties: {} },
          handler: async (): Promise<StructuredToolResult> => ({
            content: 'Finished.',
            endRun: { reason: 'research_complete' },
          }),
        });
      },
      turns: [
        {
          text: 'Searched and ending run.',
          toolBlocks: [
            { type: 'tool_use', id: 's1', name: 'tool_call', input: { name: 'web_search', input: { query: 'a' } } },
            { type: 'tool_use', id: 's2', name: 'tool_call', input: { name: 'web_search', input: { query: 'b' } } },
            { type: 'tool_use', id: 'end-1', name: 'finish_research', input: {} },
          ],
        },
        { text: 'Should never be sampled.' },
      ],
    });
    const req = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Search and end.',
    });
    const { run } = await client.call('run.wait', { runId: req.input.runId!, timeoutMs: 20_000 });
    expect(run.outcome).toMatchObject({
      status: 'completed',
      signal: 'complete',
      signalReason: 'research_complete',
    });
    expect(provider.observed).toHaveLength(1);
    expect(provider.observed[0]!.ephemeralSuffix).toBeUndefined();
  }, 60_000);
});
