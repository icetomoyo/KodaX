import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { createExtensionRuntime } from '../extensions/runtime.js';
import { registerTool } from '../tools/registry.js';
import { runTestLeaf } from './test-leaf.js';

function extractToolResultText(messages: readonly KodaXMessage[], toolUseId: string): string | undefined {
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'tool_result' && block.tool_use_id === toolUseId) {
        return typeof block.content === 'string'
          ? block.content
          : block.content
            .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
            .map((item) => item.text)
            .join('\n');
      }
    }
  }
  return undefined;
}

describe('direct path deferred tool loading', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('defers extension tools from turn 1, keeps tools[] byte-stable after discovery, and preserves target identity across hooks and approvals', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'kodax-direct-deferred-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const runtime = createExtensionRuntime();
    cleanups.push(() => runtime.dispose());

    const lookupHandler = vi.fn(async (input: Record<string, unknown>) => `ticket:${String(input.ticketId)}:open`);
    runtime.registerTool({
      name: 'crm_lookup_ticket',
      description: 'Look up a CRM support ticket by id.',
      input_schema: {
        type: 'object',
        properties: {
          ticketId: { type: 'string', description: 'Support ticket identifier.' },
        },
        required: ['ticketId'],
      },
      sideEffect: 'reads-network',
      deferLoading: true,
      toClassifierInput: (input) => `CrmLookup ${(input as { ticketId?: string }).ticketId ?? ''}`,
      handler: lookupHandler,
    });
    runtime.registerTool({
      name: 'crm_ping',
      description: 'Check CRM connectivity.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async () => 'pong',
    });

    const beforeHookCalls: Array<{ name: string; input: Record<string, unknown>; toolId?: string }> = [];
    const afterHookCalls: Array<{ name: string; input: Record<string, unknown>; toolCallId?: string }> = [];
    const permissionCalls: Array<{ name: string; input: Record<string, unknown> }> = [];

    runtime.registerHook('tool:before', ({ name, input, toolId }) => {
      beforeHookCalls.push({ name, input, toolId });
      return undefined;
    });
    runtime.registerHook('tool:after', ({ name, input, toolCallId }) => {
      afterHookCalls.push({ name, input, toolCallId });
      return undefined;
    });

    const seenToolSnapshots: string[] = [];
    const seenToolMenus: KodaXToolDefinition[][] = [];
    let observedSearchResult: string | undefined;
    let observedBridgeResult: string | undefined;
    let turn = 0;

    vi.stubEnv('KODAX_DIRECT_DEFERRED_KEY', 'offline');
    class ScriptedDeferredProvider extends KodaXBaseProvider {
      readonly name = 'direct-deferred-fixture';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'fixture',
        apiKeyEnv: 'KODAX_DIRECT_DEFERRED_KEY',
        supportsThinking: false,
      };

      async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
        turn += 1;
        seenToolSnapshots.push(JSON.stringify(tools));
        seenToolMenus.push(tools);

        if (turn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            stopReason: 'tool_use',
            toolBlocks: [{
              type: 'tool_use',
              id: 'search-1',
              name: 'tool_search',
              input: { query: 'select:crm_lookup_ticket' },
            }],
          };
        }
        if (turn === 2) {
          observedSearchResult = extractToolResultText(messages, 'search-1');
          return {
            textBlocks: [],
            thinkingBlocks: [],
            stopReason: 'tool_use',
            toolBlocks: [{
              type: 'tool_use',
              id: 'bridge-1',
              name: 'tool_call',
              input: { name: 'crm_lookup_ticket', input: { ticketId: 'T-42' } },
            }],
          };
        }
        observedBridgeResult = extractToolResultText(messages, 'bridge-1');
        return {
          textBlocks: [{ type: 'text', text: 'Ticket T-42 is open.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }
    cleanups.push(registerModelProvider('direct-deferred-fixture', () => new ScriptedDeferredProvider()));

    const result = await runTestLeaf({
      provider: 'direct-deferred-fixture',
      model: 'fixture',
      reasoningMode: 'quick',
      lsp: false,
      maxIter: 5,
      extensionRuntime: runtime,
      events: {
        beforeToolExecute: async (name, input) => {
          permissionCalls.push({ name, input });
          return true;
        },
      },
      context: {
        executionCwd: cwd,
        gitRoot: cwd,
        configHome: path.join(cwd, '.kodax'),
        repoIntelligenceMode: 'off',
      },
    }, 'Look up ticket T-42.');

    expect(result.success).toBe(true);
    expect(result.lastText).toBe('Ticket T-42 is open.');
    expect(seenToolSnapshots).toHaveLength(3);

    // Turn 1: deferred tool omitted, resident extension tool kept, deferred name listed in tool_search.
    const turn1Names = seenToolMenus[0]!.map((tool) => tool.name);
    expect(turn1Names).not.toContain('crm_lookup_ticket');
    expect(turn1Names).toContain('crm_ping');
    expect(turn1Names).toContain('tool_search');
    expect(turn1Names).toContain('tool_call');
    const turn1SearchDesc = seenToolMenus[0]!.find((tool) => tool.name === 'tool_search')?.description ?? '';
    expect(turn1SearchDesc).toContain(
      'Deferred tools are not in your tool list. Fetch a tool\'s schema with tool_search("select:NAME") before calling it through tool_call:\n- crm_lookup_ticket — Look up a CRM support ticket by id.',
    );
    expect(turn1SearchDesc).not.toContain('crm_ping');

    // tool_search returns full schema without leaking deferLoading, plus the tool_call cue.
    expect(observedSearchResult).toContain('<function>');
    expect(observedSearchResult).toContain('"name":"crm_lookup_ticket"');
    expect(observedSearchResult).toContain('"ticketId"');
    expect(observedSearchResult).not.toContain('deferLoading');
    expect(observedSearchResult).toContain(
      'Invoke deferred tools through tool_call({"name": "<tool>", "input": {...}}) because they are omitted from your direct tool list.',
    );

    // Bridged call executed target tool.
    expect(lookupHandler).toHaveBeenCalledTimes(1);
    expect(lookupHandler).toHaveBeenCalledWith({ ticketId: 'T-42' }, expect.anything());
    expect(observedBridgeResult).toContain('ticket:T-42:open');

    // Prompt-cache stability: tools[] is byte-for-byte identical across all 3 turns.
    expect(seenToolSnapshots[1]).toBe(seenToolSnapshots[0]);
    expect(seenToolSnapshots[2]).toBe(seenToolSnapshots[0]);

    // Hooks and approval callback see original tool name and input, never tool_call.
    expect(beforeHookCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(afterHookCalls.map((call) => call.name)).not.toContain('tool_call');
    expect(permissionCalls.map((call) => call.name)).not.toContain('tool_call');

    expect(beforeHookCalls).toContainEqual({
      name: 'crm_lookup_ticket',
      input: { ticketId: 'T-42' },
      toolId: 'bridge-1:crm_lookup_ticket',
    });
    expect(afterHookCalls).toContainEqual({
      name: 'crm_lookup_ticket',
      input: { ticketId: 'T-42' },
      toolCallId: 'bridge-1:crm_lookup_ticket',
    });
    expect(permissionCalls).toContainEqual({
      name: 'crm_lookup_ticket',
      input: { ticketId: 'T-42' },
    });
  });

  it.each(['tool_search', 'tool_call'] as const)(
    'keeps deferred tools resident when %s is excluded from the turn',
    async (excludedBridgeTool) => {
      const cwd = await mkdtemp(path.join(os.tmpdir(), 'kodax-direct-deferred-fallback-'));
      cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

      const runtime = createExtensionRuntime();
      cleanups.push(() => runtime.dispose());
      runtime.registerTool({
        name: 'crm_fallback_tool',
        description: 'Deferred tool that must fall back to resident.',
        input_schema: { type: 'object', properties: {} },
        sideEffect: 'readonly',
        deferLoading: true,
        toClassifierInput: () => '',
        handler: async () => 'ok',
      });

      let turn1Tools: KodaXToolDefinition[] = [];
      vi.stubEnv('KODAX_DIRECT_DEFERRED_KEY', 'offline');
      class FallbackProvider extends KodaXBaseProvider {
        readonly name = 'direct-deferred-fallback-fixture';
        readonly supportsThinking = false;
        protected readonly config: KodaXProviderConfig = {
          model: 'fixture',
          apiKeyEnv: 'KODAX_DIRECT_DEFERRED_KEY',
          supportsThinking: false,
        };

        async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
          turn1Tools = tools;
          return {
            textBlocks: [{ type: 'text', text: 'Done.' }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'end_turn',
          };
        }
      }
      cleanups.push(registerModelProvider('direct-deferred-fallback-fixture', () => new FallbackProvider()));

      const result = await runTestLeaf({
        provider: 'direct-deferred-fallback-fixture',
        model: 'fixture',
        reasoningMode: 'quick',
        lsp: false,
        maxIter: 2,
        extensionRuntime: runtime,
        context: {
          executionCwd: cwd,
          gitRoot: cwd,
          configHome: path.join(cwd, '.kodax'),
          repoIntelligenceMode: 'off',
          excludeTools: [excludedBridgeTool],
        },
      }, 'Check tools.');

      expect(result.success).toBe(true);
      expect(turn1Tools.map((tool) => tool.name)).toContain('crm_fallback_tool');
      const searchTool = turn1Tools.find((tool) => tool.name === 'tool_search');
      if (searchTool) {
        expect(searchTool.description).not.toContain('crm_fallback_tool');
      }
    },
  );

  it('ignores deferLoading on builtin tools', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'kodax-direct-deferred-builtin-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    cleanups.push(registerTool({
      name: 'fake_builtin_with_defer',
      description: 'Builtin tool declaring deferLoading must stay resident.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      deferLoading: true,
      toClassifierInput: () => '',
      handler: async () => 'builtin-ok',
    }, { source: { kind: 'builtin', id: 'builtin:fake_builtin_with_defer' } }));

    let turn1Tools: KodaXToolDefinition[] = [];
    vi.stubEnv('KODAX_DIRECT_DEFERRED_KEY', 'offline');
    class BuiltinProvider extends KodaXBaseProvider {
      readonly name = 'direct-deferred-builtin-fixture';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'fixture',
        apiKeyEnv: 'KODAX_DIRECT_DEFERRED_KEY',
        supportsThinking: false,
      };

      async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
        turn1Tools = tools;
        return {
          textBlocks: [{ type: 'text', text: 'Done.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }
    cleanups.push(registerModelProvider('direct-deferred-builtin-fixture', () => new BuiltinProvider()));

    const result = await runTestLeaf({
      provider: 'direct-deferred-builtin-fixture',
      model: 'fixture',
      reasoningMode: 'quick',
      lsp: false,
      maxIter: 2,
      context: {
        executionCwd: cwd,
        gitRoot: cwd,
        configHome: path.join(cwd, '.kodax'),
        repoIntelligenceMode: 'off',
      },
    }, 'Check builtin tool.');

    expect(result.success).toBe(true);
    expect(turn1Tools.map((tool) => tool.name)).toContain('fake_builtin_with_defer');
    const searchDesc = turn1Tools.find((tool) => tool.name === 'tool_search')?.description ?? '';
    expect(searchDesc).not.toContain('fake_builtin_with_defer');
  });

  it('executes a direct call to a deferred extension tool after tool_search while preserving hooks, approval, toolCallId, and byte-stable tools[]', async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'kodax-direct-deferred-call-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

    const runtime = createExtensionRuntime();
    cleanups.push(() => runtime.dispose());

    const observedHandlerToolCallIds: Array<string | undefined> = [];
    const lookupHandler = vi.fn(async (input: Record<string, unknown>, ctx: { readonly toolCallId?: string }) => {
      observedHandlerToolCallIds.push(ctx.toolCallId);
      return `direct-ticket:${String(input.ticketId)}:closed`;
    });
    runtime.registerTool({
      name: 'crm_direct_ticket',
      description: 'Fetch a CRM ticket directly after discovery.',
      input_schema: {
        type: 'object',
        properties: {
          ticketId: { type: 'string', description: 'Support ticket identifier.' },
        },
        required: ['ticketId'],
      },
      sideEffect: 'reads-network',
      deferLoading: true,
      toClassifierInput: (input) => `CrmDirect ${(input as { ticketId?: string }).ticketId ?? ''}`,
      handler: lookupHandler,
    });

    const beforeHookCalls: Array<{ name: string; input: Record<string, unknown>; toolId?: string }> = [];
    const afterHookCalls: Array<{ name: string; input: Record<string, unknown>; toolCallId?: string }> = [];
    const permissionCalls: Array<{ name: string; input: Record<string, unknown> }> = [];

    runtime.registerHook('tool:before', ({ name, input, toolId }) => {
      beforeHookCalls.push({ name, input, toolId });
      return undefined;
    });
    runtime.registerHook('tool:after', ({ name, input, toolCallId }) => {
      afterHookCalls.push({ name, input, toolCallId });
      return undefined;
    });

    const seenToolSnapshots: string[] = [];
    const seenToolMenus: KodaXToolDefinition[][] = [];
    let observedDirectResult: string | undefined;
    let turn = 0;

    vi.stubEnv('KODAX_DIRECT_DEFERRED_KEY', 'offline');
    class DirectCallProvider extends KodaXBaseProvider {
      readonly name = 'direct-deferred-direct-call-fixture';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        model: 'fixture',
        apiKeyEnv: 'KODAX_DIRECT_DEFERRED_KEY',
        supportsThinking: false,
      };

      async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
        turn += 1;
        seenToolSnapshots.push(JSON.stringify(tools));
        seenToolMenus.push(tools);

        if (turn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            stopReason: 'tool_use',
            toolBlocks: [{
              type: 'tool_use',
              id: 'search-direct-1',
              name: 'tool_search',
              input: { query: 'select:crm_direct_ticket' },
            }],
          };
        }
        if (turn === 2) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            stopReason: 'tool_use',
            toolBlocks: [{
              type: 'tool_use',
              id: 'direct-call-1',
              name: 'crm_direct_ticket',
              input: { ticketId: 'T-77' },
            }],
          };
        }
        observedDirectResult = extractToolResultText(messages, 'direct-call-1');
        return {
          textBlocks: [{ type: 'text', text: 'Ticket T-77 is closed.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      }
    }
    cleanups.push(registerModelProvider('direct-deferred-direct-call-fixture', () => new DirectCallProvider()));

    const result = await runTestLeaf({
      provider: 'direct-deferred-direct-call-fixture',
      model: 'fixture',
      reasoningMode: 'quick',
      lsp: false,
      maxIter: 5,
      extensionRuntime: runtime,
      events: {
        beforeToolExecute: async (name, input) => {
          permissionCalls.push({ name, input });
          return true;
        },
      },
      context: {
        executionCwd: cwd,
        gitRoot: cwd,
        configHome: path.join(cwd, '.kodax'),
        repoIntelligenceMode: 'off',
      },
    }, 'Look up ticket T-77.');

    expect(result.success).toBe(true);
    expect(result.lastText).toBe('Ticket T-77 is closed.');
    expect(seenToolSnapshots).toHaveLength(3);

    // Deferred tool stays omitted from tools[] on Turn 1 and all subsequent turns.
    expect(seenToolMenus[0]!.map((tool) => tool.name)).not.toContain('crm_direct_ticket');
    expect(seenToolSnapshots[1]).toBe(seenToolSnapshots[0]);
    expect(seenToolSnapshots[2]).toBe(seenToolSnapshots[0]);

    // Direct invocation executed normally with original name, input, and toolCallId.
    expect(lookupHandler).toHaveBeenCalledTimes(1);
    expect(lookupHandler).toHaveBeenCalledWith({ ticketId: 'T-77' }, expect.anything());
    expect(observedHandlerToolCallIds).toEqual(['direct-call-1']);
    expect(observedDirectResult).toContain('direct-ticket:T-77:closed');

    expect(beforeHookCalls).toContainEqual({
      name: 'crm_direct_ticket',
      input: { ticketId: 'T-77' },
      toolId: 'direct-call-1',
    });
    expect(afterHookCalls).toContainEqual({
      name: 'crm_direct_ticket',
      input: { ticketId: 'T-77' },
      toolCallId: 'direct-call-1',
    });
    expect(permissionCalls).toContainEqual({
      name: 'crm_direct_ticket',
      input: { ticketId: 'T-77' },
    });
  });
});
