import fs from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KodaXMessage, KodaXToolResultVideoItem, KodaXVideoBlock } from '../types.js';
import {
  createCustomProvider,
  getCustomModelCapabilities,
  getCustomProviderVideoCapabilities,
  getProvider,
  registerCustomProviders,
  runWithProviderCredential,
  validateCustomProviderConfig,
  withPreparedImageHistory,
} from '../index.js';
import { createCloudProviderConfig } from '../cloud/provider-config.js';
import { serializeCloudCredential } from '../cloud/credentials.js';
import { resetBuiltinProviderCache } from './registry.js';
import {
  DEFAULT_MAX_VIDEO_BYTES,
  INVALID_VIDEO_PLACEHOLDER,
  MISSING_VIDEO_PLACEHOLDER,
  OVERSIZED_VIDEO_PLACEHOLDER,
  UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER,
  collectVideoBlocks,
  detectVideoMediaType,
  estimateVideoBytes,
  estimateVideoTokens,
  inspectPreparedVideo,
  markPreparedVideosAccepted,
  prepareVideoBlock,
  unacceptedPreparedVideos,
  withPreparedVideoHistory,
} from './video-serialization.js';
import { projectResponsesMessages } from './responses-messages.js';
import { projectGoogleMessages } from './google-messages.js';
import { projectBedrockMessages } from './bedrock-messages.js';
import { projectMistralMessages } from './mistral-messages.js';
import { projectPiMessages } from './pi-messages-history.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsoBmff(majorBrand: string, compatibleBrands: readonly string[] = []): Buffer {
  const boxSize = 16 + compatibleBrands.length * 4;
  const buf = Buffer.alloc(boxSize + 8);
  buf.writeUInt32BE(boxSize, 0);
  buf.write('ftyp', 4, 'ascii');
  buf.write(majorBrand.padEnd(4, ' ').slice(0, 4), 8, 'ascii');
  buf.writeUInt32BE(0, 12);
  compatibleBrands.forEach((brand, index) => {
    buf.write(brand.padEnd(4, ' ').slice(0, 4), 16 + index * 4, 'ascii');
  });
  buf.write('moov', boxSize + 4, 'ascii');
  return buf;
}

function makeEbml(docType: 'webm' | 'matroska'): Buffer {
  const name = Buffer.from(docType, 'ascii');
  const lenByte = 0x80 | name.length;
  return Buffer.concat([
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, lenByte]),
    name,
    Buffer.from([0x42, 0x87, 0x81, 0x02]),
  ]);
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

function makeMpegPs(): Buffer {
  return Buffer.from([0x00, 0x00, 0x01, 0xba, 0x44, 0x00, 0x04, 0x00, 0x04, 0x01, 0x01, 0x89]);
}

function makeMpegSeq(): Buffer {
  return Buffer.from([0x00, 0x00, 0x01, 0xb3, 0x14, 0x00, 0xf0, 0x13]);
}

function makeWmv(): Buffer {
  return Buffer.from([
    0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11,
    0xa6, 0xd9, 0x00, 0xaa, 0x00, 0x62, 0xce, 0x6c,
    0x00, 0x00, 0x00, 0x00,
  ]);
}

