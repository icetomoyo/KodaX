import { afterEach, describe, expect, it, vi } from 'vitest';
import { KodaXBaseProvider } from '@kodax-ai/llm';
import type {
  KodaXMessage,
  KodaXProviderConfig,
  KodaXStreamResult,
  KodaXToolDefinition,
} from '@kodax-ai/llm';
import type { GuardrailContext, RunnerToolCall } from '@kodax-ai/agent';
import {
  createAutoModeToolGuardrail,
  TOOL_REVIEW_DESCRIBE_TIMEOUT_MS,
} from './guardrail.js';
import type { AutoModeGuardrailConfig } from './guardrail.js';
import type { ToolReviewDescriber } from '../../tools/types.js';

class RecordingProvider extends KodaXBaseProvider {
  readonly name = 'stub';
  readonly supportsThinking = false;
  readonly prompts: string[] = [];
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'STUB_API_KEY',
    model: 'stub-default',
    supportsThinking: false,
    reasoningCapability: 'none',
  };
  constructor(private readonly decision = 'allow') {
    super();
  }
  async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
    const content = messages[0]?.content;
    this.prompts.push(typeof content === 'string' ? content : JSON.stringify(content));
    return {
      textBlocks: [{ type: 'text', text: `<decision>${this.decision}</decision><hazard>none</hazard><reason>ok</reason>` }],
      toolBlocks: [],
      thinkingBlocks: [],
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
      stopReason: 'end_turn',
    };
  }
}

const deployCall: RunnerToolCall = { id: 'call-1', name: 'deploy', input: { jobId: 'j-81' } };

function guardrailWith(
  provider: RecordingProvider,
  describer: ToolReviewDescriber | undefined,
  overrides: Partial<AutoModeGuardrailConfig> = {},
) {
  return createAutoModeToolGuardrail({
    rules: { allow: [], soft_deny: [], environment: [] },
    getToolProjection: () => (input: unknown) => `deploy jobId=${(input as { jobId: string }).jobId}`,
    getToolReviewDescriber: () => describer,
    resolveProvider: () => provider,
    defaultProvider: 'stub',
    defaultModel: 'stub-default',
    analyzeCall: () => undefined,
    log: () => {},
    ...overrides,
  });
}

const ctx = (abortSignal?: AbortSignal): GuardrailContext => ({
  agent: { name: 'test-agent', instructions: '' },
  messages: [{ role: 'user', content: 'Deploy the fix to staging.' }],
  ...(abortSignal ? { abortSignal } : {}),
} as GuardrailContext);

async function reviewPrompt(describer: ToolReviewDescriber | undefined): Promise<string> {
  const provider = new RecordingProvider();
  await guardrailWith(provider, describer).beforeTool!(deployCall, ctx());
  expect(provider.prompts).toHaveLength(1);
  return provider.prompts[0]!;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('auto review — tool owner target facts', () => {
  it('shows the facts the tool resolved for this call', async () => {
    const describer = vi.fn<ToolReviewDescriber>(async () => 'job j-81 deploys to production');
    const prompt = await reviewPrompt(describer);

    expect(prompt).toContain('<target_facts source="tool_owner">job j-81 deploys to production</target_facts>');
    expect(describer).toHaveBeenCalledTimes(1);
    expect(describer.mock.calls[0]![0]).toEqual({ jobId: 'j-81' });
    expect(describer.mock.calls[0]![1].toolCallId).toBe('call-1');
    expect(describer.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);
  });

  it.each<[string, ToolReviewDescriber]>([
    ['throws', () => { throw new Error('lookup failed'); }],
    ['rejects', async () => { throw new Error('lookup failed'); }],
    ['returns nothing', async () => undefined],
    ['returns blank text', async () => '   '],
    ['returns a non-string', async () => 42 as unknown as string],
  ])('leaves the review unchanged when the describer %s', async (_label, describer) => {
    expect(await reviewPrompt(describer)).toBe(await reviewPrompt(undefined));
  });

  it('gives up on a slow describer and reviews without facts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let describeSignal: AbortSignal | undefined;
    const pending = reviewPrompt((_input, reviewCtx) => {
      describeSignal = reviewCtx.signal;
      return new Promise<string>(() => {});
    });
    await vi.advanceTimersByTimeAsync(TOOL_REVIEW_DESCRIBE_TIMEOUT_MS);
    const prompt = await pending;
    vi.useRealTimers();

    expect(prompt).toBe(await reviewPrompt(undefined));
    expect(describeSignal?.aborted).toBe(true);
  });

  it('propagates a user cancel that arrives while describing', async () => {
    const controller = new AbortController();
    const provider = new RecordingProvider();
    const guardrail = guardrailWith(provider, (_input, reviewCtx) => new Promise<string>((_resolve, reject) => {
      reviewCtx.signal.addEventListener('abort', () => reject(reviewCtx.signal.reason));
      controller.abort();
    }));

    await expect(guardrail.beforeTool!(deployCall, ctx(controller.signal)))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(provider.prompts).toHaveLength(0);
  });

  it('does not ask for facts when the call never reaches the classifier', async () => {
    const describer = vi.fn<ToolReviewDescriber>(async () => 'facts');
    const provider = new RecordingProvider();

    await guardrailWith(provider, describer, { getToolProjection: () => () => '' })
      .beforeTool!(deployCall, ctx());
    await guardrailWith(provider, describer, { getToolSideEffect: () => 'readonly' })
      .beforeTool!(deployCall, ctx());
    await guardrailWith(provider, describer)
      .beforeTool!({ id: 'call-2', name: 'bash', input: { command: 'rm -rf /' } }, ctx());

    expect(describer).not.toHaveBeenCalled();
    expect(provider.prompts).toHaveLength(0);
  });

  it('reviews again when the same call resolves to a different target', async () => {
    const provider = new RecordingProvider();
    const targets = ['staging', 'production'];
    const guardrail = guardrailWith(provider, async () => `job j-81 -> ${targets.shift()}`);

    await guardrail.beforeTool!(deployCall, ctx());
    await guardrail.beforeTool!({ ...deployCall, id: 'call-3' }, ctx());

    expect(provider.prompts).toHaveLength(2);
    expect(provider.prompts[1]).toContain('production');
  });
});
