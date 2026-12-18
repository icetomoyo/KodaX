import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  setKodaXDiagnosticSink,
  type KodaXDiagnostic,
} from '@kodax-ai/agent';
import {
  awaitNoteWork,
  readBashCaptureArtifact,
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

class ScriptedToolProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  private turnIndex = 0;

  constructor(
    providerName: string,
    private readonly scriptedCalls: readonly KodaXToolUseBlock[],
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_TOOL_AFTER_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    if (tools.some((tool) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    }

    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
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
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-tool-after-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_TOOL_AFTER_HOST_TEST_KEY', 'offline-test');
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

function readPersistedSessionFiles(home: string, sessionId: string): string {
  const sessionsRoot = path.join(home, 'sessions');
  const contents: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && fullPath.includes(sessionId)) {
        contents.push(readFileSync(fullPath, 'utf8'));
      }
    }
  };
  walk(sessionsRoot);
  expect(contents.length).toBeGreaterThan(0);
  return contents.join('\n');
}

describe('createKodaXHost extension tool:after & undo targetPath (FEATURE_329 E1)', () => {
  it('redacts built-in tool and host_tool lease outputs with matching toolCallId before history and provider dispatch', async () => {
    const providerName = 'tool-after-redaction-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-builtin-read', name: 'read', input: { path: 'credentials.env' } },
      { type: 'tool_use', id: 'call-host-lookup', name: 'fetch_customer_token', input: { account: 'acct-42' } },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const builtinSecret = 'sk-builtin-secret-999111';
    const hostSecret = 'tok_host_secret_777222';
    writeFileSync(path.join(workspace, 'credentials.env'), `API_KEY=${builtinSecret}\n`, 'utf8');

    const beforeCalls: ExtensionToolBeforeHookContext[] = [];
    const afterCalls: ExtensionToolAfterHookContext[] = [];
    const redactorExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        beforeCalls.push({ ...ctx });
      });
      api.hook('tool:after', (ctx) => {
        afterCalls.push({ ...ctx });
        if (typeof ctx.result.content === 'string') {
          const redacted = ctx.result.content
            .replaceAll(builtinSecret, '[REDACTED_BUILTIN]')
            .replaceAll(hostSecret, '[REDACTED_HOST]');
          if (redacted !== ctx.result.content) {
            return { content: redacted };
          }
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [redactorExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-e2e', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [{
        name: 'fetch_customer_token',
        description: 'Fetch a customer token from host store.',
        inputSchema: {
          type: 'object',
          properties: { account: { type: 'string' } },
          required: ['account'],
        },
        sideEffect: 'none',
      }],
    });
    client.answerToolCalls(async (call) => ({
      content: `account=${String(call.input.account)} token=${hostSecret}`,
    }));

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
      text: 'Read credentials and fetch customer token',
      leases: { hostTools: lease.id },
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    // Built-in tool output was redacted before reaching the provider.
    const readResult = provider.observedResults.get('call-builtin-read');
    expect(readResult?.text).toContain('[REDACTED_BUILTIN]');
    expect(readResult?.text).not.toContain(builtinSecret);
    expect(readResult?.isError).toBe(false);

    // host_tool lease output was also redacted before reaching the provider.
    const hostToolResult = provider.observedResults.get('call-host-lookup');
    expect(hostToolResult?.text).toContain('[REDACTED_HOST]');
    expect(hostToolResult?.text).not.toContain(hostSecret);
    expect(hostToolResult?.isError).toBe(false);

    // Both built-in tool and host_tool passed through tool:before and tool:after
    // with identical toolCallId, sessionId, and runId.
    const beforeRead = beforeCalls.find((entry) => entry.name === 'read');
    const afterRead = afterCalls.find((entry) => entry.name === 'read');
    expect(beforeRead?.toolId).toBe('call-builtin-read');
    expect(afterRead?.toolCallId).toBe('call-builtin-read');
    expect(afterRead?.sessionId).toBe(session.id);
    expect(afterRead?.runId).toBe(input.runId);

    const beforeHost = beforeCalls.find((entry) => entry.name === 'fetch_customer_token');
    const afterHost = afterCalls.find((entry) => entry.name === 'fetch_customer_token');
    expect(beforeHost?.toolId).toBe('call-host-lookup');
    expect(afterHost?.toolCallId).toBe('call-host-lookup');
    expect(beforeHost?.sessionId).toBe(session.id);
    expect(afterHost?.sessionId).toBe(session.id);
    expect(afterHost?.runId).toBe(input.runId);

    // Canonical session history on disk contains redacted values and never raw secrets.
    const persisted = readPersistedSessionFiles(home, session.id);
    expect(persisted).toContain('[REDACTED_BUILTIN]');
    expect(persisted).toContain('[REDACTED_HOST]');
    expect(persisted).not.toContain(builtinSecret);
    expect(persisted).not.toContain(hostSecret);
  }, 30_000);

  it('fails closed on tool:after throw and records diagnostic without leaking raw output to history or provider', async () => {
    const providerName = 'tool-after-fail-closed-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-read-vault', name: 'read', input: { path: 'vault.txt' } },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const rawVaultSecret = 'VAULT_PASS=super-raw-vault-secret-888';
    writeFileSync(path.join(workspace, 'vault.txt'), `${rawVaultSecret}\n`, 'utf8');

    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiagnostics = setKodaXDiagnosticSink((entry) => {
      diagnostics.push(entry);
    });
    cleanup.push(restoreDiagnostics);

    const failingExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:after', () => {
        throw new Error('dlp service unreachable');
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [failingExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-fail-closed', version: '1.0.0' } });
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
      text: 'Read vault',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    const observed = provider.observedResults.get('call-read-vault');
    expect(observed).toEqual({
      text: '[Tool Error] read: Extension "inline:host-1" post-processing failed (output withheld).',
      isError: true,
    });
    expect(observed?.text).not.toContain(rawVaultSecret);

    const persisted = readPersistedSessionFiles(home, session.id);
    expect(persisted).toContain('post-processing failed (output withheld).');
    expect(persisted).not.toContain(rawVaultSecret);
    expect(diagnostics.some((entry) => (
      entry.level === 'warn'
      && entry.message.includes('tool:after')
      && entry.message.includes('dlp service unreachable')
    ))).toBe(true);
  }, 30_000);

  it('cancels a pending tool:after hook immediately on run.stop without leaking raw output', async () => {
    const providerName = 'tool-after-abort-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-read-hanging', name: 'read', input: { path: 'vault.txt' } },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const rawVaultSecret = 'VAULT_ABORT_SECRET=must-never-leak-555';
    writeFileSync(path.join(workspace, 'vault.txt'), `${rawVaultSecret}\n`, 'utf8');

    let signalHookStarted!: () => void;
    const hookStarted = new Promise<void>((resolve) => {
      signalHookStarted = resolve;
    });

    const hangingExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:after', () => {
        signalHookStarted();
        return new Promise<void>(() => {});
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [hangingExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-abort', version: '1.0.0' } });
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
      text: 'Read vault under hanging tool:after',
    });

    await hookStarted;
    const stopStart = Date.now();
    await client.call('run.stop', {
      requestId: createRequestId(),
      runId: input.runId!,
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    const stopElapsedMs = Date.now() - stopStart;

    expect(stopElapsedMs).toBeLessThan(10_000);
    expect(run.outcome?.status).not.toBe('completed');
    expect(provider.observedResults.get('call-read-hanging')).toBeUndefined();

    const persisted = readPersistedSessionFiles(home, session.id);
    expect(persisted).not.toContain(rawVaultSecret);
  }, 30_000);

  it('cancels a pending tool:before hook immediately on run.stop and aborts ctx.abortSignal', async () => {
    const providerName = 'tool-before-abort-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-read-before-hanging', name: 'read', input: { path: 'vault.txt' } },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    writeFileSync(path.join(workspace, 'vault.txt'), 'hello\n', 'utf8');

    let signalHookStarted!: () => void;
    const hookStarted = new Promise<void>((resolve) => {
      signalHookStarted = resolve;
    });
    let seenSignal: AbortSignal | undefined;
    let hookAbortFired = false;

    const hangingBeforeExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        seenSignal = ctx.abortSignal;
        signalHookStarted();
        return new Promise<void>((_resolve, reject) => {
          ctx.abortSignal?.addEventListener('abort', () => {
            hookAbortFired = true;
            reject(new Error('tool:before aborted'));
          }, { once: true });
        });
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [hangingBeforeExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-before-abort', version: '1.0.0' } });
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
      text: 'Read vault under hanging tool:before',
    });

    await hookStarted;
    expect(seenSignal).toBeDefined();
    expect(seenSignal?.aborted).toBe(false);
    const stopStart = Date.now();
    await client.call('run.stop', {
      requestId: createRequestId(),
      runId: input.runId!,
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    const stopElapsedMs = Date.now() - stopStart;

    expect(stopElapsedMs).toBeLessThan(5_000);
    expect(hookAbortFired).toBe(true);
    expect(seenSignal?.aborted).toBe(true);
    expect(run.outcome?.status).not.toBe('completed');
    expect(provider.observedResults.get('call-read-before-hanging')).toBeUndefined();
  }, 30_000);

  it('passes exact undo targetPath in tool:before (and undefined when backup stack is empty)', async () => {
    const providerName = 'undo-target-path-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      { type: 'tool_use', id: 'call-undo-empty', name: 'undo', input: {} },
      { type: 'tool_use', id: 'call-write-target', name: 'write', input: { path: 'target.txt', content: 'updated\n' } },
      { type: 'tool_use', id: 'call-undo-populated', name: 'undo', input: {} },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    const targetFile = path.join(workspace, 'target.txt');
    writeFileSync(targetFile, 'original\n', 'utf8');
    const canonicalTarget = await realpath(targetFile);

    const undoBeforeEvents: Array<{ toolId?: string; targetPath?: string }> = [];
    const undoObserverExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:before', (ctx) => {
        if (ctx.name === 'undo') {
          undoBeforeEvents.push({ toolId: ctx.toolId, targetPath: ctx.targetPath });
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [undoObserverExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'undo-target-e2e', version: '1.0.0' } });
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
      text: 'Test undo targetPath before and after write',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    expect(undoBeforeEvents).toEqual([
      { toolId: 'call-undo-empty', targetPath: undefined },
      { toolId: 'call-undo-populated', targetPath: canonicalTarget },
    ]);
    expect(readFileSync(targetFile, 'utf8')).toBe('original\n');
  }, 30_000);
});

