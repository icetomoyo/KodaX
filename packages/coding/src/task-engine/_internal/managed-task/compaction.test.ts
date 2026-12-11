import { beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { withScriptModelTool, projectScriptModelTools, canReadWithModelTools } from '../../../agent-runtime/script/model.js';
import { TOOL_OUTPUT_DIR_ENV } from '../../../tools/truncate.js';

vi.mock('@kodax-ai/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/agent')>();
  return { ...actual, compact: vi.fn() };
});

import {
  ContextCapacityError,
  Runner,
  readRunnerRecoveryTranscript,
  compact as mockedCompact,
  createAgent,
  type AgentMessage,
  type CompactionResult,
} from '@kodax-ai/agent';
import type {
  KodaXMessage,
  KodaXReasoningRequest,
  KodaXToolDefinition,
} from '@kodax-ai/llm';
import { resolveProvider } from '../../../providers/index.js';
import { estimateTokens } from '../../../tokenizer.js';
import { resolveContextTokenCount } from '../../../token-accounting.js';
import type { KodaXContextTokenSnapshot, KodaXOptions } from '../../../types.js';
import {
  buildManagedTaskCompactionHook,
  type ContextTokenSnapshotRef,
  type resolveManagedTaskContextCapacity,
} from './compaction.js';

import { KODAX_TOOLS } from '../../../tools/registry.js';

const readDefinition = KODAX_TOOLS.find(tool => tool.name === 'read')!;

const compactMock = mockedCompact as unknown as ReturnType<typeof vi.fn>;

function makeMessages(): KodaXMessage[] {
  return [{
    role: 'user',
    content: `FULL_EVIDENCE_SENTINEL\n${'evidence '.repeat(12_000)}`,
  }];
}

function snapshot(currentTokens: number, messages: KodaXMessage[]): KodaXContextTokenSnapshot {
  return {
    currentTokens,
    baselineEstimatedTokens: estimateTokens(messages),
    source: 'api',
  };
}

function compactedResult(messages: KodaXMessage[]): CompactionResult {
  const compacted = [{
    role: 'user' as const,
    content: '[对话历史摘要]\n\nComplete semantic summary with preserved decisions.',
    _synthetic: true,
    _source: 'compaction-checkpoint',
  }];
  const tokensBefore = estimateTokens(messages);
  const tokensAfter = estimateTokens(compacted);
  return {
    compacted: true,
    messages: compacted,
    summary: 'Complete semantic summary with preserved decisions.',
    tokensBefore,
    tokensAfter,
    entriesRemoved: messages.length,
    report: {
      strategy: 'full_prefix',
      triggerSource: 'percentage',
      effectiveTriggerTokens: 75_000,
      protectedBudgetTokens: 15_000,
      fixedInputTokens: 0,
      eligibleTokens: tokensBefore,
      rawTailTokens: 0,
      summaryTokens: tokensAfter,
      queryLedgerTokens: 0,
    },
    anchor: {
      summary: 'Complete semantic summary with preserved decisions.',
      tokensBefore,
      tokensAfter,
      entriesRemoved: messages.length,
      reason: 'automatic',
    },
  };
}

function resolvedCapacity(
  triggerPercent: number,
  contextWindow = 100_000,
  reservedResponseTokens = 10_000,
): Awaited<ReturnType<typeof resolveManagedTaskContextCapacity>> {
  const provider = resolveProvider('anthropic');
  vi.spyOn(provider, 'getEffectiveMaxOutputTokens').mockReturnValue(
    reservedResponseTokens,
  );
  return {
    provider,
    activeModel: 'claude-test',
    compactionConfig: { enabled: true, triggerPercent },
    contextWindow,
  };
}

function options(events: KodaXOptions['events'] = {}): KodaXOptions {
  return { provider: 'anthropic', model: 'claude-test', events } as KodaXOptions;
}

beforeEach(() => {
  compactMock.mockReset();
});

