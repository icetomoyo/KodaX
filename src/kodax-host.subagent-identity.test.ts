import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitLatestCodingMemoryReviewDrain,
  type ExtensionPathReadHookContext,
  type ExtensionToolAfterHookContext,
  type ExtensionToolBeforeHookContext,
  type KodaXExtensionAPI,
} from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolDefinition,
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

interface RecordedProviderTurn {
  readonly system: string;
  readonly tools: readonly string[];
  readonly messages: readonly KodaXMessage[];
}

class ScriptedActorProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly recordedTurns: RecordedProviderTurn[] = [];
  private readonly queues: Map<string, KodaXToolUseBlock[]>;

  constructor(
    providerName: string,
    queues: Record<string, readonly KodaXToolUseBlock[]>,
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_SUBAGENT_IDENTITY_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
    this.queues = new Map(
      Object.entries(queues).map(([key, calls]) => [key, [...calls]]),
    );
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    if (tools.some((tool: KodaXToolDefinition) => tool.name === 'commit_episode_learning_review')) {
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

    const toolNames = tools.map((tool: KodaXToolDefinition) => tool.name);
    this.recordedTurns.push({ system, tools: toolNames, messages });

    const serialized = JSON.stringify(messages);
    let lane = 'root';
    for (const key of this.queues.keys()) {
      if (key !== 'root' && serialized.includes(key)) {
        lane = key;
        break;
      }
    }

    const nextCall = this.queues.get(lane)?.shift();
    if (nextCall) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [nextCall],
      };
    }

    return {
      textBlocks: [{ type: 'text', text: `done:${lane}` }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function setupHostWorkspace(
  providerName: string,
  provider: ScriptedActorProvider,
): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-subagent-id-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_SUBAGENT_IDENTITY_TEST_KEY', 'offline-test');
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { root, home, workspace };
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

describe('createKodaXHost subagent hook identity & workMode inheritance (FEATURE_337 K01)', () => {
  it('omits actorPath/actorTurnId on root Runs (including script_exec) and threads them on child Actors across tool:before, tool:after, and path:read', async () => {
    const providerName = 'subagent-identity-hooks-provider';
    const provider = new ScriptedActorProvider(providerName, {
      root: [
        {
          type: 'tool_use',
          id: 'root-script-read',
          name: 'script_exec',
          input: {
            code: [
              "const a = await tools.read({ path: 'notes.txt' });",
              "const b = await tools.read({ path: 'child-restricted.txt' });",
              'return { a: a.content, b: b.content };',
            ].join('\n'),
          },
        },
      ],
      'CHILD_MARKER_ALPHA': [
        {
          type: 'tool_use',
          id: 'child-read-notes',
          name: 'read',
          input: { path: 'notes.txt' },
        },
        {
          type: 'tool_use',
          id: 'child-read-restricted',
          name: 'read',
          input: { path: 'child-restricted.txt' },
        },
      ],
    });

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const notesPath = path.join(workspace, 'notes.txt');
    const restrictedPath = path.join(workspace, 'child-restricted.txt');
    writeFileSync(notesPath, 'shared note\n', 'utf8');
    writeFileSync(restrictedPath, 'root-only content\n', 'utf8');

    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];
    const pathReadCalls: ExtensionPathReadHookContext[] = [];

    const identityExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
        if (ctx.actorPath !== undefined && ctx.name === 'read' && String(ctx.input.path ?? '').includes('child-restricted.txt')) {
          return `Child ${ctx.actorPath} is not allowed to read child-restricted.txt.`;
        }
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
      });
      api.hook('path:read', (ctx) => {
        pathReadCalls.push({ ...ctx });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      defaultModel: providerName,
      extensions: [identityExtension],
    });
    cleanup.push(() => host.close());

    const client = await host.connect({ client: { name: 'subagent-identity-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Subagent Identity Hooks',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'script' },
    });

    // 1. Root Run (executes script_exec -> read AND direct read of child-restricted.txt)
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Inspect notes via script and read child-restricted.txt.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    const rootBeforeReads = beforeCalls.filter((entry) => entry.name === 'read');
    const rootAfterReads = afterCalls.filter((entry) => entry.name === 'read');
    const rootPathReads = pathReadCalls.filter((entry) => entry.path.endsWith('notes.txt') || entry.path.endsWith('child-restricted.txt'));
    expect(rootBeforeReads.length).toBeGreaterThanOrEqual(2);
    expect(rootAfterReads.length).toBeGreaterThanOrEqual(2);
    expect(rootPathReads.length).toBeGreaterThanOrEqual(2);
    for (const entry of [...rootBeforeReads, ...rootAfterReads, ...rootPathReads]) {
      expect(entry.sessionId).toBe(session.id);
      expect('actorPath' in entry).toBe(false);
      expect('actorTurnId' in entry).toBe(false);
    }

    // 2. Child Actor spawned via actor.spawn
    beforeCalls.length = 0;
    afterCalls.length = 0;
    pathReadCalls.length = 0;

    const spawned = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'researcher',
      objective: 'CHILD_MARKER_ALPHA: read notes.txt and child-restricted.txt.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    const childResult = await waitForActorTerminal(client, session.id, spawned.actorPath, spawned.turnId);
    expect(childResult.state).toBe('completed');

    const childBeforeReads = beforeCalls.filter((entry) => entry.name === 'read');
    const childAfterReads = afterCalls.filter((entry) => entry.name === 'read');
    const childPathReads = pathReadCalls.filter((entry) => entry.path.endsWith('notes.txt'));

    expect(childBeforeReads).toHaveLength(2);
    expect(childAfterReads).toHaveLength(1); // second read was blocked by tool:before({ actorPath })
    expect(childPathReads.length).toBeGreaterThanOrEqual(1);

    for (const entry of [...childBeforeReads, ...childAfterReads, ...childPathReads]) {
      expect(entry.sessionId).toBe(session.id);
      expect(entry.actorPath).toBe('/root/researcher');
      expect(entry.actorTurnId).toBe(spawned.turnId);
    }
    expect(pathReadCalls.some((entry) => entry.path.endsWith('child-restricted.txt'))).toBe(false);
  }, 30_000);

  it('inherits workMode: agent on ordinary child Actors (no coding-only tools, direct toolMode) while keeping coding parents unchanged', async () => {
    const providerName = 'subagent-workmode-inheritance-provider';
    const provider = new ScriptedActorProvider(providerName, {});
    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      defaultModel: providerName,
    });
    cleanup.push(() => host.close());

    const client = await host.connect({ client: { name: 'subagent-workmode-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // 1. Agent-mode session -> ordinary child inherits 'agent' workMode (no coding-only tools, no script_exec)
    const { session: agentSession } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Agent Mode Child Test',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: agentSession.id,
      patch: { workMode: 'agent', permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    const agentChild = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: agentSession.id,
      taskName: 'agent-child',
      objective: 'AGENT_MODE_CHILD: summarize status.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    const agentChildResult = await waitForActorTerminal(client, agentSession.id, agentChild.actorPath, agentChild.turnId);
    expect(agentChildResult.state).toBe('completed');

    const agentChildTurn = provider.recordedTurns.find((turn) =>
      JSON.stringify(turn.messages).includes('AGENT_MODE_CHILD'),
    );
    expect(agentChildTurn).toBeDefined();
    expect(agentChildTurn!.tools).toContain('read');
    expect(agentChildTurn!.tools).not.toContain('script_exec');
    expect(agentChildTurn!.tools).not.toContain('repo_overview');
    expect(agentChildTurn!.tools).not.toContain('changed_scope');
    expect(agentChildTurn!.tools).not.toContain('lsp_definition');

    // 2. Coding-mode session -> ordinary child retains coding tools (and still direct toolMode)
    const { session: codingSession } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Coding Mode Child Test',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: codingSession.id,
      patch: { workMode: 'coding', permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    const codingChild = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: codingSession.id,
      taskName: 'coding-child',
      objective: 'CODING_MODE_CHILD: summarize status.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    const codingChildResult = await waitForActorTerminal(client, codingSession.id, codingChild.actorPath, codingChild.turnId);
    expect(codingChildResult.state).toBe('completed');

    const codingChildTurn = provider.recordedTurns.find((turn) =>
      JSON.stringify(turn.messages).includes('CODING_MODE_CHILD'),
    );
    expect(codingChildTurn).toBeDefined();
    expect(codingChildTurn!.tools).toContain('read');
    expect(codingChildTurn!.tools).toContain('repo_overview');
    expect(codingChildTurn!.tools).not.toContain('script_exec');
  }, 30_000);
});
