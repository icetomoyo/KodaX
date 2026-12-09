import { afterEach, describe, expect, it } from 'vitest';

import { registerCustomProviders } from '@kodax-ai/llm';

import type { KodaXInputArtifact } from './types.js';
import {
  KodaXMediaError,
  validateInputArtifactsForModel,
} from './index.js';

// Runtime input can carry media types outside the declared unions, and
// validation must reject them, so this fixture is cast once on purpose.
function undeclaredMediaTypeArtifact(kind: 'image' | 'video', path: string, mediaType: string): KodaXInputArtifact {
  return { kind, path, mediaType } as KodaXInputArtifact;
}

const ARK_CODING_IMAGE_MODELS = [
  'doubao-seed-2.0-code',
  'doubao-seed-2.0-pro',
  'kimi-k2.7-code',
  'kimi-k2.6',
  'MiniMax-M3',
] as const;

describe('validateInputArtifactsForModel', () => {
  it('accepts supported image artifacts', () => {
    const artifacts: KodaXInputArtifact[] = [
      {
        kind: 'image',
        path: '/tmp/shot.png',
        mediaType: 'image/png',
        source: 'clipboard',
      },
    ];
    expect(() => validateInputArtifactsForModel(artifacts, {
      provider: 'kimi',
      model: 'k2.6',
    })).not.toThrow();
  });

  it.each(ARK_CODING_IMAGE_MODELS)(
    'accepts image artifacts for the verified Ark Coding %s route',
    (model) => {
      expect(() => validateInputArtifactsForModel([
        {
          kind: 'image',
          path: '/tmp/shot.png',
          mediaType: 'image/png',
        },
      ], {
        provider: 'ark-coding',
        model,
      })).not.toThrow();
    },
  );

  it('accepts direct-path image/gif when the model route supports images', () => {
    expect(() => validateInputArtifactsForModel([
      {
        kind: 'image',
        path: '/tmp/animated.gif',
        mediaType: 'image/gif',
      },
    ], {
      provider: 'mimo-coding',
      model: 'mimo-v2.6-flash',
    })).not.toThrow();
  });

  it('rejects text-only providers before send', () => {
    expect(() => validateInputArtifactsForModel([
      {
        kind: 'image',
        path: '/tmp/shot.png',
        mediaType: 'image/png',
      },
    ], {
      provider: 'codex-cli',
    })).toThrow(KodaXMediaError);

    try {
      validateInputArtifactsForModel([
        {
          kind: 'image',
          path: '/tmp/shot.png',
          mediaType: 'image/png',
        },
      ], {
        provider: 'codex-cli',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(KodaXMediaError);
      expect((error as KodaXMediaError).code).toBe('MODEL_INPUT_UNSUPPORTED');
    }
  });

  it('rejects unsupported image media types', () => {
    expect(() => validateInputArtifactsForModel([
      undeclaredMediaTypeArtifact('image', '/tmp/shot.bmp', 'image/bmp'),
    ], {
      provider: 'kimi',
      model: 'k2.6',
    })).toThrow(KodaXMediaError);
  });

  it('fails closed for unwired native-video routes until verified and wired', () => {
    try {
      validateInputArtifactsForModel([
        {
          kind: 'video',
          path: '/tmp/movie.mp4',
          mediaType: 'video/mp4',
        },
      ], {
        provider: 'kimi',
        model: 'kimi-k3',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(KodaXMediaError);
      expect((error as KodaXMediaError).code).toBe('MODEL_INPUT_UNSUPPORTED');
      expect((error as KodaXMediaError).detail).toContain('provider-native-unwired');
      return;
    }
    throw new Error('Expected validation to reject unwired video artifacts');
  });

  it('rejects unsupported video media types before capability status checks', () => {
    try {
      validateInputArtifactsForModel([
        undeclaredMediaTypeArtifact('video', '/tmp/movie.mkv', 'video/x-matroska'),
      ], {
        provider: 'minimax-coding',
        model: 'minimax-m4',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(KodaXMediaError);
      expect((error as KodaXMediaError).code).toBe('UNSUPPORTED_MEDIA_TYPE');
      return;
    }
    throw new Error('Expected validation to reject unsupported video media type');
  });

  it('rejects file artifacts with a stable model-input error', () => {
    try {
      validateInputArtifactsForModel([
        {
          kind: 'file',
          path: '/tmp/report.pdf',
          mediaType: 'application/pdf',
          name: 'report.pdf',
        },
      ], {
        provider: 'kimi',
        model: 'k2.6',
      });
    } catch (error) {
      expect(error).toBeInstanceOf(KodaXMediaError);
      expect((error as KodaXMediaError).code).toBe('MODEL_INPUT_UNSUPPORTED');
      expect((error as KodaXMediaError).detail).toContain('not wired');
      return;
    }
    throw new Error('Expected validation to reject file artifacts');
  });

  it('rejects disagreeing file mediaType aliases', () => {
    expect(() => validateInputArtifactsForModel([
      {
        kind: 'file',
        path: '/tmp/report.pdf',
        mediaType: 'application/pdf',
        mimeType: 'text/plain',
      },
    ], {
      provider: 'kimi',
      model: 'k2.6',
    })).toThrow(KodaXMediaError);
  });

  describe('native video input validation (FEATURE_338 MV01)', () => {
    afterEach(() => {
      registerCustomProviders([]);
    });

    it('accepts supported video artifacts on custom OpenAI-compat videoInput:true routes', () => {
      registerCustomProviders([{
        name: 'qwen4-local',
        protocol: 'openai',
        baseUrl: 'http://127.0.0.1:8000/v1',
        apiKeyEnv: 'QWEN4_KEY',
        model: 'Qwen/Qwen4-35B-A3B',
        videoInput: true,
      }]);

      expect(() => validateInputArtifactsForModel([
        {
          kind: 'video',
          path: '/tmp/demo.mp4',
          mediaType: 'video/mp4',
        },
        {
          kind: 'video',
          path: '/tmp/demo.webm',
          mediaType: 'video/webm',
        },
      ], {
        provider: 'qwen4-local',
        model: 'Qwen/Qwen4-35B-A3B',
      })).not.toThrow();
    });

    it('rejects video artifacts on unsupported routes with artifact_open/artifact_capture guidance', () => {
      try {
        validateInputArtifactsForModel([
          {
            kind: 'video',
            path: '/tmp/demo.mp4',
            mediaType: 'video/mp4',
          },
        ], {
          provider: 'openai',
          model: 'gpt-5',
        });
      } catch (error) {
        expect(error).toBeInstanceOf(KodaXMediaError);
        const mediaError = error as KodaXMediaError;
        expect(mediaError.code).toBe('MODEL_INPUT_UNSUPPORTED');
        expect(mediaError.detail).toContain('artifact_open');
        expect(mediaError.detail).toContain('artifact_capture');
        return;
      }
      throw new Error('Expected validation to reject video on unsupported route');
    });

    it.each([
      { provider: 'kimi-code', model: 'k3' },
      { provider: 'zhipu-coding', model: 'glm-5.3-flash' },
      { provider: 'zai-coding', model: 'glm-5.3-flash' },
      { provider: 'zhipu', model: 'glm-5.3-flash' },
      { provider: 'minimax-coding', model: 'MiniMax-M4' },
      { provider: 'minimax-coding', model: 'MiniMax-M3.1-Flash' },
      { provider: 'qwen-token-plan', model: 'qwen3.8-flash' },
    ] as const)('accepts supported video artifacts on live-verified built-in route $provider/$model', ({ provider, model }) => {
      expect(() => validateInputArtifactsForModel([
        { kind: 'video', path: '/tmp/demo.mp4', mediaType: 'video/mp4' },
      ], { provider, model })).not.toThrow();
    });

    it('accepts supported video artifacts on custom Anthropic-compat, Google Native, and Bedrock Converse video routes and rejects official anthropic', () => {
      registerCustomProviders([
        {
          name: 'custom-anthropic-video',
          protocol: 'anthropic',
          baseUrl: 'https://compat.example/anthropic',
          apiKeyEnv: 'COMPAT_KEY',
          model: 'compat-m',
          videoInput: true,
        },
        {
          name: 'custom-google-video',
          protocol: 'google',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKeyEnv: 'KODAX_CLOUD_BROKER_ONLY',
          cloud: { service: 'gemini' },
          model: 'gemini-2.5-pro',
          videoInput: true,
        },
        {
          name: 'custom-bedrock-video',
          protocol: 'bedrock',
          baseUrl: 'https://bedrock-runtime.us-east-1.amazonaws.com',
          apiKeyEnv: 'KODAX_CLOUD_BROKER_ONLY',
          cloud: { service: 'bedrock', region: 'us-east-1' },
          model: 'amazon.nova-pro-v1:0',
          videoInput: true,
        },
      ]);

      for (const route of [
        { provider: 'custom-anthropic-video', model: 'compat-m' },
        { provider: 'custom-google-video', model: 'gemini-2.5-pro' },
        { provider: 'custom-bedrock-video', model: 'amazon.nova-pro-v1:0' },
      ]) {
        expect(() => validateInputArtifactsForModel([
          { kind: 'video', path: '/tmp/demo.mp4', mediaType: 'video/mp4' },
        ], route)).not.toThrow();
      }

      expect(() => validateInputArtifactsForModel([
        { kind: 'video', path: '/tmp/demo.mp4', mediaType: 'video/mp4' },
      ], { provider: 'anthropic', model: 'claude-sonnet-5-5' })).toThrow(KodaXMediaError);
    });
  });
});
