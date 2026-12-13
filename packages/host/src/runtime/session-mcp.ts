import type { createHostIntegrations } from '../host-integrations.js';
import { createRuntimeInvalidParamsError, normalizeError, runtimeErrorCode } from './errors.js';
import { writeRuntimeTextAtomic } from './file-locks.js';
import type { RuntimePersistence } from './internal-types.js';
import { isRecord } from './validation.js';
import {
  emitKodaXDiagnostic,
  getActiveMcpCallContext,
  type McpServerConfig,
  setActiveUserInteraction,
  type UserInteraction,
  type UserInteractionPromptContext,
} from '@kodax-ai/agent';
import type { KodaXEvents } from '@kodax-ai/coding';
import type { ClientStartupProgress } from '@kodax-ai/coding/client-contract';
import { parseMcpIntegrationDocument, type SessionManager } from '../headless.js';
import { canonicalJson } from './session-settings.js';
import * as fs from 'node:fs';
import path from 'node:path';

/** Validate before activating or replacing a runtime. Persist exactly the parsed configuration. */
export function parseSessionMcpServers(servers: Readonly<Record<string, unknown>>) {
  try { return parseMcpIntegrationDocument({ version: 1, servers }).servers; }
  catch (error) { throw createRuntimeInvalidParamsError(error); }
}

