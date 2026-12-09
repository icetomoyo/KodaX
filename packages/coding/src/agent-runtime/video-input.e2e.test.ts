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
});
