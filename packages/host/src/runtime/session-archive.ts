import { buildConversationTitlePrompt, sanitizeSessionTitle, TITLE_TIMEOUT_MS } from '../session-title.js';
import { isSideId } from '../side-chat.js';
import { createSessionArchivedError, normalizeError } from './errors.js';
import { isTerminalRunPhase } from './run-state.js';
import { assertSessionMutationAllowed } from './session-settings.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { cancelPromptCacheWarming } from '@kodax-ai/coding';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionLineageMutations } from './session-lineage-mutations.js';
import type { createSessionTitles } from './session-titles.js';
import type { createSessionProjection } from './session-projection.js';
import type { createSessionSnapshotLifecycle } from './session-snapshot-lifecycle.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface ArchiveDependencies {
  readonly mutations: ReturnType<typeof createSessionLineageMutations>;
  readonly titles: ReturnType<typeof createSessionTitles>;
  readonly service: RuntimeSessionOperations;
  readonly projection: ReturnType<typeof createSessionProjection>;
  readonly snapshotLifecycle: ReturnType<typeof createSessionSnapshotLifecycle>;
}

export function createSessionArchive(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'ensureOpen' | 'integrations' | 'manager' | 'persistence' | 'sessionListChanged'
  | 'sessionMcpStore' | 'sessionOperations' | 'sessionViews' | 'stopBackground' | 'withActorSessionFileMutation'
>, owners: ArchiveDependencies): Pick<RuntimeSessionOperations,
  'rename' | 'archive' | 'unarchive' | 'delete' | 'deleteTemporary' | 'sweepTemporary' | 'scheduleAutoTitle'
