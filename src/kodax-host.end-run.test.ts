import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearRuntimeModelProviders, createCustomProvider, registerModelProvider } from '@kodax-ai/llm';
import type { StructuredToolResult } from '@kodax-ai/coding';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../packages/llm/src/providers/capability-profile.js';
import { createKodaXHost } from './kodax-host.js';
import { createRequestId } from './host-protocol/host-client.js';

type ToolCall = { readonly id: string; readonly name: string };

describe('a tool result that ends the Run (Host)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  /** A Host whose model first calls `firstCalls`, then answers in text. */
  async function startHost(firstCalls: readonly ToolCall[]) {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-end-run-host-'));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));
    const sampled = { count: 0 };
    vi.stubEnv('KODAX_END_RUN_HOST_KEY', 'offline');
    registerModelProvider('end-run-host', () => {
      const provider = createCustomProvider({
        name: 'end-run-host',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://end-run-host.invalid',
        apiKeyEnv: 'KODAX_END_RUN_HOST_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((tool) => tool.name === 'mark_quiet')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        sampled.count += 1;
        if (sampled.count === 1) {
          return {
            textBlocks: [{ type: 'text', text: 'Nothing to do.' }],
            thinkingBlocks: [],
            toolBlocks: firstCalls.map((call) => ({ type: 'tool_use' as const, ...call, input: {} })),
            stopReason: 'tool_use',
          };
        }
        return { textBlocks: [{ type: 'text', text: 'Done after the handoff.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      };
      return provider;
    });

    const tool = (name: string, result: StructuredToolResult) => ({
      name,
      description: name,
      sideEffect: 'readonly' as const,
      toClassifierInput: () => '',
      input_schema: { type: 'object' as const, properties: {} },
      handler: async (): Promise<StructuredToolResult> => result,
    });
    const host = await createKodaXHost({
      home: path.join(rootDir, '.kodax'),
      defaultProvider: 'end-run-host',
      defaultModel: 'fixture',
      extensions: [(api) => {
        api.registerTool(tool('mark_quiet', { content: 'Marked quiet.', endRun: { reason: 'quiet' } }));
        api.registerTool(tool('ask_person', { content: 'Needs a person.', handoff: { reason: 'Approve the assignment' } }));
      }],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'end-run-test', version: '1.0.0' } });
    cleanups.push(() => client.close());
    // The same two tools, lent by the client through a lease.
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: ['lent_quiet', 'lent_ask'].map((name) => ({
        name, description: name, inputSchema: { type: 'object', properties: {} }, sideEffect: 'none' as const,
      })),
    });
    client.answerToolCalls(async (call) => call.tool === 'lent_quiet'
      ? { content: 'Marked quiet.', endRun: { reason: 'quiet' } }
      : { content: 'Needs a person.', handoff: { reason: 'Approve the assignment' } });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'end-run-host', model: 'fixture', toolMode: 'direct' },
    });
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Check for work',
      leases: { hostTools: lease.id } });
    return { client, sessionId: session.id, runId: input.runId!, sampled };
  }

  it.each(['mark_quiet', 'lent_quiet'])('completes the Run after the batch, with the reason and no further model call (%s)', async (name) => {
    const { client, runId, sampled } = await startHost([{ id: 'quiet-1', name }]);

    const { run } = await client.call('run.wait', { runId, timeoutMs: 8000 });

    expect(run.outcome).toMatchObject({ status: 'completed', signal: 'complete', signalReason: 'quiet', finalText: 'Nothing to do.' });
    expect(sampled.count).toBe(1);
  });

  it.each([
    ['mark_quiet', 'ask_person'],
    ['lent_quiet', 'lent_ask'],
  ])('lets a handoff in the same batch suspend the Run instead of ending it (%s, %s)', async (quiet, ask) => {
    const { client, sessionId, runId, sampled } = await startHost([
      { id: 'quiet-1', name: quiet },
      { id: 'ask-1', name: ask },
    ]);

    const waiting = await vi.waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      if (run.waiting?.kind !== 'handoff') throw new Error('not waiting yet');
      return run.waiting;
    }, { timeout: 8000, interval: 25 });
    expect(waiting.reason).toBe('Approve the assignment');
    const { items } = await client.call('interaction.list', { sessionId });
    await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: items[0]!.id,
      response: { kind: 'handoff', status: 'completed' },
    });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 8000 });
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: 'Done after the handoff.' });
    expect(run.outcome?.signalReason).toBeUndefined();
    expect(sampled.count).toBe(2);
  });
});
