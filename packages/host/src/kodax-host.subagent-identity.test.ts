import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitNoteWork,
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
    if (tools.some((tool: KodaXToolDefinition) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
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
    await awaitNoteWork(5_000);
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

describe('createKodaXHost filesystem capability & zero-shell isolation paths (FEATURE_337 K02)', () => {
  function toolResultsText(messages: readonly KodaXMessage[]): string {
    const chunks: string[] = [];
    for (const msg of messages) {
      if (!Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          chunks.push(typeof block.content === 'string' ? block.content : JSON.stringify(block.content));
        }
      }
    }
    return chunks.join('\n');
  }

  it('blocks local fs and bash on capabilities.filesystem=none while keeping filesystem=read intact', async () => {
    const providerName = 'subagent-fs-capabilities-provider';
    const provider = new ScriptedActorProvider(providerName, {
      'FS_NONE_CHILD': [
        { type: 'tool_use', id: 'none-hallucinated-read', name: 'read', input: { path: 'sample.txt' } },
        { type: 'tool_use', id: 'none-hallucinated-bash', name: 'bash', input: { command: 'node -e "process.stdout.write(\'should-not-run\')"' } },
      ],
      'FS_READ_CHILD': [
        { type: 'tool_use', id: 'read-sample', name: 'read', input: { path: 'sample.txt' } },
      ],
    });
    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    writeFileSync(path.join(workspace, 'sample.txt'), 'hello-from-workspace\n', 'utf8');

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      defaultModel: providerName,
    });
    cleanup.push(() => host.close());

    const client = await host.connect({ client: { name: 'subagent-fs-cap-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Filesystem Capability Matrix',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // 1. capabilities.filesystem: 'none'
    const noneChild = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'fs-none',
      objective: 'FS_NONE_CHILD: verify no local filesystem or shell access.',
      forkTurns: 'none',
      capabilities: { filesystem: 'none', network: true, canAskUser: false },
    });
    const noneResult = await waitForActorTerminal(client, session.id, noneChild.actorPath, noneChild.turnId);
    expect(noneResult.state).toBe('completed');

    const noneTurns = provider.recordedTurns.filter((turn) =>
      JSON.stringify(turn.messages).includes('FS_NONE_CHILD'),
    );
    expect(noneTurns.length).toBeGreaterThanOrEqual(2);
    const noneTools = noneTurns[0]!.tools;
    for (const denied of ['read', 'glob', 'grep', 'write', 'edit', 'bash']) {
      expect(noneTools).not.toContain(denied);
    }
    expect(noneTools).toContain('web_fetch');
    const finalNoneResults = toolResultsText(noneTurns.at(-1)!.messages);
    expect(finalNoneResults).toContain('[Tool Error]');
    expect(finalNoneResults).not.toContain('hello-from-workspace');
    expect(finalNoneResults).not.toContain('should-not-run');

    // 2. capabilities.filesystem: 'read'
    const readChild = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'fs-read',
      objective: 'FS_READ_CHILD: read sample.txt.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: true, canAskUser: false },
    });
    const readResult = await waitForActorTerminal(client, session.id, readChild.actorPath, readChild.turnId);
    expect(readResult.state).toBe('completed');

    const readTurns = provider.recordedTurns.filter((turn) =>
      JSON.stringify(turn.messages).includes('FS_READ_CHILD'),
    );
    expect(readTurns.length).toBeGreaterThanOrEqual(2);
    const readTools = readTurns[0]!.tools;
    for (const kept of ['read', 'glob', 'grep', 'bash', 'web_fetch']) {
      expect(readTools).toContain(kept);
    }
    for (const writer of ['write', 'edit', 'multi_edit', 'insert_after_anchor', 'undo']) {
      expect(readTools).not.toContain(writer);
    }
    expect(toolResultsText(readTurns.at(-1)!.messages)).toContain('hello-from-workspace');
  }, 30_000);

  it('enforces all three deterministic zero-shell isolation paths under full-access', async () => {
    const providerName = 'subagent-zero-shell-paths-provider';
    const provider = new ScriptedActorProvider(providerName, {
      'ROOT_BASH_CHECK': [
        { type: 'tool_use', id: 'p3-root-bash', name: 'bash', input: { command: 'node -e "process.stdout.write(\'root-bash-allowed\\n\')"' } },
      ],
      'POLICY_NO_BASH_CHILD': [
        { type: 'tool_use', id: 'p1-bash', name: 'bash', input: { command: 'node -e "process.stdout.write(\'policy-leaked\')"' } },
        { type: 'tool_use', id: 'p1-read', name: 'read', input: { path: 'data.txt' } },
      ],
      'CAP_TOOLS_CHILD': [
        { type: 'tool_use', id: 'p2-bash', name: 'bash', input: { command: 'node -e "process.stdout.write(\'cap-leaked\')"' } },
        { type: 'tool_use', id: 'p2-read', name: 'read', input: { path: 'data.txt' } },
      ],
      'HOOK_BLOCK_CHILD': [
        { type: 'tool_use', id: 'p3-child-bash', name: 'bash', input: { command: 'node -e "process.stdout.write(\'hook-leaked\')"' } },
        { type: 'tool_use', id: 'p3-child-read', name: 'read', input: { path: 'data.txt' } },
      ],
    });
    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    writeFileSync(path.join(workspace, 'data.txt'), 'zero-shell-ok\n', 'utf8');

    const hookBlocks: string[] = [];
    const afterTools: Array<{ readonly name: string; readonly actorPath?: string }> = [];
    const childNoBashExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        if (ctx.actorPath === '/root/hook-child' && ctx.name === 'bash') {
          hookBlocks.push(ctx.actorPath);
          return `Blocked bash on child actor ${ctx.actorPath}.`;
        }
      });
      api.hook('tool:after', (ctx) => {
        afterTools.push({ name: ctx.name, ...(ctx.actorPath !== undefined ? { actorPath: ctx.actorPath } : {}) });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      defaultModel: providerName,
      extensions: [childNoBashExtension],
    });
    cleanup.push(() => host.close());

    const client = await host.connect({ client: { name: 'zero-shell-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // Path 1: SessionPolicy.tools excluding bash
    const { session: policySession } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Zero Shell Path 1 — SessionPolicy.tools',
      projectRoot: workspace,
      policy: { tools: ['read', 'glob', 'grep'] },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: policySession.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });
    const p1Child = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: policySession.id,
      taskName: 'policy-child',
      objective: 'POLICY_NO_BASH_CHILD: read data.txt.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    expect((await waitForActorTerminal(client, policySession.id, p1Child.actorPath, p1Child.turnId)).state).toBe('completed');
    const p1Turns = provider.recordedTurns.filter((turn) => JSON.stringify(turn.messages).includes('POLICY_NO_BASH_CHILD'));
    expect(p1Turns[0]!.tools).not.toContain('bash');
    expect(p1Turns[0]!.tools).toContain('read');
    const p1Results = toolResultsText(p1Turns.at(-1)!.messages);
    expect(p1Results).toContain('[Tool Error]');
    expect(p1Results).not.toContain('policy-leaked');
    expect(p1Results).toContain('zero-shell-ok');

    // Path 2 & Path 3 share a full-access session where root still has bash
    const { session: fullSession } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Zero Shell Paths 2 & 3 — capabilities.tools and tool:before({ actorPath })',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: fullSession.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName },
    });

    // Path 2: actor.spawn({ capabilities: { filesystem: 'read', tools: ['read', 'glob', 'grep'] } })
    const p2Child = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: fullSession.id,
      taskName: 'cap-tools-child',
      objective: 'CAP_TOOLS_CHILD: read data.txt.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', tools: ['read', 'glob', 'grep'], network: false, canAskUser: false },
    });
    expect((await waitForActorTerminal(client, fullSession.id, p2Child.actorPath, p2Child.turnId)).state).toBe('completed');
    const p2Turns = provider.recordedTurns.filter((turn) => JSON.stringify(turn.messages).includes('CAP_TOOLS_CHILD'));
    expect(p2Turns[0]!.tools).not.toContain('bash');
    expect(p2Turns[0]!.tools).toEqual(expect.arrayContaining(['read', 'glob', 'grep']));
    const p2Results = toolResultsText(p2Turns.at(-1)!.messages);
    expect(p2Results).toContain('[Tool Error]');
    expect(p2Results).not.toContain('cap-leaked');
    expect(p2Results).toContain('zero-shell-ok');

    // Path 3: tool:before({ actorPath }) blocks bash only on child while root can still run bash
    afterTools.length = 0;
    const p3Child = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: fullSession.id,
      taskName: 'hook-child',
      objective: 'HOOK_BLOCK_CHILD: attempt bash and read data.txt.',
      forkTurns: 'none',
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    expect((await waitForActorTerminal(client, fullSession.id, p3Child.actorPath, p3Child.turnId)).state).toBe('completed');
    expect(hookBlocks).toEqual(['/root/hook-child']);
    const p3Turns = provider.recordedTurns.filter((turn) => JSON.stringify(turn.messages).includes('HOOK_BLOCK_CHILD'));
    const p3Results = toolResultsText(p3Turns.at(-1)!.messages);
    expect(p3Results).toContain('Blocked bash on child actor /root/hook-child.');
    expect(p3Results).not.toContain('hook-leaked');
    expect(p3Results).toContain('zero-shell-ok');
    expect(afterTools.some((entry) => entry.actorPath === '/root/hook-child' && entry.name === 'bash')).toBe(false);
    expect(afterTools.some((entry) => entry.actorPath === '/root/hook-child' && entry.name === 'read')).toBe(true);

    // Root Run in the same session still executes bash cleanly
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: fullSession.id,
      text: 'ROOT_BASH_CHECK: run root bash check.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');
    expect(afterTools.some((entry) => entry.actorPath === undefined && entry.name === 'bash')).toBe(true);
    const rootTurns = provider.recordedTurns.filter((turn) => JSON.stringify(turn.messages).includes('ROOT_BASH_CHECK'));
    expect(toolResultsText(rootTurns.at(-1)!.messages)).toContain('root-bash-allowed');
  }, 30_000);

  it('threads actorPath and actorTurnId onto host_tool lease requests for child Actors while omitting them on root Runs', async () => {
    const providerName = 'subagent-host-tool-identity-provider';
    const provider = new ScriptedActorProvider(providerName, {
      root: [
        {
          type: 'tool_use',
          id: 'root-emit',
          name: 'emit_ui',
          input: { card: 'root' },
        },
      ],
      'CHILD_HOST_TOOL_MARKER': [
        {
          type: 'tool_use',
          id: 'child-emit',
          name: 'emit_ui',
          input: { card: 'child' },
        },
      ],
    });
    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'subagent-host-tool-id', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const observedCalls: Array<{
      readonly tool: string;
      readonly toolCallId?: string;
      readonly actorPath?: string;
      readonly actorTurnId?: string;
    }> = [];
    client.answerToolCalls(async (call) => {
      observedCalls.push({
        tool: call.tool,
        ...(call.toolCallId !== undefined ? { toolCallId: call.toolCallId } : {}),
        ...(call.actorPath !== undefined ? { actorPath: call.actorPath } : {}),
        ...(call.actorTurnId !== undefined ? { actorTurnId: call.actorTurnId } : {}),
      });
      if (call.actorPath) {
        return { content: `Blocked on child ${call.actorPath}`, isError: true };
      }
      return { content: 'Emitted on root' };
    });
    cleanup.push(() => client.answerToolCalls(undefined));

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'emit_ui',
        description: 'Emit UI card',
        inputSchema: { type: 'object', properties: { card: { type: 'string' } }, required: ['card'] },
        sideEffect: 'none',
        scriptCallable: false,
      }],
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Host tool actorPath correlation',
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Call emit_ui on root',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    const child = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId: session.id,
      taskName: 'ui-child',
      objective: 'CHILD_HOST_TOOL_MARKER: try emit_ui.',
      forkTurns: 'none',
      leases: { hostTools: lease.id },
      capabilities: { filesystem: 'read', network: false, canAskUser: false },
    });
    expect((await waitForActorTerminal(client, session.id, child.actorPath, child.turnId)).state).toBe('completed');

    expect(observedCalls).toEqual([
      { tool: 'emit_ui', toolCallId: 'root-emit' },
      { tool: 'emit_ui', toolCallId: 'child-emit', actorPath: '/root/ui-child', actorTurnId: child.turnId },
    ]);
  }, 30_000);
});
