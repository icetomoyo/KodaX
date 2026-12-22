import type {
  RuntimeAgentActorRegistry,
  RuntimePermissionRegistry,
  RuntimeSessionAdmission,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import { isActiveRunPhase } from './run-state.js';
import { toRuntimeSessionSummary } from './session-summary.js';
import type {
  RuntimeDaemonPreflight,
  RuntimeIdentity,
  RuntimeRunFilter,
  RuntimeRunPhase,
  RuntimeRunStatus,
  RuntimeStatusService,
  RuntimeWorkflowService,
} from './types.js';

const UNSETTLED_RUN_PHASES: readonly RuntimeRunPhase[] = [
  'queued', 'running', 'waiting_agent', 'recovering', 'waiting_permission', 'waiting_user_input', 'unknown',
];
import type { SessionManager } from '../headless.js';

export function createRuntimeStatusService(deps: {
  readonly identity: RuntimeIdentity;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly listRuns: (filter?: RuntimeRunFilter) => Promise<readonly RuntimeRunStatus[]>;
  readonly sessionManager: SessionManager;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly workflows: RuntimeWorkflowService;
  readonly actors: RuntimeAgentActorRegistry;
  readonly pendingBackgroundWork: () => number;
}): RuntimeStatusService {
  return {
    async snapshot() {
      // Snapshot returns recent terminal runs as well as unsettled ones (used by
      // runtime.status.snapshot() and host.get counts.runs). Only preflight()
      // narrows to UNSETTLED_RUN_PHASES.
      const runs = await deps.listRuns();
      return {
        runtimeId: deps.identity.runtimeId,
        mode: deps.identity.mode,
        profile: deps.identity.profile,
        startedAt: deps.identity.startedAt,
        sessions: (
          await deps.sessionManager.listSessions({ includeArchived: true })
        )
          .filter(deps.sessionAdmission.admitsSummary)
          .map(toRuntimeSessionSummary),
        runs,
        pendingPermissions: await deps.permissions.service.listPending(),
        workflows: await deps.workflows.list({}),
      };
    },
    async preflight(options) {
      options?.signal?.throwIfAborted();
      const runs = await deps.listRuns({ phase: UNSETTLED_RUN_PHASES });
      options?.signal?.throwIfAborted();
      // Work already asked to stop has nothing left to protect. Its executor
      // may never return (a tool call that ignores abort), and Host exit ends
      // it; restart recovery then interrupts the Run.
      const activeRuns = runs.filter(
        (run) =>
          (isActiveRunPhase(run.phase) || run.phase === "unknown")
          && run.stop === undefined,
      );
      const queuedRuns = runs.filter((run) => run.phase === "queued");
      const activeWorkflows = (await deps.workflows.list({})).filter(
        (workflow) =>
          workflow.status !== "completed" &&
          workflow.status !== "failed" &&
          workflow.status !== "denied" &&
          workflow.status !== "stopped" &&
          workflow.stop === undefined,
      );
      const activeAgentTurns =
        await deps.actors.activeTurns(deps.sessionAdmission.admitsSummary, options?.signal);
      const pendingPermissions = await deps.permissions.service.listPending();
      const pendingUserInputs = await deps.userInputs.service.listPending();
      options?.signal?.throwIfAborted();
      const blockers: RuntimeDaemonPreflight["blockers"][number][] = [];
      if (activeRuns.length > 0) blockers.push("active_runs");
      if (queuedRuns.length > 0) blockers.push("queued_runs");
      if (activeWorkflows.length > 0) blockers.push("active_workflows");
      if (activeAgentTurns.length > 0) blockers.push("active_agent_turns");
      if (activeAgentTurns.length > 0) blockers.push("active_agent_tasks");
      if (pendingPermissions.length > 0 || pendingUserInputs.length > 0) {
        blockers.push("pending_interactions");
      }
      return {
        runtimeId: deps.identity.runtimeId,
        clientCount: 0,
        activeRuns,
        queuedRuns,
        activeWorkflows,
        activeAgentTurns,
        pendingPermissions,
        pendingUserInputs,
        pendingBackgroundWork: deps.pendingBackgroundWork(),
        blockers,
        canStop: blockers.length === 0,
      };
    },
  };
}
