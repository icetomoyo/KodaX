import type { KodaXToolExecutionContext } from '../types.js';
import type { ToolResult } from './types.js';

/** Another Session on the same Host, as the model sees it. */
export interface KodaXSessionPeer {
  readonly id: string;
  readonly title: string;
  readonly projectRoot?: string;
  /** A turn is running in it now. */
  readonly running: boolean;
  readonly lastMessageAt?: string;
}

/**
 * Messages between the Sessions of one Host, kept by that Host. `send`
 * rejects with an Error whose message says why when the message cannot be sent.
 */
export interface KodaXSessionMessages {
  list(): Promise<readonly KodaXSessionPeer[]>;
  send(input: { readonly sessionId: string; readonly message: string }): Promise<{ readonly messageId: string }>;
}

const UNAVAILABLE = '[Tool Error] Messages between Sessions are unavailable here: no Host keeps this Session.';

/** `list_sessions`: the other Sessions this one can send a message to. */
export async function toolListSessions(_input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<ToolResult> {
  if (ctx.sessionMessages === undefined) return UNAVAILABLE;
  const peers = await ctx.sessionMessages.list();
  if (peers.length === 0) return 'There are no other Sessions on this Host.';
  return peers.map(peer => [
    `${peer.id}  ${peer.running ? 'running' : 'idle'}  ${JSON.stringify(peer.title || '(untitled)')}`,
    ...(peer.projectRoot === undefined ? [] : [`  project: ${peer.projectRoot}`]),
    ...(peer.lastMessageAt === undefined ? [] : [`  last message: ${peer.lastMessageAt}`]),
  ].join('\n')).join('\n');
}

/** `send_session_message`: send one message to another Session of this Host. */
export async function toolSendSessionMessage(input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<ToolResult> {
  if (ctx.sessionMessages === undefined) return UNAVAILABLE;
  if (typeof input.session_id !== 'string' || input.session_id === '') {
    return '[Tool Error] session_id is required. Call list_sessions to find it.';
  }
  if (typeof input.message !== 'string') return '[Tool Error] message is required.';
  let sent: { readonly messageId: string };
  try {
    sent = await ctx.sessionMessages.send({ sessionId: input.session_id, message: input.message });
  } catch (error: unknown) {
    return `[Tool Error] ${error instanceof Error ? error.message : String(error)}`;
  }
  return `Sent ${sent.messageId} to ${input.session_id}. It reaches that Session's model in its running turn, or starts a turn there if it is idle. A reply, if any, arrives later as a message to this Session.`;
}
