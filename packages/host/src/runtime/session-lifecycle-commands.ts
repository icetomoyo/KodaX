import { parseSessionPolicy } from '../session-policy.js';
import { isSideId } from '../side-chat.js';
import { createSessionArchivedError } from './errors.js';
import { authoritativeSessionRun } from './run-state.js';
import { awaitRuntimeReadOperation, createRuntimeReadBudget, sessionReadOptionsFromBudget } from './session-admission.js';
import { assertSessionMutationAllowed, canonicalJson } from './session-settings.js';
import { toRuntimeSessionSummary } from './session-summary.js';
import { promoteSessionMetadata } from '@kodax-ai/agent';
import { cancelPromptCacheWarming } from '@kodax-ai/coding';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionCreation } from './session-creation.js';
import type { createSessionProjection } from './session-projection.js';
import type { createSessionSnapshotLifecycle } from './session-snapshot-lifecycle.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface LifecycleDependencies {
  readonly creation: ReturnType<typeof createSessionCreation>;
  readonly projection: ReturnType<typeof createSessionProjection>;
  readonly snapshotLifecycle: ReturnType<typeof createSessionSnapshotLifecycle>;
  readonly service: RuntimeSessionOperations;
}

export function createSessionLifecycleCommands(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'attachLastRun' | 'cancel' | 'chargeGoal' | 'ensureOpen' | 'identity'
  | 'listRuns' | 'manager' | 'recoveries' | 'schedules' | 'sessionListChanged' | 'sessionOperations'
  | 'sessionViews' | 'sessionMcpStore' | 'stopBackground' | 'withActorSessionFileMutation'
>, owners: LifecycleDependencies): Pick<RuntimeSessionOperations,
  'cancel' | 'stopBackground' | 'chargeGoal' | 'schedules' | 'create' | 'promote' | 'updatePolicy'
  | 'updateMcpServers' | 'readPromotion' | 'load' | 'list' | 'readSummary' | 'attachLastRun' | 'status'
