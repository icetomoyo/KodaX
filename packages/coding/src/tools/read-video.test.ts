import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerCustomProviders } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext } from '../types.js';
import { toolRead } from './read.js';

function makeMp4(): Buffer {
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

function makeWebm(): Buffer {
  const name = Buffer.from('webm', 'ascii');
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x80 | name.length]),
    name,
    Buffer.from([0x42, 0x87, 0x81, 0x02]),
  ]);
}

function makeMov(): Buffer {
  const buf = Buffer.alloc(28);
  buf.writeUInt32BE(20, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('qt  ', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('qt  ', 16, 'ascii');
  buf.writeUInt32BE(8, 20);
  buf.write('moov', 24, 'ascii');
  return buf;
}

function makeAvi(): Buffer {
  const buf = Buffer.alloc(24);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(16, 4);
  buf.write('AVI ', 8, 'ascii');
  buf.write('LIST', 12, 'ascii');
  return buf;
}

function makeFlv(): Buffer {
  return Buffer.from([0x46, 0x4c, 0x56, 0x01, 0x05, 0x00, 0x00, 0x00, 0x09, 0x00, 0x00, 0x00, 0x00]);
}

function makeMpeg(): Buffer {
  return Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x01, 0x89]);
}

function makeWmv(): Buffer {
  return Buffer.from([
    0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
    0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    0x00, 0x00, 0x00, 0x00,
  ]);
}

