import { describe, expect, it } from 'vitest';
import type { KodaXImageRetention, KodaXMessage, KodaXToolResultBlock, KodaXToolResultContentItem } from '@kodax-ai/llm';
import { estimateTokens } from '../tokenizer.js';
import { foldRollingSlotImages } from './rolling-image-retention.js';

function toolResultTurn(
  id: string,
  items: readonly KodaXToolResultContentItem[],
  withNativeHistory = false,
): KodaXMessage[] {
  return [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'screen_act', input: {} }],
      ...(withNativeHistory ? { nativeHistory: { version: 1, model: 'claude', blocks: [] } as never } : {}),
    },
    {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: items }],
    },
  ];
}

function slotImage(
  path: string,
  retention: KodaXImageRetention,
  extra?: { mediaType?: string; observationId?: string },
): KodaXToolResultContentItem {
  return {
    type: 'image',
    path,
    mediaType: extra?.mediaType ?? 'image/png',
    retention,
    ...(extra?.observationId ? { observationId: extra.observationId } : {}),
  };
}

function countImages(messages: readonly KodaXMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type === 'image') total += 1;
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        for (const item of block.content) {
          if (item.type === 'image') total += 1;
        }
      }
    }
  }
  return total;
}

describe('foldRollingSlotImages (FEATURE_325)', () => {
  it('holds frames untouched below default hysteresis evictAt (preserving reference identity for prompt cache)', () => {
    // keepLatest: 2 => default evictAt = max(4, 4) = 4
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Open settings' },
      ...toolResultTurn('c1', [{ type: 'text', text: 'step 1' }, slotImage('/s1.png', { slot: 'desktop:screen', keepLatest: 2 })]),
      ...toolResultTurn('c2', [{ type: 'text', text: 'step 2' }, slotImage('/s2.png', { slot: 'desktop:screen', keepLatest: 2 })]),
      ...toolResultTurn('c3', [{ type: 'text', text: 'step 3' }, slotImage('/s3.png', { slot: 'desktop:screen', keepLatest: 2 })]),
      ...toolResultTurn('c4', [{ type: 'text', text: 'step 4' }, slotImage('/s4.png', { slot: 'desktop:screen', keepLatest: 2 })]),
    ];

    const res = foldRollingSlotImages(messages);
    expect(res.foldedCount).toBe(0);
    expect(res.earliestModifiedIndex).toBeUndefined();
    expect(res.messages).toBe(messages);
    expect(countImages(res.messages)).toBe(4);
  });

  it('batch-folds oldest frames back to keepLatest once count exceeds default evictAt without mutating input', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Open settings' },
      ...toolResultTurn('c1', [slotImage('/s1.png', { slot: 'desktop:screen', keepLatest: 2, label: 'Login' }, { observationId: 'obs_00000000-0000-0000-0000-000000000001' })], true),
      ...toolResultTurn('c2', [slotImage('/s2.png', { slot: 'desktop:screen', keepLatest: 2 }, { observationId: 'obs_00000000-0000-0000-0000-000000000002' })], true),
      ...toolResultTurn('c3', [slotImage('/s3.png', { slot: 'desktop:screen', keepLatest: 2 })], true),
      ...toolResultTurn('c4', [slotImage('/s4.png', { slot: 'desktop:screen', keepLatest: 2 })], true),
      ...toolResultTurn('c5', [slotImage('/s5.png', { slot: 'desktop:screen', keepLatest: 2 })], true),
    ];

    const res = foldRollingSlotImages(messages);
    expect(res.foldedCount).toBe(3);
    expect(res.earliestModifiedIndex).toBe(2);
    expect(countImages(res.messages)).toBe(2);
    // Canonical input untouched
    expect(countImages(messages)).toBe(5);

    const firstToolResult = (res.messages[2]!.content as KodaXToolResultBlock[])[0]!;
    expect(Array.isArray(firstToolResult.content)).toBe(true);
    const foldedItem = (firstToolResult.content as readonly KodaXToolResultContentItem[])[0]!;
    expect(foldedItem.type).toBe('text');
    if (foldedItem.type === 'text') {
      expect(foldedItem.text).toContain('slot="desktop:screen"');
      expect(foldedItem.text).toContain('obs_00000000-0000-0000-0000-000000000001');
      expect(foldedItem.text).toContain('Login');
      expect(foldedItem.text).toContain('visual_inspect');
    }

    // Frame without observationId omits visual_inspect hint
    const thirdToolResult = (res.messages[6]!.content as KodaXToolResultBlock[])[0]!;
    const thirdItem = (thirdToolResult.content as readonly KodaXToolResultContentItem[])[0]!;
    expect(thirdItem.type).toBe('text');
    if (thirdItem.type === 'text') {
      expect(thirdItem.text).toContain('slot="desktop:screen"');
      expect(thirdItem.text).not.toContain('visual_inspect');
    }

    // Newest 2 remain real images
    const fourthToolResult = (res.messages[8]!.content as KodaXToolResultBlock[])[0]!;
    const fifthToolResult = (res.messages[10]!.content as KodaXToolResultBlock[])[0]!;
    expect((fourthToolResult.content as readonly KodaXToolResultContentItem[])[0]!.type).toBe('image');
    expect((fifthToolResult.content as readonly KodaXToolResultContentItem[])[0]!.type).toBe('image');

    // nativeHistory stripped for every message at index >= earliestModifiedIndex, kept before it
    expect(res.messages[1]!.nativeHistory).toBeDefined();
    expect(res.messages[3]!.nativeHistory).toBeUndefined();
    expect(res.messages[5]!.nativeHistory).toBeUndefined();
    expect(res.messages[9]!.nativeHistory).toBeUndefined();
  });

  it('supports strict sliding window when evictAt === keepLatest', () => {
    const messages: KodaXMessage[] = [
      ...toolResultTurn('c1', [slotImage('/s1.png', { slot: 'browser:main', keepLatest: 2, evictAt: 2 })]),
      ...toolResultTurn('c2', [slotImage('/s2.png', { slot: 'browser:main', keepLatest: 2, evictAt: 2 })]),
      ...toolResultTurn('c3', [slotImage('/s3.png', { slot: 'browser:main', keepLatest: 2, evictAt: 2 })]),
    ];
    const res = foldRollingSlotImages(messages);
    expect(res.foldedCount).toBe(1);
    expect(countImages(res.messages)).toBe(2);
  });

  it('isolates different slots and preserves unslotted images and plain text', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'reference' }, { type: 'image', path: '/user-ref.png', mediaType: 'image/png' }] },
      ...toolResultTurn('c1', [
        { type: 'text', text: 'important text' },
        { type: 'image', path: '/permanent.png', mediaType: 'image/png' },
        slotImage('/a1.png', { slot: 'slot-a', keepLatest: 1, evictAt: 1 }),
        slotImage('/b1.png', { slot: 'slot-b', keepLatest: 2, evictAt: 2 }),
      ]),
      ...toolResultTurn('c2', [
        slotImage('/a2.png', { slot: 'slot-a', keepLatest: 1, evictAt: 1 }),
        slotImage('/b2.png', { slot: 'slot-b', keepLatest: 2, evictAt: 2 }),
      ]),
    ];

    const res = foldRollingSlotImages(messages);
    expect(res.foldedCount).toBe(1);
    // 1 user image + 1 permanent tool image + 1 slot-a + 2 slot-b = 5
    expect(countImages(res.messages)).toBe(5);
    const firstItems = ((res.messages[2]!.content as KodaXToolResultBlock[])[0]!.content) as readonly KodaXToolResultContentItem[];
    expect(firstItems[0]).toEqual({ type: 'text', text: 'important text' });
    expect(firstItems[1]).toEqual({ type: 'image', path: '/permanent.png', mediaType: 'image/png' });
    expect(firstItems[2]!.type).toBe('text');
    expect(firstItems[3]!.type).toBe('image');
  });

  it('reduces estimateTokens significantly after folding', () => {
    const messages: KodaXMessage[] = [];
    for (let i = 1; i <= 10; i++) {
      messages.push(...toolResultTurn(`c${i}`, [slotImage(`/s${i}.png`, { slot: 'desktop:screen', keepLatest: 2 })]));
    }
    const rawTokens = estimateTokens(messages);
    const folded = foldRollingSlotImages(messages);
    const foldedTokens = estimateTokens(folded.messages);
    expect(folded.foldedCount).toBe(8);
    expect(foldedTokens).toBeLessThan(rawTokens * 0.4);
  });
});
