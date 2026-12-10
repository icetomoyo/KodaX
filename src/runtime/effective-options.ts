import type { RuntimeAdmittedSessionContext } from './internal-types.js';
import { assertPathWithinRoot } from './session-settings.js';
import type { RuntimeKodaXOptions, RuntimeSessionSettings } from './types.js';
import { isPathInsideDirectory } from '@kodax-ai/agent';
import {
  type KodaXInputArtifact,
  type KodaXOptions,
  normalizeKodaXAgentMode,
  normalizeShellExecutionContract,
} from '@kodax-ai/coding';
import path from 'node:path';

export function buildEffectiveRuntimeOptions(
  options: RuntimeKodaXOptions,
  settings: RuntimeSessionSettings,
  inputArtifacts: readonly KodaXInputArtifact[],
  session: RuntimeAdmittedSessionContext,
): RuntimeKodaXOptions {
  const storedGitRoot =
    session.runtimeInfo?.canonicalRepoRoot ??
    (session.gitRoot ? session.gitRoot : undefined);
  const sessionGitRoot =
    storedGitRoot === undefined ? undefined : path.resolve(storedGitRoot);
  const storedExecutionCwd =
    session.runtimeInfo?.executionCwd ??
    session.runtimeInfo?.workspaceRoot ??
    sessionGitRoot;
  const inheritedContext: KodaXOptions["context"] = {
    ...(settings.repoIntelligenceMode !== undefined ? { repoIntelligenceMode: settings.repoIntelligenceMode } : {}),
    ...(settings.repoIntelligenceTrace !== undefined ? { repoIntelligenceTrace: settings.repoIntelligenceTrace } : {}),
    ...(sessionGitRoot !== undefined ? { gitRoot: sessionGitRoot } : {}),
    ...(settings.executionCwd !== undefined
      ? { executionCwd: path.resolve(settings.executionCwd) }
      : storedExecutionCwd !== undefined
        ? { executionCwd: path.resolve(storedExecutionCwd) }
        : {}),
    ...(settings.shellExecution !== undefined
      ? { shellExecution: settings.shellExecution }
      : {}),
  };
  const optionContext = options.context;
  const optionContextWithoutShellExecution = { ...(optionContext ?? {}) };
  delete optionContextWithoutShellExecution.shellExecution;
  const requestedShellExecution =
    optionContext?.shellExecution === undefined
      ? undefined
      : normalizeShellExecutionContract(optionContext.shellExecution);
  const requestedGitRoot =
    typeof optionContext?.gitRoot === "string"
      ? path.resolve(optionContext.gitRoot)
      : undefined;
  if (
    sessionGitRoot !== undefined &&
    requestedGitRoot !== undefined &&
    !(
      isPathInsideDirectory(sessionGitRoot, requestedGitRoot) &&
      isPathInsideDirectory(requestedGitRoot, sessionGitRoot)
    )
  ) {
    throw new Error(
      "gitRoot must match the session repository safety boundary",
    );
  }
  const requestedExecutionCwd =
    optionContext?.executionCwd === undefined
      ? undefined
      : path.resolve(optionContext.executionCwd);
  const effectiveExecutionCwd =
    requestedExecutionCwd ?? inheritedContext.executionCwd;
  const sessionWorkspaceRoot =
    session.runtimeInfo?.workspaceRoot ?? sessionGitRoot;
  if (
    requestedExecutionCwd !== undefined &&
    sessionWorkspaceRoot !== undefined
  ) {
    assertPathWithinRoot(
      requestedExecutionCwd,
      sessionWorkspaceRoot,
      "executionCwd",
    );
  }
  const combinedArtifacts = [
    ...(optionContext?.inputArtifacts ?? []),
    ...inputArtifacts,
  ];
  const context: KodaXOptions["context"] = {
    ...inheritedContext,
    ...optionContextWithoutShellExecution,
    ...(sessionGitRoot !== undefined
      ? { gitRoot: sessionGitRoot }
      : requestedGitRoot !== undefined
        ? { gitRoot: requestedGitRoot }
        : {}),
    ...(effectiveExecutionCwd !== undefined
      ? { executionCwd: effectiveExecutionCwd }
      : {}),
    ...(requestedShellExecution !== undefined
      ? { shellExecution: requestedShellExecution }
      : {}),
    ...(combinedArtifacts.length > 0
      ? { inputArtifacts: combinedArtifacts }
      : {}),
    // A remote principal drives an A2A Session; its Runs never use the owner's memory (Issue 423).
    ...(session.runtimeInfo?.surface === "a2a" ? { hostMemory: "off" as const } : {}),
  };
  const provider = options.provider ?? settings.provider;
  const model = options.model ?? settings.model;
  const effort = options.effort ?? settings.effort;
  const thinking = options.thinking ?? settings.thinking;
  const reasoningMode = options.reasoningMode ?? settings.reasoningMode;
  const requestedAgentMode = options.agentMode ?? settings.agentMode;
  const agentMode = normalizeKodaXAgentMode(requestedAgentMode);
  const workMode = options.workMode ?? settings.workMode;
  // The caller drops a tool mode a client asked for, so what can still arrive here is a
  // generation recovery re-admitting the mode its own Run ran with.
  const toolMode = options.toolMode ?? settings.toolMode;
  const maxIter = options.maxIter ?? settings.maxIter;
  const compaction =
    options.compaction !== undefined ||
    settings.compactionReasoning !== undefined ||
    settings.compactionTriggerPercent !== undefined ||
    settings.compactionTriggerTokens !== undefined
      ? {
          ...(settings.compactionReasoning !== undefined
            ? { reasoning: settings.compactionReasoning } : {}),
          ...(settings.compactionTriggerPercent !== undefined
            ? { triggerPercent: settings.compactionTriggerPercent }
            : {}),
          ...(settings.compactionTriggerTokens !== undefined
            ? { triggerTokens: settings.compactionTriggerTokens }
            : {}),
          ...(options.compaction ?? {}),
        }
      : undefined;
  return {
    ...options,
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    ...(reasoningMode !== undefined ? { reasoningMode } : {}),
    ...(agentMode !== undefined ? { agentMode } : {}),
    ...(workMode !== undefined ? { workMode } : {}),
    ...(toolMode !== undefined ? { toolMode } : {}),
    ...(maxIter !== undefined ? { maxIter } : {}),
    ...(compaction !== undefined ? { compaction } : {}),
    ...(Object.keys(context).length > 0 ? { context } : {}),
  };
}
