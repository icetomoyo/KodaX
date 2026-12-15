import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { persistCompactedSessionHistory } from '@kodax-ai/agent';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { CACHE_FILE_MARKER } from './session/conversation-page-cache-files.js';
import { readEffectiveSessionMetadata } from './session/resume-discovery.js';
import { FileSessionStorage } from './session/storage.js';

const PROVIDER = 'session-write-host-test';
const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) await task();
}, 60_000);

async function findSessionMainPath(sessionsDir: string, sessionId: string): Promise<string> {
  const walk = async (dir: string): Promise<string | undefined> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = await walk(full);
        if (hit) return hit;
      } else if (entry.name === `${sessionId}.jsonl`) {
        return full;
      }
    }
    return undefined;
  };
  const found = await walk(sessionsDir);
  if (!found) throw new Error(`Session main file not found for ${sessionId}`);
  return found;
}

async function listCacheDataFiles(mainPath: string, sessionId: string): Promise<string[]> {
  const dir = path.dirname(mainPath);
  const prefix = `${sessionId}${CACHE_FILE_MARKER}`;
  return (await readdir(dir))
    .filter((name) => name.startsWith(prefix) && name.endsWith('.data'))
    .sort();
}

async function openHostAt(
  home: string,
  onAgentStream?: () => Promise<void> | void,
  options?: {
    readonly streamAgent?: (
      ...args: Parameters<KodaXBaseProvider['stream']>
    ) => Promise<KodaXStreamResult>;
    readonly answerTool?: (name: string) => Promise<{ readonly content: string }>;
  },
) {
  class ScriptedProvider extends KodaXBaseProvider {
    readonly name = PROVIDER;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_SESSION_WRITE_HOST_TEST_KEY',
      model: PROVIDER,
      supportsThinking: false,
      contextWindow: 2_000_000,
    };

    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      const [, tools] = args;
      if (!tools.some((tool) => tool.name === 'probe_noop')) {
        return { textBlocks: [{ type: 'text', text: 'Short summary' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
      if (options?.streamAgent) {
        return options.streamAgent(...args);
      }
      await onAgentStream?.();
      return { textBlocks: [{ type: 'text', text: 'ack' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }

  const unregister = registerModelProvider(PROVIDER, () => new ScriptedProvider());
  const host = await createKodaXHost({ home, defaultProvider: PROVIDER });
  const client = await host.connect({ client: { name: 'session-write-e2e', version: '1.0.0' } });
  const { lease } = await client.call('lease.register', {
    requestId: createRequestId(),
    kind: 'host_tool',
    tools: [{
      name: 'probe_noop',
      description: 'No-op probe tool.',
      inputSchema: { type: 'object', properties: {} },
      sideEffect: 'idempotent',
      scriptCallable: false,
    }],
  });
  client.answerToolCalls(async (call) => options?.answerTool ? options.answerTool(call.name) : { content: 'ok' });

  const close = async () => {
    try {
      await client.close();
      await host.close();
      await awaitNoteWork(5_000);
    } finally {
      unregister();
    }
  };
  return { client, leaseId: lease.id, close };
}

async function openHost(
  onAgentStream?: () => Promise<void> | void,
  options?: { readonly draft?: boolean },
) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-session-write-')));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });

  vi.stubEnv('KODAX_SESSION_WRITE_HOST_TEST_KEY', 'offline-test');
  let active = await openHostAt(home, onAgentStream);
  let closed = false;
  const closeActive = async () => {
    if (closed) return;
    closed = true;
    await active.close();
  };

  // Close client, host, background note work, and env BEFORE deleting temp dir (Windows handle cleanup).
  cleanup.push(async () => {
    try {
      await closeActive();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const { session } = await active.client.call('session.create', {
    requestId: createRequestId(),
    projectRoot: workspace,
    ...(options?.draft ? { draft: true } : {}),
  });
  await active.client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      workMode: 'agent',
      toolMode: 'direct',
      permissionMode: 'full-access',
      provider: PROVIDER,
      model: PROVIDER,
    },
  });

  return {
    client: active.client,
    sessionId: session.id,
    leaseId: active.leaseId,
    sessionsDir: path.join(home, 'sessions'),
    workspace,
  };
}

// Valid 1x1 PNG (transparent pixel) for visual input admission verification.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

it('promotes a draft on first input and appends subsequent user input linearly without replacing main.jsonl or rebuilding cache data', async () => {
  let inspectAtStream: (() => Promise<void>) | undefined;
  const { client, sessionId, leaseId, sessionsDir } = await openHost(async () => {
    await inspectAtStream?.();
  }, { draft: true });

  // Before the first user message, session.create stays a Host-local draft (no main.jsonl on disk).
  expect(existsSync(sessionsDir) && (await readdir(sessionsDir, { recursive: true })).some((f) => String(f).endsWith(`${sessionId}.jsonl`))).toBe(false);

  // Turn 1 promotes the draft session and creates the initial main file + page cache.
  const first = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'First turn ' + 'a'.repeat(32 * 1024),
    leases: { hostTools: leaseId },
  });
  const firstRun = await client.call('run.wait', { runId: first.input.runId! });
  expect(firstRun.run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const mainPath = await findSessionMainPath(sessionsDir, sessionId);
  // Turn 1's committed text-only turn leaves uiHistory empty (no-op checkpoint).

  const beforeBytes = await readFile(mainPath);
  const beforeStat = await stat(mainPath, { bigint: true });
  const beforeCacheFiles = await listCacheDataFiles(mainPath, sessionId);
  expect(beforeCacheFiles).toHaveLength(1);

  // Observe main.jsonl right after input admission + initial runner boundary (before model answer).
  let observedPrefixMatch = false;
  let observedSameInode = false;
  let observedCacheFiles: string[] = [];
  inspectAtStream = async () => {
    const duringBytes = await readFile(mainPath);
    const duringStat = await stat(mainPath, { bigint: true });
    observedPrefixMatch = duringBytes.length > beforeBytes.length
      && duringBytes.subarray(0, beforeBytes.length).equals(beforeBytes);
    observedSameInode = duringStat.ino === beforeStat.ino;
    observedCacheFiles = await listCacheDataFiles(mainPath, sessionId);
  };

  const second = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Second turn question',
    leases: { hostTools: leaseId },
  });
  const secondRun = await client.call('run.wait', { runId: second.input.runId! });
  expect(secondRun.run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  expect(observedPrefixMatch).toBe(true);
  expect(observedSameInode).toBe(true);
  expect(observedCacheFiles).toEqual(beforeCacheFiles);

  const loaded = await new FileSessionStorage({ sessionsDir }).load(sessionId);
  expect(loaded?.messages).toHaveLength(4);
  expect(loaded?.messages[2]).toMatchObject({ role: 'user', content: 'Second turn question' });
  expect(loaded?.messages[3]).toMatchObject({ role: 'assistant' });
}, 30_000);

it('preserves branch topology across real rewind() with rewind_marker, retained abandoned branch, and exact parentId', async () => {
  const { client, sessionId, leaseId, sessionsDir } = await openHost();

  const first = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Turn 1',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: first.input.runId! })).run.outcome?.status).toBe('completed');

  const second = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Turn 2 branch A',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: second.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  // Real rewind() to Turn 1 assistant leaf creates a rewind_marker topology entry.
  const storage = new FileSessionStorage({ sessionsDir });
  const beforeRewind = await storage.load(sessionId);
  const turn1AssistantId = beforeRewind?.lineage?.entries.filter((e) => e.type === 'message')[1]?.id;
  const branchAUserId = beforeRewind?.lineage?.entries.filter((e) => e.type === 'message')[2]?.id;
  expect(turn1AssistantId).toBeTruthy();
  expect(branchAUserId).toBeTruthy();
  await storage.rewind(sessionId, turn1AssistantId!);

  const third = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Turn 2 branch B',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: third.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const afterBranch = await storage.load(sessionId);
  const fullLineage = await storage.loadFullLineage(sessionId);
  expect(afterBranch?.messages.map((m) => (m.role === 'user' ? m.content : m.role))).toEqual([
    'Turn 1',
    'assistant',
    'Turn 2 branch B',
    'assistant',
  ]);
  expect(fullLineage?.entries.some((e) => e.type === 'rewind_marker')).toBe(true);
  expect(fullLineage?.entries.some((e) => e.id === branchAUserId)).toBe(true);
  const branchBEntry = afterBranch?.lineage?.entries.find((e) => e.type === 'message' && e.message.content === 'Turn 2 branch B');
  expect(branchBEntry?.parentId).toBe(turn1AssistantId);
}, 30_000);

it('reuses a pre-persisted inputId on admission retry via no-op skip without duplicating messages or rewriting main.jsonl', async () => {
  let inspectAtStream: (() => Promise<void>) | undefined;
  const { client, sessionId, leaseId, sessionsDir } = await openHost(async () => {
    await inspectAtStream?.();
  });

  const first = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Turn 1',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: first.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const mainPath = await findSessionMainPath(sessionsDir, sessionId);

  // Simulate a crash after canonical input save but before Run registration: pre-persist inputId on disk,
  // then submit that same inputId via input.submit so run-admission hits its saved-input no-op branch.
  const storage = new FileSessionStorage({ sessionsDir });
  const retryRequestId = createRequestId();
  const preRetry = await storage.load(sessionId);
  await storage.save(sessionId, {
    ...preRetry!,
    lineage: undefined,
    messages: [
      ...preRetry!.messages,
      { role: 'user', content: 'Recovered retry prompt', inputId: retryRequestId, timestamp: new Date().toISOString() },
    ],
  });
  const statBeforeRetry = await stat(mainPath, { bigint: true });
  let statAtRetryStream: Awaited<ReturnType<typeof stat>> | undefined;
  inspectAtStream = async () => {
    statAtRetryStream = await stat(mainPath, { bigint: true });
  };

  const retrySubmit = await client.call('input.submit', {
    requestId: retryRequestId,
    sessionId,
    text: 'Recovered retry prompt',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: retrySubmit.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const afterRetry = await storage.load(sessionId);
  expect(afterRetry?.messages.filter((m) => m.inputId === retryRequestId)).toHaveLength(1);
  // Admission + initial runner boundary hit no-op skip (same inode & exact byte size at stream time).
  expect(statAtRetryStream?.ino).toBe(statBeforeRetry.ino);
  expect(statAtRetryStream?.size).toBe(statBeforeRetry.size);
}, 30_000);

it('persists visual input artifacts and extension records through locked input admission', async () => {
  const { client, sessionId, leaseId, sessionsDir, workspace } = await openHost();
  const imagePath = path.join(workspace, 'pixel.png');
  writeFileSync(imagePath, TINY_PNG);

  const first = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Warmup turn',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: first.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const visual = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'Inspect this image',
    localAttachments: [{ kind: 'image', path: imagePath, mediaType: 'image/png' }],
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: visual.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  const loaded = await new FileSessionStorage({ sessionsDir }).load(sessionId);
  expect(loaded?.messages).toHaveLength(4);
  expect(loaded?.extensionRecords?.some((r) => r.extensionId.includes('visual') || r.type.includes('visual'))).toBe(true);
}, 30_000);

it('does not resurrect rewound history when another storage instance rewinds between admission read and save', async () => {
  const { client, sessionId, leaseId, sessionsDir } = await openHost();

  const submit = async (text: string) => {
    const res = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text,
      leases: { hostTools: leaseId },
    });
    expect((await client.call('run.wait', { runId: res.input.runId! })).run.outcome?.status).toBe('completed');
    await awaitNoteWork(5_000);
  };

  await submit('U1');
  await submit('U2');

  const before = await new FileSessionStorage({ sessionsDir }).load(sessionId);
  expect(before?.messages).toHaveLength(4);
  const u2Entry = before?.lineage?.entries.find((e) => e.type === 'message' && e.message.content === 'U2');
  const a2Entry = before?.lineage?.entries.filter((e) => e.type === 'message').at(-1);
  expect(u2Entry?.id).toBeTruthy();
  expect(a2Entry?.id).toBeTruthy();

  // Trigger a concurrent rewind from a second storage instance right after startRun's second load (run-admission.ts:616) reads [U1, A1, U2, A2].
  const origLoad = FileSessionStorage.prototype.load;
  let startRunLoads = 0;
  let rewound = false;
  const loadSpy = vi.spyOn(FileSessionStorage.prototype, 'load').mockImplementation(async function (this: FileSessionStorage, id: string) {
    const stack = new Error().stack ?? '';
    const loaded = await origLoad.call(this, id);
    if (id === sessionId && stack.includes('startRun')) {
      startRunLoads += 1;
      if (!rewound && startRunLoads === 2 && loaded?.messages.length === 4) {
        rewound = true;
        const other = new FileSessionStorage({ sessionsDir });
        await other.rewind(sessionId, u2Entry!.id);
      }
    }
    return loaded;
  });

  try {
    await submit('U3');
  } finally {
    loadSpy.mockRestore();
  }

  expect(rewound).toBe(true);
  const cold = new FileSessionStorage({ sessionsDir });
  const after = await cold.load(sessionId);
  const fullLineage = await cold.loadFullLineage(sessionId);
  // Active path must be U1 -> A1 -> U2 -> U3 -> A3 (withdrawn A2 must NOT be resurrected).
  expect(after?.messages.map((m) => (m.role === 'user' ? m.content : m.role))).toEqual([
    'U1',
    'assistant',
    'U2',
    'U3',
    'assistant',
  ]);
  expect(fullLineage?.entries.some((e) => e.type === 'rewind_marker')).toBe(true);
  expect(fullLineage?.entries.some((e) => e.id === a2Entry!.id)).toBe(true);
  const u3Entry = after?.lineage?.entries.find((e) => e.type === 'message' && e.message.content === 'U3');
  expect(u3Entry?.parentId).toBe(u2Entry!.id);
}, 30_000);

it('persists a concurrent same-content user input with a different inputId on admission', async () => {
  const { client, sessionId, leaseId, sessionsDir } = await openHost();

  const first = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: 'U1',
    leases: { hostTools: leaseId },
  });
  expect((await client.call('run.wait', { runId: first.input.runId! })).run.outcome?.status).toBe('completed');
  await awaitNoteWork(5_000);

  // Race: another instance saves identical content "same" with inputId "external-B" right after startRun's second load reads [U1, A1].
  const origLoad = FileSessionStorage.prototype.load;
  let startRunLoads = 0;
  let raced = false;
  let postAdmissionInputIds: Array<string | undefined> | undefined;
  const loadSpy = vi.spyOn(FileSessionStorage.prototype, 'load').mockImplementation(async function (this: FileSessionStorage, id: string) {
    const stack = new Error().stack ?? '';
    const loaded = await origLoad.call(this, id);
    if (id === sessionId && stack.includes('startRun')) {
      startRunLoads += 1;
      if (!raced && startRunLoads === 2 && loaded?.messages.length === 2) {
        raced = true;
        const other = new FileSessionStorage({ sessionsDir });
        await other.save(sessionId, {
          ...loaded,
          lineage: undefined,
          messages: [...loaded.messages, { role: 'user', content: 'same', inputId: 'external-B', timestamp: new Date().toISOString() }],
        });
      }
    } else if (raced && postAdmissionInputIds === undefined && id === sessionId && !stack.includes('run-admission')) {
      // First read after admission (before Runner persists its own boundary).
      postAdmissionInputIds = (loaded?.messages ?? [])
        .filter((m) => m.role === 'user' && m.content === 'same')
        .map((m) => m.inputId);
    }
    return loaded;
  });

  let submittedInputId: string | undefined;
  try {
    const second = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'same',
      leases: { hostTools: leaseId },
    });
    submittedInputId = second.input.id;
    expect((await client.call('run.wait', { runId: second.input.runId! })).run.outcome?.status).toBe('completed');
    await awaitNoteWork(5_000);
  } finally {
    loadSpy.mockRestore();
  }

  expect(raced).toBe(true);
  expect(submittedInputId).toBeTruthy();
  expect(postAdmissionInputIds).toContain('external-B');
  expect(postAdmissionInputIds).toContain(submittedInputId);
}, 30_000);

