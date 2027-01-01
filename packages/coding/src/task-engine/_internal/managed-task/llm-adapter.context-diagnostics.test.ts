import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type {
  KodaXMessage,
  KodaXProviderCapabilityProfile,
  KodaXProviderConfig,
  KodaXProviderStreamOptions,
  KodaXReasoningRequest,
  KodaXStreamResult,
  KodaXToolDefinition,
} from '@kodax-ai/llm';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
} from '@kodax-ai/llm';
import {
  addKodaXDiagnosticSink,
  type Agent,
  type KodaXDiagnostic,
} from '@kodax-ai/agent';

import type { RuntimeContextBudgetSnapshot } from '../../../agent-runtime/context-budget.js';
import type { KodaXPromptCacheDiagnosticEvent } from '../../../types.js';
import { buildRunnerLlmAdapter } from './llm-adapter.js';
import {
  cleanupUserInputDegradationCache,
  createUserInputDegradationCache,
} from '../../../capacity-recovery.js';

const PROVIDER_NAME = 'managed-diagnostic-fail-open';
const PROVIDER_KEY_ENV = 'MANAGED_DIAGNOSTIC_FAIL_OPEN_KEY';

class ManagedDiagnosticFailOpenProvider extends KodaXBaseProvider {
  static calls = 0;

  readonly name = PROVIDER_NAME;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: PROVIDER_KEY_ENV,
    model: 'diagnostic-model',
    supportsThinking: false,
    contextWindow: 32_000,
    maxOutputTokens: 1_000,
  };

  override getEffectiveContextWindow(): number {
    throw new Error('diagnostic context-window lookup failed');
  }

  async stream(
    _messages: KodaXMessage[],
    _tools: KodaXToolDefinition[],
    _system: string,
    _reasoning?: boolean | KodaXReasoningRequest,
  ): Promise<KodaXStreamResult> {
    ManagedDiagnosticFailOpenProvider.calls += 1;
    return {
      textBlocks: [{ type: 'text', text: 'provider still ran' }],
      toolBlocks: [],
      thinkingBlocks: [],
      usage: {
        inputTokens: 10,
        outputTokens: 2,
        totalTokens: 12,
      },
    };
  }
}

class PagingEphemeralProvider extends KodaXBaseProvider {
  readonly name = 'managed-diagnostic-paging-ephemeral';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: PROVIDER_KEY_ENV,
    model: 'paging-ephemeral-model',
    supportsThinking: false,
    contextWindow: 12_000,
    maxOutputTokens: 512,
  };
  readonly observedMessages: KodaXMessage[][] = [];

  override supportsEphemeralSuffix(): boolean {
    return true;
  }

  override supportsEphemeralMedia(): boolean {
    return true;
  }

  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
    if (tools.length === 0) {
      return {
        textBlocks: [{ type: 'text', text: '["LINE_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ"]' }],
        toolBlocks: [],
        thinkingBlocks: [],
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      };
    }
    this.observedMessages.push(structuredClone(messages));
    return {
      textBlocks: [{ type: 'text', text: 'ok' }],
      toolBlocks: [],
      thinkingBlocks: [],
      usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
    };
  }
}

