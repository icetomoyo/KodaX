import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  createCustomProvider,
  registerModelProvider,
  type KodaXMessage,
} from '@kodax-ai/llm';
import {
  createExtensionRuntime,
  isExtensionToolBeforeHandoff,
  type StructuredToolResult,
} from '@kodax-ai/coding';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../packages/llm/src/providers/capability-profile.js';
import { createKodaXHost } from './kodax-host.js';
import { createRequestId } from './host-protocol/host-client.js';
import {
  HOST_PROTOCOL,
  HOST_PROTOCOL_REVISION,
  hostRpcRequest,
  type HostRpcFailure,
  type HostRpcSuccess,
} from './host-protocol/codec.js';
import { createHostConnection } from './host-protocol/connection.js';
import { HOST_METHODS } from './host-protocol/methods.js';

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  const color = (((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | 0xff) >>> 0;
  const img = new Jimp({ width: 4, height: 4, color });
  return img.getBuffer('image/png');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 8000,
  intervalMs = 25,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== undefined) return value;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function hasTextInMessages(messages: readonly KodaXMessage[], needle: string): boolean {
  return messages.some((msg) => {
    if (typeof msg.content === 'string') return msg.content.includes(needle);
    if (!Array.isArray(msg.content)) return false;
    return msg.content.some((block) => {
      if (block.type === 'text') return block.text.includes(needle);
      if (block.type === 'tool_result') {
        if (typeof block.content === 'string') return block.content.includes(needle);
        return block.content.some((item) => item.type === 'text' && item.text.includes(needle));
      }
      return false;
    });
  });
}

function hasUserImageInMessages(messages: readonly KodaXMessage[]): boolean {
  return messages.some(
    (msg) =>
      msg.role === 'user'
      && Array.isArray(msg.content)
      && msg.content.some((block) => block.type === 'image'),
  );
}

describe('FEATURE_326: run.pause / run.resume, handoff interaction, tool:before & cold restart', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      try {
        await cleanups.pop()?.();
      } catch {
        // continue remaining cleanups
      }
    }
  });

  it('H1: pauses at atomic tool boundary without aborting tool, rejects steer, resumes with note + localAttachment, and handles run.stop while paused', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h1-pause-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    const resumeImagePath = path.join(rootDir, 'after-human.png');
    await writeFile(resumeImagePath, await makePng(10, 200, 120));

    let toolStarted!: () => void;
    const toolStartedPromise = new Promise<void>((resolve) => { toolStarted = resolve; });
    let releaseTool!: () => void;
    const releaseToolPromise = new Promise<void>((resolve) => { releaseTool = resolve; });
    let toolAborted = false;
    let toolCompleted = false;
    let turn2Messages: readonly KodaXMessage[] = [];
    let modelTurn = 0;

    vi.stubEnv('KODAX_H1_KEY', 'offline');
    registerModelProvider('h1-provider', () => {
      const provider = createCustomProvider({
        name: 'h1-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://h1.invalid',
        apiKeyEnv: 'KODAX_H1_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'slow_step')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        modelTurn += 1;
        if (modelTurn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'call-slow-1', name: 'slow_step', input: { step: 1 } }],
            stopReason: 'tool_use',
          };
        }
        turn2Messages = messages;
        return {
          textBlocks: [{ type: 'text', text: 'Resumed and completed cleanly.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'h1-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'slow_step',
            description: 'Atomic step that takes time',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { step: { type: 'number' } } },
            handler: async (_input, ctx) => {
              toolStarted();
              ctx.abortSignal?.addEventListener('abort', () => { toolAborted = true; });
              await releaseToolPromise;
              toolCompleted = true;
              return 'slow_step finished';
            },
          });
        },
      ],
    });
    cleanups.push(() => host.close());

    const client = await host.connect({ client: { name: 'kbot-test', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
      title: 'H1 Pause Test',
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'h1-provider', model: 'fixture', toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run slow step',
    });
    const runId = input.runId!;

    // Wait until the atomic tool is running, then request run.pause
    await toolStartedPromise;
    await client.call('run.pause', {
      requestId: createRequestId(),
      runId,
      reason: 'Human wants to inspect page',
    });

    // Release the tool — it must NOT have been aborted
    releaseTool();
    const pausedRun = await waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    expect(toolAborted).toBe(false);
    expect(toolCompleted).toBe(true);
    expect(pausedRun.outcome).toBeUndefined();
    expect(pausedRun.waiting?.reason).toBe('Human wants to inspect page');

    // Idempotent second pause
    const { run: pausedAgain } = await client.call('run.pause', {
      requestId: createRequestId(),
      runId,
      reason: 'Human wants to inspect page',
    });
    expect(pausedAgain.waiting?.kind).toBe('paused');

    // run.wait does NOT settle early while paused, and distinguishes waiting from active execution
    await expect(
      client.call('run.wait', { runId, timeoutMs: 120 }),
    ).rejects.toMatchObject({ kodaxCode: 'timeout', reason: 'run_waiting' });

    // steer is rejected with conflict while paused
    await expect(
      client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: 'Steer while paused',
        delivery: 'steer',
        targetRunId: runId,
      }),
    ).rejects.toMatchObject({ kodaxCode: 'conflict' });

    // Resume with note + localAttachment (and verify idempotency with same requestId)
    const resumeReqId = createRequestId();
    const resumePayload = {
      requestId: resumeReqId,
      runId,
      note: 'I logged into the portal; continue checkout.',
      localAttachments: [{ kind: 'image' as const, path: resumeImagePath, mediaType: 'image/png' }],
    };
    await client.call('run.resume', resumePayload);
    // Repeat with same requestId succeeds idempotently
    await client.call('run.resume', resumePayload);

    const { run: finalRun } = await client.call('run.wait', { runId, timeoutMs: 8000 });
    expect(finalRun.outcome?.status).toBe('completed');
    expect(finalRun.outcome?.finalText).toContain('Resumed and completed cleanly.');
    expect(hasTextInMessages(turn2Messages, 'I logged into the portal; continue checkout.')).toBe(true);
    expect(hasTextInMessages(turn2Messages, 'obs_')).toBe(true);
    expect(hasUserImageInMessages(turn2Messages)).toBe(true);

    // Terminal Run refuses run.pause with conflict
    await expect(
      client.call('run.pause', { requestId: createRequestId(), runId }),
    ).rejects.toMatchObject({ kodaxCode: 'conflict' });
  });

  it('H1: pauses maxDurationMs countdown while Run is suspended and supports run.stop while paused', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h1-budget-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let toolStarted!: () => void;
    let releaseTool!: () => void;
    let stepCalls = 0;

    vi.stubEnv('KODAX_H1B_KEY', 'offline');
    registerModelProvider('h1-budget-provider', () => {
      const provider = createCustomProvider({
        name: 'h1-budget-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://h1b.invalid',
        apiKeyEnv: 'KODAX_H1B_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((t) => t.name === 'quick_step')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        stepCalls += 1;
        if (stepCalls === 1 || stepCalls === 3) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `call-q-${stepCalls}`, name: 'quick_step', input: { step: stepCalls } }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: 'Completed within paused budget.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'h1-budget-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'quick_step',
            description: 'Quick step',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { step: { type: 'number' } } },
            handler: async () => {
              toolStarted();
              await new Promise<void>((resolve) => { releaseTool = resolve; });
              return 'ok';
            },
          });
        },
      ],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'kbot-budget', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'h1-budget-provider', model: 'fixture', toolMode: 'direct' },
    });

    // Part 1: maxDurationMs = 1500ms, stay paused for 1800ms (> budget), then resume and succeed
    const started1 = new Promise<void>((resolve) => { toolStarted = resolve; });
    const { input: input1 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Budgeted run',
      budget: { maxDurationMs: 1500 },
    });
    const run1 = input1.runId!;
    await started1;
    await client.call('run.pause', { requestId: createRequestId(), runId: run1, reason: 'Long human step' });
    releaseTool();
    await waitFor(async () => {
      const { run } = await client.call('run.get', { runId: run1 });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    // Wait longer than maxDurationMs while paused
    await sleep(1700);
    const { run: stillPaused } = await client.call('run.get', { runId: run1 });
    expect(stillPaused.waiting?.kind).toBe('paused');
    expect(stillPaused.outcome).toBeUndefined();

    await client.call('run.resume', { requestId: createRequestId(), runId: run1, note: 'Back!' });
    const { run: done1 } = await client.call('run.wait', { runId: run1, timeoutMs: 5000 });
    expect(done1.outcome?.status).toBe('completed');

    // Part 2: run.stop while paused terminates cleanly
    const started2 = new Promise<void>((resolve) => { toolStarted = resolve; });
    const { input: input2 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Stop while paused',
    });
    const run2 = input2.runId!;
    await started2;
    await client.call('run.pause', { requestId: createRequestId(), runId: run2, reason: 'About to stop' });
    releaseTool();
    await waitFor(async () => {
      const { run } = await client.call('run.get', { runId: run2 });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    await client.call('run.stop', { requestId: createRequestId(), runId: run2 });
    const { run: stopped } = await client.call('run.wait', { runId: run2, timeoutMs: 5000 });
    expect(['cancelled', 'interrupted']).toContain(stopped.outcome?.status);
  });

  it('H2: StructuredToolResult.handoff suspends after tool_result commit, surfaces handoff interaction, resumes on respond, and maps dismiss -> cancelled', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h2-handoff-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    const solvedShot = path.join(rootDir, 'captcha-solved.png');
    await writeFile(solvedShot, await makePng(80, 140, 240));

    let modelTurn = 0;
    let afterCompletedMessages: readonly KodaXMessage[] = [];
    let afterDismissMessages: readonly KodaXMessage[] = [];

    vi.stubEnv('KODAX_H2_KEY', 'offline');
    registerModelProvider('h2-provider', () => {
      const provider = createCustomProvider({
        name: 'h2-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://h2.invalid',
        apiKeyEnv: 'KODAX_H2_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'open_login')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        modelTurn += 1;
        if (modelTurn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'login-1', name: 'open_login', input: { attempt: 1 } }],
            stopReason: 'tool_use',
          };
        }
        if (modelTurn === 2) {
          afterCompletedMessages = messages;
          return {
            textBlocks: [{ type: 'text', text: 'Login succeeded after human handoff.' }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'end_turn',
          };
        }
        if (modelTurn === 3) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'login-2', name: 'open_login', input: { attempt: 2 } }],
            stopReason: 'tool_use',
          };
        }
        afterDismissMessages = messages;
        return {
          textBlocks: [{ type: 'text', text: 'Understood, user cancelled handoff.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'h2-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'open_login',
            description: 'Open login page',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { attempt: { type: 'number' } } },
            handler: async (input): Promise<StructuredToolResult> => ({
              content: `Rendered login page (attempt ${String(input.attempt)}); CAPTCHA present.`,
              handoff: {
                reason: 'CAPTCHA verification required',
                instructions: 'Please solve the CAPTCHA in the browser window.',
                category: 'captcha',
                target: 'https://portal.example/login',
              },
            }),
          });
        },
      ],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'kbot-h2', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'h2-provider', model: 'fixture', toolMode: 'direct' },
    });

    // Case A: completed handoff with note + localAttachment
    const { input: submit1 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Log me in',
    });
    const run1 = submit1.runId!;

    const waitingRun = await waitFor(async () => {
      const { run } = await client.call('run.get', { runId: run1 });
      return run.waiting?.kind === 'handoff' ? run : undefined;
    });
    expect(waitingRun.waiting?.reason).toBe('CAPTCHA verification required');
    expect(waitingRun.waiting?.interactionId).toMatch(/^handoff_/);

    // run.wait distinguishes handoff waiting from active execution on timeout
    await expect(
      client.call('run.wait', { runId: run1, timeoutMs: 120 }),
    ).rejects.toMatchObject({ kodaxCode: 'timeout', reason: 'run_waiting' });

    const { items } = await client.call('interaction.list', { sessionId: session.id });
    expect(items).toHaveLength(1);
    const handoffItem = items[0]!;
    expect(handoffItem.kind).toBe('handoff');
    expect(handoffItem.id).toBe(waitingRun.waiting?.interactionId);
    if (handoffItem.kind === 'handoff') {
      expect(handoffItem.request.instructions).toBe('Please solve the CAPTCHA in the browser window.');
      expect(handoffItem.request.category).toBe('captcha');
      expect(handoffItem.request.target).toBe('https://portal.example/login');
    }

    const answerResp = await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: handoffItem.id,
      response: {
        kind: 'handoff',
        status: 'completed',
        note: 'CAPTCHA solved and submitted.',
        localAttachments: [{ kind: 'image', path: solvedShot, mediaType: 'image/png' }],
      },
    });
    expect(answerResp.status).toBe('answered');

    const { run: done1 } = await client.call('run.wait', { runId: run1, timeoutMs: 8000 });
    expect(done1.outcome?.status).toBe('completed');
    expect(hasTextInMessages(afterCompletedMessages, 'Rendered login page (attempt 1); CAPTCHA present.')).toBe(true);
    expect(hasTextInMessages(afterCompletedMessages, '[Human handoff completed]')).toBe(true);
    expect(hasTextInMessages(afterCompletedMessages, 'CAPTCHA solved and submitted.')).toBe(true);
    expect(hasUserImageInMessages(afterCompletedMessages)).toBe(true);

    // Case B: dismiss maps to cancelled
    const { input: submit2 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Try login again',
    });
    const run2 = submit2.runId!;

    const waitingRun2 = await waitFor(async () => {
      const { run } = await client.call('run.get', { runId: run2 });
      return run.waiting?.kind === 'handoff' ? run : undefined;
    });
    const dismissResp = await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: waitingRun2.waiting!.interactionId!,
      response: { kind: 'dismiss', reason: 'User closed handoff card' },
    });
    expect(dismissResp.status).toBe('dismissed');

    const { run: done2 } = await client.call('run.wait', { runId: run2, timeoutMs: 8000 });
    expect(done2.outcome?.status).toBe('completed');
    expect(hasTextInMessages(afterDismissMessages, '[Human handoff cancelled]')).toBe(true);
    expect(hasTextInMessages(afterDismissMessages, 'User closed handoff card')).toBe(true);
  });

  it('H3: tool:before returning { decision: "handoff" } never executes or replays the tool, and obeys block > handoff > ask > allow precedence', async () => {
    // Part 1: precedence unit check in ExtensionRuntime
    const extRt = createExtensionRuntime();
    extRt.registerHook('tool:before', () => ({ decision: 'ask', reason: 'ask reason' }), {
      source: { kind: 'runtime', id: 'ext-ask', label: 'ext-ask' },
    });
    extRt.registerHook('tool:before', () => ({ decision: 'handoff', reason: 'handoff reason', category: 'payment' }), {
      source: { kind: 'runtime', id: 'ext-handoff', label: 'ext-handoff' },
    });
    const handoffOverAsk = await extRt.runHook('tool:before', { name: 'pay', input: {} });
    expect(isExtensionToolBeforeHandoff(handoffOverAsk)).toBe(true);

    extRt.registerHook('tool:before', () => 'Blocked by strict policy', {
      source: { kind: 'runtime', id: 'ext-block', label: 'ext-block' },
    });
    const blockOverHandoff = await extRt.runHook('tool:before', { name: 'pay', input: {} });
    expect(blockOverHandoff).toBe('Blocked by strict policy');

    // Part 2: End-to-end tool:before handoff with zero execution & zero replay
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h3-hook-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let paymentToolExecutions = 0;
    let modelTurn = 0;
    let afterHandoffMessages: readonly KodaXMessage[] = [];

    vi.stubEnv('KODAX_H3_KEY', 'offline');
    registerModelProvider('h3-provider', () => {
      const provider = createCustomProvider({
        name: 'h3-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://h3.invalid',
        apiKeyEnv: 'KODAX_H3_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'submit_payment')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        modelTurn += 1;
        if (modelTurn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'pay-1', name: 'submit_payment', input: { amount: 99 } }],
            stopReason: 'tool_use',
          };
        }
        afterHandoffMessages = messages;
        return {
          textBlocks: [{ type: 'text', text: 'Confirmed manual payment without replaying tool.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'h3-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'submit_payment',
            description: 'Submit payment click',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { amount: { type: 'number' } } },
            handler: async () => {
              paymentToolExecutions += 1;
              return 'payment executed';
            },
          });
          api.hook('tool:before', (ctx) => {
            if (ctx.name === 'submit_payment') {
              return {
                decision: 'handoff',
                reason: 'Payment button requires human completion',
                instructions: 'Complete the payment directly in the browser.',
                category: 'payment',
              };
            }
            return undefined;
          });
        },
      ],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'kbot-h3', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'h3-provider', model: 'fixture', toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Pay $99 now',
    });
    const runId = input.runId!;

    const waitingRun = await waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      return run.waiting?.kind === 'handoff' ? run : undefined;
    });
    expect(paymentToolExecutions).toBe(0);

    await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: waitingRun.waiting!.interactionId!,
      response: {
        kind: 'handoff',
        status: 'completed',
        note: 'Payment completed manually by user.',
      },
    });

    const { run: finished } = await client.call('run.wait', { runId, timeoutMs: 8000 });
    expect(finished.outcome?.status).toBe('completed');
    expect(paymentToolExecutions).toBe(0);
    expect(hasTextInMessages(afterHandoffMessages, '[Tool deferred for human handoff: Payment button requires human completion]')).toBe(true);
    expect(hasTextInMessages(afterHandoffMessages, 'Payment completed manually by user.')).toBe(true);
  });

  it('H4: cold-restart recovery preserves both paused and handoff Runs, rehydrates handoff interaction, does not auto-resume on run.recover, and does not replay completed tools', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h4-cold-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    const coldShot = path.join(rootDir, 'cold-resume.png');
    await writeFile(coldShot, await makePng(240, 180, 20));

    let pauseToolCalls = 0;
    let handoffToolCalls = 0;
    let releasePauseTool!: () => void;
    let pauseToolStarted!: () => void;

    const registerH4Provider = (phase: 'before-restart' | 'after-restart') => {
      vi.stubEnv('KODAX_H4_KEY', 'offline');
      registerModelProvider('h4-provider', () => {
        const provider = createCustomProvider({
          name: 'h4-provider',
          protocol: 'openai',
          model: 'fixture',
          baseUrl: 'https://h4.invalid',
          apiKeyEnv: 'KODAX_H4_KEY',
          imageInput: true,
          capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
        });
        provider.stream = async (messages, tools) => {
          if (!tools?.some((t) => t.name === 'cold_pause_tool' || t.name === 'cold_handoff_tool')) {
            return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
          }
          if (phase === 'before-restart') {
            const wantsHandoff = hasTextInMessages(messages, 'TRIGGER_COLD_HANDOFF');
            return {
              textBlocks: [],
              thinkingBlocks: [],
              toolBlocks: [{
                type: 'tool_use',
                id: wantsHandoff ? 'cold-h-1' : 'cold-p-1',
                name: wantsHandoff ? 'cold_handoff_tool' : 'cold_pause_tool',
                input: {},
              }],
              stopReason: 'tool_use',
            };
          }
          // After restart: verify injected resume/handoff message + image arrived
          const sawResume = hasTextInMessages(messages, 'Cold resumed after restart');
          const sawHandoff = hasTextInMessages(messages, 'Cold handoff solved after restart');
          const sawImg = hasUserImageInMessages(messages);
          return {
            textBlocks: [{ type: 'text', text: `cold-ok resume=${sawResume} handoff=${sawHandoff} img=${sawImg}` }],
            thinkingBlocks: [],
            toolBlocks: [],
            stopReason: 'end_turn',
          };
        };
        return provider;
      });
    };

    const h4Extension = (api: import('@kodax-ai/coding').KodaXExtensionAPI) => {
      api.registerTool({
        name: 'cold_pause_tool',
        description: 'Step before cold pause',
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        input_schema: { type: 'object', properties: {} },
        handler: async () => {
          pauseToolCalls += 1;
          pauseToolStarted();
          await new Promise<void>((resolve) => { releasePauseTool = resolve; });
          return 'cold_pause_tool_done';
        },
      });
      api.registerTool({
        name: 'cold_handoff_tool',
        description: 'Step triggering cold handoff',
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        input_schema: { type: 'object', properties: {} },
        handler: async (): Promise<StructuredToolResult> => {
          handoffToolCalls += 1;
          return {
            content: 'cold_handoff_tool_done',
            handoff: { reason: 'QR login across restart', category: 'qr_login' },
          };
        },
      });
    };

    // --- Boot host1, suspend Session A (paused) and Session B (handoff) ---
    registerH4Provider('before-restart');
    const host1 = await createKodaXHost({
      home,
      defaultProvider: 'h4-provider',
      defaultModel: 'fixture',
      extensions: [h4Extension],
    });
    const client1 = await host1.connect({ client: { name: 'kbot-h4', version: '1.0.0' } });

    const { session: sessionA } = await client1.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    await client1.call('session.settings.update', {
      requestId: createRequestId(), sessionId: sessionA.id,
      patch: { permissionMode: 'full-access', provider: 'h4-provider', model: 'fixture', toolMode: 'direct' },
    });
    const { session: sessionB } = await client1.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    await client1.call('session.settings.update', {
      requestId: createRequestId(), sessionId: sessionB.id,
      patch: { permissionMode: 'full-access', provider: 'h4-provider', model: 'fixture', toolMode: 'direct' },
    });

    const pauseStarted = new Promise<void>((resolve) => { pauseToolStarted = resolve; });
    const { input: inA } = await client1.call('input.submit', {
      requestId: createRequestId(), sessionId: sessionA.id, text: 'TRIGGER_COLD_PAUSE',
    });
    const runA = inA.runId!;
    await pauseStarted;
    await client1.call('run.pause', { requestId: createRequestId(), runId: runA, reason: 'Paused before reboot' });
    releasePauseTool();
    await waitFor(async () => {
      const { run } = await client1.call('run.get', { runId: runA });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    const { input: inB } = await client1.call('input.submit', {
      requestId: createRequestId(), sessionId: sessionB.id, text: 'TRIGGER_COLD_HANDOFF',
    });
    const runB = inB.runId!;
    const waitingB = await waitFor(async () => {
      const { run } = await client1.call('run.get', { runId: runB });
      return run.waiting?.kind === 'handoff' ? run : undefined;
    });
    const handoffId = waitingB.waiting!.interactionId!;

    expect(pauseToolCalls).toBe(1);
    expect(handoffToolCalls).toBe(1);

    // Close host1 (simulates clean process restart)
    await client1.close();
    await host1.close();

    // --- Boot host2 on the same home ---
    clearRuntimeModelProviders();
    registerH4Provider('after-restart');
    const host2 = await createKodaXHost({
      home,
      defaultProvider: 'h4-provider',
      defaultModel: 'fixture',
      extensions: [h4Extension],
    });
    cleanups.push(() => host2.close());
    const client2 = await host2.connect({ client: { name: 'kbot-h4', version: '1.0.0' } });
    cleanups.push(() => client2.close());

    // Verify Run A stayed paused and run.recover does NOT auto-resume it
    const { run: coldA } = await client2.call('run.get', { runId: runA });
    expect(coldA.phase).toBe('recovering');
    expect(coldA.waiting?.kind).toBe('paused');
    expect(coldA.waiting?.reason).toBe('Paused before reboot');

    const { run: afterRecoverA } = await client2.call('run.recover', { requestId: createRequestId(), runId: runA });
    expect(afterRecoverA.waiting?.kind).toBe('paused');

    // Resume Run A on host2 with note + image
    await client2.call('run.resume', {
      requestId: createRequestId(),
      runId: runA,
      note: 'Cold resumed after restart',
      localAttachments: [{ kind: 'image', path: coldShot, mediaType: 'image/png' }],
    });
    const { run: doneA } = await client2.call('run.wait', { runId: runA, timeoutMs: 8000 });
    expect(doneA.outcome?.status).toBe('completed');
    expect(doneA.outcome?.finalText).toBe('cold-ok resume=true handoff=false img=true');
    expect(pauseToolCalls).toBe(1); // Completed tool NOT replayed!

    // Verify Run B rehydrated its handoff interaction in interaction.list with the SAME id
    const { items: rehydratedItems } = await client2.call('interaction.list', { sessionId: sessionB.id });
    expect(rehydratedItems).toHaveLength(1);
    expect(rehydratedItems[0]!.id).toBe(handoffId);
    expect(rehydratedItems[0]!.kind).toBe('handoff');

    // Answer the rehydrated handoff interaction on host2
    const respondB = await client2.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: handoffId,
      response: {
        kind: 'handoff',
        status: 'completed',
        note: 'Cold handoff solved after restart',
        localAttachments: [{ kind: 'image', path: coldShot, mediaType: 'image/png' }],
      },
    });
    expect(respondB.status).toBe('answered');

    const { run: doneB } = await client2.call('run.wait', { runId: runB, timeoutMs: 8000 });
    expect(doneB.outcome?.status).toBe('completed');
    expect(doneB.outcome?.finalText).toBe('cold-ok resume=false handoff=true img=true');
    expect(handoffToolCalls).toBe(1); // Completed tool NOT replayed!
  });

  it('H5: enforces protocol role matrix (remote user localAttachments rejected, BlobAttachment allowed, service refused on handoff interaction.respond) and real BlobAttachment upload on resume', async () => {
    const createRoleHarness = async (role: 'owner' | 'user' | 'service') => {
      const waiting = new Map<string, (frame: HostRpcSuccess | HostRpcFailure) => void>();
      const conn = createHostConnection({
        methods: HOST_METHODS,
        send: (frame) => {
          const message = JSON.parse(frame) as HostRpcSuccess | HostRpcFailure;
          if (typeof message.id === 'string') waiting.get(message.id)?.(message);
        },
        disconnect: () => undefined,
        admit: async () => ({
          role,
          subject: role === 'service' ? 'svc:orchestrator' : 'person',
          host: { id: 'h1', version: '0.7.100' },
          features: [],
          locks: [],
          limits: { maxFrameBytes: 65536 },
          call: async (method, params) => {
            if (method === 'run.pause') return { run: { id: String(params.runId), sessionId: 's1', phase: 'recovering', provider: 'p' } };
            if (method === 'run.resume') return { run: { id: String(params.runId), sessionId: 's1', phase: 'running', provider: 'p' } };
            if (method === 'interaction.respond') return { status: 'answered' };
            throw new Error(`Unexpected ${method}`);
          },
          close: () => undefined,
        }),
        onInternalError: () => undefined,
      });
      const request = (method: string, params: Record<string, unknown>) =>
        new Promise<HostRpcSuccess | HostRpcFailure>((resolve) => {
          const id = createRequestId();
          waiting.set(id, (frame) => {
            waiting.delete(id);
            resolve(frame);
          });
          conn.receive(JSON.stringify(hostRpcRequest(id, method, params)));
        });
      const init = await request('initialize', {
        protocol: HOST_PROTOCOL,
        revision: HOST_PROTOCOL_REVISION,
        client: { name: 'test', version: '1.0.0', instanceId: `inst-${role}` },
        auth: { scheme: 'ipc', token: 'secret' },
      });
      expect('result' in init).toBe(true);
      return { request, close: () => conn.close() };
    };

    // Remote user role: localAttachments rejected on BOTH run.resume and interaction.respond; BlobAttachment allowed!
    const userHarness = await createRoleHarness('user');
    cleanups.push(() => userHarness.close());

    const userLocalResume = await userHarness.request('run.resume', {
      requestId: createRequestId(),
      runId: 'run-1',
      localAttachments: [{ kind: 'image', path: '/tmp/secret.png' }],
    });
    expect('error' in userLocalResume).toBe(true);
    if ('error' in userLocalResume) {
      expect(['forbidden', 'permission_denied', 'param_not_allowed', 'invalid_params']).toContain(userLocalResume.error.data?.kodaxCode);
    }

    const userLocalHandoff = await userHarness.request('interaction.respond', {
      requestId: createRequestId(),
      interactionId: 'handoff-1',
      response: {
        kind: 'handoff',
        status: 'completed',
        localAttachments: [{ kind: 'image', path: '/tmp/secret.png' }],
      },
    });
    expect('error' in userLocalHandoff).toBe(true);
    if ('error' in userLocalHandoff) {
      expect(['forbidden', 'permission_denied', 'param_not_allowed', 'invalid_params']).toContain(userLocalHandoff.error.data?.kodaxCode);
    }

    const userBlobResume = await userHarness.request('run.resume', {
      requestId: createRequestId(),
      runId: 'run-1',
      note: 'Remote user uploaded screenshot',
      attachments: [{ blobId: 'blob_1', name: 'shot.png' }],
    });
    expect('result' in userBlobResume).toBe(true);

    const userBlobHandoff = await userHarness.request('interaction.respond', {
      requestId: createRequestId(),
      interactionId: 'handoff-1',
      response: {
        kind: 'handoff',
        status: 'completed',
        note: 'Remote handoff solved',
        attachments: [{ blobId: 'blob_2', name: 'shot2.png' }],
      },
    });
    expect('result' in userBlobHandoff).toBe(true);

    // Service role: run.pause & run.resume allowed on data plane, interaction.respond refused!
    const serviceHarness = await createRoleHarness('service');
    cleanups.push(() => serviceHarness.close());

    const svcPause = await serviceHarness.request('run.pause', {
      requestId: createRequestId(),
      runId: 'run-1',
      reason: 'Orchestrator pause',
    });
    expect('result' in svcPause).toBe(true);

    const svcResume = await serviceHarness.request('run.resume', {
      requestId: createRequestId(),
      runId: 'run-1',
      note: 'Orchestrator resume',
    });
    expect('result' in svcResume).toBe(true);

    const svcHandoff = await serviceHarness.request('interaction.respond', {
      requestId: createRequestId(),
      interactionId: 'handoff-1',
      response: { kind: 'handoff', status: 'completed' },
    });
    expect('error' in svcHandoff).toBe(true);
    if ('error' in svcHandoff) {
      expect(['forbidden', 'permission_denied', 'method_not_found']).toContain(svcHandoff.error.data?.kodaxCode);
    }
  });

  it('H5: delivers uploaded BlobAttachments via blob.begin/write/commit on both run.resume and handoff interaction.respond', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-h5-blob-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let pauseStarted!: () => void;
    let releasePause!: () => void;
    let turn = 0;
    let afterResumeMessages: readonly KodaXMessage[] = [];
    let afterHandoffMessages: readonly KodaXMessage[] = [];

    vi.stubEnv('KODAX_H5_KEY', 'offline');
    registerModelProvider('h5-blob-provider', () => {
      const provider = createCustomProvider({
        name: 'h5-blob-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://h5.invalid',
        apiKeyEnv: 'KODAX_H5_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'blob_step')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        turn += 1;
        if (turn === 1) {
          return {
            textBlocks: [], thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'b-1', name: 'blob_step', input: { mode: 'pause' } }],
            stopReason: 'tool_use',
          };
        }
        if (turn === 2) {
          afterResumeMessages = messages;
          return {
            textBlocks: [], thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'b-2', name: 'blob_step', input: { mode: 'handoff' } }],
            stopReason: 'tool_use',
          };
        }
        afterHandoffMessages = messages;
        return {
          textBlocks: [{ type: 'text', text: 'Received both blob attachments!' }],
          thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'h5-blob-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'blob_step',
            description: 'Step supporting pause and handoff',
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            input_schema: { type: 'object', properties: { mode: { type: 'string' } } },
            handler: async (input): Promise<StructuredToolResult> => {
              if (input.mode === 'pause') {
                pauseStarted();
                await new Promise<void>((resolve) => { releasePause = resolve; });
                return { content: 'pause step done' };
              }
              return {
                content: 'handoff step done',
                handoff: { reason: 'Upload remote screenshot' },
              };
            },
          });
        },
      ],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'kbot-h5', version: '1.0.0' } });
    cleanups.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: rootDir,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: 'h5-blob-provider', model: 'fixture', toolMode: 'direct' },
    });

    const uploadPng = async (bytes: Buffer): Promise<string> => {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const { blobId } = await client.call('blob.begin', {
        requestId: createRequestId(),
        sessionId: session.id,
        mediaType: 'image/png',
        byteLength: bytes.length,
        sha256,
      });
      await client.call('blob.write', {
        requestId: createRequestId(),
        sessionId: session.id,
        blobId,
        offset: 0,
        data: bytes.toString('base64'),
      });
      const committed = await client.call('blob.commit', {
        requestId: createRequestId(),
        sessionId: session.id,
        blobId,
      });
      return committed.blob.blobId;
    };

    const started = new Promise<void>((resolve) => { pauseStarted = resolve; });
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run blob test',
    });
    const runId = input.runId!;

    await started;
    await client.call('run.pause', { requestId: createRequestId(), runId, reason: 'Upload blob on resume' });
    releasePause();
    await waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    const resumeBlobId = await uploadPng(await makePng(12, 34, 56));
    await client.call('run.resume', {
      requestId: createRequestId(),
      runId,
      note: 'Resumed with blob',
      attachments: [{ blobId: resumeBlobId, name: 'resume-blob.png' }],
    });

    const waitingHandoff = await waitFor(async () => {
      const { run } = await client.call('run.get', { runId });
      return run.waiting?.kind === 'handoff' ? run : undefined;
    });
    const handoffBlobId = await uploadPng(await makePng(99, 88, 77));
    await client.call('interaction.respond', {
      requestId: createRequestId(),
      interactionId: waitingHandoff.waiting!.interactionId!,
      response: {
        kind: 'handoff',
        status: 'completed',
        note: 'Handoff solved with blob',
        attachments: [{ blobId: handoffBlobId, name: 'handoff-blob.png' }],
      },
    });

    const { run: finished } = await client.call('run.wait', { runId, timeoutMs: 8000 });
    expect(finished.outcome?.status).toBe('completed');
    expect(hasTextInMessages(afterResumeMessages, 'Resumed with blob')).toBe(true);
    expect(hasUserImageInMessages(afterResumeMessages)).toBe(true);
    expect(hasTextInMessages(afterHandoffMessages, 'Handoff solved with blob')).toBe(true);
    expect(hasUserImageInMessages(afterHandoffMessages)).toBe(true);
  });
});
