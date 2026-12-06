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
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly scriptedCalls: readonly KodaXToolUseBlock[],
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
    if (!tools.some((tool) => tool.name === 'read')) {
      return {
        textBlocks: [{ type: 'text', text: '{"isStuck":false}' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }

    this.seenToolSnapshots.push(JSON.stringify(tools));
    this.seenToolMenus.push(tools);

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
        toClassifierInput: (input) => `CrmArchive ${String(input.ticketId ?? '')}`,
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
      patch: { permissionMode: 'accept-edits', provider: providerName, model: providerName },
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
      'Deferred tools are not in your tool list. Get one\'s contract with tool_search("select:NAME"), then call it through tool_call: crm_archive_ticket',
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
        patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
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
});