describe('managed history compaction', () => {
  it('retains an authorized Script read path during failed-summary history paging', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-script-capacity-'));
    vi.stubEnv(TOOL_OUTPUT_DIR_ENV, directory);
    const body = 'source evidence '.repeat(15_000);
    const messages: KodaXMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'evidence', name: 'bash', input: { command: 'show evidence' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'evidence', content: body }] },
    ];
    const script = withScriptModelTool({ name: 'worker', instructions: '', tools: [readDefinition] },
      { backups: new Map() }, [readDefinition], async () => ({ status: 'completed', hadToolErrors: false, receipts: [] }), () => undefined);
    const menu = projectScriptModelTools(script, script.tools!);
    const persisted = vi.fn();
    compactMock.mockRejectedValue(new ContextCapacityError({ contextWindow: 8192,
      currentTokens: estimateTokens(messages), reservedResponseTokens: 1000 }, 'Compaction summary request'));
    try {
      const hook = await buildManagedTaskCompactionHook(options({ onCompactedMessages: persisted }), {
        activeToolDefinitions: menu, canReadPagedContent: canReadWithModelTools(script, menu),
        resolvedContextCapacity: resolvedCapacity(100, 8192, 1000),
      });
      const recovered = await hook!(messages);
      expect(recovered).toBeDefined();
      expect(JSON.stringify(recovered)).not.toContain(body);
      expect(persisted).toHaveBeenCalledOnce();
      const originals = await fs.readdir(directory);
      expect(await Promise.all(originals.map(file => fs.readFile(path.join(directory, file), 'utf8')))).toContain(body);
      expect(messages[1]?.content).toEqual([{ type: 'tool_result', tool_use_id: 'evidence', content: body }]);
    } finally {
      vi.unstubAllEnvs();
      if (path.dirname(directory) !== path.resolve(os.tmpdir()) || !path.basename(directory).startsWith('kodax-script-capacity-')) throw new Error('Unsafe cleanup');
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
  it('builds the automatic hook even when a legacy caller passes enabled false', async () => {
    const capacity = resolvedCapacity(75);
    capacity.compactionConfig.enabled = false;

    await expect(buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: capacity,
    })).resolves.toBeTypeOf('function');
  });

  it('prices images by the current model pixel cap before the compaction check', async () => {
    const { estimateImageTokensForSize, withPreparedImageHistory } = await import('@kodax-ai/llm');
    const capacity = resolvedCapacity(100);
    vi.spyOn(capacity.provider, 'getModelDescriptor').mockReturnValue({ id: 'claude-test', imagePixelCap: 6_100_000 });
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: capacity,
      contextTokenSnapshotRef: { current: snapshot(10_000, makeMessages()) },
    });

    const priced = await withPreparedImageHistory(async () => {
      await hook?.(makeMessages());
      return estimateImageTokensForSize(4000, 3000);
    });

    expect(priced).toBe(Math.ceil(6_100_000 / 750));
  });

  it('does nothing while the complete request fits physical capacity', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(70_000, messages) };
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(compactMock).not.toHaveBeenCalled();
    expect(ref.compactionBudget).toMatchObject({ triggerPercent: 90, triggerTokens: 87_378, physicalCapacityTokens: 87_378,
      reservedResponseTokens: 10_000, reservedMemoryTokens: 0 });
  });

  it('passes the complete evidence to semantic compaction at hard pressure', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    compactMock.mockResolvedValue(compactedResult(messages));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    const result = await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(1);
    expect(compactMock.mock.calls[0]?.[0]).toBe(messages);
    expect(compactMock.mock.calls[0]?.[10]).toBe(true);
    expect(JSON.stringify(compactMock.mock.calls[0]?.[0])).toContain(
      'FULL_EVIDENCE_SENTINEL',
    );
    expect(result).toEqual(compactedResult(messages).messages);
  });

  it('does not resolve diagnostics-only model metadata when diagnostics are disabled', async () => {
    const messages = makeMessages();
    const capacity = {
      ...resolvedCapacity(100),
      activeModel: undefined,
    };
    const getModel = vi.spyOn(capacity.provider, 'getModel');
    compactMock.mockResolvedValue(compactedResult(messages));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: capacity,
      contextTokenSnapshotRef: { current: snapshot(88_000, messages) },
    });

    await hook?.(messages);
    expect(getModel).not.toHaveBeenCalled();
  });

  it('keeps Runner\'s immutable Worker system prompt outside semantic compaction', async () => {
    const immutableSystem: KodaXMessage = {
      role: 'system',
      content: 'IMMUTABLE_WORKER_SYSTEM_PROMPT_BYTE_SENTINEL',
    };
    const mutableMessages = makeMessages();
    const messages = [immutableSystem, ...mutableMessages];
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    compactMock.mockResolvedValue(compactedResult(mutableMessages));
    const reasoning: KodaXReasoningRequest = { enabled: true, effort: 'high' };
    const hook = await buildManagedTaskCompactionHook(options(), {
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
      activeToolDefinitions: [],
      reasoning,
    });

    const result = await hook?.(messages);

    expect(compactMock.mock.calls[0]?.[0]).toEqual(mutableMessages);
    expect(compactMock.mock.calls[0]?.[5]).toBe(immutableSystem.content);
    expect(compactMock.mock.calls[0]?.[12]).toEqual({
      tools: [],
      reasoning,
      cacheMessages: mutableMessages,
      messageCacheBreakpoint: 'none',
    });
    expect(result?.[0]).toEqual(immutableSystem);
    expect(result?.[1]?.content).toContain('Complete semantic summary');
  });

  it('reinstalls canonical managed context before the compacted summary', async () => {
    const canonicalContext: KodaXMessage = {
      role: 'user',
      content: '=== Managed Run Context ===\nCANONICAL_CONTEXT_SENTINEL',
      _synthetic: true,
      _source: 'managed-run-context',
    };
    const mutableMessages = [canonicalContext, ...makeMessages()];
    compactMock.mockImplementation(async (messages: KodaXMessage[]) => (
      compactedResult(messages)
    ));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(20),
      contextTokenSnapshotRef: {
        current: snapshot(88_000, mutableMessages),
      },
      canonicalManagedContext: () => canonicalContext,
    });

    const result = await hook?.(mutableMessages) as readonly KodaXMessage[];

    expect(JSON.stringify(compactMock.mock.calls[0]?.[0]))
      .not.toContain('CANONICAL_CONTEXT_SENTINEL');
    expect(result.filter((message) =>
      message._source === 'managed-run-context')).toHaveLength(1);
    expect(result[0]).toEqual(canonicalContext);
    expect(result[1]?._source).toBe('compaction-checkpoint');
  });

  it('excludes stripped managed contexts from the semantic compactor token override', async () => {
    const staleContext: KodaXMessage = {
      role: 'user',
      content: `=== Managed Run Context ===\n${'stale context '.repeat(2_000)}`,
      _synthetic: true,
      _source: 'managed-run-context',
    };
    const runtimeDelta: KodaXMessage = {
      role: 'user',
      content: `=== Managed Run Context ===\n${'runtime delta '.repeat(1_000)}`,
      _synthetic: true,
      _source: 'managed-runtime-context',
    };
    const compactableMessages = makeMessages();
    const mutableMessages = [staleContext, ...compactableMessages, runtimeDelta];
    const fixedEnvelopeTokens = 12_345;
    const currentTokens = fixedEnvelopeTokens + estimateTokens(mutableMessages);
    compactMock.mockImplementation(async (messages: KodaXMessage[]) => (
      compactedResult(messages)
    ));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(20),
      contextTokenSnapshotRef: {
        current: snapshot(currentTokens, mutableMessages),
      },
      canonicalManagedContext: () => staleContext,
    });

    await hook?.(mutableMessages);

    expect(compactMock.mock.calls[0]?.[0]).toEqual(compactableMessages);
    expect(compactMock.mock.calls[0]?.[6]).toBe(
      fixedEnvelopeTokens + estimateTokens(compactableMessages),
    );
  });

  it('preserves the exact Runner system message for the next LLM turn while adding a summary', async () => {
    const systemText = 'IMMUTABLE_WORKER_SYSTEM_PROMPT_BYTE_SENTINEL';
    const agent = createAgent({
      name: 'managed-compaction-worker',
      instructions: systemText,
    });
    const originalMessages: KodaXMessage[] = [
      { role: 'system', content: systemText },
      { role: 'user', content: `start\n${'reducible history '.repeat(2_000)}` },
    ];
    const currentTokens = estimateTokens(originalMessages) + 20_000;
    const contextWindow = currentTokens
      + 10_000
      + Math.max(2_048, Math.ceil(currentTokens * 0.03))
      - 1;
    const ref: ContextTokenSnapshotRef = {
      current: snapshot(currentTokens, originalMessages),
    };
    compactMock.mockImplementation(async (mutable: KodaXMessage[]) => (
      compactedResult(mutable)
    ));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100, contextWindow),
      contextTokenSnapshotRef: ref,
    });
    let nextLlmMessages: readonly AgentMessage[] = [];

    await Runner.run(agent, String(originalMessages[1]!.content), {
      compactionHook: hook,
      llm: async (messages) => {
        nextLlmMessages = messages;
        return 'done';
      },
      tracer: null,
    });

    expect(nextLlmMessages[0]).toEqual({ role: 'system', content: systemText });
    expect(nextLlmMessages.some((message, index) => (
      index > 0
      && message.role === 'user'
      && String(message.content).includes('Complete semantic summary')
    ))).toBe(true);
  });

  it('counts active tool schemas before the first provider usage snapshot exists', async () => {
    const messages: KodaXMessage[] = [
      { role: 'system', content: 'worker system' },
      { role: 'user', content: `RESTORED_HISTORY_SENTINEL\n${'history '.repeat(8_000)}` },
    ];
    const activeToolDefinitions: KodaXToolDefinition[] = [{
      name: 'large_schema_tool',
      description: 'schema '.repeat(20_000),
      input_schema: {
        type: 'object',
        properties: { query: { type: 'string', description: 'query '.repeat(4_000) } },
      },
    }];
    const transcriptTokens = estimateTokens(messages);
    const ref: ContextTokenSnapshotRef = { current: undefined };
    compactMock.mockResolvedValue(compactedResult(messages.slice(1)));
    const hook = await buildManagedTaskCompactionHook(options(), {
      resolvedContextCapacity: resolvedCapacity(
        100,
        60_000,
        2_000,
      ),
      contextTokenSnapshotRef: ref,
      activeToolDefinitions,
    });

    await hook?.(messages);

    expect(compactMock).toHaveBeenCalledTimes(1);
    expect(compactMock.mock.calls[0]?.[6]).toBeGreaterThan(transcriptTokens);
  });

  it('preserves fixed envelope overhead when rebasing the compacted snapshot', async () => {
    const messages = makeMessages();
    const beforeEstimate = estimateTokens(messages);
    const ref: ContextTokenSnapshotRef = {
      current: snapshot(beforeEstimate + 20_000, messages),
    };
    const compacted = compactedResult(messages);
    compactMock.mockResolvedValue(compacted);
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(20),
      contextTokenSnapshotRef: ref,
    });

    await hook?.(messages);
    expect(ref.current?.baselineEstimatedTokens).toBe(estimateTokens(compacted.messages));
    expect(ref.current?.currentTokens).toBe(
      20_000 + estimateTokens(compacted.messages),
    );
  });

  it('fails open and records a breaker failure when hard-pressure summary fails transiently', async () => {
    const messages = makeMessages();
    const original = structuredClone(messages);
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    compactMock.mockRejectedValue(new Error('summary provider unavailable'));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    // FEATURE_296 (ADR-067): a transient summarizer failure no longer aborts
    // the run under hard pressure; the hook returns undefined (fail open),
    // canonical history is untouched, and the circuit breaker records the
    // failure so repeated outages are bounded.
    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(messages).toEqual(original);
  });

  it('commits the best-effort compacted transcript when the compacted result still exceeds capacity due to protected user input', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    // Compacted transcript has a concise checkpoint plus an oversized protected
    // user message that request paging can admit without deleting canonical history.
    const oversizedMessages = [
      {
        role: 'user' as const,
        content: 'Compacted summary checkpoint.',
        _synthetic: true,
        _source: 'compaction-checkpoint',
      },
      {
        role: 'user' as const,
        content: `oversized user payload\n${'requirement '.repeat(40_000)}`,
      },
    ];
    const overSized: CompactionResult = {
      ...compactedResult(messages),
      messages: oversizedMessages,
    };
    compactMock.mockResolvedValue(overSized);
    const onCompactEnd = vi.fn();
    const hook = await buildManagedTaskCompactionHook(options({ onCompactEnd }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    // FEATURE_296 (ADR-067): a still-over compaction is committed best-effort
    // instead of aborting the run; the ladder owns the next request.
    expect(await hook?.(messages)).toEqual(oversizedMessages);
    expect(onCompactEnd).toHaveBeenCalledWith(undefined, expect.objectContaining({
      outcome: 'compacted',
      stillOverCapacity: true,
    }));
  });

  it('treats a reclaimable escalation reserve as relieved after compaction (FEATURE_296 T3)', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    compactMock.mockResolvedValue(compactedResult(messages));
    const onCompactEnd = vi.fn();
    const hook = await buildManagedTaskCompactionHook(options({ onCompactEnd }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100, 100_000, 40_000),
      contextTokenSnapshotRef: ref,
    });

    // The compacted transcript is over capacity with the 40k escalation
    // reserve but legal with the floor-bounded shrunk reserve, so no debt.
    const compacted = await hook?.(messages);

    expect(compacted).toBeDefined();
    expect(onCompactEnd).toHaveBeenCalledWith(undefined, expect.objectContaining({
      outcome: 'compacted',
    }));
    const endResult = onCompactEnd.mock.calls.at(-1)?.[1];
    expect(endResult?.stillOverCapacity).toBeUndefined();
  });

  it('fails open for an explicit early policy while physical capacity remains', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, messages) };
    compactMock.mockRejectedValue(new Error('temporary summary failure'));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: ref,
    });

    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(messages[0]?.content).toContain('FULL_EVIDENCE_SENTINEL');
  });

  it('does not spend failure budget when only managed context crosses the threshold', async () => {
    const managedContext: KodaXMessage = {
      role: 'user',
      content: `=== Managed Run Context ===\n${'managed state '.repeat(2_000)}`,
      _synthetic: true,
      _source: 'managed-run-context',
    };
    const compactableMessages = makeMessages();
    const messages = [managedContext, ...compactableMessages];
    const triggerTokens = 256_000;
    const fixedEnvelopeTokens = triggerTokens - estimateTokens(compactableMessages) - 1_000;
    const ref: ContextTokenSnapshotRef = {
      current: snapshot(fixedEnvelopeTokens + estimateTokens(messages), messages),
    };
    const capacity = resolvedCapacity(90, 400_000);
    capacity.compactionConfig.triggerTokens = triggerTokens;
    const onCompactStart = vi.fn();
    const onContextCompactionSkipped = vi.fn();
    const onContextCompactionFinished = vi.fn();
    compactMock.mockResolvedValue({
      compacted: false,
      messages: compactableMessages,
      tokensBefore: triggerTokens - 1_000,
      tokensAfter: triggerTokens - 1_000,
      entriesRemoved: 0,
    });
    const hook = await buildManagedTaskCompactionHook(options({
      onCompactStart,
      onContextCompactionSkipped,
      onContextCompactionFinished,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: capacity,
      contextTokenSnapshotRef: ref,
      canonicalManagedContext: () => managedContext,
    });

    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);

    expect(compactMock).not.toHaveBeenCalled();
    expect(onCompactStart).not.toHaveBeenCalled();
    expect(onContextCompactionFinished).not.toHaveBeenCalled();
    expect(onContextCompactionSkipped).toHaveBeenCalledTimes(4);
    expect(onContextCompactionSkipped).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'compactable_below_threshold',
      currentTokens: fixedEnvelopeTokens + estimateTokens(messages),
      compactableTokens: triggerTokens - 1_000,
    }));

    const growth: KodaXMessage = {
      role: 'assistant',
      content: 'new compactable evidence '.repeat(4_000),
    };
    const expandedCompactable = [...compactableMessages, growth];
    const expandedMessages = [managedContext, ...expandedCompactable];
    expect(fixedEnvelopeTokens + estimateTokens(expandedCompactable))
      .toBeGreaterThan(triggerTokens);
    ref.current = snapshot(
      fixedEnvelopeTokens + estimateTokens(expandedMessages),
      expandedMessages,
    );
    compactMock.mockResolvedValueOnce(compactedResult(expandedCompactable));

    const result = await hook?.(expandedMessages);

    expect(compactMock).toHaveBeenCalledTimes(1);
    expect(compactMock.mock.calls[0]?.[0]).toEqual(expandedCompactable);
    expect(result).toBeDefined();
    expect(onContextCompactionFinished).toHaveBeenCalledTimes(1);
    expect(onContextCompactionFinished).toHaveBeenCalledWith(expect.objectContaining({
      committed: true,
    }));
  });

  it('does not count a no-compactable-prefix result as a breaker failure', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, messages) };
    const onContextCompactionSkipped = vi.fn();
    compactMock.mockResolvedValue({
      compacted: false,
      messages,
      tokensBefore: 75_000,
      tokensAfter: 75_000,
      entriesRemoved: 0,
    });
    const hook = await buildManagedTaskCompactionHook(options({
      onContextCompactionSkipped,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: ref,
    });

    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(4);
    expect(onContextCompactionSkipped).toHaveBeenCalledTimes(4);
    expect(onContextCompactionSkipped).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'no_compactable_prefix',
      consecutiveFailures: 0,
    }));

    compactMock.mockResolvedValueOnce(compactedResult(messages));
    await expect(hook?.(messages)).resolves.toBeDefined();
    expect(compactMock).toHaveBeenCalledTimes(5);
  });

  it('reports summary failures through the compaction end outcome', async () => {
    const messages = makeMessages();
    const onCompactEnd = vi.fn();
    compactMock.mockRejectedValue(new Error('provider unavailable'));
    const hook = await buildManagedTaskCompactionHook(options({ onCompactEnd }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: { current: snapshot(75_000, messages) },
    });

    await hook?.(messages);

    expect(onCompactEnd).toHaveBeenCalledWith(undefined, expect.objectContaining({
      outcome: 'failed',
      reason: 'summary_generation_failed',
      failurePhase: 'summary_generation',
      consecutiveFailures: 1,
    }));
  });

  it('does not spend failure budget when canonical managed context capture fails', async () => {
    const messages = makeMessages();
    const onCompactEnd = vi.fn();
    const canonicalManagedContext = vi.fn()
      .mockImplementationOnce(() => {
        throw new Error('context capture failed');
      })
      .mockReturnValue(undefined);
    compactMock.mockResolvedValue(compactedResult(messages));
    const hook = await buildManagedTaskCompactionHook(options({ onCompactEnd }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: { current: snapshot(75_000, messages) },
      canonicalManagedContext,
    });

    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(compactMock).not.toHaveBeenCalled();
    expect(onCompactEnd).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      outcome: 'failed',
      reason: 'post_processing_failed',
      consecutiveFailures: 0,
      circuitBreakerState: 'closed',
    }));

    await expect(hook?.(messages)).resolves.toBeDefined();
    expect(compactMock).toHaveBeenCalledTimes(1);
  });

  it('counts persistence rejection but emits no successful compaction facts', async () => {
    const messages = makeMessages();
    const onCompactStats = vi.fn();
    const onCompact = vi.fn();
    const onContextCompactionFinished = vi.fn();
    const onCompactEnd = vi.fn();
    compactMock.mockResolvedValue(compactedResult(messages));
    const hook = await buildManagedTaskCompactionHook(options({
      onCompactStats,
      onCompact,
      onCompactedMessages: vi.fn().mockRejectedValue(new Error('session write failed')),
      onContextCompactionFinished,
      onCompactEnd,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: { current: snapshot(75_000, messages) },
    });

    await hook?.(messages);

    expect(onCompactStats).not.toHaveBeenCalled();
    expect(onCompact).not.toHaveBeenCalled();
    expect(onContextCompactionFinished).not.toHaveBeenCalled();
    expect(onCompactEnd).toHaveBeenCalledWith(undefined, expect.objectContaining({
      outcome: 'failed',
      reason: 'persistence_failed',
      failurePhase: 'persistence',
      consecutiveFailures: 1,
    }));
  });

  it('retries after a bounded circuit-breaker cooldown before physical pressure', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, messages) };
    const onContextCompactionSkipped = vi.fn();
    const onCompactEnd = vi.fn();
    compactMock.mockRejectedValue(new Error('temporary summary failure'));
    const hook = await buildManagedTaskCompactionHook(options({
      onContextCompactionSkipped,
      onCompactEnd,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: ref,
    });

    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(3);
    expect(onContextCompactionSkipped).toHaveBeenCalledTimes(2);
    expect(onContextCompactionSkipped).toHaveBeenNthCalledWith(1, expect.objectContaining({
      reason: 'circuit_breaker_cooldown',
      consecutiveFailures: 3,
      cooldownTurnsRemaining: 1,
      circuitBreakerState: 'open',
    }));
    expect(onContextCompactionSkipped).toHaveBeenNthCalledWith(2, expect.objectContaining({
      reason: 'circuit_breaker_cooldown',
      consecutiveFailures: 3,
      cooldownTurnsRemaining: 0,
      circuitBreakerState: 'open',
    }));

    compactMock.mockResolvedValueOnce(compactedResult(messages));
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(4);

    compactMock.mockRejectedValueOnce(new Error('new summary failure'));
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(5);
    expect(onCompactEnd).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
      outcome: 'failed',
      reason: 'summary_generation_failed',
      consecutiveFailures: 1,
      circuitBreakerState: 'closed',
    }));
  });

  it('reopens the cooldown when a half-open summary attempt fails', async () => {
    const messages = makeMessages();
    const onContextCompactionSkipped = vi.fn();
    compactMock.mockRejectedValue(new Error('provider still unavailable'));
    const hook = await buildManagedTaskCompactionHook(options({
      onContextCompactionSkipped,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: { current: snapshot(75_000, messages) },
    });

    for (let attempt = 0; attempt < 6; attempt += 1) await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(4);

    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(4);
    expect(onContextCompactionSkipped).toHaveBeenLastCalledWith(expect.objectContaining({
      reason: 'circuit_breaker_cooldown',
      consecutiveFailures: 4,
      cooldownTurnsRemaining: 1,
      circuitBreakerState: 'open',
    }));
  });

  it('allows reserve reclamation at an open summarizer breaker', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, messages) };
    compactMock.mockRejectedValue(new Error('temporary summary failure'));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: ref,
    });

    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(3);

    ref.current = snapshot(88_000, messages);
    compactMock.mockResolvedValueOnce(compactedResult(messages));
    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(compactMock).toHaveBeenCalledTimes(3);
  });

  it('does not trip the breaker across repeated irreducible fresh-input turns', async () => {
    const messages: KodaXMessage[] = [{
      role: 'user',
      content: `FRESH_IRREDUCIBLE_INPUT\n${'payload '.repeat(120_000)}`,
    }];
    const currentTokens = estimateTokens(messages);
    const ref: ContextTokenSnapshotRef = { current: snapshot(currentTokens, messages) };
    compactMock.mockRejectedValue(new ContextCapacityError({
      contextWindow: 100_000,
      currentTokens,
      reservedResponseTokens: 10_000,
    }, 'Managed compaction summary request'));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      ref.current = snapshot(currentTokens, messages);
      await expect(hook?.(messages)).resolves.toBeUndefined();
    }

    expect(compactMock).toHaveBeenCalledTimes(5);
  });

  it('bounds repeated still-over compactions while request paging admits the next generation', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(88_000, messages) };
    const oversizedMessages = [
      {
        role: 'user' as const,
        content: 'Compacted summary checkpoint.',
        _synthetic: true,
        _source: 'compaction-checkpoint',
      },
      {
        role: 'user' as const,
        content: `oversized user payload\n${'requirement '.repeat(40_000)}`,
      },
    ];
    compactMock.mockResolvedValue({
      ...compactedResult(messages),
      messages: oversizedMessages,
    });
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: ref,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      ref.current = snapshot(88_000, messages);
      expect(await hook?.(messages)).toEqual(oversizedMessages);
    }
    ref.current = snapshot(98_000, messages);
    await expect(hook?.(messages)).resolves.toBeUndefined();
    expect(compactMock).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['capacity error', 'string'], ['partial success', 'string'],
    ['capacity error', 'mixed'], ['partial success', 'mixed'],
  ] as const)(
    'preserves prior summary failures across an irreducible-input %s (%s)',
    async (outcome, encoding) => {
      const ordinary = makeMessages();
      const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, ordinary) };
      const onCompactEnd = vi.fn();
      compactMock.mockRejectedValue(new Error('summary service unavailable'));
      const hook = await buildManagedTaskCompactionHook(options({ onCompactEnd }), { activeToolDefinitions: [readDefinition],
        resolvedContextCapacity: resolvedCapacity(70), contextTokenSnapshotRef: ref,
      });
      await hook?.(ordinary);
      await hook?.(ordinary);

      const text = 'payload '.repeat(120_000);
      const oversized: KodaXMessage[] = [{ role: 'user', content: encoding === 'string' ? text : [
        { type: 'text', text }, { type: 'image', path: '/proof.png' },
      ] }];
      const currentTokens = estimateTokens(oversized);
      ref.current = snapshot(currentTokens, oversized);
      if (outcome === 'capacity error') {
        compactMock.mockRejectedValueOnce(new ContextCapacityError({
          contextWindow: 100_000, currentTokens, reservedResponseTokens: 10_000,
        }, 'Compaction summary request'));
      } else {
        compactMock.mockResolvedValueOnce({
          ...compactedResult(oversized), messages: [...oversized], tokensAfter: currentTokens,
        });
      }
      await hook?.(oversized);
      expect(onCompactEnd).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
        consecutiveFailures: 2,
      }));

      ref.current = snapshot(88_000, ordinary);
      await hook?.(ordinary);
      expect(onCompactEnd).toHaveBeenLastCalledWith(undefined, expect.objectContaining({
        consecutiveFailures: 3,
      }));
      await hook?.(ordinary);
      expect(compactMock).toHaveBeenCalledTimes(4);
    },
  );

  it('rearms the breaker early after meaningful compactable growth', async () => {
    const messages = makeMessages();
    const ref: ContextTokenSnapshotRef = { current: snapshot(75_000, messages) };
    compactMock.mockRejectedValue(new Error('temporary summary failure'));
    const hook = await buildManagedTaskCompactionHook(options(), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(70),
      contextTokenSnapshotRef: ref,
    });

    await hook?.(messages);
    await hook?.(messages);
    await hook?.(messages);
    expect(compactMock).toHaveBeenCalledTimes(3);

    ref.current = snapshot(84_000, messages);
    compactMock.mockResolvedValueOnce(compactedResult(messages));
    await expect(hook?.(messages)).resolves.toBeDefined();
    expect(compactMock).toHaveBeenCalledTimes(4);
  });

  it('fires lifecycle events and post-compact invalidation only after a real rewrite', async () => {
    const messages = makeMessages();
    const onCompactStart = vi.fn();
    const onCompactEnd = vi.fn();
    const onCompactedMessages = vi.fn();
    const onCompact = vi.fn();
    const onContextCompactionFinished = vi.fn();
    const onPostCompact = vi.fn();
    compactMock.mockResolvedValue(compactedResult(messages));
    const hook = await buildManagedTaskCompactionHook(options({
      onCompactStart,
      onCompactEnd,
      onCompact,
      onCompactedMessages,
      onContextCompactionFinished,
    }), { activeToolDefinitions: [readDefinition],
      resolvedContextCapacity: resolvedCapacity(100),
      contextTokenSnapshotRef: { current: snapshot(88_000, messages) },
      onPostCompact,
    });

    await hook?.(messages);
    expect(onCompactStart).toHaveBeenCalledTimes(1);
    expect(onCompactEnd).toHaveBeenCalledTimes(1);
    expect(onCompactEnd).toHaveBeenCalledWith(undefined, expect.objectContaining({
      outcome: 'compacted',
      consecutiveFailures: 0,
      circuitBreakerState: 'closed',
    }));
    expect(onCompactedMessages).toHaveBeenCalledTimes(1);
    const finalMessages = onCompactedMessages.mock.calls[0]?.[0] as KodaXMessage[];
    const finalTokens = 88_000 - estimateTokens(messages) + estimateTokens(finalMessages);
    expect(onCompact).toHaveBeenCalledWith(finalTokens);
    expect(onCompactedMessages.mock.calls[0]?.[1]).toEqual(expect.objectContaining({
      anchor: expect.objectContaining({ tokensAfter: finalTokens }),
      preCompactionMessages: messages,
      report: compactedResult(messages).report,
    }));
    expect(onContextCompactionFinished).toHaveBeenCalledWith(expect.objectContaining({
      source: 'physical_capacity',
      tokensBefore: 88_000,
      tokensAfter: finalTokens,
      committed: true,
      strategy: 'full_prefix',
    }));
    expect(onCompactedMessages.mock.invocationCallOrder[0]).toBeLessThan(
      onContextCompactionFinished.mock.invocationCallOrder[0]!,
    );
    expect(onPostCompact).toHaveBeenCalledTimes(1);
  });

  it('stamps includeThinking=false on initialized and post-compaction snapshots for non-replaying providers', async () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect module.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hidden reasoning '.repeat(3_000) },
          { type: 'text', text: 'Done.' },
        ],
      },
    ];
    const nonReplayingProvider = resolveProvider('openai');
    vi.spyOn(nonReplayingProvider, 'getEffectiveMaxOutputTokens').mockReturnValue(10_000);
    const snapshotRef: { current: KodaXContextTokenSnapshot | undefined } = { current: undefined };
    const hook = await buildManagedTaskCompactionHook(
      { ...options({}), provider: 'openai', model: 'gpt-4o' },
      {
        activeToolDefinitions: [],
        resolvedContextCapacity: {
          provider: nonReplayingProvider,
          activeModel: 'gpt-4o',
          compactionConfig: { enabled: true, triggerPercent: 100 },
          contextWindow: 100_000,
        },
        contextTokenSnapshotRef: snapshotRef,
      },
    );
    await hook?.(messages);
    expect(snapshotRef.current?.includeThinking).toBe(false);
    // Consuming the initialized snapshot without explicit estimateOptions must not add thinking tokens.
    expect(resolveContextTokenCount(messages, snapshotRef.current)).toBe(snapshotRef.current?.currentTokens);

    // Post-compaction update must also preserve includeThinking=false.
    compactMock.mockResolvedValue({
      compacted: true,
      messages,
      tokensBefore: 90_000,
      tokensAfter: snapshotRef.current!.currentTokens,
      entriesRemoved: 1,
      report: {
        strategy: 'full_prefix',
        tokensBefore: 90_000,
        tokensAfter: snapshotRef.current!.currentTokens,
        messagesRemoved: 1,
        protectedTailMessages: messages.length,
        protectedTailTokens: snapshotRef.current!.currentTokens,
      },
    });
    snapshotRef.current = {
      currentTokens: 90_000,
      baselineEstimatedTokens: estimateTokens(messages, { includeThinking: false }),
      includeThinking: false,
      source: 'api',
    };
    await hook?.(messages);
    expect(snapshotRef.current?.includeThinking).toBe(false);
    expect(resolveContextTokenCount(messages, snapshotRef.current)).toBe(snapshotRef.current?.currentTokens);
  });
});
