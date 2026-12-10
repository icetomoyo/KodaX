import type { RuntimeRequester } from '../requester-identity.js';
import type { SessionSchedule } from '../session-schedules.js';
import type { RuntimeRunStatus } from './types.js';
import type { KodaXSessionPeer, KodaXSessionScheduleInfo } from '@kodax-ai/coding';
import type { SessionSummary } from '@kodax-ai/host/headless';

/** A schedule as tools and clients see it. */
export function scheduleInfo({ id, prompt, cron, next }: SessionSchedule): KodaXSessionScheduleInfo {
  return { id, prompt, next, ...(cron === undefined ? {} : { cron }) };
}

/** The identity a Run acts for, without the client details its origin carries. */
/** Sessions `list_sessions` shows; the most recent first. */
export const MAX_LISTED_PEERS = 50;

export function sessionPeer(summary: SessionSummary, running: boolean): KodaXSessionPeer {
  const projectRoot = summary.runtimeInfo?.workspaceRoot ?? summary.runtimeInfo?.gitRoot;
  return { id: summary.id, title: summary.title, running,
    ...(projectRoot === undefined ? {} : { projectRoot }),
    ...(summary.lastMessageAt === undefined ? {} : { lastMessageAt: summary.lastMessageAt }) };
}

export function requesterOf(origin: RuntimeRunStatus['origin']): { readonly requester?: RuntimeRequester } {
  if (origin === undefined) return {};
  return { requester: {
    ...(origin.principalId === undefined ? {} : { principalId: origin.principalId }),
    ...(origin.subject === undefined ? {} : { subject: origin.subject }),
  } };
}
