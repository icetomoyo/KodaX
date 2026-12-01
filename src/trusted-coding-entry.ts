import {
  KodaXClient as CodingKodaXClient,
  agentHomeWriteRefusal,
  allowAll,
  assertTrustedTextMutationPolicy,
  detectCatastrophicShellCommand,
  isAgentHomeHostLoadedTarget,
  isAlwaysConfirmPath,
  isUserOwnedKodaXStatePath,
  isPlanModeAllowedPath,
  resolveToolTargetPath,
  createDefaultCodingAgent as createCodingDefaultCodingAgent,
  createKodaXTaskRunner as createCodingKodaXTaskRunner,
  runKodaX as runCodingKodaX,
  runManagedTask as runCodingManagedTask,
  startKodaX as startCodingKodaX,
  resolveToolBridgeTarget,
  type Agent,
  type CreateKodaXTaskRunnerOptions,
  type KodaXAgentWorkerSpec,
  type KodaXEvents,
  type KodaXOptions,
  type KodaXResult,
  type OrchestrationWorkerRunner,
  type PresetDispatcher,
  type RunningSession,
} from '@kodax-ai/coding';

import { createTrustedTextMutationHost } from './windows-text-transaction.js';
import { createTrustedTextApprovals, TEXT_TARGET_TOOLS } from './trusted-text-approvals.js';
import type { ToolGuardrail } from '@kodax-ai/agent';
import { isDeepStrictEqual } from 'node:util';
import type { KodaXTrustedTextToolCall } from '@kodax-ai/coding';

let warnedAllowAllRefusal = false;

/** Tells the embedding program, once, that `allowAll` does not approve calls only a user may approve. */
function warnAllowAllRefusal(name: string): void {
  if (warnedAllowAllRefusal) return;
  warnedAllowAllRefusal = true;
  process.emitWarning(
    `KodaX refused the tool call "${name}": it writes KodaX state or runs a command nobody can undo, `
      + 'and allowAll approves no such call. Pass your own events.beforeToolExecute to decide these calls.',
    { code: 'KODAX_ALLOW_ALL_REFUSED' },
  );
}

