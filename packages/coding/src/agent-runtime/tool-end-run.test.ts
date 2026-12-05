import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRuntimeModelProviders, createCustomProvider, registerModelProvider } from '@kodax-ai/llm';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../../llm/src/providers/capability-profile.js';
import { allowAll } from './permission-gate.js';
import { runKodaX } from '../index.js';
import { runLeafAgent } from '../agent.js';
import { registerTool } from '../tools/registry.js';
import type { StructuredToolResult } from '../tools/types.js';

// A root Run uses the managed engine; a child Agent runs on the direct one.
const entries = [
  { engine: 'managed', run: runKodaX, context: {} },
  { engine: 'direct', run: runLeafAgent, context: { systemPromptOverride: 'You check for work.' } },
] as const;

describe('a tool result that ends the Run', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it.each(entries)('completes after the batch without another model call ($engine engine)', async ({ run, context }) => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'kodax-end-run-'));
    cleanups.push(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    cleanups.push(registerTool({
      name: 'mark_quiet_direct',
      description: 'Nothing to do until the next assignment.',
      input_schema: { type: 'object', properties: {} },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async (): Promise<StructuredToolResult> => ({ content: 'Marked quiet.', endRun: { reason: 'quiet' } }),
    }));

    let sampled = 0;
    vi.stubEnv('KODAX_END_RUN_KEY', 'offline');
    registerModelProvider('end-run-provider', () => {
      const provider = createCustomProvider({
        name: 'end-run-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://end-run.invalid',
        apiKeyEnv: 'KODAX_END_RUN_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((tool) => tool.name === 'mark_quiet_direct')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        sampled += 1;
        return sampled === 1
          ? {
              textBlocks: [{ type: 'text', text: 'Nothing to do.' }],
              thinkingBlocks: [],
              toolBlocks: [{ type: 'tool_use', id: 'quiet-1', name: 'mark_quiet_direct', input: {} }],
              stopReason: 'tool_use',
            }
          : { textBlocks: [{ type: 'text', text: 'should not be sampled' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      };
      return provider;
    });

    const result = await run({
      provider: 'end-run-provider',
      model: 'fixture',
      maxIter: 5,
      events: { beforeToolExecute: allowAll },
      context: { ...context, executionCwd: cwd },
    }, 'Check for work.');

    expect(sampled).toBe(1);
    expect(result).toMatchObject({ success: true, signal: 'COMPLETE', signalReason: 'quiet', lastText: 'Nothing to do.' });
    expect(result.interrupted).toBeFalsy();
    expect(result.messages).toContainEqual(expect.objectContaining({
      role: 'user',
      content: [expect.objectContaining({ type: 'tool_result', tool_use_id: 'quiet-1', content: 'Marked quiet.' })],
    }));
  });
});
