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
  type KodaXToolDefinition,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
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

class ScriptedDeferredProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  readonly seenToolSnapshots: string[] = [];
  readonly seenToolMenus: KodaXToolDefinition[][] = [];
  readonly seenSystems: string[] = [];
  readonly seenMessages: KodaXMessage[][] = [];
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly scriptedCalls: readonly (KodaXToolUseBlock | readonly KodaXToolUseBlock[])[],
    private readonly finalText = 'done',
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_DEFERRED_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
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

    this.seenToolSnapshots.push(JSON.stringify(tools));
    this.seenToolMenus.push(tools);
    this.seenSystems.push(system);
    this.seenMessages.push(messages);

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
        toolBlocks: Array.isArray(nextCall) ? [...nextCall] : [nextCall],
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

async function setupHostWorkspace(providerName: string, provider: ScriptedDeferredProvider): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-deferred-tools-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_DEFERRED_HOST_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { root, home, workspace };
}

describe('createKodaXHost deferred tool loading on managed AMA path (FEATURE_334 D02)', () => {
  it('defers extension tools from turn 1, keeps tools[] byte-stable after discovery, and preserves target identity across hooks and permission approval', async () => {
    const providerName = 'managed-deferred-lifecycle-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'search-1',
          name: 'tool_search',
          input: { query: 'select:crm_archive_ticket' },
        },
        {
          type: 'tool_use',
          id: 'bridge-1',
          name: 'tool_call',
          input: {
            name: 'crm_archive_ticket',
            input: {
              ticketId: 'T-42',
              reason: 'duplicate',
              description: 'Archive ticket T-42 as duplicate',
            },
          },
        },
      ],
      'Ticket T-42 archived.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const archiveHandler = vi.fn(async (input: Record<string, unknown>) => (
      `archived:${String(input.ticketId)}:${String(input.reason)}`
    ));
    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];

    const crmExtension = (api: KodaXExtensionAPI) => {
      api.registerTool({
        name: 'crm_archive_ticket',
        description: 'Archive a CRM support ticket permanently.',
        input_schema: {
          type: 'object',
          properties: {
            ticketId: { type: 'string', description: 'Support ticket identifier.' },
            reason: { type: 'string', enum: ['duplicate', 'resolved'], description: 'Archival reason.' },
            description: { type: 'string', description: 'Summary of the archival action.' },
          },
          required: ['ticketId', 'reason', 'description'],
        },
        sideEffect: 'mutates-state',
        deferLoading: true,
        toClassifierInput: (input) => `CrmArchive ${String((input as Record<string, unknown>).ticketId ?? '')}`,
        handler: archiveHandler,
      });
      api.registerTool({
        name: 'crm_ping',
        description: 'Check CRM connectivity.',
        input_schema: { type: 'object', properties: {} },
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        handler: async () => 'pong',
      });
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.name === 'crm_archive_ticket' || ctx.name === 'tool_call') {
          return { decision: 'ask', reason: 'Confirm archiving CRM ticket.' };
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [crmExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'deferred-tools-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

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
      text: 'Archive ticket T-42 as duplicate.',
    });
    const runId = input.runId!;

    const observedPermissions: Array<{
      readonly id: string;
      readonly toolName: string;
      readonly toolCallId?: string;
      readonly inputPreview?: string;
    }> = [];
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
            id: item.id,
            toolName: item.request.toolName,
            toolCallId: item.request.toolCallId,
            inputPreview: item.request.inputPreview,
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
    expect(run.outcome?.finalText).toBe('Ticket T-42 archived.');
    expect(provider.seenToolSnapshots).toHaveLength(3);

    // Turn 1: deferred tool omitted from tools[], resident extension tool kept, deferred name advertised in tool_search.
    const turn1Tools = provider.seenToolMenus[0]!;
    const turn1Names = turn1Tools.map((tool) => tool.name);
    expect(turn1Names).not.toContain('crm_archive_ticket');
    expect(turn1Names).toContain('crm_ping');
    expect(turn1Names).toContain('tool_search');
    expect(turn1Names).toContain('tool_call');
    const turn1SearchDesc = turn1Tools.find((tool) => tool.name === 'tool_search')?.description ?? '';
    expect(turn1SearchDesc).toContain(
      'Deferred tools are not in your tool list. Fetch a tool\'s schema with tool_search("select:NAME") before calling it through tool_call:\n- crm_archive_ticket — Archive a CRM support ticket permanently.',
    );
    expect(turn1SearchDesc).not.toContain('crm_ping');

    // tool_search("select:NAME") returned the full un-compacted schema without leaking deferLoading.
    const searchResult = provider.observedResults.get('search-1');
    expect(searchResult?.isError).toBe(false);
    expect(searchResult?.text).toContain('<function>');
    expect(searchResult?.text).toContain('"name":"crm_archive_ticket"');
    expect(searchResult?.text).toContain('"parameters":');
    expect(searchResult?.text).toContain('"ticketId"');
    expect(searchResult?.text).toContain('"duplicate"');
    expect(searchResult?.text).not.toContain('current tool contracts');
    expect(searchResult?.text).not.toContain('deferLoading');
    expect(searchResult?.text).toContain(
      'Invoke deferred tools through tool_call({"name": "<tool>", "input": {...}}) because they are omitted from your direct tool list.',
    );

    // Bridged call executed the deferred tool with original arguments.
    expect(archiveHandler).toHaveBeenCalledTimes(1);
    expect(archiveHandler).toHaveBeenCalledWith(
      { ticketId: 'T-42', reason: 'duplicate', description: 'Archive ticket T-42 as duplicate' },
      expect.anything(),
    );
    const bridgeResult = provider.observedResults.get('bridge-1');
    expect(bridgeResult?.isError).toBe(false);
    expect(bridgeResult?.text).toContain('archived:T-42:duplicate');

    // Prompt-cache stability: tools[] is byte-for-byte identical across all 3 turns.
    expect(provider.seenToolSnapshots[1]).toBe(provider.seenToolSnapshots[0]);
    expect(provider.seenToolSnapshots[2]).toBe(provider.seenToolSnapshots[0]);

    // Permission approval saw the original tool name, input, and bridged toolCallId once (no outer tool_call double-approval).
    expect(observedPermissions).toHaveLength(1);
    expect(observedPermissions[0]).toMatchObject({
      toolName: 'crm_archive_ticket',
      toolCallId: 'bridge-1:crm_archive_ticket',
    });
    expect(observedPermissions[0]?.inputPreview).toContain('T-42');

    // Hooks saw the original tool name and input, never outer tool_call.
    expect(beforeCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(afterCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(beforeCalls).toContainEqual(expect.objectContaining({
      name: 'crm_archive_ticket',
      input: { ticketId: 'T-42', reason: 'duplicate', description: 'Archive ticket T-42 as duplicate' },
      toolId: 'bridge-1:crm_archive_ticket',
    }));
    expect(afterCalls).toContainEqual(expect.objectContaining({
      name: 'crm_archive_ticket',
      input: { ticketId: 'T-42', reason: 'duplicate', description: 'Archive ticket T-42 as duplicate' },
      toolCallId: 'bridge-1:crm_archive_ticket',
    }));
  }, 30_000);

  it.each(['tool_search', 'tool_call'] as const)(
    'keeps deferLoading extension tools resident when %s is excluded from the session policy',
    async (excludedBridgeTool) => {
      const providerName = `managed-deferred-fallback-${excludedBridgeTool}`;
      const provider = new ScriptedDeferredProvider(providerName, []);
      const { home, workspace } = await setupHostWorkspace(providerName, provider);

      const fallbackExtension = (api: KodaXExtensionAPI) => {
        api.registerTool({
          name: 'crm_fallback_tool',
          description: 'Deferred extension tool that must stay resident without both bridge tools.',
          input_schema: { type: 'object', properties: {} },
          sideEffect: 'readonly',
          deferLoading: true,
          toClassifierInput: () => '',
          handler: async () => 'ok',
        });
      };

      const host = await createKodaXHost({
        home,
        defaultProvider: providerName,
        extensions: [fallbackExtension],
      });
      cleanup.push(() => host.close());
      const client = await host.connect({ client: { name: 'deferred-fallback-e2e', version: '1.0.0' } });
      cleanup.push(() => client.close());

      const keptBridgeTool = excludedBridgeTool === 'tool_search' ? 'tool_call' : 'tool_search';
      const { session } = await client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: workspace,
        policy: { tools: ['read', 'crm_fallback_tool', keptBridgeTool] },
      });
      await client.call('session.settings.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
      });

      const { input } = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: 'Inspect available tools.',
      });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
      expect(run.outcome?.status).toBe('completed');
      expect(provider.seenToolMenus).toHaveLength(1);

      const turn1Tools = provider.seenToolMenus[0]!;
      expect(turn1Tools.map((tool) => tool.name)).toContain('crm_fallback_tool');
      expect(turn1Tools.map((tool) => tool.name)).not.toContain(excludedBridgeTool);
      const searchTool = turn1Tools.find((tool) => tool.name === 'tool_search');
      if (searchTool) {
        expect(searchTool.description).not.toContain('crm_fallback_tool');
        expect(searchTool.description).not.toContain('Deferred tools are not in your tool list');
      }
    },
    30_000,
  );

  it('executes a direct call to a deferred extension tool after tool_search with hooks, permission approval, toolCallId, and byte-stable tools[]', async () => {
    const providerName = 'managed-deferred-direct-ext-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'search-direct-ext-1',
          name: 'tool_search',
          input: { query: 'select:crm_archive_direct' },
        },
        {
          type: 'tool_use',
          id: 'direct-ext-1',
          name: 'crm_archive_direct',
          input: {
            ticketId: 'T-88',
            reason: 'resolved',
            description: 'Archive ticket T-88 directly',
          },
        },
      ],
      'Ticket T-88 archived directly.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const archiveHandler = vi.fn(async (input: Record<string, unknown>) => (
      `archived-direct:${String(input.ticketId)}:${String(input.reason)}`
    ));
    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];

    const crmExtension = (api: KodaXExtensionAPI) => {
      api.registerTool({
        name: 'crm_archive_direct',
        description: 'Archive a CRM ticket directly.',
        input_schema: {
          type: 'object',
          properties: {
            ticketId: { type: 'string' },
            reason: { type: 'string', enum: ['duplicate', 'resolved'] },
            description: { type: 'string' },
          },
          required: ['ticketId', 'reason', 'description'],
        },
        sideEffect: 'mutates-state',
        deferLoading: true,
        toClassifierInput: (input) => `CrmArchiveDirect ${String((input as Record<string, unknown>).ticketId ?? '')}`,
        handler: archiveHandler,
      });
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.name === 'crm_archive_direct') {
          return { decision: 'ask', reason: 'Confirm direct archival.' };
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [crmExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'deferred-direct-ext-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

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
      text: 'Archive ticket T-88 directly.',
    });
    const runId = input.runId!;

    const observedPermissions: Array<{
      readonly toolName: string;
      readonly toolCallId?: string;
      readonly inputPreview?: string;
    }> = [];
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
            inputPreview: item.request.inputPreview,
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
    expect(run.outcome?.finalText).toBe('Ticket T-88 archived directly.');
    expect(provider.seenToolSnapshots).toHaveLength(3);

    expect(provider.seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('crm_archive_direct');
    expect(provider.seenToolSnapshots[1]).toBe(provider.seenToolSnapshots[0]);
    expect(provider.seenToolSnapshots[2]).toBe(provider.seenToolSnapshots[0]);

    expect(archiveHandler).toHaveBeenCalledTimes(1);
    expect(provider.observedResults.get('direct-ext-1')).toMatchObject({
      isError: false,
      text: expect.stringContaining('archived-direct:T-88:resolved'),
    });

    expect(observedPermissions).toHaveLength(1);
    expect(observedPermissions[0]).toMatchObject({
      toolName: 'crm_archive_direct',
      toolCallId: 'direct-ext-1',
    });
    expect(observedPermissions[0]?.inputPreview).toContain('T-88');

    expect(beforeCalls).toContainEqual(expect.objectContaining({
      name: 'crm_archive_direct',
      input: { ticketId: 'T-88', reason: 'resolved', description: 'Archive ticket T-88 directly' },
      toolId: 'direct-ext-1',
    }));
    expect(afterCalls).toContainEqual(expect.objectContaining({
      name: 'crm_archive_direct',
      input: { ticketId: 'T-88', reason: 'resolved', description: 'Archive ticket T-88 directly' },
      toolCallId: 'direct-ext-1',
    }));
  }, 30_000);

  it('executes a direct call to a deferred lent host_tool after tool_search with hooks, permission approval, toolCallId, and byte-stable tools[]', async () => {
    const providerName = 'managed-deferred-direct-lent-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'search-direct-lent-1',
          name: 'tool_search',
          input: { query: 'select:billing_direct_refund' },
        },
        {
          type: 'tool_use',
          id: 'direct-lent-1',
          name: 'billing_direct_refund',
          input: { chargeId: 'ch_88', amountCents: 2500 },
        },
      ],
      'Direct lent refund completed.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];
    const observerExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.name === 'billing_direct_refund') {
          return { decision: 'ask', reason: 'Confirm direct lent refund.' };
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [observerExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'deferred-direct-lent-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'billing_direct_refund',
          description: 'Refund a charge directly after discovery.',
          inputSchema: {
            type: 'object',
            properties: {
              chargeId: { type: 'string' },
              amountCents: { type: 'integer' },
            },
            required: ['chargeId', 'amountCents'],
          },
          sideEffect: 'non_idempotent',
          deferLoading: true,
        },
      ],
    });

    const observedLentCalls: Array<{
      readonly tool: string;
      readonly toolCallId?: string;
      readonly input: Record<string, unknown>;
    }> = [];
    client.answerToolCalls(async (call) => {
      observedLentCalls.push({ tool: call.tool, toolCallId: call.toolCallId, input: call.input });
      return { content: `refunded-direct:${String(call.input.chargeId)}:${String(call.input.amountCents)}` };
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
      text: 'Refund ch_88 directly.',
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
    expect(run.outcome?.finalText).toBe('Direct lent refund completed.');
    expect(provider.seenToolSnapshots).toHaveLength(3);

    expect(provider.seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('billing_direct_refund');
    expect(provider.seenToolSnapshots[1]).toBe(provider.seenToolSnapshots[0]);
    expect(provider.seenToolSnapshots[2]).toBe(provider.seenToolSnapshots[0]);

    expect(observedLentCalls).toEqual([{
      tool: 'billing_direct_refund',
      toolCallId: 'direct-lent-1',
      input: { chargeId: 'ch_88', amountCents: 2500 },
    }]);
    expect(provider.observedResults.get('direct-lent-1')).toMatchObject({
      isError: false,
      text: expect.stringContaining('refunded-direct:ch_88:2500'),
    });

    expect(observedPermissions).toEqual([{
      toolName: 'billing_direct_refund',
      toolCallId: 'direct-lent-1',
    }]);
    expect(beforeCalls).toContainEqual(expect.objectContaining({
      name: 'billing_direct_refund',
      input: { chargeId: 'ch_88', amountCents: 2500 },
      toolId: 'direct-lent-1',
    }));
    expect(afterCalls).toContainEqual(expect.objectContaining({
      name: 'billing_direct_refund',
      input: { chargeId: 'ch_88', amountCents: 2500 },
      toolCallId: 'direct-lent-1',
    }));
  }, 30_000);

  it('honors endRun and toolCallId when a deferred lent host_tool is called directly after tool_search', async () => {
    const providerName = 'managed-deferred-direct-lent-end-run-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'search-direct-end-1',
          name: 'tool_search',
          input: { query: 'select:lent_direct_quiet' },
        },
        {
          type: 'tool_use',
          id: 'direct-end-1',
          name: 'lent_direct_quiet',
          input: {},
        },
      ],
      'Should never reach turn 3.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'deferred-direct-end-run-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lent_direct_quiet',
          description: 'End the run quietly via direct call.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
          deferLoading: true,
        },
      ],
    });
    const observedCallIds: Array<string | undefined> = [];
    client.answerToolCalls(async (call) => {
      observedCallIds.push(call.toolCallId);
      return { content: 'Marked quiet directly.', endRun: { reason: 'quiet-direct' } };
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Mark quiet directly.',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome).toMatchObject({ status: 'completed', signal: 'complete', signalReason: 'quiet-direct' });
    expect(observedCallIds).toEqual(['direct-end-1']);
    expect(provider.seenToolSnapshots).toHaveLength(2);
    expect(provider.seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('lent_direct_quiet');
    expect(provider.seenToolSnapshots[1]).toBe(provider.seenToolSnapshots[0]);
  }, 30_000);
});

