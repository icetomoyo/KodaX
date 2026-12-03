import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider, registerCustomProviders,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
  type KodaXProviderStreamOptions, type KodaXReasoningRequest,
} from '@kodax-ai/llm';
import { LEARNING_REVIEW_TOOL, awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';

it.each((['deliver', 'skill-barrier', 'withdraw-race', 'stop', 'failure'] as const).map(behavior => ({ behavior })))
('handles $behavior at the next Provider boundary of a Run', async ({ behavior }) => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-next-request-'));
  if (behavior === 'skill-barrier') {
    const skillDir = path.join(homeDir, '.kodax', 'skills', 'inspect');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: inspect\ndescription: Inspect changes\n---\nInspect the requested changes.');
  }
  const providerName = 'next-request-test';
  let releaseFirst: () => void = () => {};
  let releaseSecond: () => void = () => {};
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve; });
  const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
  const requests: KodaXMessage[][] = [];
  const views: ClientSessionView[] = [];
  let closeObservation = () => {};
  class BoundaryProvider extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_NEXT_REQUEST_TEST_KEY', model: 'next-request-test', supportsThinking: false,
    };
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], _system: string,
      _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
      if (tools.some(tool => tool.name === LEARNING_REVIEW_TOOL.name)) return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'review', name: LEARNING_REVIEW_TOOL.name,
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
      requests.push(structuredClone(messages));
      if (requests.length === 1) {
        await firstGate;
        if (behavior === 'failure') throw new Error('Provider failed before the boundary');
        return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'list', name: 'glob', input: { pattern: '*.png', path: homeDir },
        }] };
      }
      if (requests.length === 2) {
        options?.onTextDelta?.('Partial after boundary');
        await secondGate;
      }
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  vi.stubEnv('KODAX_NEXT_REQUEST_TEST_KEY', 'test-only');
  registerModelProvider(providerName, () => new BoundaryProvider());
  const runtime = await createKodaXRuntime({ homeDir, defaultProvider: providerName });
  registerCustomProviders([{ name: providerName, protocol: 'openai', baseUrl: 'http://127.0.0.1:1',
    apiKeyEnv: 'KODAX_NEXT_REQUEST_TEST_KEY', model: providerName, imageInput: true }]);
  try {
    const imagePath = path.join(homeDir, 'queued.png');
    const imageBytes = await new Jimp({ width: 1, height: 1, color: 0x00ff00ff }).getBuffer('image/png');
    await writeFile(imagePath, imageBytes);
    const session = await runtime.sessions.create({ projectPath: homeDir });
    const observation = await runtime.sessions.observeView(session.id, view => views.push(view));
    closeObservation = () => observation.close();
    await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
    const active = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'initial', text: 'List the image, then report.' });
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(1);
    const followup = { sessionId: session.id, inputId: 'withdraw-me', text: 'Use this image in your next response.',
      delivery: 'after_turn' as const, inputArtifacts: [{ kind: 'image' as const, path: imagePath, mediaType: 'image/png' as const }] };
    expect(await runtime.runs.acceptInput(followup)).toMatchObject({ state: 'queued' });
    expect(await runtime.runs.withdrawInput(session.id, followup.inputId)).toMatchObject(followup);
    expect(await runtime.runs.getInput(session.id, followup.inputId)).toMatchObject({ state: 'withdrawn' });
    await runtime.runs.acceptInput({ ...followup, inputId: 'followup' });
    await writeFile(imagePath, await new Jimp({ width: 1, height: 1, color: 0xff0000ff }).getBuffer('image/png'));
    if (behavior === 'skill-barrier') {
      await runtime.runs.withdrawInput(session.id, 'followup');
      await runtime.runs.acceptInput({ ...followup, inputId: 'skill', text: '/inspect' });
      await runtime.runs.acceptInput({ ...followup, inputId: 'after-skill' });
    }
    const withdrawal = behavior === 'withdraw-race'
      ? runtime.runs.withdrawInput(session.id, 'followup').then(() => true, () => false) : undefined;
    if (behavior === 'stop') await runtime.runs.abort(active.runId!);
    releaseFirst();
    if (behavior === 'stop' || behavior === 'failure') {
      await runtime.runs.await(active.runId!);
      expect(await runtime.runs.getInput(session.id, 'followup')).toMatchObject({ state: 'queued' });
      expect(requests).toHaveLength(1);
      await runtime.runs.withdrawInput(session.id, 'followup');
      return;
    }
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(2);
    if (behavior === 'skill-barrier') {
      expect(requests[1]!.some(message => message.inputId === 'skill' || message.inputId === 'after-skill')).toBe(false);
      expect(await runtime.runs.getInput(session.id, 'skill')).toMatchObject({ state: 'queued' });
      expect(await runtime.runs.getInput(session.id, 'after-skill')).toMatchObject({ state: 'queued' });
      await runtime.runs.withdrawInput(session.id, 'skill');
      await runtime.runs.withdrawInput(session.id, 'after-skill');
      return;
    }
    if (withdrawal && await withdrawal) {
      expect(requests[1]!.some(message => message.inputId === 'followup')).toBe(false);
      expect(await runtime.runs.getInput(session.id, 'followup')).toMatchObject({ state: 'withdrawn' });
      return;
    }
    // The second request is still running: waiting for the whole Run would be too late.
    const injected = requests[1]!.find(message => message.inputId === 'followup');
    expect(injected).toBeDefined();
    expect(JSON.stringify(injected?.content)).toContain(followup.text);
    const retained = Array.isArray(injected?.content) ? injected.content.find(block => block.type === 'image') : undefined;
    expect(retained?.type).toBe('image');
    if (retained?.type !== 'image') throw new Error('Expected the admitted queued image.');
    expect(retained.path).not.toBe(imagePath); expect(await readFile(retained.path)).toEqual(imageBytes);
    expect(await runtime.runs.getInput(session.id, 'followup')).toMatchObject({ state: 'submitted', runId: active.runId });
    await expect.poll(() => views.at(-1)?.items.find(item => item.text === 'Partial after boundary')?.afterInputId).toBe('followup');
    // Live deltas may arrive while a canonical history reload is in flight.
    // Observe convergence without a read or another input stimulating refresh.
    await expect.poll(() => {
      const current = views.at(-1)?.items ?? [];
      const inputIndex = current.findIndex(item => item.inputId === 'followup');
      const partialIndex = current.findIndex(item => item.text === 'Partial after boundary');
      return inputIndex >= 0 && current[inputIndex]!.text.includes(followup.text) && inputIndex < partialIndex;
    }, { timeout: 3_000 }).toBe(true);
    const items = views.at(-1)!.items;
    const inputIndex = items.findIndex(item => item.inputId === 'followup');
    expect(inputIndex).toBeGreaterThanOrEqual(0);
    expect(items[inputIndex]?.text).toContain(followup.text);
    expect(inputIndex).toBeLessThan(items.findIndex(item => item.text === 'Partial after boundary'));
    await expect(runtime.runs.withdrawInput(session.id, 'followup')).rejects.toMatchObject({ code: 'conflict' });
    const transcript = await runtime.sessions.transcript(session.id);
    expect(transcript?.messages.filter(message => message.inputId === 'followup')).toHaveLength(1);
    expect(transcript?.messages.some(message => message.inputId === 'withdraw-me')).toBe(false);
  } finally {
    closeObservation();
    releaseFirst();
    releaseSecond();
    await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders();
    registerCustomProviders([]);
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
