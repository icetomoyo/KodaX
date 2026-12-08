import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createProviderCredentialLeaseScope,
  getScopedProviderCredential,
  runWithProviderCredentialLeaseScope,
  withProviderRequestCredential,
} from '@kodax-ai/llm';

const workflowHostMock = vi.hoisted(() => ({
  startManagedWorkflow: vi.fn(),
}));

vi.mock('../workflows/host.js', () => ({
  startManagedWorkflow: workflowHostMock.startManagedWorkflow,
}));

vi.mock('../workflows/run-manager.js', () => ({
  getDefaultWorkflowRunManager: () => ({}),
}));

import { buildToolExecutionContext, resolveResumeFromRunDir } from './tool-execution-context.js';
import { createExtensionRuntime } from '../extensions/runtime.js';
import { makeDisabledGoalToolsContext } from '../goal/tools-context.js';
import { CodingActorSession } from './actor-runtime.js';

afterEach(() => {
  workflowHostMock.startManagedWorkflow.mockReset();
});

/**
 * Path-traversal guard for the model-supplied `resumeFromRunId` (FEATURE_246
 * Part D). resolveResumeFromRunDir is the only sanitization before the id is
 * joined onto runsBaseDir, so a regression here would silently reopen a
 * path-escape. These cases pin the charset + the '..' defense.
 */
describe('resolveResumeFromRunDir (path-traversal guard)', () => {
  const BASE = '/runs';

  it('resolves a well-formed run id under the base dir', () => {
    // Normalize slashes so the assertion holds on win32 + posix.
    expect(resolveResumeFromRunDir(BASE, 'run-abc123')?.replace(/\\/g, '/')).toBe('/runs/run-abc123');
    expect(resolveResumeFromRunDir(BASE, 'wf_09f5c105-c08')?.replace(/\\/g, '/')).toBe(
      '/runs/wf_09f5c105-c08',
    );
  });

  it('returns undefined for an absent id (no resume requested)', () => {
    expect(resolveResumeFromRunDir(BASE, undefined)).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, '')).toBeUndefined();
  });

  it('rejects a bare ".." that would escape the base dir', () => {
    // Passes the charset (dot is allowed) but must be caught by the includes('..') guard.
    expect(resolveResumeFromRunDir(BASE, '..')).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, 'a..b')).toBeUndefined();
  });

  it('rejects ids with slashes, leading separators, or path escapes', () => {
    expect(resolveResumeFromRunDir(BASE, '../etc')).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, '../../etc/passwd')).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, 'a/b')).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, '/abs')).toBeUndefined();
    expect(resolveResumeFromRunDir(BASE, '.hidden')).toBeUndefined(); // must start alnum
  });
});

