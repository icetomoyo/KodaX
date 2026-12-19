import { createHash, randomUUID } from 'node:crypto';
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

import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../llm/src/providers/capability-profile.js';
import { connectHostRpc, type HostRpcClient } from './host-protocol/client.js';
import {
  HOST_PROTOCOL,
  HOST_PROTOCOL_REVISION,
  HostProtocolError,
  hostRpcRequest,
  parseHostRpcFrame,
  type HostRpcNotification,
} from './host-protocol/codec.js';
import {
  createKodaXHostClient,
  createRequestId,
  type HostToolCall,
  type HostToolContentBlock,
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

    return { client, sessionId: session.id, observedResults, rootDir };
  }

  function answerWithMissingBlob(client: KodaXHostClient<'local'>, callId: string) {
    return client.call('lease.complete', {
      requestId: createRequestId(), kind: 'host_tool', callId,
      result: { content: [{ type: 'image', blobId: 'b_' + '0'.repeat(64) }] },
    });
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
    await expect(answerWithMissingBlob(client, startedCall!.callId)).resolves.toEqual({ status: 'already_settled' });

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
    await expect(answerWithMissingBlob(client, startedCall!.callId)).resolves.toEqual({ status: 'already_settled' });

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

    // Start the lookup and revoke without yielding. Revocation wins before the filesystem responds.
    const [reply] = await Promise.all([
      answerWithMissingBlob(client, startedCall!.callId),
      client.call('lease.revoke', { requestId: createRequestId(), kind: 'host_tool', leaseId: lease.id }),
    ]);
    expect(reply).toEqual({ status: 'already_settled' });

    await vi.waitFor(() => expect(capturedSignal?.aborted).toBe(true), { timeout: 8_000, interval: 25 });
    expect(capturedSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'lease_revoked' });

    const { run } = await client.call('run.wait', { runId, timeoutMs: 10_000 });
    expect(run.outcome?.status).toBe('completed');
    const { call } = await client.call('lease.call.get', { callId: startedCall!.callId });
    expect(call.state).toBe('unknown');
  }, 30_000);

  it('settles a mixed revision 8 answer within its wire budget and ignores a late missing blob', async () => {
    vi.stubEnv('KODAX_HOST_TOOL_MAX_RESULT_BYTES', '1024');
    const { client, sessionId, rootDir, observedResults } = await startFixture('render_frame');
    expect(client.handshake.revision).toBeGreaterThanOrEqual(8);
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(), kind: 'host_tool',
      tools: [{ name: 'render_frame', description: 'Render a frame', inputSchema: { type: 'object' }, sideEffect: 'none' }],
    });
    const upload = async (owner: string, bytes: Buffer, mediaType: string, commit = true) => {
      const { blobId } = await client.call('blob.begin', {
        requestId: createRequestId(), sessionId: owner, mediaType, byteLength: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      const chunk = 512 * 1024;
      for (let offset = 0; offset < bytes.length; offset += chunk) {
        await client.call('blob.write', {
          requestId: createRequestId(), sessionId: owner, blobId, offset,
          data: bytes.subarray(offset, offset + chunk).toString('base64'),
        });
      }
      if (commit) await client.call('blob.commit', { requestId: createRequestId(), sessionId: owner, blobId });
      return { type: 'image' as const, blobId };
    };

    // Stage one checks the declared type and actual length, never decodes the pixels.
    const frame = await upload(sessionId, Buffer.alloc(10 * 1024 * 1024), 'image/png');
    const { session: other } = await client.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    const jpeg = await upload(sessionId, Buffer.from('jpeg'), 'image/jpeg');
    const gif = await upload(sessionId, Buffer.from('gif'), 'image/gif');
    const webp = await upload(sessionId, Buffer.from('webp'), 'image/webp');
    const missing = { type: 'image' as const, blobId: 'b_' + '0'.repeat(64) };
    const attempts: [HostToolContentBlock[], string, string][] = [
      [[jpeg, await upload(other.id, Buffer.from('foreign'), 'image/png')], 'not_found', 'blob_not_found'],
      [[await upload(sessionId, Buffer.from('part'), 'image/png', false)], 'not_found', 'blob_not_found'],
      [[missing], 'not_found', 'blob_not_found'],
      [[{ type: 'image', blobId: 'a_shot~0' }], 'not_found', 'blob_not_found'],
      [[{ type: 'text', text: 'x'.repeat(1024) }], 'invalid_params', 'invalid_params'],
      [[await upload(sessionId, Buffer.from('text'), 'text/plain')], 'invalid_params', 'attachment_not_image'],
      [[await upload(sessionId, Buffer.from('svg'), 'image/svg+xml')], 'invalid_params', 'attachment_not_image'],
      [[{ ...frame, mediaType: 'image/jpeg' }], 'invalid_params', 'attachment_media_type_mismatch'],
      [[await upload(sessionId, Buffer.alloc(10 * 1024 * 1024 + 1), 'image/png')], 'limit_exceeded', 'blob_too_large'],
      [Array.from({ length: 9 }, () => missing), 'invalid_params', 'too_many_images'],
    ];
    const replies: unknown[] = [];
    let callId = '';
    client.answerToolCalls(async (call) => {
      callId = call.callId;
      // None of the rejected answers may settle the call or discard a valid retry.
      for (const [content] of attempts) {
        replies.push(await client.call('lease.complete', {
          requestId: createRequestId(), kind: 'host_tool', callId, result: { content },
        }).catch((error: unknown) => error));
      }
      return { content: [
        { type: 'text', text: 'preview' },
        { ...frame, mediaType: 'image/png', retention: { slot: 'frame', keepLatest: 2 } },
        jpeg, gif, webp, jpeg, gif, webp, jpeg,
      ] };
    });
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(), sessionId, text: 'Render', leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 10_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(replies).toMatchObject(attempts.map(([, kodaxCode, reason]) => ({ kodaxCode, reason })));
    expect(observedResults.get('tool-call-1')).toContain('preview');
    await expect(answerWithMissingBlob(client, callId)).resolves.toEqual({ status: 'already_settled' });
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

describe('protocol revision 6/7 backward compatibility', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  }, 60_000);

  /** Minimal raw JSON-RPC 2.0 client pinned to an explicit protocol revision (e.g. rev 6). */
  async function connectRawRevisionClient(core: RuntimeHostCore, revision: number) {
    const toHost = new PassThrough();
    const fromHost = new PassThrough();
    core.addListener(attachHostStdio(core, toHost, fromHost).listener);

    let nextId = 1;
    const pending = new Map<number, {
      resolve: (value: Readonly<Record<string, unknown>>) => void;
      reject: (error: unknown) => void;
    }>();
    const notifications: HostRpcNotification[] = [];
    const notificationListeners = new Set<(notification: HostRpcNotification) => void>();

    const link = await dialHostStdio(fromHost, toHost)({
      frame: (text) => {
        const parsed = parseHostRpcFrame(text);
        if (parsed.kind === 'success') {
          const id = parsed.message.id as number;
          pending.get(id)?.resolve(parsed.message.result);
          pending.delete(id);
        } else if (parsed.kind === 'failure') {
          const id = parsed.message.id as number;
          pending.get(id)?.reject(parsed.message.error);
          pending.delete(id);
        } else if (parsed.kind === 'notification') {
          // A rev 6 client simply ignores unknown notifications such as `lease.cancel`.
          notifications.push(parsed.message);
          for (const listener of [...notificationListeners]) listener(parsed.message);
        }
      },
      end: () => {
        for (const [, waiter] of pending) waiter.reject(new Error('link ended'));
        pending.clear();
      },
    });

    const call = (method: string, params?: Readonly<Record<string, unknown>>) =>
      new Promise<Readonly<Record<string, unknown>>>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        link.send(JSON.stringify(hostRpcRequest(id, method, params)));
      });

    const handshake = await call('initialize', {
      protocol: HOST_PROTOCOL,
      revision,
      client: { name: `legacy-rev${revision}-client`, version: '0.7.97', instanceId: `rev${revision}-${randomUUID()}` },
    });

    return {
      handshake,
      call,
      notifications,
      onNotification: (listener: (notification: HostRpcNotification) => void) => {
        notificationListeners.add(listener);
        return () => { notificationListeners.delete(listener); };
      },
      close: () => link.close(),
    };
  }

  it.each([6, 7])('accepts revision %i string results and keeps legacy defaults on a rev 10 Host', async (revision) => {
    expect(HOST_PROTOCOL_REVISION).toBe(10);
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-rev6-compat-')));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined));

    const providerName = `rev6-compat-${randomUUID().slice(0, 8)}`;
    const observedResults = new Map<string, string>();
    let turn = 0;

    vi.stubEnv('KODAX_REV6_COMPAT_KEY', 'offline');
    registerModelProvider(providerName, () => {
      const provider = createCustomProvider({
        name: providerName,
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://rev6-compat.invalid',
        apiKeyEnv: 'KODAX_REV6_COMPAT_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((tool) => tool.name === 'rev6_lookup')) {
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
            toolBlocks: [{ type: 'tool_use', id: 'rev6-call-1', name: 'rev6_lookup', input: { key: 'alpha' } }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: 'rev6 flow finished.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const home = path.join(rootDir, '.kodax');
    let core: RuntimeHostCore | undefined;
    const host = await openKodaXHost(
      { home, defaultProvider: providerName, defaultModel: 'fixture' },
      { serve: (served) => { core = served; } },
    );
    cleanups.push(() => host.close());

    const legacy = await connectRawRevisionClient(core!, revision);
    cleanups.push(() => legacy.close());

    // 1. The Host agrees to the revision the client speaks.
    expect(legacy.handshake.protocol).toBe(HOST_PROTOCOL);
    expect(legacy.handshake.revision).toBe(revision);

    // 2. Session policy and lease.register omitting all rev-7 fields behave identically to rev 6.
    const { session } = await legacy.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
      policy: {
        budget: { maxIter: 5 },
      },
    }) as { session: { id: string } };
    const { policy } = await legacy.call('session.policy.get', { sessionId: session.id }) as {
      policy: Record<string, unknown> | undefined;
    };
    expect(policy?.allowPrivateNetwork).toBeUndefined();
    expect((policy?.budget as Record<string, unknown> | undefined)?.maxTokens).toBeUndefined();
    expect((policy?.budget as Record<string, unknown> | undefined)?.wrapUpOnLastIter).toBeUndefined();

    await legacy.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: 'fixture', toolMode: 'direct' },
    });

    const { lease } = await legacy.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'rev6_lookup',
        description: 'Rev 6 host tool without timeoutMs',
        inputSchema: { type: 'object', properties: { key: { type: 'string' } } },
        sideEffect: 'none',
      }],
    }) as { lease: { id: string; tools: Array<Record<string, unknown>> } };
    expect(lease.tools[0]?.timeoutMs).toBeUndefined();

    const requested = new Promise<{ callId: string; key: unknown }>((resolve) => {
      legacy.onNotification((notification) => {
        if (notification.method !== 'lease.request') return;
        const params = notification.params as { kind?: string; callId?: string; input?: Record<string, unknown> };
        if (params.kind === 'host_tool' && typeof params.callId === 'string') {
          resolve({ callId: params.callId, key: params.input?.key });
        }
      });
    });

    const { input } = await legacy.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Lookup alpha',
      leases: { hostTools: lease.id },
    }) as { input: { runId: string } };

    const { callId, key } = await requested;
    await expect(legacy.call('lease.complete', {
      requestId: createRequestId(), kind: 'host_tool', callId,
      result: { content: [{ type: 'text', text: 'rev8 only' }] },
    })).rejects.toMatchObject({ data: { kodaxCode: 'invalid_params', reason: 'host_tool_blocks_unsupported' } });
    await legacy.call('lease.complete', {
      requestId: createRequestId(), kind: 'host_tool', callId,
      result: { content: `rev6-value:${String(key)}` },
    });

    const { run } = await legacy.call('run.wait', { runId: input.runId, timeoutMs: 10_000 }) as {
      run: { outcome?: { status?: string; code?: string; finalText?: string } };
    };
    expect(run.outcome).toMatchObject({ status: 'completed', finalText: 'rev6 flow finished.' });
    expect(run.outcome?.code).not.toBe('token_limit');
    expect(run.outcome?.code).not.toBe('iteration_limit_wrapped_up');
    expect(observedResults.get('rev6-call-1')).toContain('rev6-value:alpha');
  }, 30_000);

  it('allows a rev 6 client that ignores lease.cancel notifications to stay connected and keep making RPCs', async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-rev6-cancel-')));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined));

    const providerName = `rev6-cancel-${randomUUID().slice(0, 8)}`;
    vi.stubEnv('KODAX_REV6_CANCEL_KEY', 'offline');
    registerModelProvider(providerName, () => {
      const provider = createCustomProvider({
        name: providerName,
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://rev6-cancel.invalid',
        apiKeyEnv: 'KODAX_REV6_CANCEL_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((tool) => tool.name === 'rev6_blocking_tool')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{ type: 'tool_use', id: 'rev6-block-1', name: 'rev6_blocking_tool', input: {} }],
          stopReason: 'tool_use',
        };
      };
      return provider;
    });

    const home = path.join(rootDir, '.kodax');
    let core: RuntimeHostCore | undefined;
    const host = await openKodaXHost(
      { home, defaultProvider: providerName, defaultModel: 'fixture' },
      { serve: (served) => { core = served; } },
    );
    cleanups.push(() => host.close());

    const rev6 = await connectRawRevisionClient(core!, 6);
    cleanups.push(() => rev6.close());
    expect(rev6.handshake.revision).toBe(6);

    const { session } = await rev6.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
    }) as { session: { id: string } };
    await rev6.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: 'fixture', toolMode: 'direct' },
    });

    const { lease } = await rev6.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'rev6_blocking_tool',
        description: 'Blocks until stopped',
        inputSchema: { type: 'object', properties: {} },
        sideEffect: 'non_idempotent',
      }],
    }) as { lease: { id: string } };

    let receivedCallId: string | undefined;
    rev6.onNotification((notification) => {
      // Simulate a rev 6 client: handles `lease.request`, intentionally ignores `lease.cancel`.
      if (notification.method === 'lease.request') {
        const params = notification.params as { kind?: string; callId?: string };
        if (params.kind === 'host_tool') receivedCallId = params.callId;
      }
    });

    const { input } = await rev6.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run blocking tool',
      leases: { hostTools: lease.id },
    }) as { input: { runId: string } };

    await vi.waitFor(() => expect(receivedCallId).toBeDefined(), { timeout: 8_000, interval: 25 });

    // Stopping the Run triggers a `lease.cancel` notification from the Host.
    await rev6.call('run.stop', { requestId: createRequestId(), runId: input.runId });

    await vi.waitFor(() => expect(
      rev6.notifications.some((n) => n.method === 'lease.cancel' && n.params?.callId === receivedCallId),
    ).toBe(true), { timeout: 8_000, interval: 25 });

    // Even after ignoring `lease.cancel`, the rev 6 client remains connected and healthy.
    await expect(rev6.call('ping')).resolves.toEqual({});
    const { run } = await rev6.call('run.wait', { runId: input.runId, timeoutMs: 10_000 }) as {
      run: { stop?: { confirmed?: boolean }; outcome?: { status?: string } };
    };
    expect(run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(run.outcome?.status);
    const { call } = await rev6.call('lease.call.get', { callId: receivedCallId }) as { call: { state: string } };
    expect(call.state).toBe('unknown');
  }, 30_000);
});
