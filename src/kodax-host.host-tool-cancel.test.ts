import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  createCustomProvider,
  registerModelProvider,
  type KodaXMessage,
} from '@kodax-ai/llm';

import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../packages/llm/src/providers/capability-profile.js';
import { connectHostRpc, type HostRpcClient } from './host-protocol/client.js';
import { HostProtocolError } from './host-protocol/codec.js';
import {
  createKodaXHostClient,
  createRequestId,
  type HostToolCall,
  type KodaXHostClient,
} from './host-protocol/host-client.js';
import { createKodaXHost, openKodaXHost } from './kodax-host.js';
import type { RuntimeHostCore } from './runtime-daemon/host-core.js';
import { attachHostStdio, dialHostStdio } from './runtime-daemon/host-stdio.js';

type TransportKind = 'memory' | 'stdio';

function extractToolResults(messages: readonly KodaXMessage[]): Map<string, string> {
  const results = new Map<string, string>();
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
      results.set(block.tool_use_id, text);
    }
  }
  return results;
}

describe.each(['memory', 'stdio'] as const)('host_tool per-tool timeoutMs and lease.cancel (%s)', (transport: TransportKind) => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  }, 60_000);

  async function startFixture(toolName: string, toolInput: Record<string, unknown> = {}) {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), `kodax-host-tool-cancel-${transport}-`)));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined));

    const providerName = `host-tool-cancel-${transport}-${randomUUID().slice(0, 8)}`;
    const observedResults = new Map<string, string>();
    let turn = 0;

    vi.stubEnv('KODAX_HOST_TOOL_CANCEL_KEY', 'offline');
    registerModelProvider(providerName, () => {
      const provider = createCustomProvider({
        name: providerName,
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://host-tool-cancel.invalid',
        apiKeyEnv: 'KODAX_HOST_TOOL_CANCEL_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((tool) => tool.name === toolName)) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        for (const [id, text] of extractToolResults(messages)) {
          observedResults.set(id, text);
        }
        turn += 1;
        if (turn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'tool-call-1', name: toolName, input: toolInput }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: 'Finished after tool call.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const home = path.join(rootDir, '.kodax');
    let client: KodaXHostClient<'local'>;
    if (transport === 'memory') {
      const host = await createKodaXHost({ home, defaultProvider: providerName, defaultModel: 'fixture' });
      cleanups.push(() => host.close());
      client = await host.connect({ client: { name: 'cancel-test-memory', version: '1.0.0' } });
      cleanups.push(() => client.close());
    } else {
      let core: RuntimeHostCore | undefined;
      const host = await openKodaXHost(
        { home, defaultProvider: providerName, defaultModel: 'fixture' },
        { serve: (served) => { core = served; } },
      );
      let closed = false;
      const open = async (): Promise<HostRpcClient> => {
        if (closed || core === undefined) {
          throw new HostProtocolError('unavailable', 'This Host has closed.', { reason: 'host_closed', retryable: false });
        }
        const toHost = new PassThrough();
        const fromHost = new PassThrough();
        core.addListener(attachHostStdio(core, toHost, fromHost).listener);
        return connectHostRpc(dialHostStdio(fromHost, toHost), {
          client: { name: 'cancel-test-stdio', version: '1.0.0', instanceId: `cancel-stdio-${randomUUID()}` },
        });
      };
      client = await createKodaXHostClient<'local'>({ open });
      cleanups.push(() => client.close());
      cleanups.push(async () => {
        closed = true;
        await host.close();
      });
    }

    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: 'fixture', toolMode: 'direct' },
    });

    return { client, sessionId: session.id, observedResults };
  }

  it('honors per-tool timeoutMs over default timeout and checks timeoutMs in lease.register idempotency', async () => {
    // Process default is 250ms, while the tool declares 5_000ms.
    vi.stubEnv('KODAX_REVERSE_CALL_TIMEOUT_MS', '250');
    const { client, sessionId, observedResults } = await startFixture('slow_report');

    const leaseRequestId = createRequestId();
    const baseTool = {
      name: 'slow_report',
      description: 'Generate a report slower than the default timeout',
      inputSchema: { type: 'object', properties: {} },
      sideEffect: 'none' as const,
    };

    const { lease } = await client.call('lease.register', {
      requestId: leaseRequestId,
      kind: 'host_tool',
      tools: [{ ...baseTool, timeoutMs: 5_000 }],
    });
    expect(lease.kind).toBe('host_tool');
    if (lease.kind === 'host_tool') {
      expect(lease.tools[0]?.timeoutMs).toBe(5_000);
    }

    // Same requestId + same timeoutMs is idempotent.
    const repeat = await client.call('lease.register', {
      requestId: leaseRequestId,
      kind: 'host_tool',
      tools: [{ ...baseTool, timeoutMs: 5_000 }],
    });
    expect(repeat.lease).toEqual(lease);

    // Same requestId + different timeoutMs (or omitted) is a conflict.
    await expect(client.call('lease.register', {
      requestId: leaseRequestId,
      kind: 'host_tool',
      tools: [{ ...baseTool, timeoutMs: 10_000 }],
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });
    await expect(client.call('lease.register', {
      requestId: leaseRequestId,
      kind: 'host_tool',
      tools: [baseTool],
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    client.answerToolCalls(async (_call, { signal }) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 450);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(signal.reason);
        }, { once: true });
      });
      return { content: 'report-ready' };
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Run slow report',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: 'Finished after tool call.' });
    expect(observedResults.get('tool-call-1')).toContain('report-ready');
  }, 30_000);

  it('delivers lease.cancel with reason run_stopped and aborts signal on run.stop', async () => {
    const { client, sessionId } = await startFixture('long_stop_op');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'long_stop_op',
        description: 'Waits for run.stop cancellation',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'non_idempotent',
        timeoutMs: 60_000,
      }],
    });

    let startedCall: HostToolCall | undefined;
    let capturedSignal: AbortSignal | undefined;
    client.answerToolCalls((call, { signal }) => {
      startedCall = call;
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Start stoppable op',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    await vi.waitFor(() => expect(startedCall).toBeDefined(), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.aborted).toBe(false);

    await client.call('run.stop', { requestId: createRequestId(), runId });

    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'run_stopped' });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 10_000 });
    expect(run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(run.outcome?.status);
    const { call } = await client.call('lease.call.get', { callId: startedCall!.callId });
    expect(call.state).toBe('unknown');
  }, 30_000);

  it('delivers lease.cancel with reason timeout and aborts signal when per-tool timeoutMs expires', async () => {
    const { client, sessionId } = await startFixture('tight_timeout_op');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'tight_timeout_op',
        description: 'Times out at 1s',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'non_idempotent',
        timeoutMs: 1_000,
      }],
    });

    let startedCall: HostToolCall | undefined;
    let capturedSignal: AbortSignal | undefined;
    client.answerToolCalls((call, { signal }) => {
      startedCall = call;
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Start timing out op',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'timeout' });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 10_000 });
    expect(run.outcome?.status).toBe('completed');
    const { call } = await client.call('lease.call.get', { callId: startedCall!.callId });
    expect(call.state).toBe('unknown');
  }, 30_000);

  it('delivers lease.cancel with reason lease_revoked and aborts signal on lease.revoke', async () => {
    const { client, sessionId } = await startFixture('revokable_op');
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'revokable_op',
        description: 'Aborts when lease is revoked',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'non_idempotent',
        timeoutMs: 60_000,
      }],
    });

    let startedCall: HostToolCall | undefined;
    let capturedSignal: AbortSignal | undefined;
    client.answerToolCalls((call, { signal }) => {
      startedCall = call;
      capturedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Start revokable op',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId!;

    await vi.waitFor(() => expect(startedCall).toBeDefined(), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.aborted).toBe(false);

    await client.call('lease.revoke', {
      requestId: createRequestId(),
      kind: 'host_tool',
      leaseId: lease.id,
    });

    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'lease_revoked' });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 10_000 });
    expect(run.outcome?.status).toBe('completed');
    const { call } = await client.call('lease.call.get', { callId: startedCall!.callId });
    expect(call.state).toBe('unknown');
  }, 30_000);

  it('keeps legacy 1-arg answerToolCalls handlers working cleanly', async () => {
    const { client, sessionId, observedResults } = await startFixture('legacy_echo', { msg: 'hello' });
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'legacy_echo',
        description: 'Echoes message',
        inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
        sideEffect: 'none',
      }],
    });

    client.answerToolCalls(async (call) => ({ content: `echo:${String(call.input.msg)}` }));

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Echo hello',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: 'Finished after tool call.' });
    expect(observedResults.get('tool-call-1')).toContain('echo:hello');
  }, 30_000);
});
