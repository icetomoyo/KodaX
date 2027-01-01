import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCustomProvider } from './custom-provider.js';
import { KodaXOpenAIResponsesProvider } from './openai-responses.js';
import type { KodaXProviderConfig, KodaXProviderStreamOptions } from '../types.js';
import { KodaXContextOverflowError } from '../errors.js';
import { createProviderCredentialLeaseScope, runWithProviderCredentialLeaseScope, withProviderRequestCredential } from '../provider-credential-context.js';
import { serializeCloudCredential } from '../cloud/credentials.js';

describe('provider toolChoice="none" lenient fallback & replaysHistoricalThinking', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('distinguishes historical thinking replay between OpenAI-compat and Anthropic protocols', () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    vi.stubEnv('TEST_ANTHROPIC_KEY', 'sk-test');
    const openaiDefault = createCustomProvider({
      name: 'qwen-local',
      protocol: 'openai',
      model: 'qwen4-35b',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: true,
    });
    const openaiReplay = createCustomProvider({
      name: 'deepseek-replay',
      protocol: 'openai',
      model: 'deepseek-r1',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: true,
      replayReasoningContent: true,
    });
    const anthropicThinking = createCustomProvider({
      name: 'claude-custom',
      protocol: 'anthropic',
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_ANTHROPIC_KEY',
      supportsThinking: true,
    });

    expect(openaiDefault.replaysHistoricalThinking()).toBe(false);
    expect(openaiReplay.replaysHistoricalThinking()).toBe(true);
    expect(anthropicThinking.replaysHistoricalThinking()).toBe(true);
  });

  it.each([
    'tool_choice \'none\' is not supported by this model',
    'enable-auto-tool-choice must be enabled to use tool_choice',
    'Invalid tool_choice parameter value',
  ])('falls back cleanly when OpenAI-compatible backend rejects tool_choice="none" with 400 (%s)', async (errorMessage) => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'vllm-local',
      protocol: 'openai',
      model: 'qwen4-35b',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const seenPayloads: Array<Record<string, unknown>> = [];
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            seenPayloads.push(structuredClone(params));
            if (params.tool_choice === 'none') {
              const err = Object.assign(new Error(errorMessage), { status: 400 });
              throw err;
            }
            return (async function* () {
              yield {
                choices: [{ delta: { content: 'Wrap-up answer.' }, finish_reason: 'stop' }],
              };
            })();
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const result = await provider.stream(
      [{ role: 'user', content: 'Summarize findings.' }],
      [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
      'System prompt',
      false,
      { toolChoice: 'none' },
    );

    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(Array.isArray(seenPayloads[0]?.tools)).toBe(true);
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(Array.isArray(seenPayloads[1]?.tools)).toBe(true);
    expect(result.textBlocks.map(b => b.text).join('')).toBe('Wrap-up answer.');

    // FEATURE_347: singleAttempt=true (from budget.maxProviderAttempts) still allows
    // the one-time protocol-compatibility fallback when tool_choice="none" returns 400.
    seenPayloads.length = 0;
    const singleAttemptStream = await provider.stream(
      [{ role: 'user', content: 'Summarize findings.' }],
      [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
      'System prompt',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(singleAttemptStream.textBlocks.map(b => b.text).join('')).toBe('Wrap-up answer.');
  });

  it('allows one-time tool_choice="none" 400 fallback under singleAttempt=true on OpenAI Chat complete() without relaxing transient retries', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'vllm-local-complete',
      protocol: 'openai',
      model: 'qwen4-35b',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const seenPayloads: Array<Record<string, unknown>> = [];
    let mode: 'fallback-ok' | 'transient-503' | 'fallback-503' = 'fallback-ok';
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            seenPayloads.push(structuredClone(params));
            if (mode === 'transient-503') {
              throw Object.assign(new Error('Service unavailable'), { status: 503 });
            }
            if (params.tool_choice === 'none') {
              throw Object.assign(new Error("tool_choice 'none' is not supported"), { status: 400 });
            }
            if (mode === 'fallback-503') {
              throw Object.assign(new Error('Upstream 503 after fallback'), { status: 503 });
            }
            return {
              choices: [{ message: { content: 'Complete wrap-up.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            };
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const tool = { name: 'read', description: 'Read file', input_schema: { type: 'object' as const, properties: {} } };

    // 1. complete() with singleAttempt=true falls back once on tool_choice="none" 400.
    const result = await provider.complete(
      [{ role: 'user', content: 'Summarize findings.' }],
      [tool],
      'System prompt',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(Array.isArray(seenPayloads[1]?.tools)).toBe(true);
    expect(result.textBlocks.map(b => b.text).join('')).toBe('Complete wrap-up.');

    // 2. Transient 503 still respects singleAttempt=true (1 attempt only).
    seenPayloads.length = 0;
    mode = 'transient-503';
    await expect(
      provider.complete(
        [{ role: 'user', content: 'Summarize findings.' }],
        [tool],
        'System prompt',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/Service unavailable/);
    expect(seenPayloads).toHaveLength(1);

    // 3. If the fallback call itself returns 503, singleAttempt=true stops after 2 calls (no transient retry).
    seenPayloads.length = 0;
    mode = 'fallback-503';
    await expect(
      provider.complete(
        [{ role: 'user', content: 'Summarize findings.' }],
        [tool],
        'System prompt',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/Upstream 503 after fallback/);
    expect(seenPayloads).toHaveLength(2);
  });

  it('allows one-time tool_choice="none" 400 fallback under singleAttempt=true on Anthropic stream() and complete() without relaxing transient retries', async () => {
    vi.stubEnv('TEST_ANTHROPIC_KEY', 'sk-ant-test');
    const provider = createCustomProvider({
      name: 'claude-wrapup-relay',
      protocol: 'anthropic',
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_ANTHROPIC_KEY',
      supportsThinking: false,
    });
    const seenPayloads: Array<Record<string, unknown>> = [];
    let mode: 'fallback-ok' | 'transient-503' | 'fallback-503' = 'fallback-ok';
    const fakeClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          seenPayloads.push(structuredClone(params));
          if (mode === 'transient-503') {
            throw Object.assign(new Error('Anthropic 503 unavailable'), { status: 503 });
          }
          if ((params.tool_choice as { type?: string } | undefined)?.type === 'none') {
            throw Object.assign(new Error("tool_choice 'none' is not supported by this gateway"), { status: 400 });
          }
          if (mode === 'fallback-503') {
            throw Object.assign(new Error('Anthropic 503 after fallback'), { status: 503 });
          }
          if (params.stream) {
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } };
                yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
                yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic stream wrap-up.' } };
                yield { type: 'content_block_stop', index: 0 };
                yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } };
                yield { type: 'message_stop' };
              },
            };
          }
          return {
            content: [{ type: 'text', text: 'Anthropic complete wrap-up.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const tool = { name: 'read', description: 'Read file', input_schema: { type: 'object' as const, properties: {} } };

    // 1. stream() with singleAttempt=true falls back once on tool_choice="none" 400.
    const streamed = await provider.stream(
      [{ role: 'user', content: 'Wrap up.' }],
      [tool],
      'System',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toEqual({ type: 'none' });
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(Array.isArray(seenPayloads[1]?.tools)).toBe(true);
    expect(streamed.textBlocks.map(b => b.text).join('')).toBe('Anthropic stream wrap-up.');

    // 2. complete() with singleAttempt=true falls back once on tool_choice="none" 400.
    seenPayloads.length = 0;
    const completed = await provider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      [tool],
      'System',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toEqual({ type: 'none' });
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(Array.isArray(seenPayloads[1]?.tools)).toBe(true);
    expect(completed.textBlocks.map(b => b.text).join('')).toBe('Anthropic complete wrap-up.');

    // 3. Transient 503 still respects singleAttempt=true (1 attempt only).
    seenPayloads.length = 0;
    mode = 'transient-503';
    await expect(
      provider.stream(
        [{ role: 'user', content: 'Wrap up.' }],
        [tool],
        'System',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/Anthropic 503 unavailable/);
    expect(seenPayloads).toHaveLength(1);

    // 4. Fallback returning 503 does not trigger transient retry under singleAttempt=true (2 calls max).
    seenPayloads.length = 0;
    mode = 'fallback-503';
    await expect(
      provider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        [tool],
        'System',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/Anthropic 503 after fallback/);
    expect(seenPayloads).toHaveLength(2);
  });

  it('does not swallow KodaXContextOverflowError as a tool_choice="none" fallback', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'vllm-overflow',
      protocol: 'openai',
      model: 'qwen4-35b',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const create = vi.fn(async () => {
      throw new KodaXContextOverflowError(
        { contextWindow: 262144, inputTokens: 270000, inputTokensKind: 'exact' },
        'vllm-overflow',
      );
    });
    (provider as unknown as { getClient: () => Promise<{ chat: { completions: { create: typeof create } } }> }).getClient =
      async () => ({ chat: { completions: { create } } });

    await expect(
      provider.stream(
        [{ role: 'user', content: 'Summarize.' }],
        [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
        'System',
        false,
        { toolChoice: 'none' },
      ),
    ).rejects.toBeInstanceOf(KodaXContextOverflowError);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('falls back cleanly when OpenAI Responses endpoint rejects tool_choice="none" with 400', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LocalResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-local';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }
    const provider = new LocalResponsesProvider();
    const seenPayloads: Array<Record<string, unknown>> = [];
    const fakeClient = {
      responses: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          seenPayloads.push(structuredClone(params));
          if (params.tool_choice === 'none') {
            throw Object.assign(new Error("Invalid tool_choice: 'none' not supported"), { status: 400 });
          }
          return {
            id: 'resp_1',
            status: 'completed',
            output: [{
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Responses wrap-up answer.' }],
            }],
            usage: { input_tokens: 120, output_tokens: 20, total_tokens: 140 },
          };
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const result = await provider.complete(
      [{ role: 'user', content: 'Summarize findings.' }],
      [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
      'System prompt',
      false,
      { toolChoice: 'none' },
    );

    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(Array.isArray(seenPayloads[0]?.tools)).toBe(true);
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(Array.isArray(seenPayloads[1]?.tools)).toBe(true);
    expect(result.textBlocks.map(b => b.text).join('')).toBe('Responses wrap-up answer.');
  });

  it('falls back on SSE response.failed and HTTP 400 rejecting tool_choice="none", including under singleAttempt=true without relaxing transient retries', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LocalResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-sse-local';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }
    const provider = new LocalResponsesProvider();
    const seenPayloads: Array<Record<string, unknown>> = [];
    let transient503 = false;
    const fakeClient = {
      responses: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          seenPayloads.push(structuredClone(params));
          if (transient503) {
            throw Object.assign(new Error('Responses 503 unavailable'), { status: 503 });
          }
          if (params.stream) {
            return (async function* () {
              if (params.tool_choice === 'none') {
                yield {
                  type: 'response.failed',
                  response: {
                    id: 'resp_fail',
                    status: 'failed',
                    error: { code: 'invalid_request_error', message: "tool_choice 'none' is not supported" },
                    output: [],
                  },
                };
                return;
              }
              yield {
                type: 'response.completed',
                response: {
                  id: 'resp_ok',
                  status: 'completed',
                  output: [{
                    type: 'message',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'SSE fallback answer.' }],
                  }],
                  usage: { input_tokens: 100, output_tokens: 15, total_tokens: 115 },
                },
              };
            })();
          }
          if (params.tool_choice === 'none') {
            throw Object.assign(new Error("Invalid tool_choice: 'none' not supported"), { status: 400 });
          }
          return {
            id: 'resp_complete_ok',
            status: 'completed',
            output: [{
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Complete fallback answer.' }],
            }],
            usage: { input_tokens: 100, output_tokens: 15, total_tokens: 115 },
          };
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const streamed = await provider.stream(
      [{ role: 'user', content: 'Wrap up.' }],
      [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
      'System',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(streamed.textBlocks.map(b => b.text).join('')).toBe('SSE fallback answer.');

    // FEATURE_347: singleAttempt=true still allows the one-time tool_choice="none" 400 fallback on complete().
    seenPayloads.length = 0;
    const completed = await provider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
      'System',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(seenPayloads).toHaveLength(2);
    expect(seenPayloads[0]?.tool_choice).toBe('none');
    expect(seenPayloads[1]?.tool_choice).toBeUndefined();
    expect(completed.textBlocks.map(b => b.text).join('')).toBe('Complete fallback answer.');

    // Transient 503 still respects singleAttempt=true (1 attempt only).
    seenPayloads.length = 0;
    transient503 = true;
    await expect(
      provider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
        'System',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/Responses 503 unavailable/);
    expect(seenPayloads).toHaveLength(1);
  });

  it.each([
    { code: 'server_error', message: 'internal server error mid-stream', pattern: /internal server error/ },
    { code: 'rate_limit_exceeded', message: 'Rate limit exceeded mid-stream', pattern: /rate limit/i },
  ])('does NOT transparently retry Responses stream after visible text delta was already emitted ($code)', async ({ code, message, pattern }) => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LocalResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = `responses-midstream-fail-${code}`;
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }
    const provider = new LocalResponsesProvider();
    let attempts = 0;
    const fakeClient = {
      responses: {
        create: vi.fn(async () => {
          attempts += 1;
          return (async function* () {
            if (attempts === 1) {
              yield { type: 'response.output_text.delta', delta: 'partial ' };
              yield {
                type: 'response.failed',
                response: {
                  id: 'resp_mid_fail',
                  status: 'failed',
                  error: { code, message },
                  output: [],
                },
              };
              return;
            }
            yield { type: 'response.output_text.delta', delta: 'finished' };
            yield {
              type: 'response.completed',
              response: {
                id: 'resp_ok',
                status: 'completed',
                output: [{
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'finished' }],
                }],
              },
            };
          })();
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const deltas: string[] = [];
    let caughtError: unknown;
    try {
      await provider.stream(
        [{ role: 'user', content: 'Wrap up.' }],
        [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
        'System',
        false,
        {
          toolChoice: 'none',
          onTextDelta: (chunk) => deltas.push(chunk),
        },
      );
    } catch (err) {
      caughtError = err;
    }
    expect(caughtError).toBeInstanceOf(Error);
    expect((caughtError as Error).message).toMatch(pattern);
    if (code === 'rate_limit_exceeded') {
      expect((caughtError as Error).message).not.toMatch(/after \d+ retries/i);
    }
    // Must not transparently retry after emitting visible output to the caller.
    expect(attempts).toBe(1);
    expect(deltas.join('')).toBe('partial ');
  });

  it('preserves AbortError when caller aborts inside onTextDelta and still retries when only unsubscribed thinking deltas occurred', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LocalResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-abort-and-thinking';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }

    // 1. Aborting inside onTextDelta must preserve AbortError (not wrap as KodaXProviderError).
    const abortProvider = new LocalResponsesProvider();
    let abortAttempts = 0;
    const controller = new AbortController();
    const abortClient = {
      responses: {
        create: vi.fn(async () => {
          abortAttempts += 1;
          return (async function* () {
            yield { type: 'response.output_text.delta', delta: 'first chunk' };
            yield { type: 'response.output_text.delta', delta: 'second chunk' };
          })();
        }),
      },
    };
    (abortProvider as unknown as { getClient: () => Promise<typeof abortClient> }).getClient = async () => abortClient;

    let caughtAbort: unknown;
    try {
      await abortProvider.stream(
        [{ role: 'user', content: 'Stream.' }],
        [],
        'System',
        false,
        {
          onTextDelta: () => controller.abort(),
        },
        controller.signal,
      );
    } catch (err) {
      caughtAbort = err;
    }
    expect(abortAttempts).toBe(1);
    expect((caughtAbort as { name?: string })?.name).toBe('AbortError');

    // 2. When caller only subscribes to onTextDelta and server emits unsubscribed
    // thinking delta before rate_limit_exceeded, retry still succeeds cleanly.
    const retryProvider = new LocalResponsesProvider();
    let retryAttempts = 0;
    const retryClient = {
      responses: {
        create: vi.fn(async () => {
          retryAttempts += 1;
          return (async function* () {
            if (retryAttempts === 1) {
              yield { type: 'response.reasoning_summary_text.delta', delta: 'private thinking' };
              yield {
                type: 'response.failed',
                response: {
                  id: 'resp_rl',
                  status: 'failed',
                  error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' },
                  output: [],
                },
              };
              return;
            }
            yield { type: 'response.output_text.delta', delta: 'recovered answer' };
            yield {
              type: 'response.completed',
              response: {
                id: 'resp_ok',
                status: 'completed',
                output: [{
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: 'recovered answer' }],
                }],
              },
            };
          })();
        }),
      },
    };
    (retryProvider as unknown as { getClient: () => Promise<typeof retryClient> }).getClient = async () => retryClient;

    const textDeltas: string[] = [];
    const recovered = await retryProvider.stream(
      [{ role: 'user', content: 'Answer.' }],
      [],
      'System',
      false,
      {
        onTextDelta: (chunk) => textDeltas.push(chunk),
        onRateLimit: () => {},
      },
    );
    expect(retryAttempts).toBe(2);
    expect(textDeltas.join('')).toBe('recovered answer');
    expect(recovered.textBlocks.map(b => b.text).join('')).toBe('recovered answer');
  });

  it('does NOT retry when onTextDelta synchronously throws a 503-shaped error after receiving partial output', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LocalResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-callback-throws';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }
    const provider = new LocalResponsesProvider();
    let attempts = 0;
    const fakeClient = {
      responses: {
        create: vi.fn(async () => {
          attempts += 1;
          return (async function* () {
            yield { type: 'response.output_text.delta', delta: attempts === 1 ? 'partial ' : 'finished' };
            yield {
              type: 'response.completed',
              response: {
                id: `resp_${attempts}`,
                status: 'completed',
                output: [{
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: attempts === 1 ? 'partial ' : 'finished' }],
                }],
              },
            };
          })();
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const deltas: string[] = [];
    await expect(
      provider.stream(
        [{ role: 'user', content: 'Stream.' }],
        [],
        'System',
        false,
        {
          onTextDelta: (chunk) => {
            deltas.push(chunk);
            throw Object.assign(new Error('listener failed'), { status: 503 });
          },
        },
      ),
    ).rejects.toThrow(/listener failed/);
    expect(attempts).toBe(1);
    expect(deltas).toEqual(['partial ']);
  });

  it('does NOT misclassify a post-delta callback error as reasoning_effort rejection in Responses', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class ReasoningResponsesProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-callback-reasoning';
      readonly supportsThinking = true;
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: true,
        reasoningProfile: {
          effortStrategy: 'openai-responses-effort',
          defaultEffort: 'medium',
          supportedEfforts: [{ value: 'medium', isDefault: true }],
        },
      };
    }
    const provider = new ReasoningResponsesProvider();
    let attempts = 0;
    const onReasoningEffortRejected = vi.fn();
    const fakeClient = {
      responses: {
        create: vi.fn(async () => {
          attempts += 1;
          return (async function* () {
            yield { type: 'response.output_text.delta', delta: attempts === 1 ? 'partial ' : 'finished' };
            yield {
              type: 'response.completed',
              response: {
                id: `resp_${attempts}`,
                status: 'completed',
                output: [{
                  type: 'message',
                  role: 'assistant',
                  status: 'completed',
                  content: [{ type: 'output_text', text: attempts === 1 ? 'partial ' : 'finished' }],
                }],
              },
            };
          })();
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const deltas: string[] = [];
    await expect(
      provider.stream(
        [{ role: 'user', content: 'Stream.' }],
        [],
        'System',
        { enabled: true, effort: 'medium' },
        {
          onReasoningEffortRejected,
          onTextDelta: (chunk) => {
            deltas.push(chunk);
            throw Object.assign(new Error('Unsupported parameter: reasoning_effort'), { status: 400 });
          },
        },
      ),
    ).rejects.toThrow(/Unsupported parameter/);
    expect(attempts).toBe(1);
    expect(onReasoningEffortRejected).not.toHaveBeenCalled();
    expect(deltas).toEqual(['partial ']);
  });

  it('does NOT retry Anthropic stream after onThinkingEnd already delivered complete thinking before overloaded_error', async () => {
    vi.stubEnv('TEST_ANTHROPIC_KEY', 'sk-ant-test');
    const provider = createCustomProvider({
      name: 'claude-thinking-end',
      protocol: 'anthropic',
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_ANTHROPIC_KEY',
      supportsThinking: true,
    });
    let attempts = 0;
    const fakeClient = {
      messages: {
        create: vi.fn(async () => {
          attempts += 1;
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'thinking', thinking: '', signature: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'thinking_delta', thinking: 'full reasoning thought' },
              };
              yield { type: 'content_block_stop', index: 0 };
              throw Object.assign(new Error('overloaded_error'), { status: 529 });
            },
          };
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const deliveredThinking: string[] = [];
    await expect(
      provider.stream(
        [{ role: 'user', content: 'Reason.' }],
        [],
        'System',
        true,
        {
          onThinkingEnd: (thinking) => deliveredThinking.push(thinking),
        },
      ),
    ).rejects.toThrow(/overloaded_error/);
    expect(attempts).toBe(1);
    expect(deliveredThinking).toEqual(['full reasoning thought']);
  });

  it('does NOT retry OpenAI Chat or Responses stream when onThinkingEnd synchronously throws a 503 error', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');

    // 1. OpenAI Chat Completions
    const chatProvider = createCustomProvider({
      name: 'openai-chat-thinking-end',
      protocol: 'openai',
      model: 'deepseek-r1',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: true,
    });
    let chatAttempts = 0;
    const chatClient = {
      chat: {
        completions: {
          create: vi.fn(async () => {
            chatAttempts += 1;
            return (async function* () {
              yield { choices: [{ delta: { reasoning_content: 'chat reasoning' }, finish_reason: null }] };
              yield { choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] };
            })();
          }),
        },
      },
    };
    (chatProvider as unknown as { getClient: () => Promise<typeof chatClient> }).getClient = async () => chatClient;

    const chatDelivered: string[] = [];
    await expect(
      chatProvider.stream(
        [{ role: 'user', content: 'Reason.' }],
        [],
        'System',
        true,
        {
          onThinkingEnd: (thinking) => {
            chatDelivered.push(thinking);
            throw Object.assign(new Error('thinking listener failed'), { status: 503 });
          },
        },
      ),
    ).rejects.toThrow(/thinking listener failed/);
    expect(chatAttempts).toBe(1);
    expect(chatDelivered).toEqual(['chat reasoning']);

    // 2. OpenAI Responses
    class ResponsesThinkingEndProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-thinking-end';
      readonly supportsThinking = true;
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: true,
      };
    }
    const responsesProvider = new ResponsesThinkingEndProvider();
    let responsesAttempts = 0;
    const responsesClient = {
      responses: {
        create: vi.fn(async () => {
          responsesAttempts += 1;
          return (async function* () {
            yield {
              type: 'response.completed',
              response: {
                id: `resp_${responsesAttempts}`,
                status: 'completed',
                output: [
                  {
                    type: 'reasoning',
                    id: 'rs_1',
                    summary: [{ type: 'summary_text', text: 'responses reasoning' }],
                  },
                  {
                    type: 'message',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'done' }],
                  },
                ],
              },
            };
          })();
        }),
      },
    };
    (responsesProvider as unknown as { getClient: () => Promise<typeof responsesClient> }).getClient = async () => responsesClient;

    const responsesDelivered: string[] = [];
    await expect(
      responsesProvider.stream(
        [{ role: 'user', content: 'Reason.' }],
        [],
        'System',
        true,
        {
          onThinkingEnd: (thinking) => {
            responsesDelivered.push(thinking);
            throw Object.assign(new Error('responses thinking listener failed'), { status: 503 });
          },
        },
      ),
    ).rejects.toThrow(/responses thinking listener failed/);
    expect(responsesAttempts).toBe(1);
    expect(responsesDelivered).toEqual(['responses reasoning']);
  });

  it('preserves method receiver `this` and live unsubscription on tracked callbacks', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'openai-this-unsub',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async () => (async function* () {
            yield { choices: [{ delta: { content: 'first ' }, finish_reason: null }] };
            yield { choices: [{ delta: { content: 'second' }, finish_reason: 'stop' }] };
          })()),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const receiver: KodaXProviderStreamOptions & { readonly chunks: string[] } = {
      chunks: [],
      onTextDelta(text: string) {
        this.chunks.push(text);
        delete this.onTextDelta;
      },
    };
    const result = await provider.stream([{ role: 'user', content: 'Hi' }], [], 'System', false, receiver);
    expect(result.textBlocks.map(b => b.text).join('')).toBe('first second');
    expect(receiver.chunks).toEqual(['first ']);
  });

  it('does NOT mutate strict tool capability memory or trigger credential recovery when a caller callback throws 400/401', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'openai-callback-isolation',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
      toolCapabilities: { strict: true },
    });
    const seenStrictFlags: Array<boolean | undefined> = [];
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: { tools?: Array<{ function?: { strict?: boolean } }> }) => {
            seenStrictFlags.push(params.tools?.[0]?.function?.strict);
            return (async function* () {
              yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
            })();
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const tool = {
      name: 'read',
      description: 'Read file',
      strict: 'prefer' as const,
      input_schema: { type: 'object' as const, properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
    };

    // 1. Callback throwing a 400 strict-schema error must NOT disable strict mode for the next call.
    await expect(
      provider.stream([{ role: 'user', content: '1' }], [tool], 'System', false, {
        sessionId: 'sess-iso-1',
        onTextDelta: () => {
          throw Object.assign(new Error('unsupported strict schema'), { status: 400 });
        },
      }),
    ).rejects.toThrow(/unsupported strict schema/);

    await provider.stream([{ role: 'user', content: '2' }], [tool], 'System', false, {
      sessionId: 'sess-iso-1',
    });
    expect(seenStrictFlags).toEqual([true, true]);

    // 2. Callback throwing 401 must NOT trigger recoverable credential recovery.
    const recoverRejectedCredential = vi.fn(async () => {});
    const lease = createProviderCredentialLeaseScope({
      allowedProviders: ['openai-callback-isolation'],
      acquire: async () =>
        'kodax-provider-grant-v1:'
        + Buffer.from(
          JSON.stringify({
            provider: 'openai-callback-isolation',
            credential: 'sk-leased-secret',
            recoverable: true,
          }),
        ).toString('base64url'),
      recoverRejectedCredential,
    });
    try {
      await expect(
        runWithProviderCredentialLeaseScope(lease, () =>
          withProviderRequestCredential(provider, 'primary', undefined, () =>
            provider.stream([{ role: 'user', content: '3' }], [], 'System', false, {
              onTextDelta: () => {
                throw Object.assign(new Error('caller unauthorized'), { status: 401 });
              },
            }),
          ),
        ),
      ).rejects.toThrow(/caller unauthorized/);
      expect(recoverRejectedCredential).not.toHaveBeenCalled();
    } finally {
      lease.close();
    }
  });

  it('preserves KodaXContextOverflowError on the final withRateLimit attempt after prior 429 retries', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    class LastAttemptOverflowProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-last-overflow';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
        maxOutputTokens: 16384,
      };
    }
    const provider = new LastAttemptOverflowProvider();
    let attempts = 0;
    const fakeClient = {
      responses: {
        create: vi.fn(async () => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error('Rate limit exceeded'), { status: 429, headers: { 'retry-after': '0' } });
          }
          // 32768 - 27768 - 1000 = 4000 >= 3000 (and < 16384), so this genuinely enters
          // the reduced-max_tokens branch on the final attempt.
          throw Object.assign(
            new Error("This model's maximum context length is 32768 tokens. However, you requested 44152 tokens (27768 in the messages, 16384 in the completion)."),
            { status: 400 },
          );
        }),
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const rateLimitCalls: number[] = [];
    await expect(
      provider.complete([{ role: 'user', content: 'Huge prompt' }], [], 'System', false, {
        onRateLimit: (attempt) => rateLimitCalls.push(attempt),
      }),
    ).rejects.toBeInstanceOf(KodaXContextOverflowError);
    expect(attempts).toBe(3);
    expect(rateLimitCalls).toEqual([1, 2]);
  });

  it('tracks delivered callbacks and isolates listener exceptions on native providers (Mistral stream & complete)', async () => {
    vi.stubEnv('TEST_MISTRAL_KEY', 'sk-mistral');
    const provider = createCustomProvider({
      name: 'mistral-callback-guard',
      protocol: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      apiKeyEnv: 'TEST_MISTRAL_KEY',
      model: 'mistral-large-latest',
    });
    const streamFetch = vi.fn(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    vi.stubGlobal('fetch', streamFetch);
    const streamSeen: string[] = [];
    await expect(
      provider.stream([{ role: 'user', content: 'Hi' }], [], 'System', false, {
        onTextDelta: (text) => {
          streamSeen.push(text);
          throw Object.assign(new Error('listener boom'), { status: 503 });
        },
      }),
    ).rejects.toThrow(/listener boom/);
    expect(streamFetch).toHaveBeenCalledTimes(1);
    expect(streamSeen).toEqual(['partial']);

    const completeFetch = vi.fn(async () => Response.json({
      choices: [{ message: { content: 'done' }, finish_reason: 'stop' }],
    }));
    vi.stubGlobal('fetch', completeFetch);
    const completeSeen: string[] = [];
    await expect(
      provider.complete([{ role: 'user', content: 'Hi' }], [], 'System', false, {
        onTextDelta: (text) => {
          completeSeen.push(text);
          throw Object.assign(new Error('listener boom'), { status: 503 });
        },
      }),
    ).rejects.toThrow(/listener boom/);
    expect(completeFetch).toHaveBeenCalledTimes(1);
    expect(completeSeen).toEqual(['done']);
  });

  it('supports Object.freeze(options) without triggering Proxy invariant errors', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'openai-frozen-opts',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async () => (async function* () {
            yield { choices: [{ delta: { content: 'frozen-ok' }, finish_reason: 'stop' }] };
          })()),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const received: string[] = [];
    const frozenOpts = Object.freeze({
      onTextDelta(text: string) {
        received.push(text);
      },
    });
    const result = await provider.stream([{ role: 'user', content: 'Hi' }], [], 'System', false, frozenOpts);
    expect(result.textBlocks.map(b => b.text).join('')).toBe('frozen-ok');
    expect(received).toEqual(['frozen-ok']);
  });

  it('isolates observer callbacks (onHeartbeat / onReasoningResolved) and request hooks (onRequestPrepared / onProviderStreamEvent)', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'openai-observer-iso',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    let calls = 0;
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async () => {
            calls += 1;
            return (async function* () {
              yield { choices: [{ delta: { content: 'a' }, finish_reason: null }] };
              yield { choices: [{ delta: { content: 'b' }, finish_reason: 'stop' }] };
            })();
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    // 1. onHeartbeat throwing 503 must NOT retry.
    await expect(
      provider.stream([{ role: 'user', content: '1' }], [], 'System', false, {
        onHeartbeat: () => {
          throw Object.assign(new Error('heartbeat 503'), { status: 503 });
        },
      }),
    ).rejects.toThrow(/heartbeat 503/);
    expect(calls).toBe(1);

    // 2. onReasoningResolved throwing 503 must NOT retry.
    await expect(
      provider.stream([{ role: 'user', content: '2' }], [], 'System', false, {
        onReasoningResolved: () => {
          throw Object.assign(new Error('resolved 503'), { status: 503 });
        },
      }),
    ).rejects.toThrow(/resolved 503/);
    expect(calls).toBe(2);

    // 3. onProviderStreamEvent supports dynamic unsubscription via delete.
    const seenEvents: unknown[] = [];
    const liveOpts: KodaXProviderStreamOptions = {
      onProviderStreamEvent(event) {
        seenEvents.push(event);
        delete this.onProviderStreamEvent;
      },
    };
    await provider.stream([{ role: 'user', content: '3' }], [], 'System', false, liveOpts);
    expect(seenEvents).toHaveLength(1);

    // 4. onRequestPrepared throwing 401 must NOT trigger credential recovery or HTTP requests.
    const recoverRejectedCredential = vi.fn(async () => {});
    const lease = createProviderCredentialLeaseScope({
      allowedProviders: ['openai-observer-iso'],
      acquire: async () =>
        'kodax-provider-grant-v1:'
        + Buffer.from(JSON.stringify({
          provider: 'openai-observer-iso',
          credential: 'sk-leased-secret',
          recoverable: true,
        })).toString('base64url'),
      recoverRejectedCredential,
    });
    const callsBeforeHook = calls;
    try {
      await expect(
        runWithProviderCredentialLeaseScope(lease, () =>
          withProviderRequestCredential(provider, 'primary', undefined, () =>
            provider.stream([{ role: 'user', content: '4' }], [], 'System', false, {
              onRequestPrepared: () => {
                throw Object.assign(new Error('prepared 401'), { status: 401 });
              },
            }),
          ),
        ),
      ).rejects.toThrow(/onRequestPrepared hook failed/);
      expect(calls).toBe(callsBeforeHook);
      expect(recoverRejectedCredential).not.toHaveBeenCalled();
    } finally {
      lease.close();
    }
  });

  it('preserves caller-callback provenance across cloud credential redaction and primitive throws on empty Responses deltas', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    // 1. Nested cloud credential redaction must NOT strip caller-callback tag and trigger recovery.
    const provider = createCustomProvider({
      name: 'cloud-redaction-iso',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async () => ({
            choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          })),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;
    const recoverRejectedCredential = vi.fn(async () => {});
    const cloudCarrier = serializeCloudCredential('cloud-redaction-iso', {
      type: 'aws',
      accessKeyId: 'AKIAEXAMPLE123456',
      secretAccessKey: 'super-secret-cloud-key-999',
    });
    const lease = createProviderCredentialLeaseScope({
      allowedProviders: ['cloud-redaction-iso'],
      acquire: async () =>
        'kodax-provider-grant-v1:'
        + Buffer.from(JSON.stringify({
          provider: 'cloud-redaction-iso',
          credential: cloudCarrier,
          recoverable: true,
        })).toString('base64url'),
      recoverRejectedCredential,
    });
    try {
      await expect(
        runWithProviderCredentialLeaseScope(lease, () =>
          withProviderRequestCredential(provider, 'primary', undefined, () =>
            withProviderRequestCredential(provider, 'primary', undefined, () =>
              provider.complete([{ role: 'user', content: 'Hi' }], [], 'System', false, {
                onTextDelta: () => {
                  throw Object.assign(new Error('401 with super-secret-cloud-key-999'), { status: 401 });
                },
              }),
            ),
          ),
        ),
      ).rejects.toThrow(/\[REDACTED_CREDENTIAL\]/);
      expect(recoverRejectedCredential).not.toHaveBeenCalled();
    } finally {
      lease.close();
    }

    // 2. Responses empty delta + primitive throw must NOT drop tool_choice and retry.
    class EmptyDeltaPrimitiveProvider extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-empty-primitive';
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_OPENAI_KEY',
        supportsThinking: false,
      };
    }
    const responsesProvider = new EmptyDeltaPrimitiveProvider();
    let responsesCalls = 0;
    const responsesClient = {
      responses: {
        create: vi.fn(async () => {
          responsesCalls += 1;
          return (async function* () {
            yield { type: 'response.output_text.delta', delta: '' };
            yield { type: 'response.completed', response: { status: 'completed', output: [] } };
          })();
        }),
      },
    };
    (responsesProvider as unknown as { getClient: () => Promise<typeof responsesClient> }).getClient = async () => responsesClient;
    await expect(
      responsesProvider.stream([{ role: 'user', content: 'Hi' }], [], 'System', false, {
        toolChoice: 'none',
        onTextDelta: () => {
          throw 'tool_choice was invalid';
        },
      }),
    ).rejects.toBe('tool_choice was invalid');
    expect(responsesCalls).toBe(1);

    // 3. Structured code='context_length_exceeded' with generic message must NOT drop tool_choice='none' and retry.
    const structuredOverflowCalls: Array<Record<string, unknown>> = [];
    const overflowClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            structuredOverflowCalls.push(params);
            throw Object.assign(new Error('Input rejected.'), {
              status: 400,
              code: 'context_length_exceeded',
            });
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof overflowClient> }).getClient = async () => overflowClient;
    await expect(
      provider.stream([{ role: 'user', content: 'Huge' }], [{ name: 'read', description: 'Read', input_schema: { type: 'object', properties: {} } }], 'System', false, {
        toolChoice: 'none',
      }),
    ).rejects.toBeInstanceOf(KodaXContextOverflowError);
    expect(structuredOverflowCalls).toHaveLength(1);
    expect(structuredOverflowCalls[0]?.tool_choice).toBe('none');
  });

  it('does NOT drop toolChoice="none" when SDK wraps an onResponse hook error in a cause chain', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'openai-onresponse-wrap',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    const requests: Array<Record<string, unknown>> = [];
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return Response.json({
        id: 'chatcmpl-1',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    });
    const opts: KodaXProviderStreamOptions = {
      fetch: mockFetch as typeof globalThis.fetch,
      toolChoice: 'none',
      onResponse() {
        delete this.onResponse;
        throw Object.assign(new Error('local hook 400'), { status: 400 });
      },
    };
    await expect(
      provider.complete(
        [{ role: 'user', content: 'Hi' }],
        [{ name: 'read', description: 'Read', input_schema: { type: 'object', properties: {} } }],
        'System',
        false,
        opts,
      ),
    ).rejects.toThrow(/onResponse/);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tool_choice).toBe('none');
  });

  it('isolates plain-object { status: 401 } across cloud redaction and 401 thrown by onRateLimit/onRetryAfter', async () => {
    vi.stubEnv('TEST_OPENAI_KEY', 'sk-test');
    const provider = createCustomProvider({
      name: 'plain-401-iso',
      protocol: 'openai',
      model: 'gpt-4o',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_OPENAI_KEY',
      supportsThinking: false,
    });
    let mode: 'ok' | '503' = 'ok';
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async () => {
            if (mode === '503') {
              throw Object.assign(new Error('Service unavailable'), { status: 503 });
            }
            return {
              choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            };
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;

    const recoverRejectedCredential = vi.fn(async () => {});
    const cloudCarrier = serializeCloudCredential('plain-401-iso', {
      type: 'api-key',
      key: 'gemini-cloud-secret-999',
    });
    const lease = createProviderCredentialLeaseScope({
      allowedProviders: ['plain-401-iso'],
      acquire: async () =>
        'kodax-provider-grant-v1:'
        + Buffer.from(JSON.stringify({
          provider: 'plain-401-iso',
          credential: cloudCarrier,
          recoverable: true,
        })).toString('base64url'),
      recoverRejectedCredential,
    });
    try {
      // 1. Plain object { status: 401 } redacted under cloud credential must NOT trigger recovery.
      await expect(
        runWithProviderCredentialLeaseScope(lease, () =>
          withProviderRequestCredential(provider, 'primary', undefined, () =>
            withProviderRequestCredential(provider, 'primary', undefined, () =>
              provider.complete([{ role: 'user', content: 'Hi' }], [], 'System', false, {
                onTextDelta: () => {
                  throw { status: 401, detail: 'gemini-cloud-secret-999' };
                },
              }),
            ),
          ),
        ),
      ).rejects.toMatchObject({ status: 401, detail: '[REDACTED_CREDENTIAL]' });
      expect(recoverRejectedCredential).not.toHaveBeenCalled();

      // 2. Upstream 503 where onRetryAfter throws 401 must NOT trigger credential recovery.
      mode = '503';
      await expect(
        runWithProviderCredentialLeaseScope(lease, () =>
          withProviderRequestCredential(provider, 'primary', undefined, () =>
            provider.complete([{ role: 'user', content: 'Hi' }], [], 'System', false, {
              onRetryAfter: () => {
                throw Object.assign(new Error('observer 401'), { status: 401 });
              },
            }),
          ),
        ),
      ).rejects.toThrow(/observer 401/);
      expect(recoverRejectedCredential).not.toHaveBeenCalled();
    } finally {
      lease.close();
    }
  });

  it('preserves prototype getters (e.g. forcedToolName) on options passed to native providers', async () => {
    vi.stubEnv('TEST_MISTRAL_KEY', 'sk-mistral');
    const provider = createCustomProvider({
      name: 'mistral-proto-getter',
      protocol: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      apiKeyEnv: 'TEST_MISTRAL_KEY',
      model: 'mistral-large-latest',
    });
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return Response.json({
        choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      });
    }));

    class ClassOptions implements KodaXProviderStreamOptions {
      #tool = 'judge';
      get forcedToolName(): string {
        return this.#tool;
      }
    }
    await provider.complete(
      [{ role: 'user', content: 'Hi' }],
      [{ name: 'judge', description: 'Judge', input_schema: { type: 'object', properties: {} } }],
      'System',
      false,
      new ClassOptions(),
    );
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.tool_choice).toEqual({ type: 'function', function: { name: 'judge' } });
  });

  it('does not let tool_choice="none" fallback intercept recognized reasoning-effort 400 rejections under singleAttempt=true or normal fallback', async () => {
    vi.stubEnv('TEST_REASONING_TC_KEY', 'sk-test');
    const tools = [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }];

    // 1. Anthropic: recognized effort rejection must NOT drop tool_choice='none' or bypass singleAttempt=true.
    const anthropicPayloads: Array<Record<string, unknown>> = [];
    const anthropicProvider = createCustomProvider({
      name: 'anthropic-reasoning-tc',
      protocol: 'anthropic',
      model: 'claude-opus-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_REASONING_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'native-adaptive',
    });
    const fakeAnthropicClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          anthropicPayloads.push(structuredClone(params));
          if (params.output_config || params.thinking) {
            throw Object.assign(new Error("Invalid reasoning effort: 'high' is not supported for thinking"), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Anthropic fallback preserved tool_choice.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 50, output_tokens: 10 },
          };
        }),
      },
    };
    (anthropicProvider as unknown as { getClient: () => Promise<typeof fakeAnthropicClient> }).getClient = async () => fakeAnthropicClient;

    await expect(
      anthropicProvider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        true,
        { toolChoice: 'none', reasoningEffort: 'high', singleAttempt: true },
      ),
    ).rejects.toThrow(/Invalid reasoning effort/);
    expect(anthropicPayloads).toHaveLength(1);
    expect(anthropicPayloads[0]?.tool_choice).toEqual({ type: 'none' });

    // Under singleAttempt=false, Anthropic falls back across reasoning capabilities while KEEPING tool_choice='none'.
    const anthropicNormalProvider = createCustomProvider({
      name: 'anthropic-reasoning-tc-normal',
      protocol: 'anthropic',
      model: 'claude-opus-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_REASONING_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'native-adaptive',
    });
    const anthropicNormalPayloads: Array<Record<string, unknown>> = [];
    const fakeAnthropicNormalClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          anthropicNormalPayloads.push(structuredClone(params));
          if (params.output_config || params.thinking) {
            throw Object.assign(new Error("Invalid reasoning effort: 'high' is not supported for thinking"), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Anthropic fallback preserved tool_choice.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 50, output_tokens: 10 },
          };
        }),
      },
    };
    (anthropicNormalProvider as unknown as { getClient: () => Promise<typeof fakeAnthropicNormalClient> }).getClient = async () => fakeAnthropicNormalClient;
    const anthropicRes = await anthropicNormalProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none', reasoningEffort: 'high' },
    );
    expect(anthropicRes.textBlocks.map(b => b.text).join('')).toBe('Anthropic fallback preserved tool_choice.');
    expect(anthropicNormalPayloads.length).toBeGreaterThanOrEqual(2);
    expect(anthropicNormalPayloads.every(p => (p.tool_choice as { type?: string } | undefined)?.type === 'none')).toBe(true);

    // 2. OpenAI Chat: recognized reasoning_effort rejection must NOT drop tool_choice='none' or bypass singleAttempt=true.
    const openaiPayloads: Array<Record<string, unknown>> = [];
    const openaiProvider = createCustomProvider({
      name: 'openai-reasoning-tc',
      protocol: 'openai',
      model: 'o3-mini',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_REASONING_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'openai-reasoning',
    });
    const fakeOpenAIClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            openaiPayloads.push(structuredClone(params));
            if (params.reasoning_effort !== undefined) {
              throw Object.assign(new Error("Invalid value for 'reasoning_effort': 'high' is not supported"), { status: 400 });
            }
            return {
              choices: [{ message: { content: 'OpenAI fallback preserved tool_choice.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 50, completion_tokens: 10 },
            };
          }),
        },
      },
    };
    (openaiProvider as unknown as { getClient: () => Promise<typeof fakeOpenAIClient> }).getClient = async () => fakeOpenAIClient;

    await expect(
      openaiProvider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        true,
        { toolChoice: 'none', reasoningEffort: 'high', singleAttempt: true },
      ),
    ).rejects.toThrow(/reasoning_effort/);
    expect(openaiPayloads).toHaveLength(1);
    expect(openaiPayloads[0]?.tool_choice).toBe('none');

    // Under singleAttempt=false, OpenAI falls back to plain request while KEEPING tool_choice='none'.
    const openaiNormalProvider = createCustomProvider({
      name: 'openai-reasoning-tc-normal',
      protocol: 'openai',
      model: 'o3-mini',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_REASONING_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'openai-reasoning',
    });
    const openaiNormalPayloads: Array<Record<string, unknown>> = [];
    const fakeOpenAINormalClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            openaiNormalPayloads.push(structuredClone(params));
            if (params.reasoning_effort !== undefined) {
              throw Object.assign(new Error("Invalid value for 'reasoning_effort': 'high' is not supported"), { status: 400 });
            }
            return {
              choices: [{ message: { content: 'OpenAI fallback preserved tool_choice.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 50, completion_tokens: 10 },
            };
          }),
        },
      },
    };
    (openaiNormalProvider as unknown as { getClient: () => Promise<typeof fakeOpenAINormalClient> }).getClient = async () => fakeOpenAINormalClient;
    const openaiRes = await openaiNormalProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none', reasoningEffort: 'high' },
    );
    expect(openaiRes.textBlocks.map(b => b.text).join('')).toBe('OpenAI fallback preserved tool_choice.');
    expect(openaiNormalPayloads.length).toBeGreaterThanOrEqual(2);
    expect(openaiNormalPayloads.every(p => p.tool_choice === 'none')).toBe(true);

    // 3. OpenAI Responses: recognized reasoning.effort rejection under singleAttempt=true must NOT resend without tool_choice='none'.
    class LocalResponsesReasoning extends KodaXOpenAIResponsesProvider {
      readonly name = 'responses-reasoning-tc';
      readonly supportsThinking = true;
      protected readonly config: KodaXProviderConfig = {
        model: 'gpt-5-mini',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_REASONING_TC_KEY',
        supportsThinking: true,
        reasoningProfile: {
          effortStrategy: 'openai-responses-effort',
          defaultEffort: 'high',
          supportedEfforts: [{ value: 'high', isDefault: true }],
        },
      };
    }
    const responsesPayloads: Array<Record<string, unknown>> = [];
    const responsesProvider = new LocalResponsesReasoning();
    const fakeResponsesClient = {
      responses: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          responsesPayloads.push(structuredClone(params));
          throw Object.assign(new Error("Unsupported value for reasoning.effort: 'high'"), { status: 400 });
        }),
      },
    };
    (responsesProvider as unknown as { getClient: () => Promise<typeof fakeResponsesClient> }).getClient = async () => fakeResponsesClient;

    await expect(
      responsesProvider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        true,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/reasoning\.effort/);
    expect(responsesPayloads).toHaveLength(1);
    expect(responsesPayloads[0]?.reasoning).toEqual({ effort: 'high' });
    expect(responsesPayloads[0]?.tool_choice).toBe('none');
  });

  it('does not let tool_choice="none" fallback intercept Anthropic thinking 400, OpenAI stream_options 400, or unrelated 400s under singleAttempt=true', async () => {
    vi.stubEnv('TEST_STRICT_TC_KEY', 'sk-test');
    const tools = [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }];

    // 1. Anthropic thinking 400 (not matched by learnRejectedControl) keeps tool_choice='none' on normal fallback and stays 1 call on singleAttempt=true.
    const makeAnthropic = (name: string) => {
      const payloads: Array<Record<string, unknown>> = [];
      const provider = createCustomProvider({
        name,
        protocol: 'anthropic',
        model: 'claude-custom-budget',
        baseUrl: 'https://local.invalid',
        apiKeyEnv: 'TEST_STRICT_TC_KEY',
        supportsThinking: true,
        reasoningCapability: 'native-budget',
      });
      const fakeClient = {
        messages: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            payloads.push(structuredClone(params));
            if (params.thinking) {
              throw Object.assign(new Error('thinking unsupported for this model'), { status: 400 });
            }
            return {
              content: [{ type: 'text', text: 'Anthropic thinking fallback ok.' }],
              stop_reason: 'end_turn',
              usage: { input_tokens: 20, output_tokens: 5 },
            };
          }),
        },
      };
      (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;
      return { provider, payloads };
    };

    const anthNormal = makeAnthropic('anth-thinking-normal');
    const anthRes = await anthNormal.provider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none' },
    );
    expect(anthRes.textBlocks.map(b => b.text).join('')).toBe('Anthropic thinking fallback ok.');
    expect(anthNormal.payloads).toHaveLength(2);
    expect(anthNormal.payloads.every(p => (p.tool_choice as { type?: string } | undefined)?.type === 'none')).toBe(true);

    const anthSingle = makeAnthropic('anth-thinking-single');
    await expect(
      anthSingle.provider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        true,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/thinking unsupported/);
    expect(anthSingle.payloads).toHaveLength(1);

    // 1b. Anthropic stream() thinking 400 must likewise preserve tool_choice='none' (normal) and stay 1 call (singleAttempt=true).
    const makeAnthropicStream = (name: string) => {
      const payloads: Array<Record<string, unknown>> = [];
      const provider = createCustomProvider({
        name,
        protocol: 'anthropic',
        model: 'claude-custom-budget-stream',
        baseUrl: 'https://local.invalid',
        apiKeyEnv: 'TEST_STRICT_TC_KEY',
        supportsThinking: true,
        reasoningCapability: 'native-budget',
      });
      const fakeClient = {
        messages: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            payloads.push(structuredClone(params));
            if (params.thinking) {
              throw Object.assign(new Error('thinking unsupported for this model'), { status: 400 });
            }
            return {
              async *[Symbol.asyncIterator]() {
                yield { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } };
                yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
                yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic stream thinking fallback ok.' } };
                yield { type: 'content_block_stop', index: 0 };
                yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } };
                yield { type: 'message_stop' };
              },
            };
          }),
        },
      };
      (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;
      return { provider, payloads };
    };

    const anthStreamNormal = makeAnthropicStream('anth-thinking-stream-normal');
    const anthStreamRes = await anthStreamNormal.provider.stream(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none' },
    );
    expect(anthStreamRes.textBlocks.map(b => b.text).join('')).toBe('Anthropic stream thinking fallback ok.');
    expect(anthStreamNormal.payloads).toHaveLength(2);
    expect(anthStreamNormal.payloads.every(p => (p.tool_choice as { type?: string } | undefined)?.type === 'none')).toBe(true);

    const anthStreamSingle = makeAnthropicStream('anth-thinking-stream-single');
    await expect(
      anthStreamSingle.provider.stream(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        true,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/thinking unsupported/);
    expect(anthStreamSingle.payloads).toHaveLength(1);

    // 1c. Anthropic "Unsupported parameter: tool_choice" must STILL trigger tool_choice='none' fallback (not misclassified as reasoning error).
    const anthTcParamPayloads: Array<Record<string, unknown>> = [];
    const anthTcParamProvider = createCustomProvider({
      name: 'anth-tc-unsupported-param',
      protocol: 'anthropic',
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: false,
    });
    const fakeAnthTcParamClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          anthTcParamPayloads.push(structuredClone(params));
          if ((params.tool_choice as { type?: string } | undefined)?.type === 'none') {
            throw Object.assign(new Error('Unsupported parameter: tool_choice'), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Anthropic tool_choice param fallback ok.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        }),
      },
    };
    (anthTcParamProvider as unknown as { getClient: () => Promise<typeof fakeAnthTcParamClient> }).getClient = async () => fakeAnthTcParamClient;
    const anthTcParamRes = await anthTcParamProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      false,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(anthTcParamRes.textBlocks.map(b => b.text).join('')).toBe('Anthropic tool_choice param fallback ok.');
    expect(anthTcParamPayloads).toHaveLength(2);
    expect(anthTcParamPayloads[0]?.tool_choice).toEqual({ type: 'none' });
    expect(anthTcParamPayloads[1]?.tool_choice).toBeUndefined();

    // 2. OpenAI Chat stream() stream_options 400 keeps tool_choice='none' on normal fallback and stays 1 call on singleAttempt=true.
    const makeOpenAIStreamOpts = (name: string) => {
      const payloads: Array<Record<string, unknown>> = [];
      const provider = createCustomProvider({
        name,
        protocol: 'openai',
        model: 'qwen-local-streamopts',
        baseUrl: 'https://local.invalid/v1',
        apiKeyEnv: 'TEST_STRICT_TC_KEY',
        supportsThinking: false,
      });
      const fakeClient = {
        chat: {
          completions: {
            create: vi.fn(async (params: Record<string, unknown>) => {
              payloads.push(structuredClone(params));
              if (params.stream_options) {
                throw Object.assign(new Error('unsupported parameter: stream_options'), { status: 400 });
              }
              return {
                async *[Symbol.asyncIterator]() {
                  yield { choices: [{ delta: { content: 'Stream opts fallback ok.' }, finish_reason: 'stop' }] };
                },
              };
            }),
          },
        },
      };
      (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;
      return { provider, payloads };
    };

    const oaiNormal = makeOpenAIStreamOpts('oai-streamopts-normal');
    const oaiRes = await oaiNormal.provider.stream(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      false,
      { toolChoice: 'none' },
    );
    expect(oaiRes.textBlocks.map(b => b.text).join('')).toBe('Stream opts fallback ok.');
    expect(oaiNormal.payloads).toHaveLength(2);
    expect(oaiNormal.payloads.every(p => p.tool_choice === 'none')).toBe(true);

    const oaiSingle = makeOpenAIStreamOpts('oai-streamopts-single');
    await expect(
      oaiSingle.provider.stream(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/stream_options/);
    expect(oaiSingle.payloads).toHaveLength(1);

    // 3. Unrelated non-tool_choice HTTP 400 (content policy) under singleAttempt=true stays strictly at 1 HTTP request.
    const policyPayloads: Array<Record<string, unknown>> = [];
    const policyProvider = createCustomProvider({
      name: 'oai-policy-400-single',
      protocol: 'openai',
      model: 'qwen-local',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: false,
    });
    const fakePolicyClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            policyPayloads.push(structuredClone(params));
            throw Object.assign(new Error('invalid_request_error: content policy violation'), { status: 400 });
          }),
        },
      },
    };
    (policyProvider as unknown as { getClient: () => Promise<typeof fakePolicyClient> }).getClient = async () => fakePolicyClient;
    await expect(
      policyProvider.complete(
        [{ role: 'user', content: 'Wrap up.' }],
        tools,
        'System',
        false,
        { toolChoice: 'none', singleAttempt: true },
      ),
    ).rejects.toThrow(/content policy violation/);
    expect(policyPayloads).toHaveLength(1);
  });

  it('degrades Anthropic output_config and non-"unsupported" thinking 400s while preserving tool_choice="none", and allows explicit tool_choice+thinking fallback', async () => {
    vi.stubEnv('TEST_STRICT_TC_KEY', 'sk-test');
    const tools = [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }];

    // 1. Anthropic output_config 400 (native-adaptive) degrades reasoning while preserving tool_choice='none' in 2 calls.
    const outCfgPayloads: Array<Record<string, unknown>> = [];
    const outCfgProvider = createCustomProvider({
      name: 'anth-output-config-tc',
      protocol: 'anthropic',
      model: 'claude-opus-4-6',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'native-adaptive',
    });
    const fakeOutCfgClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          outCfgPayloads.push(structuredClone(params));
          if (params.output_config) {
            throw Object.assign(new Error('Unsupported parameter: output_config'), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Output config fallback preserved tool_choice.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        }),
      },
    };
    (outCfgProvider as unknown as { getClient: () => Promise<typeof fakeOutCfgClient> }).getClient = async () => fakeOutCfgClient;
    const outCfgRes = await outCfgProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      { enabled: true, mode: 'balanced', depth: 'high', effort: 'high' },
      { toolChoice: 'none' },
    );
    expect(outCfgRes.textBlocks.map(b => b.text).join('')).toBe('Output config fallback preserved tool_choice.');
    expect(outCfgPayloads).toHaveLength(2);
    expect(outCfgPayloads.every(p => (p.tool_choice as { type?: string } | undefined)?.type === 'none')).toBe(true);

    // 2. Anthropic non-"unsupported" thinking 400 ("thinking is not supported") degrades cleanly while preserving tool_choice='none'.
    const notSupportedPayloads: Array<Record<string, unknown>> = [];
    const notSupportedProvider = createCustomProvider({
      name: 'anth-thinking-not-supported-tc',
      protocol: 'anthropic',
      model: 'claude-budget-ns',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'native-budget',
    });
    const fakeNotSupportedClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          notSupportedPayloads.push(structuredClone(params));
          if (params.thinking) {
            throw Object.assign(new Error('thinking is not supported by this model'), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Degraded thinking cleanly.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        }),
      },
    };
    (notSupportedProvider as unknown as { getClient: () => Promise<typeof fakeNotSupportedClient> }).getClient = async () => fakeNotSupportedClient;
    const notSupportedRes = await notSupportedProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none' },
    );
    expect(notSupportedRes.textBlocks.map(b => b.text).join('')).toBe('Degraded thinking cleanly.');
    expect(notSupportedPayloads).toHaveLength(2);
    expect(notSupportedPayloads.every(p => (p.tool_choice as { type?: string } | undefined)?.type === 'none')).toBe(true);

    // 3. Explicit tool_choice rejection mentioning "thinking" still falls back under singleAttempt=true.
    const tcWithThinkingPayloads: Array<Record<string, unknown>> = [];
    const tcWithThinkingProvider = createCustomProvider({
      name: 'anth-tc-with-thinking',
      protocol: 'anthropic',
      model: 'claude-budget-tc',
      baseUrl: 'https://local.invalid',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: true,
      reasoningCapability: 'native-budget',
    });
    const fakeTcWithThinkingClient = {
      messages: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          tcWithThinkingPayloads.push(structuredClone(params));
          if ((params.tool_choice as { type?: string } | undefined)?.type === 'none') {
            throw Object.assign(new Error("Unsupported tool_choice: 'none' when thinking is enabled"), { status: 400 });
          }
          return {
            content: [{ type: 'text', text: 'Dropped tool_choice when thinking enabled.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        }),
      },
    };
    (tcWithThinkingProvider as unknown as { getClient: () => Promise<typeof fakeTcWithThinkingClient> }).getClient = async () => fakeTcWithThinkingClient;
    const tcWithThinkingRes = await tcWithThinkingProvider.complete(
      [{ role: 'user', content: 'Wrap up.' }],
      tools,
      'System',
      true,
      { toolChoice: 'none', singleAttempt: true },
    );
    expect(tcWithThinkingRes.textBlocks.map(b => b.text).join('')).toBe('Dropped tool_choice when thinking enabled.');
    expect(tcWithThinkingPayloads).toHaveLength(2);
    expect(tcWithThinkingPayloads[1]?.tool_choice).toBeUndefined();
  });

  it.each([
    'stream_options is not supported',
    'Unrecognized request argument supplied: stream_options',
  ])('keeps tool_choice="none" when OpenAI Chat stream() rejects stream_options with "%s"', async (errText) => {
    vi.stubEnv('TEST_STRICT_TC_KEY', 'sk-test');
    const tools = [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }];
    const payloads: Array<Record<string, unknown>> = [];
    const provider = createCustomProvider({
      name: `oai-streamopts-variant-${errText.slice(0, 8)}`,
      protocol: 'openai',
      model: 'qwen-local',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: false,
    });
    const fakeClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            payloads.push(structuredClone(params));
            if (params.stream_options) {
              throw Object.assign(new Error(errText), { status: 400 });
            }
            return {
              async *[Symbol.asyncIterator]() {
                yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
              },
            };
          }),
        },
      },
    };
    (provider as unknown as { getClient: () => Promise<typeof fakeClient> }).getClient = async () => fakeClient;
    const res = await provider.stream([{ role: 'user', content: 'Wrap up.' }], tools, 'System', false, { toolChoice: 'none' });
    expect(res.textBlocks.map(b => b.text).join('')).toBe('ok');
    expect(payloads).toHaveLength(2);
    expect(payloads.every(item => item.tool_choice === 'none')).toBe(true);
  });

  it('preserves typed KodaXContextOverflowError capacity facts without triggering tool_choice="none" fallback', async () => {
    vi.stubEnv('TEST_STRICT_TC_KEY', 'sk-test');
    const tools = [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }];
    const overflowPayloads: Array<Record<string, unknown>> = [];
    const overflowProvider = createCustomProvider({
      name: 'oai-typed-overflow-tc',
      protocol: 'openai',
      model: 'qwen-local',
      baseUrl: 'https://local.invalid/v1',
      apiKeyEnv: 'TEST_STRICT_TC_KEY',
      supportsThinking: false,
    });
    const fakeOverflowClient = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            overflowPayloads.push(structuredClone(params));
            const err = new KodaXContextOverflowError(
              { inputTokens: 200_000, contextWindow: 128_000, inputTokensKind: 'exact' },
              'oai-typed-overflow-tc',
            );
            Object.assign(err, { status: 400, message: 'Context overflow near tool_choice' });
            throw err;
          }),
        },
      },
    };
    (overflowProvider as unknown as { getClient: () => Promise<typeof fakeOverflowClient> }).getClient = async () => fakeOverflowClient;
    let caught: unknown;
    try {
      await overflowProvider.complete([{ role: 'user', content: 'Wrap up.' }], tools, 'System', false, { toolChoice: 'none', singleAttempt: true });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(KodaXContextOverflowError);
    expect((caught as KodaXContextOverflowError).capacity).toEqual({
      inputTokens: 200_000,
      contextWindow: 128_000,
      inputTokensKind: 'exact',
    });
    expect(overflowPayloads).toHaveLength(1);
  });
});
