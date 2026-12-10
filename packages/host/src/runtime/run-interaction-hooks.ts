import {
  classifyRuntimeKodaXStateWrite,
  getRuntimeAutoModeGuardrail,
  KODAX_STATE_APPROVAL_REASON,
  resolveRuntimeExecutionCwd,
  runtimeAutoModeDecisionKey,
  runtimeCatastrophicShellCommand,
  runtimeReadOnlyRootRefusal,
  runtimeShellPermissionIdentity,
} from './auto-mode.js';
import { normalizeError } from './errors.js';
import type {
  RuntimePendingUserInputResolution,
  RuntimePermissionGrantContext,
  RuntimePermissionPolicyFacts,
  RuntimePermissionToolDecision,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import { RUNTIME_PERMISSION_BRIDGE_TOOLS } from './limits.js';
import { decisionToToolDecision, resolveRuntimePermissionPolicy } from './permission-policy.js';
import { previewInput, proposedChange } from './permission-preview.js';
import type { RuntimeRunPhase, RuntimeUserInputKind } from './types.js';
import { isAskUserUnanswered, type RunnerToolCall } from '@kodax-ai/agent';
import {
  allowAll,
  approvalUnavailableToolResult,
  type AskUserAnswer,
  type AskUserMultiOptions,
  type AskUserQuestionOptions,
  type AskUserUnanswered,
  CANCELLED_TOOL_RESULT_MESSAGE,
  isReadOnlyMcpCall,
  type KodaXEvents,
  type KodaXToolEventMeta,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import type { RuntimeEventOptions } from './event-wrapper.js';

async function waitForRuntimeUserInput<T>(
  userInputs: RuntimeUserInputRegistry,
  pendingInput: ReturnType<RuntimeUserInputRegistry["trackAndWait"]>,
  execute: ((signal: AbortSignal) => Promise<T>) | undefined,
): Promise<RuntimePendingUserInputResolution> {
  if (execute === undefined) return pendingInput.response;
  const controller = new AbortController();
  let failure: { readonly error: unknown } | undefined;
  const hook = Promise.resolve()
    .then(() => execute(controller.signal))
    .then((answer) => {
      const resolution: RuntimePendingUserInputResolution = isAskUserUnanswered(answer) && answer.reason !== "timeout"
        ? { status: "unanswered", reason: answer.reason }
        : answer === undefined || answer === CANCELLED_TOOL_RESULT_MESSAGE
          ? { status: "unanswered", reason: "skipped" }
          : { status: "answered", answer };
      userInputs.resolve(pendingInput.request.id, resolution);
      // A deadline or competing response may have won before this callback.
      return pendingInput.response;
    })
    .catch((error: unknown) => {
      const result = userInputs.resolve(pendingInput.request.id, { status: "dismissed" }, undefined, "host_failed");
      // Settlement resolves pendingInput synchronously; preserve its error even
      // when that promise wins the race below.
      if (result.accepted) failure = { error };
      // A superseded callback cannot change the owner's settled outcome.
      return pendingInput.response;
    });
  try {
    const resolution = await Promise.race([pendingInput.response, hook]);
    if (failure) throw failure.error;
    return resolution;
  } finally {
    controller.abort();
  }
}

export function createRunInteractionHooks(input: RuntimeEventOptions) {
  const { record, permissions, original, userInputs, onPhase, enableSharedInteractions } = input;
  // Exact calls a person approved at admission. An extension ask about the
  // same call then needs no second prompt.
  const approvedAtAdmission = new Set<string>();
  const withPermissionPhase = async <T>(wait: () => Promise<T>): Promise<T> => {
    const previousPhase = record.phase;
    if (record.phase === "running") {
      onPhase("waiting_permission");
    }
    try {
      return await wait();
    } finally {
      if (record.phase === "waiting_permission") {
        onPhase(previousPhase === "queued" ? "running" : previousPhase);
      }
    }
  };
  const authorizeTrackedPermission = async (
    tool: string,
    toolInput: Record<string, unknown>,
    meta: KodaXToolEventMeta | undefined,
    shellPermission:
      | Pick<RuntimePermissionGrantContext, "shell" | "shellContractFingerprint">
      | undefined,
    oneCallReason?: string,
  ): Promise<RuntimePermissionToolDecision> => {
    const stoppedBeforePermission = managedStopDecision();
    if (stoppedBeforePermission !== undefined) return stoppedBeforePermission;
    if (asksNobody()) return approvalUnavailableToolResult(tool);
    const executionCwd = resolveRuntimeExecutionCwd(record);
    const diff = await proposedChange(tool, toolInput, executionCwd);
    // The Run may have been stopped while the file was read.
    const stoppedWhilePlanning = managedStopDecision();
    if (stoppedWhilePlanning !== undefined) return stoppedWhilePlanning;
    const previousPhase = record.phase;
    if (record.phase === "running") {
      onPhase("waiting_permission");
    }
    const pendingPermission = permissions.trackAndWait(
      {
        sessionId: meta?.sessionId ?? record.sessionId,
        runId: record.runId,
        ...((meta?.turnId ?? record.turnId)
          ? { turnId: meta?.turnId ?? record.turnId }
          : {}),
        ...(meta?.toolId ? { toolCallId: meta.toolId } : {}),
        toolName: tool,
        ...(oneCallReason !== undefined ? { reason: oneCallReason } : {}),
        ...(oneCallReason !== undefined && meta?.extensionAsks !== undefined ? { extensionAsks: meta.extensionAsks } : {}),
        inputPreview: previewInput(toolInput),
        ...(diff !== undefined ? { diff } : {}),
        executionCwd,
      },
      undefined,
      // The request is about this one call, so the answer must not
      // become a grant: the request offers no grant suggestions.
      oneCallReason !== undefined ? undefined : {
        toolInput,
        ...(shellPermission ?? {}),
        ...(typeof record.start?.options.context?.gitRoot === "string"
          ? { projectRoot: record.start.options.context.gitRoot }
          : {}),
      },
    );
    try {
      return decisionToToolDecision(await pendingPermission.response);
    } catch (error: unknown) {
      permissions.resolve(pendingPermission.request.id, {
        type: "reject",
        reason: normalizeError(error).message,
      });
      const stoppedAfterPermissionError = managedStopDecision();
      if (stoppedAfterPermissionError !== undefined) {
        return stoppedAfterPermissionError;
      }
      throw error;
    } finally {
      if (record.phase === "waiting_permission") {
        onPhase(previousPhase === "queued" ? "running" : previousPhase);
      }
    }
  };
  const authorizeForcedPermission = (
    call: RunnerToolCall,
  ): Promise<RuntimePermissionToolDecision> => {
    // FEATURE_299: register the exact call so its admission pass treats
    // this escalation as an explicit forced permission, one-shot.
    const forcedKey = runtimeAutoModeDecisionKey(call);
    if (forcedKey !== undefined) record.forcedPermissionCalls?.add(forcedKey);
    return authorizeTrackedPermission(
      call.name,
      call.input,
      {
        sessionId: record.sessionId,
        ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
        toolId: call.id,
      },
      runtimeShellPermissionIdentity(record),
    );
  };
  /** The Session of this Run puts nothing to a person, so a question or an approval request is answered at once. */
  const asksNobody = (): boolean => record.start?.options.interactions === "reject";
  const managedStopDecision = (): string | undefined =>
    record.actorDurabilityFailure?.terminal.message
    ?? (record.mode === "managed_task"
      && record.stop !== undefined
      && record.abortController?.signal.aborted === true
      ? record.stop.reason
      : undefined);
  let pendingUserInputPhases = 0;
  let phaseBeforeUserInput: RuntimeRunPhase | undefined;
  const enterUserInputPhase = (): void => {
    if (pendingUserInputPhases === 0) {
      phaseBeforeUserInput = record.phase;
      if (record.phase === "running") onPhase("waiting_user_input");
    }
    pendingUserInputPhases += 1;
  };
  const leaveUserInputPhase = (): void => {
    pendingUserInputPhases -= 1;
    if (pendingUserInputPhases !== 0) return;
    const restorePhase = phaseBeforeUserInput;
    phaseBeforeUserInput = undefined;
    if (record.phase === "waiting_user_input" && restorePhase !== undefined) {
      onPhase(restorePhase);
    }
  };
  const runWithUserInputPhase = async <T>(
    kind: RuntimeUserInputKind,
    options: unknown,
    meta: KodaXToolEventMeta | undefined,
    execute: ((signal: AbortSignal) => Promise<T>) | undefined,
    dismissed: T,
    stopped: T = dismissed,
  ): Promise<T | AskUserUnanswered> => {
    if (managedStopDecision() !== undefined) return stopped;
    if (asksNobody()) return { unanswered: true, reason: "non_interactive" };
    const pendingInput = userInputs.trackAndWait({
      sessionId: meta?.sessionId ?? record.sessionId,
      runId: record.runId,
      ...((meta?.turnId ?? record.turnId)
        ? { turnId: meta?.turnId ?? record.turnId }
        : {}),
      kind,
      options,
    });
    enterUserInputPhase();
    try {
      const resolution = await waitForRuntimeUserInput(
        userInputs,
        pendingInput,
        execute,
      );
      return resolution.status === "answered"
        ? (resolution.answer as T)
        : resolution.status === "unanswered"
          ? { unanswered: true, reason: resolution.reason }
          : dismissed;
    } finally {
      leaveUserInputPhase();
    }
  };
  const hooks: KodaXEvents = {
    beforeToolExecute: async (
      tool: string,
      toolInput: Record<string, unknown>,
      meta?: KodaXToolEventMeta,
    ): Promise<RuntimePermissionToolDecision> => {
      if (input.toolCeiling !== undefined && !input.toolCeiling.includes(tool)) {
        return `Tool ${tool} is outside this Actor turn's trusted authorization.`;
      }
      const stoppedBeforeAdmission = managedStopDecision();
      if (stoppedBeforeAdmission !== undefined) return stoppedBeforeAdmission;
      const exactCall: RunnerToolCall = {
        id: meta?.toolId ?? `runtime_${tool}`,
        name: tool,
        input: toolInput,
      };
      const exactCallKey = runtimeAutoModeDecisionKey(exactCall);
      if (exactCallKey !== undefined) approvedAtAdmission.delete(exactCallKey);
      const forcedPermission = exactCallKey !== undefined
        && record.forcedPermissionCalls?.delete(exactCallKey) === true;
      const permissionMode = hostInfrastructure.normalizePermissionMode(record.permissionMode);
      const kodaxState = classifyRuntimeKodaXStateWrite(record, tool, toolInput);
      if (kodaxState.refusal !== undefined) return kodaxState.refusal;
      const readOnlyRefusal = runtimeReadOnlyRootRefusal(record, tool, toolInput);
      if (readOnlyRefusal !== undefined) return readOnlyRefusal;
      const catastrophic = permissionMode === "full-access"
        ? runtimeCatastrophicShellCommand(record, tool, toolInput)
        : undefined;
      // Only the user approves these, one call at a time.
      const oneCallReason = kodaxState.userOwned
        ? KODAX_STATE_APPROVAL_REASON
        : catastrophic === undefined
          ? undefined
          : `${catastrophic} Full Access still asks before running it, and the approval covers this one call.`;
      if (permissionMode === "full-access" && !forcedPermission) {
        const fullAccessDecision = resolveRuntimePermissionPolicy(
          record,
          tool,
          toolInput,
        );
        if (fullAccessDecision !== undefined) return fullAccessDecision;
        // `undefined` in Full Access is reachable only for deleting an
        // important folder, which goes to the user.
      }
      const autoGuardrail = getRuntimeAutoModeGuardrail(record);
      // Auto asks the user, not its reviewer, about KodaX state only the user
      // may approve: a misjudged write leaks a key or runs code as the Host.
      const runtimeOwnsAutoDecision =
        autoGuardrail !== undefined &&
        permissionMode === "auto" &&
        !kodaxState.userOwned;
      if (runtimeOwnsAutoDecision && !forcedPermission) {
        if (RUNTIME_PERMISSION_BRIDGE_TOOLS.has(tool)) return true;
        if (tool !== "bash") {
          const hostDecision = await original?.beforeToolExecute?.(
            tool,
            toolInput,
            meta,
          );
          const stoppedAfterHostDecision = managedStopDecision();
          if (stoppedAfterHostDecision !== undefined) {
            return stoppedAfterHostDecision;
          }
          if (hostDecision !== undefined && hostDecision !== true) {
            return hostDecision;
          }
        }
        const allowed =
          meta?.toolId !== undefined &&
          autoGuardrail.consumeAllowedCall({
            id: meta.toolId,
            name: tool,
            input: toolInput,
          });
        if (!allowed) {
          return "[Blocked] Runtime auto mode did not classify this concrete tool call.";
        }
        record.trustedTextApprovals?.grant(exactCall);
        return true;
      }
      // Whatever admits this exact call (policy, grant, host hook or user
      // answer) also authorizes its text write outside the Runtime roots.
      const admit = (decision: RuntimePermissionToolDecision) => {
        if (decision === true) record.trustedTextApprovals?.grant(exactCall);
        return decision;
      };
      // MCP tools carry their own read-only declaration; the policy needs it
      // wherever mcp_call is not otherwise auto-allowed.
      const policyFacts: RuntimePermissionPolicyFacts = tool === "mcp_call"
        && (permissionMode === "plan" || permissionMode === "accept-edits")
        ? {
            mcpReadOnly: await isReadOnlyMcpCall(
              toolInput,
              record.start?.options.extensionRuntime,
              record.start?.options.context?.allowedMcpServers,
            ),
          }
        : {};
      if (permissionMode === "accept-edits" && tool === "bash") {
        // Edits also attempts the OS sandbox before creating user permission
        // work. A failed boundary escalates through the runtime's forced
        // permission authority with the exact current call.
        return true;
      }
      if (hostInfrastructure.normalizePermissionMode(record.permissionMode) === "plan") {
        const planDecision = resolveRuntimePermissionPolicy(
          record,
          tool,
          toolInput,
          policyFacts,
        );
        if (planDecision !== true && planDecision !== undefined)
          return planDecision;
      }
      const shellPermission = runtimeShellPermissionIdentity(record);
      // A one-call approval never comes from a standing grant.
      if (
        oneCallReason === undefined &&
        permissions.isGranted(
          meta?.sessionId ?? record.sessionId,
          tool,
          toolInput,
          resolveRuntimeExecutionCwd(record),
          shellPermission?.shell,
          shellPermission?.shellContractFingerprint,
        )
      ) {
        return admit(true);
      }
      // An in-process host hook is authoritative. The runtime policy is the
      // fallback for headless/daemon execution where no executable callback can
      // cross the wire.
      const policyDecision = original?.beforeToolExecute === undefined
        ? resolveRuntimePermissionPolicy(record, tool, toolInput, policyFacts)
        : undefined;
      if (policyDecision !== undefined) return admit(policyDecision);
      // FEATURE_298 T14: exactly one authority answers each action. An
      // in-process embedder hook owns the decision and no runtime permission
      // request exists for it; headless execution answers through the shared
      // permission registry.
      // `allowAll` asks no one, so a call only the user may approve goes to
      // the user approval channel instead.
      const hookAnswers = original?.beforeToolExecute !== undefined
        && !(oneCallReason !== undefined && original.beforeToolExecute === allowAll);
      if (original?.beforeToolExecute && hookAnswers) {
        const hostHook = original.beforeToolExecute;
        return withPermissionPhase(async () => {
          const decision = await hostHook(tool, toolInput, meta);
          return admit(managedStopDecision() ?? decision);
        });
      }
      // A reason makes the request one-call only: it offers no grant.
      const decision = await authorizeTrackedPermission(
        tool, toolInput, meta, shellPermission, oneCallReason,
      );
      if (decision === true && exactCallKey !== undefined) approvedAtAdmission.add(exactCallKey);
      return admit(decision);
    },
    // An embedder that owns approvals but cannot answer an extension ask
    // leaves the member out, so the permission gate blocks the call.
    ...(original?.beforeToolExecute !== undefined && original.requestToolApproval === undefined
      ? {}
      : {
          requestToolApproval: async (
            tool: string,
            toolInput: Record<string, unknown>,
            reason: string,
            meta?: KodaXToolEventMeta,
          ): Promise<RuntimePermissionToolDecision> => {
            const stoppedBeforeApproval = managedStopDecision();
            if (stoppedBeforeApproval !== undefined) return stoppedBeforeApproval;
            const exactCallKey = runtimeAutoModeDecisionKey({
              id: meta?.toolId ?? `runtime_${tool}`,
              name: tool,
              input: toolInput,
            });
            if (exactCallKey !== undefined && approvedAtAdmission.delete(exactCallKey)) return true;
            const hostApproval = original?.requestToolApproval;
            if (hostApproval) {
              return withPermissionPhase(async () => {
                const decision = await hostApproval(tool, toolInput, reason, meta);
                return managedStopDecision() ?? decision;
              });
            }
            return authorizeTrackedPermission(tool, toolInput, meta, undefined, reason);
          },
        }),
    ...(original?.askUser || enableSharedInteractions
      ? {
          askUser: (
            options: AskUserQuestionOptions,
            meta?: KodaXToolEventMeta,
          ): Promise<AskUserAnswer | AskUserUnanswered> =>
            runWithUserInputPhase(
              "askUser",
              options,
              meta,
              original?.askUser
                ? (signal) => original.askUser!(options, meta, { signal })
                : undefined,
              CANCELLED_TOOL_RESULT_MESSAGE,
              "",
            ),
        }
      : {}),
    ...(original?.askUserMulti || enableSharedInteractions
      ? {
          askUserMulti: (
            options: AskUserMultiOptions,
            meta?: KodaXToolEventMeta,
          ): Promise<Record<string, AskUserAnswer> | AskUserUnanswered | undefined> =>
            runWithUserInputPhase(
              "askUserMulti",
              options,
              meta,
              original?.askUserMulti
                ? (signal) => original.askUserMulti!(options, meta, { signal })
                : undefined,
              undefined,
            ),
        }
      : {}),
    ...(original?.askUserInput || enableSharedInteractions
      ? {
          askUserInput: (
            options: { question: string; default?: string },
            meta?: KodaXToolEventMeta,
          ): Promise<string | AskUserUnanswered | undefined> =>
            runWithUserInputPhase(
              "askUserInput",
              options,
              meta,
              original?.askUserInput
                ? (signal) => original.askUserInput!(options, meta, { signal })
                : undefined,
              undefined,
            ),
        }
      : {}),
  };
  return { hooks, authorizeForcedPermission, asksNobody };
}
