import { sameRequester } from '../requester-identity.js';
import { isSideId, sideBranch, sideRequester } from '../side-chat.js';
import { readRuntimeConfig } from './config-values.js';
import { createSessionArchivedError } from './errors.js';
import { createRuntimeReadBudget } from './session-admission.js';
import {
  assertModePatchAllowed,
  assertSessionMutationAllowed,
  canonicalizeRuntimeSessionSettingsPatch,
  resolveEffectiveRuntimeSessionSettings,
  sessionHasWorkModeHistory,
  settingsPatchInvalidatesPromptPrefix,
  validatePatchedSessionSettings,
} from './session-settings.js';
import { appendGoalEntry, readLatestGoalState } from '@kodax-ai/agent';
import {
  cancelPromptCacheWarming,
  createAutoModeDenialTracker,
  createCircuitBreaker,
  isValidTokenBudget,
  planGoalCreate,
  planGoalUpdate,
  stopPromptCacheWarming,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import path from 'node:path';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionLineageMutations } from './session-lineage-mutations.js';
import type { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import type { createSessionProjection } from './session-projection.js';
import type { createSessionDerivation } from './session-derivation.js';
import type { createSessionCreation } from './session-creation.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface LineageDependencies {
  readonly mutations: ReturnType<typeof createSessionLineageMutations>;
  readonly capture: ReturnType<typeof createSessionSnapshotCapture>;
  readonly projection: ReturnType<typeof createSessionProjection>;
  readonly derivation: ReturnType<typeof createSessionDerivation>;
  readonly creation: ReturnType<typeof createSessionCreation>;
}

export function createSessionLineageCommands(deps: Pick<RuntimeSessionServiceDeps,
  'activeRunOwner' | 'admission' | 'bus' | 'configHome' | 'ensureOpen' | 'manager' | 'persistence'
  | 'readAutoModeStats' | 'sessionOperations' | 'sessionViews' | 'settingsOwner'
>, owners: LineageDependencies): Pick<RuntimeSessionOperations,
  'openSide' | 'fork' | 'recover' | 'getSettingsVersioned' | 'getSettings' | 'getAutoModeStats'
  | 'updateSettings' | 'updateSettingsVersioned' | 'readGoal' | 'createGoal' | 'updateGoal' | 'pauseGoal'
  | 'resumeGoal' | 'clearGoal'
