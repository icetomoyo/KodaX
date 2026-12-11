import { describe, expect, it, vi } from 'vitest';
import type { KodaXBaseProvider, KodaXProviderStreamOptions, KodaXToolDefinition } from '@kodax-ai/llm';
import { executeNonStreamingFallback } from './non-streaming-fallback.js';
import type { BoundaryTrackerSession } from './boundary-tracker-session.js';

describe('executeNonStreamingFallback', () => {
  it('preserves active tool definitions and forwards toolChoice="none" on wrap-up transport fallback', async () => {
    const complete = vi.fn(async (
      _messages,
      _tools,
      _system,
      _reasoning,
      _options?: KodaXProviderStreamOptions,
    ) => ({
      textBlocks: [{ type: 'text' as const, text: 'Fallback wrap-up text.' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn' as const,
    }));
    const streamProvider = {
      name: 'mock-provider',
      getModel: () => 'mock-model',
      complete,
    } as unknown as KodaXBaseProvider;
    const tools: KodaXToolDefinition[] = [
      { name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } },
    ];
    const boundarySession = {
      beginAttempt: () => 'req-fallback-1',
      markTextDelta: () => {},
      markThinkingDelta: () => {},
    } as unknown as BoundaryTrackerSession;

    const outcome = await executeNonStreamingFallback({
      events: {},
      streamProvider,
      providerMessages: [{ role: 'user', content: 'Wrap up.' }],
      activeToolDefinitions: tools,
      effectiveSystemPrompt: 'System',
      effectiveProviderReasoning: false,
      callerAbortSignal: undefined,
      modelOverride: 'mock-model',
      toolChoice: 'none',
      hardTimeoutMs: 10_000,
      boundarySession,
      emitActiveExtensionEvent: async () => undefined,
      providerName: 'mock-provider',
      attempt: 2,
      responseId: 'resp-1',
      clearStreamTimers: () => {},
    });

    expect(outcome.ok).toBe(true);
    expect(complete).toHaveBeenCalledTimes(1);
    const [, passedTools, , , passedOpts] = complete.mock.calls[0]!;
    expect(passedTools).toEqual(tools);
    expect(passedOpts?.toolChoice).toBe('none');
  });
});
