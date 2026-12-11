import type { RuntimeCreateSessionInput, RuntimeRunResult, RuntimeSessionSummary } from './types.js';
import type { KodaXMessage, KodaXSessionRuntimeInfo } from '@kodax-ai/coding';
import type { SessionSummary } from '../headless.js';

/**
 * The Host has already saved the Session state a Run changed, so a Runtime Run result leaves out
 * `runtimeSessionSnapshot`. It copies every extension record of the Session and grows with it (Issue 453).
 */
export function withoutRuntimeSessionSnapshot(outcome: RuntimeRunResult): RuntimeRunResult {
  if (outcome.result?.runtimeSessionSnapshot === undefined) return outcome;
  const { runtimeSessionSnapshot: _saved, ...result } = outcome.result;
  return { ...outcome, result };
}

export function buildSessionRuntimeInfo(
  input: RuntimeCreateSessionInput,
  projectPath: string | undefined,
  gitRoot: string | undefined,
): KodaXSessionRuntimeInfo | undefined {
  const info: KodaXSessionRuntimeInfo = {
    ...(input.temporary === true ? { temporary: true } : {}),
    ...(typeof input.cacheAffinityKey === 'string' && input.cacheAffinityKey.trim().length > 0
      ? { cacheAffinityKey: input.cacheAffinityKey.trim() }
      : {}),
    ...(gitRoot !== undefined ? { canonicalRepoRoot: gitRoot } : {}),
    ...(projectPath !== undefined
      ? { workspaceRoot: projectPath, executionCwd: projectPath }
      : {}),
    ...(projectPath !== undefined ? { workspaceKind: "managed" } : {}),
    ...(input.surface !== undefined ? { surface: input.surface } : {}),
    ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
  };
  return Object.keys(info).length > 0 ? info : undefined;
}

export function toRuntimeSessionSummary(
  summary: SessionSummary,
): RuntimeSessionSummary {
  return {
    id: summary.id,
    ...(summary.cursor !== undefined ? { cursor: summary.cursor } : {}),
    title: summary.title,
    ...(summary.runtimeInfo?.titleSource ? { titleSource: summary.runtimeInfo.titleSource } : {}),
    msgCount: summary.msgCount,
    ...(summary.runtimeInfo?.gitRoot
      ? { gitRoot: summary.runtimeInfo.gitRoot }
      : {}),
    ...(summary.runtimeInfo?.executionCwd ? { executionCwd: summary.runtimeInfo.executionCwd } : {}),
    ...(summary.runtimeInfo?.workspaceRoot
      ? { workspaceRoot: summary.runtimeInfo.workspaceRoot }
      : {}),
    ...(summary.runtimeInfo?.surface
      ? { surface: summary.runtimeInfo.surface }
      : {}),
    ...(summary.runtimeInfo?.profileId
      ? { profileId: summary.runtimeInfo.profileId }
      : {}),
    ...(summary.createdAt !== undefined
      ? { createdAt: summary.createdAt }
      : {}),
    ...(summary.lastMessageAt !== undefined ? { lastMessageAt: summary.lastMessageAt } : {}),
    ...(summary.tag !== undefined ? { tag: summary.tag } : {}),
    ...(summary.projectKey !== undefined
      ? { projectKey: summary.projectKey }
      : {}),
    ...(summary.archived === true ? { archived: true } : {}),
  };
}

export function cloneMessage(message: KodaXMessage): KodaXMessage {
  return structuredClone(message);
}
