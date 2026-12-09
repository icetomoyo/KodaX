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
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv03-e2e-'));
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
          workingDir: dir,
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
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-mv03-anth-e2e-'));
    tempDirs.push(dir);
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeMinimalMp4();
    await writeFile(mp4Path, mp4Bytes);

    vi.stubEnv('KIMI_API_KEY', 'test-only');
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
          workingDir: dir,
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
});