function make3gp(): Buffer {
  const buf = Buffer.alloc(28);
  buf.writeUInt32BE(20, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write('3gp5', 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  buf.write('isom', 16, 'ascii');
  buf.writeUInt32BE(8, 20);
  buf.write('moov', 24, 'ascii');
  return buf;
}

describe('FEATURE_338 MV03: toolRead video branch', () => {
  let tempDir: string;
  let baseCtx: KodaXToolExecutionContext;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-read-video-'));
    baseCtx = {
      backups: new Map(),
      gitRoot: tempDir,
      executionCwd: tempDir,
    };
  });

  afterEach(async () => {
    registerCustomProviders([]);
    vi.restoreAllMocks();
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('returns structured text + KodaXToolResultVideoItem for all allowlisted video formats on a video-capable route', async () => {
    registerCustomProviders([{
      name: 'local-video-model',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    }]);

    const cases: Array<[string, Buffer, string]> = [
      ['demo.mp4', makeMp4(), 'video/mp4'],
      ['demo.webm', makeWebm(), 'video/webm'],
      ['demo.mov', makeMov(), 'video/quicktime'],
      ['demo.avi', makeAvi(), 'video/x-msvideo'],
      ['demo.flv', makeFlv(), 'video/x-flv'],
      ['demo.mpeg', makeMpeg(), 'video/mpeg'],
      ['demo.mpg', makeMpeg(), 'video/mpeg'],
      ['demo.wmv', makeWmv(), 'video/x-ms-wmv'],
      ['demo.3gp', make3gp(), 'video/3gpp'],
      ['demo.3gpp', make3gp(), 'video/3gpp'],
    ];

    const readFileSpy = vi.spyOn(fs, 'readFile');
    for (const [name, bytes, expectedMime] of cases) {
      const filePath = path.join(tempDir, name);
      await fs.writeFile(filePath, bytes);
      const result = await toolRead({ path: filePath }, {
        ...baseCtx,
        visualModelSelection: () => ({ provider: 'local-video-model', model: 'Qwen/Qwen4-35B-A3B' }),
      });

      expect(Array.isArray(result)).toBe(true);
      const items = result as Array<{ type: string; text?: string; path?: string; mediaType?: string }>;
      expect(items).toHaveLength(2);
      expect(items[0]).toMatchObject({ type: 'text' });
      expect(items[0]!.text).toContain(`Video read successfully: ${name}`);
      expect(items[1]).toEqual({
        type: 'video',
        path: filePath,
        mediaType: expectedMime,
      });
    }
    // toolRead only reads the 4 KiB header via open()+read(), never full-file readFile()
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('rejects video reads on non-video models with clear artifact_open/artifact_capture guidance', async () => {
    const filePath = path.join(tempDir, 'clip.mp4');
    await fs.writeFile(filePath, makeMp4());

    for (const selection of [
      { provider: 'deepseek', model: 'deepseek-v4-pro' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      { provider: 'openai', model: 'gpt-5' },
    ]) {
      const result = await toolRead({ path: filePath }, {
        ...baseCtx,
        visualModelSelection: () => selection,
      });
      expect(typeof result).toBe('string');
      expect(result).toContain('[Tool Error]');
      expect(result).toContain('does not support native video input');
      expect(result).toContain('artifact_open');
      expect(result).toContain('artifact_capture');
    }
  });

  it('rejects empty and oversized videos BEFORE reading file bytes and guides frame sampling', async () => {
    registerCustomProviders([{
      name: 'small-video-cap',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxVideoBytes: 1024,
    }]);

    const emptyPath = path.join(tempDir, 'empty.mp4');
    await fs.writeFile(emptyPath, Buffer.alloc(0));
    const hugePath = path.join(tempDir, 'huge.mp4');
    await fs.writeFile(hugePath, Buffer.concat([makeMp4(), Buffer.alloc(2048)]));

    const openSpy = vi.spyOn(fs, 'open');
    const readFileSpy = vi.spyOn(fs, 'readFile');

    const emptyResult = await toolRead({ path: emptyPath }, {
      ...baseCtx,
      visualModelSelection: () => ({ provider: 'small-video-cap', model: 'Qwen/Qwen4-35B-A3B' }),
    });
    expect(typeof emptyResult).toBe('string');
    expect(emptyResult).toContain('[Tool Error]');
    expect(emptyResult).toContain('empty');

    const hugeResult = await toolRead({ path: hugePath }, {
      ...baseCtx,
      visualModelSelection: () => ({ provider: 'small-video-cap', model: 'Qwen/Qwen4-35B-A3B' }),
    });
    expect(typeof hugeResult).toBe('string');
    expect(hugeResult).toContain('[Tool Error]');
    expect(hugeResult).toContain('artifact_open');
    expect(hugeResult).toContain('artifact_capture');

    // Neither empty nor oversized video should open or read the file contents
    expect(openSpy).not.toHaveBeenCalled();
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('rejects spoofed .mp4 containing plain text via 4 KiB header magic-byte sniffing', async () => {
    registerCustomProviders([{
      name: 'local-video-model',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    }]);

    const spoofPath = path.join(tempDir, 'spoofed.mp4');
    await fs.writeFile(spoofPath, 'this is actually plain text pretending to be mp4');

    const readFileSpy = vi.spyOn(fs, 'readFile');
    const result = await toolRead({ path: spoofPath }, {
      ...baseCtx,
      visualModelSelection: () => ({ provider: 'local-video-model', model: 'Qwen/Qwen4-35B-A3B' }),
    });
    expect(typeof result).toBe('string');
    expect(result).toContain('[Tool Error]');
    expect(result).toContain('valid supported video container');
    expect(readFileSpy).not.toHaveBeenCalled();
  });

  it('continues reading .ts, .mts, and .cts files as normal TypeScript source code (never video)', async () => {
    registerCustomProviders([{
      name: 'local-video-model',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    }]);

    for (const ext of ['.ts', '.mts', '.cts']) {
      const tsPath = path.join(tempDir, `Guard${ext}`);
      // Starts with 'G' (0x47 — MPEG-TS sync byte) to ensure zero misclassification
      await fs.writeFile(tsPath, 'Globe = 42;\nexport const ok = true;\n');
      const result = await toolRead({ path: tsPath }, {
        ...baseCtx,
        visualModelSelection: () => ({ provider: 'local-video-model', model: 'Qwen/Qwen4-35B-A3B' }),
      });
      expect(typeof result).toBe('string');
      expect(result).toContain('Globe = 42;');
      expect(result).toContain('export const ok = true;');
    }
  });

  it('respects existing read-path security guards before inspecting video files', async () => {
    registerCustomProviders([{
      name: 'local-video-model',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    }]);

    const secretDir = path.join(tempDir, 'secret');
    await fs.mkdir(secretDir, { recursive: true });
    const secretMp4 = path.join(secretDir, 'private.mp4');
    await fs.writeFile(secretMp4, makeMp4());

    const result = await toolRead({ path: secretMp4 }, {
      ...baseCtx,
      visualModelSelection: () => ({ provider: 'local-video-model', model: 'Qwen/Qwen4-35B-A3B' }),
      assertReadablePath: () => {
        throw new Error('denied by read policy');
      },
    });

    expect(result).toBe('[Tool Error] File is unavailable under the active read policy.');
  });
});
