import { mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
