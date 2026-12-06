import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Jimp } from 'jimp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  createCustomProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXToolResultContentItem,
} from '@kodax-ai/llm';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../packages/llm/src/providers/capability-profile.js';
import { createKodaXHost } from './kodax-host.js';
import { createRequestId } from './host-protocol/host-client.js';

function countToolResultImages(messages: readonly KodaXMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const item of block.content) {
          if (item.type === 'image') count += 1;
        }
      }
    }
  }
  return count;
}

function findFoldedObservationIds(messages: readonly KodaXMessage[]): string[] {
  const ids: string[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const item of block.content) {
          if (item.type === 'text' && item.text.includes('[Visual frame folded:')) {
            const match = item.text.match(/obs_[a-f0-9-]{36}/);
            if (match) ids.push(match[0]);
          }
        }
      }
    }
  }
  return ids;
}

async function makeDistinctPng(r: number, g: number, b: number): Promise<Buffer> {
  const color = (((r & 0xff) << 24) | ((g & 0xff) << 16) | ((b & 0xff) << 8) | 0xff) >>> 0;
  const img = new Jimp({ width: 4, height: 4, color });
  return img.getBuffer('image/png');
}

describe('createKodaXHost rolling image retention & .media auto-pinning (FEATURE_325 R2)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('auto-pins slotted registerTool images into .media, folds older frames, survives temp file deletion, and supports visual_inspect lookback', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-host-rolling-r2-'));
    const home = path.join(rootDir, '.kodax');
    const scratchDir = path.join(rootDir, 'scratch');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let shotIndex = 0;
    const tempFiles: string[] = [];
    const seenImageCounts: number[] = [];
    let inspectedObsId: string | undefined;
    let inspectSucceeded = false;
    let turn5Messages: readonly KodaXMessage[] = [];

    vi.stubEnv('KODAX_R2_TEST_KEY', 'offline');
    let modelTurn = 0;
    registerModelProvider('rolling-r2-provider', () => {
      const provider = createCustomProvider({
        name: 'rolling-r2-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://rolling-r2.invalid',
        apiKeyEnv: 'KODAX_R2_TEST_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'kbot_screen_step')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        seenImageCounts.push(countToolResultImages(messages));
        modelTurn += 1;

        if (modelTurn <= 3) {
          // Delete previous temp file once next step starts to prove .media pinning is self-contained.
          if (tempFiles.length > 0) {
            await unlink(tempFiles[tempFiles.length - 1]!).catch(() => undefined);
          }
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `step-${modelTurn}`, name: 'kbot_screen_step', input: { step: modelTurn } }],
            stopReason: 'tool_use',
          };
        }

        if (modelTurn === 4) {
          // Delete last temp file too before visual_inspect
          for (const f of tempFiles) await unlink(f).catch(() => undefined);
          const foldedIds = findFoldedObservationIds(messages);
          expect(foldedIds.length, JSON.stringify(messages)).toBeGreaterThanOrEqual(1);
          inspectedObsId = foldedIds[0];
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{
              type: 'tool_use',
              id: 'inspect-folded',
              name: 'visual_inspect',
              input: {
                question: 'Inspect folded frame 1',
                views: [{ label: 'frame-1', observationId: inspectedObsId }],
              },
            }],
            stopReason: 'tool_use',
          };
        }

        // Turn 5: verify visual_inspect returned an actual image block (not an error)
        turn5Messages = messages;
        for (const msg of messages) {
          if (!Array.isArray(msg.content)) continue;
          for (const block of msg.content) {
            if (block.type === 'tool_result' && block.tool_use_id === 'inspect-folded') {
              if (!block.is_error) {
                inspectSucceeded = Array.isArray(block.content) && block.content.some((i) => i.type === 'image');
              }
            }
          }
        }
        return {
          textBlocks: [{ type: 'text', text: 'Verified folded frame via visual_inspect.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const diagnostics: unknown[] = [];
    const { addKodaXDiagnosticSink } = await import('@kodax-ai/agent');
    cleanups.push(addKodaXDiagnosticSink((d) => { if (d.source === 'coding:rolling-image-retention') diagnostics.push(d); }));
    const host = await createKodaXHost({
      home,
      defaultProvider: 'rolling-r2-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'kbot_screen_step',
            description: 'Captures a GUI frame with rolling retention.',
            input_schema: { type: 'object', properties: { step: { type: 'number' } } },
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            handler: async () => {
              shotIndex += 1;
              await writeFile(path.join(rootDir, `shot-${shotIndex}.png`), await makeDistinctPng(shotIndex * 40, 20, 200));
              const tempPath = path.join(rootDir, `shot-${shotIndex}.png`);
              tempFiles.push(tempPath);
              const items: KodaXToolResultContentItem[] = [
                { type: 'text', text: `Screen step ${shotIndex}` },
                {
                  type: 'image',
                  path: tempPath,
                  mediaType: 'image/png',
                  retention: { slot: 'desktop:screen', keepLatest: 2, evictAt: 2, label: `step-${shotIndex}` },
                },
              ];
              return items;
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
      title: 'Rolling R2 test',
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { workMode: 'coding', permissionMode: 'full-access', toolMode: 'direct' },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Run 3 visual steps and inspect frame 1.',
    });
    expect(input.runId).toBeTruthy();

    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status, JSON.stringify(run.outcome)).toBe('completed');

    // Turn 1: 0, Turn 2: 1, Turn 3: 2, Turn 4: 2 (frame 1 folded since evictAt=2), Turn 5: 3 (2 slot frames + 1 unslotted visual_inspect frame)
    expect(inspectSucceeded).toBe(true);
    expect(seenImageCounts).toEqual([0, 1, 2, 2, 3]);
    expect(inspectedObsId).toMatch(/^obs_[a-f0-9-]{36}$/);

    // Verify canonical history retained all tool items & no duplicate observations were created
    const { items: historyItems } = await client.call('history.read', { sessionId: session.id, limit: 50 });
    const toolItems = historyItems.filter((item) => item.type === 'tool' && item.tool?.name === 'kbot_screen_step');
    expect(toolItems.length).toBe(3);
    void diagnostics;
    void turn5Messages;
    void scratchDir;
  }, 30_000);

  it('skips duplicate pinning when a tool returns an image already owned by .media', async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-host-rolling-dedup-'));
    const home = path.join(rootDir, '.kodax');
    cleanups.push(() => rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let pinnedObsId: string | undefined;
    let obsCountAfterReturn = 0;

    vi.stubEnv('KODAX_R2_DEDUP_KEY', 'offline');
    let modelTurn = 0;
    registerModelProvider('rolling-r2-dedup-provider', () => {
      const provider = createCustomProvider({
        name: 'rolling-r2-dedup-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://rolling-r2-dedup.invalid',
        apiKeyEnv: 'KODAX_R2_DEDUP_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (_messages, tools) => {
        if (!tools?.some((t) => t.name === 'kbot_already_pinned')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        modelTurn += 1;
        if (modelTurn === 1) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'dedup-1', name: 'kbot_already_pinned', input: { step: 1 } }],
            stopReason: 'tool_use',
          };
        }
        if (modelTurn === 2) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: 'dedup-check', name: 'kbot_count_obs', input: {} }],
            stopReason: 'tool_use',
          };
        }
        return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      };
      return provider;
    });

    const host = await createKodaXHost({
      home,
      defaultProvider: 'rolling-r2-dedup-provider',
      defaultModel: 'fixture',
      extensions: [
        (api) => {
          api.registerTool({
            name: 'kbot_already_pinned',
            description: 'Pins via ctx.admitVisualObservation itself and returns the owned .media path with retention.',
            input_schema: { type: 'object', properties: { step: { type: 'number' } } },
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            handler: async (_input, ctx) => {
              const bytes = await makeDistinctPng(10, 200, 10);
              const accepted = await ctx.admitVisualObservation!(bytes, {
                validation: { status: 'valid', mediaType: 'image/png' },
                sourceKey: 'desktop:screen',
                mediaType: 'image/png',
              });
              pinnedObsId = accepted.observation.observationId;
              const imgPath = ctx.visualObservationOwner!.imagePath(accepted.observation);
              return [
                { type: 'text', text: 'Pinned manually' },
                {
                  type: 'image',
                  path: imgPath,
                  mediaType: 'image/png',
                  retention: { slot: 'desktop:screen', keepLatest: 2 },
                  observationId: pinnedObsId,
                },
              ];
            },
          });
          api.registerTool({
            name: 'kbot_count_obs',
            description: 'Counts visible visual observations.',
            input_schema: { type: 'object', properties: {} },
            sideEffect: 'readonly',
            toClassifierInput: () => '',
            handler: async (_input, ctx) => {
              obsCountAfterReturn = (await ctx.visualObservationOwner!.list()).length;
              return `count=${obsCountAfterReturn}`;
            },
          });
        },
      ],
    });
    cleanups.push(() => host.close());

    const client = await host.connect({ client: { name: 'kbot-dedup', version: '1.0.0' } });
    cleanups.push(() => client.close());
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: rootDir });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { workMode: 'coding', permissionMode: 'full-access', toolMode: 'direct' },
    });
    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Test dedup.',
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
    expect(run.outcome?.status).toBe('completed');
    expect(pinnedObsId).toMatch(/^obs_[a-f0-9-]{36}$/);
    expect(obsCountAfterReturn).toBe(1);
  }, 30_000);
});