describe('F270 actor principal wiring', () => {
  it.each(['completed', 'failed'] as const)(
    'closes a detached Workflow credential scope after %s settlement',
    async (status) => {
      const attributions: unknown[] = [];
      let settleWorkflow: ((value: unknown) => void) | undefined;
      let releaseDelayed: (() => void) | undefined;
      let delayedRequest: Promise<unknown> | undefined;
      const parentScope = createProviderCredentialLeaseScope({
        allowedProviders: ['openai'],
        async acquire(provider, _purpose, _signal, attribution) {
          attributions.push(attribution);
          return `${provider}-workflow-secret`;
        },
      });
      workflowHostMock.startManagedWorkflow.mockImplementation(async (input) => {
        await expect(withProviderRequestCredential(
          'openai',
          'workflow',
          undefined,
          () => getScopedProviderCredential('openai'),
        )).resolves.toBe('openai-workflow-secret');
        delayedRequest = new Promise<void>((resolve) => {
          releaseDelayed = resolve;
        }).then(() => withProviderRequestCredential(
          'openai',
          'workflow',
          undefined,
          () => getScopedProviderCredential('openai'),
        )).catch((error: unknown) => error);
        const done = new Promise<unknown>((resolve) => {
          settleWorkflow = resolve;
        });
        return {
          kind: 'started',
          runId: input.runId,
          managed: {
            done,
            getSnapshot: () => ({ status }),
          },
        };
      });
      const ctx = buildToolExecutionContext({
        options: {
          provider: 'openai',
          agentMode: 'ama',
          workflowRunsBaseDir: '/workflow-runs',
          context: { workflowIntent: 'explicit' },
        },
        runtime: undefined,
        managedProtocolPayloadRef: { current: undefined },
      });

      const started = await runWithProviderCredentialLeaseScope(parentScope, () =>
        ctx.workflowHost!.startInline({
          manifest: {
            name: 'credential-lifecycle',
            description: 'Credential lifecycle fixture',
            readOnly: true,
          },
          source: 'async function run() { return {}; }',
          args: {},
        }));
      expect(started.kind).toBe('started');
      const [attribution] = attributions as Array<{
        readonly kind: string;
        readonly workflowRunId: string;
      }>;
      expect(attribution).toMatchObject({
        kind: 'workflow',
        workflowRunId: expect.stringMatching(/^run-/),
      });
      settleWorkflow?.(status === 'completed'
        ? {
            kind: 'completed',
            result: {},
            state: { events: [] },
          }
        : {
            kind: 'failed',
            error: new Error('workflow failed'),
            state: { events: [] },
          });
      if (started.kind === 'started') await started.done;
      releaseDelayed?.();
      await expect(delayedRequest).resolves.toMatchObject({
        message: expect.stringContaining('no longer active'),
      });
      expect(attributions).toHaveLength(1);
      parentScope.close();
    },
  );

  it.each([
    [true, 'keeps a Host Workflow running after its Run stops'],
    [false, 'stops a no-Host Workflow with its Run'],
  ])('childrenOutliveRun=%s %s', async (outlives) => {
    const run = new AbortController();
    let signal: AbortSignal | undefined;
    workflowHostMock.startManagedWorkflow.mockImplementation(async (input) => {
      signal = input.signal ?? input.options.abortSignal;
      return { kind: 'started', runId: 'run-1', managed: { done: new Promise(() => undefined), getSnapshot: () => ({}) } };
    });
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'openai',
        agentMode: 'ama',
        workflowRunsBaseDir: '/workflow-runs',
        abortSignal: run.signal,
        context: {
          workflowIntent: 'explicit',
          actorSession: new CodingActorSession({ sessionId: 'workflow-owner', childrenOutliveRun: outlives }),
        },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });
    await ctx.workflowHost!.startInline({
      manifest: { name: 'owner', description: 'Owner fixture', readOnly: true },
      source: 'async function run() { return {}; }',
      args: {},
    });
    run.abort(new Error('Stop'));
    expect(signal?.aborted ?? false).toBe(!outlives);
  });

  it('closes a detached Workflow credential scope immediately on cancellation', async () => {
    const abortController = new AbortController();
    let postAbortAcquire: Promise<unknown> | undefined;
    let settleWorkflow: ((value: unknown) => void) | undefined;
    const parentScope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      async acquire() { return 'openai-workflow-secret'; },
    });
    workflowHostMock.startManagedWorkflow.mockImplementation(async (input) => {
      const aborted = new Promise<void>((resolve) => {
        input.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      postAbortAcquire = aborted.then(() => withProviderRequestCredential(
          'openai',
          'workflow',
          undefined,
          () => getScopedProviderCredential('openai'),
        )).catch((error: unknown) => error);
      return {
        kind: 'started',
        runId: input.runId,
        managed: {
          done: new Promise((resolve) => { settleWorkflow = resolve; }),
          getSnapshot: () => ({ status: 'running' }),
        },
      };
    });
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'openai',
        agentMode: 'ama',
        workflowRunsBaseDir: '/workflow-runs',
        abortSignal: abortController.signal,
        context: { workflowIntent: 'explicit' },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });
    const started = await runWithProviderCredentialLeaseScope(parentScope, () =>
      ctx.workflowHost!.startInline({
        manifest: {
          name: 'credential-cancellation',
          description: 'Credential cancellation fixture',
          readOnly: true,
        },
        source: 'async function run() { return {}; }',
        args: {},
      }));

    abortController.abort(new Error('cancel workflow'));
    await expect(postAbortAcquire).resolves.toMatchObject({
      message: expect.stringContaining('no longer active'),
    });
    settleWorkflow?.({
      kind: 'failed',
      error: new Error('cancelled'),
      state: { events: [] },
    });
    if (started.kind === 'started') await started.done;
    parentScope.close();
  });

  it('invalidates detached Workflow authority immediately when the parent lease is revoked', async () => {
    const brokerController = new AbortController();
    let postRevokeAcquire: Promise<unknown> | undefined;
    let settleWorkflow: ((value: unknown) => void) | undefined;
    const parentScope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      signal: brokerController.signal,
      async acquire() { return 'openai-workflow-secret'; },
    });
    workflowHostMock.startManagedWorkflow.mockImplementation(async (input) => {
      const revoked = new Promise<void>((resolve) => {
        brokerController.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      postRevokeAcquire = revoked.then(() => withProviderRequestCredential(
        'openai',
        'workflow',
        undefined,
        () => getScopedProviderCredential('openai'),
      )).catch((error: unknown) => error);
      return {
        kind: 'started',
        runId: input.runId,
        managed: {
          done: new Promise((resolve) => { settleWorkflow = resolve; }),
          getSnapshot: () => ({ status: 'running' }),
        },
      };
    });
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'openai',
        agentMode: 'ama',
        workflowRunsBaseDir: '/workflow-runs',
        context: { workflowIntent: 'explicit' },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });
    const started = await runWithProviderCredentialLeaseScope(parentScope, () =>
      ctx.workflowHost!.startInline({
        manifest: {
          name: 'credential-revocation',
          description: 'Credential revocation fixture',
          readOnly: true,
        },
        source: 'async function run() { return {}; }',
        args: {},
      }));

    brokerController.abort(new Error('lease revoked'));
    await expect(postRevokeAcquire).resolves.toMatchObject({
      message: expect.stringContaining('no longer active'),
    });
    settleWorkflow?.({
      kind: 'failed',
      error: new Error('revoked'),
      state: { events: [] },
    });
    if (started.kind === 'started') await started.done;
    parentScope.close();
  });

  it('snapshots prompt-cache and context-diagnostic controls for child runtimes', () => {
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'mock',
        thinking: false,
        disablePromptCache: false,
        context: { contextDiagnostics: true },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(ctx.parentAgentConfig).toMatchObject({
      provider: 'mock',
      thinking: false,
      disablePromptCache: false,
      contextDiagnostics: true,
    });
  });

  it('charges descendant goal usage to the root binding or the inherited sink', () => {
    const chargeDescendantUsage = vi.fn();
    const root = buildToolExecutionContext({
      options: {
        provider: 'mock',
        context: {
          goalRuntime: {
            goalContext: makeDisabledGoalToolsContext(),
            lifecycleCtx: { getGoal: () => null, persistEvent: async () => undefined,
              buildContinuationPrompt: () => '', chargeDescendantUsage },
          },
        },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });
    const goalUsageSink = vi.fn();
    const child = buildToolExecutionContext({
      options: { provider: 'mock', context: { goalUsageSink } },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(root.goalUsageSink).toBe(chargeDescendantUsage);
    expect(child.goalUsageSink).toBe(goalUsageSink);
  });

  it('keeps child selection current when live Session controls change the parent options', () => {
    const options: import('../types.js').KodaXOptions = { provider: 'first', model: 'first-model', effort: 'high', thinking: true };
    const ctx = buildToolExecutionContext({ options, runtime: undefined, managedProtocolPayloadRef: { current: undefined } });
    options.provider = 'next'; options.modelOverride = 'next-model'; options.effort = 'none'; options.thinking = false;
    expect(ctx.parentAgentConfig).toMatchObject({ provider: 'next', model: 'next-model', effort: 'none', thinking: false });
  });

  it('forwards the host-boundary shell authorizer to tool contexts', () => {
    const authorize = async () => true;
    const resolveShellPermissionMode = () => 'full-access' as const;
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'mock',
        context: { authorizeShellHostExecution: authorize, resolveShellPermissionMode },
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(ctx.authorizeShellHostExecution).toBe(authorize);
    expect(ctx.resolveShellPermissionMode).toBe(resolveShellPermissionMode);
  });

  it('binds SDK sandbox envPass to the current run and child snapshot', () => {
    const sandbox = { envPass: ['GH_TOKEN'] } as const;
    const ctx = buildToolExecutionContext({
      options: { provider: 'mock', sandbox },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(ctx.sandbox).toEqual(sandbox);
    expect(ctx.parentAgentConfig?.sandbox).toEqual(sandbox);
  });

  it('creates one root-bound collaboration principal for a standalone AMA run', () => {
    const ctx = buildToolExecutionContext({
      options: { provider: 'mock', agentMode: 'ama' },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(ctx.actorControl?.callerPath).toBe('/root');
    expect(ctx.actorControl?.list()).toMatchObject({
      maxConcurrentThreads: 4,
      activeNonRootTurns: 0,
    });
    expect(ctx.sendMessageTurnCounter).toEqual({ count: 0 });
  });

  it('preserves a Runtime-injected actor principal instead of creating a second tree', () => {
    const injected = { callerPath: '/root/injected' } as NonNullable<
      import('../types.js').KodaXContextOptions['actorControl']
    >;
    const ctx = buildToolExecutionContext({
      options: {
        provider: 'mock',
        agentMode: 'ama',
        context: {
          actorControl: injected,
          contextIdentitySessionId: 'logical-root-session',
          currentAgentId: '/root/injected',
          parentAgentId: '/root',
        },
      },
      sessionId: 'physical-worker-session',
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    expect(ctx.actorControl).toBe(injected);
    expect(ctx.sessionId).toBe('physical-worker-session');
    expect(ctx.contextIdentitySessionId).toBe('logical-root-session');
    expect(ctx.currentAgentId).toBe('/root/injected');
    expect(ctx.parentAgentId).toBe('/root');
  });

  it('composes path:read into ctx.assertReadablePath and unwraps cleanly for child contexts', async () => {
    const runtime = createExtensionRuntime();
    runtime.registerHook('path:read', (payload) => (
      payload.path.includes('secret.env') ? 'blocked by path:read policy' : undefined
    ));
    try {
      const baseGuard = vi.fn((candidate: string) => {
        if (candidate.includes('host-denied')) {
          throw new Error('blocked by host base guard');
        }
      });
      const parentCtx = buildToolExecutionContext({
        options: {
          provider: 'mock',
          context: { assertReadablePath: baseGuard },
        },
        sessionId: 'sess-path-read',
        runtime,
        managedProtocolPayloadRef: { current: undefined },
      });

      expect(() => parentCtx.assertReadablePath?.('/workspace/ok.txt')).not.toThrow();
      expect(() => parentCtx.assertReadablePath?.('/workspace/host-denied.txt')).toThrow('blocked by host base guard');
      expect(() => parentCtx.assertReadablePath?.('/workspace/secret.env')).toThrow('blocked by path:read policy');

      // Async path:read fails closed synchronously on assertReadablePath, while child
      // assertReadablePathEntry unwraps the parent guard so async path:read still works.
      const asyncRuntime = createExtensionRuntime();
      asyncRuntime.registerHook('path:read', async (payload) => (
        payload.path.includes('async-secret') ? 'async denied' : undefined
      ));
      try {
        const asyncParent = buildToolExecutionContext({
          options: {
            provider: 'mock',
            context: { assertReadablePath: baseGuard },
          },
          sessionId: 'sess-async',
          runtime: asyncRuntime,
          managedProtocolPayloadRef: { current: undefined },
        });
        expect(() => asyncParent.assertReadablePath?.('/workspace/any.txt')).toThrow(/async path:read/);

        const asyncChild = buildToolExecutionContext({
          options: {
            provider: 'mock',
            context: { assertReadablePath: asyncParent.assertReadablePath },
          },
          sessionId: 'sess-async',
          runtime: asyncRuntime,
          managedProtocolPayloadRef: { current: undefined },
        });
        await expect(asyncChild.assertReadablePathEntry?.('/workspace/ok.txt', 'file')).resolves.toBeUndefined();
        await expect(asyncChild.assertReadablePathEntry?.('/workspace/async-secret.txt', 'file')).rejects.toThrow('async denied');
      } finally {
        await asyncRuntime.dispose();
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('threads actorPath and actorTurnId into path:read for child contexts and omits them on root contexts', async () => {
    const seen: Array<{ readonly sessionId?: string; readonly actorPath?: string; readonly actorTurnId?: string; readonly hasActorPath: boolean; readonly hasActorTurnId: boolean }> = [];
    const runtime = createExtensionRuntime();
    runtime.registerHook('path:read', (payload) => {
      seen.push({
        sessionId: payload.sessionId,
        actorPath: payload.actorPath,
        actorTurnId: payload.actorTurnId,
        hasActorPath: 'actorPath' in payload,
        hasActorTurnId: 'actorTurnId' in payload,
      });
    });
    try {
      const rootCtx = buildToolExecutionContext({
        options: {
          provider: 'mock',
          context: {
            liveTurn: { deliveryKind: 'initial', turnId: 'root-turn-1' },
          },
        },
        sessionId: 'sess-root',
        runtime,
        managedProtocolPayloadRef: { current: undefined },
      });
      rootCtx.assertReadablePath?.('/workspace/root.txt');
      await rootCtx.assertReadablePathEntry?.('/workspace/root-dir', 'directory');

      const childCtx = buildToolExecutionContext({
        options: {
          provider: 'mock',
          context: {
            contextIdentitySessionId: 'sess-root',
            currentAgentId: '/root/researcher',
            liveTurn: { deliveryKind: 'initial', turnId: 'actor-turn-42' },
            assertReadablePath: rootCtx.assertReadablePath,
          },
        },
        sessionId: 'worker-child-session',
        runtime,
        managedProtocolPayloadRef: { current: undefined },
      });
      childCtx.assertReadablePath?.('/workspace/child.txt');
      await childCtx.assertReadablePathEntry?.('/workspace/child-dir', 'directory');

      expect(seen).toEqual([
        { sessionId: 'sess-root', actorPath: undefined, actorTurnId: undefined, hasActorPath: false, hasActorTurnId: false },
        { sessionId: 'sess-root', actorPath: undefined, actorTurnId: undefined, hasActorPath: false, hasActorTurnId: false },
        { sessionId: 'sess-root', actorPath: '/root/researcher', actorTurnId: 'actor-turn-42', hasActorPath: true, hasActorTurnId: true },
        { sessionId: 'sess-root', actorPath: '/root/researcher', actorTurnId: 'actor-turn-42', hasActorPath: true, hasActorTurnId: true },
      ]);
    } finally {
      await runtime.dispose();
    }
  });
});
