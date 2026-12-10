import { resolveRuntimeExecutionCwd, runtimeCatastrophicShellCommand, runtimeReadOnlyRootRefusal } from './auto-mode.js';
import type { RuntimePermissionPolicyFacts, RuntimePermissionToolDecision, RuntimeRunRecord } from './internal-types.js';
import { RUNTIME_PERMISSION_BRIDGE_TOOLS } from './limits.js';
import type { RuntimePermissionDecision } from './types.js';
import { isUserOwnedKodaXStatePath, listRunScopedTools, resolveToolTargetPath, runScopedToolMap } from '@kodax-ai/coding';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import path from 'node:path';

export function resolveRuntimePermissionPolicy(
  record: RuntimeRunRecord,
  tool: string,
  input: Record<string, unknown>,
  facts: RuntimePermissionPolicyFacts = {},
): RuntimePermissionToolDecision | undefined {
  if (RUNTIME_PERMISSION_BRIDGE_TOOLS.has(tool)) return true;
  const readOnlyRefusal = runtimeReadOnlyRootRefusal(record, tool, input);
  if (readOnlyRefusal !== undefined) return readOnlyRefusal;
  const mode = hostInfrastructure.normalizePermissionMode(record.permissionMode);
  if (mode === undefined) return undefined;
  if (mode === "full-access") {
    // Deleting an important folder asks the user even here.
    if (runtimeCatastrophicShellCommand(record, tool, input) !== undefined) return undefined;
    // Bash snapshots Full Access at call entry and routes directly to host
    // policy without invoking the sandbox adapter.
    return true;
  }
  const rawProjectRoot =
    record.start?.options.context?.gitRoot ??
    record.start?.options.context?.executionCwd;
  const projectRoot =
    rawProjectRoot === undefined ? undefined : path.resolve(rawProjectRoot);
  const executionCwd = resolveRuntimeExecutionCwd(record);
  if (mode === "plan") {
    if (tool === "mcp_call" && facts.mcpReadOnly === true) return true;
    // FEATURE_294: run-scoped host tools resolve plan-mode admission through
    // their materialized metadata; unknown names stay fail-closed.
    const runScopedTools = runScopedToolMap(
      listRunScopedTools(record.start?.options.extensionRuntime),
    );
    const blockReason = hostInfrastructure.getPlanModeBlockReason(
      tool,
      input,
      projectRoot,
      executionCwd,
      runScopedTools,
    );
    return blockReason === null
      ? true
      : `${blockReason} Finish the plan before switching to a writable permission mode.`;
  }
  // `permissionBroker=client` selects who answers an escalation. The policy
  // below still owns the initial decision so already-allowed calls never
  // become permission work merely because a client prompt is available.
  if (tool === "bash") {
    const command = typeof input.command === "string" ? input.command : "";
    if (
      hostInfrastructure.isBashReadCommandAutoAllowed(
        command,
        projectRoot ?? executionCwd,
        executionCwd,
      )
    ) return true;
    if (
      hostInfrastructure.isCommandOnProtectedPath(
        command,
        projectRoot ?? executionCwd,
        executionCwd,
      )
    )
      return undefined;
  }
  // Admission issues a write receipt, so the path check never skips.
  if (hostInfrastructure.FILE_MODIFICATION_TOOLS.has(tool)) {
    const targetPath = typeof input.path === "string" ? input.path : undefined;
    const resolvedTarget = targetPath === undefined
      ? undefined
      : resolveToolTargetPath(targetPath, { executionCwd });
    // A write in one of the Session's writable roots counts as one in the project.
    const alwaysConfirm = (target: string): boolean => [projectRoot ?? executionCwd, ...(record.writableRoots ?? [])]
      .every(root => hostInfrastructure.isAlwaysConfirmPath(target, root));
    if (
      resolvedTarget !== undefined &&
      (alwaysConfirm(resolvedTarget)
        || isUserOwnedKodaXStatePath(resolvedTarget, projectRoot ?? executionCwd))
    ) {
      return undefined;
    }
  }
  if (tool === "mcp_call" && mode === "accept-edits") {
    return facts.mcpReadOnly === true ? true : undefined;
  }
  return hostInfrastructure.computeConfirmTools(mode).has(tool) ? undefined : true;
}

export function decisionToToolDecision(
  decision: RuntimePermissionDecision | undefined,
): RuntimePermissionToolDecision {
  if (!decision) return false;
  if (
    decision.type === "allow_once" ||
    decision.type === "allow_session" ||
    decision.type === "allow_always"
  )
    return true;
  return decision.reason ?? false;
}
