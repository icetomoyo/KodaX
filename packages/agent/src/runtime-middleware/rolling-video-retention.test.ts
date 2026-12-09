import { describe, expect, it } from 'vitest';
import type { KodaXMessage, KodaXToolResultBlock, KodaXToolResultContentItem, KodaXVideoBlock } from '@kodax-ai/llm';
import { estimateTokens } from '../tokenizer.js';
import {
  DEFAULT_ROLLING_VIDEO_TARGET_BYTES,
  DEFAULT_ROLLING_VIDEO_TARGET_COUNT,
  DEFAULT_ROLLING_VIDEO_TRIGGER_BYTES,
  DEFAULT_ROLLING_VIDEO_TRIGGER_COUNT,
  evictRollingVideos,
} from './rolling-video-retention.js';

const MIB = 1024 * 1024;

function userVideoMsg(filePath: string): KodaXMessage {
  return {
    role: 'user',
    content: [
      { type: 'text', text: `Inspect ${filePath}` },
      { type: 'video', path: filePath, mediaType: 'video/mp4' },
    ],
  };
}

function assistantAck(withNativeHistory = false): KodaXMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: 'Reviewed.' }],
    ...(withNativeHistory ? { nativeHistory: { version: 1, model: 'k3', blocks: [] } as never } : {}),
  };
}

function toolVideoTurn(id: string, filePath: string, withNativeHistory = false): KodaXMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'read', input: { path: filePath } }],
      ...(withNativeHistory ? { nativeHistory: { version: 1, model: 'k3', blocks: [] } as never } : {}),
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: [
            { type: 'text', text: `Video read successfully: ${filePath}` },
            { type: 'video', path: filePath, mediaType: 'video/mp4' },
          ],
        },
      ],
    },
  ];
}

function countVideos(messages: readonly KodaXMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'video') total += 1;
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const item of block.content) {
          if (item.type === 'video') total += 1;
        }
      }
    }
  }
  return total;
}

