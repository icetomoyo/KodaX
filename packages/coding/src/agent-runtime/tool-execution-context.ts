import { credentialGuardRestriction } from '../permissions/agent-home-policy.js';
/**
 * Tool execution context builder — CAP-048
 *
 * Capability inventory: docs/features/v0.7.29-capability-inventory.md#cap-048-kodaxtoolexecutioncontext-construction
 *
 * Class 1 (substrate). Constructs the `KodaXToolExecutionContext`
 * passed to every executeToolCall invocation. The context bundles:
 *
 *   - per-run state: `backups` map (write-tool rollback), abort signal,
 *     extension runtime, working directory + git root.
 *   - declarative wiring forwarded from `options.context`:
 *     mutationTracker, planModeBlockCheck, managedProtocolRole.
 *   - parent agent config snapshot (provider/model/reasoningMode) so native
 *     Actor turns inherit the root declaration.
 *   - REPL callbacks: askUser, askUserInput, exitPlanMode.
 *   - `emitManagedProtocol` closure that mutates a shared payload ref
 *     so multiple emissions accumulate across the turn loop.
 *
 * **Two FEATURE flags asserted by CAP-048**:
 *   - FEATURE_074: `set_permission_mode` is NOT forwarded as a callback
 *     (security invariant — see `agent.ts` historical comment block).
 *   - FEATURE_067: `onChildProgress` is intentionally `undefined` —
 *     progress is reported via `onToolProgress` instead.
 *
 * Migration history: extracted from `agent.ts:419-460` — pre-FEATURE_100
 * baseline — during FEATURE_100 P3.6p. The `emittedManagedProtocolPayload`
 * was lifted from a function-local `let` into a `{ current }` wrapper
 * (the pattern documented as @mutable-exception (c) on TurnContext) so
 * the `emitManagedProtocol` closure can be defined inside the helper
 * and still observe accumulating mutations.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import {
  currentProviderCredentialLeaseProviders,
  deriveCurrentProviderCredentialLeaseScope,
  runWithProviderCredentialLeaseScope,
} from '@kodax-ai/llm';

import type {
  KodaXManagedProtocolPayload,
  KodaXOptions,
  KodaXTokenUsage,
  KodaXToolExecutionContext,
  WorkflowToolHost,
  WorkflowToolHostResult,
} from '../types.js';
import type { CapabilityRuntimeContract } from '../extensions/runtime-contract.js';
import type { ExtensionActorIdentity, ExtensionPathReadHookContext } from '../extensions/types.js';
import { isPromiseLike } from '../extensions/path-read-bridge.js';
import {
  hasActivePathReadHookHandlers,
  runActivePathReadHook,
  type PathReadPolicyVerdict,
} from '../extensions/runtime.js';
import { mergeManagedProtocolPayload } from '../managed-protocol.js';
import { resolveExecutionCwd } from '../runtime-paths.js';
import { getSessionScratchDir } from '../session-scratch.js';
import { getDefaultLspService } from '../lsp/service.js';
import { resolveWorkMode } from '../work-mode.js';
import {
  createSessionHistoryLoader,
  SESSION_HISTORY_TOOL_NAMES,
} from '../tools/session-history.js';
import { CodingActorSession } from './actor-runtime.js';
import { renderApplicationRules } from '../prompts/prompt-spec.js';
import {
  applyToolVisibilityPolicy,
  filterExcludedTools,
  hasModelVisibleSkillCatalog,
} from './tool-resolution.js';

/**
 * Resolve the on-disk run directory for a `resumeFromRunId`, or undefined when
 * the id is absent or fails sanitization. This id is model-supplied, so this is
 * the ONLY sanitization before it is joined onto `runsBaseDir`: reject anything
 * outside the safe run-id charset (no slashes / absolute paths), and defensively
 * reject any '..' segment — a bare '..' passes the charset yet would escape one
 * level via `join`. Extracted + exported so the traversal guard is directly
 * unit-testable (a future charset/loosening regression must fail CI, not
 * silently reopen a path-escape).
 */
