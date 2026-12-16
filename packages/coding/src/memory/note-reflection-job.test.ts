import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  createNoteStore,
  readMemoryStats,
  resolveNoteRoot,
  setAgentConfigHome,
  type ReflectionJudge,
} from '@kodax-ai/agent';
import { runWithProviderCredential, type KodaXBaseProvider, type KodaXMessage } from '@kodax-ai/llm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createProviderJudge, finishNoteRun, scheduleNoteRunFinish, type NoteRunFinish } from './note-reflection-job.js';
import { awaitNoteWork } from './note-work-queue.js';
import { REFLECT_TOOL_NAME } from './note-reflection.js';
import { resolveNotePlace } from './note-memory.js';
import type { KodaXOptions } from '../types.js';

let home: string;
let cwd: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'note-job-home-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'note-job-cwd-'));
  setAgentConfigHome(home);
});
afterEach(async () => {
  await awaitNoteWork(5_000);
  setAgentConfigHome(undefined);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const CORRECTION = 'No, in this repo tests must be run with `make check-fast`, bare npm test skips the setup.';
const messages = (extra: KodaXMessage[] = []): KodaXMessage[] => [
  { role: 'user', content: 'Fix the pagination bug.' },
  { role: 'assistant', content: [{ type: 'text', text: 'Done, I ran npm test.' }] },
  { role: 'user', content: CORRECTION },
  ...extra,
];

function provider(toolBlocks: readonly { name: string; input: Record<string, unknown> }[]): KodaXBaseProvider {
  return {
    name: 'fake',
    isConfigured: () => true,
    stream: vi.fn().mockResolvedValue({ textBlocks: [], thinkingBlocks: [], toolBlocks: toolBlocks.map((block, index) => ({ type: 'tool_use', id: `t${index}`, ...block })) }),
  } as unknown as KodaXBaseProvider;
}

const finish = (overrides: Partial<NoteRunFinish> = {}): NoteRunFinish => ({
  place: resolveNotePlace({ provider: 'anthropic', context: { executionCwd: cwd, gitRoot: cwd } } as KodaXOptions),
  reflect: true,
  sessionId: 'sess-1',
  messages: messages(),
  earlierCalls: new Set(),
  provider: provider([]),
  ...overrides,
});

describe('createProviderJudge', () => {
  it('sends the reflection request with its own tool and turns the answer into operations', async () => {
    const fake = provider([
      { name: REFLECT_TOOL_NAME, input: { operation: 'write', id: 'tests', description: 'Run make check-fast', quote: CORRECTION } },
      { name: 'bash', input: { command: 'rm -rf /' } },
      { name: REFLECT_TOOL_NAME, input: { id: '' } },
    ]);
    const operations = await createProviderJudge(fake, 'model-x')({ evidence: { segments: [{ source: 'user', label: 'user', text: CORRECTION, isError: false }], userText: CORRECTION, omitted: 0 }, notes: [] });
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ operation: 'write', id: 'tests' });
    const [sent, tools, system, , options] = (fake.stream as ReturnType<typeof vi.fn>).mock.calls[0]!;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([REFLECT_TOOL_NAME]);
    expect(system).toContain('note');
    expect(JSON.stringify(sent)).toContain(CORRECTION);
    expect(options.modelOverride).toBe('model-x');
  });
});

