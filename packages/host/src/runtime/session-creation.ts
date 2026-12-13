import { sessionAsInstalledAgent } from '../session-agent.js';
import { parseSessionPolicy } from '../session-policy.js';
import type { RuntimeReadBudget } from './internal-types.js';
import { DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT, MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT } from './limits.js';
import { sessionReadOptionsFromBudget, yieldToRuntimeReadBudget } from './session-admission.js';
import { canonicalizeRuntimeSessionSettingsPatch, canonicalJson } from './session-settings.js';
import { buildSessionRuntimeInfo } from './session-summary.js';
import { parseSessionMcpServers } from './session-mcp.js';
import { decodeRuntimeTranscriptCursor, encodeRuntimeTranscriptCursor } from './transcript.js';
import type {
  RuntimeConversationHistoryPageInput,
  RuntimeConversationHistorySlice,
  RuntimeCreateSessionInput,
  RuntimeSession,
} from './types.js';
import { protectRuntimeWorkflowProject } from './workflow-service.js';
import { generateSessionId, type KodaXSessionData, type KodaXSessionRuntimeInfo } from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { SessionCreationRequest } from './session-service-deps.js';
import type { createSessionLineageMutations } from './session-lineage-mutations.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { createSessionProjection } from './session-projection.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface CreationDependencies {
  readonly mutations: ReturnType<typeof createSessionLineageMutations>;
  readonly service: RuntimeSessionOperations;
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
  readonly projection: ReturnType<typeof createSessionProjection>;
}