afterEach(async () => {
  registerCustomProviders([]);
  resetBuiltinProviderCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('FEATURE_338 MV01: custom provider video configuration & keyless capability queries', () => {
  it('validates videoInput and maxVideoBytes across provider and model descriptors', () => {
    expect(() => validateCustomProviderConfig({
      name: 'qwen4-local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxVideoBytes: 10 * 1024 * 1024,
      models: [
        { id: 'Qwen/Qwen4-35B-A3B', videoInput: true, maxVideoBytes: 8 * 1024 * 1024 },
        { id: 'Qwen/Qwen4-TextOnly', videoInput: false },
      ],
    })).not.toThrow();

    expect(() => validateCustomProviderConfig({
      name: 'bad-responses',
      protocol: 'openai',
      api: 'responses',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      model: 'gpt-x',
      videoInput: true,
    })).toThrow(/responses/i);

    expect(() => validateCustomProviderConfig({
      name: 'bad-responses-model',
      protocol: 'openai',
      api: 'responses',
      baseUrl: 'https://example.test/v1',
      apiKeyEnv: 'KEY',
      model: 'gpt-x',
      models: [{ id: 'gpt-x', videoInput: true }],
    })).toThrow(/responses/i);

    expect(() => validateCustomProviderConfig({
      name: 'bad-mistral',
      protocol: 'mistral',
      baseUrl: 'https://api.mistral.ai/v1',
      apiKeyEnv: 'KEY',
      model: 'mistral-large',
      videoInput: true,
    })).toThrow(/mistral/i);

    expect(() => validateCustomProviderConfig({
      name: 'bad-pi',
      protocol: 'pi-messages',
      baseUrl: 'https://pi.example/v1',
      apiKeyEnv: 'KEY',
      model: 'pi-model',
      videoInput: true,
    })).toThrow(/pi-messages/i);

    expect(() => validateCustomProviderConfig({
      name: 'bad-max-zero',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'KEY',
      model: 'm',
      maxVideoBytes: 0,
    })).toThrow(/maxVideoBytes/i);

    expect(() => validateCustomProviderConfig({
      name: 'bad-max-float',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'KEY',
      model: 'm',
      models: [{ id: 'm', maxVideoBytes: 12.5 }],
    })).toThrow(/maxVideoBytes/i);
  });

  it('exposes effective videoInput and maxVideoBytes via keyless queries and provider methods without treating multimodalSupport:full as videoInput', () => {
    registerCustomProviders([
      {
        name: 'Qwen-Local',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiKeyEnv: 'UNSET_LOCAL_KEY',
        model: 'qwen4-35b-a3b',
        videoInput: true,
        maxVideoBytes: 12 * 1024 * 1024,
        models: [
          { id: 'qwen4-35b-a3b', maxVideoBytes: 7 * 1024 * 1024 },
          { id: 'qwen4-text', videoInput: false },
        ],
      },
      {
        name: 'legacy-full',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8001/v1',
        apiKeyEnv: 'UNSET_LEGACY_KEY',
        model: 'legacy-m',
        capabilityProfile: {
          transport: 'native-api',
          conversationSemantics: 'full-history',
          mcpSupport: 'none',
          multimodalSupport: 'full',
        },
      },
    ]);

    expect(getCustomModelCapabilities('Qwen-Local', 'qwen4-35b-a3b')).toMatchObject({
      videoInput: true,
      maxVideoBytes: 7 * 1024 * 1024,
    });
    expect(getCustomModelCapabilities('Qwen-Local', 'qwen4-text')).toMatchObject({
      videoInput: false,
      maxVideoBytes: 12 * 1024 * 1024,
    });
    expect(getCustomProviderVideoCapabilities('qwen-local', 'qwen4-35b-a3b')).toMatchObject({
      videoInput: true,
      maxVideoBytes: 7 * 1024 * 1024,
      protocol: 'openai',
    });
    expect(getCustomProviderVideoCapabilities('qwen-local', 'unlisted-model')).toMatchObject({
      videoInput: true,
      maxVideoBytes: 12 * 1024 * 1024,
    });
    expect(getCustomProviderVideoCapabilities('legacy-full', 'legacy-m')).toMatchObject({
      videoInput: false,
      maxVideoBytes: DEFAULT_MAX_VIDEO_BYTES,
    });

    const provider = createCustomProvider({
      name: 'Qwen-Local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'UNSET_LOCAL_KEY',
      model: 'qwen4-35b-a3b',
      videoInput: true,
      maxVideoBytes: 12 * 1024 * 1024,
      models: [
        { id: 'qwen4-35b-a3b', maxVideoBytes: 7 * 1024 * 1024 },
        { id: 'qwen4-text', videoInput: false },
      ],
    });
    expect(provider.supportsVideoInput()).toBe(true);
    expect(provider.getMaxVideoBytes()).toBe(7 * 1024 * 1024);
    expect(provider.supportsVideoInput('qwen4-text')).toBe(false);
    expect(provider.getMaxVideoBytes('qwen4-text')).toBe(12 * 1024 * 1024);
    expect(provider.supportsVideoInput('unlisted-model')).toBe(true);
    expect(provider.getMaxVideoBytes('unlisted-model')).toBe(12 * 1024 * 1024);
  });

  it('inherits videoInput and maxVideoBytes through wireModel aliases in getCustomModelCapabilities', () => {
    const config = {
      name: 'wire-alias-video',
      protocol: 'openai' as const,
      baseUrl: 'http://127.0.0.1:8002/v1',
      apiKeyEnv: 'UNSET_WIRE_KEY',
      model: 'video-main',
      models: [
        { id: 'video-main', videoInput: true, maxVideoBytes: 9 * 1024 * 1024 },
        { id: 'video-fast-alias', wireModel: 'video-main' },
      ],
    };
    registerCustomProviders([config]);

    const provider = createCustomProvider(config);
    expect(provider.supportsVideoInput('video-fast-alias')).toBe(true);
    expect(provider.getMaxVideoBytes('video-fast-alias')).toBe(9 * 1024 * 1024);
    expect(getCustomProviderVideoCapabilities('wire-alias-video', 'video-fast-alias')).toMatchObject({
      videoInput: true,
      maxVideoBytes: 9 * 1024 * 1024,
    });
    expect(getCustomModelCapabilities('wire-alias-video', 'video-fast-alias')).toMatchObject({
      videoInput: true,
      maxVideoBytes: 9 * 1024 * 1024,
    });
  });

  it('warns on unexpected statSync errors in estimateVideoBytes without warning on expected ENOENT lookups', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const statSpy = vi.spyOn(fs, 'statSync');

    const missingBlock: KodaXVideoBlock = { type: 'video', path: '/nonexistent/kodax-missing-clip.mp4' };
    statSpy.mockImplementationOnce(() => {
      const err = new Error('ENOENT: no such file') as NodeJS.ErrnoException;
      err.code = 'ENOENT';
      throw err;
    });
    expect(estimateVideoBytes(missingBlock)).toBeUndefined();
    expect(warnSpy).not.toHaveBeenCalled();

    const ioErrorBlock: KodaXVideoBlock = { type: 'video', path: '/broken-mount/kodax-io-clip.mp4' };
    statSpy.mockImplementationOnce(() => {
      const err = new Error('EIO: i/o error') as NodeJS.ErrnoException;
      err.code = 'EIO';
      throw err;
    });
    expect(estimateVideoBytes(ioErrorBlock)).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]?.[0]).toContain('EIO');

    // Transient unexpected errors must not be cached as undefined
    statSpy.mockImplementationOnce(() => ({ isFile: () => true, size: 4096 } as fs.Stats));
    expect(estimateVideoBytes(ioErrorBlock)).toBe(4096);

    statSpy.mockRestore();
    warnSpy.mockRestore();
  });

  it('keeps legacy multimodalSupport:full from enabling videoInput', () => {
    const legacyProvider = createCustomProvider({
      name: 'legacy-full',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8001/v1',
      apiKeyEnv: 'UNSET_LEGACY_KEY',
      model: 'legacy-m',
      capabilityProfile: {
        transport: 'native-api',
        conversationSemantics: 'full-history',
        mcpSupport: 'none',
        multimodalSupport: 'full',
      },
    });
    expect(legacyProvider.supportsVideoInput()).toBe(false);
    expect(legacyProvider.getMaxVideoBytes()).toBe(DEFAULT_MAX_VIDEO_BYTES);
  });
});

