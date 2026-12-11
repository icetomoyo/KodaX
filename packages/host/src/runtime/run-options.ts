import { repoIntelQueryFor } from '../repo-intel-engine-host.js';
import { createAsrtShellSandbox } from '../sandbox-runtime.js';
import { createTrustedTextApprovals } from '../trusted-text-approvals.js';
import { createTrustedTextMutationHost } from '../windows-text-transaction.js';
import { isRuntimeAutoModeGuardrail, workspaceSandboxCanContainReview } from './auto-mode.js';
import type { ManagedContextRetentionSlot, RuntimePermissionToolDecision, RuntimeRunRecord } from './internal-types.js';
import { isActiveRunPhase } from './run-state.js';
import { authorizeRuntimeShellHostExecution } from './shell-policy.js';
import type { RuntimeKodaXOptions } from './types.js';
import { createWorkspaceSandboxRootRegistry } from './workspace-sandbox-roots.js';
import type { AgentExecutorPlane, RunnerToolCall } from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import {
  analyzeAutoModeCall,
  assertTrustedTextMutationPolicy,
  type BackgroundShell,
  createSessionVisualObservationOwner,
  isAgentHomeCredentialPath,
  type KodaXContextOptions,
  type KodaXEvents,
  type KodaXOptions,
  type KodaXSessionMessages,
  type KodaXSessionSchedules,
  type KodaXShellSandbox,
  type RepoIntelSupervisor,
  type SessionBackgroundShells,
  toolBash,
} from '@kodax-ai/coding';
import type { ClientSessionView } from '@kodax-ai/coding/client-contract';
import * as hostInfrastructure from '../headless.js';
import type { SessionManager } from '../headless.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

// One SessionManager per Runtime, so the slots live and die with that Runtime.
const managedContextRetentionByRuntime = new WeakMap<SessionManager, Map<string, ManagedContextRetentionSlot>>();

const MAX_RETAINED_MANAGED_CONTEXT_SESSIONS = 64;

/** Most-recently-used slot for one Session; old Sessions fall back to a full envelope. */
function managedContextRetentionFor(sessionManager: SessionManager, sessionId: string): ManagedContextRetentionSlot {
  let slots = managedContextRetentionByRuntime.get(sessionManager);
  if (slots === undefined) {
    slots = new Map();
    managedContextRetentionByRuntime.set(sessionManager, slots);
  }
  const slot = slots.get(sessionId) ?? {};
  slots.delete(sessionId);
  slots.set(sessionId, slot);
  for (const oldest of slots.keys()) {
    if (slots.size <= MAX_RETAINED_MANAGED_CONTEXT_SESSIONS) break;
    slots.delete(oldest);
  }
  return slot;
}

