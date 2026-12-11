/**
 * A real Host with a scripted model, for the tests of the REPL's v2 adapter.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { vi } from 'vitest';
import { awaitNoteWork, NEXT_STEP_SUGGESTION_PROMPT, SESSION_TITLE_SYSTEM_PROMPT } from '@kodax-ai/coding';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import { KodaXBaseProvider, KodaXProviderError, registerModelProvider, type KodaXProviderConfig, type KodaXStreamResult } from '@kodax-ai/llm';
import type { InkClientPlane } from '@kodax-ai/repl';

import { createKodaXRuntime } from './runtime-fixture.js';
import { connectHostRpc } from '@kodax-ai/host/internal/host-protocol/client';
import { createKodaXHostClient, createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { dialRuntimeDaemonHostRpc, type RuntimeDaemonEndpoint } from '@kodax-ai/host/internal/runtime-daemon/transport';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';
import { createReplClientPlane } from '../src/repl-host/plane.js';

export const MODEL = 'repl-v2-model';
/** Longer than a view sends of one item, so the rest must be read. */
export const LONG_REPLY = `${'a long reply '.repeat(1_200)}END`;

/**
 * `reject`: answers the first input, then the provider rejects every request with HTTP 400.
 * `background`: starts a shell command in the background that runs until it is stopped.
 * `stall`: like `suggest`, but title and suggestion requests wait until released or aborted.
 */
type ModelMode = 'answer' | 'brief' | 'ask' | 'hold' | 'reject' | 'background' | 'suggest' | 'stall';

const cleanup: Array<() => Promise<void> | void> = [];

/** Closes every Host `replHost` started; run it after each test. */
export async function disposeReplHosts(): Promise<void> {
  for (const task of cleanup.splice(0).reverse()) await task();
}

interface ScriptedModel {
  readonly provider: () => KodaXBaseProvider;
  readonly releaseAll: () => void;
  /** What each waiting request is: `turn`, `title`, `conversation-title` or `suggestion`. */
  readonly heldKinds: () => string[];
}

function scriptedModel(mode: ModelMode): ScriptedModel {
  const held = new Map<() => void, string>();
  const hold = (kind: string, signal: AbortSignal | undefined) => new Promise<void>((resolve, reject) => {
    const release = (): void => { held.delete(release); resolve(); };
    held.set(release, kind);
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => { held.delete(release); reject(signal.reason); }, { once: true });
  });
  class ScriptedProvider extends KodaXBaseProvider {
    readonly name = MODEL;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_REPL_V2_KEY', model: MODEL, supportsThinking: false };
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const [messages, tools, system, , , signal] = args;
      if (mode === 'brief' && JSON.stringify(messages).includes('Keep the decisions.')) {
        return { textBlocks: [{ type: 'text', text: 'The user is preparing a release. Keep the release decisions and their supporting evidence.' }],
          thinkingBlocks: [], toolBlocks: [] };
      }
      if (tools.length === 0 && system === SESSION_TITLE_SYSTEM_PROMPT) {
        const prompt = typeof messages[0]?.content === 'string' ? messages[0].content : '';
        const conversation = prompt.includes('<conversation>');
        if (mode === 'stall') await hold(conversation ? 'conversation-title' : 'title', signal);
        const text = conversation
          ? 'Regenerated Conversation Title'
          : '"Scripted Session Title."';
        return { textBlocks: [{ type: 'text', text }], toolBlocks: [], thinkingBlocks: [] };
      }
      const lastUser = messages.at(-1);
      if (lastUser?.role === 'user' && lastUser.content === NEXT_STEP_SUGGESTION_PROMPT) {
        if (mode === 'stall') await hold('suggestion', signal);
        return { textBlocks: [{ type: 'text', text: '把关卡做成可编辑的 JSON' }], toolBlocks: [], thinkingBlocks: [] };
      }
      if (tools.some(tool => tool.name === 'memory_reflect')) return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      if (mode === 'hold') await hold('turn', signal);
      if (mode === 'reject' && messages.some(message => message.role === 'assistant')) {
        throw new KodaXProviderError('Invalid request: content rejected', MODEL, { httpStatus: 400 });
      }
      const last = messages.at(-1)?.content;
      const answered = Array.isArray(last) && last.some(block => block.type === 'tool_result');
      if (mode === 'background' && !answered) {
        return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'serve-1', name: 'bash',
          input: { command: 'node -e "setInterval(() => undefined, 1000)"', run_in_background: true },
        }] };
      }
      if (mode === 'ask' && !answered) {
        return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'ask-1', name: 'ask_user_question',
          input: { question: 'Which colour?', options: [{ label: 'Red', value: 'red' }, { label: 'Blue', value: 'blue' }] },
        }] };
      }
      return {
        textBlocks: [{ type: 'text', text: mode === 'brief' ? 'Answered.' : LONG_REPLY }],
        toolBlocks: [],
        thinkingBlocks: [],
        ...(mode === 'suggest' || mode === 'stall'
          ? { usage: { inputTokens: 10_000, outputTokens: 200, totalTokens: 10_200, cachedReadTokens: 8_000 } }
          : {}),
      };
    }
  }
  return {
    provider: () => new ScriptedProvider(),
    releaseAll: () => { for (const release of [...held.keys()]) release(); },
    heldKinds: () => [...held.values()],
  };
}

/** A v2 client of a test Host, as the owner on this machine. */
export async function connectTestHost(
  host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>,
  paths: ReturnType<typeof resolveRuntimeDaemonPaths>,
): Promise<KodaXHostClient<'local'>> {
  const token = readRuntimeDaemonToken(paths);
  if (token === undefined) throw new Error('The test Host published no token.');
  return createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(host.endpoint), {
      client: { name: 'repl-v2', version: '1.0.0', instanceId: `repl-v2-${randomUUID()}` },
      auth: { scheme: 'ipc', token },
    }),
  });
}

export async function replHost(mode: ModelMode) {
  const homeDir = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-repl-v2-')));
  cleanup.push(() => rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const model = scriptedModel(mode);
  vi.stubEnv('KODAX_REPL_V2_KEY', 'offline-test');
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  const unregister = registerModelProvider(MODEL, () => model.provider());
  cleanup.push(async () => {
    model.releaseAll();
    await awaitNoteWork(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: MODEL });
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('The test Host could not take its home.');
  const endpoint: RuntimeDaemonEndpoint = process.platform === 'win32'
    ? { kind: 'pipe', path: `\\\\.\\pipe\\kodax-repl-v2-${randomUUID()}` }
    : { kind: 'unix', path: path.join(homeDir, 'host.sock') };
  const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint, sessionsDir: path.join(homeDir, '.kodax', 'sessions') });
  cleanup.push(() => host.close());
  const client = await connectTestHost(host, paths);
  cleanup.push(() => client.close());
  const { session } = await client.call('session.create', { requestId: createRequestId(), title: 'REPL', projectRoot: homeDir });
  return { client, model, homeDir, runtime, sessionId: session.id, plane: createReplClientPlane(client, async () => undefined) };
}

/** Follows the Session until `done` holds for a view. */
export async function viewWhere(plane: InkClientPlane, sessionId: string, done: (view: ClientSessionView) => boolean) {
  let close: () => void = () => undefined;
  const found = new Promise<ClientSessionView>((resolve) => {
    void plane.observe(sessionId, (view) => { if (done(view)) resolve(view); }).then((closer) => { close = closer; });
  });
  try { return await found; } finally { close(); }
}
