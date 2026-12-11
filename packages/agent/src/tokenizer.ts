/**
 * Provider-neutral, non-blocking token estimation.
 *
 * This intentionally avoids Provider-specific BPE vocabularies on the main
 * runtime thread. Provider usage remains the authoritative context baseline;
 * these estimates account for new messages and enforce protective budgets.
 */

import {
  estimateImageTokens,
  estimateVideoTokens,
  type KodaXContentBlock,
  type KodaXImageBlock,
  type KodaXMessage,
  type KodaXToolResultImageItem,
  type KodaXToolResultVideoItem,
  type KodaXVideoBlock,
} from '@kodax-ai/llm';

const DENSE_ENCODED_MINIMUM_RUN = 512;
const DENSE_ENCODED_TOKENS_PER_UTF16_UNIT = 0.75;

/** Detect long Base64, Hex, or URL-safe encoded runs in linear time. */
export function looksLikeDenseEncodedData(text: string): boolean {
  let run = 0;

  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const encoded =
      (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122)
      || code === 43
      || code === 45
      || code === 47
      || code === 61
      || code === 95;

    run = encoded ? run + 1 : 0;
    if (run >= DENSE_ENCODED_MINIMUM_RUN) return true;
  }

  return false;
}

/**
 * Provider-neutral multilingual estimate derived from UTF-8 bytes and UTF-16
 * code units. ASCII becomes 1 token / 4 units while common BMP Chinese is
 * approximately 1 token / code unit.
 */
export function estimateMultilingualTokens(text: string): number {
  if (!text) return 0;

  const utf16Units = text.length;
  const utf8Bytes = Buffer.byteLength(text, 'utf8');
  return Math.ceil((3 * utf8Bytes - utf16Units) / 8);
}

function countTextTokens(text: string): number {
  if (!text) return 0;

  const multilingual = estimateMultilingualTokens(text);
  const dense = looksLikeDenseEncodedData(text)
    ? text.length * DENSE_ENCODED_TOKENS_PER_UTF16_UNIT
    : 0;
  return Math.ceil(Math.max(multilingual, dense));
}

type ImageBlock = KodaXImageBlock | KodaXToolResultImageItem;
type VideoBlock = KodaXVideoBlock | KodaXToolResultVideoItem;

/** Text tokens are fixed per message; media blocks are kept so their size-based cost is read at each call. */
interface MessageEstimate {
  readonly text: number;
  readonly thinking: number;
  readonly images: readonly ImageBlock[];
  readonly videos: readonly VideoBlock[];
}

export interface EstimateTokensOptions {
  /**
   * Whether to include assistant `thinking` blocks in the token estimate.
   * Defaults to `true` for backward compatibility; pass `false` when estimating
   * wire payloads for providers/models that do not replay historical thinking.
   */
  readonly includeThinking?: boolean;
}

function estimateMessage(message: KodaXMessage): MessageEstimate {
  let text = 4;
  let thinking = 0;
  const images: ImageBlock[] = [];
  const videos: VideoBlock[] = [];

  if (typeof message.content === 'string') {
    text += countTextTokens(message.content);
  } else {
    for (const block of message.content as KodaXContentBlock[]) {
      if (block.type === 'text') {
        text += countTextTokens(block.text);
      } else if (block.type === 'tool_use') {
        text += countTextTokens(block.name);
        text += countTextTokens(JSON.stringify(block.input));
      } else if (block.type === 'tool_result') {
        text += 4;
        if (typeof block.content === 'string') {
          text += countTextTokens(block.content);
        } else {
          for (const item of block.content) {
            if (item.type === 'text') text += countTextTokens(item.text);
            else if (item.type === 'image') images.push(item);
            else if (item.type === 'video') videos.push(item);
          }
        }
      } else if (block.type === 'thinking') {
        thinking += countTextTokens(block.thinking);
      } else if (block.type === 'image') {
        images.push(block);
      } else if (block.type === 'video') {
        videos.push(block);
      }
    }
  }

  return { text, thinking, images, videos };
}

/** Messages are immutable, so repeated budget checks only estimate new tails. */
const messageEstimateCache = new WeakMap<KodaXMessage, MessageEstimate>();

export function estimateTokens(
  messages: readonly KodaXMessage[],
  options?: EstimateTokensOptions,
): number {
  const includeThinking = options?.includeThinking !== false;
  let total = 0;

  for (const message of messages) {
    let estimate = messageEstimateCache.get(message);
    if (!estimate) {
      estimate = estimateMessage(message);
      messageEstimateCache.set(message, estimate);
    }
    total += estimate.text;
    if (includeThinking) {
      total += estimate.thinking;
    }
    // The run learns a media attachment's size when it prepares/stats it, and the model can change between turns.
    for (const image of estimate.images) total += estimateImageTokens(image);
    for (const video of estimate.videos) total += estimateVideoTokens(video);
  }

  return total;
}

/** Estimate a text value without loading a BPE vocabulary or token array. */
export function countTokens(text: string): number {
  return countTextTokens(text);
}
