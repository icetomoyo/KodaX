import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';

class ScriptedWriteProvider extends KodaXBaseProvider {
  readonly name = 'agent-home-policy-e2e-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_AGENT_HOME_POLICY_E2E_KEY',
    model: 'agent-home-policy-e2e-test',
    supportsThinking: false,
  };
  constructor(
    private readonly script: () => KodaXToolUseBlock[],
    private readonly onResult: (id: string, text: string) => void,
  ) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    // Auto mode's classifier calls stream() with no tools; approve ordinary reviews
    // so the test proves ADR-091 user-only paths still bypass the reviewer and fail
    // under policy.interactions: 'reject'.
    if (tools.length === 0) {
      return {
        textBlocks: [{ type: 'text', text: '<decision>allow</decision><hazard>none</hazard><reason>approved by auto reviewer</reason>' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'review', name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }
    const planned = this.script();
    const callId = planned[0]?.id;
    let settledResult: string | undefined;
    if (callId !== undefined) {
      for (const message of messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type === 'tool_result' && block.tool_use_id === callId) {
            settledResult = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
          }
        }
      }
    }
    if (settledResult !== undefined) {
      this.onResult(callId!, settledResult);
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
    return { textBlocks: [], thinkingBlocks: [], toolBlocks: planned, stopReason: 'tool_use' };
  }
}

let root: string;
let home: string;
let projectRoot: string;
let wikiRoot: string;
let scriptedCalls: () => KodaXToolUseBlock[] = () => [];
let toolResults: Map<string, string>;
let host: KodaXHost | undefined;
let client: KodaXHostClient<'local'>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-agent-home-policy-e2e-')));
  home = path.join(root, 'home');
  projectRoot = path.join(root, 'project');
  wikiRoot = path.join(home, 'wikis', 'demo');
  await mkdir(projectRoot, { recursive: true });
  await mkdir(wikiRoot, { recursive: true });
  scriptedCalls = () => [];
  toolResults = new Map();
  registerModelProvider('agent-home-policy-e2e-test', () => new ScriptedWriteProvider(
    () => scriptedCalls(),
    (id, text) => { toolResults.set(id, text); },
  ));
  vi.stubEnv('KODAX_AGENT_HOME_POLICY_E2E_KEY', 'test-only');
  host = await createKodaXHost({
    home,
    defaultProvider: 'agent-home-policy-e2e-test',
    defaultModel: 'agent-home-policy-e2e-test',
  });
  client = await host.connect({ client: { name: 'agent-home-policy-test', version: '1.0.0' } });
});

afterEach(async () => {
  await host?.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function runWrite(sessionId: string, id: string, filePath: string, content: string): Promise<string> {
  scriptedCalls = () => [{
    type: 'tool_use',
    id,
    name: 'write',
    input: { path: filePath, content },
  }];
  const { input } = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: `Write ${path.basename(filePath)}.`,
  });
  const waited = await client.call('run.wait', { runId: input.runId! });
  expect(waited.run.outcome?.status).toBe('completed');
  return toolResults.get(id) ?? '';
}

it.each(['accept-edits', 'auto'] as const)(
  'allows nested wiki/runtime and wiki/integrations writes while blocking top-level runtime and nested config.json under %s with interactions: reject',
  async (permissionMode) => {
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot,
      policy: { interactions: 'reject' },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode, writableRoots: [wikiRoot], toolMode: 'direct' },
    });

    const v8Doc = path.join(wikiRoot, 'wiki', 'runtime', 'v8.md');
    const stripeDoc = path.join(wikiRoot, 'wiki', 'integrations', 'stripe.md');
    const topLevelRuntime = path.join(home, 'runtime', `blocked-${permissionMode}.md`);
    const nestedConfig = path.join(wikiRoot, 'config.json');

    const v8Result = await runWrite(session.id, `write-v8-${permissionMode}`, v8Doc, '# V8 Runtime\n');
    expect(v8Result).not.toContain('Blocked');
    await expect(readFile(v8Doc, 'utf8')).resolves.toBe('# V8 Runtime\n');

    const stripeResult = await runWrite(session.id, `write-stripe-${permissionMode}`, stripeDoc, '# Stripe Integration\n');
    expect(stripeResult).not.toContain('Blocked');
    await expect(readFile(stripeDoc, 'utf8')).resolves.toBe('# Stripe Integration\n');

    const runtimeResult = await runWrite(session.id, `write-runtime-${permissionMode}`, topLevelRuntime, 'should not write');
    expect(runtimeResult).toMatch(/live KodaX Host state|blocked/i);
    await expect(readFile(topLevelRuntime, 'utf8')).rejects.toThrow();

    const configResult = await runWrite(session.id, `write-config-${permissionMode}`, nestedConfig, '{"blocked":true}');
    expect(configResult).toMatch(/needs a person's approval|blocked|denied|refused/i);
    await expect(readFile(nestedConfig, 'utf8')).rejects.toThrow();
  },
  90_000,
);