describe('FEATURE_338 MV01: video-serialization sniffing, stat-first protection, and run-scoped snapshot', () => {
  it('sniffs valid video containers and rejects image/audio/TypeScript files', () => {
    expect(detectVideoMediaType(makeIsoBmff('isom', ['iso2', 'mp41']))).toBe('video/mp4');
    expect(detectVideoMediaType(makeIsoBmff('qt  '))).toBe('video/quicktime');
    expect(detectVideoMediaType(makeIsoBmff('3gp4'))).toBe('video/3gpp');
    expect(detectVideoMediaType(makeEbml('webm'))).toBe('video/webm');
    expect(detectVideoMediaType(makeEbml('matroska'))).toBe('video/x-matroska');
    expect(detectVideoMediaType(makeAvi())).toBe('video/x-msvideo');
    expect(detectVideoMediaType(makeFlv())).toBe('video/x-flv');
    expect(detectVideoMediaType(makeMpegPs())).toBe('video/mpeg');
    expect(detectVideoMediaType(makeMpegSeq())).toBe('video/mpeg');
    expect(detectVideoMediaType(makeWmv())).toBe('video/x-ms-wmv');

    // Reject ISO-BMFF image & audio brands
    expect(detectVideoMediaType(makeIsoBmff('avif'))).toBeUndefined();
    expect(detectVideoMediaType(makeIsoBmff('heic'))).toBeUndefined();
    expect(detectVideoMediaType(makeIsoBmff('mif1', ['avif']))).toBeUndefined();
    expect(detectVideoMediaType(makeIsoBmff('M4A '))).toBeUndefined();

    // Never misclassify TypeScript source (including leading 'G' = 0x47 sync byte) as MPEG-TS
    const tsBytes = Buffer.from('GlobalThis.export = "not mpeg-ts";\n'.repeat(20), 'utf8');
    expect(tsBytes[0]).toBe(0x47);
    expect(detectVideoMediaType(tsBytes)).toBeUndefined();
  });

  it('stats first to reject missing, empty, non-file, oversized, and invalid containers before full read', async () => {
    const dir = await makeTempDir('kodax-video-ser-');
    const mp4Path = path.join(dir, 'clip.mp4');
    const emptyPath = path.join(dir, 'empty.mp4');
    const fakePath = path.join(dir, 'fake.mp4');
    const tsPath = path.join(dir, 'index.ts');
    const subDir = path.join(dir, 'dir.mp4');

    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);
    await writeFile(emptyPath, Buffer.alloc(0));
    await writeFile(fakePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await writeFile(tsPath, 'GenericType = string;\n', 'utf8');
    await mkdir(subDir);

    const prepared = await prepareVideoBlock({ type: 'video', path: mp4Path, mediaType: 'video/mp4' });
    expect(prepared).toEqual({
      data: mp4Bytes.toString('base64'),
      mediaType: 'video/mp4',
      rawBytes: mp4Bytes.length,
      sha256: createHash('sha256').update(mp4Bytes).digest('hex'),
    });

    expect(await prepareVideoBlock({ type: 'video', path: path.join(dir, 'missing.mp4') }))
      .toEqual({ placeholder: MISSING_VIDEO_PLACEHOLDER });
    expect(await prepareVideoBlock({ type: 'video', path: emptyPath }))
      .toEqual({ placeholder: INVALID_VIDEO_PLACEHOLDER });
    expect(await prepareVideoBlock({ type: 'video', path: subDir }))
      .toEqual({ placeholder: INVALID_VIDEO_PLACEHOLDER });
    expect(await prepareVideoBlock({ type: 'video', path: fakePath, mediaType: 'video/mp4' }))
      .toEqual({ placeholder: INVALID_VIDEO_PLACEHOLDER });
    expect(await prepareVideoBlock({ type: 'video', path: tsPath }))
      .toEqual({ placeholder: INVALID_VIDEO_PLACEHOLDER });

    // Oversized check happens via stat before reading file content or sniffing magic bytes
    const oversized = await prepareVideoBlock({ type: 'video', path: mp4Path }, mp4Bytes.length - 1);
    expect(oversized).toEqual({
      placeholder: OVERSIZED_VIDEO_PLACEHOLDER(mp4Bytes.length, mp4Bytes.length - 1, mp4Path),
    });
    expect('placeholder' in oversized && oversized.placeholder).toContain('artifact_capture');

    const oversizedInvalidPath = path.join(dir, 'big-junk.mp4');
    await writeFile(oversizedInvalidPath, Buffer.alloc(64, 0x58));
    const oversizedJunk = await prepareVideoBlock({ type: 'video', path: oversizedInvalidPath }, 16);
    expect(oversizedJunk).toEqual({
      placeholder: OVERSIZED_VIDEO_PLACEHOLDER(64, 16, oversizedInvalidPath),
    });
  });

  it('snapshots admitted video bytes within withPreparedVideoHistory and withPreparedImageHistory and estimates tokens', async () => {
    const dir = await makeTempDir('kodax-video-snap-');
    const videoPath = path.join(dir, 'demo.webm');
    const original = Buffer.concat([makeEbml('webm'), Buffer.alloc(750_000, 0x01)]);
    const replacement = makeIsoBmff('isom');
    await writeFile(videoPath, original);

    const block: KodaXVideoBlock = { type: 'video', path: videoPath, mediaType: 'video/webm' };
    expect(estimateVideoTokens(block)).toBe(Math.max(1500, Math.ceil(original.length / 375)));
    expect(estimateVideoTokens({ type: 'video', path: path.join(dir, 'nonexistent.webm') })).toBe(4000);

    await withPreparedImageHistory(async () => {
      const first = await prepareVideoBlock(block);
      expect('data' in first).toBe(true);
      if (!('data' in first)) throw new Error('Expected prepared video');
      expect(first.mediaType).toBe('video/webm');
      expect(first.rawBytes).toBe(original.length);
      expect(estimateVideoTokens(block)).toBe(Math.max(1500, Math.ceil(original.length / 375)));

      // Replace and delete file mid-run — snapshot stays stable
      await writeFile(videoPath, replacement);
      await rm(videoPath);
      const second = await prepareVideoBlock(block);
      expect(second).toEqual(first);
    });

    // Standalone withPreparedVideoHistory also snapshots independently
    await writeFile(videoPath, replacement);
    await withPreparedVideoHistory(async () => {
      const first = await prepareVideoBlock(block);
      expect('data' in first && first.mediaType).toBe('video/mp4');
      await rm(videoPath);
      const second = await prepareVideoBlock(block);
      expect(second).toEqual(first);
    });
  });
});