> {
  const {
    admission,
    attachLastRun,
    cancel,
    chargeGoal,
    ensureOpen,
    identity,
    listRuns,
    manager,
    recoveries,
    schedules,
    sessionListChanged,
    sessionOperations,
    sessionViews,
    stopBackground,
    withActorSessionFileMutation,
  } = deps;
  const { createRequestedSession, createSession } = owners.creation;
  const { sessionMutationOwner, toRuntimeSession, withExecutionCwd } = owners.projection;
  const { invalidateMaterializedSessionCapture } = owners.snapshotLifecycle;
  return {
    cancel,
    stopBackground,
    chargeGoal,
    schedules,
    async create(input = {}) {
      ensureOpen();
      admission.assertCreate(input);
      return input.requestId === undefined ? createSession(input) : createRequestedSession(input, input.requestId);
    },

    async promote(input) {
      const request = structuredClone(input);
      await sessionOperations.run(request.sessionId, async () => {
        ensureOpen();
        const current = await admission.loadRequired(request.sessionId);
        if (current.runtimeInfo?.sessionPromotion?.sessionId === request.sessionId) {
          promoteSessionMetadata(request.sessionId, current, request);
          return;
        }
        await assertSessionMutationAllowed(request.sessionId, sessionMutationOwner);
        if (await manager.storage.isArchived(request.sessionId)) throw createSessionArchivedError(request.sessionId);
        await withActorSessionFileMutation(request.sessionId, 'mutate', async ownerId => {
          if (!await manager.storage.promoteOwned(request.sessionId, ownerId, request)) throw new Error('Session no longer exists.');
        });
        invalidateMaterializedSessionCapture(request.sessionId);
        cancelPromptCacheWarming(request.sessionId);
      });
      sessionViews.changed(request.sessionId, true);
      sessionListChanged({ channel: 'sessions', sessionId: request.sessionId });
      return { requestId: request.requestId, session: await owners.service.load(request.sessionId) };
    },

    updateMcpServers(sessionId, servers) {
      return sessionOperations.run(sessionId, async () => {
        ensureOpen();
        const session = await admission.loadExecutable(sessionId);
        await assertSessionMutationAllowed(sessionId, sessionMutationOwner);
        const workspace = session.runtimeInfo?.workspaceRoot ?? session.gitRoot ?? process.cwd();
        return deps.sessionMcpStore.update(sessionId, workspace, servers, manager.storage.isDraft(sessionId));
      });
    },

    async updatePolicy(input) {
      const { ifPrompt } = input;
      if (ifPrompt !== undefined && Object.keys(input.policy).some(key => key !== 'prompt')) {
        throw Object.assign(new Error('A conditional prompt update may change only policy.prompt.'), { code: 'invalid_params' });
      }
      const policy = parseSessionPolicy(input.policy);
      const mutate = manager.storage.mutateRuntimeInfo;
      if (mutate === undefined) throw new Error('Session storage cannot replace the Session policy.');
      await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        await admission.loadRequired(input.sessionId);
        // A Run already working keeps the policy it was admitted with; the next one reads this.
        const found = await mutate.call(manager.storage, input.sessionId, ({ policy: current, ...rest } = {}) => {
          let next = policy;
          if (ifPrompt !== undefined) {
            if (canonicalJson(ifPrompt) !== canonicalJson(current?.prompt ?? null)) {
              throw Object.assign(new Error('Session prompt changed before the update.'), { code: 'conflict' });
            }
            next = parseSessionPolicy({ ...current, prompt: policy?.prompt });
          }
          return next === undefined ? rest : { ...rest, policy: { ...next } };
        });
        if (!found) throw new Error(`Session not found while replacing its policy: ${input.sessionId}`);
      });
      sessionViews.changed(input.sessionId, true);
      return owners.service.load(input.sessionId);
    },

    async readPromotion(sessionId, requestId) {
      ensureOpen();
      const data = await admission.loadRequired(sessionId);
      if (data.runtimeInfo?.sessionPromotion?.sessionId !== sessionId || data.runtimeInfo.sessionPromotion.requestId !== requestId) return null;
      return { requestId, session: await owners.service.load(sessionId) };
    },

    async load(sessionId, options) {
      ensureOpen();
      const budget = createRuntimeReadBudget(options);
      await awaitRuntimeReadOperation(() => sessionViews.flush(sessionId), budget);
      const data = await admission.loadRequired(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
      return recoveries.attach(attachLastRun({ ...toRuntimeSession(sessionId, data),
        ...(await manager.storage.isArchived(sessionId) ? { archived: true } : {}) }));
    },

    async list(filter) {
      ensureOpen();
      admission.assertFilter(filter);
      const { includeTemporary, ...sessionFilter } = filter ?? {};
      const summaries = await manager.listSessions({ ...sessionFilter, limit: Number.MAX_SAFE_INTEGER });
      return summaries
        .filter(summary => admission.admitsSummary(summary)
          && !isSideId(summary.id)
          && (includeTemporary === true || summary.runtimeInfo?.temporary !== true))
        .slice(0, filter?.limit ?? 50)
        .map(summary => recoveries.attach(attachLastRun(withExecutionCwd(toRuntimeSessionSummary(summary)))));
    },

    async readSummary(sessionId) {
      ensureOpen();
      if (isSideId(sessionId)) return null;
      const summary = await manager.readSessionSummary?.(sessionId);
      if (
        !summary
        || !admission.admitsSummary(summary)
        || summary.runtimeInfo?.temporary === true
      ) {
        return null;
      }
      return recoveries.attach(attachLastRun(withExecutionCwd(toRuntimeSessionSummary(summary))));
    },

    attachLastRun(session) {
      ensureOpen();
      return attachLastRun(session);
    },

    async status(sessionId) {
      ensureOpen();
      await admission.loadRequired(sessionId);
      const runs = await listRuns(sessionId);
      const run = authoritativeSessionRun(runs);
      return {
        sessionId,
        runtimeId: identity.runtimeId,
        observedAt: new Date().toISOString(),
        phase: run?.phase ?? "idle",
        ...(run !== undefined ? { runId: run.runId } : {}),
      };
    },
  };
}
