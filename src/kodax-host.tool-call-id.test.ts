import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitLatestCodingMemoryReviewDrain,
  type ExtensionToolAfterHookContext,
  type ExtensionToolBeforeHookContext,
  type KodaXExtensionAPI,
} from '@kodax-ai/coding';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId, type HostToolCall } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  clearRuntimeModelProviders();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

interface ObservedToolResult {
  readonly text: string;
  readonly isError: boolean;
}

function extractToolResults(messages: readonly KodaXMessage[]): Map<string, ObservedToolResult> {
  const results = new Map<string, ObservedToolResult>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const text = typeof block.content === 'string'
        ? block.content
        : block.content
          .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
          .map((item) => item.text)
          .join('\n');
      results.set(block.tool_use_id, { text, isError: block.is_error === true });
    }
  }
  return results;
}

class ScriptedCorrelationProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly scriptedCalls: readonly KodaXToolUseBlock[],
    private readonly finalText = 'done',
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_TOOL_CALL_ID_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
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
    if (!tools.some((tool) => tool.name === 'read' || tool.name === 'script_exec')) {
      return {
        textBlocks: [{ type: 'text', text: '{"isStuck":false}' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }

    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
    }

    const nextCall = this.scriptedCalls[this.turnIndex];
    this.turnIndex += 1;
    if (nextCall) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [nextCall],
      };
    }

    return {
      textBlocks: [{ type: 'text', text: this.finalText }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function setupHostWorkspace(providerName: string, provider: ScriptedCorrelationProvider): Promise<{
  readonly home: string;
  readonly workspace: string;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-tool-call-id-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_TOOL_CALL_ID_HOST_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { home, workspace };
}

describe('createKodaXHost host_tool call correlation (FEATURE_334 D04)', () => {
  it('correlates a direct lent tool call across tool:before, tool:after, permission, and answerToolCalls while completing by callId', async () => {
    const providerName = 'tool-call-id-direct-provider';
    const provider = new ScriptedCorrelationProvider(
      providerName,
      [{
        type: 'tool_use',
        id: 'call_direct_1',
        name: 'lent_tool',
        input: { target: 'order-1' },
      }],
      'Direct lent tool finished.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];
    const auditExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.name === 'lent_tool') {
          return { decision: 'ask', reason: 'Confirm direct lent tool call.' };
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [auditExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-call-id-direct-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'lent_tool',
        description: 'Execute a business action on the host client.',
        inputSchema: {
          type: 'object',
          properties: { target: { type: 'string' } },
          required: ['target'],
        },
        sideEffect: 'non_idempotent',
      }],
    });

    const observedToolCalls: HostToolCall[] = [];
    client.answerToolCalls(async (call) => {
      observedToolCalls.push(call);
      return { content: `direct-ok:${String(call.input.target)}` };
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'accept-edits', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run direct lent_tool on order-1.',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    const observedPermissions: Array<{ readonly toolName: string; readonly toolCallId?: string }> = [];
    const answeredIds = new Set<string>();
    let runDone = false;
    const waitPromise = client.call('run.wait', { runId, timeoutMs: 20_000 }).finally(() => {
      runDone = true;
    });

    while (!runDone) {
      const { items } = await client.call('interaction.list', { sessionId: session.id });
      for (const item of items) {
        if (answeredIds.has(item.id)) continue;
        answeredIds.add(item.id);
        if (item.kind === 'permission') {
          observedPermissions.push({
            toolName: item.request.toolName,
            toolCallId: item.request.toolCallId,
          });
          await client.call('interaction.respond', {
            requestId: createRequestId(),
            interactionId: item.id,
            response: { kind: 'permission', decision: { type: 'allow_once' } },
          });
        }
      }
      if (!runDone) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    const { run } = await waitPromise;
    expect(run.outcome?.status).toBe('completed');
    expect(run.outcome?.finalText).toBe('Direct lent tool finished.');
    expect(provider.observedResults.get('call_direct_1')).toMatchObject({
      isError: false,
      text: expect.stringContaining('direct-ok:order-1'),
    });

    expect(beforeCalls).toContainEqual(expect.objectContaining({
      name: 'lent_tool',
      toolId: 'call_direct_1',
    }));
    expect(afterCalls).toContainEqual(expect.objectContaining({
      name: 'lent_tool',
      toolCallId: 'call_direct_1',
    }));
    expect(observedPermissions).toEqual([
      { toolName: 'lent_tool', toolCallId: 'call_direct_1' },
    ]);

    expect(observedToolCalls).toHaveLength(1);
    const [hostCall] = observedToolCalls;
    expect(hostCall).toMatchObject({
      kind: 'host_tool',
      leaseId: lease.id,
      sessionId: session.id,
      runId,
      tool: 'lent_tool',
      toolCallId: 'call_direct_1',
      input: { target: 'order-1' },
    });
    expect(hostCall!.callId).toBeTruthy();
    expect(hostCall!.callId).not.toBe('call_direct_1');

    const { call: recorded } = await client.call('lease.call.get', { callId: hostCall!.callId });
    expect(recorded).toMatchObject({
      callId: hostCall!.callId,
      tool: 'lent_tool',
      state: 'completed',
    });
    expect(recorded).not.toHaveProperty('toolCallId');
  }, 30_000);

  it('correlates a bridged deferred lent tool call with <outerId>:<toolName> across hooks, permission, and answerToolCalls', async () => {
    const providerName = 'tool-call-id-bridged-provider';
    const provider = new ScriptedCorrelationProvider(
      providerName,
      [{
        type: 'tool_use',
        id: 'call_bridge_1',
        name: 'tool_call',
        input: { name: 'lent_tool', input: { target: 'order-2' } },
      }],
      'Bridged lent tool finished.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];
    const auditExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.name === 'lent_tool' || ctx.name === 'tool_call') {
          return { decision: 'ask', reason: 'Confirm bridged lent tool call.' };
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [auditExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-call-id-bridged-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'lent_tool',
        description: 'Deferred business action on the host client.',
        inputSchema: {
          type: 'object',
          properties: { target: { type: 'string' } },
          required: ['target'],
        },
        sideEffect: 'non_idempotent',
        deferLoading: true,
      }],
    });

    const observedToolCalls: HostToolCall[] = [];
    client.answerToolCalls(async (call) => {
      observedToolCalls.push(call);
      return { content: `bridged-ok:${String(call.input.target)}` };
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'accept-edits', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run deferred lent_tool on order-2 via tool_call.',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    const observedPermissions: Array<{ readonly toolName: string; readonly toolCallId?: string }> = [];
    const answeredIds = new Set<string>();
    let runDone = false;
    const waitPromise = client.call('run.wait', { runId, timeoutMs: 20_000 }).finally(() => {
      runDone = true;
    });

    while (!runDone) {
      const { items } = await client.call('interaction.list', { sessionId: session.id });
      for (const item of items) {
        if (answeredIds.has(item.id)) continue;
        answeredIds.add(item.id);
        if (item.kind === 'permission') {
          observedPermissions.push({
            toolName: item.request.toolName,
            toolCallId: item.request.toolCallId,
          });
          await client.call('interaction.respond', {
            requestId: createRequestId(),
            interactionId: item.id,
            response: { kind: 'permission', decision: { type: 'allow_once' } },
          });
        }
      }
      if (!runDone) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }

    const { run } = await waitPromise;
    expect(run.outcome?.status).toBe('completed');
    expect(run.outcome?.finalText).toBe('Bridged lent tool finished.');
    expect(provider.observedResults.get('call_bridge_1')).toMatchObject({
      isError: false,
      text: expect.stringContaining('bridged-ok:order-2'),
    });

    const expectedBridgedId = 'call_bridge_1:lent_tool';
    expect(beforeCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(afterCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(beforeCalls).toContainEqual(expect.objectContaining({
      name: 'lent_tool',
      toolId: expectedBridgedId,
    }));
    expect(afterCalls).toContainEqual(expect.objectContaining({
      name: 'lent_tool',
      toolCallId: expectedBridgedId,
    }));
    expect(observedPermissions).toEqual([
      { toolName: 'lent_tool', toolCallId: expectedBridgedId },
    ]);

    expect(observedToolCalls).toHaveLength(1);
    const [hostCall] = observedToolCalls;
    expect(hostCall).toMatchObject({
      kind: 'host_tool',
      leaseId: lease.id,
      sessionId: session.id,
      runId,
      tool: 'lent_tool',
      toolCallId: expectedBridgedId,
      input: { target: 'order-2' },
    });
    expect(hostCall!.callId).toBeTruthy();
    expect(hostCall!.callId).not.toBe(expectedBridgedId);
    expect(hostCall!.callId).not.toBe('call_bridge_1');

    const { call: recorded } = await client.call('lease.call.get', { callId: hostCall!.callId });
    expect(recorded).toMatchObject({
      callId: hostCall!.callId,
      tool: 'lent_tool',
      state: 'completed',
    });
    expect(recorded).not.toHaveProperty('toolCallId');
  }, 30_000);
});
