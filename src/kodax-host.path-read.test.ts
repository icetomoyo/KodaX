import { linkSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  awaitLatestCodingMemoryReviewDrain,
  PATH_READ_HOOK_TIMEOUT_MS,
  type ExtensionPathReadHookContext,
  type KodaXExtensionAPI,
} from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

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

class ScriptedToolProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, string>();
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly scriptedCalls: readonly KodaXToolUseBlock[],
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_PATH_READ_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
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

    for (const [id, content] of extractToolResults(messages)) {
      this.observedResults.set(id, content);
    }

    const nextCall = this.scriptedCalls[this.turnIndex];
    this.turnIndex += 1;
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

async function setupHostWorkspace(providerName: string, provider: ScriptedToolProvider): Promise<{
  readonly root: string;
  readonly home: string;
  readonly workspace: string;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-path-read-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_PATH_READ_HOST_TEST_KEY', 'offline-test');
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

describe('createKodaXHost extension path:read guard (FEATURE_328 S2)', () => {
  it('enforces path:read across glob, grep, and read with directory pruning, symlink/hardlink blocking, and zero sync timers', async () => {
    const providerName = 'path-read-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-glob-all', name: 'glob', input: { pattern: '**/*' } },
      { type: 'tool_use', id: 'call-glob-escape', name: 'glob', input: { pattern: '../**' } },
      { type: 'tool_use', id: 'call-grep-all', name: 'grep', input: { pattern: 'needle' } },
      { type: 'tool_use', id: 'call-read-symlink', name: 'read', input: { path: 'public/linked-private/nested/secret.txt' } },
      { type: 'tool_use', id: 'call-read-hardlink', name: 'read', input: { path: 'public/hardlinked-secret.txt' } },
      { type: 'tool_use', id: 'call-read-public', name: 'read', input: { path: 'public/visible.txt' } },
    ]);

    const { root, home, workspace } = await setupHostWorkspace(providerName, provider);
    const privateDir = path.join(workspace, 'private');
    const nestedPrivateDir = path.join(privateDir, 'nested');
    const publicDir = path.join(workspace, 'public');
    mkdirSync(nestedPrivateDir, { recursive: true });
    mkdirSync(publicDir, { recursive: true });

    const outsideSecret = path.join(root, 'outside-secret.txt');
    const secretFile = path.join(nestedPrivateDir, 'secret.txt');
    const publicFile = path.join(publicDir, 'visible.txt');
    writeFileSync(outsideSecret, 'needle outside\n', 'utf8');
    writeFileSync(secretFile, 'needle secret\n', 'utf8');
    writeFileSync(publicFile, 'needle public\n', 'utf8');

    const linkedPrivateDir = path.join(publicDir, 'linked-private');
    symlinkSync(privateDir, linkedPrivateDir, process.platform === 'win32' ? 'junction' : 'dir');
    const hardlinkFile = path.join(publicDir, 'hardlinked-secret.txt');
    linkSync(secretFile, hardlinkFile);
    const secretStat = statSync(secretFile);

    const seenHooks: ExtensionPathReadHookContext[] = [];
    const pathReadExtension = (api: KodaXExtensionAPI) => {
      api.hook('path:read', (hookCtx) => {
        seenHooks.push(hookCtx);
        if (
          hookCtx.path === privateDir
          || hookCtx.path.startsWith(`${privateDir}${path.sep}`)
        ) {
          return 'protected subtree';
        }
        if (hookCtx.kind === 'file') {
          const st = statSync(hookCtx.path);
          if (st.dev === secretStat.dev && st.ino === secretStat.ino) {
            return false;
          }
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [pathReadExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'path-read-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Inspect files',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    // Sync path:read fast-path must allocate zero 10s hook timers across the entire run.
    const pathReadTimerAllocations = setTimeoutSpy.mock.calls.filter(
      (call) => call[1] === PATH_READ_HOOK_TIMEOUT_MS,
    );
    expect(pathReadTimerAllocations).toHaveLength(0);

    const globAll = provider.observedResults.get('call-glob-all') ?? '';
    expect(globAll).toContain(publicFile);
    expect(globAll).not.toContain('secret.txt');
    expect(globAll).not.toContain('hardlinked-secret.txt');
    expect(globAll).not.toContain('linked-private');

    const globEscape = provider.observedResults.get('call-glob-escape') ?? '';
    expect(globEscape).toMatch(/^\[Tool Error\]/);
    expect(globEscape).not.toContain(outsideSecret);

    const grepAll = provider.observedResults.get('call-grep-all') ?? '';
    expect(grepAll).toContain('needle public');
    expect(grepAll).not.toContain('needle secret');
    expect(grepAll).not.toContain('hardlinked-secret.txt');

    expect(provider.observedResults.get('call-read-symlink')).toBe(
      '[Tool Error] File is unavailable under the active read policy.',
    );
    expect(provider.observedResults.get('call-read-hardlink')).toBe(
      '[Tool Error] File is unavailable under the active read policy.',
    );
    expect(provider.observedResults.get('call-read-public')).toContain('needle public');

    // Protected directory was pruned before recursion (nestedPrivateDir never visited)
    // and every hook invocation carried the active Session id.
    expect(seenHooks.some((entry) => entry.kind === 'directory' && entry.path === privateDir)).toBe(true);
    expect(seenHooks.some((entry) => entry.path === nestedPrivateDir)).toBe(false);
    expect(seenHooks.length).toBeGreaterThan(0);
    expect(seenHooks.every((entry) => entry.sessionId === session.id)).toBe(true);
  }, 30_000);

  it('fails closed across glob, grep, and read when a host extension path:read hook throws', async () => {
    const providerName = 'path-read-fail-closed-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-glob', name: 'glob', input: { pattern: '**/*' } },
      { type: 'tool_use', id: 'call-grep', name: 'grep', input: { pattern: 'needle' } },
      { type: 'tool_use', id: 'call-read', name: 'read', input: { path: 'public/visible.txt' } },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const publicDir = path.join(workspace, 'public');
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(path.join(publicDir, 'visible.txt'), 'needle public\n', 'utf8');

    const throwingExtension = (api: KodaXExtensionAPI) => {
      api.hook('path:read', () => {
        throw new Error('host guard failure');
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [throwingExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'path-read-fail-closed', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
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
      text: 'Inspect files under failing guard',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    expect(provider.observedResults.get('call-glob')).toBe('No files found');
    const grepResult = provider.observedResults.get('call-grep') ?? '';
    expect(grepResult).toContain('No matches');
    expect(grepResult).not.toContain('needle public');
    expect(provider.observedResults.get('call-read')).toBe(
      '[Tool Error] File is unavailable under the active read policy.',
    );
  }, 30_000);
});