> {
  const {
    activeRunOwner,
    admission,
    bus,
    configHome,
    ensureOpen,
    manager,
    persistence,
    readAutoModeStats,
    sessionOperations,
    sessionViews,
    settingsOwner,
  } = deps;
  const { discardSide, mutateActiveSession, mutateGoal, mutateGoalTransition, sessionCommandError } = owners.mutations;
  const { readSessionCapture } = owners.capture;
  const { toRuntimeSession } = owners.projection;
  const { forkSession, recoverSession } = owners.derivation;
  const { sessionMadeOnce } = owners.creation;
  return {

    async openSide(parent) {
      ensureOpen();
      return sessionOperations.run(parent, async () => {
        if (isSideId(parent)) throw sessionCommandError("conflict", "A side chat cannot open another side chat.");
        const capture = await readSessionCapture(parent, createRuntimeReadBudget(undefined));
        const source = { ...capture.data, lineage: capture.transcript.lineage };
        if (await manager.storage.isArchived(parent)) throw createSessionArchivedError(parent);
        const branch = sideBranch(source.lineage);
        // Opening is serialized by the parent's gate, so a preparing binding found here is a crash leftover of any owner or branch.
        for (const stale of persistence.sideChats.forParent(parent).filter(binding => binding.preparing)) await discardSide(stale);
        const existing = persistence.sideChats.forParent(parent).find(binding => binding.branch === branch
          && sameRequester({ principalId: binding.owner, subject: binding.ownerSubject }, sideRequester.getStore()));
        if (existing) return toRuntimeSession(existing.id, await admission.loadExecutable(existing.id));
        const side = persistence.sideChats.allocate(parent, branch, null);
        persistence.sideChats.save({ ...side, preparing: true });
        try {
          side.boundary = await manager.storage.saveSideSnapshot(parent, side.id, source);
          const settings = await settingsOwner.read(parent);
          const { agentMode: _parentMode, ...sideSettings } = settings.value;
          // A side chat answers one question on the coding surface and makes its own tool-mode choice.
          await persistence.saveSessionSettingsVersioned(side.id, {
            ...settings, value: { ...sideSettings, workMode: "coding", toolMode: "direct" },
          });
          persistence.sideChats.save(side);
        } catch (error) {
          await discardSide(side);
          throw error;
        }
        const session = toRuntimeSession(side.id, await admission.loadRequired(side.id));
        bus.emit("session.created", session, { sessionId: side.id, runId: side.id });
        return session;
      });
    },

    async fork(input) {
      ensureOpen();
      const { requestId, ...content } = input;
      if (requestId === undefined) return forkSession(input);
      if (input.newSessionId !== undefined) {
        throw sessionCommandError("invalid_params", "A requestId chooses the Session id; send only one of them.");
      }
      return sessionMadeOnce("session.fork", requestId, content,
        (newSessionId, creationRequest) => forkSession({ ...content, newSessionId }, creationRequest));
    },

    async recover(input) {
      ensureOpen();
      const { requestId, ...content } = input;
      if (requestId === undefined) return recoverSession(input);
      return sessionMadeOnce("session.recover", requestId, content,
        (sessionId, creationRequest) => recoverSession(content, { sessionId, creationRequest }));
    },

    async getSettingsVersioned(sessionId) {
      ensureOpen();
      await sessionViews.flush(sessionId);
      let workModeLocked: boolean;
      try {
        const metadata = await admission.loadMetadataRequired(sessionId);
        workModeLocked = metadata.runtimeInfo?.workModeLocked !== false
          ? true
          : sessionHasWorkModeHistory(await admission.loadRequired(sessionId));
      } catch (error: unknown) {
        // Legacy headerless message-only JSONL sessions have no leading `_type: 'meta'` line;
        // fall back to full load so valid legacy sessions remain readable while real corruption still throws.
        if (
          error instanceof hostInfrastructure.SessionReadError
          && error.code === 'data_corrupt'
          && error.message === 'Session metadata is missing'
        ) {
          workModeLocked = sessionHasWorkModeHistory(await admission.loadRequired(sessionId));
        } else {
          throw error;
        }
      }
      return {
        ...await settingsOwner.read(sessionId),
        workModeLocked,
      };
    },

    async getSettings(this: RuntimeSessionOperations, sessionId) {
      return (await this.getSettingsVersioned(sessionId)).value;
    },

    async getAutoModeStats(this: RuntimeSessionOperations, sessionId) {
      ensureOpen();
      const rawSettings = (await this.getSettingsVersioned(sessionId)).value;
      const settings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(configHome, 'config.json')),
        rawSettings);
      if (hostInfrastructure.normalizePermissionMode(settings.permissionMode) !== "auto") {
        return undefined;
      }
      const live = readAutoModeStats(sessionId);
      return {
        ...(settings.autoModeClassifierModel !== undefined
          ? { classifierModel: settings.autoModeClassifierModel }
          : {}),
        classifierHealth: live?.classifierHealth ?? "healthy",
        denials: live?.denials ?? createAutoModeDenialTracker(),
        breaker: live?.breaker ?? createCircuitBreaker(),
      };
    },

    async updateSettings(sessionId, patch) {
      const canonicalPatch = canonicalizeRuntimeSessionSettingsPatch(patch);
      // Only discard the recorded last request when a prefix-affecting setting changed;
      // unrelated updates (e.g. compaction thresholds) must preserve warm-prefix reuse.
      if (settingsPatchInvalidatesPromptPrefix(canonicalPatch)) {
        cancelPromptCacheWarming(sessionId);
      } else {
        stopPromptCacheWarming(sessionId);
      }
      return mutateActiveSession(sessionId, async (sessionData) => {
        await assertModePatchAllowed(
          canonicalPatch,
          async () => (await settingsOwner.read(sessionId)).value,
          sessionHasWorkModeHistory(sessionData),
          () => assertSessionMutationAllowed(sessionId, activeRunOwner),
        );
        return (await settingsOwner.update(
          sessionId,
          canonicalPatch,
          undefined,
          (settings) => validatePatchedSessionSettings(sessionData, canonicalPatch, settings),
        )).value;
      });
    },

    async updateSettingsVersioned(sessionId, patch, options) {
      const canonicalPatch = canonicalizeRuntimeSessionSettingsPatch(patch);
      if (settingsPatchInvalidatesPromptPrefix(canonicalPatch)) {
        cancelPromptCacheWarming(sessionId);
      } else {
        stopPromptCacheWarming(sessionId);
      }
      return mutateActiveSession(
        sessionId,
        async (sessionData) => {
          const workModeLocked = sessionHasWorkModeHistory(sessionData);
          await assertModePatchAllowed(
            canonicalPatch,
            async () => (await settingsOwner.read(sessionId)).value,
            workModeLocked,
            () => assertSessionMutationAllowed(sessionId, activeRunOwner),
          );
          return { ...await settingsOwner.update(
            sessionId,
            canonicalPatch,
            options.expectedRevision,
            (settings) => validatePatchedSessionSettings(sessionData, canonicalPatch, settings),
          ), workModeLocked };
        },
      );
    },

    async readGoal(sessionId) {
      ensureOpen();
      const data = await admission.loadRequired(sessionId);
      return data.lineage === undefined ? null : readLatestGoalState(data.lineage);
    },

    async createGoal(input) {
      const objective = input.objective.trim();
      if (objective.length === 0) {
        throw sessionCommandError("invalid_params", "Goal objective must be a non-empty string.");
      }
      if (input.tokenBudget !== undefined && !isValidTokenBudget(input.tokenBudget)) {
        throw sessionCommandError("invalid_params", "Goal token budget must be a positive integer.");
      }
      return mutateGoal(input.sessionId, (lineage) => {
        const plan = planGoalCreate(lineage, objective, input.tokenBudget ?? null);
        if (!plan.ok) throw sessionCommandError("conflict", plan.message);
        return { goal: plan.goal, lineage: plan.lineage };
      });
    },

    async updateGoal(input) {
      if (input.objective === undefined && input.tokenBudget === undefined) {
        throw sessionCommandError("invalid_params", "At least one of objective or tokenBudget must be provided.");
      }
      const objective = input.objective !== undefined ? input.objective.trim() : undefined;
      if (objective !== undefined && objective.length === 0) {
        throw sessionCommandError("invalid_params", "Goal objective must be a non-empty string.");
      }
      if (input.tokenBudget !== undefined && input.tokenBudget !== null
        && (!Number.isInteger(input.tokenBudget) || !isValidTokenBudget(input.tokenBudget))) {
        throw sessionCommandError("invalid_params", "Goal token budget must be a positive integer or null.");
      }
      return mutateGoal(input.sessionId, (lineage) => {
        const plan = planGoalUpdate(lineage, {
          ...(input.goalId !== undefined ? { goalId: input.goalId } : {}),
          ...(objective !== undefined ? { objective } : {}),
          ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
        });
        if (!plan.ok) throw sessionCommandError("conflict", plan.message);
        return { goal: plan.goal, lineage: plan.lineage };
      });
    },

    async pauseGoal(sessionId) {
      return mutateGoalTransition(sessionId, "paused");
    },

    async resumeGoal(sessionId, options) {
      if (options?.tokenBudget !== undefined && !isValidTokenBudget(options.tokenBudget)) {
        throw sessionCommandError("invalid_params", "Goal token budget must be a positive integer.");
      }
      return mutateGoalTransition(sessionId, "resumed", options?.tokenBudget);
    },

    async clearGoal(sessionId) {
      await mutateGoal(sessionId, (lineage) => {
        if (readLatestGoalState(lineage) === null) {
          throw sessionCommandError("conflict", "No goal to clear.");
        }
        return { goal: null, lineage: appendGoalEntry(lineage, null, "cleared") };
      });
    },
  };
}
