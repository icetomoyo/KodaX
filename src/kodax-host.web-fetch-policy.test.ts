import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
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
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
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

class ScriptedWebFetchProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  private scriptedCalls: KodaXToolUseBlock[] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_WEB_FETCH_POLICY_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  queueCalls(calls: readonly KodaXToolUseBlock[]): void {
    this.scriptedCalls = [...calls];
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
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

    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
    }

    const nextCall = this.scriptedCalls.shift();
    if (nextCall) {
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

async function startLocalServer(): Promise<{
  readonly baseUrl: string;
  readonly port: number;
  readonly hits: () => number;
  readonly resetHits: () => void;
}> {
  let count = 0;
  const server: Server = createServer((request, response) => {
    count += 1;
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end(`local-server-ok:${request.url ?? '/'}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to bind local test HTTP server');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    port: address.port,
    hits: () => count,
    resetHits: () => { count = 0; },
  };
}

async function setupHostWorkspace(providerName: string): Promise<{
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedWebFetchProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-web-fetch-policy-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_WEB_FETCH_POLICY_TEST_KEY', 'offline-test');
  const provider = new ScriptedWebFetchProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return { home, workspace, provider };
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

describe('createKodaXHost web_fetch policy hardening (FEATURE_337 K05)', () => {
  it('allows local web_fetch in a default Session, blocks private targets under allowPrivateNetwork: false on root Run and child Actor, and blocks credential-bearing URLs everywhere', async () => {
    const providerName = 'web-fetch-policy-e2e-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);
    const local = await startLocalServer();

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      defaultModel: providerName,
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'web-fetch-policy-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // 1. Default Session: direct local web_fetch succeeds, while credential-bearing URL is blocked.
    const defaultSession = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: defaultSession.session.id,
      patch: { permissionMode: 'full-access', toolMode: 'direct' },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'default-local-ok',
        name: 'web_fetch',
        input: { url: `${local.baseUrl}/allowed` },
      },
      {
        type: 'tool_use',
        id: 'default-cred-blocked',
        name: 'web_fetch',
        input: { url: `http://alice:topsecret@127.0.0.1:${local.port}/secret` },
      },
    ]);
    const defaultSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: defaultSession.session.id,
      text: 'Fetch local page and credential URL in default session.',
    });
    const defaultRun = await client.call('run.wait', { runId: defaultSubmit.input.runId! });
    expect(defaultRun.run.outcome?.status).toBe('completed');

    const localOkResult = provider.observedResults.get('default-local-ok');
    expect(localOkResult?.isError).toBe(false);
    expect(localOkResult?.text).toContain('local-server-ok:/allowed');

    const defaultCredResult = provider.observedResults.get('default-cred-blocked');
    expect(defaultCredResult?.isError).toBe(true);
    expect(defaultCredResult?.text).toMatch(/\[Tool Error\] web_fetch: .*credential/i);
    expect(defaultCredResult?.text).not.toContain('topsecret');
    expect(local.hits()).toBe(1);

    // 2. Restricted Session (policy: { allowPrivateNetwork: false }): blocks root Run and spawned child Actor.
    local.resetHits();
    const restrictedSession = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { allowPrivateNetwork: false },
    });
    const storedPolicy = await client.call('session.policy.get', {
      sessionId: restrictedSession.session.id,
    });
    expect(storedPolicy.policy).toEqual({ allowPrivateNetwork: false });

    const forked = await client.call('session.fork', {
      requestId: createRequestId(),
      sessionId: restrictedSession.session.id,
    });
    const forkedPolicy = await client.call('session.policy.get', {
      sessionId: forked.session.id,
    });
    expect(forkedPolicy.policy).toEqual({ allowPrivateNetwork: false });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: restrictedSession.session.id,
      patch: { permissionMode: 'full-access', toolMode: 'direct' },
    });

    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'restricted-root-local',
        name: 'web_fetch',
        input: { url: `${local.baseUrl}/root-private` },
      },
      {
        type: 'tool_use',
        id: 'restricted-root-cred',
        name: 'web_fetch',
        input: { url: `http://bob:childsecret@127.0.0.1:${local.port}/secret` },
      },
    ]);
    const restrictedSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: restrictedSession.session.id,
      text: 'Try local private and credential URLs in restricted session.',
    });
    const restrictedRun = await client.call('run.wait', { runId: restrictedSubmit.input.runId! });
    expect(restrictedRun.run.outcome?.status).toBe('completed');

    const rootLocalResult = provider.observedResults.get('restricted-root-local');
    expect(rootLocalResult?.isError).toBe(true);
    expect(rootLocalResult?.text).toMatch(/\[Tool Error\] web_fetch: .*private network/i);

    const rootCredResult = provider.observedResults.get('restricted-root-cred');
    expect(rootCredResult?.isError).toBe(true);
    expect(rootCredResult?.text).toMatch(/\[Tool Error\] web_fetch: .*credential/i);
    expect(rootCredResult?.text).not.toContain('childsecret');
    expect(local.hits()).toBe(0);

    // 3. Spawned child Actor with network: true still inherits allowPrivateNetwork: false monotonically.
    provider.queueCalls([
      {
        type: 'tool_use',
        id: 'restricted-child-local',
        name: 'web_fetch',
        input: { url: `${local.baseUrl}/child-private` },
      },
    ]);
    const spawned = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: restrictedSession.session.id,
      taskName: 'fetcher',
      objective: 'Fetch local server from child actor.',
      forkTurns: 'none',
      capabilities: { filesystem: 'none', network: true, canAskUser: false },
    });
    const childResult = await waitForActorTerminal(
      client,
      restrictedSession.session.id,
      spawned.actorPath,
      spawned.turnId,
    );
    expect(childResult.state).toBe('completed');

    const childLocalResult = provider.observedResults.get('restricted-child-local');
    expect(childLocalResult?.isError).toBe(true);
    expect(childLocalResult?.text).toMatch(/\[Tool Error\] web_fetch: .*private network/i);
    expect(local.hits()).toBe(0);
  }, 60_000);
});