/** The view's list of background commands (running first, up to 50 finished); absent when none exist. */
export function backgroundShellsView(shells: readonly BackgroundShell[]): Pick<ClientSessionView, 'backgroundShells'> {
  return shells.length === 0 ? {} : { backgroundShells: shells.map(({ id, command, outputFile, startedAt, status, exitCode, endedAt, monitor }) => ({
    id,
    command,
    outputFile,
    startedAt,
    ...(status !== undefined ? { status } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(monitor ? { monitor } : {}),
  })) };
}

export function buildRunOptions(input: {
  readonly hasPendingInputs: () => boolean;
  readonly consumeSideMessages?: NonNullable<NonNullable<KodaXOptions['context']>['interruptInput']>['consumeSideMessages'];
  readonly consumePendingInputs: NonNullable<NonNullable<KodaXOptions['context']>['interruptInput']>['consumePendingInputs'];
  readonly agentPlane?: AgentExecutorPlane;
  readonly repoIntelEngine?: RepoIntelSupervisor;
  /** The Session's background shell commands, kept past the Run by this Host. */
  readonly backgroundShells?: SessionBackgroundShells;
  /** The Session's schedules, as this Run's tools see them. */
  readonly schedules?: KodaXSessionSchedules;
  /** Messages to the other Sessions of the Host, as this Run's tools send them. */
  readonly sessionMessages?: KodaXSessionMessages;
  readonly authorizeForcedPermission: (
    call: RunnerToolCall,
  ) => Promise<RuntimePermissionToolDecision>;
  readonly defaultConfigHome: string;
  readonly events: KodaXEvents;
  readonly model?: string;
  readonly options: RuntimeKodaXOptions;
  readonly provider: string;
  readonly record: RuntimeRunRecord;
  readonly sessionManager: SessionManager;
}): KodaXOptions {
  const {
    agentPlane,
    authorizeForcedPermission,
    events,
    model,
    options,
    provider,
    record,
    sessionManager,
  } = input;
  const hideUnwiredExitPlanMode = events.exitPlanMode === undefined;
  const {
    configHome: _callerConfigHome,
    authorizeShellHostExecution: _callerHostExecutionAuthorizer,
    memoryIdentity: _callerMemoryIdentity,
    shellSandbox: callerShellSandbox,
    trustedTextMutationHost: _callerTrustedTextMutationHost,
    goalRuntime: _callerGoalRuntime,
    // The repository index is the Host's, bound below to the repository this Run works in.
    repoIntel: _callerRepoIntel,
    // The conversation id sent to gateways is the Host session's, never a caller's choice.
    contextIdentitySessionId: _callerContextIdentitySessionId,
    ...ownerSafeContext
  } = options.context ?? {};
  const runtimeAutoGuardrail = options.guardrails?.find(isRuntimeAutoModeGuardrail);
  const workspaceRoot =
    options.context?.gitRoot ?? options.context?.executionCwd ?? process.cwd();
  const executionCwd = options.context?.executionCwd ?? workspaceRoot;
  const trustedProjectExecPolicyPath = path.join(
    workspaceRoot,
    ".kodax",
    "exec-policy.jsonc",
  );
  const workspaceSandboxRoots = createWorkspaceSandboxRootRegistry({
    admittedSessionContext: record.admittedSessionContext,
    sessionId: record.sessionId,
    sessionManager,
    workspaceRoot,
  });
  const writableRoots = record.writableRoots ?? [];
  const readOnlyRoots = record.readOnlyRoots ?? [];
  // Every mode issues receipts for the calls its user approves.
  const textApprovals = createTrustedTextApprovals(executionCwd, () => (
    hostInfrastructure.normalizePermissionMode(record.permissionMode) !== undefined
  ));
  record.trustedTextApprovals = textApprovals;
  const runtimeTrustedTextMutationHost = createTrustedTextMutationHost(
    () => [
      workspaceRoot,
      executionCwd,
      ...workspaceSandboxRoots.list(),
      ...writableRoots,
    ],
    (canonicalTarget, approvedRequest) => assertTrustedTextMutationPolicy(
      canonicalTarget,
      executionCwd,
      [trustedProjectExecPolicyPath],
      resolveShellPermissionMode() === "full-access",
      approvedRequest,
      readOnlyRoots,
    ),
    () => resolveShellPermissionMode() === "full-access",
    textApprovals.authorize,
  );
  const trustedTextMutationHost = runtimeTrustedTextMutationHost;
  const selectWorkspaceSandbox = async (call: RunnerToolCall) => {
    try {
      const review = await analyzeAutoModeCall(call, {
        projectRoot: workspaceRoot,
        executionCwd,
        signals: [],
      });
      return review === undefined
        || workspaceSandboxCanContainReview(review, executionCwd, writableRoots, readOnlyRoots);
    } catch {
      // The sandbox remains selected with workspace-only writes and broad reads.
      return true;
    }
  };
  const runtimeWorkspaceShellSandbox = createAsrtShellSandbox({
    workspaceRoot,
    additionalWorkspaceRoots: () => [...workspaceSandboxRoots.list(), ...writableRoots],
    readOnlyRoots,
    ...(record.trustedProjectExecPolicySnapshotPath === undefined
      ? {}
      : {
          trustedProjectExecPolicyPath: record.trustedProjectExecPolicySnapshotPath,
        }),
    shouldSandbox: selectWorkspaceSandbox,
  });
  const selectedShellSandbox =
    runtimeWorkspaceShellSandbox !== undefined && callerShellSandbox !== undefined
      ? {
          // Opaque calls admitted by the Runtime-owned Auto guardrail consume
          // the Runtime sandbox token; non-Auto calls always select Runtime.
          // The optional caller adapter is only a compatibility fallback for
          // calls that Runtime did not select, so it cannot weaken this proof.
          processTreeContainment: runtimeWorkspaceShellSandbox.processTreeContainment,
          async prepare(request: Parameters<KodaXShellSandbox["prepare"]>[0]) {
            let runtimeObservation:
              | Parameters<NonNullable<typeof request.reportObservation>>[0]
              | undefined;
            const runtimeInvocation = await runtimeWorkspaceShellSandbox.prepare({
              ...request,
              reportObservation: (observation) => {
                runtimeObservation = observation;
              },
            });
            if (runtimeInvocation !== undefined) return runtimeInvocation;
            let callerObservation:
              | Parameters<NonNullable<typeof request.reportObservation>>[0]
              | undefined;
            const callerInvocation = await callerShellSandbox.prepare({
              ...request,
              reportObservation: (observation) => {
                callerObservation = observation;
              },
            });
            if (callerInvocation !== undefined) return callerInvocation;

            const finalObservation = [callerObservation, runtimeObservation]
              .find((observation) => observation?.state === "fallback")
              ?? callerObservation
              ?? runtimeObservation;
            if (finalObservation !== undefined) {
              request.reportObservation?.(finalObservation);
            }
            return undefined;
          },
        }
      : runtimeWorkspaceShellSandbox ?? callerShellSandbox;
  const restrictedModeShellSandbox = selectedShellSandbox ?? {
    async prepare(request) {
      request.reportObservation?.({
        version: 1,
        state: "fallback",
        reason: "backend_failed",
        execution: "normal_permission_policy",
      });
      return undefined;
    },
  } satisfies KodaXShellSandbox;
  const resolveShellPermissionMode = () =>
    hostInfrastructure.normalizePermissionMode(record.permissionMode);
  const authorizeShellHostExecution = async (
    request: Parameters<
      NonNullable<KodaXContextOptions["authorizeShellHostExecution"]>
    >[0],
  ) => authorizeRuntimeShellHostExecution({
    authorizeForcedPermission,
    record,
    request,
    runtimeAutoGuardrail,
  });
  const executeSkillDynamicContext = options.skillDynamicContext?.execute ?? (async (command: string) => {
    if (!hostInfrastructure.isBashReadCommand(command)) throw new Error('Dynamic context permits only read-only commands.');
    const output = await toolBash({ command, timeout: 10 }, {
      configHome: input.defaultConfigHome,
      ...ownerSafeContext, backups: new Map(), executionCwd, gitRoot: workspaceRoot,
      abortSignal: record.abortController?.signal ?? options.abortSignal,
      toolCallId: `skill-context-${randomUUID()}`, shellSandbox: restrictedModeShellSandbox,
      resolveShellPermissionMode, authorizeShellHostExecution,
    });
    const marker = /\nExit: (\d+)\n/.exec(output);
    if (marker === null || marker[1] !== '0') throw new Error(output);
    return output.slice(marker.index + marker[0].length).trimEnd();
  });
  const skillDynamicContext: NonNullable<
    KodaXOptions["skillDynamicContext"]
  > =
    options.skillDynamicContext?.disable === true
      ? { disable: true }
      : {
          async execute(command, cwd) {
            if (
              hostInfrastructure.normalizePermissionMode(record.permissionMode) === "plan"
            ) {
              throw new Error(
                "Dynamic context disabled by host. Skill `!`cmd`` blocks are not allowed in Plan mode.",
              );
            }
            return executeSkillDynamicContext(command, cwd);
          },
        };
  const isForkInvocation = options.context?.skillInvocation?.context === 'fork'
    || options.context?.commandInvocation?.context === 'fork';
  const { managedContextRetention: _callerManagedContextRetention, ...callerSession } = options.session ?? {};
  return {
    ...options,
    provider,
    // Runtime-hosted Skill expansion must never fall through to the resolver's
    // inline execSync path, which bypasses tool permission hooks. The wrapper
    // rechecks live mode so Plan always refuses dynamic commands; other modes
    // use the normal mediated shell executor or a trusted embedder executor.
    skillDynamicContext,
    ...(model !== undefined ? { modelOverride: model } : {}),
    session: {
      ...callerSession,
      ...(isForkInvocation ? {} : {
        managedContextRetention: managedContextRetentionFor(sessionManager, record.sessionId),
      }),
      id: record.sessionId,
      ...((record.canonicalInputId ?? record.productInput?.inputId) !== undefined
        ? { inputId: record.canonicalInputId ?? record.productInput?.inputId } : {}),
      storage: isForkInvocation ? undefined : sessionManager.storage,
      ...(isForkInvocation ? { initialMessages: [] } : {}),
      // The Runtime is the canonical Session owner even when a REPL client
      // supplied host-owned options before crossing the Runtime boundary.
      persistedByHost: isForkInvocation,
    },
    events,
    context: {
      ...ownerSafeContext,
      ...(record.start?.skillRegistry ? { skillRegistry: record.start.skillRegistry } : {}),
      visualObservationOwner: isForkInvocation ? undefined : createSessionVisualObservationOwner(sessionManager.storage,
        record.sessionId, sessionVisualMediaDirectory(sessionManager.storage.getSessionsDir(), record.sessionId)),
      ...(!isForkInvocation && record.goalRuntime ? { goalRuntime: record.goalRuntime } : {}),
      ...(input.repoIntelEngine ? { repoIntel: repoIntelQueryFor(input.repoIntelEngine, workspaceRoot) } : {}),
      // KodaX's own credentials stay out of read/glob/grep unless the user chose Full Access, as
      // the shell sandbox keeps them out of commands.
      assertReadablePath: (candidate: string) => {
        ownerSafeContext.assertReadablePath?.(candidate);
        if (hostInfrastructure.normalizePermissionMode(record.permissionMode) !== 'full-access'
          && isAgentHomeCredentialPath(candidate, executionCwd)) {
          throw new Error('KodaX credentials are readable by tools only under Full Access.');
        }
      },
      runtimeRunId: record.runId,
      configHome: input.defaultConfigHome,
      shellSandbox: restrictedModeShellSandbox,
      resolveShellPermissionMode,
      ...(authorizeShellHostExecution !== undefined
        ? { authorizeShellHostExecution }
        : {}),
      ...(trustedTextMutationHost !== undefined ? { trustedTextMutationHost } : {}),
      workspaceSandboxRoots,
      ...(hideUnwiredExitPlanMode
        ? {
            // Runtime daemon options cannot transport callback functions. Do
            // not expose a plan-exit tool that can only raise a generic
            // permission request and then fail for lack of an approval UI.
            excludeTools: [
              ...new Set([
                ...(options.context?.excludeTools ?? []),
                "exit_plan_mode",
              ]),
            ],
          }
        : {}),
      ...(record.admittedSessionContext?.runtimeInfo?.temporary === true ? { temporary: true } : {}),
      ...(record.admittedSessionContext?.runtimeInfo?.cacheAffinityKey !== undefined
        ? { cacheAffinityKey: record.admittedSessionContext.runtimeInfo.cacheAffinityKey }
        : {}),
      ...(record.actorSession ? { actorSession: record.actorSession } : {}),
      ...(record.actorSession && input.backgroundShells && options.context?.allowBackgroundShell !== false
        ? { backgroundShells: input.backgroundShells }
        : {}),
      ...(record.actorSession && input.schedules ? { schedules: input.schedules } : {}),
      ...(record.actorSession && input.sessionMessages ? { sessionMessages: input.sessionMessages } : {}),
      ...(record.actorSession || !isForkInvocation ? { interruptInput: {
        ...(!isForkInvocation ? {
          consumeSideMessages: input.consumeSideMessages,
          consumePendingInputs: input.consumePendingInputs,
          hasPendingInputs: input.hasPendingInputs,
        } : {}),
        closeInputWindow() { record.interruptInputOpen = false; },
        reopenInputWindow() {
          if (record.actorSession !== undefined && !record.terminalEmitted
            && isActiveRunPhase(record.phase) && options.abortSignal?.aborted !== true) {
            record.interruptInputOpen = true;
          }
        },
      } } : {}),
      ...(agentPlane && record.agentContext
        ? {
            agentExecutorPlane: {
              plane: agentPlane,
              context: record.agentContext,
            },
          }
        : {}),
    },
  };
}