describe('FEATURE_338 MV01: OpenAI-compat video_url wire serialization and fail-closed on other protocols', () => {
  it('sends video_url data URL on OpenAI-compat when videoInput:true and degrades when model disables video', async () => {
    vi.stubEnv('QWEN_LOCAL_KEY', 'offline');
    const dir = await makeTempDir('kodax-video-wire-');
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);

    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'I see the video.' }, finish_reason: 'stop' }],
      });
    }));

    const provider = createCustomProvider({
      name: 'qwen4-local',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'QWEN_LOCAL_KEY',
      model: 'qwen4-35b-a3b',
      videoInput: true,
      models: [
        { id: 'qwen4-35b-a3b', videoInput: true },
        { id: 'qwen4-text', videoInput: false },
      ],
      maxOutputTokens: 128,
    });

    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this clip.' },
          { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
        ],
      },
    ];
    const snapshot = structuredClone(messages);

    await provider.complete(messages, [], 'sys', false, { modelOverride: 'qwen4-35b-a3b' });
    await provider.complete(messages, [], 'sys', false, { modelOverride: 'qwen4-text' });

    expect(messages).toEqual(snapshot);

    const videoWireMessages = payloads[0]!.messages as Array<{ role: string; content: unknown }>;
    expect(videoWireMessages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this clip.' },
        {
          type: 'video_url',
          video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` },
        },
      ],
    });

    const degradedWireMessages = payloads[1]!.messages as Array<{ role: string; content: unknown }>;
    expect(degradedWireMessages[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Describe this clip.' },
        { type: 'text', text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER },
      ],
    });
  });

  it('fails closed with UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER across Responses, Mistral, Pi Messages, and non-video Google/Bedrock', async () => {
    const dir = await makeTempDir('kodax-video-failclosed-');
    const mp4Path = path.join(dir, 'demo.mp4');
    await writeFile(mp4Path, makeIsoBmff('isom'));

    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Check video.' },
          { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
        ],
      },
    ];

    const responsesInput = projectResponsesMessages(
      messages,
      { provider: 'openai', api: 'openai-responses', model: 'gpt-5' },
      () => [],
    );
    expect(JSON.stringify(responsesInput)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(responsesInput)).not.toContain('video_url');

    const googleInput = await projectGoogleMessages(
      messages,
      { provider: 'google', api: 'google-generate-content', model: 'gemini-2.5-pro' },
      true,
      false,
    );
    expect(JSON.stringify(googleInput)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(googleInput)).not.toContain('inlineData');

    const bedrockInput = await projectBedrockMessages(
      messages,
      { provider: 'bedrock', api: 'bedrock-converse', model: 'amazon.nova-pro-v1:0' },
      false,
      true,
      false,
    );
    expect(JSON.stringify(bedrockInput)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);

    const mistralInput = await projectMistralMessages(
      messages,
      { provider: 'mistral', api: 'mistral-chat', model: 'mistral-large' },
      true,
    );
    expect(JSON.stringify(mistralInput)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);

    const piInput = await projectPiMessages(
      messages,
      { provider: 'pi', api: 'pi-messages', model: 'pi-1' },
      true,
    );
    expect(JSON.stringify(piInput)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
  });
});

describe('FEATURE_338 MV02: multi-protocol native video (Anthropic-compat, Google Native, Bedrock Converse) & official Anthropic guard', () => {
  it('rejects videoInput on official Anthropic custom configs and inherits verified built-in baseProvider video capabilities', () => {
    expect(() => validateCustomProviderConfig({
      name: 'claude-base-provider',
      protocol: 'anthropic',
      baseProvider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      model: 'claude-sonnet-5-5',
      videoInput: true,
    })).toThrow(/official Anthropic/i);

    expect(() => validateCustomProviderConfig({
      name: 'claude-direct-url',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      model: 'claude-sonnet-5-5',
      models: [{ id: 'claude-sonnet-5-5', videoInput: true }],
    })).toThrow(/official Anthropic/i);

    expect(() => validateCustomProviderConfig({
      name: 'claude-oauth',
      protocol: 'anthropic',
      oauth: 'anthropic',
      authentication: 'bearer',
      baseUrl: 'https://api.anthropic.com',
      model: 'claude-sonnet-5-5',
      videoInput: true,
    })).toThrow(/official Anthropic/i);

    expect(() => validateCustomProviderConfig({
      name: 'claude-proxy-base-provider',
      protocol: 'anthropic',
      baseProvider: 'anthropic',
      baseUrl: 'https://proxy.example/anthropic',
      apiKeyEnv: 'ANTHROPIC_API_KEY',
      model: 'claude-sonnet-5-5',
      videoInput: true,
    })).toThrow(/official Anthropic/i);

    registerCustomProviders([{
      name: 'kimi-code-alias',
      protocol: 'anthropic',
      baseProvider: 'kimi-code',
      baseUrl: 'https://api.kimi.com/coding',
      apiKeyEnv: 'KIMI_CODE_ALIAS_KEY',
      model: 'k3',
    }]);
    expect(getCustomProviderVideoCapabilities('kimi-code-alias', 'k3')).toMatchObject({
      videoInput: true,
      protocol: 'anthropic',
    });
    expect(getCustomProviderVideoCapabilities('kimi-code-alias', 'k3-256k')).toMatchObject({
      videoInput: false,
      protocol: 'anthropic',
    });
  });

  it('serializes base64 video blocks on verified built-in & custom Anthropic-compat routes, preserves video-only turns, and never sends video to official anthropic', async () => {
    vi.stubEnv('KIMI_CODE_API_KEY', 'offline');
    vi.stubEnv('ZHIPU_CODING_API_KEY', 'offline');
    vi.stubEnv('MINIMAX_CODING_API_KEY', 'offline');
    vi.stubEnv('QWEN_TOKEN_API_KEY', 'offline');
    vi.stubEnv('ANTHROPIC_API_KEY', 'offline');
    vi.stubEnv('ANTHROPIC_CUSTOM_KEY', 'offline');

    const dir = await makeTempDir('kodax-video-anthropic-');
    const mp4Path = path.join(dir, 'clip.mp4');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);

    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
    }));

    const userMessages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Analyze this clip.' },
          { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
        ],
      },
    ];

    // Live-verified built-in Anthropic-compat routes send { type: 'video', source: { type: 'base64', ... } }
    vi.stubEnv('ZAI_CODING_API_KEY', 'offline');
    vi.stubEnv('ZHIPU_API_KEY', 'offline');
    for (const [providerName, modelOverride] of [
      ['kimi-code', 'k3'],
      ['zhipu-coding', 'glm-5.3-flash'],
      ['zai-coding', 'glm-5.3-flash'],
      ['minimax-coding', 'MiniMax-M4'],
      ['qwen-token-plan', 'qwen3.8-flash'],
    ] as const) {
      payloads.length = 0;
      const provider = getProvider(providerName);
      expect(provider.supportsVideoInput(modelOverride)).toBe(true);
      await provider.complete(userMessages, [], 'sys', false, { modelOverride });
      const wireMessages = payloads[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
      expect(wireMessages).toHaveLength(1);
      expect(wireMessages[0]!.content[0]).toMatchObject({
        type: 'text',
        text: 'Analyze this clip.',
        cache_control: { type: 'ephemeral' },
      });
      // Video block must NOT receive cache_control
      expect(wireMessages[0]!.content[1]).toEqual({
        type: 'video',
        source: {
          type: 'base64',
          media_type: 'video/mp4',
          data: mp4Bytes.toString('base64'),
        },
      });
    }

    // Video-only user message must NOT be treated as effectively empty
    payloads.length = 0;
    const customCompat = createCustomProvider({
      name: 'anthropic-compat-video',
      protocol: 'anthropic',
      baseUrl: 'https://anthropic-compat.example/v1',
      apiKeyEnv: 'ANTHROPIC_CUSTOM_KEY',
      model: 'compat-m',
      videoInput: true,
      maxVideoBytes: 1024,
      maxOutputTokens: 128,
    });
    await customCompat.complete(
      [{ role: 'user', content: [{ type: 'video', path: mp4Path, mediaType: 'video/mp4' }] }],
      [],
      'sys',
      false,
    );
    const videoOnlyWire = payloads[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    expect(videoOnlyWire[0]!.content).toEqual([
      {
        type: 'video',
        source: {
          type: 'base64',
          media_type: 'video/mp4',
          data: mp4Bytes.toString('base64'),
        },
      },
    ]);

    // Oversized video degrades to placeholder on supported Anthropic-compat route
    payloads.length = 0;
    const tinyCapCompat = createCustomProvider({
      name: 'anthropic-compat-tiny',
      protocol: 'anthropic',
      baseUrl: 'https://anthropic-compat.example/v1',
      apiKeyEnv: 'ANTHROPIC_CUSTOM_KEY',
      model: 'compat-m',
      videoInput: true,
      maxVideoBytes: mp4Bytes.length - 1,
      maxOutputTokens: 128,
    });
    await tinyCapCompat.complete(userMessages, [], 'sys', false);
    expect(JSON.stringify(payloads[0])).toContain(
      OVERSIZED_VIDEO_PLACEHOLDER(mp4Bytes.length, mp4Bytes.length - 1, mp4Path),
    );
    expect(JSON.stringify(payloads[0])).not.toContain('"type":"video"');

    // Official built-in anthropic MUST stay fail-closed
    payloads.length = 0;
    const officialAnthropic = getProvider('anthropic');
    expect(officialAnthropic.supportsVideoInput('claude-sonnet-5-5')).toBe(false);
    await officialAnthropic.complete(userMessages, [], 'sys', false, { modelOverride: 'claude-sonnet-5-5' });
    expect(JSON.stringify(payloads[0])).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(payloads[0])).not.toContain('"type":"video"');

    // Non-video models on verified providers (e.g. kimi-code/k3-256k, zhipu-coding/glm-5.3) also degrade cleanly
    payloads.length = 0;
    await getProvider('kimi-code').complete(userMessages, [], 'sys', false, { modelOverride: 'k3-256k' });
    expect(JSON.stringify(payloads[0])).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(payloads[0])).not.toContain('"type":"video"');

    // Built-in zhipu/glm-5.3-flash (OpenAI-compat) emits video_url data URL from provider-capabilities.json
    payloads.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }));
    const zhipuProvider = getProvider('zhipu');
    expect(zhipuProvider.supportsVideoInput('glm-5.3-flash')).toBe(true);
    expect(zhipuProvider.supportsVideoInput('glm-5.3')).toBe(false);
    await zhipuProvider.complete(userMessages, [], 'sys', false, { modelOverride: 'glm-5.3-flash' });
    expect(JSON.stringify(payloads[0])).toContain(`data:video/mp4;base64,${mp4Bytes.toString('base64')}`);
  });

  it('serializes Google Native inlineData video blocks and respects per-model overrides and maxVideoBytes', async () => {
    const dir = await makeTempDir('kodax-video-google-');
    const webmPath = path.join(dir, 'clip.webm');
    const webmBytes = makeEbml('webm');
    await writeFile(webmPath, webmBytes);

    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        candidates: [{ content: { role: 'model', parts: [{ text: 'I see the webm.' }] }, finishReason: 'STOP' }],
      });
    }));

    const config = {
      ...createCloudProviderConfig({ service: 'gemini', name: 'gemini-video', model: 'gemini-2.5-pro' }),
      videoInput: true,
      maxVideoBytes: 4096,
      models: [
        { id: 'gemini-2.5-pro', videoInput: true },
        { id: 'gemini-tiny-cap', videoInput: true, maxVideoBytes: webmBytes.length - 1 },
        { id: 'gemini-text-only', videoInput: false },
      ],
    };
    const provider = createCustomProvider(config);
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Summarize this video.' },
          { type: 'video', path: webmPath, mediaType: 'video/webm' },
        ],
      },
    ];

    await runWithProviderCredential(
      config.name,
      serializeCloudCredential(config.name, { type: 'api-key', key: 'google-key' }),
      async () => {
        await provider.complete(messages, [], 'sys', undefined, { modelOverride: 'gemini-2.5-pro' });
        await provider.complete(messages, [], 'sys', undefined, { modelOverride: 'gemini-tiny-cap' });
        await provider.complete(messages, [], 'sys', undefined, { modelOverride: 'gemini-text-only' });
      },
    );

    expect(payloads[0]!.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'Summarize this video.' },
          { inlineData: { mimeType: 'video/webm', data: webmBytes.toString('base64') } },
        ],
      },
    ]);
    expect(payloads[1]!.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'Summarize this video.' },
          { text: OVERSIZED_VIDEO_PLACEHOLDER(webmBytes.length, webmBytes.length - 1, webmPath) },
        ],
      },
    ]);
    expect(payloads[2]!.contents).toEqual([
      {
        role: 'user',
        parts: [
          { text: 'Summarize this video.' },
          { text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER },
        ],
      },
    ]);
  });

  it('serializes Bedrock Converse video blocks for supported formats and falls back cleanly for unsupported AVI format', async () => {
    const dir = await makeTempDir('kodax-video-bedrock-');
    const mp4Path = path.join(dir, 'clip.mp4');
    const movPath = path.join(dir, 'clip.mov');
    const threeGpPath = path.join(dir, 'clip.3gp');
    const mkvPath = path.join(dir, 'clip.mkv');
    const aviPath = path.join(dir, 'clip.avi');

    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    const movBytes = makeIsoBmff('qt  ');
    const threeGpBytes = makeIsoBmff('3gp4');
    const mkvBytes = makeEbml('matroska');
    const aviBytes = makeAvi();

    await writeFile(mp4Path, mp4Bytes);
    await writeFile(movPath, movBytes);
    await writeFile(threeGpPath, threeGpBytes);
    await writeFile(mkvPath, mkvBytes);
    await writeFile(aviPath, aviBytes);

    // Direct projection covers Bedrock format mapping & unsupported AVI fallback
    const projected = await projectBedrockMessages(
      [
        {
          role: 'user',
          content: [
            { type: 'video', path: mp4Path },
            { type: 'video', path: movPath },
            { type: 'video', path: threeGpPath },
            { type: 'video', path: mkvPath },
            { type: 'video', path: aviPath },
          ],
        },
      ],
      { provider: 'bedrock', api: 'bedrock-converse', model: 'amazon.nova-pro-v1:0' },
      false,
      true,
      true,
    );
    expect(projected).toEqual([
      {
        role: 'user',
        content: [
          { video: { format: 'mp4', source: { bytes: mp4Bytes } } },
          { video: { format: 'mov', source: { bytes: movBytes } } },
          { video: { format: 'three_gp', source: { bytes: threeGpBytes } } },
          { video: { format: 'mkv', source: { bytes: mkvBytes } } },
          { text: expect.stringContaining('video/x-msvideo') },
        ],
      },
    ]);

    // End-to-end Bedrock provider wire test via Converse HTTP payload
    const payloads: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      payloads.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        output: { message: { role: 'assistant', content: [{ text: 'I see the Bedrock video.' }] } },
        stopReason: 'end_turn',
      });
    }));

    const config = {
      ...createCloudProviderConfig({
        service: 'bedrock',
        name: 'bedrock-video',
        model: 'amazon.nova-pro-v1:0',
        region: 'us-east-1',
      }),
      videoInput: true,
      models: [
        { id: 'amazon.nova-pro-v1:0', videoInput: true },
        { id: 'anthropic.claude-sonnet', videoInput: false },
      ],
    };
    const provider = createCustomProvider(config);
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Inspect clip.' },
          { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
        ],
      },
    ];

    await runWithProviderCredential(
      config.name,
      serializeCloudCredential(config.name, { type: 'bearer', token: 'bedrock-token' }),
      async () => {
        await provider.complete(messages, [], 'sys', undefined, { modelOverride: 'amazon.nova-pro-v1:0' });
        await provider.complete(messages, [], 'sys', undefined, { modelOverride: 'anthropic.claude-sonnet' });
      },
    );

    expect(payloads[0]!.messages).toEqual([
      {
        role: 'user',
        content: [
          { text: 'Inspect clip.' },
          { video: { format: 'mp4', source: { bytes: mp4Bytes.toString('base64') } } },
        ],
      },
    ]);
    expect(payloads[1]!.messages).toEqual([
      {
        role: 'user',
        content: [
          { text: 'Inspect clip.' },
          { text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER },
        ],
      },
    ]);
  });

  it('degrades shared video history cleanly when switching mid-session to non-video providers (anthropic, openai, deepseek, responses, mistral, pi-messages)', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'offline');
    vi.stubEnv('OPENAI_API_KEY', 'offline');
    vi.stubEnv('DEEPSEEK_API_KEY', 'offline');

    const dir = await makeTempDir('kodax-video-switch-');
    const mp4Path = path.join(dir, 'history.mp4');
    await writeFile(mp4Path, makeIsoBmff('isom', ['mp41']));

    const history: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'First turn with video.' },
          { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Saw it.' }] },
      { role: 'user', content: 'Follow-up after model switch.' },
    ];
    const snapshot = structuredClone(history);

    const seenBodies: Record<string, string> = {};
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      const target = String(url);
      const body = String(init?.body);
      if (target.includes('api.anthropic.com')) {
        seenBodies.anthropic = body;
        return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
      }
      if (target.includes('api.deepseek.com')) {
        seenBodies.deepseek = body;
        return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
      }
      seenBodies.openai = body;
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }));

    await getProvider('anthropic').complete(history, [], 'sys', false);
    await getProvider('openai').complete(history, [], 'sys', false);
    await getProvider('deepseek').complete(history, [], 'sys', false);

    for (const providerName of ['anthropic', 'openai', 'deepseek'] as const) {
      expect(seenBodies[providerName]).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
      expect(seenBodies[providerName]).not.toContain('"type":"video"');
      expect(seenBodies[providerName]).not.toContain('video_url');
    }

    expect(JSON.stringify(projectResponsesMessages(
      history,
      { provider: 'openai', api: 'openai-responses', model: 'gpt-5' },
      () => [],
    ))).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(await projectMistralMessages(
      history,
      { provider: 'mistral', api: 'mistral-chat', model: 'mistral-large' },
      true,
    ))).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(await projectPiMessages(
      history,
      { provider: 'pi', api: 'pi-messages', model: 'pi-1' },
      true,
    ))).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);

    // Canonical history is never mutated during cross-model downgrade
    expect(history).toEqual(snapshot);
  });
});

describe('FEATURE_338 MV03: tool-result video hoisting across all protocols', () => {
  it('collects and caches both top-level KodaXVideoBlock and tool_result KodaXToolResultVideoItem', async () => {
    const dir = await makeTempDir('kodax-mv03-collect-');
    const mp4A = path.join(dir, 'a.mp4');
    const mp4B = path.join(dir, 'b.mp4');
    await writeFile(mp4A, makeIsoBmff('isom', ['mp41']));
    await writeFile(mp4B, makeIsoBmff('isom', ['mp41']));

    const topBlock: KodaXVideoBlock = { type: 'video', path: mp4A, mediaType: 'video/mp4' };
    const toolItem: KodaXToolResultVideoItem = { type: 'video', path: mp4B, mediaType: 'video/mp4' };
    const messages: KodaXMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'check' }, topBlock] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: { path: mp4B } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'c1',
          content: [{ type: 'text', text: 'Video read successfully: b.mp4 (28 B)' }, toolItem],
        }],
      },
    ];

    expect(collectVideoBlocks(messages)).toEqual([topBlock, toolItem]);

    await withPreparedVideoHistory(async () => {
      const first = await prepareVideoBlock(toolItem);
      expect('data' in first).toBe(true);
      await rm(mp4B, { force: true });
      const second = await prepareVideoBlock(toolItem);
      expect(second).toEqual(first);
    });
  });

  it('hoists tool_result videos in OpenAI-compat into trailing user message and degrades unsupported/failed cleanly', async () => {
    vi.stubEnv('LOCAL_VIDEO_KEY', 'offline');
    const dir = await makeTempDir('kodax-mv03-openai-');
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);

    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'analyzed' }, finish_reason: 'stop' }],
      });
    }));

    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect demo.mp4' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_v1', name: 'read', input: { path: mp4Path } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call_v1',
          content: [
            { type: 'text', text: 'Video read successfully: demo.mp4 (28 B)' },
            { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
          ],
        }],
      },
    ];

    const videoProvider = createCustomProvider({
      name: 'mv03-openai-video',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    });
    await videoProvider.complete(messages, [], 'sys', false);

    const wireMessages = bodies[0]!.messages as Array<{ role: string; content: unknown; tool_call_id?: string }>;
    const toolMsg = wireMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_v1');
    expect(typeof toolMsg?.content).toBe('string');
    expect(toolMsg?.content).toContain('Video read successfully: demo.mp4');
    expect(toolMsg?.content).toContain('[Videos from this tool result follow in a user message.]');
    expect(String(toolMsg?.content)).not.toContain('video_url');

    const toolIdx = wireMessages.indexOf(toolMsg!);
    const hoistedUser = wireMessages[toolIdx + 1];
    expect(hoistedUser).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Videos from tool result call_v1:' },
        { type: 'video_url', video_url: { url: `data:video/mp4;base64,${mp4Bytes.toString('base64')}` } },
      ],
    });

    // Non-video OpenAI-compat model emits placeholder inside tool message and does NOT hoist user message
    const textOnlyProvider = createCustomProvider({
      name: 'mv03-openai-text',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'text-only',
      videoInput: false,
    });
    await textOnlyProvider.complete(messages, [], 'sys', false);
    const textOnlyWire = bodies[1]!.messages as Array<{ role: string; content: unknown; tool_call_id?: string }>;
    const textOnlyTool = textOnlyWire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_v1');
    expect(String(textOnlyTool?.content)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(textOnlyWire)).not.toContain('video_url');
    expect(textOnlyWire.indexOf(textOnlyTool!)).toBe(textOnlyWire.length - 1);

    // Oversized video emits placeholder inside tool message and does NOT hoist user message
    const tinyCapProvider = createCustomProvider({
      name: 'mv03-openai-tiny',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
      maxVideoBytes: 8,
    });
    await tinyCapProvider.complete(messages, [], 'sys', false);
    const tinyWire = bodies[2]!.messages as Array<{ role: string; content: unknown; tool_call_id?: string }>;
    const tinyTool = tinyWire.find((m) => m.role === 'tool' && m.tool_call_id === 'call_v1');
    expect(String(tinyTool?.content)).toContain(OVERSIZED_VIDEO_PLACEHOLDER(mp4Bytes.length, 8, mp4Path));
    expect(JSON.stringify(tinyWire)).not.toContain('video_url');
    expect(tinyWire.indexOf(tinyTool!)).toBe(tinyWire.length - 1);
  });

  it('hoists tool_result videos in Anthropic-compat into same user message after all tool_result blocks, keeping cache_control off video and official anthropic fail-closed', async () => {
    vi.stubEnv('KIMI_CODE_API_KEY', 'offline');
    vi.stubEnv('ANTHROPIC_API_KEY', 'offline');
    const dir = await makeTempDir('kodax-mv03-anthropic-');
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);

    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ content: [{ type: 'text', text: 'analyzed' }], stop_reason: 'end_turn' });
    }));

    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Read demo.mp4 and note.txt' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu_v1', name: 'read', input: { path: mp4Path } },
          { type: 'tool_use', id: 'tu_t2', name: 'read', input: { path: 'note.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'tu_v1',
            content: [
              { type: 'text', text: 'Video read successfully: demo.mp4 (28 B)' },
              { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
            ],
          },
          {
            type: 'tool_result',
            tool_use_id: 'tu_t2',
            content: 'hello note',
          },
        ],
      },
    ];

    // Verified built-in Anthropic-compat video route (kimi-code/k3)
    await getProvider('kimi-code').complete(messages, [], 'sys', false, { modelOverride: 'k3' });
    const kimiWire = bodies[0]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    // Strict alternation preserved: user -> assistant -> user (3 messages total)
    expect(kimiWire.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const resultTurn = kimiWire[2]!.content;
    // All tool_result blocks come FIRST, hoisted video block follows in section 2b of the SAME user message
    expect(resultTurn.map((b) => b.type)).toEqual(['tool_result', 'tool_result', 'video']);
    const firstResult = resultTurn[0] as { type: string; tool_use_id: string; content: Array<Record<string, unknown>> };
    expect(firstResult.tool_use_id).toBe('tu_v1');
    expect(firstResult.content.some((c) => c.type === 'video')).toBe(false);
    expect(firstResult.content.map((c) => c.text).join('\n')).toContain('Video read successfully: demo.mp4');
    // Hoisted video block matches Anthropic-compat base64 wire format and has no cache_control
    const hoistedVideo = resultTurn[2]!;
    expect(hoistedVideo).toEqual({
      type: 'video',
      source: {
        type: 'base64',
        media_type: 'video/mp4',
        data: mp4Bytes.toString('base64'),
      },
    });
    expect(hoistedVideo.cache_control).toBeUndefined();
    // cache_control lands on the last non-video block (the second tool_result)
    expect(resultTurn[1]!.cache_control).toEqual({ type: 'ephemeral' });

    // Official anthropic stays fail-closed (text placeholder inside tool_result, NO hoisted video block)
    await getProvider('anthropic').complete(messages, [], 'sys', false);
    const claudeWire = bodies[1]!.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const claudeResultTurn = claudeWire[2]!.content;
    expect(claudeResultTurn.map((b) => b.type)).toEqual(['tool_result', 'tool_result']);
    expect(JSON.stringify(claudeResultTurn[0])).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
    expect(JSON.stringify(claudeWire)).not.toContain('"type":"video"');
  });

  it('hoists tool_result videos in Google Native as sibling inlineData parts in the same user turn', async () => {
    const dir = await makeTempDir('kodax-mv03-google-');
    const mp4Path = path.join(dir, 'demo.mp4');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);

    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect demo.mp4' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'read', input: { path: mp4Path } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'g1',
          content: [
            { type: 'text', text: 'Video read successfully: demo.mp4 (28 B)' },
            { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
          ],
        }],
      },
    ];
    const source = { provider: 'gemini', api: 'google-generate-content' as const, model: 'gemini-2.5-pro' };

    const enabled = await projectGoogleMessages(messages, source, true, true);
    expect(enabled.map((t) => t.role)).toEqual(['user', 'model', 'user']);
    expect(enabled[2]!.parts).toEqual([
      { functionResponse: { name: 'read', response: { output: 'Video read successfully: demo.mp4 (28 B)' } } },
      { inlineData: { mimeType: 'video/mp4', data: mp4Bytes.toString('base64') } },
    ]);

    const disabled = await projectGoogleMessages(messages, source, true, false);
    expect(disabled[2]!.parts).toEqual([
      {
        functionResponse: {
          name: 'read',
          response: { output: `Video read successfully: demo.mp4 (28 B)\n${UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER}` },
        },
      },
    ]);
  });

  it('hoists tool_result videos in Bedrock Converse after all toolResult blocks on the same user message', async () => {
    const dir = await makeTempDir('kodax-mv03-bedrock-');
    const mp4Path = path.join(dir, 'demo.mp4');
    const aviPath = path.join(dir, 'clip.avi');
    const mp4Bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(mp4Path, mp4Bytes);
    await writeFile(aviPath, makeAvi());

    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect demo.mp4 and note.txt' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'b1', name: 'read', input: { path: mp4Path } },
          { type: 'tool_use', id: 'b2', name: 'read', input: { path: 'note.txt' } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'b1',
            content: [
              { type: 'text', text: 'Video read successfully: demo.mp4 (28 B)' },
              { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
            ],
          },
          { type: 'tool_result', tool_use_id: 'b2', content: 'note text' },
        ],
      },
    ];
    const source = { provider: 'bedrock', api: 'bedrock-converse' as const, model: 'amazon.nova-pro-v1:0' };

    const enabled = await projectBedrockMessages(messages, source, false, true, true);
    expect(enabled.map((m) => m.role)).toEqual(['user', 'assistant', 'user']);
    const userContent = enabled[2]!.content!;
    expect(userContent).toHaveLength(3);
    expect('toolResult' in userContent[0]!).toBe(true);
    expect('toolResult' in userContent[1]!).toBe(true);
    // toolResult.content NEVER contains nested video block
    expect(JSON.stringify(userContent[0])).not.toContain('"video"');
    expect(userContent[2]).toEqual({
      video: { format: 'mp4', source: { bytes: mp4Bytes } },
    });

    // Unsupported Bedrock video format (AVI) degrades to text inside toolResult without hoisting
    const aviMessages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect clip.avi' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'b3', name: 'read', input: { path: aviPath } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'b3',
          content: [
            { type: 'text', text: 'Video read successfully: clip.avi (24 B)' },
            { type: 'video', path: aviPath, mediaType: 'video/x-msvideo' },
          ],
        }],
      },
    ];
    const aviProjected = await projectBedrockMessages(aviMessages, source, false, true, true);
    expect(aviProjected[2]!.content).toHaveLength(1);
    const aviToolResult = (aviProjected[2]!.content![0] as { toolResult?: { content?: Array<{ text?: string }> } }).toolResult;
    expect(aviToolResult?.content?.map((c) => c.text).join('\n')).toContain('Bedrock Converse does not support "video/x-msvideo"');
    expect(JSON.stringify(aviProjected)).not.toContain('"video":');
  });

  it('drops hoisted tool_result videos when the owning tool_result is orphaned in OpenAI-compat and Anthropic-compat', async () => {
    vi.stubEnv('LOCAL_VIDEO_KEY', 'offline');
    vi.stubEnv('KIMI_CODE_API_KEY', 'offline');
    const dir = await makeTempDir('kodax-mv03-orphan-');
    const mp4Path = path.join(dir, 'orphan.mp4');
    await writeFile(mp4Path, makeIsoBmff('isom', ['mp41']));

    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (String(url).includes('kimi')) {
        return Response.json({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' });
      }
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      });
    }));

    const orphanMessages: KodaXMessage[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'text', text: 'no tool calls here' }] },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'ghost_call',
            content: [
              { type: 'text', text: 'Video read successfully: orphan.mp4 (28 B)' },
              { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
            ],
          },
          { type: 'text', text: 'continue' },
        ],
      },
    ];

    const openaiVideo = createCustomProvider({
      name: 'mv03-orphan-openai',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8000/v1',
      apiKeyEnv: 'LOCAL_VIDEO_KEY',
      model: 'Qwen/Qwen4-35B-A3B',
      videoInput: true,
    });
    await openaiVideo.complete(orphanMessages, [], 'sys', false);
    expect(JSON.stringify(bodies[0])).not.toContain('video_url');

    await getProvider('kimi-code').complete(orphanMessages, [], 'sys', false, { modelOverride: 'k3' });
    expect(JSON.stringify(bodies[1])).not.toContain('"type":"video"');
  });

  it('degrades tool_result video items cleanly on Responses, Mistral, and Pi Messages', async () => {
    const dir = await makeTempDir('kodax-mv03-degrade-');
    const mp4Path = path.join(dir, 'demo.mp4');
    await writeFile(mp4Path, makeIsoBmff('isom', ['mp41']));

    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Inspect demo.mp4' },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call12345', name: 'read', input: { path: mp4Path } }] },
      {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'call12345',
          content: [
            { type: 'text', text: 'Video read successfully: demo.mp4 (28 B)' },
            { type: 'video', path: mp4Path, mediaType: 'video/mp4' },
          ],
        }],
      },
    ];

    const responsesWire = projectResponsesMessages(
      messages,
      { provider: 'openai', api: 'openai-responses', model: 'gpt-5' },
      () => [],
    );
    expect(JSON.stringify(responsesWire)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);

    const mistralWire = await projectMistralMessages(
      messages,
      { provider: 'mistral', api: 'mistral-chat', model: 'mistral-large' },
      true,
    );
    expect(JSON.stringify(mistralWire)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);

    const piWire = await projectPiMessages(
      messages,
      { provider: 'pi', api: 'pi-messages', model: 'pi-1' },
      true,
    );
    expect(JSON.stringify(piWire)).toContain(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
  });
});

describe('FEATURE_338 MV04: video byte estimation, acceptedVideos tracking, and inspectPreparedVideo', () => {
  it('tracks accepted vs unaccepted prepared videos per provider/model target', async () => {
    const dir = await makeTempDir('kodax-mv04-accepted-');
    const clip1Path = path.join(dir, 'clip1.mp4');
    const clip2Path = path.join(dir, 'clip2.mp4');
    await writeFile(clip1Path, Buffer.concat([makeIsoBmff('isom', ['mp41']), Buffer.from('ONE')]));
    await writeFile(clip2Path, Buffer.concat([makeIsoBmff('isom', ['mp41']), Buffer.from('TWO')]));

    const block1: KodaXVideoBlock = { type: 'video', path: clip1Path, mediaType: 'video/mp4' };
    const block2: KodaXToolResultVideoItem = { type: 'video', path: clip2Path, mediaType: 'video/mp4' };
    const messages: KodaXMessage[] = [
      { role: 'user', content: [block1] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't2', content: [block2] }] },
    ];

    const targetA = 'mv04-provider\0model-a';
    const targetB = 'mv04-provider\0model-b';

    await withPreparedVideoHistory(async () => {
      await prepareVideoBlock(block1);
      await prepareVideoBlock(block2);

      expect(unacceptedPreparedVideos(messages, targetA)).toEqual([block1, block2]);

      markPreparedVideosAccepted([messages[0]!], targetA);
      expect(unacceptedPreparedVideos(messages, targetA)).toEqual([block2]);
      // Different model target still sees both as unaccepted
      expect(unacceptedPreparedVideos(messages, targetB)).toEqual([block1, block2]);
    });
  });

  it('estimates raw bytes via cached statSync before preparation and prefers prepared rawBytes afterwards', async () => {
    const dir = await makeTempDir('kodax-mv04-bytes-');
    const mp4Path = path.join(dir, 'sample.mp4');
    const payload = Buffer.concat([makeIsoBmff('isom', ['mp41']), Buffer.alloc(600_000)]);
    await writeFile(mp4Path, payload);

    const block: KodaXVideoBlock = { type: 'video', path: mp4Path, mediaType: 'video/mp4' };
    expect(estimateVideoBytes(block)).toBe(payload.length);
    expect(estimateVideoTokens(block)).toBe(Math.max(1500, Math.ceil(payload.length / 375)));

    const missing: KodaXVideoBlock = { type: 'video', path: path.join(dir, 'missing.mp4'), mediaType: 'video/mp4' };
    expect(estimateVideoBytes(missing)).toBeUndefined();
    expect(estimateVideoTokens(missing)).toBe(4000);
  });

  it('inspectPreparedVideo returns diagnostic hash for valid video and placeholder for invalid/missing video without throwing', async () => {
    const dir = await makeTempDir('kodax-mv04-inspect-');
    const validPath = path.join(dir, 'ok.mp4');
    const badPath = path.join(dir, 'bad.mp4');
    const bytes = makeIsoBmff('isom', ['mp41']);
    await writeFile(validPath, bytes);
    await writeFile(badPath, Buffer.from('not a video container'));

    await withPreparedVideoHistory(async () => {
      const validDiag = await inspectPreparedVideo({ type: 'video', path: validPath, mediaType: 'video/mp4' });
      expect(validDiag).toEqual({
        dataHash: createHash('sha256').update(bytes).digest('hex'),
        mediaType: 'video/mp4',
        rawBytes: bytes.length,
      });

      const badDiag = await inspectPreparedVideo({ type: 'video', path: badPath, mediaType: 'video/mp4' });
      expect(badDiag).toEqual({ placeholder: INVALID_VIDEO_PLACEHOLDER });

      const missingDiag = await inspectPreparedVideo({ type: 'video', path: path.join(dir, 'gone.mp4'), mediaType: 'video/mp4' });
      expect(missingDiag).toEqual({ placeholder: MISSING_VIDEO_PLACEHOLDER });
    });
  });
});
