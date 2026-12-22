import { runNotFoundError } from './errors.js';
import type { RuntimeRunServiceInternal } from './internal-types.js';
import type { RuntimeRunFilter } from './types.js';
import {
  boundedRuntimeRunStatuses,
  canonicalRuntimeRunStatuses,
  isTerminalRunPhase,
  resultFromStatus,
  runStatusMatchesFilter,
  statusFromRecord,
} from './run-state.js';
import { filterAdmittedRunStatuses } from './session-admission.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunAccess } from './run-access.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';

interface InspectionDependencies {
  readonly access: ReturnType<typeof createRunAccess>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
}

export function createRunInspection(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'ensureOpen' | 'persistence' | 'runs' | 'sessionAdmission'
>, owners: InspectionDependencies): Pick<RuntimeRunServiceInternal,
  'await' | 'get' | 'list' | 'inspect' | 'inspectOne'
> {
  const { assertRunRecordAccess } = owners.access;
  const { inspectPersistedRun, observePersistedRun } = owners.ownership;
  const isActiveOnlyFilter = (filter?: RuntimeRunFilter): boolean => {
    if (filter?.phase === undefined) return false;
    const phases = Array.isArray(filter.phase) ? filter.phase : [filter.phase];
    return phases.length > 0 && phases.every((phase) => !isTerminalRunPhase(phase));
  };
  return {

    async await(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      if (run?.ownedByRuntime === true) {
        // Host settlement may already have deleted this temporary Session.
        // Its admitted identity still protects the owner-local result.
        await assertRunRecordAccess(run, run.admittedSessionContext?.runtimeInfo?.temporary === true);
        return run.result;
      }
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted) {
        await deps.sessionAdmission.assertRunAccess(persisted.status.sessionId);
        return resultFromStatus(
          await observePersistedRun(persisted, deps.runs.get(runId)),
        );
      }
      if (run) {
        await deps.sessionAdmission.assertRunAccess(run.sessionId);
        return run.result;
      }
      throw runNotFoundError(runId);
    },

    async get(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted) {
        if (run !== undefined) {
          await assertRunRecordAccess(run, true);
        } else {
          await deps.sessionAdmission.assertRunAccess(
            persisted.status.sessionId,
          );
        }
        if (
          run === undefined
          || !run.ownedByRuntime
          || isTerminalRunPhase(persisted.status.phase)
        ) {
          return observePersistedRun(persisted, run);
        }
      }
      if (run) {
        await assertRunRecordAccess(run, true);
        return statusFromRecord(run);
      }
      throw runNotFoundError(runId);
    },

    async list(filter) {
      deps.ensureOpen();
      if (filter?.sessionId !== undefined) {
        await deps.sessionAdmission.assertRunAccess(filter.sessionId);
      }
      const persistedEntries = await deps.persistence.loadRunStatusesAsync({
        activeOnly: isActiveOnlyFilter(filter),
      });
      const persistedStatuses = await Promise.all(
        persistedEntries.map((entry) =>
          observePersistedRun(entry, deps.runs.get(entry.status.runId))
        ),
      );
      const merged = new Map(
        persistedStatuses.map((status) => [status.runId, status]),
      );
      for (const run of deps.runs.values()) {
        const persisted = merged.get(run.runId);
        if (
          !run.ownedByRuntime
          || (persisted !== undefined && isTerminalRunPhase(persisted.phase))
        ) {
          continue;
        }
        merged.set(run.runId, statusFromRecord(run));
      }
      const matching = [...merged.values()].filter((status) =>
        runStatusMatchesFilter(status, filter)
      );
      return filterAdmittedRunStatuses(
        canonicalRuntimeRunStatuses(boundedRuntimeRunStatuses(matching)),
        deps.sessionAdmission,
        deps.actorRegistry,
      );
    },

    async inspect(filter) {
      deps.ensureOpen();
      if (filter?.sessionId !== undefined) {
        await deps.sessionAdmission.assertRunAccess(filter.sessionId);
      }
      const persistedEntries = await deps.persistence.loadRunStatusesAsync({
        activeOnly: isActiveOnlyFilter(filter),
      });
      const persistedStatuses = await Promise.all(
        persistedEntries.map((entry) =>
          inspectPersistedRun(entry, deps.runs.get(entry.status.runId))
        ),
      );
      const merged = new Map(
        persistedStatuses.map((status) => [status.runId, status]),
      );
      for (const run of deps.runs.values()) {
        if (!run.ownedByRuntime || isTerminalRunPhase(run.phase)) continue;
        merged.set(run.runId, statusFromRecord(run));
      }
      const matching = [...merged.values()].filter((status) =>
        runStatusMatchesFilter(status, filter)
      );
      return filterAdmittedRunStatuses(
        canonicalRuntimeRunStatuses(boundedRuntimeRunStatuses(matching)),
        deps.sessionAdmission,
        deps.actorRegistry,
      );
    },

    async inspectOne(runId) {
      deps.ensureOpen();
      const run = deps.runs.get(runId);
      const persisted = deps.persistence.loadRunStatus(runId);
      if (persisted !== undefined) {
        await deps.sessionAdmission.assertRunAccess(persisted.status.sessionId);
        return inspectPersistedRun(persisted, run);
      }
      if (run === undefined) return undefined;
      await deps.sessionAdmission.assertRunAccess(run.sessionId);
      return statusFromRecord(run);
    },
  };
}
