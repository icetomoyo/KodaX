import type { KodaXActivityEventMeta } from "@kodax-ai/coding";

export type ChildActivitySource = "workflow" | "normal";
export type ChildActivityStatus = "running" | "completed";
export type ChildActivityKind =
  | "assistant"
  | "thinking"
  | "tool"
  | "progress"
  | "prompt"
  | "stream";

export const CHILD_ACTIVITY_DETAIL_MAX_CHARS = 160;

export function truncateChildActivityDetail(text: string): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length <= CHILD_ACTIVITY_DETAIL_MAX_CHARS) {
    return normalized;
  }
  return `${normalized.slice(0, CHILD_ACTIVITY_DETAIL_MAX_CHARS - 3)}...`;
}

export function childActivityId(meta: KodaXActivityEventMeta): string {
  const childId = meta.childAgentId ?? meta.workflowCorrelation?.childAgentId ?? "child";
  const runId = meta.workflowCorrelation?.workflowRunId;
  return runId ? `${runId}:${childId}` : childId;
}

export function childActivityLabel(meta: KodaXActivityEventMeta): string {
  return meta.childAgentName
    ?? meta.childAgentId
    ?? meta.workflowCorrelation?.childAgentId
    ?? "child";
}

export function childActivitySource(meta: KodaXActivityEventMeta): ChildActivitySource {
  return meta.workflowCorrelation ? "workflow" : "normal";
}

export function toolActivityDetail(
  toolName: string,
  input?: Record<string, unknown>,
): string {
  const hint = input?.path ?? input?.pattern ?? input?.command ?? input?.preview;
  const hintText = typeof hint === "string" && hint.trim().length > 0
    ? ` ${hint}`
    : "";
  return truncateChildActivityDetail(`${toolName}${hintText}`);
}

/**
 * Tool-action priority: a churny thinking/assistant/stream update must NOT
 * overwrite a child's last concrete tool action (Grep …/Read …). Returns true
 * when the incoming update should be dropped so the stable tool row stays until
 * the next tool call. Only before the first tool (no existing tool) does thinking
 * show. Zero extra cost — the tool detail already flowed through the stream.
 */
export function suppressesChurnOverToolAction(
  existingKind: ChildActivityKind | undefined,
  incomingKind: ChildActivityKind,
): boolean {
  const churny: readonly ChildActivityKind[] = ["thinking", "assistant", "stream"];
  return existingKind === "tool" && churny.includes(incomingKind);
}
