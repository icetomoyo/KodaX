import path from 'node:path';
import type { RuntimeExecPolicyOptions } from './types.js';
import type { RuntimeOwnedAutoModeGuardrail, RuntimePermissionToolDecision, RuntimeRunRecord } from './internal-types.js';
import { resolveRuntimePermissionPolicy } from './permission-policy.js';
import { isRecord } from './validation.js';
import type { RunnerToolCall } from '@kodax-ai/agent';
import {
  evaluateShellExecPolicy,
  isSameFilesystemPath,
  loadExecPolicy,
  formatExecPolicyConfigurationError,
  formatExecPolicyRejection,
  type KodaXShellHostExecutionRequest,
  type KodaXShellPermissionMode,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';

export function runtimeAutoReviewPolicy(
  config: Readonly<Record<string, unknown>>,
): string | undefined {
  const autoReview = config.autoReview;
  if (!isRecord(autoReview) || typeof autoReview.policy !== "string") {
    return undefined;
  }
  const policy = autoReview.policy.trim();
  return policy.length === 0 ? undefined : policy;
}

export async function authorizeRuntimeShellHostExecution(input: {
  readonly authorizeForcedPermission: (
    call: RunnerToolCall,
  ) => Promise<RuntimePermissionToolDecision>;
  readonly record: RuntimeRunRecord;
  readonly request: KodaXShellHostExecutionRequest;
  readonly runtimeAutoGuardrail?: RuntimeOwnedAutoModeGuardrail;
}): Promise<boolean | string> {
  const mode = input.request.permissionMode
    ?? (input.request.reason === "direct-host"
      ? "full-access"
      : hostInfrastructure.normalizePermissionMode(input.record.permissionMode));
  const trustedProjectPolicy = input.record.trustedProjectExecPolicySnapshotPath;
  if (trustedProjectPolicy !== undefined && !fs.existsSync(trustedProjectPolicy)) {
    return formatExecPolicyConfigurationError({
      path: trustedProjectPolicy,
      message: "Trusted project Exec Policy snapshot disappeared during this Run.",
    }, mode);
  }
  const call: RunnerToolCall = {
    id: input.request.toolCallId
      ?? `host_boundary_${createHash("sha256").update(input.request.command).digest("hex").slice(0, 16)}`,
    name: "bash",
    input: { ...input.request.toolInput },
  };
  const policy = resolveRuntimeShellExecPolicy(
    input.record,
    input.request.command,
    {
      hostExecutable: input.request.executable,
      permissionMode: mode,
    },
  );
  if (policy === true) return true;
  if (policy === "prompt") {
    if (input.request.reason === "direct-host") {
      return "[Blocked] Exec Policy requires approval, but it cannot prompt under Full Access.";
    }
    return input.authorizeForcedPermission(call);
  }
  if (typeof policy === "string") return policy;

  if (input.request.reason === "direct-host") return true;
  if (mode === "full-access") return true;
  if (mode === "accept-edits") {
    return input.authorizeForcedPermission(call);
  }
  if (mode === "auto") {
    const verdict = await input.runtimeAutoGuardrail?.reviewHostCall(call, mode);
    if (verdict?.action === "allow") return true;
    return `[Denied] ${verdict?.reason ?? "Auto[LLM] could not authorize this host-boundary operation. Use a safer route or ask the user for informed direction."}`;
  }
  if (mode === "plan") {
    const decision = resolveRuntimePermissionPolicy(
      input.record,
      call.name,
      call.input,
    );
    return decision === true
      ? true
      : typeof decision === "string"
        ? decision
        : "[Blocked] Plan mode cannot escalate this command to unsandboxed host execution.";
  }
  return "[Blocked] Host execution requires a recognized permission profile.";
}

function resolveRuntimeShellExecPolicy(
  record: RuntimeRunRecord,
  command: string,
  facts?: Readonly<{
    readonly hostExecutable?: string;
    readonly permissionMode?: KodaXShellPermissionMode;
  }>,
): true | "prompt" | string | undefined {
  const invalid = record.execPolicyErrors?.[0];
  if (invalid !== undefined) {
    return formatExecPolicyConfigurationError(invalid, facts?.permissionMode);
  }
  const evaluation = evaluateShellExecPolicy(
    command,
    record.execPolicyRules ?? [],
    facts,
  );
  if (evaluation.decision === "allow") return true;
  if (evaluation.decision === "prompt") {
    return facts?.permissionMode === "full-access"
      ? formatExecPolicyRejection(evaluation, facts.permissionMode)
      : "prompt";
  }
  if (evaluation.decision === "forbidden") {
    return formatExecPolicyRejection(evaluation, facts?.permissionMode);
  }
  return undefined;
}

export async function loadRunExecPolicy(projectRoot: string, configHome: string, policy?: RuntimeExecPolicyOptions) {
  const execPolicyProjectRoot = path.resolve(projectRoot);
  const trustProjectExecPolicy = policy?.trustedProjectRoots?.some((root) =>
    isSameFilesystemPath(root, execPolicyProjectRoot)
  ) === true;
  const projectExecPolicyPath = path.join(
    execPolicyProjectRoot,
    ".kodax",
    "exec-policy.jsonc",
  );
  const trustedProjectExecPolicySnapshotPath = trustProjectExecPolicy
    && fs.existsSync(projectExecPolicyPath)
    ? projectExecPolicyPath
    : undefined;
  const execPolicy = await loadExecPolicy({
    userConfigDir: configHome,
    projectRoot: execPolicyProjectRoot,
    trustProjectPolicy: trustProjectExecPolicy,
    adminRules: policy?.adminRules,
  });
  return { execPolicy, trustedProjectExecPolicySnapshotPath };
}
