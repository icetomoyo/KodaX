import type { ContentBlock, Message, ConverseCommandInput, ToolResultContentBlock, VideoFormat } from '@aws-sdk/client-bedrock-runtime';
import type { KodaXGenerationSource, KodaXMessage, KodaXImageBlock, KodaXToolResultImageItem, KodaXToolResultVideoItem, KodaXVideoBlock } from '../types.js';
import { prepareImageBlock, UNSUPPORTED_TOOL_RESULT_IMAGE_PLACEHOLDER } from './image-serialization.js';
import { DEFAULT_MAX_VIDEO_BYTES, prepareVideoBlock, UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER } from './video-serialization.js';
import { repairCloudToolHistory, sameCloudSource } from './cloud-history.js';
import { withoutReplayArtifacts } from './reasoning-replay.js';
import { resolvePromptCacheDisabled } from '../run-scoped-config.js';

type Document = Exclude<ConverseCommandInput['additionalModelRequestFields'], undefined>;
export function bedrockDocument(value: unknown): Document {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(bedrockDocument);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, bedrockDocument(entry)]));
  throw new Error('Bedrock document must contain JSON values.');
}
async function image(block: KodaXImageBlock | KodaXToolResultImageItem, enabled: boolean): Promise<Array<{ text: string } | { image: { format: 'png' | 'jpeg' | 'gif' | 'webp'; source: { bytes: Uint8Array } } }>> {
  if (!enabled) return [{ text: UNSUPPORTED_TOOL_RESULT_IMAGE_PLACEHOLDER }];
  const prepared = await prepareImageBlock(block);
  if ('placeholder' in prepared) return [{ text: prepared.placeholder }];
  const format = prepared.mediaType.split('/')[1];
  if (!['png', 'jpeg', 'gif', 'webp'].includes(format!)) throw new Error('Unsupported Bedrock image format.');
  return [...(prepared.notice ? [{ text: prepared.notice }] : []), { image: { format: format as 'png' | 'jpeg' | 'gif' | 'webp', source: { bytes: Buffer.from(prepared.data, 'base64') } } }];
}
const BEDROCK_VIDEO_FORMATS: Readonly<Record<string, VideoFormat>> = {
  'video/mp4': 'mp4',
  'video/mpeg': 'mpeg',
  'video/quicktime': 'mov',
  'video/x-flv': 'flv',
  'video/webm': 'webm',
  'video/x-ms-wmv': 'wmv',
  'video/3gpp': 'three_gp',
  'video/x-matroska': 'mkv',
};

function unsupportedBedrockVideoFormatPlaceholder(mediaType: string): string {
  return `[Video content omitted: Bedrock Converse does not support "${mediaType}" format. Use artifact_open and artifact_capture to inspect frames instead.]`;
}

async function video(block: KodaXVideoBlock | KodaXToolResultVideoItem, enabled: boolean, maxVideoBytes: number): Promise<ContentBlock[]> {
  if (!enabled) return [{ text: UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER }];
  const prepared = await prepareVideoBlock(block, maxVideoBytes);
  if ('placeholder' in prepared) return [{ text: prepared.placeholder }];
  const format = BEDROCK_VIDEO_FORMATS[prepared.mediaType];
  if (!format) return [{ text: unsupportedBedrockVideoFormatPlaceholder(prepared.mediaType) }];
  return [{ video: { format, source: { bytes: Buffer.from(prepared.data, 'base64') } } }];
}

export async function projectBedrockMessages(
  messages: readonly KodaXMessage[],
  source: KodaXGenerationSource,
  cache: boolean,
  images = false,
  videos = false,
  maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
): Promise<Message[]> {
  const result: Message[] = [];
  for (const message of repairCloudToolHistory(withoutReplayArtifacts(messages))) {
    const content: ContentBlock[] = [];
    const hoistedVideos: ContentBlock[] = [];
    const flushHoistedVideos = (): void => {
      if (hoistedVideos.length > 0) content.push(...hoistedVideos.splice(0));
    };
    if (typeof message.content === 'string') { if (message.content) content.push({ text: message.content }); }
    else for (const block of message.content) {
      if (block.type !== 'tool_result') flushHoistedVideos();
      switch (block.type) {
        case 'text': if (block.text) content.push({ text: block.text }); break;
        case 'thinking':
          // Only signed same-source reasoning replays; other reasoning is never reply text (Issue 441).
          if (block.source && sameCloudSource(block.source, source) && block.signature) content.push({ reasoningContent: { reasoningText: { text: block.thinking, signature: block.signature } } });
          break;
        case 'redacted_thinking': if (block.source && sameCloudSource(block.source, source)) content.push({ reasoningContent: { redactedContent: Buffer.from(block.data, 'base64') } }); break;
        case 'tool_use': content.push({ toolUse: { toolUseId: block.id, name: block.name, input: bedrockDocument(block.input) } }); break;
        case 'tool_result': {
          const output: ToolResultContentBlock[] = [];
          if (typeof block.content === 'string') output.push({ text: block.content || '(empty tool result)' });
          else for (const item of block.content) {
            if (item.type === 'text') {
              output.push({ text: item.text || '(empty tool result)' });
            } else if (item.type === 'image') {
              output.push(...await image(item, images));
            } else if (item.type === 'video') {
              for (const part of await video(item, videos, maxVideoBytes)) {
                if ('video' in part) {
                  output.push({ text: '[Video from this tool result follows below in this user message.]' });
                  hoistedVideos.push(part);
                } else if ('text' in part && part.text) {
                  output.push({ text: part.text });
                }
              }
            }
          }
          content.push({ toolResult: { toolUseId: block.tool_use_id, content: output.length ? output : [{ text: '(empty tool result)' }], status: block.is_error ? 'error' : 'success' } }); break;
        }
        case 'image': content.push(...await image(block, images)); break;
        case 'video': content.push(...await video(block, videos, maxVideoBytes)); break;
        case 'cache-boundary': if (cache && !resolvePromptCacheDisabled() && content.length) content.push({ cachePoint: { type: 'default' } }); break;
      }
    }
    flushHoistedVideos();
    if (!content.length) continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const previous = result.at(-1);
    if (previous?.role === role) previous.content!.push(...content); else result.push({ role, content });
  }
  return result;
}
