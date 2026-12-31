import { describe, it, expect } from 'vitest';
import type {
  KodaXMessage,
  KodaXProviderConfig,
  KodaXProviderStreamOptions,
  KodaXStreamResult,
  KodaXToolDefinition,
  KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { KodaXBaseProvider } from '@kodax-ai/llm';
import { createStallDetector } from '../../../multi-instance/stall-detector.js';
import { filterModelToolAliases } from '../../tool-resolution.js';
import { buildRunnerAgentChain } from '../../../task-engine/runner-driven.js';
import { listBuiltinToolDefinitions } from '../../../tools/registry.js';
import { createStallOrchestrator } from './orchestrator.js';
import { createStallSidecarToolObserver } from './index.js';
import {
  buildSidecarRequestSpec,
  isDefaultCodingToolSurface,
  REPORT_TOOL,
  resolveSidecarCandidateTools,
  SIDECAR_SYSTEM_PROMPT,
  STALL_NUDGE_FRAME,
} from './prompts.js';

const FAKE_REPORT_TOOL: KodaXToolDefinition = REPORT_TOOL;

it('does not spend a delayed read-loop intervention on an unrelated plan creation', async () => {
  let judged!: () => void;
  const verdictReady = new Promise<void>(resolve => { judged = resolve; });
  const handle = createStallSidecarToolObserver({
    detector: createStallDetector({ disabled: false }),
    provider: new CannedSidecarProvider({ isStuck: true, nudge: 'Stop the repeated inspection and edit the source.' }),
    onVerdict: () => judged(),
  });
  const repeated = { id: 'read', name: 'read', input: { path: 'src/recovery.js' } };
  for (let i = 0; i < 3; i++) await handle.observer.onToolCall?.({ ...repeated, id: `read-${i}` });
  await verdictReady;
  expect(await handle.observer.beforeTool?.({ id: 'plan', name: 'todo_create', input: { subject: 'Implement the remaining repair' } })).toBe(true);
  expect(await handle.observer.beforeTool?.({ id: 'other', name: 'read', input: { path: 'another-file.js' } })).toBe(true);
  // Planning does not disable the existing loop intervention if inspection resumes.
  expect(await handle.observer.beforeTool?.(repeated)).toBe(`${STALL_NUDGE_FRAME}\nStop the repeated inspection and edit the source.`);
  expect(await handle.observer.beforeTool?.(repeated)).toBe(true);
});

it('shows the sidecar the text of a result that also carries an image', async () => {
  let judged!: () => void;
  const ready = new Promise<void>(resolve => { judged = resolve; });
  const provider = new CannedSidecarProvider({ isStuck: false });
  const handle = createStallSidecarToolObserver({
    detector: createStallDetector({ disabled: false }), provider, onVerdict: () => judged(),
  });
  const observe = { id: 'o0', name: 'visual_observe', input: { source: 'screen' } };
  await handle.observer.onToolCall?.(observe);
  handle.observer.onToolResult?.(observe, { content: [
    { type: 'text', text: '{"sourceVersion":"v7","lastAction":"clicked Save"}' },
    { type: 'image', path: '/tmp/screen-secret-frame.png', mediaType: 'image/png' },
  ] });
  for (let i = 1; i < 3; i++) await handle.observer.onToolCall?.({ ...observe, id: `o${i}` });
  await ready;
  const prompt = JSON.stringify(provider.captured[0]!.messages);
  expect(prompt).toContain('clicked Save');
  expect(prompt).toContain('[image]');
  expect(prompt).not.toContain('screen-secret-frame');
});

it('keeps repository-family interventions relevant while allowing the repair boundary', async () => {
  let judged!: () => void;
  const ready = new Promise<void>(resolve => { judged = resolve; });
  const handle = createStallSidecarToolObserver({
    detector: createStallDetector({ disabled: false, probeFamilyThreshold: 3 }),
    provider: new CannedSidecarProvider({ isStuck: true, nudge: 'Stop broad inspection.' }),
    onVerdict: () => judged(),
  });
  for (const file of ['a', 'b', 'c']) await handle.observer.onToolCall?.({ id: file, name: 'read', input: { path: file } });
  await ready;
  expect(await handle.observer.beforeTool?.({ id: 'plan', name: 'todo_create', input: { subject: 'Repair' } })).toBe(true);
  expect(await handle.observer.beforeTool?.({ id: 'grep', name: 'grep', input: { pattern: 'another broad query' } })).toBe(`${STALL_NUDGE_FRAME}\nStop broad inspection.`);
});

it('drops an in-flight inspection verdict after an existing progress boundary', async () => {
  const provider = new DeferredSidecarProvider();
  const orch = createStallOrchestrator({ detector: createStallDetector({ disabled: false }), provider,
    systemPrompt: SIDECAR_SYSTEM_PROMPT, reportTool: FAKE_REPORT_TOOL });
  const repeated = { id: 'read', name: 'read', input: { path: 'source.js' } };
  for (let i = 0; i < 3; i++) orch.recordToolUse({ ...repeated, id: `r${i}` });
  orch.recordToolUse({ id: 'repair', name: 'edit', input: { path: 'source.js', edits: [] } });
  provider.resolve('Inspection before the edit was stuck.');
  await Promise.all(orch.debug.pendingSidecarPromises());
  expect(orch.debug.hasPendingNudge()).toBe(false);
});

it('does not mistake another identical stalled edit for progress', async () => {
  const provider = new DeferredSidecarProvider();
  const orch = createStallOrchestrator({ detector: createStallDetector({ disabled: false }), provider,
    systemPrompt: SIDECAR_SYSTEM_PROMPT, reportTool: FAKE_REPORT_TOOL });
  const repeated = { id: 'edit', name: 'edit', input: { path: 'source.js', edits: [] } };
  for (let i = 0; i < 4; i++) orch.recordToolUse({ ...repeated, id: `e${i}` });
  provider.resolve('Reread the current file before retrying this edit.');
  await Promise.all(orch.debug.pendingSidecarPromises());
  expect(orch.consumePendingNudge(repeated)).toBe('Reread the current file before retrying this edit.');
});

it('clears a queued inspection verdict when a repair is dispatched', async () => {
  const orch = createStallOrchestrator({ detector: createStallDetector({ disabled: false }),
    provider: new CannedSidecarProvider({ isStuck: true, nudge: 'Stop inspection.' }),
    systemPrompt: SIDECAR_SYSTEM_PROMPT, reportTool: FAKE_REPORT_TOOL });
  const read = { id: 'read', name: 'read', input: { path: 'a.ts' } };
  for (let i = 0; i < 3; i++) orch.recordToolUse({ ...read, id: `r${i}` });
  await Promise.all(orch.debug.pendingSidecarPromises());
  const repair = { id: 'write', name: 'write', input: { path: 'a.ts', content: 'fixed' } };
  expect(orch.consumePendingNudge(repair)).toBeUndefined();
  orch.recordToolUse(repair);
  expect(orch.consumePendingNudge(read)).toBeUndefined();
});

class CannedSidecarProvider extends KodaXBaseProvider {
  readonly name = 'canned-sidecar';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'CANNED_SIDECAR',
    model: 'canned',
    supportsThinking: false,
    contextWindow: 100000,
  };

  public captured: { messages: KodaXMessage[]; system: string }[] = [];

  constructor(
    private readonly verdict: { isStuck: boolean; nudge?: string; suggestedTool?: string },
  ) {
    super();
  }

  async stream(
    messages: KodaXMessage[],
    _tools: KodaXToolDefinition[],
    system: string,
    _thinking?: boolean,
    _opts?: KodaXProviderStreamOptions,
  ): Promise<KodaXStreamResult> {
    this.captured.push({ messages, system });
    const block: KodaXToolUseBlock = {
      type: 'tool_use',
      id: 'tu_v',
      name: 'report_stall_judgment',
      input: {
        isStuck: this.verdict.isStuck,
        reason: 'canned',
        suggestedTool: this.verdict.suggestedTool ?? '',
        nudge: this.verdict.nudge ?? '',
      },
    };
    return {
      textBlocks: [],
      toolBlocks: [block],
      thinkingBlocks: [],
    };
  }
}

