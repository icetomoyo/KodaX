import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders,
  createCustomProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXToolResultContentItem,
} from '@kodax-ai/llm';
import { NATIVE_PROVIDER_CAPABILITY_PROFILE } from '../../../llm/src/providers/capability-profile.js';
import { allowAll } from './permission-gate.js';
import { runKodaX } from '../index.js';
import { registerTool } from '../tools/registry.js';

// 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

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

describe('runKodaX rolling image retention end-to-end (FEATURE_325 R1)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('folds slotted tool images on provider requests with hysteresis while preserving canonical history', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-rolling-r1-'));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined));

    let shotIndex = 0;
    const shotPaths: string[] = [];
    const disposeTool = registerTool({
      name: 'capture_screen_r1',
      description: 'Captures a test frame.',
      input_schema: { type: 'object', properties: { evictAt: { type: 'number' } } },
      sideEffect: 'readonly',
      toClassifierInput: () => '',
      handler: async (input) => {
        shotIndex += 1;
        const filePath = path.join(tmpDir, `frame-${shotIndex}.png`);
        await writeFile(filePath, PNG_1X1);
        shotPaths.push(filePath);
        const evictAt = typeof input.evictAt === 'number' ? input.evictAt : undefined;
        const items: KodaXToolResultContentItem[] = [
          { type: 'text', text: `Captured frame ${shotIndex}` },
          {
            type: 'image',
            path: filePath,
            mediaType: 'image/png',
            retention: {
              slot: 'desktop:screen',
              keepLatest: 2,
              ...(evictAt !== undefined ? { evictAt } : {}),
              label: `step-${shotIndex}`,
            },
          },
        ];
        return items;
      },
    });
    cleanups.push(disposeTool);

    const seenImageCounts: number[] = [];
    let turn = 0;
    vi.stubEnv('KODAX_R1_TEST_KEY', 'offline');
    registerModelProvider('rolling-r1-provider', () => {
      const provider = createCustomProvider({
        name: 'rolling-r1-provider',
        protocol: 'openai',
        model: 'fixture',
        baseUrl: 'https://rolling-r1.invalid',
        apiKeyEnv: 'KODAX_R1_TEST_KEY',
        imageInput: true,
        capabilityProfile: { ...NATIVE_PROVIDER_CAPABILITY_PROFILE },
      });
      provider.stream = async (messages, tools) => {
        if (!tools?.some((t) => t.name === 'capture_screen_r1')) {
          return { textBlocks: [{ type: 'text', text: '{"isStuck":false}' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
        }
        seenImageCounts.push(countToolResultImages(messages));
        turn += 1;
        // 5 tool calls -> default hysteresis for keepLatest=2 has evictAt=4:
        // After call 1..4 => 1, 2, 3, 4 images sent (cache untouched);
        // After call 5 => 5 > 4 triggers batch fold back down to 2 images!
        if (turn <= 5) {
          if (turn === 5 && shotPaths[0]) {
            await unlink(shotPaths[0]).catch(() => undefined);
          }
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `call-${turn}`, name: 'capture_screen_r1', input: { step: turn } }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: 'All steps observed.' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      };
      return provider;
    });

    const result = await runKodaX(
      {
        provider: 'rolling-r1-provider',
        model: 'fixture',
        agentMode: 'coding',
        maxIter: 10,
        events: { beforeToolExecute: allowAll },
        context: { executionCwd: tmpDir },
      },
      'Capture 5 frames.',
    );

    expect(result.success).toBe(true);
    // Turn 1: 0, Turn 2: 1, Turn 3: 2, Turn 4: 3, Turn 5: 4 (below evictAt=4), Turn 6: 2 (folded!)
    expect(seenImageCounts).toEqual([0, 1, 2, 3, 4, 2]);
    // Canonical transcript preserves all 5 original image blocks
    expect(countToolResultImages(result.messages)).toBe(5);
  });
});