export function resolveResumeFromRunDir(
  runsBaseDir: string,
  resumeFromRunId: string | undefined,
): string | undefined {
  if (!resumeFromRunId) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(resumeFromRunId)) return undefined;
  if (resumeFromRunId.includes('..')) return undefined;
  return join(runsBaseDir, resumeFromRunId);
}

export interface ToolExecutionContextInput {
  readonly options: KodaXOptions;
  /**
   * FEATURE_247 (R7) — runtime-resolved session id, threaded onto the tool
   * ctx so host-registered tools can attribute a call to the right session
   * under concurrent Partner/Coder runs. Callers that have not resolved a
   * session id (isolated tool tests) omit it.
   */
  readonly sessionId?: string;
  /**
   * Capability runtime to bind onto the tool ctx. Tool execution only needs
   * capability lookup methods, not the extension lifecycle surface.
   */
  readonly runtime: CapabilityRuntimeContract | undefined;
  /**
   * Mutable wrapper for the accumulated managed-protocol payload.
   * The `emitManagedProtocol` closure inside the constructed context
   * mutates `.current` via `mergeManagedProtocolPayload`. Caller reads
   * `payloadRef.current` at terminal sites (e.g. inside
   * `finalizeManagedProtocolResult`).
   */
  readonly managedProtocolPayloadRef: { current: KodaXManagedProtocolPayload | undefined };
  /** Per-Run cumulative token sink propagated to descendant Agent runs (`budget.maxTokens`). */
  readonly runTokenUsageSink?: (usage: KodaXTokenUsage) => void;
}