> {
  const {
    admission,
    ensureOpen,
    integrations,
    manager,
    persistence,
    sessionListChanged,
    sessionMcpStore,
    sessionOperations,
    sessionViews,
    stopBackground,
    withActorSessionFileMutation,
  } = deps;
  const { deleteSession, sessionCommandError } = owners.mutations;
  const {
    attemptedAutoTitles,
    cancelSessionTitleGeneration,
    generateSessionTitleWithModel,
    scheduleAutoTitle,
  } = owners.titles;
  const { sessionMutationOwner } = owners.projection;
  const { invalidateMaterializedSessionCapture } = owners.snapshotLifecycle;
  return {

    async rename(input) {
      ensureOpen();
      const mutateTitle = manager.storage.mutateTitle;
      if (mutateTitle === undefined) throw new Error('Session storage cannot rename a Session.');
      if (input.title !== undefined) {
        const cleaned = sanitizeSessionTitle(input.title);
        if (!cleaned) {
          throw sessionCommandError('invalid_params', 'Session title must not be empty.');
        }
        cancelSessionTitleGeneration(input.sessionId);
        await sessionOperations.run(input.sessionId, async () => {
          ensureOpen();
          await admission.loadRequired(input.sessionId);
          if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
          const outcome = await mutateTitle.call(manager.storage, input.sessionId, () => ({
            title: cleaned,
            titleSource: 'custom',
          }));
          if (!outcome.found) throw new Error(`Session not found while renaming: ${input.sessionId}`);
        });
        sessionViews.changed(input.sessionId, true);
        sessionListChanged();
        return owners.service.load(input.sessionId);
      }

      if (isSideId(input.sessionId)) {
        throw sessionCommandError('conflict', 'A side conversation title cannot be regenerated automatically.');
      }
      const data = await admission.loadRequired(input.sessionId);
      if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
      if (data.messages.length === 0) {
        throw sessionCommandError('conflict', 'Session has no conversation to summarize yet.');
      }
      cancelSessionTitleGeneration(input.sessionId);
      const before = { title: data.title, titleSource: data.runtimeInfo?.titleSource ?? 'first_input' };
      const promptText = buildConversationTitlePrompt(data.messages);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), TITLE_TIMEOUT_MS);
      timeout.unref?.();
      let generated = '';
      try {
        generated = await generateSessionTitleWithModel(input.sessionId, data, promptText, controller.signal, 'session.rename');
      } catch (error: unknown) {
        throw Object.assign(
          new Error(`Could not regenerate session title: ${normalizeError(error).message}`),
          { code: 'unavailable' as const },
        );
      } finally {
        clearTimeout(timeout);
      }
      if (!generated) {
        throw Object.assign(new Error('Model returned an empty session title.'), { code: 'unavailable' as const });
      }
      await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(input.sessionId);
        if (await manager.storage.isArchived(input.sessionId)) throw createSessionArchivedError(input.sessionId);
        // A title the user typed while the model was working wins over the generated one.
        const outcome = await mutateTitle.call(manager.storage, input.sessionId, (current) => (
          current.titleSource === 'custom' && (current.title !== before.title || before.titleSource !== 'custom')
            ? undefined
            : { title: generated, titleSource: 'custom' }
        ));
        if (!outcome.found) throw new Error(`Session not found while renaming: ${input.sessionId}`);
      });
      sessionViews.changed(input.sessionId, true);
      sessionListChanged();
      return owners.service.load(input.sessionId);
    },

    async archive(sessionId) {
      cancelSessionTitleGeneration(sessionId);
      await sessionOperations.run(sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(sessionId);
        // Archiving names a state, so a repeat finds it reached and changes nothing.
        if (await manager.storage.isArchived(sessionId)) return;
        await assertSessionMutationAllowed(sessionId, sessionMutationOwner);
        // An archived Session cannot run a turn, so nothing would hear its background work end.
        await stopBackground({ sessionId });
        await withActorSessionFileMutation(
          sessionId,
          "archive",
          async (ownerId) => {
            if (!ownerId) {
              throw new Error(`Actor owner is unavailable for Session archive: ${sessionId}`);
            }
            const ok = await manager.storage.archiveOwned(sessionId, ownerId);
            if (!ok) {
              throw new Error(
                `Session not found or not archived: ${sessionId}`,
              );
            }
          },
        );
        // Archived Sessions release their live per-Session MCP resources;
        // the persisted record stays for the unarchive rebuild.
        await integrations.releaseSession(sessionId);
        cancelPromptCacheWarming(sessionId);
        invalidateMaterializedSessionCapture(sessionId);
      });
      sessionListChanged();
    },

    async unarchive(sessionId) {
      await sessionOperations.run(sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(sessionId);
        if (!(await manager.storage.isArchived(sessionId))) return;
        await assertSessionMutationAllowed(sessionId, sessionMutationOwner);
        await withActorSessionFileMutation(
          sessionId,
          "unarchive",
          async (ownerId) => {
            if (!ownerId) {
              throw new Error(`Actor owner is unavailable for Session unarchive: ${sessionId}`);
            }
            const ok = await manager.storage.unarchiveOwned(sessionId, ownerId);
            if (!ok) {
              throw new Error(
                `Session not found or not unarchived: ${sessionId}`,
              );
            }
          },
        );
        await sessionMcpStore.rebuild(sessionId);
        invalidateMaterializedSessionCapture(sessionId);
      });
      sessionListChanged();
    },

    async delete(sessionId) {
      cancelSessionTitleGeneration(sessionId);
      attemptedAutoTitles.delete(sessionId);
      const side = persistence.sideChats.get(sessionId);
      if (!side) {
        await deleteSession(sessionId, false);
        sessionListChanged();
        return;
      }
      await sessionOperations.run(side.parent, async () => {
        await deleteSession(sessionId, false);
        persistence.sideChats.remove(side);
        sessionViews.changed(side.parent, true);
      });
    },
    deleteTemporary: (sessionId, options) => deleteSession(sessionId, true, options),
    async sweepTemporary(options = {}) {
      const DEFAULT_ORPHAN_TEMPORARY_IDLE_MS = 10 * 60 * 1000;
      const minIdleMs = options.minIdleMs ?? DEFAULT_ORPHAN_TEMPORARY_IDLE_MS;
      const signal = options.signal;
      if (signal?.aborted) return 0;
      const summaries = await manager.storage.list(undefined, {
        includeArchived: true,
        limit: Number.MAX_SAFE_INTEGER,
      });
      const temporaryCandidates = summaries.filter((summary) =>
        summary.runtimeInfo?.temporary === true && admission.admitsSummary(summary),
      );
      if (temporaryCandidates.length === 0) return 0;
      const persistedRuns = await persistence.loadRunStatusesAsync();
      const sessionsWithActiveRuns = new Set<string>();
      const sessionsWithTerminalRuns = new Set<string>();
      for (const persisted of persistedRuns) {
        const { status, actor } = persisted;
        if (isTerminalRunPhase(status.phase)) {
          // Independent actor runs live on caller-owned temporary Sessions
          // and must not trigger 0ms post-settlement reclamation.
          if (actor === undefined) sessionsWithTerminalRuns.add(status.sessionId);
        } else {
          sessionsWithActiveRuns.add(status.sessionId);
        }
      }
      const now = Date.now();
      let removed = 0;
      for (const summary of temporaryCandidates) {
        if (signal?.aborted) break;
        const sessionId = summary.id;
        if (sessionViews.isObserved(sessionId)) continue;
        if (sessionsWithActiveRuns.has(sessionId)) continue;
        if (await sessionMutationOwner(sessionId) !== undefined) continue;
        if (!sessionsWithTerminalRuns.has(sessionId) && minIdleMs > 0) {
          const activityTs = summary.lastMessageAt ?? summary.createdAt;
          const parsedTs = activityTs === undefined ? Number.NaN : Date.parse(activityTs);
          if (!Number.isFinite(parsedTs) || now - parsedTs < minIdleMs) continue;
        }
        try {
          if (await deleteSession(sessionId, true) === 'deleted') removed += 1;
        } catch (error: unknown) {
          if (isRecord(error) && error.code === 'not_found') continue;
          emitKodaXDiagnostic({
            source: 'runtime.temporary-session',
            level: 'warn',
            message: `Orphan temporary Session sweep failed: ${sessionId}`,
            detail: normalizeError(error),
          });
        }
      }
      return removed;
    },
    scheduleAutoTitle,
  };
}
