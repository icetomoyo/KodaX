import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  createCustomProvider,
  KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
  registerModelProvider,
  type KodaXMessage,
} from '@kodax-ai/llm';

import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../llm/src/providers/capability-profile.js';
import { createExecutionFactsStore } from './execution-facts.js';
import { FileSessionStorage } from './headless.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { createRuntimePersistence } from './runtime/persistence.js';

function flattenMessages(messages: readonly KodaXMessage[]): string {
  return messages.map((message) => {
    if (typeof message.content === 'string') return message.content;
    return message.content.map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'tool_use') return `tool_use:${block.name}:${JSON.stringify(block.input)}`;
      if (block.type === 'tool_result') {
        const text = typeof block.content === 'string'
          ? block.content
          : block.content.filter((item): item is { type: 'text'; text: string } => item.type === 'text').map(item => item.text).join('\n');
        return `tool_result:${block.tool_use_id}:${text}`;
      }
      return '';
    }).join('\n');
  }).join('\n---\n');
}

describe('FEATURE_346 H05 / HC-02: 0ms execution-facts WAL crash recovery & honest stats.tools', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  }, 60_000);

  it('HC-02: recovers WAL-only started tool facts past the 500-row page cap when SIGKILL hits before uiHistory flushes', async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-hc02-wal-')));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined));

    const home = path.join(rootDir, '.kodax');
    const providerName = `hc02-wal-provider-${randomUUID().slice(0, 8)}`;
    const observedPrompts: string[] = [];
    const observedSuffixes: string[] = [];

    vi.stubEnv('KODAX_HC02_KEY', 'offline');
    registerModelProvider(providerName, () => {
      const provider = createCustomProvider({
        name: providerName,
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://hc02-wal.invalid',
        apiKeyEnv: 'KODAX_HC02_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools, _system, _reasoning, streamOptions) => {
        if (!tools || tools.length === 0) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        observedPrompts.push(flattenMessages(messages));
        observedSuffixes.push(streamOptions?.ephemeralSuffix ?? '');
        return {
          textBlocks: [{ type: 'text', text: 'I see the interrupted bash deployment and will check before retrying.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    // Step 1: Create a session via Host 1, then close Host 1 cleanly.
    const host1 = await createKodaXHost({ home, defaultProvider: providerName, defaultModel: 'fixture' });
    let sessionId: string;
    try {
      const client1 = await host1.connect({ client: { name: 'hc02-test', version: '1.0.0' } });
      try {
        const created = await client1.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
        sessionId = created.session.id;
        await client1.call('session.settings.update', {
          requestId: createRequestId(),
          sessionId,
          patch: { permissionMode: 'full-access', provider: providerName, model: 'fixture', toolMode: 'direct' },
        });
      } finally {
        await client1.close();
      }
    } finally {
      await host1.close();
    }

    // Step 2: Simulate a +10ms SIGKILL after onToolExecutionStart (sync WAL persisted,
    // before the 500ms debounced uiHistory checkpoint flushed -> uiHistory is empty).
    const deadOwner = {
      ownerId: 'dead-owner',
      runtimeId: 'dead-runtime',
      pid: 999_999_999,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    };
    const crashedRunId = `run_crashed_${randomUUID().slice(0, 8)}`;
    const crashedInputId = `input_crashed_${randomUUID().slice(0, 8)}`;
    const crashedTurnId = `turn_crashed_${randomUUID().slice(0, 8)}`;

    // Persist session messages: user input + committed assistant(tool_use), empty uiHistory.
    const storage = new FileSessionStorage({
      sessionsDir: path.join(home, 'sessions'),
      configHome: home,
      cwd: rootDir,
    });
    await storage.save(sessionId, {
      title: 'HC-02 SIGKILL session',
      gitRoot: rootDir,
      messages: [
        { role: 'user', content: 'Deploy release now', inputId: crashedInputId, turnId: crashedTurnId },
        {
          role: 'assistant',
          turnId: crashedTurnId,
          outputId: 'out_crashed_1',
          content: [
            { type: 'tool_use', id: 'call_deploy_wal', name: 'bash', input: { command: 'npm run deploy-prod' } },
          ],
        },
      ],
      uiHistory: [],
    });

    // Write >500 earlier execution-facts rows + 2 crashed-run WAL rows (one executing with committed tool_use,
    // one executing whose tool_use wasn't even committed yet) under deadOwner.
    const deadFacts = createExecutionFactsStore(home, deadOwner, path.join(home, 'sessions'));
    deadFacts.created(sessionId);
    for (let i = 0; i < 505; i += 1) {
      deadFacts.tool(sessionId, { kind: 'run', runId: 'run_old_completed' }, `exec_old_${i}`, `old_call_${i}`, 'read', { state: 'executing' });
      deadFacts.tool(sessionId, { kind: 'run', runId: 'run_old_completed' }, `exec_old_${i}`, `old_call_${i}`, 'read', { state: 'completed', result: 'succeeded' });
    }
    deadFacts.tool(sessionId, { kind: 'run', runId: crashedRunId }, 'exec_deploy_wal', 'call_deploy_wal', 'bash', { state: 'executing' });
    deadFacts.tool(sessionId, { kind: 'run', runId: crashedRunId }, 'exec_uncommitted_wal', 'call_uncommitted_wal', 'write', { state: 'executing' });

    // Persist the crashed Run status under deadOwner so Host 2 sees it as interrupted (daemon_crashed).
    const deadPersistence = createRuntimePersistence(
      { configHome: home, stateHome: home, sharedDaemonHost: true },
      deadOwner,
    );
    try {
      deadPersistence.saveRunStatus({
        runId: crashedRunId,
        sessionId,
        turnId: crashedTurnId,
        phase: 'running',
        startedAt: new Date(Date.now() - 30_000).toISOString(),
        sessionOrder: 1,
        provider: providerName,
        mode: 'managed_task',
        productInput: { inputId: crashedInputId, digest: 'digest-crashed' },
      });
    } finally {
      await deadPersistence.close();
    }

    // Step 3: Restart fresh Host 2, connect client, submit follow-up prompt.
    const host2 = await createKodaXHost({ home, defaultProvider: providerName, defaultModel: 'fixture' });
    cleanups.push(() => host2.close());
    const client2 = await host2.connect({ client: { name: 'hc02-test-2', version: '1.0.0' } });
    cleanups.push(() => client2.close());

    const { input } = await client2.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Did the deploy run?',
    });
    const runId = input.runId;
    expect(runId).toBeDefined();
    await client2.call('run.wait', { runId: runId!, timeoutMs: 15_000 });

    // Assert 1: stats.tools cursor-paginated past 500 rows and recovered both crashed WAL rows to state: 'unknown'.
    const allTools: Array<{ toolId: string; state: string; name: string }> = [];
    let cursor: string | undefined;
    for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
      const page = await client2.call('stats.tools', {
        sessionId,
        limit: 500,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      allTools.push(...page.items);
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    expect(allTools.length).toBe(507);
    expect(allTools.find(item => item.toolId === 'call_deploy_wal')).toMatchObject({ name: 'bash', state: 'unknown' });
    expect(allTools.find(item => item.toolId === 'call_uncommitted_wal')).toMatchObject({ name: 'write', state: 'unknown' });

    // Assert 2: The resumed provider received BOTH:
    // - the retained tool_use(bash, npm run deploy-prod) + honest synthetic interrupted marker (H01)
    // - AND the WAL-recovered uncommitted write operation inside === Interrupted Run Recovery === (H05)
    expect(observedPrompts.length).toBeGreaterThanOrEqual(1);
    const resumedPrompt = observedPrompts[0]!;
    const resumedRecoveryView = `${resumedPrompt}\n${observedSuffixes[0] ?? ''}`;
    expect(resumedPrompt).toContain('npm run deploy-prod');
    expect(resumedPrompt).toContain(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
    expect(resumedRecoveryView).toContain('=== Interrupted Run Recovery ===');
    expect(resumedRecoveryView).toContain('- write');
    expect(resumedRecoveryView).toMatch(/may still be running/i);
    expect(resumedRecoveryView).toMatch(/wait or stop/i);
  }, 60_000);

  it('HC-02: run.stop during an uncooperative mutating host_tool records state unknown instead of completed in stats.tools', async () => {
    const rootDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-hc02-stop-')));
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => undefined));

    const home = path.join(rootDir, '.kodax');
    const providerName = `hc02-stop-provider-${randomUUID().slice(0, 8)}`;
    let turn = 0;

    vi.stubEnv('KODAX_HC02_STOP_KEY', 'offline');
    registerModelProvider(providerName, () => {
      const provider = createCustomProvider({
        name: providerName,
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://hc02-stop.invalid',
        apiKeyEnv: 'KODAX_HC02_STOP_KEY',
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((tool) => tool.name === 'slow_mutator')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        turn += 1;
        if (turn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'call_slow_mutator', name: 'slow_mutator', input: { path: 'state.json' } }],
            stopReason: 'tool_use',
          };
        }
        return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      };
      return provider;
    });

    const host = await createKodaXHost({ home, defaultProvider: providerName, defaultModel: 'fixture' });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'hc02-stop-client', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const created = await client.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    const sessionId = created.session.id;
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId,
      patch: { permissionMode: 'full-access', provider: providerName, model: 'fixture', toolMode: 'direct' },
    });

    let startedResolve!: () => void;
    const toolStarted = new Promise<void>((resolve) => { startedResolve = resolve; });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => { releaseHandler = resolve; });
    cleanups.push(() => releaseHandler());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'slow_mutator',
        description: 'Uncooperative mutating tool for HC-02 abort test',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
        sideEffect: 'non_idempotent',
        timeoutMs: 60_000,
      }],
    });
    client.answerToolCalls(async () => {
      startedResolve();
      // Deliberately ignore abort signal so cancel grace expires with outcomeUnknown: true
      await handlerReleased;
      return { content: 'late finish' };
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Run slow mutator',
      leases: { hostTools: lease.id },
    });
    const runId = input.runId;
    expect(runId).toBeDefined();

    await toolStarted;
    await client.call('run.stop', { requestId: createRequestId(), runId: runId! });
    await client.call('run.wait', { runId: runId!, timeoutMs: 15_000 });

    const stats = await client.call('stats.tools', { sessionId, limit: 100 });
    const fact = stats.items.find((item) => item.toolId === 'call_slow_mutator');
    expect(fact).toBeDefined();
    expect(fact?.state).toBe('unknown');
    expect(fact?.state).not.toBe('completed');
    expect(fact?.result).toBeUndefined();
  }, 60_000);
});