export function buildToolExecutionContext(
  input: ToolExecutionContextInput,
): KodaXToolExecutionContext {
  const { options, runtime, managedProtocolPayloadRef, sessionId } = input;
  const workMode = resolveWorkMode(options);
  const events = options.events ?? {};
  const executionCwd = resolveExecutionCwd(options.context);
  const sessionScratchDir = getSessionScratchDir(options);
  const lspService = options.context?.lspService ?? getDefaultLspService();
  const visibleSessionHistoryTools = applyToolVisibilityPolicy(
    filterExcludedTools(
      [...SESSION_HISTORY_TOOL_NAMES],
      options.context?.excludeTools,
    ),
    options.context?.toolVisibilityPolicy,
  );
  const hookSessionId = options.context?.contextIdentitySessionId ?? sessionId;
  const actorPath = options.context?.currentAgentId;
  const actorTurnId = actorPath !== undefined
    ? (options.session?.generationCheckpoint?.turnId ?? options.context?.liveTurn?.turnId)
    : undefined;
  const actorIdentity: ExtensionActorIdentity = actorPath !== undefined
    ? { actorPath, ...(actorTurnId !== undefined ? { actorTurnId } : {}) }
    : {};
  const baseAssertReadablePath = unwrapBaseReadablePathGuard(options.context?.assertReadablePath);
  const hooks = runtime as PathReadCapableRuntime | undefined;
  const hasReadHooks = hasActivePathReadHookHandlers() || (hooks?.hasPathReadHandlers?.()
    ?? Boolean(hooks?.runPathReadHook || hooks?.runHook));
  const assertReadablePathEntry = !baseAssertReadablePath && !hasReadHooks ? undefined : createReadablePathEntryGuard(
    baseAssertReadablePath,
    runtime,
    hookSessionId,
    actorIdentity,
  );
  const assertReadablePath = assertReadablePathEntry && createSyncReadablePathGuard(
    assertReadablePathEntry,
    baseAssertReadablePath,
  );
  const loadSessionHistory = SESSION_HISTORY_TOOL_NAMES.every((name) => (
    visibleSessionHistoryTools.includes(name)
  ))
    ? createSessionHistoryLoader({
        sessionId,
        currentAgentId: options.context?.currentAgentId,
        sessionScope: options.session?.scope,
        storage: options.session?.storage,
      })
    : undefined;

  const context: KodaXToolExecutionContext = {
    workMode,
    configHome: options.context?.configHome,
    runtimeRunId: options.context?.runtimeRunId,
    visualObservationOwner: options.context?.visualObservationOwner?.ownerId === sessionId ? options.context?.visualObservationOwner : undefined,
    registerShellCleanup: options.events?.registerShellCleanup,
    backups: new Map(),
    actorControl: options.context?.actorControl,
    actorQueueAgentId: options.context?.actorQueueAgentId,
    contextIdentitySessionId: options.context?.contextIdentitySessionId ?? sessionId,
    actorHost: options.context?.actorHost,
    managedWorkBudget: options.context?.managedWorkBudget,
    goalUsageSink: options.context?.goalRuntime?.lifecycleCtx.chargeDescendantUsage
      ?? options.context?.goalUsageSink,
    runTokenUsageSink: input.runTokenUsageSink ?? options.context?.runTokenUsageSink,
    permissionIntent: options.context?.permissionIntent,
    gitRoot: options.context?.gitRoot ?? undefined,
    // FEATURE_247 (R7) — session/profile attribution for host-registered tools
    // (Space artifact/source/KB) so concurrent Partner/Coder sessions don't
    // cross. All optional passthrough; absent ⇒ same as before.
    sessionId,
    ...(loadSessionHistory !== undefined ? { loadSessionHistory } : {}),
    taskSurface: options.context?.taskSurface,
    agentProfile: options.context?.agentProfile,
    agentScope: options.context?.agentScope,
    agentExecutorPlane: options.context?.agentExecutorPlane,
    selfManual: options.selfManual,
    // FEATURE_222 skill security — forward the host's skill dynamic-context policy
    // so the LLM-triggered `skill` tool routes `!`cmd`` through the host broker
    // (or refuses) instead of the built-in execSync fallback.
    skillDynamicContext: options.skillDynamicContext,
    allowedMcpServers: options.context?.allowedMcpServers,
    allowedSkills: options.context?.allowedSkills,
    hasModelVisibleSkills: hasModelVisibleSkillCatalog(options.context),
    skillExecution: options.context?.skillExecution,
    skillRegistry: options.context?.skillRegistry,
    activateModelSkill: options.context?.activateModelSkill,
    skillScriptRunner: options.context?.skillScriptRunner,
    isPagedContentRecoveryAllowed: options.context?.isPagedContentRecoveryAllowed,
    toolResultRecovery: options.context?.toolResultRecovery,
    assertReadablePath,
    assertReadablePathEntry,
    credentialOnlySearch: hasReadHooks ? undefined : credentialGuardRestriction(baseAssertReadablePath),
    projectRulesRoot: options.context?.projectRulesRoot,
    toolVisibilityPolicy: options.context?.toolVisibilityPolicy,
    hostMemory: options.context?.hostMemory,
    memoryIdentity: options.context?.memoryIdentity,
    excludeTools: options.context?.excludeTools,
    // FEATURE_132 v0.7.47 — LSP service for edit-time diagnostics reflux.
    // Host-injected when present, else the process-wide default (which is
    // a no-op unless a language server is installed; `KODAX_LSP=0` disables).
    lspService,
    lspNavigationDisabled: lspService === undefined,
    repoIntel: options.context?.repoIntel,
    backgroundShells: options.context?.backgroundShells,
    allowBackgroundShell: options.context?.allowBackgroundShell,
    allowPrivateNetwork: options.context?.allowPrivateNetwork,
    maxBashTimeoutSeconds: options.context?.maxBashTimeoutSeconds,
    schedules: options.context?.schedules,
    sessionMessages: options.context?.sessionMessages,
    executionCwd,
    shellExecution: options.context?.shellExecution,
    sandbox: options.sandbox,
    shellSandbox: options.context?.shellSandbox,
    resolveShellPermissionMode: options.context?.resolveShellPermissionMode,
    authorizeShellHostExecution: options.context?.authorizeShellHostExecution,
    trustedTextMutationHost: options.context?.trustedTextMutationHost,
    workspaceSandboxRoots: options.context?.workspaceSandboxRoots,
    sessionScratchDir,
    extensionRuntime: runtime,
    askUser: events.askUser, // Issue 069
    askUserMulti: events.askUserMulti,
    askUserInput: events.askUserInput, // Issue 112
    // FEATURE_074: only forward exit_plan_mode. set_permission_mode is
    // intentionally NOT forwarded — activating it would silently widen
    // permissions on misfires.
    exitPlanMode: events.exitPlanMode,
    abortSignal: options.abortSignal, // Issue 113
    managedProtocolRole: options.context?.managedProtocolEmission?.enabled
      ? options.context.managedProtocolEmission.role
      : undefined,
    emitManagedProtocol: options.context?.managedProtocolEmission?.enabled
      ? (payload: Partial<KodaXManagedProtocolPayload>) => {
          managedProtocolPayloadRef.current = mergeManagedProtocolPayload(
            managedProtocolPayloadRef.current,
            payload,
          );
        }
      : undefined,
    mutationTracker: options.context?.mutationTracker,
    // Forward the parent's plan-mode predicate to nested Agent turns.
    planModeBlockCheck: options.context?.planModeBlockCheck,
    // Forward parent guardrails so nested Agent turns share auto-mode state.
    guardrails: options.guardrails,
    parentAgentConfig: {
      get provider() { return options.provider; },
      get model() { return options.modelOverride ?? options.model; },
      get reasoningMode() { return options.reasoningMode; },
      get effort() { return options.effort; },
      get thinking() { return options.thinking; },
      repoIntelligenceMode: options.context?.repoIntelligenceMode,
      repoIntelligenceTrace: options.context?.repoIntelligenceTrace,
      ...(options.compaction !== undefined ? { compaction: { ...options.compaction } } : {}),
      ...(options.context?.contextDiagnostics !== undefined
        ? { contextDiagnostics: options.context.contextDiagnostics }
        : {}),
      ...(options.disablePromptCache !== undefined
        ? { disablePromptCache: options.disablePromptCache }
        : {}),
      ...(options.context?.shellExecution !== undefined
        ? { shellExecution: options.context.shellExecution }
        : {}),
      ...(options.sandbox !== undefined ? { sandbox: options.sandbox } : {}),
      ...(options.context?.permissionIntent !== undefined
        ? { permissionIntent: options.context.permissionIntent }
        : {}),
      ...(options.context?.prompt?.context?.some((entry) => entry.kind === 'rule')
        ? { applicationRules: renderApplicationRules(options.context.prompt) }
        : {}),
    },
    parentEvents: events,
    // FEATURE_067: onChildProgress removed — progress flows through
    // reportToolProgress → onToolProgress instead.
    onChildProgress: undefined,
    // FEATURE_123 v0.7.44 — agent identity propagation. Top-level
    // Worker leaves both undefined; child-executor forwards
    // `bundle.id` (self) + the parent's currentAgentId (parent) when
    // spawning a sub-runtime.
    currentAgentId: options.context?.currentAgentId,
    ...(actorTurnId !== undefined ? { actorTurnId } : {}),
    parentAgentId: options.context?.parentAgentId,
    // FEATURE_192 v0.7.44 Phase F — pull the goal-tools context from
    // the host-supplied binding (built by `buildGoalRuntimeBinding`).
    // When unset, leave undefined; the 3 goal tools fall back to
    // `makeDisabledGoalToolsContext()` at their own call site.
    sendMessageTurnCounter: { count: 0 },
    goalContext: options.context?.goalRuntime?.goalContext,
    // FEATURE_123 v0.7.44 — per-turn send_message flood throttle
    // counter. Allocated once per runtime; runner-driven.ts resets
    // `count = 0` at each turn boundary via beforeNextTurn.
    // FEATURE_246 Part A2 (ADR-046) — model-launched workflow capability. Wired
    // when the host configured a runs dir AND the turn runs as AMA. The prompt and
    // tool description limit activation to explicit user Workflow intent. A direct
    // run without the AMA label never hosts a workflow (fails the agentMode gate). The
    // lazy import keeps the static graph acyclic (workflows -> agent-runtime).
  };
  if (!context.actorControl && (options.agentMode === 'ama' || options.context?.actorSession)) {
    const actorSession = options.context?.actorSession ?? new CodingActorSession({
      maxConcurrentThreadsPerSession: options.maxConcurrentThreadsPerSession,
      sessionId,
    });
    context.actorHost = actorSession;
    context.actorControl = actorSession.attach(context, options);
  }
  context.workflowHost = buildWorkflowToolHost(
    options,
    sessionId,
    context.actorControl,
    context.actorHost,
    context.runTokenUsageSink,
  );
  return context;
}

