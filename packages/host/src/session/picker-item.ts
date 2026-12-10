import type { ClientSessionSummary } from '@kodax-ai/coding/client-contract';

export type SessionPickerItem = Pick<
  ClientSessionSummary,
  'id' | 'title' | 'msgCount' | 'createdAt' | 'lastMessageAt' | 'surface'
>;
