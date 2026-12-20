import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';

import {
  createRuntimeDaemonReverseBridge,
  createRuntimeDaemonReverseBridgeHub,
  type RuntimeDaemonReverseCall,
} from './reverse-bridge.js';

describe('runtime daemon reverse bridge', () => {
  it.each(['operation', 'run'] as const)('rejects stale %s credential replies without detaching the successor', async (kind) => {
    const hub = createRuntimeDaemonReverseBridgeHub();
    const identity = { principalId: 'space', instanceSecret: 's'.repeat(32) };
    const oldNotifications: RuntimeDaemonReverseCall[] = [];
    const newNotifications: RuntimeDaemonReverseCall[] = [];
    const onReplaced = vi.fn();
    const first = hub.attach({ ...identity, connectionId: 'a', onReplaced,
      notify: (notification) => oldNotifications.push(notification) });
    first.bridge.registerCredential({ leaseId: 'scoped', providers: ['openai'], brokerVersion: 2 });
    const target = kind === 'operation'
      ? { kind, operation: 'session.compact' as const, operationId: 'compact-op' }
      : { kind, runId: 'run-1' };
    const input = { leaseId: 'scoped', provider: 'openai', sessionId: 'session-1',
      purpose: 'compaction' as const, target };
    const rejected = expect(first.bridge.acquireScopedCredential(input))
      .rejects.toMatchObject({ code: 'credential_unavailable' });
    const second = hub.attach({ ...identity, connectionId: 'b',
      notify: (notification) => newNotifications.push(notification) });
    try {
      await rejected;
      expect(onReplaced).toHaveBeenCalledTimes(1);
      first.close();
      expect(second.bridge.supplyCredential({
        requestId: readString(oldNotifications[0]?.params, 'callId'), credential: 'stale',
      })).toBe(false);
      const acquired = second.bridge.acquireScopedCredential(input);
      expect(second.bridge.supplyCredential({
        requestId: readString(newNotifications[0]?.params, 'callId'), credential: 'fresh',
      })).toBe(true);
      await expect(acquired).resolves.toBe('fresh');
      expect(oldNotifications).toHaveLength(1);
    } finally {
      first.close();
      second.close();
      hub.close();
    }
  });

  it('recovers a durably dispatched host invocation as unknown without replay', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-host-invocation-'));
    const stateFile = path.join(root, 'invocations.json');
    try {
      const firstHub = createRuntimeDaemonReverseBridgeHub({ invocationStateFile: stateFile });
      const notifications: RuntimeDaemonReverseCall[] = [];
      const first = firstHub.attach({
        principalId: 'space-client',
        connectionId: 'connection-1',
        instanceSecret: 's'.repeat(32),
        notify: (notification) => notifications.push(notification),
      });
      first.bridge.registerHostTools({
        leaseId: 'space-tools',
        tools: [{
          name: 'space_control',
          description: 'Mutate Space state',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
        }],
      });
      const runtime = first.bridge.createHostToolRuntime({
        leaseId: 'space-tools',
        sessionId: 'session-space',
        runId: 'run-space',
      });
      const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
      if (!descriptor) throw new Error('expected host tool descriptor');
      const execution = runtime.executeCapability('mcp', descriptor.capabilityId, {});
      const invocationId = readString(notifications[0]?.params, 'callId');
      expect(first.bridge.getHostToolInvocation(invocationId)).toMatchObject({ state: 'dispatched' });

      const recoveredHub = createRuntimeDaemonReverseBridgeHub({ invocationStateFile: stateFile });
      const recoveredNotifications: RuntimeDaemonReverseCall[] = [];
      const recovered = recoveredHub.attach({
        principalId: 'space-client',
        connectionId: 'connection-2',
        instanceSecret: 's'.repeat(32),
        notify: (notification) => recoveredNotifications.push(notification),
      });
      expect(recovered.bridge.getHostToolInvocation(invocationId)).toMatchObject({ state: 'unknown' });
      expect(recoveredNotifications).toEqual([]);

      recovered.close();
      recoveredHub.close();
      firstHub.close();
      await expect(execution).rejects.toMatchObject({ code: 'host_tool_unknown' });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('resumes a prepared host call for the same authenticated stable client', async () => {
    const hub = createRuntimeDaemonReverseBridgeHub();
    const firstNotifications: RuntimeDaemonReverseCall[] = [];
    const first = hub.attach({
      principalId: 'space-client',
      connectionId: 'connection-1',
      instanceSecret: 's'.repeat(32),
      notify: (notification) => firstNotifications.push(notification),
    });
    first.bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_artifact_create',
        description: 'Create an artifact in Space',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    const runtime = first.bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    await expect(runtime.searchCapabilities('mcp', '', {
      kind: 'tool',
      server: 'db-query-server',
    })).resolves.toEqual([]);
    await expect(runtime.searchCapabilities('mcp', 'space_artifact_create', {
      kind: 'tool',
      server: 'host',
    })).resolves.toEqual([]);
    await expect(runtime.searchCapabilitySnapshot?.('mcp', '', {
      kind: 'tool',
      server: 'host',
    })).resolves.toEqual({
      items: [],
      complete: false,
      freshness: 'unknown',
    });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');
    expect(hub.getRunRequirements('run-space')).toMatchObject({
      hostTools: { leaseId: 'space-tools', state: 'ready' },
    });
    first.close();
    expect(hub.getRunRequirements('run-space')).toMatchObject({
      hostTools: { leaseId: 'space-tools', state: 'waiting_host' },
    });

    const execution = runtime.executeCapability('mcp', descriptor.capabilityId, { title: 'Report' });
    expect(firstNotifications).toEqual([]);
    const resumedNotifications: RuntimeDaemonReverseCall[] = [];
    const resumed = hub.attach({
      principalId: 'space-client',
      connectionId: 'connection-2',
      instanceSecret: 's'.repeat(32),
      notify: (notification) => resumedNotifications.push(notification),
    });
    expect(resumed.bridge.getHostTools('space-tools')).toMatchObject({ id: 'space-tools' });
    expect(hub.getRunRequirements('run-space')).toMatchObject({
      hostTools: { leaseId: 'space-tools', state: 'ready' },
    });
    const invocationId = readString(resumedNotifications[0]?.params, 'callId');
    expect(resumed.bridge.completeHostTool({
      invocationId,
      result: { content: 'artifact-created' },
    })).toBe(true);
    await expect(execution).resolves.toMatchObject({ content: 'artifact-created' });

    const attacker = hub.attach({
      principalId: 'space-client',
      connectionId: 'connection-3',
      instanceSecret: 'x'.repeat(32),
      notify: () => undefined,
    });
    expect(() => attacker.bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space-2',
    })).toThrow(/missing/i);
    attacker.close();
    resumed.close();
    hub.close();
  });

  it('never replays a host call whose dispatch outcome became unknown', async () => {
    const hub = createRuntimeDaemonReverseBridgeHub();
    const notifications: RuntimeDaemonReverseCall[] = [];
    const first = hub.attach({
      principalId: 'space-client',
      connectionId: 'connection-1',
      instanceSecret: 's'.repeat(32),
      notify: (notification) => notifications.push(notification),
    });
    first.bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_control',
        description: 'Mutate Space state',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    const runtime = first.bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');
    const execution = runtime.executeCapability('mcp', descriptor.capabilityId, {});
    expect(notifications).toHaveLength(1);

    first.close();
    await expect(execution).rejects.toMatchObject({ code: 'host_tool_unknown' });
    const resumedNotifications: RuntimeDaemonReverseCall[] = [];
    const resumed = hub.attach({
      principalId: 'space-client',
      connectionId: 'connection-2',
      instanceSecret: 's'.repeat(32),
      notify: (notification) => resumedNotifications.push(notification),
    });
    expect(resumedNotifications).toEqual([]);
    resumed.close();
    hub.close();
  });

  it('delivers scoped credentials in memory and never exposes them in the lease', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    const lease = bridge.registerCredential({
      leaseId: 'credential-space',
      providers: ['openai'],
    });

    const acquired = bridge.acquireCredential({
      leaseId: lease.id,
      provider: 'openai',
      sessionId: 'session-1',
      runId: 'run-1',
    });
    const request = notifications[0];
    expect(request?.method).toBe('lease.request');
    const requestId = readString(request?.params, 'callId');
    expect(JSON.stringify(lease)).not.toContain('secret-value');
    expect(bridge.supplyCredential({ requestId, credential: 'secret-value' })).toBe(true);
    await expect(acquired).resolves.toBe('secret-value');
    expect(bridge.getRunRequirements('run-1')).toMatchObject({
      credential: { leaseId: lease.id, provider: 'openai', state: 'ready' },
    });

    await expect(bridge.acquireCredential({
      leaseId: lease.id,
      provider: 'anthropic',
      sessionId: 'session-1',
      runId: 'run-2',
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
    bridge.close();
  });

  it('does not accept a credential after its lease expires in flight', async () => {
    vi.useFakeTimers();
    try {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
      bridge.registerCredential({
        leaseId: 'credential-expiring',
        providers: ['openai'],
        expiresAt: new Date(Date.now() + 100).toISOString(),
      });
      const acquired = bridge.acquireCredential({
        leaseId: 'credential-expiring',
        provider: 'openai',
        sessionId: 'session-1',
        runId: 'run-1',
      });
      const outcome = acquired.then(
        () => undefined,
        (error: unknown) => error,
      );
      const requestId = readString(notifications[0]?.params, 'callId');

      await vi.advanceTimersByTimeAsync(101);

      expect(bridge.supplyCredential({ requestId, credential: 'too-late' })).toBe(false);
      await expect(outcome).resolves.toMatchObject({ code: 'credential_unavailable' });
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('revokes ephemeral credentials on disconnect but preserves stable leases for resume', () => {
    const hub = createRuntimeDaemonReverseBridgeHub();
    const ephemeral = hub.attach({
      principalId: 'space-client',
      connectionId: 'ephemeral-1',
      notify: () => undefined,
    });
    ephemeral.bridge.registerCredential({
      leaseId: 'ephemeral-credential',
      providers: ['openai'],
      brokerVersion: 2,
    });
    const ephemeralSignal = ephemeral.bridge.credentialSignal('ephemeral-credential');
    ephemeral.close();
    expect(ephemeralSignal?.aborted).toBe(true);
    expect(ephemeral.bridge.getCredential('ephemeral-credential')).toBeUndefined();

    const stable = hub.attach({
      principalId: 'space-client',
      connectionId: 'stable-1',
      instanceSecret: 's'.repeat(32),
      notify: () => undefined,
    });
    stable.bridge.registerCredential({
      leaseId: 'stable-credential',
      providers: ['openai'],
      brokerVersion: 2,
    });
    const stableSignal = stable.bridge.credentialSignal('stable-credential');
    stable.close();
    expect(stableSignal?.aborted).toBe(false);
    const resumed = hub.attach({
      principalId: 'space-client',
      connectionId: 'stable-2',
      instanceSecret: 's'.repeat(32),
      notify: () => undefined,
    });
    expect(resumed.bridge.getCredential('stable-credential')).toMatchObject({
      id: 'stable-credential',
    });
    resumed.close();
    hub.close();
  });

  it('dispatches v2 credential requests with an operation target and no synthetic run', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    const lease = bridge.registerCredential({
      leaseId: 'credential-operation',
      providers: ['openai', 'anthropic'],
      brokerVersion: 2,
    });
    expect(lease).toMatchObject({ brokerVersion: 2 });

    const acquired = bridge.acquireScopedCredential({
      leaseId: lease.id,
      provider: 'anthropic',
      sessionId: 'session-1',
      target: {
        kind: 'operation',
        operation: 'session.compact',
        operationId: 'compact-op-1',
      },
      connectionFingerprint: 'a'.repeat(64),
      purpose: 'compaction',
    });
    const request = notifications[0];
    expect(request?.params).toMatchObject({
      kind: 'credential',
      leaseId: lease.id,
      provider: 'anthropic',
      sessionId: 'session-1',
      target: {
        kind: 'operation',
        operation: 'session.compact',
        operationId: 'compact-op-1',
      },
      connectionFingerprint: 'a'.repeat(64),
      purpose: 'compaction',
    });
    expect(request?.params).not.toHaveProperty('runId');
    expect(bridge.supplyCredential({
      requestId: readString(request?.params, 'callId'),
      credential: 'operation-secret',
    })).toBe(true);
    await expect(acquired).resolves.toBe('operation-secret');
    await expect(bridge.acquireCredential({
      leaseId: lease.id,
      provider: 'openai',
      sessionId: 'session-1',
      runId: 'run-1',
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
    bridge.close();
  });

  it('does not dispatch a credential request for an already-cancelled operation', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    bridge.registerCredential({
      leaseId: 'credential-cancelled-before-acquire',
      providers: ['openai'],
      brokerVersion: 2,
    });
    const controller = new AbortController();
    controller.abort(new Error('cancelled'));

    await expect(bridge.acquireScopedCredential({
      leaseId: 'credential-cancelled-before-acquire',
      provider: 'openai',
      sessionId: 'session-1',
      target: {
        kind: 'operation',
        operation: 'session.compact',
        operationId: 'cancelled-op',
      },
      purpose: 'compaction',
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'credential_unavailable' });
    expect(notifications).toEqual([]);
    bridge.close();
  });

  it('linearizes revocation before a late credential supply', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    bridge.registerCredential({
      leaseId: 'credential-revoked-in-flight',
      providers: ['openai'],
    });
    const acquired = bridge.acquireCredential({
      leaseId: 'credential-revoked-in-flight',
      provider: 'openai',
      sessionId: 'session-1',
      runId: 'run-1',
    });
    const outcome = acquired.then(
      () => undefined,
      (error: unknown) => error,
    );
    const requestId = readString(notifications[0]?.params, 'callId');

    expect(bridge.revokeCredential('credential-revoked-in-flight')).toBe(true);
    expect(bridge.supplyCredential({ requestId, credential: 'too-late' })).toBe(false);
    await expect(outcome).resolves.toMatchObject({ code: 'credential_unavailable' });
    expect(bridge.getRunRequirements('run-1')).toBeUndefined();
    bridge.close();
  });

  it('prunes expired credential leases before registering a replacement', () => {
    vi.useFakeTimers();
    try {
      const bridge = createRuntimeDaemonReverseBridge(() => undefined);
      bridge.registerCredential({
        leaseId: 'credential-renewed',
        providers: ['openai'],
        expiresAt: new Date(Date.now() + 100).toISOString(),
      });
      vi.advanceTimersByTime(101);

      expect(bridge.registerCredential({
        leaseId: 'credential-renewed',
        providers: ['anthropic'],
      })).toMatchObject({ id: 'credential-renewed', providers: ['anthropic'] });
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an active scoped credential signal exactly when the lease expires', async () => {
    vi.useFakeTimers();
    try {
      const bridge = createRuntimeDaemonReverseBridge(() => undefined);
      bridge.registerCredential({
        leaseId: 'credential-active-expiry',
        providers: ['openai'],
        brokerVersion: 2,
        expiresAt: new Date(Date.now() + 100).toISOString(),
      });
      const signal = bridge.credentialSignal('credential-active-expiry');
      expect(signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(101);

      expect(signal?.aborted).toBe(true);
      expect(bridge.getCredential('credential-active-expiry')).toBeUndefined();
      bridge.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('binds host tools to one run and marks disconnect outcomes unknown', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_artifact_create',
        description: 'Create an artifact in Space',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    const runtime = bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');

    const executed = runtime.executeCapability('mcp', descriptor.capabilityId, { title: 'Report' });
    const invocation = notifications.find((item) => item.method === 'lease.request');
    const invocationId = readString(invocation?.params, 'callId');
    expect(() => bridge.completeHostTool({
      invocationId,
      result: {} as never,
    })).toThrow(/content/i);
    expect(bridge.completeHostTool({
      invocationId,
      result: { content: 'artifact-1' },
    })).toBe(true);
    await expect(executed).resolves.toMatchObject({ content: 'artifact-1' });

    const uncertain = runtime.executeCapability('mcp', descriptor.capabilityId, { title: 'Second' });
    bridge.close();
    await expect(uncertain).rejects.toMatchObject({ code: 'host_tool_unknown' });
  });

  it('carries a host tool answer\'s endRun and handoff to the Run, and rejects malformed ones', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    bridge.registerHostTools({
      leaseId: 'duty-tools',
      tools: [{ name: 'duty_mark_quiet', description: 'Mark the duty quiet', inputSchema: { type: 'object' }, sideEffect: 'none' }],
    });
    const runtime = bridge.createHostToolRuntime({ leaseId: 'duty-tools', sessionId: 'session-duty', runId: 'run-duty' });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');

    const executed = runtime.executeCapability('mcp', descriptor.capabilityId, {});
    const invocationId = readString(notifications.find((item) => item.method === 'lease.request')?.params, 'callId');
    expect(() => bridge.completeHostTool({ invocationId, result: { content: 'x', endRun: 'quiet' } as never }))
      .toThrow(/endRun/);
    expect(() => bridge.completeHostTool({ invocationId, result: { content: 'x', handoff: { reason: ' ' } } }))
      .toThrow(/handoff/);
    expect(bridge.completeHostTool({
      invocationId,
      result: { content: 'Marked quiet.', endRun: { reason: 'quiet' }, handoff: { reason: 'Approve the assignment' } },
    })).toBe(true);
    await expect(executed).resolves.toMatchObject({
      endRun: { reason: 'quiet' },
      handoff: { reason: 'Approve the assignment' },
    });
    bridge.close();
  });

  it('rejects lease replacement and classifies post-dispatch transport failures as unknown', async () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {
      throw new Error('transport closed');
    });
    bridge.registerCredential({
      leaseId: 'space-credential',
      providers: ['openai'],
    });
    await expect(bridge.acquireCredential({
      leaseId: 'space-credential',
      provider: 'openai',
      sessionId: 'session-space',
      runId: 'run-space',
    })).rejects.toMatchObject({ code: 'credential_unavailable' });

    bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_control',
        description: 'Control Space',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    expect(() => bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_control',
        description: 'Replace Space control',
        inputSchema: { type: 'object' },
        sideEffect: 'none',
      }],
    })).toThrow(/already registered/i);

    const runtime = bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');

    await expect(runtime.executeCapability('mcp', descriptor.capabilityId, {}))
      .rejects.toMatchObject({ code: 'host_tool_unknown' });
    bridge.close();
  });

  it('revokes host tools from runs that already captured the lease binding', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
    bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_control',
        description: 'Control Space',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    const runtime = bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    const [descriptor] = runtime.listRunTools?.('mcp') ?? [];
    if (!descriptor) throw new Error('expected host tool descriptor');

    expect(bridge.revokeHostTools('space-tools')).toBe(true);
    await expect(runtime.executeCapability('mcp', descriptor.capabilityId, {}))
      .rejects.toMatchObject({ code: 'host_tool_unavailable' });
    expect(notifications).toEqual([]);
    bridge.close();
  });

  it('rejects host tool lease ids with reserved characters', () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {});
    expect(() => bridge.registerHostTools({
      leaseId: 'space:tools',
      tools: [{
        name: 'space_tool',
        description: 'Reserved characters must be rejected',
        inputSchema: { type: 'object' },
        sideEffect: 'none',
      }],
    })).toThrow(/lease ID/i);
    bridge.close();
  });

  it('materializes bound host tools as run-scoped definitions with fail-closed metadata', async () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {});
    const outputSchema = { type: 'object', properties: { report: { type: 'string', description: 'Only disclosed on demand' } } };
    bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [
        {
          name: 'space_artifact_create',
          description: 'Create an artifact in Space',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
            outputSchema,
          sideEffect: 'non_idempotent',
        },
        {
          name: 'space_artifact_read',
          description: 'Read an artifact',
          inputSchema: { type: 'object' },
          sideEffect: 'none',
        },
        {
          name: 'space_verbose',
          description: 'v'.repeat(400),
          inputSchema: { type: 'object' },
          sideEffect: 'idempotent',
        },
      ],
    });
    const runtime = bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    const definitions = runtime.listRunTools?.('mcp') ?? [];
    expect(definitions).toHaveLength(3);
    expect(definitions.find((definition) => definition.name === 'space_artifact_create')?.outputSchema).toEqual(outputSchema);
    expect(definitions.find((definition) => definition.name === 'space_artifact_create')?.hasOutputSchema).toBe(true);
    // Native direct-mode model definitions must still omit outputSchema (only disclosed via mcp_describe or script_exec).
    const { toModelToolDefinition } = await import('@kodax-ai/coding');
    expect(JSON.stringify(definitions.map(toModelToolDefinition))).not.toContain('Only disclosed on demand');
    await expect(runtime.searchCapabilities('mcp', '', { kind: 'tool' })).resolves.toEqual([]);
    await expect(runtime.getCapabilityPromptContext('mcp')).resolves.toBeUndefined();
    await expect(runtime.describeCapability('mcp', 'host:space-tools:space_artifact_create')).resolves.toMatchObject({ outputSchema });
    expect(definitions.find((definition) => definition.name === 'space_artifact_create')).toMatchObject({
      capabilityId: 'host:space-tools:space_artifact_create',
      // A lent write acts outside the workspace, so the Auto reviewer judges it rather than treating it as contained.
      sideEffect: 'mutates-network',
      planModeAllowed: false,
    });
    expect(definitions.find((definition) => definition.name === 'space_artifact_read')).toMatchObject({
      sideEffect: 'readonly',
      planModeAllowed: true,
    });
    const verbose = definitions.find((definition) => definition.name === 'space_verbose');
    // The model reads the whole description the client wrote, as it does for any tool.
    expect(verbose?.description).toBe('v'.repeat(400));
    expect(runtime.listRunTools?.('github') ?? []).toHaveLength(0);

    // Revoking the lease removes the materialized surface fail-closed across
    // every discovery channel (run tools, prompt context, search, describe).
    expect(bridge.revokeHostTools('space-tools')).toBe(true);
    expect(runtime.listRunTools?.('mcp') ?? []).toHaveLength(0);
    await expect(runtime.getCapabilityPromptContext('mcp')).resolves.toBeUndefined();
    await expect(runtime.searchCapabilities('mcp', 'artifact', { kind: 'tool', server: 'host' }))
      .resolves.toHaveLength(0);
    await expect(runtime.describeCapability('mcp', 'host:space-tools:space_artifact_create'))
      .resolves.toBeUndefined();
    bridge.close();  });

  it('validates and projects serialScope and haltSerialScope on host tools', async () => {
    const calls: Array<{ callId: string }> = [];
    const bridge = createRuntimeDaemonReverseBridge((call) => {
      if (call.method === 'lease.request' && call.params.kind === 'host_tool') {
        calls.push({ callId: call.params.callId });
      }
    });
    expect(() => bridge.registerHostTools({
      leaseId: 'bad-scope',
      tools: [{
        name: 'ui_click',
        description: 'Click',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
        serialScope: 'invalid scope with spaces!',
      }],
    })).toThrow(/serialScope/i);

    bridge.registerHostTools({
      leaseId: 'scoped-tools',
      tools: [{
        name: 'ui_click',
        description: 'Click',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
        serialScope: 'desktop.main',
      }],
    });
    const runtime = bridge.createHostToolRuntime({
      leaseId: 'scoped-tools',
      sessionId: 'sess-scoped',
      runId: 'run-scoped',
    });
    const defs = runtime.listRunTools?.('mcp') ?? [];
    expect(defs[0]?.serialScope).toBe('desktop.main');

    const pending = runtime.executeCapability('mcp', 'host:scoped-tools:ui_click', {});
    expect(calls).toHaveLength(1);
    expect(() => bridge.completeHostTool({
      invocationId: calls[0]!.callId,
      result: { content: 'bad', isError: true, haltSerialScope: 'yes' as unknown as boolean },
    })).toThrow(/haltSerialScope/i);
    expect(bridge.completeHostTool({
      invocationId: calls[0]!.callId,
      result: { content: 'window gone', isError: true, haltSerialScope: true },
    })).toBe(true);
    await expect(pending).resolves.toMatchObject({ content: 'window gone', isError: true, haltSerialScope: true });
    bridge.close();
  });

  it('threads scriptCallable from a host tool descriptor onto its run-scoped definition', () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {});
    const tool = (name: string, scriptCallable?: boolean) => ({ name, description: 'Host probe', inputSchema: { type: 'object' },
      sideEffect: 'none' as const, ...(scriptCallable === undefined ? {} : { scriptCallable }) });
    expect(() => bridge.registerHostTools({ leaseId: 'bad-flag',
      tools: [{ ...tool('space_bad'), scriptCallable: 'no' as unknown as boolean }] })).toThrow(/scriptCallable/);
    bridge.registerHostTools({ leaseId: 'flagged', tools: [tool('space_default'), tool('space_cell', true), tool('space_direct', false)] });
    const definitions = bridge.createHostToolRuntime({ leaseId: 'flagged', sessionId: 's', runId: 'r' }).listRunTools?.('mcp') ?? [];
    expect(definitions.map(({ name, scriptCallable }) => ({ name, scriptCallable }))).toEqual([
      { name: 'space_default', scriptCallable: undefined },
      { name: 'space_cell', scriptCallable: true },
      { name: 'space_direct', scriptCallable: false },
    ]);
    expect(definitions[0]).not.toHaveProperty('scriptCallable');
    bridge.close();
  });

  it('threads optional actorPath and actorTurnId onto host_tool lease.request notifications and omits them on root calls', async () => {
    const notifications: RuntimeDaemonReverseCall[] = [];
    const bridge = createRuntimeDaemonReverseBridge(notification => notifications.push(notification));
    bridge.registerHostTools({
      leaseId: 'ui-tools',
      tools: [{
        name: 'emit_surface',
        description: 'Emit UI surface',
        inputSchema: { type: 'object' },
        sideEffect: 'none',
      }],
    });
    const runtime = bridge.createHostToolRuntime({ leaseId: 'ui-tools', sessionId: 'session-1', runId: 'run-1' });

    const rootCall = runtime.executeCapability('mcp', 'host:ui-tools:emit_surface', { id: 'card-1' }, {
      toolCallId: 'call-root',
    });
    const [rootRequest] = notifications;
    expect(rootRequest?.params).toMatchObject({
      kind: 'host_tool',
      leaseId: 'ui-tools',
      tool: 'emit_surface',
      sessionId: 'session-1',
      runId: 'run-1',
      toolCallId: 'call-root',
    });
    expect(rootRequest?.params).not.toHaveProperty('actorPath');
    expect(rootRequest?.params).not.toHaveProperty('actorTurnId');
    bridge.completeHostTool({ invocationId: readString(rootRequest?.params, 'callId'), result: { content: 'ok-root' } });
    await expect(rootCall).resolves.toMatchObject({ content: 'ok-root' });

    const childCall = runtime.executeCapability('mcp', 'host:ui-tools:emit_surface', { id: 'card-2' }, {
      toolCallId: 'call-child',
      actorPath: '/root/worker-a',
      actorTurnId: 'turn-42',
    });
    const childRequest = notifications[1];
    expect(childRequest?.params).toMatchObject({
      kind: 'host_tool',
      leaseId: 'ui-tools',
      tool: 'emit_surface',
      sessionId: 'session-1',
      runId: 'run-1',
      toolCallId: 'call-child',
      actorPath: '/root/worker-a',
      actorTurnId: 'turn-42',
    });
    bridge.completeHostTool({ invocationId: readString(childRequest?.params, 'callId'), result: { content: 'ok-child' } });
    await expect(childCall).resolves.toMatchObject({ content: 'ok-child' });
    bridge.close();
  });

  describe('host tool review facts', () => {
    const deployTool = (reviewFacts?: boolean) => ({
      name: 'deploy_job', description: 'Run a deploy job', inputSchema: { type: 'object' },
      sideEffect: 'non_idempotent' as const, ...(reviewFacts === undefined ? {} : { reviewFacts }),
    });
    const setup = (reviewFacts: boolean | 'absent' = true) => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge(notification => notifications.push(notification));
      bridge.registerHostTools({ leaseId: 'ops', tools: [deployTool(reviewFacts === 'absent' ? undefined : reviewFacts)] });
      const runtime = bridge.createHostToolRuntime({ leaseId: 'ops', sessionId: 'session-ops', runId: 'run-ops' });
      const reviews = () => notifications.filter(call => call.method === 'lease.request' && call.params.kind === 'host_tool_review');
      return { bridge, runtime, notifications, reviews };
    };
    const context = (signal = new AbortController().signal) => ({ signal, toolCallId: 'call-1' });

    it('marks a tool that declares reviewFacts and asks its client what a call acts on', async () => {
      const { bridge, runtime, reviews } = setup();
      expect(runtime.listRunTools?.('mcp')[0]).toMatchObject({ reviewFacts: true });

      const facts = runtime.describeRunTool!('mcp', 'host:ops:deploy_job', { job: 'j-81' }, context());
      const [request] = reviews();
      expect(request?.params).toMatchObject({
        kind: 'host_tool_review', leaseId: 'ops', tool: 'deploy_job',
        sessionId: 'session-ops', runId: 'run-ops', input: { job: 'j-81' },
      });
      expect(bridge.completeHostToolReview({ callId: readString(request?.params, 'callId'), facts: 'deploys build 4417 to production' }))
        .toBe(true);
      await expect(facts).resolves.toBe('deploys build 4417 to production');
      bridge.close();
    });

    it('never asks for a tool that did not declare reviewFacts', async () => {
      const { bridge, runtime, reviews } = setup('absent');
      expect(runtime.listRunTools?.('mcp')[0]).not.toHaveProperty('reviewFacts');
      await expect(runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context())).resolves.toBeUndefined();
      expect(reviews()).toHaveLength(0);
      bridge.close();
    });

    it('rejects a reviewFacts flag that is not a boolean', () => {
      const bridge = createRuntimeDaemonReverseBridge(() => {});
      expect(() => bridge.registerHostTools({ leaseId: 'bad',
        tools: [{ ...deployTool(), reviewFacts: 'yes' as unknown as boolean }] })).toThrow(/reviewFacts/);
      bridge.close();
    });

    it('answers without facts at once while the client is away, without queueing the request', async () => {
      const bridge = createRuntimeDaemonReverseBridge(undefined);
      bridge.registerHostTools({ leaseId: 'ops', tools: [deployTool(true)] });
      const runtime = bridge.createHostToolRuntime({ leaseId: 'ops', sessionId: 's', runId: 'r' });
      await expect(runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context())).resolves.toBeUndefined();
      const notifications: RuntimeDaemonReverseCall[] = [];
      bridge.attachTransport(call => notifications.push(call));
      bridge.getHostTools('ops');
      expect(notifications).toHaveLength(0);
      bridge.close();
    });

    it('settles without facts when the review is aborted or the connection drops', async () => {
      const { bridge, runtime, reviews } = setup();
      const controller = new AbortController();
      const aborted = runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context(controller.signal));
      controller.abort();
      await expect(aborted).resolves.toBeUndefined();
      expect(bridge.completeHostToolReview({ callId: readString(reviews()[0]?.params, 'callId'), facts: 'late' })).toBe(false);

      const dropped = runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context());
      bridge.close();
      await expect(dropped).resolves.toBeUndefined();
    });

    it('fails the review on a client error or an answer that breaks the limits', async () => {
      const { bridge, runtime, reviews } = setup();
      const failed = runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context());
      expect(bridge.completeHostToolReview({ callId: readString(reviews()[0]?.params, 'callId'), error: 'lookup failed' })).toBe(true);
      await expect(failed).rejects.toThrow(/lookup failed/);

      const oversized = runtime.describeRunTool!('mcp', 'host:ops:deploy_job', {}, context());
      const callId = readString(reviews()[1]?.params, 'callId');
      expect(() => bridge.completeHostToolReview({ callId, facts: 'x'.repeat(1025) })).toThrow(/1024/);
      expect(() => bridge.completeHostToolReview({ callId, facts: '  ' })).toThrow(/facts/);
      expect(bridge.completeHostToolReview({ callId, facts: 'ok' })).toBe(true);
      await expect(oversized).resolves.toBe('ok');
      bridge.close();
    });
  });

  it('threads deferLoading from a host tool descriptor onto its run-scoped definition', () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {});
    const tool = (name: string, deferLoading?: boolean) => ({
      name,
      description: 'Host probe',
      inputSchema: { type: 'object' },
      sideEffect: 'none' as const,
      ...(deferLoading === undefined ? {} : { deferLoading }),
    });
    expect(() => bridge.registerHostTools({
      leaseId: 'bad-defer',
      tools: [{ ...tool('space_bad'), deferLoading: 'yes' as unknown as boolean }],
    })).toThrow(/deferLoading/);
    bridge.registerHostTools({
      leaseId: 'deferred-flags',
      tools: [tool('space_default'), tool('space_deferred', true), tool('space_resident', false)],
    });
    const definitions = bridge.createHostToolRuntime({ leaseId: 'deferred-flags', sessionId: 's', runId: 'r' }).listRunTools?.('mcp') ?? [];
    expect(definitions.map(({ name, deferLoading }) => ({ name, deferLoading }))).toEqual([
      { name: 'space_default', deferLoading: undefined },
      { name: 'space_deferred', deferLoading: true },
      { name: 'space_resident', deferLoading: undefined },
    ]);
    expect(definitions[0]).not.toHaveProperty('deferLoading');
    expect(definitions[2]).not.toHaveProperty('deferLoading');
    bridge.close();
  });

  it('omits the Host directory prompt section, reports no MCP capability provider, and keeps lent tools out of mcp_search', async () => {
    const bridge = createRuntimeDaemonReverseBridge(() => {});
    bridge.registerHostTools({
      leaseId: 'space-tools',
      tools: [{
        name: 'space_artifact_create',
        description: 'Create an artifact in Space',
        inputSchema: { type: 'object' },
        sideEffect: 'non_idempotent',
      }],
    });
    const runtime = bridge.createHostToolRuntime({
      leaseId: 'space-tools',
      sessionId: 'session-space',
      runId: 'run-space',
    });
    expect(runtime.hasCapabilityProvider?.('mcp')).toBe(false);
    expect(runtime.hasCapabilityProvider?.('other')).toBe(false);
    await expect(runtime.getCapabilityPromptContext('mcp')).resolves.toBeUndefined();
    await expect(runtime.searchCapabilities('mcp', '', { kind: 'tool' })).resolves.toEqual([]);
    await expect(runtime.searchCapabilities('mcp', '', { kind: 'tool', server: 'host' })).resolves.toEqual([]);
    await expect(runtime.searchCapabilitySnapshot?.('mcp', '', { kind: 'tool', server: 'host' })).resolves.toEqual({
      items: [],
      complete: false,
      freshness: 'unknown',
    });
    expect(runtime.listRunTools?.('mcp').map((tool) => tool.name)).toEqual(['space_artifact_create']);
    await expect(runtime.describeCapability('mcp', 'host:space-tools:space_artifact_create'))
      .resolves.toMatchObject({ name: 'space_artifact_create', server: 'host' });
    bridge.close();
  });

  describe('host tool call correlation (FEATURE_334 D04)', () => {
    it('forwards toolCallId on host_tool lease.request while still completing by callId', async () => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
      bridge.registerHostTools({
        leaseId: 'billing-tools',
        tools: [{
          name: 'billing_refund',
          description: 'Refund a billing charge',
          inputSchema: { type: 'object', properties: { chargeId: { type: 'string' } } },
          sideEffect: 'non_idempotent',
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'billing-tools',
        sessionId: 'session-billing',
        runId: 'run-billing',
      });

      const execution = runtime.executeCapability(
        'mcp',
        'host:billing-tools:billing_refund',
        { chargeId: 'ch_1' },
        { toolCallId: 'call_direct_1' },
      );

      expect(notifications).toHaveLength(1);
      const request = notifications[0];
      expect(request?.method).toBe('lease.request');
      expect(request?.params).toMatchObject({
        kind: 'host_tool',
        leaseId: 'billing-tools',
        sessionId: 'session-billing',
        runId: 'run-billing',
        tool: 'billing_refund',
        toolCallId: 'call_direct_1',
        input: { chargeId: 'ch_1' },
        sideEffect: 'non_idempotent',
      });
      const callId = readString(request?.params, 'callId');
      expect(callId).not.toBe('call_direct_1');

      // Completion remains keyed by callId, never toolCallId.
      expect(bridge.completeHostTool({
        invocationId: 'call_direct_1',
        result: { content: 'wrong-key' },
      })).toBe(false);
      expect(bridge.completeHostTool({
        invocationId: callId,
        result: { content: 'refunded:ch_1' },
      })).toBe(true);
      await expect(execution).resolves.toMatchObject({ content: 'refunded:ch_1' });
      bridge.close();
    });

    it('omits toolCallId from host_tool lease.request when executeCapability receives none', async () => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
      bridge.registerHostTools({
        leaseId: 'billing-tools',
        tools: [{
          name: 'billing_status',
          description: 'Check billing status',
          inputSchema: { type: 'object' },
          sideEffect: 'none',
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'billing-tools',
        sessionId: 'session-billing',
        runId: 'run-billing',
      });

      const withoutOptions = runtime.executeCapability('mcp', 'host:billing-tools:billing_status', {});
      const withSignalOnly = runtime.executeCapability(
        'mcp',
        'host:billing-tools:billing_status',
        {},
        { signal: new AbortController().signal },
      );

      expect(notifications).toHaveLength(2);
      for (const notification of notifications) {
        expect(notification.method).toBe('lease.request');
        expect(notification.params).not.toHaveProperty('toolCallId');
        const callId = readString(notification.params, 'callId');
        expect(bridge.completeHostTool({ invocationId: callId, result: { content: 'ok' } })).toBe(true);
      }
      await expect(withoutOptions).resolves.toMatchObject({ content: 'ok' });
      await expect(withSignalOnly).resolves.toMatchObject({ content: 'ok' });
      bridge.close();
    });

    it('does not attach toolCallId to host_tool_review lease.request', async () => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
      bridge.registerHostTools({
        leaseId: 'ops-tools',
        tools: [{
          name: 'deploy_job',
          description: 'Run a deploy job',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
          reviewFacts: true,
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'ops-tools',
        sessionId: 'session-ops',
        runId: 'run-ops',
      });

      const facts = runtime.describeRunTool!(
        'mcp',
        'host:ops-tools:deploy_job',
        { job: 'j-81' },
        { signal: new AbortController().signal, toolCallId: 'call_review_1' },
      );
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.params).toMatchObject({
        kind: 'host_tool_review',
        tool: 'deploy_job',
      });
      expect(notifications[0]?.params).not.toHaveProperty('toolCallId');

      const callId = readString(notifications[0]?.params, 'callId');
      expect(bridge.completeHostToolReview({ callId, facts: 'deploys build 4417' })).toBe(true);
      await expect(facts).resolves.toBe('deploys build 4417');
      bridge.close();
    });
  });

  describe('per-tool timeoutMs and lease.cancel propagation (FEATURE_337 K03)', () => {
    it('validates per-tool timeoutMs bounds on host tool registration', () => {
      const bridge = createRuntimeDaemonReverseBridge(() => {});
      const baseTool = {
        name: 'long_report',
        description: 'Generate a report',
        inputSchema: { type: 'object' },
        sideEffect: 'none' as const,
      };
      for (const bad of [0, -100, 999, 3_600_001, 1500.5, Number.NaN, '5000' as unknown as number]) {
        expect(() => bridge.registerHostTools({
          leaseId: 'bad-timeout',
          tools: [{ ...baseTool, timeoutMs: bad }],
        })).toThrow(/timeoutMs/i);
      }
      const lease = bridge.registerHostTools({
        leaseId: 'good-timeout',
        tools: [
          { ...baseTool, name: 'min_tool', timeoutMs: 1_000 },
          { ...baseTool, name: 'max_tool', timeoutMs: 3_600_000 },
          { ...baseTool, name: 'default_tool' },
        ],
      });
      expect(lease.tools.map(t => t.timeoutMs)).toEqual([1_000, 3_600_000, undefined]);
      bridge.close();
    });

    it('uses per-tool timeoutMs instead of default timeout and emits lease.cancel on timeout', async () => {
      vi.useFakeTimers();
      vi.stubEnv('KODAX_REVERSE_CALL_TIMEOUT_MS', '3000');
      try {
        const notifications: RuntimeDaemonReverseCall[] = [];
        const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
        bridge.registerHostTools({
          leaseId: 'timed-tools',
          tools: [
            {
              name: 'fast_tool',
              description: 'Times out quickly',
              inputSchema: { type: 'object' },
              sideEffect: 'none',
              timeoutMs: 1_000,
            },
            {
              name: 'slow_tool',
              description: 'Allowed to exceed default timeout',
              inputSchema: { type: 'object' },
              sideEffect: 'none',
              timeoutMs: 10_000,
            },
          ],
        });
        const runtime = bridge.createHostToolRuntime({
          leaseId: 'timed-tools',
          sessionId: 'session-timed',
          runId: 'run-timed',
        });

        const fastCall = runtime.executeCapability('mcp', 'host:timed-tools:fast_tool', {});
        const fastRejected = expect(fastCall).rejects.toMatchObject({ code: 'host_tool_unknown' });
        const slowCall = runtime.executeCapability('mcp', 'host:timed-tools:slow_tool', {});

        const fastCallId = readString(notifications[0]?.params, 'callId');
        const slowCallId = readString(notifications[1]?.params, 'callId');

        // Advance past fast_tool's 1_000 ms timeout; slow_tool must remain active.
        await vi.advanceTimersByTimeAsync(1_000);
        await fastRejected;
        expect(bridge.getHostToolInvocation(fastCallId)?.state).toBe('unknown');
        expect(notifications).toContainEqual({
          method: 'lease.cancel',
          params: { callId: fastCallId, leaseId: 'timed-tools', reason: 'timeout' },
        });

        // Advance past the 3_000 ms process default; slow_tool (10_000 ms) still completes.
        await vi.advanceTimersByTimeAsync(3_000);
        expect(bridge.getHostToolInvocation(slowCallId)?.state).toBe('dispatched');
        expect(bridge.completeHostTool({ invocationId: slowCallId, result: { content: 'slow-ok' } })).toBe(true);
        await expect(slowCall).resolves.toMatchObject({ content: 'slow-ok' });
        bridge.close();
      } finally {
        vi.unstubAllEnvs();
        vi.useRealTimers();
      }
    });

    it('cancels dispatched call with run_stopped when executeCapability signal aborts', async () => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => notifications.push(notification));
      bridge.registerHostTools({
        leaseId: 'abort-tools',
        tools: [{
          name: 'long_op',
          description: 'Long running op',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
          timeoutMs: 120_000,
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'abort-tools',
        sessionId: 'session-abort',
        runId: 'run-abort',
      });

      // Already-aborted signal fails immediately without dispatching lease.request or lease.cancel.
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(runtime.executeCapability('mcp', 'host:abort-tools:long_op', {}, { signal: preAborted.signal }))
        .rejects.toMatchObject({ code: 'host_tool_unavailable' });
      expect(notifications).toHaveLength(0);

      // Dispatched call aborted mid-flight settles as host_tool_unknown and emits lease.cancel.
      const controller = new AbortController();
      const pending = runtime.executeCapability('mcp', 'host:abort-tools:long_op', {}, { signal: controller.signal });
      const pendingRejected = expect(pending).rejects.toMatchObject({ code: 'host_tool_unknown' });
      const callId = readString(notifications[0]?.params, 'callId');

      controller.abort();
      await pendingRejected;
      expect(bridge.getHostToolInvocation(callId)?.state).toBe('unknown');
      expect(notifications[1]).toEqual({
        method: 'lease.cancel',
        params: { callId, leaseId: 'abort-tools', reason: 'run_stopped' },
      });
      // Late completion is ignored after cancellation.
      expect(bridge.completeHostTool({ invocationId: callId, result: { content: 'late' } })).toBe(false);
      bridge.close();
    });

    it('settles undispatched waiting calls as host_tool_unavailable without emitting lease.cancel', async () => {
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge(undefined);
      const transport = bridge.attachTransport((notification) => notifications.push(notification));
      bridge.registerHostTools({
        leaseId: 'queued-tools',
        tools: [{
          name: 'queued_op',
          description: 'Queued op',
          inputSchema: { type: 'object' },
          sideEffect: 'none',
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'queued-tools',
        sessionId: 'session-queued',
        runId: 'run-queued',
      });
      // Detach transport so the call stays prepared / undispatched.
      transport.close();

      const controller = new AbortController();
      const pending = runtime.executeCapability('mcp', 'host:queued-tools:queued_op', {}, { signal: controller.signal });
      const pendingRejected = expect(pending).rejects.toMatchObject({ code: 'host_tool_unavailable' });
      controller.abort();
      await pendingRejected;
      expect(notifications).toEqual([]);
      bridge.close();
    });

    it('cancels in-flight dispatched calls with lease_revoked on revokeHostTools and logs cancel transport errors', async () => {
      let failCancelSend = false;
      const diagnostics: KodaXDiagnostic[] = [];
      const restoreDiagnostics = setKodaXDiagnosticSink((diagnostic) => diagnostics.push(diagnostic));
      const notifications: RuntimeDaemonReverseCall[] = [];
      const bridge = createRuntimeDaemonReverseBridge((notification) => {
        if (notification.method === 'lease.cancel' && failCancelSend) {
          throw new Error('transport write failed');
        }
        notifications.push(notification);
      });
      try {
      bridge.registerHostTools({
        leaseId: 'revokable-tools',
        tools: [{
          name: 'wait_forever',
          description: 'Waits until revoked',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
        }],
      });
      const runtime = bridge.createHostToolRuntime({
        leaseId: 'revokable-tools',
        sessionId: 'session-revoke',
        runId: 'run-revoke',
      });

      const first = runtime.executeCapability('mcp', 'host:revokable-tools:wait_forever', { n: 1 });
      const firstRejected = expect(first).rejects.toMatchObject({ code: 'host_tool_unknown' });
      const firstCallId = readString(notifications[0]?.params, 'callId');

      expect(bridge.revokeHostTools('revokable-tools')).toBe(true);
      await firstRejected;
      expect(bridge.getHostToolInvocation(firstCallId)?.state).toBe('unknown');
      expect(notifications).toContainEqual({
        method: 'lease.cancel',
        params: { callId: firstCallId, leaseId: 'revokable-tools', reason: 'lease_revoked' },
      });

      // Even if transport throws on lease.cancel, settlement still completes cleanly and logs a warning diagnostic.
      bridge.registerHostTools({
        leaseId: 'revokable-tools-2',
        tools: [{
          name: 'wait_forever',
          description: 'Waits until revoked',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
        }],
      });
      const runtime2 = bridge.createHostToolRuntime({
        leaseId: 'revokable-tools-2',
        sessionId: 'session-revoke',
        runId: 'run-revoke-2',
      });
      const second = runtime2.executeCapability('mcp', 'host:revokable-tools-2:wait_forever', { n: 2 });
      const secondRejected = expect(second).rejects.toMatchObject({ code: 'host_tool_unknown' });
      failCancelSend = true;
      expect(() => bridge.revokeHostTools('revokable-tools-2')).not.toThrow();
      await secondRejected;
      expect(diagnostics).toContainEqual(expect.objectContaining({
        source: 'runtime.reverse-bridge',
        level: 'warn',
        message: expect.stringContaining('lease.cancel'),
      }));
      bridge.close();
      } finally {
        restoreDiagnostics();
      }
    });
  });
});

function readString(value: unknown, key: string): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected object');
  const candidate = (value as Record<string, unknown>)[key];
  if (typeof candidate !== 'string') throw new Error(`expected string ${key}`);
  return candidate;
}
