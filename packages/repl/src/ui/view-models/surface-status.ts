import type { ShellStatus } from "../types.js";
import type { ClientSessionActivity } from "@kodax-ai/coding/client-contract";

export interface SurfaceStatusContextUsage {
  currentTokens: number;
  contextWindow: number;
  triggerPercent: number;
  triggerTokens?: number;
  reservedResponseTokens?: number;
  hostBudget?: boolean;
  effectiveTriggerTokens?: number;
  /** Execution scope these tokens belong to; a live worker has its own window. */
  scope?: 'parent' | 'worker';
}

export interface SurfaceStatusManagedState {
  phase?: ShellStatus["managedPhase"];
  harnessProfile?: string;
  round?: number;
  maxRounds?: number;
  globalWorkBudget?: number;
  budgetUsage?: number;
}

export interface BuildShellStatusOptions {
  hostSettings?: ShellStatus['hostSettings'];
  permissionMode: ShellStatus["permissionMode"];
  model: string;
  thinking?: boolean;
  reasoningMode?: ShellStatus["reasoningMode"];
  effort?: string;
  reasoningEffortLabel?: string;
  isTranscriptMode: boolean;
  contextUsage?: SurfaceStatusContextUsage;
  isLoading: boolean;
  managedState?: SurfaceStatusManagedState;
  clientActivity?: ClientSessionActivity;
  parentContextTokens?: number;
}

export function buildShellStatus(
  options: BuildShellStatusOptions,
): ShellStatus {
  const activity = options.clientActivity;
  const parentTokens = activity?.parentContextTokens
    ?? (activity?.context?.scope === 'parent' ? activity.context.tokenCount : undefined)
    ?? options.parentContextTokens;
  // Host-driven AMA sessions never publish parentContextTokens (iteration
  // ends are worker-scoped), so the idle cell must fall back to the last
  // API-known reading instead of the dialog-only estimate. Parent-side
  // sources keep precedence: mixed sessions accumulate in the parent.
  const lastRunContextTokens = activity?.context?.tokenCount
    ?? activity?.usage?.totalTokens;
  const currentTokens = options.isLoading
    ? activity?.context?.tokenCount ?? parentTokens
    : options.parentContextTokens ?? parentTokens ?? lastRunContextTokens;
  const scope = options.isLoading ? activity?.context?.scope ?? 'parent' : 'parent';
  const executionBudget = options.isLoading && activity?.contextBudget?.scope === scope ? activity.contextBudget : undefined;
  const contextUsage = executionBudget && currentTokens !== undefined ? {
    currentTokens, contextWindow: executionBudget.contextWindow,
    triggerPercent: executionBudget.compaction.triggerPercent,
    triggerTokens: executionBudget.compaction.absoluteTriggerTokens,
    reservedResponseTokens: executionBudget.reservedResponseTokens,
    hostBudget: true, effectiveTriggerTokens: executionBudget.compaction.triggerTokens,
    scope,
  } : scope === 'parent' ? options.contextUsage : undefined;
  const hasMatchingBudget = contextUsage !== undefined;
  const liveActivity = options.isTranscriptMode ? undefined : activity;
  const managed = liveActivity?.managedTask;
  const phase = managed?.phase;
  const managedState: SurfaceStatusManagedState | undefined = managed ? {
    phase: phase === 'starting' || phase === 'routing' || phase === 'preflight' || phase === 'round'
      || phase === 'worker' || phase === 'upgrade' || phase === 'verifying' || phase === 'completed' ? phase : undefined,
    round: managed.round, maxRounds: managed.maximumRounds, harnessProfile: managed.harnessProfile,
    globalWorkBudget: managed.globalWorkBudget, budgetUsage: managed.budgetUsage,
  } : options.managedState;
  const live = options.isLoading ? managedState : undefined;
  return {
    hostSettings: options.hostSettings,
    permissionMode: options.permissionMode,
    model: options.model,
    thinking: options.thinking,
    reasoningMode: options.reasoningMode,
    effort: options.effort,
    reasoningEffortLabel: options.reasoningEffortLabel,
    contextUsage: contextUsage && currentTokens !== undefined ? { ...contextUsage, currentTokens } : contextUsage,
    contextTokens: !hasMatchingBudget && currentTokens !== undefined ? { currentTokens, scope } : undefined,
    tokenUsage: activity?.usage ? { input: activity.usage.inputTokens,
      output: activity.usage.outputTokens, total: activity.usage.totalTokens } : undefined,
    managedPhase: live?.phase,
    managedHarnessProfile: live?.harnessProfile,
    managedRound: live?.round,
    managedMaxRounds: live?.maxRounds,
    managedGlobalWorkBudget: live?.globalWorkBudget,
    managedBudgetUsage: live?.budgetUsage,
  };
}