function withDirectTextApprovals<TOptions extends KodaXOptions>(
  options: TOptions, approvals: ReturnType<typeof createTrustedTextApprovals>,
  workspaceRoot: string, executionCwd: string,
): TOptions {
  const events = options.events;
  // Without a Host callback the gate runs only read-only tools, so there is
  // nothing to grant; wrapping would install an allow-everything callback.
  const hostApproves = events?.beforeToolExecute;
  // Plan writes only its plan doc and system temp. Edits writes system temp and
  // auto-writable Agent home paths without approval.
  const admittedWithoutApproval = (name: string, input: Record<string, unknown>): boolean => {
    if (!TEXT_TARGET_TOOLS.has(name) || typeof input.path !== 'string') return false;
    const mode = options.context?.resolveShellPermissionMode?.();
    if (mode === 'plan') return isPlanModeAllowedPath(input.path, workspaceRoot, executionCwd);
    return mode === 'accept-edits'
      && !isAlwaysConfirmPath(resolveToolTargetPath(input.path, { executionCwd }), workspaceRoot);
  };
  const textTarget = (name: string, input: Record<string, unknown>): string | undefined => (
    TEXT_TARGET_TOOLS.has(name) && typeof input.path === 'string'
      ? resolveToolTargetPath(input.path, { executionCwd }) : undefined
  );
  const kodaxStateRefusal = (name: string, input: Record<string, unknown>): string | undefined => {
    const target = textTarget(name, input);
    return target === undefined ? undefined : agentHomeWriteRefusal(target, executionCwd);
  };
  // KodaX state only the user may approve. Full Access writes it directly,
  // except code the Host loads; Plan refuses it through its own policy.
  const needsUserApproval = (name: string, input: Record<string, unknown>): boolean => {
    const target = textTarget(name, input);
    if (target === undefined) return false;
    const mode = options.context?.resolveShellPermissionMode?.();
    if (mode === 'full-access') return isAgentHomeHostLoadedTarget(target, executionCwd);
    return mode !== 'plan' && isUserOwnedKodaXStatePath(target, workspaceRoot);
  };
  // Full Access still needs the user for a command nobody can undo.
  const catastrophicCommand = (name: string, input: Record<string, unknown>): string | undefined => (
    name === 'bash' && typeof input.command === 'string'
      && options.context?.resolveShellPermissionMode?.() === 'full-access'
      ? detectCatastrophicShellCommand(input.command, workspaceRoot, executionCwd)
      : undefined
  );
  const reviewedCalls = new Map<string, KodaXTrustedTextToolCall>();
  const beforeToolExecute: KodaXEvents['beforeToolExecute'] = hostApproves && (async (name, input, meta) => {
    const id = meta?.toolId;
    const reviewed = id === undefined ? undefined : reviewedCalls.get(id);
    if (id !== undefined) { approvals.revoke(id); reviewedCalls.delete(id); }
    const refusal = kodaxStateRefusal(name, input);
    if (refusal !== undefined) return refusal;
    // `allowAll` asks no one, so it answers like a missing hook on the mainline
    // entry: calls only a user may approve are refused, the rest run.
    const decision = hostApproves === allowAll ? undefined : await hostApproves(name, input, meta);
    const userApproval = needsUserApproval(name, input);
    if (id !== undefined) {
      const call = { id, name, input };
      // The direct entry has no Plan policy of its own, so even a host approval
      // reaches only the paths Plan allows.
      const planMode = options.context?.resolveShellPermissionMode?.() === 'plan';
      const admitted = userApproval ? decision === true
        : planMode
          ? (decision === true || decision === undefined) && admittedWithoutApproval(name, input)
          : decision === true || (decision === undefined
            && (isDeepStrictEqual(call, reviewed) || admittedWithoutApproval(name, input)));
      if (admitted) approvals.grant(call);
    }
    if (userApproval && decision === undefined) {
      warnAllowAllRefusal(name);
      return `[Blocked] ${String(input.path)} is KodaX state only the user may approve, and this entry has no approval hook to ask them. Tell the user what should change instead.`;
    }
    const catastrophic = catastrophicCommand(name, input);
    if (catastrophic !== undefined && decision !== true) {
      if (decision === undefined) warnAllowAllRefusal(name);
      return decision === undefined
        ? `[Blocked] ${catastrophic} Full Access still needs the user for it, and this entry has no approval hook to ask them. Tell the user what you intended instead.`
        : decision;
    }
    return decision ?? true;
  });
  return {
    ...options,
    guardrails: options.guardrails?.map((guardrail) => {
      if (guardrail.kind !== 'tool' || guardrail.name !== 'auto-mode') return guardrail;
      const beforeTool = (guardrail as ToolGuardrail).beforeTool;
      if (!beforeTool) return guardrail;
      return { ...guardrail, kind: 'tool', async beforeTool(call, context) {
        const bridge = resolveToolBridgeTarget(call);
        const concreteCall = bridge?.ok ? bridge.call : call;
        approvals.revoke(concreteCall.id);
        reviewedCalls.delete(concreteCall.id);
        const refusal = kodaxStateRefusal(concreteCall.name, concreteCall.input);
        if (refusal !== undefined) return { action: 'block', reason: refusal };
        // The approval hook decides this call, so the reviewer never sees it.
        if (needsUserApproval(concreteCall.name, concreteCall.input)) return { action: 'allow' };
        const verdict = await beforeTool.call(guardrail, call, context);
        if (verdict.action === 'allow') reviewedCalls.set(concreteCall.id, structuredClone(concreteCall));
        return verdict;
      } } satisfies ToolGuardrail;
    }),
    events: {
      ...events,
      ...(beforeToolExecute && { beforeToolExecute }),
      onToolExecutionEnd(tool, meta) {
        approvals.revoke(tool.id);
        events?.onToolExecutionEnd?.(tool, meta);
      },
    },
  };
}

