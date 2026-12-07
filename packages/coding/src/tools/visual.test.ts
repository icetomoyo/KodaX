import { afterEach, describe, expect, it } from 'vitest';
import { registerCustomProviders } from '@kodax-ai/llm';
import { isVisualImageRouteAvailable, VISUAL_CODING_TOOLS } from './visual.js';
import type { KodaXToolExecutionContext } from '../types.js';

describe('visual tool image route capability', () => {
  afterEach(() => {
    registerCustomProviders([]);
  });

  it('honors per-model multimodalSupport overrides on mixed custom providers', () => {
    registerCustomProviders([
      {
        name: 'kbot-mixed',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKeyEnv: 'KODAX_VISUAL_MIXED_KEY',
        model: 'deepseek-v4-pro',
        imageInput: false,
        models: [
          { id: 'deepseek-v4-pro', multimodalSupport: 'none' },
          { id: 'deepseek-flash', multimodalSupport: 'image-input' },
        ],
      },
      {
        name: 'kbot-vision-default',
        protocol: 'anthropic',
        baseUrl: 'https://api.example.com',
        apiKeyEnv: 'KODAX_VISUAL_DEFAULT_KEY',
        model: 'claude-vision',
        imageInput: true,
        models: [
          { id: 'claude-vision', multimodalSupport: 'image-input' },
          { id: 'text-only', multimodalSupport: 'none' },
        ],
      },
    ]);

    expect(isVisualImageRouteAvailable({ provider: 'kbot-mixed', model: 'deepseek-v4-pro' })).toBe(false);
    expect(isVisualImageRouteAvailable({ provider: 'kbot-mixed', model: 'deepseek-flash' })).toBe(true);
    expect(isVisualImageRouteAvailable({ provider: 'kbot-mixed', model: 'undeclared-model' })).toBe(false);

    expect(isVisualImageRouteAvailable({ provider: 'kbot-vision-default', model: 'claude-vision' })).toBe(true);
    expect(isVisualImageRouteAvailable({ provider: 'kbot-vision-default', model: 'text-only' })).toBe(false);
    expect(isVisualImageRouteAvailable({ provider: 'kbot-vision-default', model: 'undeclared-model' })).toBe(true);
  });

  it('allows visual_inspect when custom provider model supports images and rejects text-only sibling model', async () => {
    registerCustomProviders([
      {
        name: 'kbot-mixed-inspect',
        protocol: 'openai',
        baseUrl: 'https://api.example.com/v1',
        apiKeyEnv: 'KODAX_VISUAL_INSPECT_KEY',
        model: 'deepseek-v4-pro',
        imageInput: false,
        models: [
          { id: 'deepseek-v4-pro', multimodalSupport: 'none' },
          { id: 'deepseek-flash', multimodalSupport: 'image-input' },
        ],
      },
    ]);

    const inspectTool = VISUAL_CODING_TOOLS.find((tool) => tool.name === 'visual_inspect');
    expect(inspectTool).toBeDefined();

    const makeCtx = (model: string): KodaXToolExecutionContext => ({
      backups: new Map(),
      visualObservationOwner: {
        list: () => [],
        get: () => undefined,
        inspect: async () => ({
          observationId: 'obs_1',
          summary: 'inspected',
          content: 'inspected',
        }),
      } as unknown as NonNullable<KodaXToolExecutionContext['visualObservationOwner']>,
      reserveVisualOutput: () => ({ cancel() {} }),
      visualModelSelection: () => ({ provider: 'kbot-mixed-inspect', model }),
    });

    const denied = await inspectTool!.handler({ observation_id: 'obs_1', mode: 'overview' }, makeCtx('deepseek-v4-pro'));
    expect(typeof denied === 'string' && denied).toContain('Visual image route unavailable');

    const allowed = await inspectTool!.handler({ observation_id: 'obs_1', mode: 'overview' }, makeCtx('deepseek-flash'));
    expect(typeof allowed === 'string' ? allowed : JSON.stringify(allowed)).not.toContain('Visual image route unavailable');
  });
});