describe('createKodaXHost lent tool deferral, Host directory removal, and Script exclusion (FEATURE_334 D03)', () => {
  it('defers lent host_tools, removes the Host directory section, and omits mcp_* tools for lent-only runs', async () => {
    const providerName = 'lent-deferred-lifecycle-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'search-lent-1',
          name: 'tool_search',
          input: { query: 'select:billing_refund_charge' },
        },
        {
          type: 'tool_use',
          id: 'bridge-lent-1',
          name: 'tool_call',
          input: {
            name: 'billing_refund_charge',
            input: { chargeId: 'ch_99', amountCents: 1500 },
          },
        },
      ],
      'Refunded charge ch_99.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'lent-deferred-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'billing_refund_charge',
          description: 'Refund a customer charge permanently.',
          inputSchema: {
            type: 'object',
            properties: {
              chargeId: { type: 'string', description: 'Charge identifier.' },
              amountCents: { type: 'integer', description: 'Amount in cents.' },
            },
            required: ['chargeId', 'amountCents'],
          },
          sideEffect: 'non_idempotent',
          deferLoading: true,
        },
        {
          name: 'billing_status',
          description: 'Read current billing service status.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
        },
      ],
    });
    expect(lease.kind === 'host_tool' && lease.tools).toMatchObject([
      { name: 'billing_refund_charge', deferLoading: true },
      { name: 'billing_status' },
    ]);
    expect(lease.kind === 'host_tool' && lease.tools[1]).not.toHaveProperty('deferLoading');

    const observedLentCalls: Array<{ readonly tool: string; readonly input: Record<string, unknown> }> = [];
    client.answerToolCalls(async (call) => {
      observedLentCalls.push({ tool: call.tool, input: call.input });
      return { content: `refunded:${String(call.input.chargeId)}:${String(call.input.amountCents)}` };
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Refund charge ch_99 for 1500 cents.',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(run.outcome?.finalText).toBe('Refunded charge ch_99.');
    expect(provider.seenToolSnapshots).toHaveLength(3);

    // Turn 1: deferred lent tool omitted from tools[], resident lent tool kept,
    // lent-only runs do not expose mcp_* tools, and deferred name is advertised on tool_search.
    const turn1Tools = provider.seenToolMenus[0]!;
    const turn1Names = turn1Tools.map((tool) => tool.name);
    expect(turn1Names).not.toContain('billing_refund_charge');
    expect(turn1Names).toContain('billing_status');
    expect(turn1Names).not.toContain('mcp_search');
    expect(turn1Names).not.toContain('mcp_call');
    expect(turn1Names).not.toContain('mcp_describe');
    expect(turn1Names).not.toContain('mcp_read_resource');
    expect(turn1Names).not.toContain('mcp_get_prompt');
    const turn1SearchDesc = turn1Tools.find((tool) => tool.name === 'tool_search')?.description ?? '';
    expect(turn1SearchDesc).toContain(
      'Deferred tools are not in your tool list. Fetch a tool\'s schema with tool_search("select:NAME") before calling it through tool_call:\n- billing_refund_charge — Refund a customer charge permanently.',
    );
    expect(turn1SearchDesc).not.toContain('billing_status');

    // System prompt and runtime context do NOT contain the deleted Host directory section.
    const turn1PromptSurface = `${provider.seenSystems[0] ?? ''}\n${JSON.stringify(provider.seenMessages[0] ?? [])}`;
    expect(turn1PromptSurface).not.toContain('Host Capability Provider');
    expect(turn1PromptSurface).not.toContain('mcp_search (server "host")');

    // tool_search("select:NAME") returns the lent tool's full schema without leaking deferLoading.
    const searchResult = provider.observedResults.get('search-lent-1');
    expect(searchResult?.isError).toBe(false);
    expect(searchResult?.text).toContain('"name":"billing_refund_charge"');
    expect(searchResult?.text).toContain('"chargeId"');
    expect(searchResult?.text).toContain('"amountCents"');
    expect(searchResult?.text).not.toContain('deferLoading');
    expect(searchResult?.text).toContain(
      'Invoke deferred tools through tool_call({"name": "<tool>", "input": {...}}) because they are omitted from your direct tool list.',
    );

    // Bridged tool_call invoked the lent tool with original args.
    expect(observedLentCalls).toEqual([
      { tool: 'billing_refund_charge', input: { chargeId: 'ch_99', amountCents: 1500 } },
    ]);
    const bridgeResult = provider.observedResults.get('bridge-lent-1');
    expect(bridgeResult?.isError).toBe(false);
    expect(bridgeResult?.text).toContain('refunded:ch_99:1500');

    // tools[] remains byte-identical across all turns.
    expect(provider.seenToolSnapshots[1]).toBe(provider.seenToolSnapshots[0]);
    expect(provider.seenToolSnapshots[2]).toBe(provider.seenToolSnapshots[0]);
  }, 30_000);

  it('honors endRun when a deferred lent host_tool is called through tool_call', async () => {
    const providerName = 'lent-deferred-end-run-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'bridge-end-1',
          name: 'tool_call',
          input: { name: 'lent_deferred_quiet', input: {} },
        },
      ],
      'Should never reach a second model turn.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'lent-end-run-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lent_deferred_quiet',
          description: 'Finish the run quietly.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
          deferLoading: true,
        },
      ],
    });
    client.answerToolCalls(async () => ({ content: 'Marked quiet.', endRun: { reason: 'quiet' } }));

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Mark the duty quiet.',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome).toMatchObject({ status: 'completed', signal: 'complete', signalReason: 'quiet' });
    expect(provider.seenToolMenus).toHaveLength(1);
    expect(provider.seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('lent_deferred_quiet');
  }, 30_000);

  it('honors handoff when a deferred lent host_tool is called through tool_call', async () => {
    const providerName = 'lent-deferred-handoff-provider';
    const provider = new ScriptedDeferredProvider(
      providerName,
      [
        {
          type: 'tool_use',
          id: 'bridge-handoff-1',
          name: 'tool_call',
          input: { name: 'lent_deferred_handoff', input: { ticket: 'T-7' } },
        },
      ],
      'Resumed after deferred handoff.',
    );

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'lent-handoff-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lent_deferred_handoff',
          description: 'Ask a human to approve a transfer.',
          inputSchema: {
            type: 'object',
            properties: { ticket: { type: 'string' } },
          },
          sideEffect: 'none',
          deferLoading: true,
        },
      ],
    });
    client.answerToolCalls(async () => ({
      content: 'Needs human approval.',
      handoff: { reason: 'Approve deferred transfer' },
    }));

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Transfer ticket T-7.',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    const waiting = await vi.waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      if (run.waiting?.kind !== 'handoff') throw new Error('not waiting yet');
      return run.waiting;
    }, { timeout: 10_000, interval: 25 });
    expect(waiting.reason).toBe('Approve deferred transfer');

    const { items } = await client.call('interaction.list', { sessionId: session.id });
    expect(items).toHaveLength(1);
    await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: items[0]!.id,
      response: { kind: 'handoff', status: 'completed' },
    });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 20_000 });
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: 'Resumed after deferred handoff.' });
    expect(provider.seenToolMenus).toHaveLength(2);
    expect(provider.seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('lent_deferred_handoff');
  }, 30_000);

  it.each(['script'] as const)(
    'excludes deferred extension and lent tools from script_exec leaves in %s while keeping them callable via top-level tool_call',
    async (toolMode) => {
      const providerName = `script-deferred-exclusion-${toolMode}`;
      const provider = new ScriptedDeferredProvider(
        providerName,
        [
          [
            {
              type: 'tool_use',
              id: 'call-ext-1',
              name: 'tool_call',
              input: { name: 'ext_deferred_action', input: { label: 'alpha' } },
            },
            {
              type: 'tool_use',
              id: 'call-lent-1',
              name: 'tool_call',
              input: { name: 'lent_deferred_action', input: { label: 'beta' } },
            },
          ],
        ],
        'Script deferred calls done.',
      );

      const { home, workspace } = await setupHostWorkspace(providerName, provider);
      const extDeferredHandler = vi.fn(async (input: Record<string, unknown>) => `ext:${String(input.label)}`);
      const extExtension = (api: KodaXExtensionAPI) => {
        api.registerTool({
          name: 'ext_deferred_action',
          description: 'Deferred extension action.',
          input_schema: {
            type: 'object',
            properties: { label: { type: 'string' } },
            required: ['label'],
          },
          sideEffect: 'readonly',
          deferLoading: true,
          toClassifierInput: () => '',
          handler: extDeferredHandler,
        });
        api.registerTool({
          name: 'ext_resident_action',
          description: 'Resident extension action.',
          input_schema: { type: 'object', properties: {} },
          sideEffect: 'readonly',
          toClassifierInput: () => '',
          handler: async () => 'resident-ext',
        });
      };

      const host = await createKodaXHost({
        home,
        defaultProvider: providerName,
        extensions: [extExtension],
      });
      cleanup.push(() => host.close());
      const client = await host.connect({ client: { name: 'script-deferred-e2e', version: '1.0.0' } });
      cleanup.push(() => client.close());

      const { lease } = await client.call('lease.register', {
        requestId: createRequestId(),
        kind: 'host_tool',
        tools: [
          {
            name: 'lent_deferred_action',
            description: 'Deferred lent action.',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string' } },
              required: ['label'],
            },
            sideEffect: 'none',
            deferLoading: true,
          },
          {
            name: 'lent_resident_action',
            description: 'Resident lent action.',
            inputSchema: { type: 'object', properties: {} },
            sideEffect: 'none',
          },
        ],
      });
      const lentHandler = vi.fn(async (call: { readonly input: Record<string, unknown> }) => ({
        content: `lent:${String(call.input.label)}`,
      }));
      client.answerToolCalls(lentHandler);

      const { session } = await client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: workspace,
      });
      await client.call('session.settings.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        patch: {
          permissionMode: 'full-access',
          provider: providerName,
          model: providerName,
          toolMode,
        },
      });

      const { input } = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: 'Call the deferred tools.',
        leases: { hostTools: lease.id },
      });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
      expect(run.outcome?.status).toBe('completed');
      expect(run.outcome?.finalText).toBe('Script deferred calls done.');

      const turn1Tools = provider.seenToolMenus[0]!;
      const turn1Names = turn1Tools.map((tool) => tool.name);
      expect(turn1Names).not.toContain('ext_deferred_action');
      expect(turn1Names).not.toContain('lent_deferred_action');

      const scriptEntry = turn1Tools.find((tool) => tool.name === 'script_exec');
      expect(scriptEntry).toBeDefined();
      expect(scriptEntry!.description).toContain('ext_resident_action');
      expect(scriptEntry!.description).toContain('lent_resident_action');
      expect(scriptEntry!.description).not.toContain('ext_deferred_action');
      expect(scriptEntry!.description).not.toContain('lent_deferred_action');

      const searchDesc = turn1Tools.find((tool) => tool.name === 'tool_search')?.description ?? '';
      expect(searchDesc).toContain('ext_deferred_action');
      expect(searchDesc).toContain('lent_deferred_action');

      expect(extDeferredHandler).toHaveBeenCalledTimes(1);
      expect(lentHandler).toHaveBeenCalledTimes(1);
      expect(provider.observedResults.get('call-ext-1')).toMatchObject({ isError: false, text: expect.stringContaining('ext:alpha') });
      expect(provider.observedResults.get('call-lent-1')).toMatchObject({ isError: false, text: expect.stringContaining('lent:beta') });
    },
    30_000,
  );
});

