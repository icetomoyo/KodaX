import { scheduleInfo } from './session-peers.js';
import type { RuntimeSessionSchedules } from './types.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';

interface SchedulingDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
}

export function createRunSchedules(deps: Pick<RuntimeRunServiceDeps,
  'ensureOpen' | 'sessionAdmission' | 'sessionManager'
>, owners: SchedulingDependencies) {
  const { sessionSchedules } = owners.inputState;

  const schedules: RuntimeSessionSchedules = {
    async create({ sessionId, requester, ...request }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      if (!await deps.sessionManager.storage.load(sessionId)) throw new Error(`Session not found: ${sessionId}`);
      return scheduleInfo(sessionSchedules.create(sessionId, { ...request, ...(requester === undefined ? {} : { requester }) }));
    },
    async list(sessionId) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      return sessionSchedules.list(sessionId).map(scheduleInfo);
    },
    async delete({ sessionId, scheduleId }) {
      deps.ensureOpen();
      await deps.sessionAdmission.assertRunAccess(sessionId);
      return { deleted: sessionSchedules.delete(sessionId, scheduleId) };
    },
  };
  // Due schedules fire now: those missed while no Host ran fire once.
  sessionSchedules.start();
  return { schedules };
}
