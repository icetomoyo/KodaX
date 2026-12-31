import { normalizeError } from './errors.js';
import { encodeRuntimeTranscriptCursor } from './transcript.js';
import type { RuntimeConversationHistorySlice, RuntimeSession } from './types.js';
import { emitKodaXDiagnostic, sessionMetadataRevision } from '@kodax-ai/agent';
import { type KodaXSessionData } from '@kodax-ai/coding';
import type { ClientSessionPolicy } from '@kodax-ai/coding/client-contract';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { PreparedConversationPage } from './session-service-deps.js';

export function createSessionProjection(deps: Pick<RuntimeSessionServiceDeps,
  'activeCompactions' | 'activeRunOwner' | 'executionFacts' | 'manager' | 'persistence' | 'settingsOwner'
>) {
  const { activeCompactions, activeRunOwner, executionFacts, manager, persistence } = deps;

  // FEATURE_298 T31 — in-flight manual compactions register occupancy so
  // same-Session writers reject with the standard busy conflict instead of
  // interleaving with the ungated compaction model call.
  const sessionMutationOwner = async (
    sessionId: string,
  ): Promise<"local" | "foreign" | undefined> =>
    activeCompactions.has(sessionId) ? "local" : activeRunOwner(sessionId);
  // Runs after the Session file is gone: a failure only leaves the leftovers
  // every delete left before, so it is reported instead of failing the delete.
  const removeDeletedSessionRuntimeState = (sessionId: string): void => {
    const steps = [
      () => persistence.removeDeletedSessionState(sessionId),
      () => executionFacts.deleted(sessionId),
    ];
    for (const step of steps) {
      try { step(); } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.sessions",
          level: "warn",
          message: "Deleted Session runtime state was partly retained.",
          detail: { sessionId, error: normalizeError(error).message },
        });
      }
    }
  };
  const withExecutionCwd = <T extends RuntimeSession>(session: T): T => {
    const override = deps.settingsOwner.executionCwd(session.id);
    return override ? { ...session, executionCwd: override } : session;
  };

  const toRuntimeSession = (
    id: string,
    data: KodaXSessionData,
    createdAt = manager.storage.knownCreatedAt(id),
  ): RuntimeSession => withExecutionCwd({
    id,
    ...persistence.sideChats.metadata(id),
    metadataRevision: sessionMetadataRevision(id, data),
    title: data.title,
    ...(data.runtimeInfo?.titleSource ? { titleSource: data.runtimeInfo.titleSource } : {}),
    msgCount: data.messages.length,
    ...(data.runtimeInfo?.executionCwd ? { executionCwd: data.runtimeInfo.executionCwd } : {}),
    ...(data.tag ? { tag: data.tag } : {}),
    ...(data.gitRoot ? { gitRoot: data.gitRoot } : {}),
    ...(data.runtimeInfo?.workspaceRoot
      ? { workspaceRoot: data.runtimeInfo.workspaceRoot }
      : {}),
    ...(data.runtimeInfo?.surface ? { surface: data.runtimeInfo.surface } : {}),
    ...(data.runtimeInfo?.branch ? { branch: data.runtimeInfo.branch } : {}),
    ...(data.runtimeInfo?.workspaceKind ? { workspaceKind: data.runtimeInfo.workspaceKind } : {}),
    ...(data.runtimeInfo?.profileId
      ? { profileId: data.runtimeInfo.profileId }
      : {}),
    // Shown as stored. Only a Run reads it strictly, so a Session stays readable whatever it holds.
    ...(data.runtimeInfo?.policy !== undefined
      ? { policy: structuredClone(data.runtimeInfo.policy) as ClientSessionPolicy } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(data.lastMessageAt !== undefined ? { lastMessageAt: data.lastMessageAt } : {}),
  });
  const toRuntimeConversationPage = (
    prepared: PreparedConversationPage,
  ): RuntimeConversationHistorySlice => ({
    revision: prepared.revision,
    sourceRevision: prepared.sourceRevision,
    status: prepared.status,
    issues: prepared.issues,
    entries: prepared.entries,
    hasMore: prepared.hasMore,
    ...(prepared.newerStart !== undefined ? { newerCursor: 'newer.' + encodeRuntimeTranscriptCursor({
      kind: 'conversation_cache_page', view: 'conversation', revision: prepared.revision, end: prepared.newerStart,
    }) } : {}),
    ...(prepared.nextEnd !== undefined
      ? {
          nextCursor: encodeRuntimeTranscriptCursor({
            kind: "conversation_cache_page",
            view: "conversation",
            revision: prepared.revision,
            end: prepared.nextEnd,
          }),
        }
      : {}),
  });
  return {
    withExecutionCwd,
    toRuntimeSession,
    sessionMutationOwner,
    removeDeletedSessionRuntimeState,
    toRuntimeConversationPage,
  };
}