describe('managed LLM adapter context diagnostics', () => {
  beforeEach(() => {
    ManagedDiagnosticFailOpenProvider.calls = 0;
    process.env[PROVIDER_KEY_ENV] = 'test-key';
    registerModelProvider(PROVIDER_NAME, () => new ManagedDiagnosticFailOpenProvider());
  });

  afterEach(() => {
    clearRuntimeModelProviders();
    delete process.env[PROVIDER_KEY_ENV];
  });

  it('keeps the provider call fail-open when budget snapshot construction throws', async () => {
    const budgets: RuntimeContextBudgetSnapshot[] = [];
    const adapter = buildRunnerLlmAdapter({
      provider: PROVIDER_NAME,
      model: 'diagnostic-model',
      effort: 'none',
      context: { contextDiagnostics: true },
      events: {
        onContextBudgetSnapshot: (event) => budgets.push(event),
      },
    });
    const agent: Agent = {
      name: 'worker',
      instructions: 'work',
      tools: [],
      reasoning: { default: 'none', max: 'none' },
    };

    await expect(adapter([
      { role: 'system', content: 'stable rules' },
      { role: 'user', content: 'task' },
    ], agent)).resolves.toMatchObject({ text: 'provider still ran' });

    expect(ManagedDiagnosticFailOpenProvider.calls).toBe(1);
    expect(budgets).toEqual([]);
  });

  it('accounts for projected runEphemeralBlocks in budget snapshots, prompt-cache diagnostics, and payloadBytes without double-counting ACP fallback or dropped anchors', async () => {
    const HTTP_PROVIDER = 'managed-diagnostic-http-ephemeral';
    const CLI_PROVIDER = 'managed-diagnostic-cli-ephemeral';

    class DiagnosticEphemeralProvider extends KodaXBaseProvider {
      readonly name: string;
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig;
      private readonly cliBridge: boolean;
      readonly observed: Array<{
        messages: KodaXMessage[];
        ephemeralSuffix?: string;
      }> = [];

      constructor(name: string, cliBridge: boolean) {
        super();
        this.name = name;
        this.cliBridge = cliBridge;
        this.config = {
          apiKeyEnv: PROVIDER_KEY_ENV,
          model: `${name}-model`,
          supportsThinking: false,
          contextWindow: 64_000,
          maxOutputTokens: 1_000,
        };
      }

      override supportsEphemeralSuffix(): boolean {
        return true;
      }

      override supportsEphemeralMedia(): boolean {
        return !this.cliBridge;
      }

      override getCapabilityProfile(): KodaXProviderCapabilityProfile {
        return this.cliBridge
          ? {
              transport: 'cli-bridge',
              conversationSemantics: 'last-user-message',
              mcpSupport: 'none',
              contextFidelity: 'lossy',
              toolCallingFidelity: 'limited',
              sessionSupport: 'stateless',
              longRunningSupport: 'limited',
              multimodalSupport: 'none',
              evidenceSupport: 'limited',
            }
          : super.getCapabilityProfile();
      }

      async stream(
        messages: KodaXMessage[],
        _tools: KodaXToolDefinition[],
        _system: string,
        _reasoning?: boolean | KodaXReasoningRequest,
        streamOptions?: KodaXProviderStreamOptions,
      ): Promise<KodaXStreamResult> {
        this.observed.push({
          messages: structuredClone(messages),
          ephemeralSuffix: streamOptions?.ephemeralSuffix?.content,
        });
        return {
          textBlocks: [{ type: 'text', text: 'ok' }],
          toolBlocks: [],
          thinkingBlocks: [],
          usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        };
      }
    }

    const httpProvider = new DiagnosticEphemeralProvider(HTTP_PROVIDER, false);
    const cliProvider = new DiagnosticEphemeralProvider(CLI_PROVIDER, true);
    registerModelProvider(HTTP_PROVIDER, () => httpProvider);
    registerModelProvider(CLI_PROVIDER, () => cliProvider);

    const agent: Agent = {
      name: 'worker',
      instructions: 'work',
      tools: [],
      reasoning: { default: 'none', max: 'none' },
    };

    const bigEphemeralText = 'EPHEMERAL_TELEMETRY_PAYLOAD_'.repeat(80);
    const baseMessages: KodaXMessage[] = [
      { role: 'system', content: 'stable rules' },
      { role: 'user', content: 'prior turn', turnId: 'turn-0', inputId: 'in-0' },
      { role: 'assistant', content: 'prior reply', turnId: 'turn-0' },
      { role: 'user', content: 'current task', turnId: 'turn-1', inputId: 'in-1' },
    ];

    const prevDebugResilience = process.env.KODAX_DEBUG_RESILIENCE;
    process.env.KODAX_DEBUG_RESILIENCE = '1';
    const resilienceDiagnostics: KodaXDiagnostic[] = [];
    const removeSink = addKodaXDiagnosticSink((diag) => {
      if (diag.source === 'coding:resilience' && diag.message === '[resilience:request]') {
        resilienceDiagnostics.push(diag);
      }
    });

    try {
      const runWith = async (
        providerName: string,
        ephemeral: ReadonlyArray<{ readonly key: string; readonly text: string }> | undefined,
        messages: readonly KodaXMessage[],
        inputId = 'in-1',
      ) => {
        const budgets: RuntimeContextBudgetSnapshot[] = [];
        const cacheEvents: KodaXPromptCacheDiagnosticEvent[] = [];
        const diagStart = resilienceDiagnostics.length;
        const adapter = buildRunnerLlmAdapter({
          provider: providerName,
          model: `${providerName}-model`,
          effort: 'none',
          session: { id: `sess-${providerName}`, inputId },
          context: {
            contextDiagnostics: true,
            ...(ephemeral !== undefined ? { prompt: { ephemeral } } : {}),
          },
          events: {
            onContextBudgetSnapshot: (event) => budgets.push(event),
            onPromptCacheDiagnostics: (event) => {
              if (event.phase === 'request') cacheEvents.push(event);
            },
          },
        });
        await adapter(messages, agent);
        const reqDiag = resilienceDiagnostics.slice(diagStart)[0];
        const payloadBytes = typeof reqDiag?.detail?.payloadBytes === 'number'
          ? reqDiag.detail.payloadBytes
          : 0;
        return { budget: budgets[0]!, cache: cacheEvents[0]!, payloadBytes };
      };

      const baseline = await runWith(HTTP_PROVIDER, undefined, baseMessages);
      const projected = await runWith(
        HTTP_PROVIDER,
        [{ key: 'viewport', text: bigEphemeralText }],
        baseMessages,
      );

      // 1. Normal HTTP provider: projected runEphemeralBlocks MUST increase budget usedTokens & pendingInput,
      //    payloadBytes, and requestMessagesHash/requestEnvelopeHash while keeping messagePrefixHash identical!
      expect(projected.budget.tokenBreakdown.pendingInput).toBeGreaterThan(
        baseline.budget.tokenBreakdown.pendingInput + 200,
      );
      expect(projected.budget.usedTokens).toBeGreaterThan(baseline.budget.usedTokens + 200);
      expect(projected.payloadBytes).toBeGreaterThan(
        baseline.payloadBytes + Buffer.byteLength(bigEphemeralText, 'utf8'),
      );
      expect(projected.cache.messagePrefixHash).toBe(baseline.cache.messagePrefixHash);
      expect(projected.cache.requestMessagesHash).not.toBe(baseline.cache.requestMessagesHash);
      expect(projected.cache.requestEnvelopeHash).not.toBe(baseline.cache.requestEnvelopeHash);
      expect(projected.cache.ephemeralSuffixHash).toBeUndefined();

      // 2. Mid-Run compaction dropped opening anchor 'in-1' (lastEphemeralAnchorIndex === -1):
      //    dropped runEphemeralBlocks MUST NOT be counted in budget, payloadBytes, or cache hash.
      const compactedMessages: KodaXMessage[] = [
        { role: 'system', content: 'stable rules' },
        { role: 'user', content: '[Compaction summary]', _synthetic: true, turnId: 'turn-1' },
      ];
      const compactedBaseline = await runWith(HTTP_PROVIDER, undefined, compactedMessages, 'in-1');
      const compactedDropped = await runWith(
        HTTP_PROVIDER,
        [{ key: 'viewport', text: bigEphemeralText }],
        compactedMessages,
        'in-1',
      );
      expect(compactedDropped.budget.usedTokens).toBe(compactedBaseline.budget.usedTokens);
      expect(compactedDropped.payloadBytes).toBe(compactedBaseline.payloadBytes);
      expect(compactedDropped.cache.requestMessagesHash).toBe(compactedBaseline.cache.requestMessagesHash);

      // 3. ACP CLI-bridge fallback: routed via ephemeralSuffix (NOT projected into messages),
      //    counted ONCE in budget & payloadBytes (no double-counting!), and hashed via ephemeralSuffixHash.
      const cliBaseline = await runWith(CLI_PROVIDER, undefined, baseMessages);
      const cliFallback = await runWith(
        CLI_PROVIDER,
        [{ key: 'viewport', text: bigEphemeralText }],
        baseMessages,
      );
      const payloadDelta = cliFallback.payloadBytes - cliBaseline.payloadBytes;
      const expectedSingleDelta = Buffer.byteLength(bigEphemeralText, 'utf8');
      expect(payloadDelta).toBeGreaterThan(expectedSingleDelta);
      // Must NOT double-count (if counted in both messages and suffix, delta would be > 2x text bytes).
      expect(payloadDelta).toBeLessThan(expectedSingleDelta * 1.6);
      const budgetDelta = cliFallback.budget.usedTokens - cliBaseline.budget.usedTokens;
      const projectedBudgetDelta = projected.budget.usedTokens - baseline.budget.usedTokens;
      expect(budgetDelta).toBeGreaterThan(200);
      expect(budgetDelta).toBeLessThan(projectedBudgetDelta * 1.5);
      expect(cliFallback.cache.ephemeralSuffixHash).toMatch(/^[a-f0-9]{64}$/);
      expect(cliFallback.cache.requestMessagesHash).toBe(cliBaseline.cache.requestMessagesHash);
      expect(cliProvider.observed.at(-1)?.ephemeralSuffix).toContain(bigEphemeralText);
      expect(JSON.stringify(cliProvider.observed.at(-1)?.messages)).not.toContain(bigEphemeralText);
    } finally {
      removeSink();
      if (prevDebugResilience === undefined) {
        delete process.env.KODAX_DEBUG_RESILIENCE;
      } else {
        process.env.KODAX_DEBUG_RESILIENCE = prevDebugResilience;
      }
    }
  });

  it('retains Run-start prompt.ephemeral across Turn 1 paging and Turn 2+ without mutating canonical runAnchorUserMessage', async () => {
    const pagingProvider = new PagingEphemeralProvider();
    registerModelProvider(pagingProvider.name, () => pagingProvider);
    const agent: Agent = {
      name: 'kodax/role/worker',
      instructions: 'Be concise.',
      tools: [{
        name: 'read',
        description: 'Read a file.',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        execute: async () => 'ok',
      }],
      reasoning: { default: 'none', max: 'none' },
    };
    const degradationCache = createUserInputDegradationCache();
    const snapshotRef = { contextWindow: 12_000 };
    try {
      const adapter = buildRunnerLlmAdapter(
        {
          provider: pagingProvider.name,
          effort: 'none',
          context: {
            executionCwd: process.cwd(),
            gitRoot: process.cwd(),
            prompt: {
              ephemeral: [{ key: 'window', text: 'EPHEMERAL_SURVIVES_CLONE_999' }],
            },
          },
          tools: [{ name: 'read', description: 'Read a file.', input_schema: { type: 'object', properties: {} } }],
        },
        undefined,
        undefined,
        undefined,
        snapshotRef,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        degradationCache,
      );

      const openingUser: KodaXMessage = {
        role: 'user',
        content: `Analyze this dump:\n${'LINE_0123456789_ABCDEFGHIJKLMNOPQRSTUVWXYZ\n'.repeat(1200)}`,
      };
      // Turn 1: oversized opening message gets cloned/paged by degradeIrreducibleUserInputs.
      await adapter([{ role: 'system', content: 'Be concise.' }, openingUser], agent);
      // Turn 2: larger window (no paging) passing canonical openingUser + tool turn — ephemeral must STILL project!
      snapshotRef.contextWindow = 200_000;
      await adapter([
        { role: 'system', content: 'Be concise.' },
        openingUser,
        { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: { path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      ], agent);

      expect(pagingProvider.observedMessages).toHaveLength(2);
      expect(JSON.stringify(pagingProvider.observedMessages[0])).toMatch(/read reference|Verbatim task memory/);
      expect(JSON.stringify(pagingProvider.observedMessages[0])).toContain('EPHEMERAL_SURVIVES_CLONE_999');
      expect(JSON.stringify(pagingProvider.observedMessages[1])).toContain('EPHEMERAL_SURVIVES_CLONE_999');
    } finally {
      cleanupUserInputDegradationCache(degradationCache);
    }
  });
});