it('preserves exact Provider stream inputs across tool calls, Host restarts, rewind, and compacted archives', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-provider-equiv-')));
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const sessionsDir = path.join(home, 'sessions');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(home, { recursive: true });
  vi.stubEnv('KODAX_SESSION_WRITE_HOST_TEST_KEY', 'offline-test');

  const captured: Array<{
    readonly messages: readonly KodaXMessage[];
    readonly toolCount: number;
    readonly systemLength: number;
  }> = [];
  let toolStep = 0;
  let streamCall = 0;

  const streamAgent = async (
    ...[messages, tools, system]: Parameters<KodaXBaseProvider['stream']>
  ): Promise<KodaXStreamResult> => {
    captured.push({
      messages: structuredClone(messages),
      toolCount: tools.length,
      systemLength: system.length,
    });
    streamCall += 1;
    if (streamCall === 1) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        toolBlocks: [{ type: 'tool_use', id: 'call_pre_1', name: 'probe_noop', input: {} }],
        stopReason: 'tool_use',
      };
    }
    if (streamCall === 6) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        toolBlocks: [{ type: 'tool_use', id: 'call_post_2', name: 'probe_noop', input: {} }],
        stopReason: 'tool_use',
      };
    }
    return {
      textBlocks: [{ type: 'text', text: `reply-${streamCall}` }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  };
  const answerTool = async () => {
    toolStep += 1;
    return { content: toolStep === 1 ? 'TOOL-FACT-PRE-77' : 'TOOL-FACT-POST-88' };
  };

  let active = await openHostAt(home, undefined, { streamAgent, answerTool });
  let closed = false;
  const closeActive = async () => {
    if (closed) return;
    closed = true;
    await active.close();
  };
  const restartHost = async () => {
    await closeActive();
    active = await openHostAt(home, undefined, { streamAgent, answerTool });
    closed = false;
  };
  cleanup.push(async () => {
    try {
      await closeActive();
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  const { session } = await active.client.call('session.create', {
    requestId: createRequestId(),
    projectRoot: workspace,
  });
  await active.client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      workMode: 'agent',
      toolMode: 'direct',
      permissionMode: 'full-access',
      provider: PROVIDER,
      model: PROVIDER,
    },
  });

  const submit = async (text: string) => {
    const res = await active.client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text,
      leases: { hostTools: active.leaseId },
    });
    expect((await active.client.call('run.wait', { runId: res.input.runId! })).run.outcome?.status).toBe('completed');
    await awaitNoteWork(5_000);
  };

  // Turn 1 (user token + tool call/result) + Turn 2 (linear follow-up).
  await submit('Remember token TOKEN-ALPHA-942 and run probe_noop.');
  await submit('Confirm both facts.');

  // Cold Host restart #1, then create a branch and rewind back to Turn 2 leaf.
  await restartHost();
  await submit('WRONG-BRANCH-SECRET-999');

  const storage = new FileSessionStorage({ sessionsDir });
  const beforeRewind = (await storage.load(session.id))!;
  const turn2Assistant = beforeRewind.lineage!.entries.find(
    (e) => e.type === 'message' && e.message.role === 'assistant' && JSON.stringify(e.message.content).includes('reply-3'),
  );
  expect(turn2Assistant).toBeDefined();
  await storage.rewind(session.id, turn2Assistant!.id);

  // Turn 4 continues on the original branch; abandoned branch must be excluded from Provider input.
  await submit('Continue on original branch.');

  // Persist a real compaction transaction (archiving pre-compaction island to .islands.jsonl).
  const beforeCompact = (await storage.load(session.id))!;
  const summaryText = 'Compacted summary: TOKEN-ALPHA-942 and TOOL-FACT-PRE-77.';
  await persistCompactedSessionHistory({
    storage,
    sessionId: session.id,
    compactedMessages: [
      { role: 'system', content: `[对话历史摘要]\n\n${summaryText}` },
      ...beforeCompact.messages.slice(-2),
    ],
    update: {
      preCompactionMessages: beforeCompact.messages,
      anchor: {
        summary: summaryText,
        tokensBefore: 1200,
        tokensAfter: 300,
        entriesRemoved: Math.max(0, beforeCompact.messages.length - 2),
        reason: 'manual',
      },
    },
  });

  // Turn 5 (post-compaction tool call) -> Cold Host restart #2 -> Turn 6 (final recall).
  await submit('Run post-compaction check.');
  await restartHost();
  await submit('Final verification.');

  expect(captured).toHaveLength(8);
  expect(toolStep).toBe(2);
  // Consistent tool definitions & system prompt across all 8 Provider stream calls.
  for (const call of captured) {
    expect(call.toolCount).toBe(captured[0]!.toolCount);
    expect(call.systemLength).toBe(captured[0]!.systemLength);
  }

  const serialize = (messages: readonly KodaXMessage[]) => JSON.stringify(messages);
  // Call #2: paired pre-compaction tool_use & tool_result.
  expect(serialize(captured[1]!.messages)).toContain('call_pre_1');
  expect(serialize(captured[1]!.messages)).toContain('TOOL-FACT-PRE-77');
  // Call #5 (after restart + rewind): retains original facts, excludes abandoned branch.
  expect(serialize(captured[4]!.messages)).toContain('TOKEN-ALPHA-942');
  expect(serialize(captured[4]!.messages)).toContain('TOOL-FACT-PRE-77');
  expect(serialize(captured[4]!.messages)).not.toContain('WRONG-BRANCH-SECRET-999');
  // Call #8 (after compaction + tool call + second cold restart): retains summary + paired post-compaction tool result, zero rewound leakage.
  const finalPayload = serialize(captured[7]!.messages);
  expect(finalPayload).toContain(summaryText);
  expect(finalPayload).toContain('call_post_2');
  expect(finalPayload).toContain('TOOL-FACT-POST-88');
  expect(finalPayload).not.toContain('WRONG-BRANCH-SECRET-999');

  // Full historical recall & paged conversation cache retain archived pre-compaction originals while excluding the rewound branch.
  const cold = new FileSessionStorage({ sessionsDir });
  const fullSnapshot = await cold.readFullSnapshot(session.id);
  const fullJson = JSON.stringify(fullSnapshot?.lineage?.entries ?? []);
  expect(fullJson).toContain('TOKEN-ALPHA-942');
  expect(fullJson).toContain('TOOL-FACT-PRE-77');
  const page = await cold.readConversationPageCache(session.id, {
    limit: 50,
    maxPageBytes: 256 * 1024,
    maxInlineEntryBytes: 64 * 1024,
    reservedBytes: 0,
  });
  const pageJson = JSON.stringify(page?.entries ?? []);
  expect(pageJson).toContain('TOKEN-ALPHA-942');
  expect(pageJson).toContain('TOOL-FACT-PRE-77');
  expect(pageJson).toContain('TOOL-FACT-POST-88');
  expect(pageJson).not.toContain('WRONG-BRANCH-SECRET-999');
}, 60_000);
