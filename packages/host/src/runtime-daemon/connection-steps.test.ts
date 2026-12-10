import { describe, expect, it } from 'vitest';

import { sideRequester } from '../side-chat.js';
import type { RuntimeDaemonClientSnapshot } from '../embedded-runtime.js';
import { attachHostClient, runHostCall, type HostCallContext } from './connection-steps.js';

function recorder() {
  const steps: string[] = [];
  const context: HostCallContext = {
    principalId: 'client_a',
    subject: 'person',
    management: {
      runMutation: async (method, effect) => { steps.push(`mutation:${method}`); return effect(); },
    },
    clientLifecycle: {
      admit: async (principal, action) => { steps.push(`admit:${principal}`); return action(); },
    },
  };
  return { steps, context };
}

describe('runHostCall', () => {
  it('admits work a client starts and holds it as a mutation the Host drains', async () => {
    const { steps, context } = recorder();
    const requester = await runHostCall(context, 'run.start', async () => sideRequester.getStore());
    expect(steps).toEqual(['admit:client_a', 'mutation:run.start']);
    expect(requester).toEqual({ principalId: 'client_a', subject: 'person' });
  });

  it('admits both kinds of lease, since a client that asked to exit may hold no new one', async () => {
    const { steps, context } = recorder();
    await runHostCall(context, 'credential.register', async () => undefined);
    await runHostCall(context, 'host_tool.register', async () => undefined);
    expect(steps.filter(step => step.startsWith('admit:'))).toEqual(['admit:client_a', 'admit:client_a']);
  });

  it('holds a mutation that starts no work without asking for admission', async () => {
    const { steps, context } = recorder();
    await runHostCall(context, 'session.delete', async () => undefined);
    expect(steps).toEqual(['mutation:session.delete']);
  });

  it('runs a read and the stop itself outside both', async () => {
    const { steps, context } = recorder();
    await runHostCall(context, 'session.list', async () => undefined);
    await runHostCall(context, 'daemon.stop', async () => undefined);
    expect(steps).toEqual([]);
  });

  it('runs the call directly on a Host nobody manages', async () => {
    await expect(runHostCall({ principalId: 'client_a', subject: undefined }, 'run.start', async () => 'done')).resolves.toBe('done');
  });
});

describe('attachHostClient', () => {
  const client: RuntimeDaemonClientSnapshot = {
    daemonConnectionId: 'connection_1', principalId: 'client_a', clientType: 'app', connectedAt: '2026-12-01T00:00:00.000Z',
  };

  it('counts a client and a startup check, and says whether a client asked to keep the Host', () => {
    const attached: unknown[] = [];
    const management = { attachClient: (snapshot: RuntimeDaemonClientSnapshot, options: unknown) => { attached.push([snapshot.daemonConnectionId, options]); } };
    expect(attachHostClient(management, client, 'client', 'persistent')).toBe(true);
    expect(attachHostClient(management, client, 'startup')).toBe(true);
    expect(attached).toEqual([
      ['connection_1', { persistent: true, startup: false }],
      ['connection_1', { persistent: false, startup: true }],
    ]);
  });

  it('does not count a probe, or anything on a Host nobody manages', () => {
    const management = { attachClient: () => { throw new Error('a probe must not attach'); } };
    expect(attachHostClient(management, client, 'probe')).toBe(false);
    expect(attachHostClient(undefined, client, 'client')).toBe(false);
  });
});