class DeferredSidecarProvider extends KodaXBaseProvider {
  readonly name = 'deferred-sidecar';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'DEFERRED_SIDECAR',
    model: 'deferred',
    supportsThinking: false,
    contextWindow: 100000,
  };

  public captured = 0;
  private resolveStream?: (result: KodaXStreamResult) => void;

  async stream(): Promise<KodaXStreamResult> {
    this.captured += 1;
    return new Promise<KodaXStreamResult>((resolve) => {
      this.resolveStream = resolve;
    });
  }

  resolve(nudge: string): void {
    this.resolveStream?.({
      textBlocks: [],
      thinkingBlocks: [],
      toolBlocks: [{
        type: 'tool_use',
        id: 'tu_deferred',
        name: 'report_stall_judgment',
        input: { isStuck: true, reason: 'canned', suggestedTool: '', nudge },
      }],
    });
  }
}

async function flushMicrotasks(): Promise<void> {
  // The orchestrator stores the sidecar promise in pendingPromises;
  // tests can await all of them via `Promise.all(debug.pendingSidecarPromises())`.
  await Promise.resolve();
  await Promise.resolve();
}

describe('FEATURE_178 (v0.7.42): createStallOrchestrator', () => {
  describe('no-stall path — sidecar never invoked', () => {
    it('does not fire sidecar on the first two tool calls (no stall signal)', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: true, nudge: 'n' });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      const fired1 = orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      const fired2 = orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      expect(fired1).toBe(false);
      expect(fired2).toBe(false);
      // Sidecar wasn't invoked — captured is empty.
      expect(provider.captured).toHaveLength(0);
    });
  });

  describe('stall path — sidecar invoked, verdict consumed', () => {
    it('fires sidecar on 3rd identical call; isStuck=true → nudge queued', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({
        isStuck: true,
        nudge: 'Call interrupt_agent and report.',
      });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      const fired3 = orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } });
      expect(fired3).toBe(true);

      // Drain the fire-and-forget sidecar promise.
      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();

      expect(provider.captured).toHaveLength(1);
      const userMsg = provider.captured[0].messages[0];
      expect(userMsg.role).toBe('user');
      expect(typeof userMsg.content).toBe('string');
      // Envelope is the prefix of the user message.
      expect(userMsg.content as string).toContain('[Stall detector signal]');
      // Transcript renders the tool_use turns.
      expect(userMsg.content as string).toContain('=== MAIN AGENT TRANSCRIPT');

      // Nudge is queued for consumption.
      expect(orch.debug.hasPendingNudge()).toBe(true);
      const consumed = orch.consumePendingNudge({ name: 'read', input: { path: 'a.ts' } });
      expect(consumed).toBe('Call interrupt_agent and report.');
      // Consuming clears the ref.
      expect(orch.debug.hasPendingNudge()).toBe(false);
      expect(orch.consumePendingNudge({ name: 'read', input: { path: 'a.ts' } })).toBeUndefined();
    });

    it('fires sidecar but isStuck=false → no nudge queued', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: false });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } });

      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();

      expect(provider.captured).toHaveLength(1);
      expect(orch.debug.hasPendingNudge()).toBe(false);
      expect(orch.consumePendingNudge({ name: 'read', input: { path: 'a.ts' } })).toBeUndefined();
    });
  });

  describe('transcript buffer', () => {
    it('records tool_use AND tool_result into the transcript', () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: false });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      expect(orch.debug.transcriptSize()).toBe(0);
      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      expect(orch.debug.transcriptSize()).toBe(1);
      orch.recordToolResult({ id: 't1' }, 'file contents here');
      expect(orch.debug.transcriptSize()).toBe(2);
    });

    it('truncates the transcript at the window size (16)', () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: false });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      // 20 turns = 40 messages — overflow the 16-msg window.
      for (let i = 0; i < 20; i++) {
        orch.recordToolUse({ name: 't', id: `t${i}`, input: { i } });
        orch.recordToolResult({ id: `t${i}` }, `result ${i}`);
      }
      expect(orch.debug.transcriptSize()).toBe(16);
    });

    it('includes the transcript in the sidecar prompt when stall fires', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: true, nudge: 'x' });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolResult({ id: 't1' }, 'first read content');
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      orch.recordToolResult({ id: 't2' }, 'second read content');
      orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } });

      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();

      expect(provider.captured).toHaveLength(1);
      const userMsg = provider.captured[0].messages[0].content as string;
      expect(userMsg).toContain('tool_use: read');
      expect(userMsg).toContain('first read content');
      expect(userMsg).toContain('second read content');
    });
  });

  describe('verdict callback', () => {
    it('fires onVerdict with the signal + verdict on every stall sidecar call', async () => {
      const captured: { signal: unknown; verdict: unknown }[] = [];
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: true, nudge: 'n' });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
        onVerdict: (signal, verdict) => captured.push({ signal, verdict }),
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } });

      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();

      expect(captured).toHaveLength(1);
      const entry = captured[0];
      const sig = entry.signal as { kind: string; envelope?: string };
      const ver = entry.verdict as { isStuck: boolean; trace: string };
      expect(sig.kind).toBe('stall');
      expect(sig.envelope).toContain('[Stall detector signal]');
      expect(ver.isStuck).toBe(true);
      expect(ver.trace).toBe('sidecar_ok');
    });
  });

  describe('reset() — compaction post-hook companion', () => {
    it('drops transcript + pending nudge', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new CannedSidecarProvider({ isStuck: true, nudge: 'n' });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } });
      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();
      expect(orch.debug.hasPendingNudge()).toBe(true);
      expect(orch.debug.transcriptSize()).toBeGreaterThan(0);

      orch.reset();
      expect(orch.debug.hasPendingNudge()).toBe(false);
      expect(orch.debug.transcriptSize()).toBe(0);
    });

    it('suppresses concurrent sidecars and ignores a pre-reset verdict', async () => {
      const detector = createStallDetector({ disabled: false });
      const provider = new DeferredSidecarProvider();
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      orch.recordToolUse({ name: 'read', id: 't1', input: { path: 'a.ts' } });
      orch.recordToolUse({ name: 'read', id: 't2', input: { path: 'a.ts' } });
      expect(orch.recordToolUse({ name: 'read', id: 't3', input: { path: 'a.ts' } }))
        .toBe(true);
      expect(orch.recordToolUse({ name: 'read', id: 't4', input: { path: 'a.ts' } }))
        .toBe(true);
      expect(provider.captured).toBe(1);

      orch.reset();
      provider.resolve('stale nudge');
      await Promise.all(orch.debug.pendingSidecarPromises());
      await flushMicrotasks();

      expect(orch.debug.hasPendingNudge()).toBe(false);
    });
  });

  describe('killswitch — detector disabled means no sidecar fires', () => {
    it('skips sidecar invocation when detector is disabled', async () => {
      const detector = createStallDetector({ disabled: true });
      const provider = new CannedSidecarProvider({ isStuck: true, nudge: 'n' });
      const orch = createStallOrchestrator({
        detector,
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });

      for (let i = 0; i < 5; i++) {
        orch.recordToolUse({ name: 'read', id: `t${i}`, input: { path: 'a.ts' } });
      }
      await flushMicrotasks();
      // Detector is a no-op shim → never fires stall → sidecar never called.
      expect(provider.captured).toHaveLength(0);
      expect(orch.debug.hasPendingNudge()).toBe(false);
    });
  });

  describe('P0-2 deterministic fallback & consecutive-intervention endRun escalation', () => {
    it('blocks deterministically on 5th exact repeat even when L2 sidecar fails open, and escalates to endRun after 3 interventions', async () => {
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider: new CannedSidecarProvider({ isStuck: false }),
      });
      const call = { id: 'b', name: 'bash', input: { command: 'dir' } };
      for (let i = 1; i <= 5; i++) {
        handle.observer.onToolCall?.({ ...call, id: `b${i}` });
        handle.observer.onToolResult?.({ ...call, id: `b${i}` }, { content: 'files...', isError: false });
      }
      // 1st deterministic block
      const v1 = await handle.observer.beforeTool?.({ ...call, id: 'b6' });
      expect(typeof v1).toBe('string');
      handle.observer.onToolCall?.({ ...call, id: 'b6' });
      handle.observer.onToolResult?.({ ...call, id: 'b6' }, { content: String(v1), isError: true });

      // 2nd deterministic block
      const v2 = await handle.observer.beforeTool?.({ ...call, id: 'b7' });
      expect(typeof v2).toBe('string');
      handle.observer.onToolCall?.({ ...call, id: 'b7' });
      handle.observer.onToolResult?.({ ...call, id: `b7` }, { content: String(v2), isError: true });

      // 3rd consecutive intervention without progress → escalates to wrapUpRun circuit breaker
      const v3 = await handle.observer.beforeTool?.({ ...call, id: 'b8' });
      expect(v3).toEqual(expect.objectContaining({
        block: expect.any(String),
        wrapUpRun: expect.objectContaining({ reason: 'stall_circuit_breaker' }),
      }));
      expect((v3 as { endRun?: unknown }).endRun).toBeUndefined();
    });

    it('trips wrapUpRun immediately after 8 consecutive same-tool errors', async () => {
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider: new CannedSidecarProvider({ isStuck: false }),
      });
      for (let i = 1; i <= 8; i++) {
        const call = { id: `e${i}`, name: 'bash', input: { command: `python fail_${i}.py` } };
        handle.observer.onToolCall?.(call);
        handle.observer.onToolResult?.(call, { content: 'SyntaxError', isError: true });
      }
      const verdict = await handle.observer.beforeTool?.({
        id: 'e9',
        name: 'bash',
        input: { command: 'python fail_9.py' },
      });
      expect(verdict).toEqual(expect.objectContaining({
        block: expect.any(String),
        wrapUpRun: expect.objectContaining({ reason: 'stall_circuit_breaker' }),
      }));
      expect((verdict as { endRun?: unknown }).endRun).toBeUndefined();
    });

    it('truncates oversized tool_result entries in sidecar transcripts while preserving short ones', async () => {
      const provider = new CannedSidecarProvider({ isStuck: false });
      const orch = createStallOrchestrator({
        detector: createStallDetector({ disabled: false }),
        provider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
      });
      const huge = `HEAD_MARKER_${'x'.repeat(5000)}_TAIL_MARKER`;
      const call = { name: 'read', id: 'r1', input: { path: 'big.log' } };
      orch.recordToolUse(call);
      orch.recordToolResult(call, huge);
      orch.recordToolUse({ ...call, id: 'r2' });
      orch.recordToolResult({ ...call, id: 'r2' }, 'short_ok_result');
      orch.recordToolUse({ ...call, id: 'r3' });
      await Promise.all(orch.debug.pendingSidecarPromises());

      const body = String(provider.captured[0]!.messages[0]!.content);
      expect(body).toContain('HEAD_MARKER_');
      expect(body).toContain('_TAIL_MARKER');
      expect(body).toContain('chars truncated');
      expect(body).toContain('short_ok_result');
      expect(body.length).toBeLessThan(3500);
    });

    it('pauses L2 sidecar after 2 consecutive timeouts, falls back to L1 consecutive-error nudge, and resumes after reset', async () => {
      let streamCalls = 0;
      class SlowTimeoutProvider extends KodaXBaseProvider {
        readonly name = 'slow-timeout';
        readonly supportsThinking = false;
        protected readonly config: KodaXProviderConfig = {
          apiKeyEnv: 'SLOW',
          model: 'slow-local',
          supportsThinking: false,
          contextWindow: 100000,
        };
        override async stream(
          _m: KodaXMessage[], _t: KodaXToolDefinition[], _s: string,
          _r?: boolean, _o?: KodaXProviderStreamOptions, signal?: AbortSignal,
        ): Promise<KodaXStreamResult> {
          streamCalls += 1;
          await new Promise<void>((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
          return { textBlocks: [], toolBlocks: [], thinkingBlocks: [] };
        }
      }

      const orch = createStallOrchestrator({
        detector: createStallDetector({ disabled: false }),
        provider: new SlowTimeoutProvider(),
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
        timeoutMs: 15,
      });

      // Trigger 1st L2 timeout via exact repeat (3rd identical read)
      for (let i = 1; i <= 3; i++) {
        orch.recordToolUse({ name: 'read', id: `r${i}`, input: { path: 'a.ts' } });
      }
      await Promise.all(orch.debug.pendingSidecarPromises());
      expect(streamCalls).toBe(1);

      // Trigger 2nd L2 timeout via consecutive bash errors (4 errors + 5th attempt)
      for (let i = 1; i <= 4; i++) {
        const c = { name: 'bash', id: `b${i}`, input: { command: `fail_${i}` } };
        orch.recordToolUse(c);
        orch.recordToolResult(c, 'err', true);
      }
      orch.recordToolUse({ name: 'bash', id: 'b5', input: { command: 'fail_5' } });
      await Promise.all(orch.debug.pendingSidecarPromises());
      expect(streamCalls).toBe(2);

      // Because 2nd timeout hit during consecutive_errors, L1 deterministic nudge is armed.
      const nudge = orch.consumePendingIntervention({ name: 'bash', input: { command: 'fail_6' } });
      expect(nudge?.text).toContain('failed 4 times in a row');

      // Further L1 stall signals must NOT invoke the slow sidecar while paused.
      orch.recordToolResult({ id: 'b5', name: 'bash' }, 'err', true);
      orch.recordToolUse({ name: 'bash', id: 'b6', input: { command: 'fail_6' } });
      await Promise.all(orch.debug.pendingSidecarPromises());
      expect(streamCalls).toBe(2);
      // L1 still arms deterministic nudge directly while L2 is paused.
      expect(orch.consumePendingIntervention({ name: 'bash', input: { command: 'fail_7' } })?.text)
        .toContain('failed 5 times in a row');

      // Reset lifts the pause.
      orch.reset();
      for (let i = 1; i <= 3; i++) {
        orch.recordToolUse({ name: 'read', id: `after${i}`, input: { path: 'b.ts' } });
      }
      await Promise.all(orch.debug.pendingSidecarPromises());
      expect(streamCalls).toBe(3);
    });

    it('scriptEntryObserver catches consecutive script_exec failures and escalates to wrapUpRun', async () => {
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider: new CannedSidecarProvider({ isStuck: false }),
      });

      for (let i = 1; i <= 4; i++) {
        const c = { id: `sc${i}`, name: 'script_exec', input: { code: `throw new Error(${i})` } };
        expect(await handle.scriptEntryObserver.beforeTool?.(c)).toBe(true);
        handle.scriptEntryObserver.onToolResult?.(c, { content: 'Error', isError: true });
      }
      // 5th attempt gets nudged deterministically.
      const v1 = await handle.scriptEntryObserver.beforeTool?.({ id: 'sc5', name: 'script_exec', input: { code: 'bad5()' } });
      expect(typeof v1).toBe('string');

      // One more failure → 2nd intervention; another failure → 3rd intervention escalates to wrapUpRun.
      handle.scriptEntryObserver.onToolResult?.({ id: 'sc6', name: 'script_exec', input: { code: 'bad6()' } }, { content: 'Error', isError: true });
      const v2 = await handle.scriptEntryObserver.beforeTool?.({ id: 'sc7', name: 'script_exec', input: { code: 'bad7()' } });
      expect(typeof v2).toBe('string');

      handle.scriptEntryObserver.onToolResult?.({ id: 'sc8', name: 'script_exec', input: { code: 'bad8()' } }, { content: 'Error', isError: true });
      const v3 = await handle.scriptEntryObserver.beforeTool?.({ id: 'sc9', name: 'script_exec', input: { code: 'bad9()' } });
      expect(v3).toEqual(expect.objectContaining({
        block: expect.any(String),
        wrapUpRun: expect.objectContaining({ reason: 'stall_circuit_breaker' }),
      }));
      expect((v3 as { endRun?: unknown }).endRun).toBeUndefined();
    });

    it('retracts stall-blocked calls from detector history and counts parallel-batch interventions once per turn', async () => {
      const detector = createStallDetector({ disabled: false });
      const handle = createStallSidecarToolObserver({
        detector,
        provider: new CannedSidecarProvider({ isStuck: false }),
      });
      const call = { name: 'bash', input: { command: 'dir' } };
      for (let i = 1; i <= 4; i++) {
        handle.observer.onToolCall?.({ ...call, id: `p${i}` });
        handle.observer.onToolResult?.({ ...call, id: `p${i}` }, { content: 'ok', isError: false });
      }
      expect(detector.size()).toBe(4);

      // Simulate 3 parallel calls in a single turn hitting the 5th-repeat deterministic block.
      // Runner records all tool calls in the batch first, then settles each call's beforeTool +
      // onToolResult as it resolves. Even when batch-1's blocked onToolResult fires before
      // batch-2/batch-3 reach beforeTool, the whole batch must count as 1 turn-level intervention.
      for (const id of ['batch-1', 'batch-2', 'batch-3']) {
        handle.observer.onToolCall?.({ ...call, id });
      }
      for (const id of ['batch-1', 'batch-2', 'batch-3']) {
        const verdict = await handle.observer.beforeTool?.({ ...call, id });
        expect(typeof verdict).toBe('string');
        handle.observer.onToolResult?.({ ...call, id }, { content: String(verdict), isError: true });
      }
      expect(detector.size()).toBe(4);
      // Next two independent turns that keep ignoring the warning trip wrapUpRun on the 3rd turn.
      handle.observer.onToolCall?.({ ...call, id: 'turn2' });
      const t2 = await handle.observer.beforeTool?.({ ...call, id: 'turn2' });
      expect(typeof t2).toBe('string');
      handle.observer.onToolResult?.({ ...call, id: 'turn2' }, { content: String(t2), isError: true });

      handle.observer.onToolCall?.({ ...call, id: 'turn3' });
      const t3 = await handle.observer.beforeTool?.({ ...call, id: 'turn3' });
      expect(t3).toEqual(expect.objectContaining({
        block: expect.any(String),
        wrapUpRun: expect.objectContaining({ reason: 'stall_circuit_breaker' }),
      }));
    });

    it('skips isolated error accounting when a script_exec cell closed early for wrapUpRun', async () => {
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider: new CannedSidecarProvider({ isStuck: false }),
      });
      for (let i = 1; i <= 8; i++) {
        handle.scriptEntryObserver.onToolResult?.(
          { id: `wrap-${i}`, name: 'script_exec', input: { code: 'x()' } },
          { content: '{"closedForWrapUp":true}', isError: true, metadata: { closedForWrapUp: true } },
        );
      }
      await expect(handle.scriptEntryObserver.beforeTool?.({ id: 'next', name: 'script_exec', input: { code: 'y()' } }))
        .resolves.toBe(true);
    });
  });

  describe('tool-surface-aware & convergent sidecar contract', () => {
    class CapturingToolsSidecarProvider extends KodaXBaseProvider {
      readonly name = 'capturing-tools-sidecar';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: 'CANNED_SIDECAR',
        model: 'canned',
        supportsThinking: false,
        contextWindow: 100000,
      };
      public captured: { messages: KodaXMessage[]; tools: KodaXToolDefinition[]; system: string }[] = [];
      constructor(
        private readonly verdict: { isStuck: boolean; nudge?: string; suggestedTool?: string },
      ) {
        super();
      }
      async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
      ): Promise<KodaXStreamResult> {
        this.captured.push({ messages, tools, system });
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'tu_v',
            name: 'report_stall_judgment',
            input: {
              isStuck: this.verdict.isStuck,
              reason: 'canned',
              suggestedTool: this.verdict.suggestedTool ?? '',
              nudge: this.verdict.nudge ?? '',
            },
          }],
        };
      }
    }

    it('uses domain-neutral dynamic contract with available_tools and allows empty suggestedTool convergence on custom Host tool surfaces', async () => {
      let judged!: () => void;
      const ready = new Promise<void>((resolve) => { judged = resolve; });
      const provider = new CapturingToolsSidecarProvider({
        isStuck: true,
        suggestedTool: '',
        nudge: 'You already observed the order status; stop calling tools and answer the user directly.',
      });
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider,
        getAvailableTools: () => [
          { name: 'browser_snapshot', sideEffect: 'readonly' },
          { name: 'browser_click', sideEffect: 'mutates-network' },
        ],
        onVerdict: () => judged(),
      });

      const repeated = { id: 's1', name: 'browser_snapshot', input: { tab: 1 } };
      for (let i = 1; i <= 3; i++) {
        handle.observer.onToolCall?.({ ...repeated, id: `s${i}` });
      }
      await ready;

      expect(provider.captured).toHaveLength(1);
      const call = provider.captured[0]!;
      expect(call.system).not.toContain('autonomous coding agent');
      expect(call.system).not.toContain('read, edit, write');
      const reportTool = call.tools[0]!;
      const suggestedDesc = String((reportTool.input_schema.properties as Record<string, { description?: string }>).suggestedTool?.description ?? '');
      expect(suggestedDesc).toContain('browser_snapshot');
      expect(suggestedDesc).toContain('browser_click');
      expect(suggestedDesc).not.toContain('multi_edit');
      const userBody = String(call.messages[0]!.content);
      expect(userBody).toContain('available_tools=[browser_snapshot(readonly), browser_click(action)]');

      const blocked = await handle.observer.beforeTool?.({ ...repeated, id: 's4' });
      expect(blocked).toBe(`${STALL_NUDGE_FRAME}\nYou already observed the order status; stop calling tools and answer the user directly.`);
    });

    it('replaces hallucinated nonexistent-tool nudges with a tool-neutral convergence fallback', async () => {
      let judged!: () => void;
      const ready = new Promise<void>((resolve) => { judged = resolve; });
      const provider = new CapturingToolsSidecarProvider({
        isStuck: true,
        suggestedTool: 'bash',
        nudge: 'Run bash to inspect the filesystem.',
      });
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider,
        getAvailableTools: () => [{ name: 'query_crm', sideEffect: 'readonly' }],
        onVerdict: () => judged(),
      });

      const repeated = { id: 'q1', name: 'query_crm', input: { id: '42' } };
      for (let i = 1; i <= 3; i++) {
        handle.observer.onToolCall?.({ ...repeated, id: `q${i}` });
      }
      await ready;

      const blocked = await handle.observer.beforeTool?.({ ...repeated, id: 'q4' });
      expect(typeof blocked).toBe('string');
      expect(String(blocked)).not.toContain('bash');
      expect(String(blocked)).toContain('conclude directly');
    });

    it('keeps the hallucination firewall active when coerced boolean or fuzzy tool match co-occurs with a disallowed tool, and labels undeclared sideEffect tools as action', async () => {
      let judged!: () => void;
      const ready = new Promise<void>((resolve) => { judged = resolve; });
      class CoercedHallucinatingProvider extends KodaXBaseProvider {
        readonly name = 'coerced-hallucinating';
        readonly supportsThinking = false;
        protected readonly config: KodaXProviderConfig = {
          apiKeyEnv: 'CANNED_SIDECAR',
          model: 'canned',
          supportsThinking: false,
          contextWindow: 100000,
        };
        public capturedUserBodies: string[] = [];
        async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
          this.capturedUserBodies.push(String(messages[0]?.content ?? ''));
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{
              type: 'tool_use',
              id: 'tu_c',
              name: 'report_stall_jundgment',
              input: {
                isStuck: 'true',
                reason: 'stuck',
                suggestedTool: 'bash',
                nudge: 'Run bash to check files.',
              },
            }],
          };
        }
      }
      const provider = new CoercedHallucinatingProvider();
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider,
        getAvailableTools: () => [
          { name: 'query_crm', sideEffect: 'readonly' },
          { name: 'script_exec' },
        ],
        onVerdict: () => judged(),
      });

      const repeated = { id: 'c1', name: 'query_crm', input: { id: '1' } };
      for (let i = 1; i <= 3; i++) {
        handle.observer.onToolCall?.({ ...repeated, id: `c${i}` });
      }
      await ready;

      expect(provider.capturedUserBodies[0]).toContain('available_tools=[query_crm(readonly), script_exec(action)]');
      const blocked = await handle.observer.beforeTool?.({ ...repeated, id: 'c4' });
      expect(typeof blocked).toBe('string');
      expect(String(blocked)).not.toContain('bash');
      expect(String(blocked)).toContain('conclude directly');
    });

    it('avoids surface flip-flop with hidden internal tools, keeps todo_update note on dynamic surfaces, and fires fallback even when hallucinated nudge is empty', async () => {
      const provider = new CapturingToolsSidecarProvider({
        isStuck: true,
        suggestedTool: 'bash',
        nudge: '',
      });
      const orch = createStallOrchestrator({
        detector: createStallDetector({ disabled: false }),
        provider,
        systemPrompt: 'CALLER_CUSTOM_SYSTEM',
        reportTool: FAKE_REPORT_TOOL,
        getAvailableTools: () => [
          { name: 'read', sideEffect: 'readonly' },
          { name: 'edit', sideEffect: 'mutates-fs' },
          { name: 'write', sideEffect: 'mutates-fs' },
          { name: 'multi_edit', sideEffect: 'mutates-fs' },
          { name: 'grep', sideEffect: 'readonly' },
          { name: 'glob', sideEffect: 'readonly' },
          { name: 'bash', sideEffect: 'mutates-shell' },
          { name: 'emit_managed_protocol', sideEffect: 'mutates-state' },
        ],
      });
      for (let i = 1; i <= 3; i++) {
        orch.recordToolUse({ id: `f${i}`, name: 'read', input: { path: 'a.ts' } });
      }
      await Promise.all(orch.debug.pendingSidecarPromises());
      expect(provider.captured[0]!.system).toBe('CALLER_CUSTOM_SYSTEM');
      expect(String(provider.captured[0]!.messages[0]!.content)).not.toContain('available_tools=');

      // Dynamic surface with hidden todo_update preserves the todo batching note and fires fallback on empty hallucinated nudge.
      const dynProvider = new CapturingToolsSidecarProvider({
        isStuck: true,
        suggestedTool: 'bash',
        nudge: '',
      });
      const dynOrch = createStallOrchestrator({
        detector: createStallDetector({ disabled: false }),
        provider: dynProvider,
        systemPrompt: SIDECAR_SYSTEM_PROMPT,
        reportTool: FAKE_REPORT_TOOL,
        getAvailableTools: () => [
          { name: 'crm_lookup', sideEffect: 'readonly' },
          { name: 'todo_update', sideEffect: 'mutates-state' },
        ],
      });
      for (let i = 1; i <= 3; i++) {
        dynOrch.recordToolUse({ id: `d${i}`, name: 'crm_lookup', input: { id: '1' } });
      }
      await Promise.all(dynOrch.debug.pendingSidecarPromises());
      expect(dynProvider.captured[0]!.system).toContain('Updating todo items in batches is not stuck on its own.');
      const fallback = dynOrch.consumePendingNudge({ name: 'crm_lookup', input: { id: '1' } });
      expect(fallback).toContain('conclude directly');
      expect(fallback).not.toContain('bash');
    });

    it('keeps F178 SIDECAR_SYSTEM_PROMPT and REPORT_TOOL byte-identical on default coding surfaces while intersecting allowedSuggestedTools with live tools', async () => {
      let judged!: () => void;
      const ready = new Promise<void>((resolve) => { judged = resolve; });
      const provider = new CapturingToolsSidecarProvider({
        isStuck: true,
        suggestedTool: 'interrupt_agent',
        nudge: 'Call interrupt_agent now.',
      });
      const handle = createStallSidecarToolObserver({
        detector: createStallDetector({ disabled: false }),
        provider,
        // Core coding tools present, no custom host tools, and interrupt_agent excluded.
        getAvailableTools: () => [
          { name: 'read', sideEffect: 'readonly' },
          { name: 'edit', sideEffect: 'mutates-fs' },
          { name: 'write', sideEffect: 'mutates-fs' },
          { name: 'multi_edit', sideEffect: 'mutates-fs' },
          { name: 'grep', sideEffect: 'readonly' },
          { name: 'glob', sideEffect: 'readonly' },
          { name: 'bash', sideEffect: 'mutates-shell' },
        ],
        onVerdict: () => judged(),
      });

      const repeated = { id: 'r1', name: 'read', input: { path: 'a.ts' } };
      for (let i = 1; i <= 3; i++) {
        handle.observer.onToolCall?.({ ...repeated, id: `r${i}` });
      }
      await ready;

      expect(provider.captured[0]!.system).toBe(SIDECAR_SYSTEM_PROMPT);
      expect(provider.captured[0]!.tools[0]).toEqual(REPORT_TOOL);
      expect(String(provider.captured[0]!.messages[0]!.content)).not.toContain('available_tools=');
      // interrupt_agent was excluded from live tools, so the hallucination firewall replaces the nudge.
      const blocked = await handle.observer.beforeTool?.({ ...repeated, id: 'r4' });
      expect(String(blocked)).not.toContain('interrupt_agent');
      expect(String(blocked)).toContain('conclude directly');
    });

    it('keeps real >32-tool default Worker surfaces locked to F178 without dropping read and keeps direct helpers aligned with buildSidecarRequestSpec', () => {
      const coreNames = new Set(['read', 'edit', 'write', 'multi_edit', 'grep', 'glob', 'bash', 'interrupt_agent']);
      const allBuiltins = listBuiltinToolDefinitions();
      const nonCoreBuiltins = allBuiltins
        .filter((def) => !coreNames.has(def.name))
        .slice(0, 40)
        .map((def) => ({ name: def.name, sideEffect: def.sideEffect }));
      expect(nonCoreBuiltins.length).toBeGreaterThanOrEqual(35);
      // Place 35+ real non-core builtin tools BEFORE core coding tools so any premature 32-tool cap would drop `read`.
      const realWorkerTools = [
        ...nonCoreBuiltins,
        { name: 'emit_managed_protocol', sideEffect: 'mutates-state' as const },
        { name: 'script_exec', sideEffect: 'mutates-shell' as const },
        { name: 'read', sideEffect: 'readonly' as const },
        { name: 'edit', sideEffect: 'mutates-fs' as const },
        { name: 'write', sideEffect: 'mutates-fs' as const },
        { name: 'multi_edit', sideEffect: 'mutates-fs' as const },
        { name: 'grep', sideEffect: 'readonly' as const },
        { name: 'glob', sideEffect: 'readonly' as const },
        { name: 'bash', sideEffect: 'mutates-shell' as const },
        { name: 'interrupt_agent', sideEffect: 'mutates-state' as const },
      ];
      // Direct helpers and unified spec must agree on default surface even with hidden tools & >32 visible tools.
      const spec = buildSidecarRequestSpec({
        availableTools: realWorkerTools,
        defaultSystemPrompt: SIDECAR_SYSTEM_PROMPT,
        defaultReportTool: REPORT_TOOL,
        signalEnvelope: 'L1_SIGNAL: exact_repeat',
        recentMessages: [{ role: 'user', content: 'read a.ts' }],
      });
      expect(isDefaultCodingToolSurface(realWorkerTools)).toBe(true);
      expect(spec.systemPrompt).toBe(SIDECAR_SYSTEM_PROMPT);
      expect(spec.reportTool).toEqual(REPORT_TOOL);
      expect(spec.userMessage).not.toContain('available_tools=');
      expect(spec.allowEmptySuggestedTool).toBe(false);
      expect(spec.allowedSuggestedTools).toContain('read');
      expect(spec.allowedSuggestedTools).toContain('script_exec');
      expect(resolveSidecarCandidateTools(realWorkerTools)).toEqual(spec.allowedSuggestedTools);

      // Real buildRunnerAgentChain + filterModelToolAliases (which retires multi_edit) stays F178 byte-identical.
      const chain = buildRunnerAgentChain({ backups: new Map(), executionCwd: process.cwd() });
      const liveDefaultTools = filterModelToolAliases(chain.worker.tools ?? []).map((t) => ({ name: t.name }));
      expect(liveDefaultTools.some((t) => t.name === 'multi_edit')).toBe(false);
      const defaultSpec = buildSidecarRequestSpec({
        availableTools: liveDefaultTools,
        defaultSystemPrompt: SIDECAR_SYSTEM_PROMPT,
        defaultReportTool: REPORT_TOOL,
        signalEnvelope: 'L1_SIGNAL: exact_repeat',
        recentMessages: [{ role: 'user', content: 'read a.ts' }],
      });
      expect(isDefaultCodingToolSurface(liveDefaultTools)).toBe(true);
      expect(defaultSpec.systemPrompt).toBe(SIDECAR_SYSTEM_PROMPT);
      expect(defaultSpec.reportTool).toBe(REPORT_TOOL);
      expect(defaultSpec.userMessage).not.toContain('available_tools=');

      // Hybrid Worker (all real builtins + custom Host tool) keeps BOTH the Host tool and core coding tools (`read`, `bash`, `edit`).
      const hybridTools = [
        ...liveDefaultTools,
        { name: 'space_artifact_create', sideEffect: 'mutates-state' as const },
      ];
      const hybridSpec = buildSidecarRequestSpec({
        availableTools: hybridTools,
        defaultSystemPrompt: SIDECAR_SYSTEM_PROMPT,
        defaultReportTool: REPORT_TOOL,
        signalEnvelope: 'L1_SIGNAL: exact_repeat',
        recentMessages: [{ role: 'user', content: 'read a.ts' }],
      });
      expect(isDefaultCodingToolSurface(hybridTools)).toBe(false);
      expect(hybridSpec.allowedSuggestedTools).toContain('space_artifact_create');
      expect(hybridSpec.allowedSuggestedTools).toContain('read');
      expect(hybridSpec.allowedSuggestedTools).toContain('edit');
      expect(hybridSpec.allowedSuggestedTools).toContain('bash');
    });
  });
});
