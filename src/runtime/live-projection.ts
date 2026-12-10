import type { RuntimeSessionLiveProjectionState } from './internal-types.js';
import type {
  RuntimeActiveToolProjection,
  RuntimeEvent,
  RuntimeEventType,
  RuntimeSessionLiveProjection,
  RuntimeToolSandboxEventPayload,
} from './types.js';
import { isRecord } from './validation.js';
import {
  createOutputSegmentProjection,
  effectiveOutputSegmentText,
  type KodaXManagedTaskStatusEvent,
  reduceOutputSegmentProjection,
} from '@kodax-ai/coding';

export function createRuntimeSessionLiveProjectionState(): RuntimeSessionLiveProjectionState {
  return {
    iterationsByRun: {},
    assistantTextByRun: {},
    thinkingTextByRun: {},
    outputSegmentsByRun: {},
    activeTools: new Map(),
    pendingUserInputs: new Map(),
    managedTasks: new Map(),
    todo: undefined,
  };
}

export function applyRuntimeSessionEvent(
  live: RuntimeSessionLiveProjectionState,
  event: RuntimeEvent,
): void {
  const payload = isRecord(event.payload) ? event.payload : undefined;
  if (isChildOwnedPrimaryLiveEvent(event.type, payload)) return;
  if (event.type === "turn.started") {
    delete live.iterationsByRun[event.runId];
    delete live.assistantTextByRun[event.runId];
    delete live.thinkingTextByRun[event.runId];
    delete live.outputSegmentsByRun[event.runId];
  } else if (
    event.type === "output.segment.started" &&
    typeof payload?.responseId === "string" &&
    typeof payload?.providerRequestId === "string" &&
    (payload?.mode === "append" || payload?.mode === "replace")
  ) {
    updateRuntimeOutputSegmentProjection(live, event.runId, {
      type: "segment.started",
      responseId: payload.responseId,
      providerRequestId: payload.providerRequestId,
      mode: payload.mode,
      startedAtSeq: event.seq,
    });
  } else if (event.type === "assistant.delta" && typeof payload?.text === "string") {
    if (typeof payload.providerRequestId === "string") {
      updateRuntimeOutputSegmentProjection(live, event.runId, {
        type: "assistant.delta",
        providerRequestId: payload.providerRequestId,
        text: payload.text,
      });
    } else {
      live.assistantTextByRun[event.runId] =
        `${live.assistantTextByRun[event.runId] ?? ""}${payload.text}`;
    }
  } else if (
    event.type === "thinking.delta" &&
    typeof payload?.text === "string"
  ) {
    if (typeof payload.providerRequestId === "string") {
      updateRuntimeOutputSegmentProjection(live, event.runId, {
        type: "thinking.delta",
        providerRequestId: payload.providerRequestId,
        text: payload.text,
      });
    } else {
      live.thinkingTextByRun[event.runId] =
        `${live.thinkingTextByRun[event.runId] ?? ""}${payload.text}`;
    }
  } else if (event.type === "tool.started") {
    const key = runtimeToolProjectionKey(event);
    live.activeTools.set(key, {
      key,
      runId: event.runId,
      ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
      started: event.payload,
    });
  } else if (event.type === "tool.progress") {
    const key = runtimeToolProjectionKey(event);
    const current =
      live.activeTools.get(key) ??
      latestActiveToolForRun(live.activeTools, event.runId);
    if (current)
      live.activeTools.set(current.key, {
        ...current,
        progress: event.payload,
      });
  } else if (event.type === "tool.sandbox") {
    const key = runtimeToolProjectionKey(event);
    const current =
      live.activeTools.get(key) ??
      latestActiveToolForRun(live.activeTools, event.runId);
    if (current)
      live.activeTools.set(current.key, {
        ...current,
        sandbox: event.payload as RuntimeToolSandboxEventPayload,
      });
  } else if (event.type === "tool.finished") {
    const key = runtimeToolProjectionKey(event);
    if (!live.activeTools.delete(key)) {
      for (const [candidate, tool] of live.activeTools) {
        if (tool.runId === event.runId) live.activeTools.delete(candidate);
      }
    }
  } else if (event.type === "run.progress" && (payload?.kind === "iteration_start" || payload?.kind === "iteration_end")) {
    const info = payload.kind === "iteration_start" ? payload : isRecord(payload.info) ? payload.info : undefined;
    const meta = payload.kind === "iteration_start" ? payload.meta : info;
    if (!isChildActivityMeta(meta) && info
      && Number.isInteger(info.iter) && typeof info.iter === "number" && info.iter >= 0
      && Number.isInteger(info.maxIter) && typeof info.maxIter === "number" && info.maxIter >= 0) {
      live.iterationsByRun[event.runId] = { current: info.iter, max: info.maxIter };
    }
  } else if (event.type === "todo.updated") {
    live.todo = event.payload;
  } else if (
    event.type === "run.progress" &&
    payload?.kind === "managed_task_status"
  ) {
    const status = parseRuntimeManagedTaskStatus(payload.status);
    if (status !== undefined) {
      live.managedTasks.set(event.runId, {
        runId: event.runId,
        ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
        status,
      });
    }
  } else if (
    event.type === "user_input.requested" &&
    (typeof payload?.id === "string" || typeof payload?.requestId === "string")
  ) {
    const requestId =
      typeof payload?.id === "string"
        ? payload.id
        : (payload!.requestId as string);
    live.pendingUserInputs.set(requestId, {
      requestId,
      runId: event.runId,
      ...(event.turnId !== undefined ? { turnId: event.turnId } : {}),
      detail: event.payload,
    });
  } else if (
    event.type === "user_input.resolved" &&
    typeof payload?.requestId === "string"
  ) {
    live.pendingUserInputs.delete(payload.requestId);
  } else if (isTerminalRuntimeEvent(event.type)) {
    delete live.iterationsByRun[event.runId];
    delete live.assistantTextByRun[event.runId];
    delete live.thinkingTextByRun[event.runId];
    delete live.outputSegmentsByRun[event.runId];
    for (const [key, tool] of live.activeTools) {
      if (tool.runId === event.runId) live.activeTools.delete(key);
    }
    for (const [key, input] of live.pendingUserInputs) {
      if (input.runId === event.runId) live.pendingUserInputs.delete(key);
    }
    live.managedTasks.delete(event.runId);
  }
}

