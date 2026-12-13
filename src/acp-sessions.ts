import path from 'node:path';
import { realpath } from 'node:fs/promises';
import type { ListSessionsRequest, ListSessionsResponse, McpServer, NewSessionRequest, ResumeSessionRequest } from '@agentclientprotocol/sdk';
import { assertKodaXPromptSpec, type KodaXMcpServerConfig } from '@kodax-ai/coding';
import { createRequestId, type HostCallParams, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';

const { RequestError } = await import('@agentclientprotocol/sdk');

export type AcpInstructions = NonNullable<HostCallParams<'session.policy.update'>['policy']['prompt']>;

export function sessionInstructions(meta: NewSessionRequest['_meta']): string | undefined {
  const kodax = meta?.kodax;
  if (!kodax || typeof kodax !== 'object' || !('systemPrompt' in kodax)) return undefined;
  const spec = kodax.systemPrompt;
  if (!spec || typeof spec !== 'object' || !('append' in spec)) return undefined;
  if (typeof spec.append !== 'string') {
    throw RequestError.invalidParams({ details: '_meta.kodax.systemPrompt.append must be a string.' });
  }
  return spec.append;
}

export function mergeInstructions(previous: AcpInstructions | undefined, cli: string | undefined, session: string | undefined) {
  const context = [...(previous?.context ?? [])];
  let changed = false;
  for (const [key, text] of [['acp-cli-instructions', cli ?? ''], ['acp-session-instructions', session]] as const) {
    if (text === undefined) continue;
    const index = context.findIndex(entry => entry.key === key);
    if (text === '') {
      if (index < 0) continue;
      context.splice(index, 1);
    } else {
      if (context[index]?.text === text && context[index].kind === 'rule') continue;
      const entry = { key, kind: 'rule' as const, text };
      if (index < 0) context.push(entry);
      else context[index] = entry;
    }
    changed = true;
  }
  if (!changed) return previous;
  const prompt = { ...previous, context };
  try {
    assertKodaXPromptSpec(prompt);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw RequestError.invalidParams({ details }, details);
  }
  return prompt;
}

/** The Host runs in a separate process, so its stdio children need the session cwd. */
export function convertAcpMcpServers(servers: McpServer[], hostCwd?: string) {
  const result: Record<string, KodaXMcpServerConfig & Record<string, unknown>> = Object.create(null);
  for (const server of servers) {
    if ('command' in server) {
      result[server.name] = {
        type: 'stdio', command: server.command, args: server.args ?? [],
        ...(hostCwd ? { cwd: hostCwd } : {}),
        env: server.env?.length ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : undefined,
      };
    } else {
      result[server.name] = {
        type: hostCwd && server.type === 'http' ? 'streamable-http' : server.type,
        url: server.url,
        headers: server.headers?.length ? Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) : undefined,
      };
    }
  }
  return result;
}

interface SavedDirectory {
  executionCwd?: string;
  workspaceRoot?: string;
  gitRoot?: string;
}

function savedCwd(session: SavedDirectory): string | undefined {
  return session.executionCwd ?? session.workspaceRoot ?? session.gitRoot;
}

/** Resolve aliases only on a lexical mismatch, once per distinct directory on this page. */
function cwdMatcher(requested: string) {
  const resolved = new Map<string, Promise<string>>();
  function resolve(dir: string) {
    if (!resolved.has(dir)) resolved.set(dir, realpath(dir));
    return resolved.get(dir)!;
  }
  return async (saved?: string) => {
    if (!saved || !path.isAbsolute(saved)) return false;
    if (path.relative(requested, saved) === '') return true;
    try {
      const [left, right] = await Promise.all([resolve(requested), resolve(saved)]);
      return path.relative(left, right) === '';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
}

export async function listAcpSessions(client: KodaXHostClient<'local'>, { cwd, cursor }: ListSessionsRequest,
  defaultCwd: string, fixed: boolean): Promise<ListSessionsResponse> {
  if (cwd != null && !path.isAbsolute(cwd)) {
    throw RequestError.invalidParams({ details: 'Session list cwd must be an absolute path.' });
  }
  // Host project roots group repositories. ACP filters the execution directory it reports.
  const filter = fixed ? defaultCwd : cwd;
  const matches = filter ? cwdMatcher(filter) : undefined;
  const { items, nextCursor } = await client.call('session.list', { cursor: cursor ?? undefined });
  const sessions: ListSessionsResponse['sessions'] = [];
  for (const item of items) {
    const directory = savedCwd(item);
    if (matches && !await matches(directory)) continue;
    const updated = item.lastMessageAt ?? item.createdAt;
    sessions.push({ sessionId: item.id, cwd: path.resolve(directory ?? defaultCwd), title: item.title,
      updatedAt: updated === undefined ? undefined : new Date(updated).toISOString() });
  }
  return { nextCursor, sessions };
}

export async function reopenAcpSession(client: KodaXHostClient<'local'>, params: ResumeSessionRequest,
  requested: string, fixed: boolean, cli: string | undefined): Promise<string> {
  const { sessionId } = params;
  const { session } = await client.call('session.get', { sessionId });
  const directory = savedCwd(session);
  if (fixed && !await cwdMatcher(requested)(directory)) throw RequestError.resourceNotFound(sessionId);
  const cwd = fixed ? requested : directory ?? requested;
  const append = sessionInstructions(params._meta);
  const prepareInstructions = async () => {
    const { policy } = await client.call('session.policy.get', { sessionId });
    const prompt = mergeInstructions(policy.prompt, cli, append);
    return prompt === policy.prompt ? undefined : { ifPrompt: policy.prompt ?? null, policy: { prompt } };
  };
  let edit = await prepareInstructions();
  if (params.mcpServers !== undefined) {
    await client.call('session.mcpServers.update', { requestId: createRequestId(), sessionId,
      mcpServers: convertAcpMcpServers(params.mcpServers, cwd) });
  }
  for (let attempt = 1; edit; attempt++) {
    try {
      await client.call('session.policy.update', { sessionId, requestId: createRequestId(), ...edit });
      break;
    } catch (error) {
      if (attempt >= 3 || !(error instanceof HostProtocolError) || error.kodaxCode !== 'conflict') throw error;
      edit = await prepareInstructions();
    }
  }
  return cwd;
}
