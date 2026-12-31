import { type SideBinding, sideRequester } from '../side-chat.js';
import { assertDeleteSucceeded, assertSessionMutationAllowed } from './session-settings.js';
import { isRecord } from './validation.js';
import { protectRuntimeWorkflowProject } from './workflow-service.js';
import { emitKodaXDiagnostic, type KodaXGoalEventType, type KodaXGoalState, type KodaXSessionLineage } from '@kodax-ai/agent';
import { type KodaXSessionData, planGoalTransition } from '@kodax-ai/coding';
import type { ClientLineageSummary } from '@kodax-ai/coding/client-contract';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionSnapshotLifecycle } from './session-snapshot-lifecycle.js';
import type { createSessionProjection } from './session-projection.js';

interface MutationsDependencies {
  readonly snapshotLifecycle: ReturnType<typeof createSessionSnapshotLifecycle>;
  readonly projection: ReturnType<typeof createSessionProjection>;
}

export function createSessionLineageMutations(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'bus' | 'ensureOpen' | 'integrations' | 'manager' | 'onSessionDeleted'
  | 'persistence' | 'sessionMcpStore' | 'sessionOperations' | 'sessionViews' | 'settingsOwner'
  | 'withActorSessionFileMutation'
>, owners: MutationsDependencies) {
  const {
    admission,
    bus,
    ensureOpen,
    integrations,
    manager,
    onSessionDeleted,
    persistence,
    sessionMcpStore,
    sessionOperations,
    sessionViews,
    settingsOwner,
    withActorSessionFileMutation,
  } = deps;
  const { invalidateMaterializedSessionCapture } = owners.snapshotLifecycle;
  const { removeDeletedSessionRuntimeState, sessionMutationOwner } = owners.projection;

  const mutateActiveSession = <T>(
    sessionId: string,
    mutation: (data: KodaXSessionData, ownerId?: string) => Promise<T>,
  ): Promise<T> =>
    sessionOperations.run(sessionId, async () => {
      ensureOpen();
      const data = await admission.loadExecutable(sessionId);
      try {
        return await withActorSessionFileMutation(
          sessionId,
          "mutate",
          (ownerId) => mutation(data, ownerId),
        );
      } finally {
        invalidateMaterializedSessionCapture(sessionId);
      }
    });

  function toClientLineageSummary(
    lineage: KodaXSessionLineage,
  ): ClientLineageSummary {
    return {
      activeEntryId: lineage.activeEntryId,
      entries: lineage.entries.map((entry) => ({
        id: entry.id,
        parentId: entry.parentId,
        type: entry.type,
        timestamp: entry.timestamp,
        ...(entry.type === 'message' ? { role: entry.message.role,
          preview: (typeof entry.message.content === 'string' ? entry.message.content : '[complex content]').replace(/\s+/g, ' ').slice(0, 160) }
          : 'summary' in entry && typeof entry.summary === 'string' ? { preview: entry.summary.slice(0, 160) } : {}),
        ...(entry.type === "label"
          ? {
              ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
              ...(entry.label !== undefined ? { label: entry.label } : {}),
            }
          : {}),
        ...(entry.type === "rewind_marker"
          ? {
              ...(entry.targetId !== undefined ? { targetId: entry.targetId } : {}),
              ...(entry.truncatedCount !== undefined ? { truncatedCount: entry.truncatedCount } : {}),
            }
          : {}),
      })),
    };
  }

  /**
   * FEATURE_298 T10: the shared derivation seam for both strategies (fork and
   * recovery seed) — the derived Session carries the source's effective
   * settings under its own id and records its provenance as a Host notice.
   */
  async function finalizeDerivedSession(
    sessionId: string,
    sourceSessionId: string,
    verb: "Forked" | "Recovered",
  ): Promise<void> {
    const settings = await settingsOwner.read(sourceSessionId);
    await protectRuntimeWorkflowProject(settings.value.executionCwd);
    await persistence.saveSessionSettingsVersioned(sessionId, settings);
    const notice = await manager.appendClientNotice(sessionId, {
      content: `${verb} from session ${sourceSessionId}.`,
      source: "session-derivation",
    });
    if (notice === null) {
      throw sessionCommandError(
        "conflict",
        `Failed to record the derivation notice for ${sessionId}.`,
      );
    }
  }

  /** `conflict` names which conflict, so a client can tell it from the others under the same code. */
  function sessionCommandError<T extends "conflict" | "invalid_params">(
    code: T,
    message: string,
    conflict?: string,
  ): Error & { readonly code: T } {
    return Object.assign(new Error(message), { code, ...(conflict !== undefined ? { data: { conflict } } : {}) });
  }

  /**
   * Session goal commands (FEATURE_298 T32): the Host owns the lineage write,
   * serialized under the session gate so concurrent modifications keep an
   * explicit order. Goal commands never start or resurrect Runs.
   */
  const mutateGoal = <T extends KodaXGoalState | null>(
    sessionId: string,
    mutate: (lineage: KodaXSessionLineage) => {
      readonly goal: T;
      readonly lineage: KodaXSessionLineage;
    },
  ): Promise<T> =>
    mutateActiveSession(sessionId, async (data) => {
      await assertSessionMutationAllowed(sessionId, sessionMutationOwner);
      if (data.lineage === undefined) {
        throw sessionCommandError(
          "conflict",
          "Session lineage is unavailable for goal commands.",
        );
      }
      const result = mutate(data.lineage);
      data.lineage = result.lineage;
      await manager.storage.save(sessionId, data);
      return result.goal;
    });

  const mutateGoalTransition = (
    sessionId: string,
    event: Extract<KodaXGoalEventType, "paused" | "resumed">,
    tokenBudget?: number,
  ): Promise<KodaXGoalState> =>
    mutateGoal(sessionId, (lineage) => {
      const plan = planGoalTransition(lineage, event, tokenBudget);
      if (!plan.ok) throw sessionCommandError("conflict", plan.message);
      return { goal: plan.goal, lineage: plan.lineage };
    });

  // An unreadable binding file must not make its parent undeletable: set it aside, report it, and remove the side Sessions it named.
  const readSideChildrenForDelete = async (parent: string) => {
    try {
      return persistence.sideChats.forParent(parent);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.sessions",
        level: "error",
        message: "Side chat bindings were unreadable and have been set aside.",
        detail: { sessionId: parent, evidence: persistence.sideChats.quarantine(parent), error },
      });
      const prefix = persistence.sideChats.idPrefix(parent);
      for (const orphan of (await manager.storage.list(undefined, { includeArchived: true })).filter(item => item.id.startsWith(prefix))) {
        await manager.storage.delete(orphan.id);
        settingsOwner.release(orphan.id);
        sessionMcpStore.remove(orphan.id);
        onSessionDeleted(orphan.id);
        removeDeletedSessionRuntimeState(orphan.id);
      }
      return [];
    }
  };

  // The binding goes even when the half-built Session cannot be removed, so the failure that led here is the one reported.
  const discardSide = async (binding: SideBinding): Promise<void> => {
    try {
      await manager.storage.delete(binding.id);
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "runtime.sessions",
        level: "error",
        message: "A half-opened side chat could not be removed.",
        detail: { sessionId: binding.id, error },
      });
    }
    persistence.sideChats.remove(binding);
  };

  const ABORT_TEMPORARY_DELETE_OBSERVED = Symbol('abort-temporary-delete-observed');

  const deleteSession = async (
    sessionId: string,
    temporaryOnly: boolean,
    options?: { readonly ignoreObserved?: boolean },
  ): Promise<'deleted' | 'observed' | 'skipped'> => {
    const ignoreObserved = options?.ignoreObserved === true;
    const isBlockedByObserver = (): boolean =>
      temporaryOnly && !ignoreObserved && sessionViews.isObserved(sessionId);
    return sessionOperations.run(sessionId, async () => {
      if (!temporaryOnly) ensureOpen();
      if (isBlockedByObserver()) return 'observed';
      const session = await admission.loadRequired(sessionId);
      if (temporaryOnly && session.runtimeInfo?.temporary !== true) return 'skipped';
      if (isBlockedByObserver()) return 'observed';
      await assertSessionMutationAllowed(sessionId, sessionMutationOwner);
      if (isBlockedByObserver()) return 'observed';
      const children = await readSideChildrenForDelete(sessionId);
      for (const child of children) await assertSessionMutationAllowed(child.id, sessionMutationOwner);
      for (const child of children) {
        if (child.preparing) await manager.storage.delete(child.id);
        else await sideRequester.exit(() => deleteSession(child.id, false));
        persistence.sideChats.remove(child);
      }
      await sessionViews.flush(sessionId);
      if (isBlockedByObserver()) return 'observed';
      try {
        await withActorSessionFileMutation(sessionId, "delete", async (ownerId) => {
          // Throw a sentinel rather than returning early so actorRegistry keeps
          // the live Actor owner intact instead of disposing it without deletion.
          if (isBlockedByObserver()) throw ABORT_TEMPORARY_DELETE_OBSERVED;
          if (!ownerId) {
            throw new Error(`Actor owner is unavailable for Session deletion: ${sessionId}`);
          }
          const running = (await manager.listRunningSessions()).find(
            (instance) => instance.sessionId === sessionId,
          );
          if (isBlockedByObserver()) throw ABORT_TEMPORARY_DELETE_OBSERVED;
          if (running) {
            assertDeleteSucceeded(sessionId, {
              error: {
                code: "session_running",
                runningProcess: {
                  pid: running.pid,
                  startedAt: running.startedAt,
                },
              },
            });
          }
          if (isBlockedByObserver()) throw ABORT_TEMPORARY_DELETE_OBSERVED;
          await integrations.releaseSession(sessionId);
          await sessionViews.withDeletionFence(sessionId, async () => {
            bus.retireSessionEvents(sessionId);
            try {
              await manager.storage.deleteOwned(sessionId, ownerId);
            } catch (error: unknown) {
              if (
                isRecord(error)
                && (
                  error.code === "actor_owner_conflict"
                  || error.code === "actor_owner_unknown"
                )
              ) {
                throw error;
              }
              emitKodaXDiagnostic({
                source: "runtime.sessions",
                level: "error",
                message: "Owned Session deletion failed.",
                detail: { sessionId, error },
              });
              assertDeleteSucceeded(sessionId, {
                error: { code: "delete_failed" },
              });
            }
            // Clear cached Session view before releasing the deletion fence so
            // any observe() queued behind the fence hits disk and gets not_found.
            sessionViews.release(sessionId);
          });
        });
      } catch (error: unknown) {
        if (error === ABORT_TEMPORARY_DELETE_OBSERVED) return 'observed';
        throw error;
      }
      invalidateMaterializedSessionCapture(sessionId);
      settingsOwner.release(sessionId);
      sessionMcpStore.remove(sessionId);
      onSessionDeleted(sessionId);
      // After onSessionDeleted: releasing the input queue rewrites an empty pending file.
      removeDeletedSessionRuntimeState(sessionId);
      return 'deleted';
    });
  };
  return {
    sessionCommandError,
    finalizeDerivedSession,
    discardSide,
    mutateActiveSession,
    mutateGoal,
    mutateGoalTransition,
    toClientLineageSummary,
    deleteSession,
  };
}
