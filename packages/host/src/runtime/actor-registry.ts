import { isRuntimeActorOwnerAlive, type RuntimeActorOwnerLiveness } from '../runtime-actor-owner-liveness.js';
import { sessionAgentContext } from './agent-service.js';
import { createRuntimeConflictError, createSessionArchivedError, sessionNotFoundError } from './errors.js';
import type { RuntimeAgentActorRegistry, RuntimeSessionAdmission } from './internal-types.js';
import { retryChangedPreflightRead } from './session-admission.js';
import type { RuntimeIdentity } from './types.js';
import type {
  AgentActorClient,
  AgentActorSnapshot,
  AgentActorStore,
  AgentControllerHealth,
  AgentDispatchContext,
  AgentEvent,
  AgentExecutorPlane,
  AgentTreeSnapshot,
} from '@kodax-ai/agent';
import { CodingActorSession, createExternalActorTurnExecutor } from '@kodax-ai/coding';
import type { SessionManager } from '../headless.js';
import { randomUUID } from 'node:crypto';

export function createRuntimeAgentActorRegistry(
  sessionManager: SessionManager,
  identity: RuntimeIdentity,
  ownerLiveness: RuntimeActorOwnerLiveness,
  admission: RuntimeSessionAdmission,
  plane?: AgentExecutorPlane,
  defaultContext?: AgentDispatchContext,
  onHealthChanged?: (
    sessionId: string,
    health: AgentControllerHealth,
  ) => void,
  onEventCommitted?: (sessionId: string, root: AgentActorClient, event: AgentEvent) => void,
  canResumeCheckpointOwner?: (ownerRunId: string) => boolean,
): RuntimeAgentActorRegistry {
  const sessions = new Map<string, Promise<CodingActorSession>>();
  const ready = new Map<string, CodingActorSession>();
  const rebuilds = new Map<string, Promise<CodingActorSession | undefined>>();
  let closed = false;

  const openSession = async (
    sessionId: string,
    maxConcurrentThreads: number | undefined,
    retiredOwnerId?: string,
  ): Promise<CodingActorSession> => {
    const store: AgentActorStore = {
      eligibilityTimeoutMs: sessionManager.storage.actorSnapshotEligibilityTimeoutMs,
      async load(): Promise<AgentActorSnapshot | undefined> {
        return (await sessionManager.storage.peek(sessionId))?.actorSnapshot;
      },
      beginSave(snapshot, expectedRevision) {
        return sessionManager.storage.beginActorSnapshotSave(
          sessionId,
          snapshot,
          expectedRevision,
        );
      },
      save(snapshot, expectedRevision) {
        return sessionManager.storage.saveActorSnapshot(
          sessionId,
          snapshot,
          expectedRevision,
        );
      },
    };
    const session = new CodingActorSession({
      historyStorage: sessionManager.storage,
      sessionId,
      store,
      childrenOutliveRun: true,
      maxConcurrentThreadsPerSession: maxConcurrentThreads,
      owner: {
        ownerId: `actor_${randomUUID().replace(/-/g, "")}`,
        runtimeId: identity.runtimeId,
        pid: process.pid,
        startedAt: identity.startedAt,
        livenessId: ownerLiveness.id,
        livenessPort: ownerLiveness.port,
      },
      // The controller this one replaces is fenced and can no longer write
      // under its owner, so its owner record counts as dead.
      isOwnerAlive: (owner) => owner.ownerId !== retiredOwnerId && isRuntimeActorOwnerAlive(owner),
      // Only the registered controller (or the first one being claimed)
      // reports health; a replaced controller must not fence later Runs.
      onHealthChanged: (health) => {
        const registered = ready.get(sessionId);
        if (registered === undefined || registered === session) onHealthChanged?.(sessionId, health);
      },
      onEventCommitted: (event): void => onEventCommitted?.(sessionId, session.rootControl(), event),
      canResumeCheckpointOwner,
      ...(plane
        ? {
            executor: createExternalActorTurnExecutor({
              plane,
              context: sessionAgentContext(defaultContext, sessionId),
            }),
          }
        : {}),
    });
    try {
      await session.initialize();
      return session;
    } catch (error: unknown) {
      if (!session.ownsDurableFence()) throw error;
      try {
        await session.close("Actor initialization cleanup");
      } catch (cleanupError: unknown) {
        throw new AggregateError(
          [error, cleanupError],
          `Actor session ${sessionId} initialization and owner cleanup both failed.`,
        );
      }
      throw error;
    }
  };

  const claimSession = (
    sessionId: string,
    maxConcurrentThreads?: number,
  ): Promise<CodingActorSession> => {
    if (closed) return Promise.reject(new Error("KodaX runtime is closed"));
    const existing = sessions.get(sessionId);
    if (existing) {
      return existing.then((session) => {
        const actual = session.rootControl().list().maxConcurrentThreads;
        if (
          maxConcurrentThreads !== undefined &&
          maxConcurrentThreads !== actual
        ) {
          throw new Error(
            `Actor concurrency for ${sessionId} is already ${actual}; cannot change it to ${maxConcurrentThreads}.`,
          );
        }
        return session;
      });
    }
    const created = (async () => {
      const data = await sessionManager.storage.peek(sessionId);
      if (!data) throw sessionNotFoundError(sessionId);
      admission.assertCachedIdentity(sessionId, data.runtimeInfo ?? {});
      const persistedMax = data.actorSnapshot?.maxConcurrentThreads;
      if (
        persistedMax !== undefined &&
        maxConcurrentThreads !== undefined &&
        persistedMax !== maxConcurrentThreads
      ) {
        throw new Error(
          `Persisted Actor concurrency for ${sessionId} is ${persistedMax}; requested ${maxConcurrentThreads}.`,
        );
      }
      const session = await openSession(sessionId, maxConcurrentThreads ?? persistedMax);
      ready.set(sessionId, session);
      onHealthChanged?.(sessionId, session.health());
      return session;
    })();
    sessions.set(sessionId, created);
    void created.catch(() => sessions.delete(sessionId));
    return created;
  };

  const rebuildSession = async (
    sessionId: string,
    stale: CodingActorSession,
  ): Promise<CodingActorSession | undefined> => {
    if (closed) throw new Error("KodaX runtime is closed");
    if (ready.get(sessionId) !== stale) return ready.get(sessionId);
    const rebuilt = await openSession(
      sessionId,
      stale.rootControl().list().maxConcurrentThreads,
      stale.ownerId(),
    );
    if (closed) {
      await rebuilt.close("KodaX runtime closed during Actor rebuild");
      throw new Error("KodaX runtime is closed");
    }
    if (ready.get(sessionId) !== stale) {
      // The Session was removed meanwhile; its store is gone.
      rebuilt.disposeAfterStoreRemoval("Actor rebuild superseded");
      return ready.get(sessionId);
    }
    ready.set(sessionId, rebuilt);
    sessions.set(sessionId, Promise.resolve(rebuilt));
    stale.disposeAfterStoreRemoval("Actor tree reclaimed by a rebuilt controller");
    onHealthChanged?.(sessionId, rebuilt.health());
    return rebuilt;
  };

  const forSession = async (
    sessionId: string,
    maxConcurrentThreads?: number,
  ): Promise<CodingActorSession> => {
    const pending = claimSession(sessionId, maxConcurrentThreads);
    const registered = sessions.get(sessionId);
    const session = await pending;
    if (!(await sessionManager.storage.isArchived(sessionId))) return session;
    await session.close("archived Session execution rejected");
    ready.delete(sessionId);
    if (sessions.get(sessionId) === registered) sessions.delete(sessionId);
    throw createSessionArchivedError(sessionId);
  };

  return {
    ownsAdmittedSession(sessionId) {
      // Only initialized controllers enter ready, after Session admission.
      return !closed && ready.get(sessionId)?.ownsDurableFence() === true;
    },
    async quiesceClient(principalId) {
      const results = await Promise.all([...ready.values()].map(session => session.quiesceClient(principalId)));
      return { turns: results.flatMap(result => result.turns), unsettledTurnIds: results.flatMap(result => result.unsettledTurnIds) };
    },
    forSession,
    async root(sessionId) {
      return (await forSession(sessionId)).rootControl();
    },
    async activeTurns(admits, signal) {
      signal?.throwIfAborted();
      const storage = sessionManager.storage;
      const sessionIds = await retryChangedPreflightRead(() => storage.listActiveSessionIds(), signal);
      const snapshots: Array<{ sessionId: string; snapshot: Pick<AgentTreeSnapshot, 'actors'> } | undefined> = [];
      const ACTIVE_TURNS_BATCH_SIZE = 16;
      for (let index = 0; index < sessionIds.length; index += ACTIVE_TURNS_BATCH_SIZE) {
        signal?.throwIfAborted();
        snapshots.push(...await Promise.all(sessionIds.slice(index, index + ACTIVE_TURNS_BATCH_SIZE).map(async (sessionId) => {
          signal?.throwIfAborted();
          const existing = sessions.get(sessionId);
          if (existing) {
            // Claimed controllers already passed admission and own the live
            // Actor authority, including while their durable save is pending.
            const session = await existing;
            // A fenced controller commits nothing more; restart recovery owns
            // its turns, like a dead owner's below. Counting them would keep
            // the Host from ever stopping.
            if (session.health().state === 'unknown') return undefined;
            return { sessionId, snapshot: session.rootControl().list() };
          }
          const metadata = await retryChangedPreflightRead(
            () => storage.readActorMetadata(sessionId, { signal }),
            signal,
          );
          signal?.throwIfAborted();
          // Removed after the inventory was taken: no turns remain to count.
          if (metadata === undefined) return undefined;
          if (!admits(metadata)) return undefined;
          const actorSnapshot = metadata.actorSnapshot;
          if (!actorSnapshot) return undefined;
          if (
            actorSnapshot.schemaVersion === 2
            && actorSnapshot.owner !== undefined
            && !await isRuntimeActorOwnerAlive(actorSnapshot.owner)
          ) {
            return undefined;
          }
          return {
            sessionId,
            snapshot: actorSnapshot,
          };
        })));
        if (index + ACTIVE_TURNS_BATCH_SIZE < sessionIds.length) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
      signal?.throwIfAborted();
      return snapshots.flatMap((entry) => {
        if (!entry) return [];
        const { sessionId, snapshot } = entry;
        return snapshot.actors.flatMap((actor) =>
          actor.currentTurnId && actor.path !== "/root"
            ? [
                {
                  sessionId,
                  actorPath: actor.path,
                  turnId: actor.currentTurnId,
                  kind: actor.kind,
                },
              ]
            : [],
        );
      });
    },
    async mutateSessionFile(sessionId, operation, mutation) {
      if (closed) throw new Error("KodaX runtime is closed");
      const pending = sessions.get(sessionId) ?? claimSession(sessionId);
      const session = await pending;
      const root = session.rootControl();
      const snapshot = root.list();
      if (
        operation === "mutate"
        && await sessionManager.storage.isArchived(sessionId)
      ) {
        await session.close("archived Session mutation rejected");
        ready.delete(sessionId);
        if (sessions.get(sessionId) === pending) sessions.delete(sessionId);
        throw createSessionArchivedError(sessionId);
      }
      const hasActiveActor = snapshot.actors.some(
        (actor) => actor.currentTurnId !== undefined,
      );
      if (
        (operation === "archive" || operation === "unarchive")
        && hasActiveActor
      ) {
        throw createRuntimeConflictError(
          `Session has active Agent turns and cannot be moved: ${sessionId}`,
          snapshot.revision,
        );
      }
      if (operation === "delete" && hasActiveActor) {
        await session.quiesce("session deleted");
      }
      const result = await mutation(session.ownerId());
      if (operation === "delete") {
        session.disposeAfterStoreRemoval("session deleted");
      } else if (operation !== "mutate") {
        await session.close(`session ${operation}d`);
      }
      if (
        operation !== "mutate"
        && sessions.get(sessionId) === pending
      ) {
        sessions.delete(sessionId);
        ready.delete(sessionId);
      }
      return result;
    },
    rebuild(sessionId, stale) {
      const inflight = rebuilds.get(sessionId);
      if (inflight) return inflight;
      const rebuilding = rebuildSession(sessionId, stale)
        .finally(() => rebuilds.delete(sessionId));
      rebuilds.set(sessionId, rebuilding);
      return rebuilding;
    },
    async close(reason) {
      closed = true;
      const settled = await Promise.allSettled([...sessions.values()]);
      const closeResults = await Promise.allSettled(
        settled.flatMap((result) =>
          result.status === "fulfilled" ? [result.value.close(reason)] : [],
        ),
      );
      const errors = closeResults.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, "Actor registry cleanup failed.");
      }
      sessions.clear();
      ready.clear();
    },
  };
}
