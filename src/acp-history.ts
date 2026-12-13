import type { SessionNotification, ToolCall } from '@agentclientprotocol/sdk';
import type { HostCallResult, KodaXHostClient } from '@kodax-ai/host/host-client';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';

type HistoryItem = HostCallResult<'history.read', 'local'>['items'][number];
type Update = SessionNotification['update'];
type DescribeTool = (name: string, input: string) => Pick<ToolCall, 'kind' | 'rawInput'>;
const ITEM_BYTES = 64 * 1024;
const REPLAY_BYTES = 4 * 1024 * 1024;
const REPLAY_FRAMES = 4_000;

function boundedText(text: string, incomplete = false): string {
  const bytes = Buffer.from(text);
  if (!incomplete && bytes.length <= ITEM_BYTES) return text;
  const marker = '\n[Truncated]';
  let end = Math.min(bytes.length, ITEM_BYTES - Buffer.byteLength(marker));
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end) + marker;
}

/** The Host sends the end of long messages and the start of long tool inputs.
 * For either preview, start again at the first page of the complete part. */
async function itemText(client: KodaXHostClient<'local'>, sessionId: string, item: HistoryItem, part: 'input' | 'text' | 'output') {
  const preview = part === 'input' ? item.tool?.inputText ?? '' : item.text;
  const total = part === 'input' ? item.tool?.inputTotal : item.textTotal;
  if (part !== 'output' && (total ?? preview.length) <= preview.length) return boundedText(preview);
  let text = '';
  let cursor: string | undefined;
  do {
    const chunk = await client.call('item.read', { sessionId, itemId: item.id, part, cursor });
    text += chunk.text;
    cursor = chunk.nextCursor;
    if (Buffer.byteLength(text) >= ITEM_BYTES) break;
  } while (cursor !== undefined);
  return boundedText(text, cursor !== undefined);
}

async function itemUpdates(client: KodaXHostClient<'local'>, sessionId: string, item: HistoryItem, describeTool: DescribeTool): Promise<Update[]> {
  if (item.type === 'tool' && item.tool) {
    const { callId: toolCallId, name: title, status } = item.tool;
    const input = await itemText(client, sessionId, item, 'input');
    // A saved original can expire independently of the conversation. Its inline preview remains valid.
    const text = item.tool.outputSaved
      ? await itemText(client, sessionId, item, 'output').catch((error: unknown) => {
          if (error instanceof HostProtocolError && error.reason === 'saved_output_missing') return boundedText(item.text, true);
          throw error;
        })
      : await itemText(client, sessionId, item, 'text');
    return [
      { sessionUpdate: 'tool_call', toolCallId, title, ...describeTool(title, input), status: 'pending' },
      { sessionUpdate: 'tool_call_update', toolCallId, title, status: status === 'success' ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text } }], rawOutput: text },
    ];
  }
  if (item.type !== 'user' && item.type !== 'assistant' && item.type !== 'thinking') return [];
  const text = await itemText(client, sessionId, item, 'text');
  const sessionUpdate = item.type === 'user' ? 'user_message_chunk'
    : item.type === 'assistant' ? 'agent_message_chunk' : 'agent_thought_chunk';
  return [{ sessionUpdate, content: { type: 'text', text } }];
}

async function collectHistorySnapshot(
  client: KodaXHostClient<'local'>,
  sessionId: string,
  describeTool: DescribeTool,
): Promise<Update[]> {
  const updates: Update[] = [];
  let bytes = 0;
  let cursor: string | undefined;
  for (let pages = 0; pages < 100; pages++) {
    let page: HostCallResult<'history.read', 'local'>;
    try {
      page = await client.call('history.read', { sessionId, limit: 200, cursor });
    } catch (error) {
      if (error instanceof HostProtocolError && error.reason === 'history_not_found' && !cursor && !updates.length) return [];
      throw error;
    }
    for (let i = page.items.length - 1; i >= 0; i--) {
      const frames = await itemUpdates(client, sessionId, page.items[i]!, describeTool);
      for (const update of frames) bytes += Buffer.byteLength(JSON.stringify({ sessionId, update })) + 128;
      if (bytes > REPLAY_BYTES || updates.length + frames.length > REPLAY_FRAMES) return updates.reverse();
      updates.push(...frames.reverse());
    }
    cursor = page.nextCursor;
    if (!cursor) break;
  }
  return updates.reverse();
}

/** Keep the most recent whole items within both limits. Collect before sending so a
 * stale cursor can restart the snapshot without duplicating notifications. */
export async function readAcpHistory(client: KodaXHostClient<'local'>, sessionId: string, describeTool: DescribeTool): Promise<Update[]> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await collectHistorySnapshot(client, sessionId, describeTool);
    } catch (error) {
      if (!(error instanceof HostProtocolError)) throw error;
      if (attempt || error.kodaxCode !== 'resync_required') throw error;
    }
  }
}