export async function initializeSessionMcp({
  persistence, integrations, reportStartupProgress, sessionManager,
}: {
  readonly persistence: RuntimePersistence;
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly reportStartupProgress: (progress: ClientStartupProgress) => void;
  readonly sessionManager: SessionManager;
}) {
  // FEATURE_298 T12: per-Session MCP resources persist Host-side so a restart
  // rebuilds them. A deleted Session drops its record; an archived Session
  // keeps it for the unarchive rebuild while its live resources are released.
  const sessionMcpDir = path.join(persistence.runtimeDir, "session-mcp");
  const sessionMcpFile = (sessionId: string): string =>
    path.join(sessionMcpDir, `${encodeURIComponent(sessionId)}.json`);
  type RecordData = { readonly workspaceRoot: string; readonly servers: Readonly<Record<string, McpServerConfig>> };
  const pendingDraftMcp = new Map<string, RecordData>();
  const removeSessionMcpServers = (sessionId: string): void => {
    fs.rmSync(sessionMcpFile(sessionId), { force: true });
    pendingDraftMcp.delete(sessionId);
  };
  const persistSessionMcpServers = (
    sessionId: string,
    workspaceRoot: string,
    servers: Readonly<Record<string, McpServerConfig>>,
  ): void => {
    fs.mkdirSync(sessionMcpDir, { recursive: true });
    writeRuntimeTextAtomic(sessionMcpFile(sessionId), JSON.stringify(
      { version: 1, workspaceRoot, servers },
      null,
      2,
    ));
  };
  const readSessionMcpRecord = (
    sessionId: string,
  ): RecordData | undefined => {
    try {
      const parsed: unknown = JSON.parse(
        fs.readFileSync(sessionMcpFile(sessionId), "utf-8"),
      );
      if (
        !isRecord(parsed)
        || parsed.version !== 1
        || typeof parsed.workspaceRoot !== "string"
        || !isRecord(parsed.servers)
      ) {
        return undefined;
      }
      return {
        workspaceRoot: parsed.workspaceRoot,
        servers: parsed.servers as Readonly<Record<string, McpServerConfig>>,
      };
    } catch (error: unknown) {
      if (runtimeErrorCode(error) === "ENOENT") return undefined;
      if (error instanceof SyntaxError) return undefined;
      emitKodaXDiagnostic({
        source: "runtime.mcp",
        level: "warn",
        message: `Per-Session MCP record could not be read for ${sessionId}.`,
        detail: normalizeError(error),
      });
      return undefined;
    }
  };
  const rebuildSessionMcpResources = async (sessionId: string): Promise<void> => {
    const record = readSessionMcpRecord(sessionId);
    if (record === undefined) return;
    try {
      await integrations.createSession(
        sessionId,
        record.workspaceRoot,
        parseSessionMcpServers(record.servers),
      );
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.mcp",
        level: "warn",
        message: `Per-Session MCP resources could not be rebuilt for ${sessionId}.`,
        detail: normalizeError(error),
      });
    }
  };
  const sessionMcpStore = {
    create(sessionId: string, workspaceRoot: string, servers: RecordData['servers'], draft: boolean) {
      if (pendingDraftMcp.has(sessionId) || fs.existsSync(sessionMcpFile(sessionId))) {
        throw Object.assign(new Error(`Session MCP configuration already exists: ${sessionId}`), { code: 'conflict' });
      }
      if (draft) pendingDraftMcp.set(sessionId, { workspaceRoot, servers });
      else persistSessionMcpServers(sessionId, workspaceRoot, servers);
    },
    persistCurrent(sessionId: string) {
      const pending = pendingDraftMcp.get(sessionId);
      if (pending === undefined) return;
      persistSessionMcpServers(sessionId, pending.workspaceRoot, pending.servers);
      pendingDraftMcp.delete(sessionId);
    },
    async update(sessionId: string, workspaceRoot: string, input: Readonly<Record<string, unknown>>, draft: boolean) {
      const servers = parseSessionMcpServers(input);
      const previous = pendingDraftMcp.get(sessionId) ?? readSessionMcpRecord(sessionId);
      const names = Object.keys(servers).sort();
      if (canonicalJson(servers) === canonicalJson(previous?.servers ?? {})) return { updated: false, servers: names };
      await integrations.releaseSession(sessionId);
      try {
        await integrations.createSession(sessionId, workspaceRoot, servers);
        if (!names.length) removeSessionMcpServers(sessionId);
        else if (draft) pendingDraftMcp.set(sessionId, { workspaceRoot, servers });
        else {
          persistSessionMcpServers(sessionId, workspaceRoot, servers);
          pendingDraftMcp.delete(sessionId);
        }
      } catch (error) {
        try {
          await integrations.releaseSession(sessionId);
          if (previous) await integrations.createSession(sessionId, previous.workspaceRoot, parseSessionMcpServers(previous.servers));
        } catch (rollback) {
          throw new AggregateError([error, rollback], 'Session MCP update and rollback failed.');
        }
        throw error;
      }
      return { updated: true, servers: names };
    },
    remove: removeSessionMcpServers,
    rebuild: rebuildSessionMcpResources,
  };
  // FEATURE_298 T12: shared MCP servers elicit through the process-wide live
  // surface; the MCP call-context binds each elicitation to the Session whose
  // Run triggered it, so the request surfaces as that Session's interaction
  // instead of an anonymous global prompt.
  const mcpCallScope = (): {
    readonly sessionId: string;
    readonly events: KodaXEvents;
  } | undefined =>
    getActiveMcpCallContext() as
      | { readonly sessionId: string; readonly events: KodaXEvents }
      | undefined;
  // The elicitation caller races a deadline and aborts its prompt-context
  // signal when it fires; resolving the dismissed value on abort lets the
  // MCP reply settle promptly. The tracked interaction still resolves through
  // its own phase timeout — the registry offers no external dismissal handle.
  const raceElicitAbort = async <T>(
    pending: Promise<T>,
    context: UserInteractionPromptContext | undefined,
    dismissed: T,
  ): Promise<T> => {
    const signal = context?.signal;
    if (signal === undefined) return pending;
    if (signal.aborted) {
      void pending.catch(() => {});
      return dismissed;
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => resolve(dismissed);
      signal.addEventListener("abort", onAbort, { once: true });
      void pending.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", onAbort);
          // The MCP boundary converts the first UI failure to protocol cancel.
          reject(error);
        },
      );
    });
  };
  const sharedElicitSurface: UserInteraction = {
    // Un-attributable calls (no Session scope, or the Host wires no event
    // hook) answer with the "cancel"/undefined sentinel so the server sees a
    // three-state elicitation result instead of a hang or a global prompt.
    askUser: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUser) return "cancel";
      return raceElicitAbort(
        scope.events.askUser(options, { sessionId: scope.sessionId }),
        context,
        "cancel",
      );
    },
    askUserMulti: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUserMulti) return undefined;
      return raceElicitAbort(
        scope.events.askUserMulti(options, { sessionId: scope.sessionId }),
        context,
        undefined,
      );
    },
    askUserInput: async (options, context) => {
      const scope = mcpCallScope();
      if (scope === undefined || !scope.events.askUserInput) return undefined;
      return raceElicitAbort(
        scope.events.askUserInput(options, { sessionId: scope.sessionId }),
        context,
        undefined,
      );
    },
  };
  setActiveUserInteraction(sharedElicitSurface);
  if (fs.existsSync(sessionMcpDir)) {
    reportStartupProgress({ stage: 'initializing', phase: 'sessions' });
    const summaries = await sessionManager.listSessions({ scope: "all", includeArchived: true, limit: Number.MAX_SAFE_INTEGER });
    const knownSessions = new Set(summaries.map((summary) => summary.id));
    const archivedSessions = new Set(
      summaries
        .filter((summary) => summary.archived === true)
        .map((summary) => summary.id),
    );
    const removeJunk = (entry: string): void => {
      fs.rmSync(path.join(sessionMcpDir, entry), { force: true, recursive: true });
    };
    const decodeSessionId = (entry: string): string | undefined => {
      if (!entry.endsWith(".json")) return undefined;
      try {
        return decodeURIComponent(entry.slice(0, -".json".length));
      } catch {
        return undefined;
      }
    };
    const sessionIdsToRebuild: string[] = [];
    for (const entry of fs.readdirSync(sessionMcpDir)) {
      const sessionId = decodeSessionId(entry);
      if (
        sessionId === undefined
        || !knownSessions.has(sessionId)
        || readSessionMcpRecord(sessionId) === undefined
      ) {
        removeJunk(entry);
        continue;
      }
      if (archivedSessions.has(sessionId)) continue;
      sessionIdsToRebuild.push(sessionId);
    }
    if (sessionIdsToRebuild.length > 0) {
      await Promise.all(
        sessionIdsToRebuild.map((sessionId) => rebuildSessionMcpResources(sessionId)),
      );
    }
  }
  return { sessionMcpStore, sharedElicitSurface };
}
