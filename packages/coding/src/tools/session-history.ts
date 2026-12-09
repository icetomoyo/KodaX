import {
  readSessionHistoryEntry,
  searchSessionHistory,
  type KodaXSessionLineage,
} from '@kodax-ai/agent';
import type { KodaXSessionScope, KodaXSessionStorage } from '@kodax-ai/agent';
import type { KodaXToolExecutionContext } from '../types.js';

export const SESSION_HISTORY_SEARCH_TOOL_NAME = 'session_history_search';
export const SESSION_HISTORY_READ_TOOL_NAME = 'session_history_read';
export const SESSION_HISTORY_TOOL_NAMES = [
  SESSION_HISTORY_SEARCH_TOOL_NAME,
  SESSION_HISTORY_READ_TOOL_NAME,
] as const;

export function isSessionHistoryTool(name: string): boolean {
  return SESSION_HISTORY_TOOL_NAMES.includes(name as typeof SESSION_HISTORY_TOOL_NAMES[number]);
}

export function createSessionHistoryLoader(input: {
  readonly sessionId?: string;
  readonly currentAgentId?: string;
  readonly sessionScope?: KodaXSessionScope;
  readonly storage?: KodaXSessionStorage;
}): KodaXToolExecutionContext['loadSessionHistory'] {
  const loadFullLineage = input.storage?.loadFullLineage;
  const isolatedChild = input.currentAgentId !== undefined
    && input.sessionScope === 'managed-task-worker';
  if (!input.sessionId || (input.currentAgentId !== undefined && !isolatedChild) || !loadFullLineage) {
    return undefined;
  }
  const { sessionId, storage } = input;
  return () => loadFullLineage.call(storage, sessionId);
}

export const SESSION_HISTORY_SEARCH_DESCRIPTION = 'Search exact pre-compaction entries replaced by a summary (exact values, IDs, commands, errors, user wording) — never guess dropped details from the paraphrase summary. '
  + 'Returns cited snippets: exactHits counts all full-query matches (if exactHits > returned hits, raise limit or narrow query before counting/concluding); totalHits includes partial matches. '
  + 'Read hits via session_history_read using the hit\'s entryRevision.';

export const SESSION_HISTORY_READ_DESCRIPTION = 'Read one entry cited by session_history_search in chunks. '
  + 'Pass the hit\'s entryRevision as revision; follow nextOffset with the returned entryRevision (a stale result returns the new entryRevision).';

export const SESSION_HISTORY_SEARCH_SCHEMA = {
  type: 'object' as const,
  properties: {
    query: { type: 'string' as const, description: 'Phrase, ID, command, or fact.' },
    limit: { type: 'number' as const, description: '1-20, default 8.' },
    role: { type: 'string' as const, enum: ['user', 'assistant'] },
    scope: {
      type: 'string' as const,
      enum: ['compacted', 'all'],
      description: 'Default compacted; all includes in-context entries.',
    },
  },
  required: ['query'],
};

export const SESSION_HISTORY_READ_SCHEMA = {
  type: 'object' as const,
  properties: {
    entry_id: { type: 'string' as const, description: 'Hit entryId.' },
    revision: {
      type: 'string' as const,
      description: 'Hit or prior read entryRevision (search top-level revision stales on new messages).',
    },
    offset: { type: 'number' as const, description: '0-based char offset (default 0); pass prior nextOffset.' },
  },
  required: ['entry_id'],
};

export function activateSessionHistoryTools(activeTools: readonly string[], enabled: boolean): string[] {
  const withoutHistory = activeTools.filter(
    (name) => !SESSION_HISTORY_TOOL_NAMES.includes(name as typeof SESSION_HISTORY_TOOL_NAMES[number]),
  );
  return enabled ? [...withoutHistory, ...SESSION_HISTORY_TOOL_NAMES] : withoutHistory;
}

export function canActivateSessionHistoryTools(input: {
  readonly activeTools: readonly string[];
  readonly sessionId?: string;
  readonly currentAgentId?: string;
  readonly sessionScope?: KodaXSessionScope;
  readonly storage?: KodaXSessionStorage;
}): boolean {
  return createSessionHistoryLoader(input) !== undefined
    && SESSION_HISTORY_TOOL_NAMES.every((name) => input.activeTools.includes(name));
}

async function loadHistory(ctx: KodaXToolExecutionContext): Promise<KodaXSessionLineage | null> {
  return ctx.loadSessionHistory?.() ?? null;
}

export async function toolSessionHistorySearch(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  const lineage = await loadHistory(ctx);
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!lineage || !query) return JSON.stringify({ status: 'unavailable', hits: [] });
  const role = input.role === 'user' || input.role === 'assistant' ? input.role : undefined;
  const scope = input.scope === 'all' ? 'all' as const : 'compacted' as const;
  const requestedLimit = typeof input.limit === 'number' ? input.limit : 8;
  const result = searchSessionHistory(lineage, {
    query,
    limit: 20,
    role,
    scope,
    excludeToolNames: SESSION_HISTORY_TOOL_NAMES,
  });
  const limit = Math.min(20, Math.max(1, Math.trunc(requestedLimit)));
  const hits = result.hits
    .filter((hit) => hit.role !== 'system')
    .slice(0, limit);
  return JSON.stringify({
    status: 'ok',
    revision: result.revision,
    totalHits: result.totalHits,
    exactHits: result.exactHits,
    hits,
  });
}

export async function toolSessionHistoryRead(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  const lineage = await loadHistory(ctx);
  const entryId = typeof input.entry_id === 'string' ? input.entry_id.trim() : '';
  if (!lineage || !entryId) return JSON.stringify({ status: 'unavailable', entryId });
  const target = lineage.entries.find((entry) => entry.id === entryId);
  if (target?.type === 'message' && target.message.role === 'system') {
    return JSON.stringify({ status: 'not_found', entryId });
  }
  const result = readSessionHistoryEntry(lineage, {
    entryId,
    revision: typeof input.revision === 'string' ? input.revision : undefined,
    offset: typeof input.offset === 'number' ? input.offset : undefined,
  });
  return JSON.stringify(result);
}
