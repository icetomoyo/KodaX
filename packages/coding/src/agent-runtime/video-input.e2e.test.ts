import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCustomProviders } from '@kodax-ai/llm';
import type { KodaXInputArtifact } from '../types.js';
import { buildPromptMessageContent } from './prompt-content.js';
import { runSubstrate } from './run-substrate.js';

const tempDirs: string[] = [];

function makeMinimalMp4(): Buffer {
  const buf = Buffer.alloc(28);
  buf.writeUInt32BE(20, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('isom', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('mp41', 16, 'ascii');
  buf.writeUInt32BE(8, 20);
  buf.write('moov', 24, 'ascii');
  return buf;
}

afterEach(async () => {
  registerCustomProviders([]);
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('FEATURE_338 MV01: video input lowering and end-to-end runtime tracer bullet', () => {
  it('lowers video input artifacts to path-referenced KodaXVideoBlock in buildPromptMessageContent', () => {
    const artifacts: KodaXInputArtifact[] = [
      { kind: 'video', path: '/tmp/demo.mp4', mediaType: 'video/mp4', source: 'user-inline' },
    ];
    expect(buildPromptMessageContent('inspect this video', artifacts)).toEqual([
      { type: 'text', text: 'inspect this video' },
      { type: 'video', path: '/tmp/demo.mp4', mediaType: 'video/mp4' },
    ]);
  });

  it('sends a real temp MP4 attachment as OpenAI-compat video_url through runSubstrate while keeping transcript path-only', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv01-e2e-'));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'clip.mp4');
    const mp4Bytes = makeMinimalMp4();
    await writeFile(mp4Path, mp4Bytes);

    vi.stubEnv('QWEN4_E2E_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const sse = [
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'The video shows a test clip.' }, finish_reason: null }] })}`,
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
        'data: [DONE]',
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    registerCustomProviders([{
      name: 'qwen4-35b-a3b',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN4_E2E_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxOutputTokens: 256,
    }]);

    const result = await runSubstrate(
      {
        provider: 'qwen4-35b-a3b',
        maxIter: 1,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'You are a test assistant.',
          inputArtifacts: [
            { kind: 'video', path: mp4Path, mediaType: 'video/mp4', source: 'user-inline' },
          ],
        },
      },
      'What is in this video?',
    );

    expect(result.success).toBe(true);
    expect(result.lastText).toContain('The video shows a test clip.');
    expect(requests).toHaveLength(1);

    // Wire payload carries video_url Base64 Data URL
    const wireMessages = requests[0]!.messages as Array<{ role: string; content: unknown }>;
    const userWire = wireMessages.find((m) => m.role === 'user');
    expect(userWire?.content).toEqual([
      { type: 'text', text: 'What is in this video?' },
      {
        type: 'video_url',
        video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` },
      },
    ]);

    // Canonical transcript keeps path-only KodaXVideoBlock (never stores base64)
    const userMsg = result.messages.find((m) => m.role === 'user');
    expect(userMsg?.content).toEqual([
      { type: 'text', text: 'What is in this video?' },
      { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
    ]);
    expect(JSON.stringify(result.messages)).not.toContain(mp4Bytes.toString('base64'));
  }, 30000);

  it('rejects video input artifacts on non-video custom models with frame-sampling guidance before network dispatch', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv01-reject-'));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'clip.mp4');
    await writeFile(mp4Path, makeMinimalMp4());

    vi.stubEnv('TEXT_ONLY_KEY', 'test-only');
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    registerCustomProviders([{
      name: 'text-only-local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'TEXT_ONLY_KEY',
      model: 'text-only-model',
    }]);

    const result = await runSubstrate(
      {
        provider: 'text-only-local',
        maxIter: 1,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'sys',
          inputArtifacts: [
            { kind: 'video', path: mp4Path, mediaType: 'video/mp4', source: 'user-inline' },
          ],
        },
      },
      'Analyze this video',
    );
    expect(result.success).toBe(false);
    expect(result.failure).toMatchObject({
      code: 'MODEL_INPUT_UNSUPPORTED',
      errorName: 'KodaXMediaError',
    });
    expect(result.failure?.detail).toContain('artifact_open');
    expect(result.failure?.detail).toContain('artifact_capture');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('MV03: model calls read("demo.mp4") on OpenAI-compat video route and receives hoisted video_url on next turn', async () => {
    const dir = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'kodax-mv03-e2e-')));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeMinimalMp4();
    await writeFile(mp4Path, mp4Bytes);

    vi.stubEnv('QWEN4_E2E_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    let turn = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      turn += 1;
      if (turn === 1) {
        const sse = [
          `data: ${JSON.stringify({
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: 'call_read_video_1',
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: mp4Path }) },
                }],
              },
              finish_reason: null,
            }],
          })}`,
          `data: ${JSON.stringify({
            id: 'c1',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}`,
          'data: [DONE]',
        ].join('\n\n') + '\n\n';
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `data: ${JSON.stringify({
          id: 'c2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'I inspected demo.mp4 via read.' }, finish_reason: null }],
        })}`,
        `data: ${JSON.stringify({
          id: 'c2',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}`,
        'data: [DONE]',
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    registerCustomProviders([{
      name: 'qwen4-mv03',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN4_E2E_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxOutputTokens: 256,
    }]);

    const result = await runSubstrate(
      {
        provider: 'qwen4-mv03',
        maxIter: 4,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'You are a test assistant.',
          gitRoot: dir,
          executionCwd: dir,
        },
      },
      `Please read ${mp4Path} and describe it.`,
    );

    expect(result.success).toBe(true);
    expect(result.lastText).toContain('I inspected demo.mp4 via read.');
    expect(requests).toHaveLength(2);

    // Turn 2 wire payload has tool message with text + trailing hoisted user message with video_url
    const turn2Messages = requests[1]!.messages as Array<{ role: string; content: unknown; tool_call_id?: string }>;
    const toolWire = turn2Messages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_read_video_1');
    expect(typeof toolWire?.content).toBe('string');
    expect(String(toolWire?.content)).toContain('Video read successfully: demo.mp4');
    const hoistedUser = turn2Messages[turn2Messages.indexOf(toolWire!) + 1];
    expect(hoistedUser).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Videos from tool result call_read_video_1:' },
        { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
      ],
    });

    // Canonical transcript keeps path-referenced KodaXToolResultVideoItem (no base64 persisted)
    expect(JSON.stringify(result.messages)).not.toContain(mp4Bytes.toString('base64'));
    const toolResultMsg = result.messages.find((m) =>
      m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'),
    );
    const toolResultBlock = Array.isArray(toolResultMsg?.content)
      ? toolResultMsg.content.find((b) => b.type === 'tool_result')
      : undefined;
    expect(toolResultBlock).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'call_read_video_1',
      content: [
        { type: 'text', text: expect.stringContaining('Video read successfully: demo.mp4') },
        { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
      ],
    });
  }, 30000);

  it('MV03: model calls read("demo.mp4") on Anthropic-compat video route (kimi-code/k3) and receives hoisted video block in the same user message', async () => {
    const dir = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'kodax-mv03-anth-e2e-')));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeMinimalMp4();
    await writeFile(mp4Path, mp4Bytes);

    vi.stubEnv('KIMI_CODE_API_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    let turn = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      turn += 1;
      if (turn === 1) {
        const sse = [
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: 'k3', stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_vid_1', name: 'read', input: {} } })}`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ path: mp4Path }) } })}`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } })}`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
        ].join('\n\n') + '\n\n';
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', content: [], model: 'k3', stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Saw demo.mp4 on kimi-code.' } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 8 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    const result = await runSubstrate(
      {
        provider: 'kimi-code',
        model: 'k3',
        maxIter: 4,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'You are a test assistant.',
          gitRoot: dir,
          executionCwd: dir,
        },
      },
      `Please inspect ${mp4Path}.`,
    );

    expect(result.success).toBe(true);
    expect(result.lastText).toContain('Saw demo.mp4 on kimi-code.');
    expect(requests).toHaveLength(2);

    const turn2Messages = requests[1]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(turn2Messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const resultTurn = turn2Messages[2]!.content;
    expect(resultTurn.map((b) => b.type)).toEqual(['tool_result', 'video']);
    expect(JSON.stringify(resultTurn[0])).not.toContain('"type":"video"');
    expect(resultTurn[1]).toEqual({
      type: 'video',
      source: {
        type: 'base64',
        media_type: 'video/mp4',
        data: mp4Bytes.toString('base64'),
      },
    });
    expect(JSON.stringify(result.messages)).not.toContain(mp4Bytes.toString('base64'));
  }, 30000);

  it('MV04: rolling video budget evicts oldest clips on wire (>2 clips) while keeping canonical transcript intact', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv04-rolling-e2e-'));
    tempDirs.push(dir);
    const clip1 = path.join(dir, 'clip1.mp4');
    const clip2 = path.join(dir, 'clip2.mp4');
    const clip3 = path.join(dir, 'clip3.mp4');
    const mp41 = Buffer.concat([makeMinimalMp4(), Buffer.from('CLIP1')]);
    const mp42 = Buffer.concat([makeMinimalMp4(), Buffer.from('CLIP2')]);
    const mp43 = Buffer.concat([makeMinimalMp4(), Buffer.from('CLIP3')]);
    await writeFile(clip1, mp41);
    await writeFile(clip2, mp42);
    await writeFile(clip3, mp43);

    vi.stubEnv('QWEN4_MV04_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    let turn = 0;
    const paths = [clip1, clip2, clip3];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      turn += 1;
      if (turn <= 3) {
        const targetPath = paths[turn - 1]!;
        const sse = [
          `data: ${JSON.stringify({
            id: `c${turn}`,
            object: 'chat.completion.chunk',
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [{
                  index: 0,
                  id: `call_read_${turn}`,
                  type: 'function',
                  function: { name: 'read', arguments: JSON.stringify({ path: targetPath }) },
                }],
              },
              finish_reason: null,
            }],
          })}`,
          `data: ${JSON.stringify({
            id: `c${turn}`,
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          })}`,
          'data: [DONE]',
        ].join('\n\n') + '\n\n';
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
      }
      const sse = [
        `data: ${JSON.stringify({
          id: 'c4',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Reviewed all three clips.' }, finish_reason: null }],
        })}`,
        `data: ${JSON.stringify({
          id: 'c4',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}`,
        'data: [DONE]',
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    registerCustomProviders([{
      name: 'qwen4-mv04-rolling',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN4_MV04_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxOutputTokens: 256,
    }]);

    const result = await runSubstrate(
      {
        provider: 'qwen4-mv04-rolling',
        maxIter: 6,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'You are a test assistant.',
          gitRoot: dir,
          executionCwd: dir,
        },
      },
      'Read all 3 clips in order.',
    );

    expect(result.success).toBe(true);
    expect(requests).toHaveLength(4);

    const countWireVideos = (req: Record<string, unknown>): number =>
      (JSON.stringify(req.messages).match(/"type":"video_url"/g) ?? []).length;

    // Turn 1: 0 videos, Turn 2: 1 video, Turn 3: 2 videos (hysteresis holds <=2), Turn 4: 3 > 2 -> batch evicted to newest 1!
    expect(requests.map(countWireVideos)).toEqual([0, 1, 2, 1]);

    const turn4Str = JSON.stringify(requests[3]!.messages);
    expect(turn4Str).toContain(mp43.toString('base64'));
    expect(turn4Str).not.toContain(mp41.toString('base64'));
    expect(turn4Str).not.toContain(mp42.toString('base64'));
    expect(turn4Str).toContain('[Historical video omitted to fit request budget: clip1.mp4.');
    expect(turn4Str).toContain('[Historical video omitted to fit request budget: clip2.mp4.');

    // Canonical session history still preserves all 3 original video tool_result items
    const canonicalVideos = JSON.stringify(result.messages).match(/"type":"video"/g) ?? [];
    expect(canonicalVideos).toHaveLength(3);
  }, 30000);

  it('MV04: auto-omits rejected video on HTTP 413 and retries successfully through runSubstrate without diagnostic LLM call', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv04-413-e2e-'));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'rejected.mp4');
    const mp4Bytes = makeMinimalMp4();
    await writeFile(mp4Path, mp4Bytes);

    vi.stubEnv('QWEN4_MV04_413_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push(body);
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { message: 'Request payload too large for video input' } }),
          { status: 413, headers: { 'content-type': 'application/json' } },
        );
      }
      const sse = [
        `data: ${JSON.stringify({
          id: 'c_retry',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Recovered after video omission.' }, finish_reason: null }],
        })}`,
        `data: ${JSON.stringify({
          id: 'c_retry',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        })}`,
        'data: [DONE]',
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    registerCustomProviders([{
      name: 'qwen4-mv04-413',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN4_MV04_413_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxOutputTokens: 256,
    }]);

    const result = await runSubstrate(
      {
        provider: 'qwen4-mv04-413',
        maxIter: 2,
        reasoningMode: 'off',
        context: {
          systemPromptOverride: 'You are a test assistant.',
          inputArtifacts: [
            { kind: 'video', path: mp4Path, mediaType: 'video/mp4', source: 'user-inline' },
          ],
        },
      },
      'Summarize this video.',
    );

    expect(result.success).toBe(true);
    expect(result.lastText).toContain('Recovered after video omission.');
    // Only 2 calls: rejected stream + auto-omitted retry (0 non-streaming diagnostic calls)
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.stream === true)).toBe(true);
    expect(JSON.stringify(requests[0]!.messages)).toContain('"type":"video_url"');
    const retryStr = JSON.stringify(requests[1]!.messages);
    expect(retryStr).not.toContain('"type":"video_url"');
    expect(retryStr).toContain('Request payload too large for video input');
    expect(retryStr).toContain('artifact_open');
    expect(retryStr).toContain('artifact_capture');

    // Canonical transcript keeps original path-referenced KodaXVideoBlock
    expect(result.messages[0]?.content).toEqual([
      { type: 'text', text: 'Summarize this video.' },
      { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
    ]);
  }, 30000);

  it('MV04: strips stale Anthropic nativeHistory after rolling video eviction in runSubstrate (kimi-code/k3)', async () => {
    const dir = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'kodax-mv04-anth-native-')));
    tempDirs.push(dir);
    const clip1 = path.join(dir, 'v1.mp4');
    const clip2 = path.join(dir, 'v2.mp4');
    const clip3 = path.join(dir, 'v3.mp4');
    await writeFile(clip1, Buffer.concat([makeMinimalMp4(), Buffer.from('V1')]));
    await writeFile(clip2, Buffer.concat([makeMinimalMp4(), Buffer.from('V2')]));
    await writeFile(clip3, Buffer.concat([makeMinimalMp4(), Buffer.from('V3')]));

    vi.stubEnv('KIMI_CODE_API_KEY', 'test-only');
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const sse = [
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', content: [], model: 'k3', stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } })}`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Reviewed v3.' } })}`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
        `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } })}`,
        `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
      ].join('\n\n') + '\n\n';
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }));

    // Seed 2 prior video turns with Anthropic nativeHistory containing a stale marker, then send clip3.
    const initialMessages = [
      {
        role: 'user' as const,
        content: [{ type: 'video' as const, path: clip1, mediaType: 'video/mp4' }],
      },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Saw v1.' }],
        nativeHistory: {
          version: 1 as const,
          source: { provider: 'kimi-code', api: 'anthropic-messages' as const, model: 'k3' },
          id: 'nh-v1',
          inputDigest: 'in-v1',
          outputDigest: 'out-v1',
          append: [],
          output: [{ type: 'text', text: 'STALE_NATIVE_V1_MARKER' }],
          requested: { system: 's', tools: 't' },
        },
      },
      {
        role: 'user' as const,
        content: [{ type: 'video' as const, path: clip2, mediaType: 'video/mp4' }],
      },
      {
        role: 'assistant' as const,
        content: [{ type: 'text' as const, text: 'Saw v2.' }],
        nativeHistory: {
          version: 1 as const,
          source: { provider: 'kimi-code', api: 'anthropic-messages' as const, model: 'k3' },
          id: 'nh-v2',
          inputDigest: 'in-v2',
          outputDigest: 'out-v2',
          append: [],
          output: [{ type: 'text', text: 'STALE_NATIVE_V2_MARKER' }],
          requested: { system: 's', tools: 't' },
        },
      },
    ];

    const result = await runSubstrate(
      {
        provider: 'kimi-code',
        model: 'k3',
        maxIter: 1,
        reasoningMode: 'off',
        session: { initialMessages },
        context: {
          systemPromptOverride: 'You are a test assistant.',
          inputArtifacts: [
            { kind: 'video', path: clip3, mediaType: 'video/mp4', source: 'user-inline' },
          ],
        },
      },
      'Compare with v3.',
    );

    expect(result.success).toBe(true);
    expect(requests).toHaveLength(1);
    const wireStr = JSON.stringify(requests[0]!.messages);
    // Oldest 2 evicted, newest 1 sent; stale nativeHistory blocks after earliestModifiedIndex (0) stripped!
    expect((wireStr.match(/"type":"video"/g) ?? [])).toHaveLength(1);
    expect(wireStr).toContain('[Historical video omitted to fit request budget: v1.mp4.');
    expect(wireStr).toContain('[Historical video omitted to fit request budget: v2.mp4.');
    expect(wireStr).not.toContain('STALE_NATIVE_V1_MARKER');
    expect(wireStr).not.toContain('STALE_NATIVE_V2_MARKER');
    // Canonical history retains all 3 videos and untouched nativeHistory
    expect((JSON.stringify(result.messages).match(/"type":"video"/g) ?? [])).toHaveLength(3);
    expect(result.messages[1]?.nativeHistory).toBeDefined();
  }, 30000);
});
