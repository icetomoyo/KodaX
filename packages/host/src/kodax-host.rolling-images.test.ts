import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import type { ExtensionToolAfterHookContext } from '@kodax-ai/coding';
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
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../llm/src/providers/capability-profile.js';
import { createKodaXHost } from './kodax-host.js';
import { createRequestId, type HostToolHandler } from './host-protocol/host-client.js';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import { createHostBlobStore } from './runtime-daemon/host-blobs.js';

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

describe('leased host_tool images (FEATURE_342)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  function resultItems(messages: readonly KodaXMessage[]): KodaXToolResultContentItem[] {
    const items: KodaXToolResultContentItem[] = [];
    for (const message of messages) {
      if (typeof message.content === 'string') continue;
      for (const block of message.content) {
        if (block.type !== 'tool_result') continue;
        if (typeof block.content === 'string') items.push({ type: 'text', text: block.content });
        else items.push(...block.content);
      }
    }
    return items;
  }

  async function fixture(toolMode: 'direct' | 'script', withMcp = false) {
    const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-lease-images-'));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const home = path.join(root, '.kodax');
    const turns: (readonly KodaXMessage[])[] = [];
    type Next = (messages: readonly KodaXMessage[], turn: number) => { name: string; input: Record<string, unknown> } | undefined;
    let next: Next;
    vi.stubEnv('KODAX_LEASE_IMAGES_KEY', 'offline');
    registerModelProvider('lease-images', () => {
      const provider = createCustomProvider({
        name: 'lease-images', protocol: 'openai', model: 'fixture', baseUrl: 'https://lease-images.invalid',
        apiKeyEnv: 'KODAX_LEASE_IMAGES_KEY', imageInput: true, capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some(tool => tool.name === (toolMode === 'direct' ? 'render_frame' : 'script_exec'))) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        const turn = turns.push(messages);
        const call = next(messages, turn);
        return call
          ? { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: `call-${turn}`, ...call }], stopReason: 'tool_use' }
          : { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
      };
      return provider;
    });
    const results: ExtensionToolAfterHookContext[] = [];
    const host = await createKodaXHost({
      home, defaultProvider: 'lease-images', defaultModel: 'fixture',
      extensions: [api => { api.hook('tool:after', ctx => { results.push(ctx); }); }],
    });
    cleanups.push(() => host.close());
    const client = await host.connect({ client: { name: 'lease-images-test', version: '1' } });
    cleanups.push(() => client.close());
    const { lease } = await client.call('lease.register', {
      requestId: createRequestId(), kind: 'host_tool',
      tools: [{ name: 'render_frame', description: 'Render a frame', inputSchema: { type: 'object' }, sideEffect: 'none' }],
    });
    const mcp = withMcp ? await createMcpTestServerFixture(root) : undefined;
    const { session } = await client.call('session.create', {
      requestId: createRequestId(), projectRoot: root,
      ...(mcp ? { mcpServers: { [mcp.serverId]: { ...mcp.servers[mcp.serverId] } } } : {}),
    });
    const sessionId = session.id;
    await client.call('session.settings.update', {
      requestId: createRequestId(), sessionId, patch: { workMode: 'coding', permissionMode: 'full-access', toolMode },
    });
    async function upload(bytes: Buffer) {
      const { blobId } = await client.call('blob.begin', {
        requestId: createRequestId(), sessionId, mediaType: 'image/png', byteLength: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      });
      await client.call('blob.write', { requestId: createRequestId(), sessionId, blobId, offset: 0, data: bytes.toString('base64') });
      await client.call('blob.commit', { requestId: createRequestId(), sessionId, blobId });
      return { type: 'image' as const, blobId };
    }
    async function execute(plan: Next, handler: HostToolHandler, exactReview = false) {
      next = plan;
      client.answerToolCalls(handler);
      const target = { kind: 'skill', origin: 'builtin', key: 'visual-review' } as const;
      const resolved = exactReview ? await client.call('skill.resolve', { sessionId, target }) : undefined;
      if (resolved) expect(resolved.state).toBe('ready');
      const { input } = await client.call('input.submit', {
        requestId: createRequestId(), sessionId, text: 'Render a frame.', leases: { hostTools: lease.id },
        ...(resolved ? { skill: { target, evidence: resolved.evidence! } } : {}),
      });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 20_000 });
      expect(run.outcome?.status, JSON.stringify(run.outcome)).toBe('completed');
      return turns;
    }
    return { client, sessionId, leaseId: lease.id, sessionsDir: path.join(home, 'sessions'), upload, execute, root, results };
  }

  it.each([false, true])('carries a script_exec read into the next Provider request (exact visual-review: %s)', async (exactReview) => {
    const { root, sessionId, client, results, execute } = await fixture('script');
    const bytes = await makeDistinctPng(47, 89, 125);
    const file = path.join(root, 'finished.png');
    await writeFile(file, bytes);
    const code = 'await tools.read({ path: "finished.png" });';
    const turns = await execute((_, turn) => turn === 1 ? { name: 'script_exec', input: { code } } : undefined,
      () => { throw new Error('No leased tool needed'); }, exactReview);
    // An exact submission injects the playbook without a model-issued skill tool call.
    expect(JSON.stringify(turns[0]).includes('# Visual review')).toBe(exactReview);
    const leaf = results.find(call => call.name === 'read');
    expect(leaf).toMatchObject({
      sessionId, input: { path: 'finished.png' }, result: { content: expect.arrayContaining([expect.objectContaining({ type: 'image' })]) },
    });
    expect(results.some(call => call.name === 'skill')).toBe(false);
    const { items } = await client.call('stats.tools', { sessionId });
    expect(items.find(item => item.name === 'read')).toMatchObject({
      target: { runId: leaf!.runId }, toolId: leaf!.toolCallId, state: 'completed', result: 'succeeded',
    });
    expect(items.some(item => item.name === 'skill')).toBe(false);
    expect(countToolResultImages(turns[0]!)).toBe(0);
    const frame = resultItems(turns[1]!).find(item => item.type === 'image');
    expect(frame).toMatchObject({ mediaType: 'image/png', observationId: expect.stringMatching(/^obs_/) });
    expect(leaf!.result.content).toContainEqual(expect.objectContaining({ observationId: frame!.observationId }));
    expect(await readFile(frame!.path)).toEqual(bytes);
    expect(await readFile(file)).toEqual(bytes);
  }, 30_000);

  it('keeps the prefix stable until the slot folds and looks back at the first frame via visual_inspect', async () => {
    const { client, sessionId, upload, execute } = await fixture('direct');
    let index = 0;
    const turns = await execute((messages, turn) => {
      if (turn <= 3) return { name: 'render_frame', input: {} };
      const [observationId] = findFoldedObservationIds(messages);
      if (turn === 4 && observationId) return { name: 'visual_inspect', input: {
        question: 'Inspect the first frame', views: [{ label: 'original', observationId }],
      } };
    }, async () => ({ content: [{
      ...await upload(await makeDistinctPng(++index * 40, 120, 50)),
      retention: { slot: 'viewport', keepLatest: 2, evictAt: 2, label: `view-${index}` },
    }] }));
    expect(turns.map(countToolResultImages)).toEqual([0, 1, 2, 2, 3]);
    const first = resultItems(turns[1]!);
    expect(resultItems(turns[2]!).slice(0, first.length)).toEqual(first);
    expect(findFoldedObservationIds(turns[3]!)).toEqual([first.find(item => item.type === 'image')?.observationId]);
    expect(JSON.stringify(resultItems(turns[3]!))).toContain('view-1');
    const { items } = await client.call('history.read', { sessionId, limit: 50 });
    expect(items.filter(item => item.tool?.name === 'render_frame' && item.attachments?.length === 1)).toHaveLength(3);
  }, 30_000);

  it('preserves typed Script data, neighboring text and the slotted image when a PNG cannot be decoded', async () => {
    const { upload, execute } = await fixture('script');
    const bytes = await makeDistinctPng(50, 80, 119);
    const bad = await upload(bytes.subarray(0, 33)); // PNG header with no pixel data
    const good = await upload(bytes);
    const code = `const r = await tools.render_frame({});
      return [r.data.value.width * r.data.value.height, r.text()];`;
    const turns = await execute((_, turn) => turn === 1 ? { name: 'script_exec', input: { code } } : undefined,
      () => ({
        content: [
          { type: 'text', text: 'render saved' }, bad, { type: 'text', text: 'preview follows' },
          { ...good, retention: { slot: 'viewport', keepLatest: 1 } },
        ],
        structuredContent: { width: 27, height: 43 },
      }));
    const items = resultItems(turns[1]!);
    const text = items.filter(item => item.type === 'text').map(item => item.text).join('\n');
    expect(text).toMatch(/1161.*render saved.*image unavailable.*preview follows/is);
    expect(items.filter(item => item.type === 'image')).toMatchObject([{
      observationId: expect.stringMatching(/^obs_/), retention: { slot: 'viewport', keepLatest: 1 },
    }]);
  }, 30_000);

  it('keeps endRun, neighboring images and text when a later image cannot be pinned', async () => {
    const { client, sessionId, sessionsDir, upload, execute } = await fixture('direct');
    const first = await upload(await makeDistinctPng(12, 23, 34));
    const bytes = await makeDistinctPng(45, 56, 67);
    const blocked = await upload(bytes);
    const last = await upload(await makeDistinctPng(78, 89, 90));
    // A damaged snapshot at the expected digest prevents only the second pin.
    const hash = createHash('sha256').update(bytes).digest('hex');
    await writeFile(path.join(sessionVisualMediaDirectory(sessionsDir, sessionId), hash), 'corrupt');
    const turns = await execute((_, turn) => turn === 1 ? { name: 'render_frame', input: {} } : undefined,
      () => ({
        content: [first, { type: 'text', text: 'Render saved' }, blocked, last],
        structuredContent: { width: 1234 }, endRun: { reason: 'saved' },
      }));
    expect(turns).toHaveLength(1);
    const { items } = await client.call('history.read', { sessionId, limit: 20 });
    const result = items.find(item => item.tool?.name === 'render_frame');
    expect(result?.attachments).toHaveLength(2);
    expect(JSON.stringify(result)).toMatch(/Render saved.*image unavailable.*1234/i);
    expect(JSON.stringify(result)).not.toContain(hash);
  }, 30_000);

  it('admits the same leased image through the mcp_call alias', async () => {
    const { leaseId, upload, execute } = await fixture('direct', true);
    const frame = await upload(await makeDistinctPng(50, 80, 120));
    const turns = await execute((_, turn) => turn === 1 ? {
      name: 'mcp_call', input: { id: `host:${leaseId}:render_frame`, args: {} },
    } : undefined, () => ({ content: [frame] }));
    const items = resultItems(turns[1]!);
    expect(items.filter(item => item.type === 'image'), JSON.stringify(items))
      .toMatchObject([{ observationId: expect.stringMatching(/^obs_/) }]);
    expect(items.some(item => item.type === 'text' && item.text.includes('source=host_tool:render_frame'))).toBe(true);
  }, 30_000);

  it('keeps an image returned by a leased tool invoked explicitly by run.startTool', async () => {
    const { client, sessionId, leaseId, upload } = await fixture('direct');
    const frame = await upload(await makeDistinctPng(41, 62, 73));
    client.answerToolCalls(() => ({ content: [frame] }));
    const { run } = await client.call('run.startTool', {
      requestId: createRequestId(), sessionId, tool: 'render_frame', input: {}, text: 'Render', leases: { hostTools: leaseId },
    });
    const done = await client.call('run.wait', { runId: run.id, timeoutMs: 20_000 });
    const { items } = await client.call('history.read', { sessionId, limit: 20 });
    const result = items.find(item => item.tool?.name === 'render_frame');
    expect(done.run.outcome?.status, JSON.stringify(result)).toBe('completed');
    expect(result?.attachments).toHaveLength(1);
  }, 30_000);

  it('keeps unslotted ViewItem attachments readable after upload expiry and forking away from the original Session', async () => {
    const { client, sessionId, sessionsDir, upload, execute } = await fixture('direct');
    const bytes = await makeDistinctPng(40, 120, 50);
    const frame = await upload(bytes);
    const turns = await execute((_, turn) => turn === 1 ? { name: 'render_frame', input: {} } : undefined,
      () => ({ content: [frame] }));
    expect(resultItems(turns[1]!).filter(item => item.type === 'image')).toMatchObject([{
      observationId: expect.stringMatching(/^obs_/),
      path: path.join(sessionVisualMediaDirectory(sessionsDir, sessionId), createHash('sha256').update(bytes).digest('hex')),
    }]);

    const uploads = path.join(sessionVisualMediaDirectory(sessionsDir, sessionId), 'blobs');
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const file of await readdir(uploads)) await utimes(path.join(uploads, file), dayAgo, dayAgo);
    expect(await createHostBlobStore({ sessionsDir }).sweep()).toBe(1);
    await expect(client.call('blob.read', { sessionId, blobId: frame.blobId })).rejects.toMatchObject({ reason: 'blob_not_found' });

    async function checkAttachment(owner: string) {
      let blobId: string | undefined;
      const observation = await client.observeSession(owner, { onView(view) {
        blobId = view.items.find(item => item.tool?.name === 'render_frame')?.attachments?.[0]?.blobId;
      } });
      observation.close();
      expect(blobId).toMatch(/^a_/);
      expect(await client.call('blob.read', { sessionId: owner, blobId: blobId! }))
        .toMatchObject({ mediaType: 'image/png', data: bytes.toString('base64') });
    }
    await checkAttachment(sessionId);
    const fork = await client.call('session.fork', { requestId: createRequestId(), sessionId });
    await client.call('session.delete', { requestId: createRequestId(), sessionId });
    await checkAttachment(fork.session.id);
  }, 30_000);
});
