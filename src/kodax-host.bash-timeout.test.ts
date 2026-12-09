import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId, type HostToolCall, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

interface ObservedToolResult {
  readonly text: string;
  readonly isError: boolean;
}

type ScriptedCallStep =
  | KodaXToolUseBlock
  | ((observedResults: ReadonlyMap<string, ObservedToolResult>) => Promise<KodaXToolUseBlock> | KodaXToolUseBlock);

function extractToolResults(messages: readonly KodaXMessage[]): Map<string, ObservedToolResult> {
  const results = new Map<string, ObservedToolResult>();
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
      results.set(block.tool_use_id, { text, isError: block.is_error === true });
    }
  }
  return results;
}

class ScriptedBashTimeoutProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  readonly observedTools: Array<readonly KodaXToolDefinition[]> = [];
  private scriptedCalls: ScriptedCallStep[] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_BASH_TIMEOUT_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  queueCalls(calls: readonly ScriptedCallStep[]): void {
    this.scriptedCalls = [...calls];
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }

    if (typeof system === 'string') {
      this.observedTools.push(tools);
    }
    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
    }

    const nextStep = this.scriptedCalls.shift();
    if (nextStep) {
      const nextCall = typeof nextStep === 'function' ? await nextStep(this.observedResults) : nextStep;
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [nextCall],
      };
    }

    return {
      textBlocks: [{ type: 'text', text: 'done' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function setupHostWorkspace(providerName: string): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedBashTimeoutProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-bash-timeout-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_BASH_TIMEOUT_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedBashTimeoutProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { root, home, workspace, provider };
}

async function waitForActorTerminal(
  client: KodaXHostClient<'local'>,
  sessionId: string,
  actorPath: string,
  turnId: string,
): Promise<{ readonly state: string; readonly output?: string; readonly error?: string }> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const output = await client.call('actor.output', { sessionId, actorPath, turnId });
    if (output.state !== 'accepted' && output.state !== 'running') {
      return output;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out waiting for actor ${actorPath} turn ${turnId}`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

describe('createKodaXHost FEATURE_339 guest-only script deadline & session.policy.maxBashTimeoutSeconds (S03)', () => {
  it('persists maxBashTimeoutSeconds across session.fork, rejects invalid values, and enforces it monotonically in child Actors', async () => {
    const providerName = 'f339-policy-persistence-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-policy-persistence', version: '1.0.0' } });
    cleanup.push(() => client.close());

    for (const invalidValue of [0, 3601, 1.5]) {
      await expect(client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: workspace,
        policy: { maxBashTimeoutSeconds: invalidValue },
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    }

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 900 },
    });
    const stored = await client.call('session.policy.get', { sessionId: session.id });
    expect(stored.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 900 });

    const forked = await client.call('session.fork', {
      requestId: createRequestId(),
      sessionId: session.id,
    });
    const forkedPolicy = await client.call('session.policy.get', { sessionId: forked.session.id });
    expect(forkedPolicy.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 900 });

    for (const invalidValue of [0, 3601, 1.5]) {
      await expect(client.call('session.policy.update', {
        requestId: createRequestId(),
        sessionId: session.id,
        policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: invalidValue },
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    }
    expect((await client.call('session.policy.get', { sessionId: session.id })).policy).toEqual({
      allowBackgroundShell: false,
      maxBashTimeoutSeconds: 900,
    });

    // Tighten session policy to 1s and verify a spawned child Actor inherits maxBashTimeoutSeconds monotonically.
    const tightened = await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 1 },
    });
    expect(tightened.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 1 });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'child-bash-capped',
        name: 'bash',
        input: { command: 'node -e "setTimeout(() => {}, 10000)"', timeout: 10 },
      },
    ]);
    const spawned = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'shell-cap-child',
      objective: 'Run a shell command that attempts to exceed the session maxBashTimeoutSeconds cap.',
      forkTurns: 'none',
      capabilities: { filesystem: 'write', network: false, canAskUser: false },
    });
    const childResult = await waitForActorTerminal(client, session.id, spawned.actorPath, spawned.turnId);
    expect(childResult.state).toBe('completed');

    const childBash = provider.observedResults.get('child-bash-capped');
    expect(childBash?.isError).toBe(true);
    expect(childBash?.text).toContain('[Timeout] Command interrupted after 1s (capped at 1s)');
  }, 60_000);

  it('persists maxBashTimeoutSeconds across Host restart and continues enforcing it on new Runs', async () => {
    const providerName = 'f339-host-restart-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);

    let host1Closed = false;
    const host1 = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => { if (!host1Closed) return host1.close(); });
    let client1Closed = false;
    const client1 = await host1.connect({ client: { name: 'f339-restart-before', version: '1.0.0' } });
    cleanup.push(() => { if (!client1Closed) return client1.close(); });

    const { session } = await client1.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 1 },
    });
    await client1.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    await client1.close();
    client1Closed = true;
    await host1.close();
    host1Closed = true;

    const host2 = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host2.close());
    const client2 = await host2.connect({ client: { name: 'f339-restart-after', version: '1.0.0' } });
    cleanup.push(() => client2.close());

    const persisted = await client2.call('session.policy.get', { sessionId: session.id });
    expect(persisted.policy).toEqual({ allowBackgroundShell: false, maxBashTimeoutSeconds: 1 });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'post-restart-bash-capped',
        name: 'script_exec',
        input: {
          code: 'const r = await tools.bash({ command: \'node -e "setTimeout(() => {}, 10000)"\', timeout: 5 }); return { ok: r.ok, raw: r.raw };',
        },
      },
    ]);
    const { input } = await client2.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Verify maxBashTimeoutSeconds stays enforced after Host restart.',
    });
    const { run } = await client2.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status).toBe('completed');

    const postRestartResult = provider.observedResults.get('post-restart-bash-capped');
    expect(postRestartResult?.isError).toBe(true);
    expect(postRestartResult?.text).toContain('[Timeout] Command interrupted after 1s (capped at 1s)');
  }, 60_000);

  it('enforces maxBashTimeoutSeconds: 1 end-to-end on folded bash inside default script_exec when allowBackgroundShell is false', async () => {
    const providerName = 'f339-folded-bash-cap-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-folded-bash-cap', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 1 },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-fast',
        name: 'script_exec',
        input: {
          code: 'return (await tools.bash({ command: \'node -e "process.stdout.write(\\\'folded-fast-ok\\\')"\', timeout: 5 })).text();',
        },
      },
      {
        type: 'tool_use',
        id: 'script-folded-default-timeout',
        name: 'script_exec',
        input: {
          code: 'const r = await tools.bash({ command: \'node -e "setTimeout(() => {}, 10000)"\' }); return { ok: r.ok, raw: r.raw };',
        },
      },
      {
        type: 'tool_use',
        id: 'script-folded-capped-timeout',
        name: 'script_exec',
        input: {
          code: 'const r = await tools.bash({ command: \'node -e "setTimeout(() => {}, 10000)"\', timeout: 5 }); return { ok: r.ok, raw: r.raw };',
        },
      },
    ]);

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run folded bash commands inside default script_exec with maxBashTimeoutSeconds: 1.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status).toBe('completed');

    const modelTools = provider.observedTools[0] ?? [];
    const modelToolNames = modelTools.map((tool) => tool.name);
    expect(modelToolNames).toContain('script_exec');
    expect(modelToolNames).not.toContain('bash');
    expect(modelToolNames).not.toContain('background_shells');
    const scriptExecDef = modelTools.find((tool) => tool.name === 'script_exec');
    expect(scriptExecDef?.description).toContain('60s guest deadline (admitted host calls run under their own timeout)');

    const fastResult = provider.observedResults.get('script-folded-fast');
    expect(fastResult?.isError).toBe(false);
    expect(fastResult?.text).toContain('folded-fast-ok');
    expect(fastResult?.text).toContain('[Note] Timeout capped at 1s');

    const defaultTimeoutResult = provider.observedResults.get('script-folded-default-timeout');
    expect(defaultTimeoutResult?.isError).toBe(true);
    expect(defaultTimeoutResult?.text).toContain('"status":"completed"');
    expect(defaultTimeoutResult?.text).toContain('[Timeout] Command interrupted after 1s');
    expect(defaultTimeoutResult?.text).not.toContain('(capped at');
    expect(defaultTimeoutResult?.text).not.toContain('retry with a higher timeout');

    const cappedTimeoutResult = provider.observedResults.get('script-folded-capped-timeout');
    expect(cappedTimeoutResult?.isError).toBe(true);
    expect(cappedTimeoutResult?.text).toContain('"status":"completed"');
    expect(cappedTimeoutResult?.text).toContain('[Timeout] Command interrupted after 1s (capped at 1s)');
    expect(cappedTimeoutResult?.text).not.toContain('retry with a higher timeout');
  }, 60_000);

  it('observes a folded bash cell via script_exec(yield_time_ms: 0) and script_wait to completion under allowBackgroundShell: false', async () => {
    const providerName = 'f339-folded-bash-wait-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-folded-bash-wait', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 30 },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    const startedMarker = path.join(workspace, 'folded-wait-started.marker');
    const releaseMarker = path.join(workspace, 'folded-wait-release.marker');
    const startedB64 = Buffer.from(startedMarker, 'utf8').toString('base64');
    const releaseB64 = Buffer.from(releaseMarker, 'utf8').toString('base64');
    const gatedCommand = `node -e "const fs=require('node:fs');const s=Buffer.from('${startedB64}','base64').toString('utf8');const r=Buffer.from('${releaseB64}','base64').toString('utf8');fs.writeFileSync(s,'1');const t=setInterval(()=>{if(fs.existsSync(r)){clearInterval(t);process.stdout.write('folded-wait-ok');process.exit(0);}},25);setTimeout(()=>process.exit(1),15000);"`;

    let observedCellId = '';
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'folded-exec-yield',
        name: 'script_exec',
        input: {
          code: `return (await tools.bash({ command: ${JSON.stringify(gatedCommand)}, timeout: 15 })).text();`,
          yield_time_ms: 0,
        },
      },
      async (results) => {
        const started = JSON.parse(results.get('folded-exec-yield')?.text ?? '{}') as {
          cellId: string;
          cursor: number;
        };
        observedCellId = started.cellId;
        await vi.waitFor(() => expect(existsSync(startedMarker)).toBe(true), { timeout: 15_000, interval: 25 });
        return {
          type: 'tool_use',
          id: 'folded-wait-running',
          name: 'script_wait',
          input: { cell_id: observedCellId, cursor: started.cursor, yield_time_ms: 0 },
        };
      },
      (results) => {
        const running = JSON.parse(results.get('folded-wait-running')?.text ?? '{}') as { cursor: number };
        writeFileSync(releaseMarker, 'go', 'utf8');
        return {
          type: 'tool_use',
          id: 'folded-wait-complete',
          name: 'script_wait',
          input: { cell_id: observedCellId, cursor: running.cursor, yield_time_ms: 15_000 },
        };
      },
    ]);

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Observe folded bash via script_exec(yield_time_ms: 0) and script_wait.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status).toBe('completed');

    const modelToolNames = (provider.observedTools[0] ?? []).map((tool) => tool.name);
    expect(modelToolNames).toContain('script_exec');
    expect(modelToolNames).toContain('script_wait');
    expect(modelToolNames).not.toContain('bash');
    expect(modelToolNames).not.toContain('background_shells');

    const execResult = provider.observedResults.get('folded-exec-yield');
    expect(execResult?.isError).toBe(false);
    expect(JSON.parse(execResult?.text ?? '{}')).toMatchObject({
      status: 'running',
      cleanupComplete: false,
    });

    const runningResult = provider.observedResults.get('folded-wait-running');
    expect(runningResult?.isError).toBe(false);
    expect(JSON.parse(runningResult?.text ?? '{}')).toMatchObject({
      cellId: observedCellId,
      status: 'running',
      cleanupComplete: false,
      pendingCalls: [expect.objectContaining({ name: 'bash', status: 'pending' })],
    });

    const completeResult = provider.observedResults.get('folded-wait-complete');
    expect(completeResult?.isError).toBe(false);
    const completePayload = JSON.parse(completeResult?.text ?? '{}') as {
      cellId?: string;
      status?: string;
      cleanupComplete?: boolean;
      pendingCalls?: unknown;
      value?: string;
    };
    expect(completePayload).toMatchObject({
      cellId: observedCellId,
      status: 'completed',
      cleanupComplete: true,
    });
    expect(completePayload.pendingCalls).toBeUndefined();
    expect(completePayload.value).toContain('folded-wait-ok');
  }, 60_000);

  it('interrupts and cleanly drains a long-timeout folded bash inside script_exec on run.stop and budget.maxDurationMs', async () => {
    const providerName = 'f339-folded-bash-interrupt-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-folded-bash-interrupt', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowBackgroundShell: false, maxBashTimeoutSeconds: 600 },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // 1. Interrupt via run.stop and verify the child process drains cleanly.
    const pidMarker = path.join(workspace, 'folded-bash.pid');
    const pidMarkerB64 = Buffer.from(pidMarker, 'utf8').toString('base64');
    const startCommand = `node -e "require('node:fs').writeFileSync(Buffer.from('${pidMarkerB64}','base64').toString('utf8'), String(process.pid)); setTimeout(() => {}, 60000);"`;
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-stop',
        name: 'script_exec',
        input: {
          code: `return (await tools.bash({ command: ${JSON.stringify(startCommand)}, timeout: 600 })).text();`,
        },
      },
    ]);

    const stopSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Start a 600s folded bash command to be stopped by run.stop.',
    });
    const stopRunId = stopSubmit.input.runId!;

    await vi.waitFor(() => expect(existsSync(pidMarker)).toBe(true), { timeout: 15_000, interval: 40 });
    const childPid = Number(readFileSync(pidMarker, 'utf8').trim());
    expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

    await client.call('run.stop', { requestId: createRequestId(), runId: stopRunId });
    const stoppedRun = await client.call('run.wait', { runId: stopRunId, timeoutMs: 15_000 });
    expect(stoppedRun.run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(stoppedRun.run.outcome?.status);
    await vi.waitFor(() => expect(isProcessAlive(childPid)).toBe(false), { timeout: 10_000, interval: 50 });

    // 2. Interrupt via budget.maxDurationMs on the same session.
    const budgetPidMarker = path.join(workspace, 'folded-bash-budget.pid');
    const budgetPidMarkerB64 = Buffer.from(budgetPidMarker, 'utf8').toString('base64');
    const budgetCommand = `node -e "require('node:fs').writeFileSync(Buffer.from('${budgetPidMarkerB64}','base64').toString('utf8'), String(process.pid)); setTimeout(() => {}, 60000);"`;
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-folded-budget',
        name: 'script_exec',
        input: {
          code: `return (await tools.bash({ command: ${JSON.stringify(budgetCommand)}, timeout: 600 })).text();`,
        },
      },
    ]);

    const budgetSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Start a 600s folded bash command bounded by budget.maxDurationMs.',
      budget: { maxDurationMs: 1_500 },
    });
    const budgetRun = await client.call('run.wait', { runId: budgetSubmit.input.runId!, timeoutMs: 15_000 });
    expect(budgetRun.run.outcome).toMatchObject({
      status: 'interrupted',
      code: 'time_limit',
    });
    if (existsSync(budgetPidMarker)) {
      const budgetChildPid = Number(readFileSync(budgetPidMarker, 'utf8').trim());
      if (Number.isInteger(budgetChildPid) && budgetChildPid > 0) {
        await vi.waitFor(() => expect(isProcessAlive(budgetChildPid)).toBe(false), { timeout: 10_000, interval: 50 });
      }
    }
  }, 60_000);

  it('runs ADR-107 host_tool with timeoutMs: 120_000 inside default script_exec and propagates lease.cancel / AbortSignal on run.stop', async () => {
    vi.stubEnv('KODAX_REVERSE_CALL_TIMEOUT_MS', '250');
    const providerName = 'f339-host-tool-script-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'f339-host-tool-script', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'long_script_tool',
          description: 'Returns JSON after exceeding the default reverse-call timeout.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
          timeoutMs: 120_000,
        },
        {
          name: 'stoppable_script_tool',
          description: 'Blocks until cancelled by lease.cancel.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'non_idempotent',
          timeoutMs: 120_000,
        },
      ],
    });
    expect(lease.kind).toBe('host_tool');
    if (lease.kind === 'host_tool') {
      expect(lease.tools.map((tool) => tool.timeoutMs)).toEqual([120_000, 120_000]);
    }

    let stoppableCall: HostToolCall | undefined;
    let stoppableSignal: AbortSignal | undefined;
    client.answerToolCalls(async (call, { signal }) => {
      if (call.tool === 'long_script_tool') {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 450);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        });
        return { content: JSON.stringify({ values: [10, 20, 30] }) };
      }
      stoppableCall = call;
      stoppableSignal = signal;
      return await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // 1. Long host_tool succeeds past the 250ms default reverse-call timeout inside script_exec.
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-long-host-tool',
        name: 'script_exec',
        input: {
          code: 'const data = (await tools.long_script_tool({})).json(); return data.values.reduce((sum, n) => sum + n, 0);',
        },
      },
    ]);
    const run1Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Execute long_script_tool inside default script_exec.',
      leases: { hostTools: lease.id },
    });
    const run1 = await client.call('run.wait', { runId: run1Submit.input.runId!, timeoutMs: 20_000 });
    expect(run1.run.outcome?.status).toBe('completed');
    const longResult = provider.observedResults.get('script-long-host-tool');
    expect(longResult?.isError).toBe(false);
    expect(longResult?.text).toContain('60');

    // 2. Stopping a Run mid-flight propagates lease.cancel and aborts the host_tool AbortSignal.
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'script-stoppable-host-tool',
        name: 'script_exec',
        input: {
          code: 'return (await tools.stoppable_script_tool({})).text();',
        },
      },
    ]);
    const run2Submit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Execute stoppable_script_tool inside default script_exec.',
      leases: { hostTools: lease.id },
    });
    const run2Id = run2Submit.input.runId!;

    await vi.waitFor(() => expect(stoppableCall).toBeDefined(), { timeout: 10_000, interval: 25 });
    expect(stoppableSignal?.aborted).toBe(false);

    await client.call('run.stop', { requestId: createRequestId(), runId: run2Id });
    await vi.waitFor(() => expect(stoppableSignal?.aborted).toBe(true), { timeout: 10_000, interval: 25 });
    expect(stoppableSignal?.reason).toMatchObject({ kodaxCode: 'cancelled', reason: 'run_stopped' });

    const run2 = await client.call('run.wait', { runId: run2Id, timeoutMs: 15_000 });
    expect(run2.run.stop?.confirmed).toBe(true);
    expect(['cancelled', 'interrupted']).toContain(run2.run.outcome?.status);
    const { call } = await client.call('lease.call.get', { callId: stoppableCall!.callId });
    expect(call.state).toBe('unknown');
  }, 60_000);
});