describe('evictRollingVideos (FEATURE_338 MV04)', () => {
  it('exposes Decision 4 default hysteresis constants (30 MiB / 2 clips -> 20 MiB / 1 clip)', () => {
    expect(DEFAULT_ROLLING_VIDEO_TRIGGER_BYTES).toBe(30 * MIB);
    expect(DEFAULT_ROLLING_VIDEO_TRIGGER_COUNT).toBe(2);
    expect(DEFAULT_ROLLING_VIDEO_TARGET_BYTES).toBe(20 * MIB);
    expect(DEFAULT_ROLLING_VIDEO_TARGET_COUNT).toBe(1);
  });

  it('preserves exact input reference when within hysteresis budget (<= 2 clips and <= 30 MiB)', () => {
    const messages: KodaXMessage[] = [
      userVideoMsg('/tmp/clip1.mp4'),
      assistantAck(true),
      userVideoMsg('/tmp/clip2.mp4'),
    ];
    const res = evictRollingVideos(messages, {
      getVideoBytes: () => 10 * MIB,
    });
    expect(res.evictedCount).toBe(0);
    expect(res.earliestModifiedIndex).toBeUndefined();
    expect(res.messages).toBe(messages);
    expect(countVideos(res.messages)).toBe(2);
  });

  it('batch-evicts oldest videos down to newest 1 when clip count exceeds 2 without mutating input', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Hello' },
      assistantAck(true), // index 1 — before earliestModifiedIndex (2), nativeHistory preserved
      userVideoMsg('/tmp/clip1.mp4'), // index 2 — evicted
      assistantAck(true), // index 3 — nativeHistory stripped
      ...toolVideoTurn('c2', '/tmp/clip2.mp4', true), // index 4 (assistant), 5 (tool_result evicted)
      ...toolVideoTurn('c3', '/tmp/clip3.mp4', true), // index 6 (assistant), 7 (tool_result kept)
    ];

    const res = evictRollingVideos(messages, {
      getVideoBytes: () => 5 * MIB,
    });

    expect(res.evictedCount).toBe(2);
    expect(res.earliestModifiedIndex).toBe(2);
    expect(countVideos(res.messages)).toBe(1);
    // Canonical input untouched
    expect(countVideos(messages)).toBe(3);

    // Top-level evicted block replaced with readable placeholder
    const evictedUserBlock = (res.messages[2]!.content as Array<{ type: string; text?: string }>)[1]!;
    expect(evictedUserBlock).toEqual({
      type: 'text',
      text: '[Historical video omitted to fit request budget: clip1.mp4. Re-read it or ask the user to attach it again if needed.]',
    });

    // Tool-result evicted item replaced with readable placeholder
    const evictedToolResult = (res.messages[5]!.content as KodaXToolResultBlock[])[0]!;
    const evictedToolItems = evictedToolResult.content as readonly KodaXToolResultContentItem[];
    expect(evictedToolItems[0]).toEqual({ type: 'text', text: 'Video read successfully: /tmp/clip2.mp4' });
    expect(evictedToolItems[1]).toEqual({
      type: 'text',
      text: '[Historical video omitted to fit request budget: clip2.mp4. Re-read it or ask the user to attach it again if needed.]',
    });

    // Newest clip preserved intact
    const keptToolResult = (res.messages[7]!.content as KodaXToolResultBlock[])[0]!;
    const keptToolItems = keptToolResult.content as readonly KodaXToolResultContentItem[];
    expect(keptToolItems[1]).toEqual({ type: 'video', path: '/tmp/clip3.mp4', mediaType: 'video/mp4' });

    // nativeHistory preserved strictly before earliestModifiedIndex, stripped from earliestModifiedIndex onward
    expect(res.messages[1]!.nativeHistory).toBeDefined();
    expect(res.messages[3]!.nativeHistory).toBeUndefined();
    expect(res.messages[4]!.nativeHistory).toBeUndefined();
    expect(res.messages[6]!.nativeHistory).toBeUndefined();
    // Canonical input nativeHistory untouched
    expect(messages[3]!.nativeHistory).toBeDefined();
  });

  it('evicts oldest clip when 2 clips exceed 30 MiB total bytes', () => {
    const sizes = new Map<string, number>([
      ['/tmp/a.mp4', 16 * MIB],
      ['/tmp/b.mp4', 16 * MIB],
    ]);
    const messages: KodaXMessage[] = [
      userVideoMsg('/tmp/a.mp4'),
      assistantAck(true),
      userVideoMsg('/tmp/b.mp4'),
    ];
    const res = evictRollingVideos(messages, {
      getVideoBytes: (item) => sizes.get(item.path),
    });
    expect(res.evictedCount).toBe(1);
    expect(res.earliestModifiedIndex).toBe(0);
    expect(countVideos(res.messages)).toBe(1);
    const newestBlock = (res.messages[2]!.content as KodaXVideoBlock[])[1]!;
    expect(newestBlock).toEqual({ type: 'video', path: '/tmp/b.mp4', mediaType: 'video/mp4' });
    expect(res.messages[1]!.nativeHistory).toBeUndefined();
  });

  it('always retains the single newest video even if it alone exceeds triggerBytes (left to single-file maxVideoBytes)', () => {
    const messages: KodaXMessage[] = [userVideoMsg('/tmp/huge.mp4')];
    const res = evictRollingVideos(messages, {
      getVideoBytes: () => 35 * MIB,
    });
    expect(res.evictedCount).toBe(0);
    expect(res.messages).toBe(messages);
    expect(countVideos(res.messages)).toBe(1);
  });

  it('reduces estimateTokens after rolling video eviction', () => {
    const messages: KodaXMessage[] = [
      userVideoMsg('/nonexistent/v1.mp4'),
      userVideoMsg('/nonexistent/v2.mp4'),
      userVideoMsg('/nonexistent/v3.mp4'),
    ];
    const rawTokens = estimateTokens(messages);
    const evicted = evictRollingVideos(messages, { getVideoBytes: () => 5 * MIB });
    const projectedTokens = estimateTokens(evicted.messages);
    expect(evicted.evictedCount).toBe(2);
    expect(projectedTokens).toBeLessThan(rawTokens * 0.5);
  });
});
