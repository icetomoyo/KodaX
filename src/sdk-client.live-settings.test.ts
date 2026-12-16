import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { awaitNoteWork } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it.each([
  { entry: 'runs.start', compact: false },
  { entry: 'inputs.submit', compact: false },
  { entry: 'inputs.submit', compact: true },
] as const)('applies live Session settings to the next $entry request (compaction: $compact)', async ({ entry, compact }) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-live-settings-'));
  const samples = Array.from({ length: 5 }, (_, index) => path.join(homeDir, `sample-${index}.txt`));
  await Promise.all(samples.map((sample, index) => writeFile(sample, `sample content ${index}`)));
  const mainRequests: { provider: string; model: string | undefined; reasoning: Parameters<KodaXBaseProvider['stream']>[3] }[] = [];
  const summaryRequests: typeof mainRequests = [];
  const entered = Array.from({ length: 6 }, gate);
  const release = Array.from({ length: 6 }, gate);
  let seedingHistory = compact;
  class LiveSettingsProvider extends KodaXBaseProvider {
    readonly supportsThinking = true;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_LIVE_SETTINGS_TEST_KEY', model: 'provider-default', supportsThinking: true,
    };
    constructor(readonly name: string) { super(); }
    async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
      if (args[1].some(tool => tool.name === 'memory_reflect')) return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      if (seedingHistory) return {
        textBlocks: [{ type: 'text', text: 'Historical context from prior work. '.repeat(8_000) }],
        thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
      };
      const request = { provider: this.name, model: args[4]?.modelOverride, reasoning: typeof args[3] === 'object' ? { enabled: args[3].enabled, effort: args[3].effort } : args[3] };
      // Identify the summary request itself; lifecycle delivery can lag the next Provider call.
      const lastMessage = args[0].at(-1);
      const lastMessageText = typeof lastMessage?.content === 'string'
        ? lastMessage.content
        : Array.isArray(lastMessage?.content)
          ? lastMessage.content.map(block => ('text' in block && typeof block.text === 'string' ? block.text : '')).join('\n')
          : '';
      if (args[4]?.ephemeralSuffix?.content.startsWith('CRITICAL COMPACTION MODE:')
        || lastMessageText.includes('CRITICAL COMPACTION MODE:')
        || args[2].startsWith('You are a context summarization specialist.')) {
        summaryRequests.push(request);
        return { textBlocks: [{ type: 'text', text: 'Prior work context and the pending sample-file inspection.' }],
          thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      }
      const index = mainRequests.length;
      mainRequests.push(request);
      entered[index]?.resolve();
      await release[index]?.promise;
      expect(args[4]?.modelOverride).toBe(request.model);
      if (typeof request.reasoning === 'object') expect(args[3]).toMatchObject(request.reasoning);
      else expect(args[3]).toBe(request.reasoning);
      return index < (compact ? 1 : 5)
        ? { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: `read-${index}`, name: 'read', input: { path: samples[index] } }], stopReason: 'tool_use',
            ...(compact ? { usage: { inputTokens: 129_900, outputTokens: 100, totalTokens: 130_000 } } : {}) }
        : { textBlocks: [{ type: 'text', text: 'Read sample content.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  for (const name of ['live-settings-first', 'live-settings-next']) {
    registerModelProvider(name, () => new LiveSettingsProvider(name));
  }
  vi.stubEnv('KODAX_LIVE_SETTINGS_TEST_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir });
  try {
    const session = await runtime.sessions.create({ title: 'Live settings', projectPath: homeDir });
    if (compact) {
      await runtime.sessions.updateSettings(session.id, { provider: 'live-settings-first', toolMode: 'direct', permissionMode: 'full-access' });
      const previous = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'history', text: 'Describe the prior work context.' });
      if (previous.runId === undefined) throw new Error('Expected a prior history Run.');
      await runtime.runs.await(previous.runId);
      await awaitNoteWork(5_000);
      seedingHistory = false;
    }
    await runtime.sessions.updateSettings(session.id, {
      provider: 'live-settings-first', model: 'initial-model', effort: 'high',
      toolMode: 'direct', permissionMode: 'full-access',
      ...(compact ? { compactionTriggerTokens: 120_000 } : {}),
    });
    let compactionStartedCount = 0;
    const compactionStarted = runtime.events.subscribe(
      { sessionId: session.id, type: 'context.compaction.started' },
      () => { compactionStartedCount += 1; },
    );
    const text = 'Read sample-0.txt, sample-1.txt and sample-2.txt and briefly report their content. Do not modify files.';
    const accepted = entry === 'runs.start'
      ? await runtime.runs.start({ sessionId: session.id, prompt: text })
      : await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'read-input', text });
    if (accepted.runId === undefined) throw new Error('An idle Session must start the submitted input.');
    expect((await runtime.runs.get(accepted.runId)).mode).toBe('managed_task');
    await entered[0]!.promise;
    const first = { provider: 'live-settings-first', model: 'initial-model', reasoning: { enabled: true, effort: 'high' } };
    expect(mainRequests[0]).toEqual(first);
    await runtime.sessions.updateSettings(session.id, { provider: 'live-settings-next', model: 'next-model', effort: 'none' });
    expect(mainRequests[0]).toEqual(first);
    release[0]!.resolve();
    await entered[1]!.promise;
    expect(mainRequests[1]).toEqual({ provider: 'live-settings-next', model: 'next-model', reasoning: { enabled: false, effort: 'none' } });
    if (compact) {
      expect(compactionStartedCount).toBeGreaterThan(0);
      expect(summaryRequests.length).toBeGreaterThan(0);
      // Without `compaction.reasoning` a summary request inherits the
      // reasoning setting of the main turn that triggered it.
      for (const summary of summaryRequests) expect(summary).toEqual({
        provider: 'live-settings-next', model: 'next-model', reasoning: { enabled: false, effort: 'none' },
      });
      release[1]!.resolve();
      expect((await runtime.runs.await(accepted.runId)).phase).toBe('completed');
      compactionStarted.close();
      return;
    }
    await runtime.sessions.updateSettings(session.id, { effort: 'max' });
    release[1]!.resolve();
    await entered[2]!.promise;
    expect(mainRequests[2]?.reasoning).toEqual({ enabled: true, effort: 'max' });
    await runtime.sessions.updateSettings(session.id, { effort: 'auto' });
    release[2]!.resolve();
    await entered[3]!.promise;
    expect(mainRequests[3]?.reasoning).toEqual({ enabled: true, effort: 'auto' });
    await runtime.sessions.updateSettings(session.id, { effort: null, reasoningMode: 'quick' });
    release[3]!.resolve();
    await entered[4]!.promise;
    expect(mainRequests[4]?.reasoning).toEqual({ enabled: true, effort: 'low' });
    await runtime.sessions.updateSettings(session.id, { reasoningMode: null, thinking: false, model: null });
    release[4]!.resolve();
    await entered[5]!.promise;
    expect(mainRequests[5]).toEqual({ provider: 'live-settings-next', model: undefined, reasoning: { enabled: false, effort: 'none' } });
    release[5]!.resolve();
    expect((await runtime.runs.await(accepted.runId)).phase).toBe('completed');
  } finally {
    release.forEach((item) => item.resolve());
    await runtime.close();
    await awaitNoteWork(5_000);
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 20_000);