export function withTrustedTextMutationHost<TOptions extends KodaXOptions>(
  options: TOptions,
): TOptions {
  if (options.context?.trustedTextMutationHost !== undefined) return options;
  const workspaceRoot = options.context?.gitRoot
    ?? options.context?.executionCwd
    ?? process.cwd();
  const executionCwd = options.context?.executionCwd ?? workspaceRoot;
  // Every mode issues receipts: Full Access needs one for Host-loaded code.
  const approvals = createTrustedTextApprovals(
    executionCwd, () => options.context?.resolveShellPermissionMode?.() !== undefined,
  );
  const trustedTextMutationHost = createTrustedTextMutationHost(
    () => [
      workspaceRoot,
      executionCwd,
      ...(options.context?.workspaceSandboxRoots?.list() ?? []),
    ],
    (canonicalTarget, approvedRequest) => assertTrustedTextMutationPolicy(
      canonicalTarget, executionCwd, [], options.context?.resolveShellPermissionMode?.() === 'full-access',
      approvedRequest,
    ),
    () => options.context?.resolveShellPermissionMode?.() === 'full-access',
    approvals.authorize,
  );
  return withDirectTextApprovals({
    ...options,
    context: {
      ...options.context,
      trustedTextMutationHost,
    },
  } as TOptions, approvals, workspaceRoot, executionCwd);
}

/** KodaX-owned root SDK entry (managed Worker) with the native trusted-text authority bound. */
export function runKodaX(options: KodaXOptions, prompt: string): Promise<KodaXResult> {
  return runCodingKodaX(withTrustedTextMutationHost(options), prompt);
}

/** Non-blocking KodaX-owned root SDK entry with the same trusted-text authority. */
export function startKodaX(options: KodaXOptions, prompt: string): RunningSession {
  return startCodingKodaX(withTrustedTextMutationHost(options), prompt);
}

/** Managed KodaX entry with the same trusted-text authority. */
export function runManagedTask(options: KodaXOptions, prompt: string): Promise<KodaXResult> {
  return runCodingManagedTask(withTrustedTextMutationHost(options), prompt);
}

/** Public task-runner factory whose default and custom Run paths receive the text authority. */
export function createKodaXTaskRunner<
  TTask extends KodaXAgentWorkerSpec = KodaXAgentWorkerSpec,
>(options: CreateKodaXTaskRunnerOptions<TTask>): OrchestrationWorkerRunner<TTask, string> {
  const runAgent = options.runAgent ?? runCodingKodaX;
  const createOptions = options.createOptions;
  return createCodingKodaXTaskRunner({
    ...options,
    createOptions: (task, context, defaultOptions) => withTrustedTextMutationHost(
      createOptions?.(task, context, defaultOptions) ?? defaultOptions,
    ),
    runAgent: (runOptions, prompt) => runAgent(withTrustedTextMutationHost(runOptions), prompt),
  });
}

/** Built-in coding preset whose Runner substrate binds final preset options at execution time. */
export function createDefaultCodingAgent(
  overrides: Partial<Omit<Agent, 'name' | 'instructions'>> = {},
): Agent {
  const codingAgent = createCodingDefaultCodingAgent(overrides);
  const substrate = codingAgent.substrateExecutor as PresetDispatcher;
  return Object.freeze({
    ...codingAgent,
    substrateExecutor: ((agent, input, options, tracingContext) => {
      const presetOptions = (options?.presetOptions ?? {}) as KodaXOptions;
      return substrate(
        agent,
        input,
        { ...options, presetOptions: withTrustedTextMutationHost(presetOptions) },
        tracingContext,
      );
    }) satisfies PresetDispatcher,
  });
}

/** Stateful SDK client with a fresh text authority for each send. */
export class KodaXClient extends CodingKodaXClient {
  constructor(options: KodaXOptions) {
    super(options, runKodaX);
  }
}

export { KodaXClient as Client };