describe('finishNoteRun', () => {
  it('writes the user\'s correction as an active note through the host guards, then lists it', async () => {
    const judge = createProviderJudge(provider([{ name: REFLECT_TOOL_NAME, input: { operation: 'write', id: 'tests', type: 'feedback', description: 'Run tests with make check-fast', body: 'Bare npm test skips the setup.', quote: CORRECTION } }]), undefined);
    await finishNoteRun(finish(), judge);
    const project = createNoteStore(resolveNoteRoot(cwd, 'project'), 'project');
    expect(await project.list()).toMatchObject([{ id: 'tests', status: 'active', source: 'user', session: 'sess-1' }]);
    expect(fs.readFileSync(path.join(project.root, 'MEMORY.md'), 'utf8')).toContain('make check-fast');
    expect(await readMemoryStats(resolveNoteRoot(cwd, 'user'))).toMatchObject({ reflections: 1, write: 1 });
  });

  it('lets local output in a second project confirm a user-scope candidate the first project proposed', async () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'note-job-cwd2-'));
    try {
      const placeOf = (dir: string) => resolveNotePlace({ provider: 'anthropic', context: { executionCwd: dir, gitRoot: dir } } as KodaXOptions);
      const ran: KodaXMessage[] = [
        { role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'bash', input: { command: 'npx vitest run' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'npx: command not found; fnm node bin added to PATH, 12 tests passed' }] },
      ];
      const write = { operation: 'write' as const, id: 'fnm-path', scope: 'user' as const, type: 'user' as const, description: 'Put the fnm Node bin on PATH when npx is not found', why: 'npx was not found until the fnm bin was added' };
      const confirm = { operation: 'corroborate' as const, id: 'fnm-path', scope: 'user' as const, quote: 'fnm node bin added to PATH, 12 tests passed' };
      await finishNoteRun(finish({ messages: messages(ran) }), async () => [write]);
      await finishNoteRun(finish({ sessionId: 'sess-2', messages: messages(ran) }), async () => [confirm]);
      const user = createNoteStore(resolveNoteRoot(cwd, 'user'), 'user');
      expect(await user.list()).toMatchObject([{ id: 'fnm-path', status: 'candidate' }]);
      expect(await readMemoryStats(user.root)).toMatchObject({ reflections: 2, rejected: 1 });
      await finishNoteRun(finish({ place: placeOf(other), sessionId: 'sess-3', messages: messages(ran) }), async () => [confirm]);
      expect(await user.list()).toMatchObject([{ id: 'fnm-path', status: 'active', source: 'inferred' }]);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('counts the notes the run opened, but not reads that were already in the session', async () => {
    const project = createNoteStore(resolveNoteRoot(cwd, 'project'), 'project');
    await project.write({ id: 'tests', type: 'feedback', description: 'Run make check-fast', body: 'x' });
    const file = path.join(project.root, 'tests.md');
    const read = (id: string): KodaXMessage[] => [
      { role: 'assistant', content: [{ type: 'tool_use', id, name: 'read', input: { path: file } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] },
    ];
    await finishNoteRun(finish({ messages: [...read('old'), ...read('new')], earlierCalls: new Set(['old']) }), async () => []);
    expect((await project.list())[0]!.used).toBe(1);
    expect(await readMemoryStats(resolveNoteRoot(cwd, 'user'))).toMatchObject({ reads: 1 });
  });

  it('never reflects through a CLI bridge, which would run its own agent, but still counts reads', async () => {
    const project = createNoteStore(resolveNoteRoot(cwd, 'project'), 'project');
    await project.write({ id: 'tests', type: 'feedback', description: 'Run make check-fast', body: 'x' });
    const file = path.join(project.root, 'tests.md');
    const bridge = {
      ...provider([]),
      getCapabilityProfile: () => ({ transport: 'cli-bridge', toolCallingFidelity: 'limited' }),
    } as unknown as KodaXBaseProvider;
    const opened: KodaXMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'read', input: { path: file } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] },
    ];
    await finishNoteRun(finish({ provider: bridge, messages: [...messages(), ...opened] }));
    expect(bridge.stream).not.toHaveBeenCalled();
    expect((await project.list())[0]!.used).toBe(1);
    expect(fs.existsSync(path.join(resolveNoteRoot(cwd, 'user'), '.reflection-budget.json'))).toBe(false);
  });

  it('makes no model call when the host owns learning', async () => {
    const fake = provider([]);
    await finishNoteRun(finish({ provider: fake, reflect: false }));
    expect(fake.stream).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(resolveNoteRoot(cwd, 'user'), '.reflection-budget.json'))).toBe(false);
  });

  it('does not call the model for a session with nothing to learn from', async () => {
    const fake = provider([]);
    await finishNoteRun(finish({ messages: [{ role: 'user', content: 'What is 2+2?' }], provider: fake }));
    expect(fake.stream).not.toHaveBeenCalled();
  });

  it('reflects a session whose pass failed when a later session of the project ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-26T08:00:00Z'));
      const failing: ReflectionJudge = async () => { throw new Error('provider down'); };
      await expect(finishNoteRun(finish(), failing)).rejects.toThrow('provider down');
      vi.setSystemTime(new Date('2026-11-26T09:00:00Z'));
      const judge = createProviderJudge(provider([{ name: REFLECT_TOOL_NAME, input: { operation: 'write', id: 'tests', type: 'feedback', description: 'Run tests with make check-fast', quote: CORRECTION } }]), undefined);
      await finishNoteRun(finish({ sessionId: 'sess-2', messages: [{ role: 'user', content: 'What is 2+2?' }] }), judge);
      const project = createNoteStore(resolveNoteRoot(cwd, 'project'), 'project');
      expect(await project.list()).toMatchObject([{ id: 'tests', status: 'active', session: 'sess-1' }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('scheduleNoteRunFinish', () => {
  it.each([true, false])('persists queued reads before close when reflection is %s', async reflect => {
    const shared = finish().place;
    const placeB = { ...shared, roots: { ...shared.roots, project: path.join(home, 'project-b') } };
    const blocked = provider([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(blocked.stream).mockImplementationOnce(async () => {
      await gate;
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    });
    const a = scheduleNoteRunFinish(finish({ provider: blocked }));
    const ownerB = new AbortController();
    const bProvider = provider([]);
    const user = createNoteStore(placeB.roots.user, 'user');
    await user.write({ id: 'build', type: 'project', description: 'Build with make', body: 'x' });
    const opened: KodaXMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'read-1', name: 'read', input: { path: path.join(user.root, 'build.md') } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-1', content: 'Build with make' }] },
    ];
    let b: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(blocked.stream).toHaveBeenCalled());
      let closed = false;
      b = scheduleNoteRunFinish(finish({ sessionId: 'queued-session', place: placeB, provider: bProvider, reflect, messages: messages(opened),
        ownWork: work => work(ownerB.signal) })).then(() => { closed = true; });
      ownerB.abort();
      await vi.waitFor(() => expect(closed).toBe(true), { timeout: 2_000 });
      expect(bProvider.stream).not.toHaveBeenCalled();
      const dir = path.join(shared.roots.user, '.pending-reflection');
      const pending = fs.readdirSync(dir).map(file => fs.readFileSync(path.join(dir, file), 'utf8')).join('\n');
      expect(pending.includes('queued-session')).toBe(reflect);
      expect(await user.list()).toMatchObject([{ id: 'build', used: 1, lastUsedAt: expect.any(String) }]);
      expect(await readMemoryStats(user.root)).toMatchObject({ reads: 1 });
    } finally {
      release();
      await Promise.all([a, b]);
    }
    const recovery = provider([]);
    await scheduleNoteRunFinish(finish({ sessionId: 'later', place: placeB, provider: recovery, messages: [] }));
    expect(recovery.stream).toHaveBeenCalledTimes(reflect ? 1 : 0);
    expect(await readMemoryStats(user.root)).toMatchObject({ reads: 1 });
    expect(fs.readdirSync(path.join(shared.roots.user, '.pending-reflection'))).toEqual([]);
  });

  it('lets another Host finish while a provider stalls, and keeps the cancelled Host’s evidence for retry', async () => {
    const ownerA = new AbortController();
    const ownerB = new AbortController();
    const stalled = provider([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(stalled.stream).mockImplementationOnce(async () => {
      await gate;
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    });
    const a = scheduleNoteRunFinish(finish({ provider: stalled, ownWork: work => work(ownerA.signal) }));
    const placeB = resolveNotePlace({ provider: 'anthropic', context: { configHome: path.join(home, 'host-b') } }, cwd);
    let b: Promise<void> | undefined;
    try {
      await vi.waitFor(() => expect(stalled.stream).toHaveBeenCalled());
      const other = provider([]);
      b = scheduleNoteRunFinish(finish({ place: placeB, provider: other, ownWork: work => work(ownerB.signal) }));
      await vi.waitFor(() => expect(other.stream).toHaveBeenCalled());
      await b;
      let closed = false;
      void a.then(() => { closed = true; });
      ownerA.abort();
      await vi.waitFor(() => expect(closed).toBe(true));
      const pending = path.join(finish().place.roots.user, '.pending-reflection');
      expect(fs.readdirSync(pending)).toHaveLength(1);
      const retry = provider([]);
      await scheduleNoteRunFinish(finish({ provider: retry }));
      expect(retry.stream).toHaveBeenCalledOnce();
      expect(fs.readdirSync(pending)).toEqual([]);
    } finally {
      release();
      await Promise.all([a, b]);
    }
  });

  it('keeps a pending note pass under its Host until the pass settles', async () => {
    const owner = new AbortController();
    const ownWork = vi.fn((work: (signal: AbortSignal) => Promise<void>) => work(owner.signal));
    const fake = provider([]);
    let observed: AbortSignal | undefined;
    vi.mocked(fake.stream).mockImplementationOnce(async (...args) => {
      observed = args[5];
      owner.abort();
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    });
    await scheduleNoteRunFinish(finish({ provider: fake, ownWork }));
    expect(ownWork).toHaveBeenCalledTimes(1);
    expect(observed?.aborted).toBe(true);
  });

  it('never rejects: a failing model call is reported and the session stays open for a retry', async () => {
    const failing = { name: 'fake', isConfigured: () => true, stream: vi.fn().mockRejectedValue(new Error('provider down')) } as unknown as KodaXBaseProvider;
    await expect(scheduleNoteRunFinish(finish({ provider: failing }))).resolves.toBeUndefined();
    const fake = provider([{ name: REFLECT_TOOL_NAME, input: { operation: 'write', id: 'tests', type: 'feedback', description: 'Run tests with make check-fast', body: 'x', quote: CORRECTION } }]);
    await scheduleNoteRunFinish(finish({ provider: fake }));
    expect(await createNoteStore(resolveNoteRoot(cwd, 'project'), 'project').list()).toHaveLength(1);
  });

  it('does not reflect with a credential that ends with the Run, but still counts reads', async () => {
    const project = createNoteStore(resolveNoteRoot(cwd, 'project'), 'project');
    await project.write({ id: 'tests', type: 'feedback', description: 'Run make check-fast', body: 'x' });
    const opened: KodaXMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'read', input: { path: path.join(project.root, 'tests.md') } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'r1', content: 'ok' }] },
    ];
    const fake = provider([]);
    let scheduled: Promise<void> | undefined;
    await runWithProviderCredential('fake', 'run-key', async () => {
      scheduled = scheduleNoteRunFinish(finish({ provider: fake, messages: [...messages(), ...opened] }));
    });
    await scheduled;
    expect(fake.stream).not.toHaveBeenCalled();
    // No pass was tried: the session stays pending for a Run that can pay for it.
    expect(fs.existsSync(path.join(resolveNoteRoot(cwd, 'user'), '.reflection-budget.json'))).toBe(false);
    expect((await project.list())[0]!.used).toBe(1);
  });
});
