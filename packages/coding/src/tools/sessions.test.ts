import { describe, expect, it } from 'vitest';
import type { KodaXToolExecutionContext } from '../types.js';
import { toolListSessions, toolSendSessionMessage, type KodaXSessionMessages } from './sessions.js';

const context = (sessionMessages?: KodaXSessionMessages) =>
  ({ ...(sessionMessages ? { sessionMessages } : {}) }) as KodaXToolExecutionContext;

describe('Session message tools', () => {
  it('lists the other Sessions with what tells them apart', async () => {
    const messages: KodaXSessionMessages = {
      list: async () => [
        { id: 'ses_a', title: 'API work', running: true, projectRoot: '/repo/api' },
        { id: 'ses_b', title: '', running: false, lastMessageAt: '2026-12-03T09:00:00.000Z' },
      ],
      send: async () => ({ messageId: 'msg_1' }),
    };
    expect(await toolListSessions({}, context(messages))).toBe([
      'ses_a  running  "API work"', '  project: /repo/api',
      'ses_b  idle  "(untitled)"', '  last message: 2026-12-03T09:00:00.000Z',
    ].join('\n'));
    expect(await toolListSessions({}, context({ ...messages, list: async () => [] }))).toBe('There are no other Sessions on this Host.');
  });

  it('sends a message and returns its id, or why it was not sent', async () => {
    const sent: Array<{ sessionId: string; message: string }> = [];
    const messages: KodaXSessionMessages = {
      list: async () => [],
      send: async (input) => {
        if (input.sessionId === 'ses_missing') throw new Error('There is no Session "ses_missing".');
        sent.push({ ...input });
        return { messageId: 'msg_1' };
      },
    };
    expect(await toolSendSessionMessage({ session_id: 'ses_a', message: 'done' }, context(messages))).toMatch(/^Sent msg_1 to ses_a\./);
    expect(sent).toEqual([{ sessionId: 'ses_a', message: 'done' }]);
    expect(await toolSendSessionMessage({ session_id: 'ses_missing', message: 'x' }, context(messages)))
      .toBe('[Tool Error] There is no Session "ses_missing".');
    expect(await toolSendSessionMessage({ message: 'x' }, context(messages))).toMatch(/session_id is required/);
    expect(await toolSendSessionMessage({ session_id: 'ses_a' }, context(messages))).toMatch(/message is required/);
  });

  it('is a tool error where no Host keeps the Session', async () => {
    expect(await toolListSessions({}, context())).toMatch(/^\[Tool Error\] Messages between Sessions are unavailable/);
    expect(await toolSendSessionMessage({ session_id: 'a', message: 'b' }, context())).toMatch(/^\[Tool Error\]/);
  });
});
