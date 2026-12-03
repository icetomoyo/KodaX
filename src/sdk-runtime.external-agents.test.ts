import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { createReferenceAgentExecutorFactory } from '@kodax-ai/agent';
import type {
  AgentExecutorFactory,
  AgentTaskState,
  ExternalAgentRegistration,
} from '@kodax-ai/agent';
import {
  createKodaXRuntime,
  type KodaXRuntime,
} from "../tests/runtime-fixture.js";

let homeDir: string | undefined;

afterEach(() => {
  if (homeDir) fs.rmSync(homeDir, { recursive: true, force: true });
  homeDir = undefined;
});

function registration(): ExternalAgentRegistration {
  return {
    agentId: 'external:runtime-reference',
    displayName: 'Runtime Reference',
    enabled: true,
    executorId: 'reference-http',
    protocol: 'http',
    configurationRevision: 'rev-1',
    endpointIdentityHash: 'sha256:runtime-reference',
    executorConfig: { output: 'runtime-ok', privateEndpoint: 'https://private.invalid' },
    capabilities: {
      streaming: 'supported',
      durableTasks: 'supported',
      inputRequired: 'supported',
      cancellation: 'supported',
      artifacts: 'supported',
    },
    effects: { remote: 'read', workspace: 'proposal' },
  };
}

function externalAgentOptions() {
  return {
    factories: [createReferenceAgentExecutorFactory({
      executorId: 'reference-http',
      protocol: 'http' as const,
    })],
    policy: async () => ({ allowed: true }),
    defaultContext: { actorId: 'runtime-host' },
  };
}

function deferredExternalAgentFixture() {
  let state: AgentTaskState = 'unknown';
  let finish: (() => void) | undefined;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const factory: AgentExecutorFactory = {
    executorId: 'deferred-http',
    protocol: 'http',
    async create() {
      return {
        async start(input) {
          return { idempotencyKey: input.idempotencyKey ?? 'deferred-task' };
        },
        async *events() {
          yield { state: 'unknown' as const };
          await finished;
          state = 'completed';
          yield { state, output: 'deferred-complete' };
        },
        async get() { return { state }; },
        async sendInput() {},
        async cancel() {
          state = 'canceled';
          finish?.();
          return { state };
        },
        async reconcile() { return { state }; },
        async dispose() { finish?.(); },
      };
    },
  };
  const deferredRegistration: ExternalAgentRegistration = {
    ...registration(),
    agentId: 'external:deferred-runtime',
    displayName: 'Deferred Runtime',
    executorId: factory.executorId,
    protocol: factory.protocol,
    configurationRevision: 'deferred-rev-1',
    endpointIdentityHash: 'sha256:deferred-runtime',
  };
  return {
    registration: deferredRegistration,
    options: {
      factories: [factory],
      policy: async () => ({ allowed: true }),
      defaultContext: { actorId: 'runtime-host' },
    },
    finish() { finish?.(); },
  };
}