export function createSessionCreation(deps: Pick<RuntimeSessionServiceDeps,
  'bus' | 'configHome' | 'integrations' | 'manager' | 'sessionMcpStore' | 'sessionOperations'
  | 'settingsOwner'
>, owners: CreationDependencies) {
  const { bus, configHome, integrations, manager, sessionMcpStore, sessionOperations, settingsOwner } = deps;
  const { sessionCommandError } = owners.mutations;
  const { getTranscriptSnapshot, readSessionCapture } = owners.capture;
  const { toRuntimeSession } = owners.projection;

  const creatingSessionIds = new Set<string>();

  /**
   * A caller-chosen id becomes a file name and the provider-visible
   * X-Session-Id, so it must be a plain portable name. Existing ids are
   * read as stored; only new ones are checked.
   */
  function assertNewSessionId(sessionId: string): void {
    if (/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(sessionId)
      && !sessionId.startsWith("archived-")) return;
    throw sessionCommandError("invalid_params",
      'Session id must be 1-128 letters, digits, "_" or "-", not a reserved device name, and not start with "archived-".');
  }

  async function readLocatedConversationPage(
    input: RuntimeConversationHistoryPageInput, budget: RuntimeReadBudget,
  ): Promise<RuntimeConversationHistorySlice | null> {
    const { readLocatedHistoryPage } = await import('../history-turn.js');
    return readLocatedHistoryPage(input, {
      readPage: (cursor, limit) => owners.service.conversationPage({ sessionId: input.sessionId, cursor, limit }, sessionReadOptionsFromBudget(budget)),
      readSource: async () => {
        const capture = await readSessionCapture(input.sessionId, budget);
        return hostInfrastructure.conversationHistoryFromCapture(capture, () => sessionReadOptionsFromBudget(budget));
      },
      transcriptSource: (revision, index) => {
        const snapshot = getTranscriptSnapshot(input.sessionId, revision, 'transcript');
        return snapshot ? { sourceRevision: snapshot.sourceRevision, entryId: snapshot.entries[index]?.entryId } : undefined;
      },
      readRevision: (key) => manager.storage.readConversationPageRevision(input.sessionId, key, sessionReadOptionsFromBudget(budget)),
      encode: encodeRuntimeTranscriptCursor, decode: decodeRuntimeTranscriptCursor,
      yieldControl: () => yieldToRuntimeReadBudget(budget),
      defaultLimit: DEFAULT_RUNTIME_TRANSCRIPT_PAGE_LIMIT, maximumLimit: MAX_RUNTIME_TRANSCRIPT_PAGE_LIMIT,
    });
  }

  async function createSession(
    input: RuntimeCreateSessionInput,
    creationRequest?: KodaXSessionRuntimeInfo['creationRequest'],
  ): Promise<RuntimeSession> {
    if (input.sessionId !== undefined) assertNewSessionId(input.sessionId);
    if (input.agent !== undefined && typeof input.agent !== "string") {
      throw sessionCommandError("invalid_params", "agent must be the name of an installed Agent.");
    }
    const fixed = parseSessionPolicy(input.policy);
    const asAgent = input.agent === undefined ? undefined : await sessionAsInstalledAgent(configHome, input.agent, fixed);
    const policy = asAgent?.policy ?? fixed;
    const sessionId = input.sessionId ?? (await generateSessionId());
    if (creatingSessionIds.has(sessionId)) {
      throw Object.assign(new Error(`Session already exists: ${sessionId}`), {
        code: "conflict" as const,
      });
    }
    creatingSessionIds.add(sessionId);
    let ownsSessionResources = false;
    let ownsSessionMcpConfig = false;
    try {
      if (input.sessionId !== undefined && (await manager.loadSession(sessionId)) !== null) {
        throw Object.assign(
          new Error(`Session already exists: ${sessionId}`),
          {
            code: "conflict" as const,
          },
        );
      }
      const projectPath = path.resolve(input.projectPath || input.gitRoot || process.cwd());
      const gitRoot = input.gitRoot
        ? path.resolve(input.gitRoot)
        : projectPath;
      const runtimeInfo = buildSessionRuntimeInfo(
        input,
        projectPath,
        gitRoot,
      );
      const explicitTitle = input.title !== undefined && input.title.trim().length > 0;
      const data: KodaXSessionData = {
        messages: [],
        title: input.title ?? "",
        gitRoot: gitRoot ?? "",
        ...(input.tag !== undefined ? { tag: input.tag } : {}),
        runtimeInfo: {
          ...runtimeInfo,
          workModeLocked: false,
          ...(explicitTitle ? { titleSource: "custom" as const } : {}),
          ...(creationRequest !== undefined ? { creationRequest } : {}),
          ...(policy !== undefined ? { policy: { ...policy } } : {}),
        },
        scope: "user",
      };
      const sessionWorkspaceRoot = projectPath ?? gitRoot ?? process.cwd();
      await protectRuntimeWorkflowProject(sessionWorkspaceRoot);
      if (gitRoot !== sessionWorkspaceRoot) await protectRuntimeWorkflowProject(gitRoot);
      if (input.mcpServers !== undefined && Object.keys(input.mcpServers).length > 0) {
        const servers = parseSessionMcpServers(input.mcpServers);
        await integrations.createSession(sessionId, sessionWorkspaceRoot, servers);
        ownsSessionResources = true;
        sessionMcpStore.create(sessionId, sessionWorkspaceRoot, servers, input.draft === true);
        ownsSessionMcpConfig = true;
      }
      bus.prepareSessionEvents(sessionId);
      if (input.draft === true) {
        await manager.storage.createDraft(sessionId, data);
      } else if (input.sessionId === undefined) {
        await manager.storage.createGenerated(sessionId, data);
      } else {
        await manager.storage.save(sessionId, data);
      }
      await settingsOwner.read(sessionId);
      // The Session starts on the model its Agent asks for. That is a setting, so a person may change it later.
      if (asAgent !== undefined && Object.keys(asAgent.settings).length > 0) {
        await settingsOwner.update(sessionId, canonicalizeRuntimeSessionSettingsPatch(asAgent.settings), undefined, () => undefined);
      }
      // A draft is not saved yet, so the storage knows no time for it.
      const session = toRuntimeSession(
        sessionId,
        data,
        manager.storage.knownCreatedAt(sessionId) ?? new Date().toISOString(),
      );
      bus.emit("session.created", session, { sessionId, runId: sessionId });
      return session;
    } catch (error: unknown) {
      const cleanupErrors: unknown[] = [];
      if (ownsSessionResources) {
        try { await integrations.releaseSession(sessionId); }
        catch (cleanupError: unknown) { cleanupErrors.push(cleanupError); }
      }
      if (ownsSessionMcpConfig) {
        try { sessionMcpStore.remove(sessionId); }
        catch (cleanupError: unknown) { cleanupErrors.push(cleanupError); }
      }
      if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], 'Session creation and cleanup failed.');
      throw error;
    } finally {
      creatingSessionIds.delete(sessionId);
    }
  }

  /**
   * The id of a Session a request makes follows from the requestId, so the
   * request sent again meets the Session it made the first time, in this Host
   * process or a later one.
   */
  async function sessionMadeOnce<Made extends RuntimeSession | null>(
    method: "session.create" | "session.fork" | "session.recover",
    requestId: string,
    content: unknown,
    make: (sessionId: string, creationRequest: SessionCreationRequest) => Promise<Made>,
  ): Promise<Made | RuntimeSession> {
    if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 512) {
      throw sessionCommandError("invalid_params", "requestId must be 1-512 characters.");
    }
    const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
    const creationRequest = { requestId, digest: digest(canonicalJson(content)) };
    const sessionId = digest(`${method}:${requestId}`).slice(0, 32);
    return sessionOperations.run(sessionId, async () => {
      const existing = await manager.loadSession(sessionId);
      if (existing === null) return make(sessionId, creationRequest);
      const made = existing.runtimeInfo?.creationRequest;
      if (made?.requestId !== requestId || made.digest !== creationRequest.digest) {
        throw sessionCommandError("conflict", "This requestId already created a Session from a different request.");
      }
      return owners.service.load(sessionId);
    });
  }

  async function createRequestedSession(input: RuntimeCreateSessionInput, requestId: string): Promise<RuntimeSession> {
    if (input.sessionId !== undefined) {
      throw sessionCommandError("invalid_params", "A requestId chooses the Session id; send only one of them.");
    }
    const { requestId: _requestId, ...content } = input;
    return sessionMadeOnce("session.create", requestId, content,
      (sessionId, creationRequest) => createSession({ ...content, sessionId }, creationRequest));
  }
  return {
    assertNewSessionId,
    createSession,
    createRequestedSession,
    readLocatedConversationPage,
    sessionMadeOnce,
  };
}