const PRIMARY_LIVE_ACTIVITY_EVENT_TYPES = new Set<RuntimeEventType>([
  "output.segment.started",
  "assistant.delta",
  "thinking.delta",
  "thinking.finished",
  "tool.started",
  "tool.progress",
  "tool.sandbox",
  "tool.finished",
  "todo.updated",
]);

function isChildOwnedPrimaryLiveEvent(
  type: RuntimeEventType,
  payload: Readonly<Record<string, unknown>> | undefined,
): boolean {
  if (!PRIMARY_LIVE_ACTIVITY_EVENT_TYPES.has(type)) return false;
  return isChildActivityMeta(payload?.meta);
}

function isChildActivityMeta(value: unknown): boolean {
  const meta = isRecord(value) ? value : undefined;
  if (!meta) return false;
  if (meta.contextKind === "child") return true;
  if (typeof meta.childAgentId === "string" && meta.childAgentId.length > 0)
    return true;
  const correlation = isRecord(meta.workflowCorrelation)
    ? meta.workflowCorrelation
    : undefined;
  return (
    (typeof correlation?.workflowRunId === "string" &&
      correlation.workflowRunId.length > 0) ||
    (typeof correlation?.childAgentId === "string" &&
      correlation.childAgentId.length > 0)
  );
}

export function snapshotRuntimeSessionLiveProjection(
  live: RuntimeSessionLiveProjectionState,
): RuntimeSessionLiveProjection {
  return {
    ...(Object.keys(live.iterationsByRun).length > 0 ? { iterationsByRun: structuredClone(live.iterationsByRun) } : {}),
    assistantTextByRun: { ...live.assistantTextByRun },
    thinkingTextByRun: { ...live.thinkingTextByRun },
    outputSegmentsByRun: structuredClone(live.outputSegmentsByRun),
    activeTools: [...live.activeTools.values()],
    ...(live.todo !== undefined ? { todo: live.todo } : {}),
    pendingUserInputs: [...live.pendingUserInputs.values()],
    managedTasks: [...live.managedTasks.values()],
  };
}

function updateRuntimeOutputSegmentProjection(
  live: RuntimeSessionLiveProjectionState,
  runId: string,
  event: Parameters<typeof reduceOutputSegmentProjection>[1],
): void {
  const result = reduceOutputSegmentProjection(
    live.outputSegmentsByRun[runId] ?? createOutputSegmentProjection(),
    event,
  );
  live.outputSegmentsByRun[runId] = result.state;
  if (!result.accepted) return;
  live.assistantTextByRun[runId] = effectiveOutputSegmentText(
    result.state,
    "assistant",
  );
  live.thinkingTextByRun[runId] = effectiveOutputSegmentText(
    result.state,
    "thinking",
  );
}

function parseRuntimeManagedTaskStatus(
  value: unknown,
): KodaXManagedTaskStatusEvent | undefined {
  if (
    !isRecord(value) ||
    typeof value.agentMode !== "string" ||
    typeof value.harnessProfile !== "string"
  )
    return undefined;
  return value as unknown as KodaXManagedTaskStatusEvent;
}

function runtimeToolProjectionKey(event: RuntimeEvent): string {
  const payload = isRecord(event.payload) ? event.payload : undefined;
  const meta = isRecord(payload?.meta) ? payload.meta : undefined;
  const tool = isRecord(payload?.tool) ? payload.tool : undefined;
  const update = isRecord(payload?.update) ? payload.update : undefined;
  const result = isRecord(payload?.result) ? payload.result : undefined;
  const candidate =
    meta?.toolId ??
    meta?.toolCallId ??
    meta?.toolUseId ??
    tool?.id ??
    update?.id ??
    result?.id ??
    result?.toolCallId;
  return typeof candidate === "string" && candidate.length > 0
    ? `${event.runId}:${candidate}`
    : `${event.runId}:${event.turnId ?? "turn"}:${event.id}`;
}

function latestActiveToolForRun(
  activeTools: ReadonlyMap<string, RuntimeActiveToolProjection>,
  runId: string,
): RuntimeActiveToolProjection | undefined {
  return [...activeTools.values()]
    .reverse()
    .find((tool) => tool.runId === runId);
}

export function isTerminalRuntimeEvent(type: RuntimeEventType): boolean {
  return (
    type === "run.completed" ||
    type === "run.failed" ||
    type === "run.cancelled" ||
    type === "run.interrupted"
  );
}