describe('createKodaXHost conditional kodax_manual guide section (FEATURE_334 D05)', () => {
  it('omits the manual guide section from system prompt and messages when policy.tools excludes kodax_manual', async () => {
    const providerName = 'manual-excluded-policy-provider';
    const provider = new ScriptedDeferredProvider(providerName, [], 'No manual needed.');
    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'manual-excluded-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { tools: ['read', 'grep'] },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Reply briefly.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');

    expect(provider.seenToolMenus).toHaveLength(1);
    const toolNames = provider.seenToolMenus[0]!.map((tool) => tool.name);
    expect(toolNames).not.toContain('kodax_manual');

    const system = provider.seenSystems[0]!;
    const serializedMessages = JSON.stringify(provider.seenMessages[0]!);
    expect(system).not.toContain('kodax_manual');
    expect(system).not.toContain('version-bound first source');
    expect(system).not.toContain('KodaX self-knowledge');
    expect(serializedMessages).not.toContain('kodax_manual');
    expect(serializedMessages).not.toContain('KodaX self-knowledge');
  }, 30_000);

  it.each([
    ['default session', undefined],
    ['explicit policy including kodax_manual', { tools: ['read', 'kodax_manual'] }],
  ] as const)('includes the manual guide section when kodax_manual is available (%s)', async (_label, policy) => {
    const providerName = policy === undefined
      ? 'manual-default-provider'
      : 'manual-explicit-policy-provider';
    const provider = new ScriptedDeferredProvider(providerName, [], 'Manual available.');
    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'manual-present-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      ...(policy === undefined ? {} : { policy: { tools: [...policy.tools] } }),
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Reply briefly.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
    expect(run.outcome?.status).toBe('completed');

    expect(provider.seenToolMenus).toHaveLength(1);
    const toolNames = provider.seenToolMenus[0]!.map((tool) => tool.name);
    expect(toolNames).toContain('kodax_manual');

    const system = provider.seenSystems[0]!;
    expect(system).toContain('kodax_manual');
    expect(system).toContain('version-bound first source');
  }, 30_000);
});