/**
 * FEATURE_247 (R7/R8) — build the `hostMetadata` attribution map stamped onto
 * every workflow process event/snapshot for an inline-started `run_workflow`
 * run, so a host (KodaX-Space) can recover the originating session / surface /
 * project. Each field is included only when known (all values are strings, as
 * `WorkflowProcessSnapshot.hostMetadata` is `Record<string,string>`):
 *   - `sessionId`   — runtime-resolved session id
 *   - `surface`     — SDK-consumer profile surface (e.g. `code` | `partner`)
 *   - `taskSurface` — task surface (`cli` | `repl` | `plan`)
 *   - `projectRoot` — workspace/git root
 */
export function buildWorkflowHostMetadata(
  options: KodaXOptions,
  sessionId: string | undefined,
): Record<string, string> {
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(options.context?.agentProfile?.surface
      ? { surface: options.context.agentProfile.surface }
      : {}),
    ...(options.context?.taskSurface ? { taskSurface: options.context.taskSurface } : {}),
    ...(options.context?.gitRoot ? { projectRoot: options.context.gitRoot } : {}),
  };
}

function buildWorkflowToolHost(
  options: KodaXOptions,
  sessionId?: string,
  actorControl?: KodaXToolExecutionContext['actorControl'],
  actorHost?: KodaXToolExecutionContext['actorHost'],
  runTokenUsageSink?: KodaXToolExecutionContext['runTokenUsageSink'],
): WorkflowToolHost | undefined {
  const runsBaseDir = options.workflowRunsBaseDir;
  // Opt-in diagnostic for "the Worker has no run_workflow" reports: shows the
  // exact gate inputs at every tool-context build so a live run pinpoints which
  // condition failed (no runs dir vs not-amaw) without guessing. Set
  // KODAX_DEBUG_WORKFLOW_GATE=1. Off by default (zero cost on the hot path).
  if (process.env.KODAX_DEBUG_WORKFLOW_GATE) {
    const decision = runsBaseDir === undefined
      ? 'no-host: workflowRunsBaseDir undefined'
      : options.agentMode !== 'ama'
        ? `no-host: agentMode=${String(options.agentMode)} (need ama)`
        : options.context?.workflowIntent !== 'explicit'
          ? 'no-host: explicit Workflow intent absent'
          : 'host wired';
    emitKodaXDiagnostic({
      source: 'coding:workflow-gate',
      level: 'debug',
      message: 'Workflow host gate evaluated.',
      detail: {
        agentMode: options.agentMode,
        runsBaseDir,
        decision,
      },
    });
  }
  if (runsBaseDir === undefined) return undefined;
  // run_workflow is available only when the host attributes explicit intent.
  // dispatchManagedTask derives that marker from the standalone Workflow product
  // word; command/SDK paths set it structurally. A run without the AMA label
  // (a direct run or a leaf child) fails this gate.
  if (options.agentMode !== 'ama') return undefined;
  if (options.context?.workflowIntent !== 'explicit') return undefined;
  // `startInline` starts the run and returns a handle without awaiting it.
  const startInline: WorkflowToolHost['startInline'] = async ({ manifest, source, args, resumeFromRunId, signal }) => {
    // Lazy literal imports break the static cycle: workflow-runner imports
    // buildToolExecutionContext, so agent-runtime must not statically import
    // the workflows host/run-manager.
    const [{ startManagedWorkflow }, { getDefaultWorkflowRunManager }] = await Promise.all([
      import('../workflows/host.js'),
      import('../workflows/run-manager.js'),
    ]);
    // A Host keeps the Workflow running past the Run that started it, so only
    // its owner stops it; without a Host it stops with the Run.
    const runSignal = actorHost?.childrenOutliveRun === true ? undefined : options.abortSignal;
    const abortSignals = [runSignal, signal].filter(
      (s): s is AbortSignal => s !== undefined,
    );
    const combinedSignal = abortSignals.length === 0
      ? undefined
      : abortSignals.length === 1
        ? abortSignals[0]
        : AbortSignal.any(abortSignals);
    // FEATURE_246 (P1 review): live workflow progress reaches the REPL through
    // options.events.onWorkflowProcessEvent — already forwarded by the runner
    // (runWorkflowFromOptions). We do NOT subscribe the run manager here as well:
    // that would deliver every process event twice (the gap was the REPL not
    // *consuming* the hook, not the host not *emitting* it). The REPL renders it
    // with the same work-strip the slash path uses.
    const workflowOptions: KodaXOptions = {
      ...options,
      abortSignal: runSignal,
      ...(actorControl && actorHost || runTokenUsageSink !== undefined
        ? {
            context: {
              ...options.context,
              ...(actorControl && actorHost ? { actorControl, actorHost } : {}),
              ...(runTokenUsageSink !== undefined ? { runTokenUsageSink } : {}),
            },
          }
        : {}),
    };
    const parentCredentialProviders = currentProviderCredentialLeaseProviders();
    const workflowRunId = parentCredentialProviders === undefined
      ? undefined
      : `run-${Date.now().toString(36)}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const credentialScope = parentCredentialProviders === undefined || workflowRunId === undefined
      ? undefined
      : deriveCurrentProviderCredentialLeaseScope(parentCredentialProviders, {
          kind: 'workflow',
          workflowRunId,
        });
    const closeCredentialScopeOnAbort = (): void => {
      credentialScope?.close('Workflow cancelled');
    };
    if (credentialScope !== undefined && combinedSignal !== undefined) {
      if (combinedSignal.aborted) closeCredentialScopeOnAbort();
      else combinedSignal.addEventListener('abort', closeCredentialScopeOnAbort, { once: true });
    }
    const releaseCredentialAbort = (): void => {
      combinedSignal?.removeEventListener('abort', closeCredentialScopeOnAbort);
    };
    const startWorkflow = () => startManagedWorkflow({
      source: { kind: 'inline', manifest, source },
      args,
      options: workflowOptions,
      runsBaseDir,
      ...(workflowRunId === undefined ? {} : { runId: workflowRunId }),
      manager: getDefaultWorkflowRunManager(),
      // FEATURE_246 Part D: resume seeds the result cache from the prior run.
      // Path-traversal guard lives in resolveResumeFromRunDir (model-supplied id).
      ...(() => {
        const resumeFromRunDir = resolveResumeFromRunDir(runsBaseDir, resumeFromRunId);
        return resumeFromRunDir ? { resumeFromRunDir } : {};
      })(),
      ...(combinedSignal ? { signal: combinedSignal } : {}),
      // FEATURE_247 (R7/R8): host attribution on workflow process events. The
      // hostMetadata map flows through the tracker onto every emitted
      // WorkflowProcessSnapshot, so a consumer (KodaX-Space) subscribed to
      // onWorkflowProcessEvent can recover which session / surface / project an
      // inline-started run belongs to.
      processMetadata: { hostMetadata: buildWorkflowHostMetadata(options, sessionId) },
    });
    let started: Awaited<ReturnType<typeof startManagedWorkflow>>;
    try {
      started = credentialScope === undefined
        ? await startWorkflow()
        : await runWithProviderCredentialLeaseScope(credentialScope, startWorkflow);
    } catch (error: unknown) {
      releaseCredentialAbort();
      credentialScope?.close('Workflow start failed');
      throw error;
    }
    if (started.kind === 'declined') {
      releaseCredentialAbort();
      credentialScope?.close('Workflow declined');
      return { kind: 'declined', reason: started.reason };
    }
    const workflowQualityWarnings = started.qualityWarnings?.map(
      (warning) => `${warning.code}: ${warning.message}`,
    );
    const managedDone = credentialScope === undefined
      ? started.managed.done
      : started.managed.done.finally(() => {
          releaseCredentialAbort();
          credentialScope.close('Workflow settled');
        });
    const done = managedDone.then((outcome): WorkflowToolHostResult => {
      const snap = started.managed.getSnapshot?.();
      const verificationWarnings = outcome.kind === 'completed'
        ? outcome.state.events.reduce<string[]>((names, event) => {
            if (event.type === 'agent_unverified') {
              const name = event.data?.name ?? event.data?.taskId;
              names.push(typeof name === 'string' && name.length > 0 ? name : 'agent');
            }
            return names;
          }, [])
        : [];
      return {
        kind: 'started',
        runId: started.runId,
        ...(snap?.status !== undefined ? { status: snap.status } : {}),
        ...(snap?.resultText !== undefined ? { resultText: snap.resultText } : {}),
        ...(snap?.error !== undefined ? { error: snap.error } : {}),
        ...(verificationWarnings.length > 0 ? { verificationWarnings } : {}),
        ...(workflowQualityWarnings && workflowQualityWarnings.length > 0 ? { workflowQualityWarnings } : {}),
      };
    });
    return {
      kind: 'started',
      runId: started.runId,
      done,
      ...(workflowQualityWarnings && workflowQualityWarnings.length > 0 ? { workflowQualityWarnings } : {}),
    };
  };
  return {
    startInline,
    runInline: async (input) => {
      const s = await startInline(input);
      if (s.kind === 'declined') return { kind: 'declined', reason: s.reason };
      return await s.done;
    },
  };
}

interface PathReadCapableRuntime {
  hasPathReadHandlers?(): boolean;
  runPathReadHook?: (
    payload: ExtensionPathReadHookContext,
  ) => PathReadPolicyVerdict | Promise<PathReadPolicyVerdict>;
  runHook?: (
    hook: 'path:read',
    payload: ExtensionPathReadHookContext,
  ) => Promise<PathReadPolicyVerdict | undefined>;
}

const composedReadablePathBase = new WeakMap<
  (candidate: string) => void,
  ((candidate: string) => void) | undefined
>();

function unwrapBaseReadablePathGuard(
  guard: ((candidate: string) => void) | undefined,
): ((candidate: string) => void) | undefined {
  if (guard === undefined) return undefined;
  return composedReadablePathBase.has(guard) ? composedReadablePathBase.get(guard) : guard;
}

function createSyncReadablePathGuard(
  assertReadablePathEntry: (candidate: string, kind: 'file' | 'directory') => void | Promise<void>,
  baseAssertReadablePath: ((candidate: string) => void) | undefined,
): (candidate: string) => void {
  const guard = (candidate: string): void => {
    const outcome = assertReadablePathEntry(candidate, 'file');
    if (isPromiseLike<void>(outcome)) {
      void Promise.resolve(outcome).catch(() => undefined);
      throw new Error('Path read denied: async path:read hook cannot be evaluated synchronously.');
    }
  };
  composedReadablePathBase.set(guard, baseAssertReadablePath);
  return guard;
}

function runPathReadForRuntime(
  runtime: CapabilityRuntimeContract | undefined,
  payload: ExtensionPathReadHookContext,
): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict> {
  const hookRuntime = runtime as PathReadCapableRuntime | undefined;
  if (typeof hookRuntime?.runPathReadHook === 'function') {
    return hookRuntime.runPathReadHook(payload);
  }
  if (typeof hookRuntime?.runHook === 'function') {
    return hookRuntime.runHook('path:read', payload);
  }
  return runActivePathReadHook(payload);
}

function createReadablePathEntryGuard(
  baseAssertReadablePath: ((candidate: string) => void) | undefined,
  runtime: CapabilityRuntimeContract | undefined,
  sessionId: string | undefined,
  actorIdentity: ExtensionActorIdentity,
): (candidate: string, kind: 'file' | 'directory') => void | Promise<void> {
  return (candidate, kind) => {
    if (kind === 'file' && baseAssertReadablePath !== undefined) {
      baseAssertReadablePath(candidate);
    }
    const payload: ExtensionPathReadHookContext = {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...actorIdentity,
      path: candidate,
      kind,
    };
    const verdict = runPathReadForRuntime(runtime, payload);
    if (verdict === undefined) return;
    if (isPromiseLike<PathReadPolicyVerdict>(verdict)) {
      return Promise.resolve(verdict).then((resolved) => {
        if (resolved !== undefined) {
          throw new Error(
            typeof resolved === 'string'
              ? resolved
              : 'Path read denied by extension policy.',
          );
        }
      });
    }
    throw new Error(
      typeof verdict === 'string'
        ? verdict
        : 'Path read denied by extension policy.',
    );
  };
}