async function assertRuntimeAgentServiceConformance(
  runtime: KodaXRuntime,
  actorId: string,
  _parentTaskId: string,
): Promise<{
  readonly sessionId: string;
  readonly actorPath: string;
  readonly turnId: string;
  readonly registrationJson: string;
}> {
  const summary = await runtime.admin.agentRegistrations.upsert(registration());
  expect(summary.credentialConfigured).toBe(false);
  const listed = await runtime.agents.listDispatchable({ actorId });
  expect(listed.map((entry) => entry.descriptor.agentId)).toEqual(expect.arrayContaining([
    'external:runtime-reference',
    'native:kodax-child',
  ]));
  expect((await runtime.agents.preflight({
    agentId: 'external:runtime-reference',
    query: { actorId, readOnly: true },
  })).ok).toBe(true);

  const session = await runtime.sessions.create({
    sessionId: `external-${actorId.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
    title: 'External Agent conformance',
  });
  const started = await runtime.agents.spawn(session.id, {
    taskName: 'reference',
    kind: 'external',
    objective: 'Run reference conformance',
    metadata: { agentId: 'external:runtime-reference' },
  });
  const output = await waitForActorTerminal(
    runtime, session.id, '/root/reference', started.turnId,
  );
  expect(output).toMatchObject({
    state: 'completed', output: 'runtime-ok',
  });
  expect(await runtime.agents.events(session.id, 0)).not.toHaveLength(0);
  return {
    sessionId: session.id,
    actorPath: '/root/reference',
    turnId: started.turnId,
    registrationJson: JSON.stringify(summary),
  };
}

describe('FEATURE_258 Host core and connected agent services', () => {
  it('blocks stop preflight while an external Actor turn is active', async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-runtime-agent-preflight-'));
    const fixture = deferredExternalAgentFixture();
    const runtime = await createKodaXRuntime({
      homeDir,
      externalAgents: fixture.options,
    });
    try {
      await runtime.admin.agentRegistrations.upsert(fixture.registration);
      const session = await runtime.sessions.create({
        sessionId: 'external-preflight', title: 'External preflight',
      });
      const started = await runtime.agents.spawn(session.id, {
        taskName: 'deferred',
        kind: 'external',
        objective: 'Remain active during stop preflight',
        metadata: { agentId: fixture.registration.agentId },
      });

      await expect(runtime.status.preflight()).resolves.toMatchObject({
        activeWorkflows: [],
        activeAgentTurns: [expect.objectContaining({
          sessionId: session.id,
          actorPath: '/root/deferred',
          turnId: started.turnId,
        })],
        blockers: expect.arrayContaining(['active_agent_turns']),
        canStop: false,
      });

      fixture.finish();
      await expect(waitForActorTerminal(
        runtime, session.id, '/root/deferred', started.turnId,
      )).resolves.toMatchObject({ state: 'completed' });
      const settled = await runtime.status.preflight();
      expect(settled.activeAgentTurns).toEqual([]);
      expect(settled.blockers).not.toContain('active_agent_turns');
    } finally {
      fixture.finish();
      await runtime.close();
    }
  });

  it('provides redacted registration, shared catalog and durable task services', async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-runtime-agents-'));
    const runtime = await createKodaXRuntime({
      homeDir,
      requirements: { externalAgents: true },
      externalAgents: externalAgentOptions(),
    });
    const result = await assertRuntimeAgentServiceConformance(runtime, 'runtime-host', 'parent-1');
    expect(result.registrationJson).not.toContain('private.invalid');
    await runtime.close();

    const reopened = await createKodaXRuntime({
      homeDir,
      externalAgents: externalAgentOptions(),
    });
    expect(await reopened.admin.agentRegistrations.list()).toHaveLength(1);
    await reopened.sessions.load(result.sessionId);
    expect(await reopened.agents.output(result.sessionId, result.actorPath, result.turnId)).toMatchObject({
      state: 'completed', output: 'runtime-ok',
    });
    await reopened.close();
  });

  it('publishes externalAgentAdmin capability metadata on the Host core', async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-runtime-agent-caps-'));
    const runtime = await createKodaXRuntime({
      homeDir,
      requirements: { externalAgents: true, externalAgentAdmin: 1 },
      externalAgents: externalAgentOptions(),
    });
    expect(runtime.capabilities).toMatchObject({
      externalAgents: true,
      externalAgentAdmin: { version: 1 },
    });
    await runtime.close();

    const plain = await createKodaXRuntime({ homeDir });
    expect(plain.capabilities?.externalAgentAdmin).toBeUndefined();
    await plain.close();
  });
  it('fails closed when the executor plane is not enabled', async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-runtime-no-agents-'));
    await expect(createKodaXRuntime({
      homeDir,
      requirements: { externalAgents: true, externalAgentAdmin: 1 },
    })).rejects.toThrow(/required externalAgents capability/i);
    await expect(createKodaXRuntime({
      homeDir,
      requirements: { externalAgentAdmin: 1 },
    })).rejects.toThrow(/externalAgentAdmin capability/i);
    const runtime = await createKodaXRuntime({ homeDir });
    expect((await runtime.agents.listDispatchable({ actorId: 'runtime-host' }))
      .map((entry) => entry.descriptor.agentId)).toEqual(['native:kodax-child']);
    const session = await runtime.sessions.create({ sessionId: 'no-plane', title: 'No plane' });
    const failed = await runtime.agents.spawn(session.id, {
      taskName: 'missing',
      kind: 'external',
      objective: 'No plane',
      metadata: { agentId: 'external:missing' },
    });
    await expect(runtime.agents.wait(session.id, 2, 1_000)).resolves.toMatchObject({
      kind: 'turn_failed', turnId: failed.turnId,
    });
    await expect(runtime.agents.output(session.id, '/root/missing', failed.turnId)).resolves.toMatchObject({
      state: 'failed', error: expect.stringMatching(/only supports external actors|not attached|not bound/i),
    });
    await runtime.close();
  });

  it('keeps external Actor messages and cancellation Host-controlled, and disposes executors with the Host', async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-runtime-dispose-agents-'));
    let disposed = false;
    const factory: AgentExecutorFactory = {
      executorId: 'dispose-http',
      protocol: 'http',
      async create() {
        return {
          async start(input) {
            return { idempotencyKey: input.idempotencyKey ?? 'dispose-task' };
          },
          async *events() {
            yield { state: 'unknown' as const };
          },
          async get() { return { state: 'unknown' as const }; },
          async sendInput() {},
          async cancel() { return { state: 'canceled' as const }; },
          async reconcile() { return { state: 'unknown' as const }; },
          async dispose() { disposed = true; },
        };
      },
    };
    const runtime = await createKodaXRuntime({
      homeDir,
      externalAgents: {
        factories: [factory],
        policy: async () => ({ allowed: true }),
        defaultContext: { actorId: 'runtime-host' },
      },
    });
    try {
      await runtime.admin.agentRegistrations.upsert({
        ...registration(),
        agentId: 'external:dispose',
        displayName: 'Dispose Agent',
        executorId: factory.executorId,
        configurationRevision: 'dispose-rev-1',
        endpointIdentityHash: 'sha256:dispose',
      });
      const session = await runtime.sessions.create({ sessionId: 'dispose-agents', title: 'Dispose agents' });
      const active = await runtime.agents.spawn(session.id, {
        taskName: 'controlled',
        kind: 'external',
        objective: 'Stay active until cancelled',
        metadata: { agentId: 'external:dispose' },
      });
      await runtime.agents.send(session.id, '/root/controlled', 'status update', 'internal');
      await runtime.agents.interrupt(session.id, '/root/controlled', 'operator cancelled');
      await expect(waitForActorTerminal(runtime, session.id, '/root/controlled', active.turnId))
        .resolves.toMatchObject({ state: 'interrupted' });

      await runtime.close();
      const disposeDeadline = Date.now() + 2_000;
      while (!disposed && Date.now() < disposeDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(disposed).toBe(true);
    } finally {
      await runtime.close();
    }
  });
});

async function waitForActorTerminal(
  runtime: KodaXRuntime,
  sessionId: string,
  actorPath: string,
  turnId: string,
): Promise<Awaited<ReturnType<KodaXRuntime['agents']['output']>>> {
  const deadline = Date.now() + 2_000;
  for (;;) {
    const output = await runtime.agents.output(sessionId, actorPath, turnId);
    if (output.state !== 'accepted' && output.state !== 'running') return output;
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for Actor turn ${turnId}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