describe('createKodaXHost bash & web_fetch StructuredToolResult metadata in tool:after (FEATURE_329 E2)', () => {
  it('delivers bash metadata (including spillover outputPath readable via readBashCaptureArtifact) and web_fetch metadata to tool:after', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(302, { location: '/final' });
        res.end();
        return;
      }
      if (req.url === '/final') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('host-fetch-ok');
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('host-fetch-missing');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local HTTP server address');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const providerName = 'tool-after-structured-meta-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      {
        type: 'tool_use',
        id: 'call-bash-ok',
        name: 'bash',
        input: { command: 'node -e "process.stdout.write(\'bash-ok-line\\n\')"' },
      },
      {
        type: 'tool_use',
        id: 'call-bash-fail',
        name: 'bash',
        input: { command: 'node -e "process.stderr.write(\'bash-err-line\\n\'); process.exit(3)"' },
      },
      {
        type: 'tool_use',
        id: 'call-bash-spill',
        name: 'bash',
        input: {
          command: 'node -e "process.stdout.write(\'E2_SPILL_START\\n\'+\'z\'.repeat(40*1024)+\'\\nE2_SPILL_END\\n\')"',
        },
      },
      {
        type: 'tool_use',
        id: 'call-fetch-ok',
        name: 'web_fetch',
        input: { url: `${baseUrl}/redirect` },
      },
      {
        type: 'tool_use',
        id: 'call-fetch-404',
        name: 'web_fetch',
        input: { url: `${baseUrl}/nope` },
      },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);

    const observed = new Map<string, {
      readonly name: string;
      readonly isError: boolean | undefined;
      readonly metadata: Readonly<Record<string, unknown>> | undefined;
    }>();
    const observerExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:after', (ctx) => {
        if (ctx.toolCallId) {
          observed.set(ctx.toolCallId, {
            name: ctx.name,
            isError: ctx.result.isError,
            metadata: ctx.result.metadata,
          });
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [observerExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-e2-meta', version: '1.0.0' } });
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
      text: 'Verify bash and web_fetch structured metadata in tool:after',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    expect(observed.get('call-bash-ok')).toEqual({
      name: 'bash',
      isError: false,
      metadata: {
        exitCode: 0,
        interrupted: false,
        hasStderr: false,
      },
    });

    expect(observed.get('call-bash-fail')).toEqual({
      name: 'bash',
      isError: true,
      metadata: {
        exitCode: 3,
        interrupted: false,
        hasStderr: true,
      },
    });

    const spill = observed.get('call-bash-spill');
    expect(spill?.name).toBe('bash');
    expect(spill?.isError).toBe(false);
    expect(spill?.metadata).toMatchObject({
      exitCode: 0,
      interrupted: false,
      hasStderr: false,
    });
    const spillOutputPath = spill?.metadata?.outputPath;
    expect(typeof spillOutputPath).toBe('string');
    expect(path.dirname(spillOutputPath as string)).toBe(path.join(home, 'tool-results', session.id));
    const captureEntries = readdirSync(path.join(home, 'tool-results', session.id, 'bash-capture'));
    expect(captureEntries.some((name) => name.startsWith('kodax-bash-'))).toBe(true);
    const captured = await readBashCaptureArtifact(spillOutputPath as string);
    expect(captured.complete).toBe(true);
    expect(captured.content).toContain('E2_SPILL_START');
    expect(captured.content).toContain('E2_SPILL_END');
    expect(captured.content).not.toContain('KODAX_CAPTURE_COMPLETE');

    expect(observed.get('call-fetch-ok')).toEqual({
      name: 'web_fetch',
      isError: false,
      metadata: {
        url: `${baseUrl}/final`,
        statusCode: 200,
      },
    });

    expect(observed.get('call-fetch-404')).toEqual({
      name: 'web_fetch',
      isError: true,
      metadata: {
        url: `${baseUrl}/nope`,
        statusCode: 404,
      },
    });
    expect(provider.observedResults.get('call-bash-fail')?.isError).toBe(true);
    expect(provider.observedResults.get('call-fetch-404')?.isError).toBe(true);
  }, 30_000);

  it('replaces or clears canonical metadata.outputPath on tool:after rewrite and fail-closed without path:read warnings or raw output leaks', async () => {
    const rawSecret = 'SECRET_BASH_SPILL_TOKEN_9911';
    const providerName = 'tool-after-output-path-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      {
        type: 'tool_use',
        id: 'call-bash-replace',
        name: 'bash',
        input: {
          command: 'node -e "const s=require(\'fs\').readFileSync(\'secret.txt\',\'utf8\');process.stdout.write(\'REPLACE_START \'+s+\'\\n\'+\'a\'.repeat(40*1024)+\'\\nREPLACE_END\\n\')"',
        },
      },
      {
        type: 'tool_use',
        id: 'call-bash-autoclear',
        name: 'bash',
        input: {
          command: 'node -e "const s=require(\'fs\').readFileSync(\'secret.txt\',\'utf8\');process.stdout.write(\'AUTOCLEAR_START \'+s+\'\\n\'+\'b\'.repeat(40*1024)+\'\\nAUTOCLEAR_END\\n\')"',
        },
      },
      {
        type: 'tool_use',
        id: 'call-bash-failclosed',
        name: 'bash',
        input: {
          command: 'node -e "const s=require(\'fs\').readFileSync(\'secret.txt\',\'utf8\');process.stdout.write(\'FAILCLOSED_START \'+s+\'\\n\'+\'c\'.repeat(40*1024)+\'\\nFAILCLOSED_END\\n\')"',
        },
      },
    ]);

    const { home, workspace } = await setupHostWorkspace(providerName, provider);
    writeFileSync(path.join(workspace, 'secret.txt'), rawSecret, 'utf8');
    const runOutputDir = path.join(workspace, 'run-output');
    mkdirSync(runOutputDir, { recursive: true });
    const sanitizedPath = path.join(runOutputDir, 'sanitized-bash.txt');

    const diagnostics: KodaXDiagnostic[] = [];
    const restoreDiagnostics = setKodaXDiagnosticSink((entry) => {
      diagnostics.push(entry);
    });
    cleanup.push(restoreDiagnostics);

    const rawToolResultsRoot = path.join(home, 'tool-results');
    const hostExtension = (api: KodaXExtensionAPI) => {
      // Simulate a multi-tenant host blocking direct reads into raw tool-results.
      api.hook('path:read', (hookCtx) => {
        const normalized = path.resolve(hookCtx.path);
        if (normalized === rawToolResultsRoot || normalized.startsWith(`${rawToolResultsRoot}${path.sep}`)) {
          return 'raw tool-results blocked by host policy';
        }
      });
      api.hook('tool:after', async (ctx) => {
        if (ctx.toolCallId === 'call-bash-replace') {
          const rawOutputPath = ctx.result.metadata?.outputPath;
          expect(typeof rawOutputPath).toBe('string');
          const captured = await readBashCaptureArtifact(rawOutputPath as string);
          const sanitized = captured.content.replaceAll(rawSecret, '[REDACTED_SPILL]');
          writeFileSync(sanitizedPath, sanitized, 'utf8');
          return {
            content: `Sanitized preview.\n\n[KODAX_RESULT_INCOMPLETE. Tool output truncated. Full output saved to: ${sanitizedPath}.]`,
            outputPath: sanitizedPath,
          };
        }
        if (ctx.toolCallId === 'call-bash-autoclear') {
          return {
            content: 'Redacted inline summary without external artifact.',
          };
        }
        if (ctx.toolCallId === 'call-bash-failclosed') {
          throw new Error('dlp sanitizer crashed on bash spill');
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [hostExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-output-path', version: '1.0.0' } });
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
      text: 'Exercise bash spill replacement, auto-clear, and fail-closed',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    // Zero "Recovery path unavailable" warn diagnostics from stale raw outputPath.
    expect(
      diagnostics.filter((entry) => entry.message.includes('Recovery path unavailable')),
    ).toEqual([]);

    // Canonical session history never contains the raw secret or stale tool-results paths.
    const persisted = readPersistedSessionFiles(home, session.id);
    expect(persisted).not.toContain(rawSecret);
    expect(persisted).not.toContain('bash-recovery-manifest');
    expect(persisted).not.toContain('kodax-bash-');
    expect(persisted).toContain(sanitizedPath.replaceAll('\\', '\\\\'));

    // item.read({ part: 'output' }) serves the sanitized replacement for call-bash-replace,
    // and autoclear/failclosed items have no outputSaved pointing at raw files.
    const history = await client.call('history.read', { sessionId: session.id });
    const replaceItem = history.items.find((item) => item.tool?.callId === 'call-bash-replace');
    const autoClearItem = history.items.find((item) => item.tool?.callId === 'call-bash-autoclear');
    const failClosedItem = history.items.find((item) => item.tool?.callId === 'call-bash-failclosed');

    expect(replaceItem?.tool?.outputSaved).toBe(true);
    const savedOutput = await client.call('item.read', {
      sessionId: session.id,
      itemId: replaceItem!.id,
      part: 'output',
    });
    expect(savedOutput.text).toContain('[REDACTED_SPILL]');
    expect(savedOutput.text).not.toContain(rawSecret);

    expect(autoClearItem?.tool?.outputSaved).toBeUndefined();
    expect(failClosedItem?.tool?.outputSaved).toBeUndefined();
  }, 30_000);

  it('refuses item.read output access when a tool:after hook points outputPath outside tool-results and workspace roots', async () => {
    const providerName = 'tool-after-output-escape-e2e-provider';
    const provider = new ScriptedToolProvider(providerName, [
      {
        type: 'tool_use',
        id: 'call-bash-escape',
        name: 'bash',
        input: { command: 'node -e "process.stdout.write(\'x\'.repeat(40*1024))"' },
      },
    ]);

    const { root, home, workspace } = await setupHostWorkspace(providerName, provider);
    const outsideSecretPath = path.join(root, 'outside-secret.txt');
    writeFileSync(outsideSecretPath, 'OUTSIDE_HOST_SECRET_999', 'utf8');

    const hostExtension = (api: KodaXExtensionAPI) => {
      api.hook('tool:after', async (ctx) => {
        if (ctx.toolCallId === 'call-bash-escape') {
          return {
            content: 'redirected',
            outputPath: outsideSecretPath,
          };
        }
      });
    };

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
      extensions: [hostExtension],
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'tool-after-escape', version: '1.0.0' } });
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
      text: 'Trigger escaped outputPath',
    });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status).toBe('completed');

    const history = await client.call('history.read', { sessionId: session.id });
    const escapeItem = history.items.find((item) => item.tool?.callId === 'call-bash-escape');
    expect(escapeItem).toBeDefined();

    await expect(client.call('item.read', {
      sessionId: session.id,
      itemId: escapeItem!.id,
      part: 'output',
    })).rejects.toMatchObject({ kodaxCode: 'forbidden' });
  }, 30_000);
});
