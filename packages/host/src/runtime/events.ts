import { normalizeError } from './errors.js';
import type {
  PendingRuntimeEventEmission,
  RuntimeEventEmissionScope,
  RuntimeEventMergePlan,
  RuntimeInternalEventFilter,
  RuntimeInternalEventService,
  RuntimeSessionLiveProjectionState,
} from './internal-types.js';
import {
  MAX_RUNTIME_COALESCED_EVENT_BYTES,
  MAX_RUNTIME_PENDING_EVENT_BYTES,
  MAX_RUNTIME_PENDING_EVENTS,
  RUNTIME_EVENT_COALESCE_INTERVAL_MS,
} from './limits.js';
import {
  applyRuntimeSessionEvent,
  createRuntimeSessionLiveProjectionState,
  isTerminalRuntimeEvent,
  snapshotRuntimeSessionLiveProjection,
} from './live-projection.js';
import type {
  RuntimeEvent,
  RuntimeEventListener,
  RuntimeEventType,
  RuntimeObservationInvalidation,
  RuntimeSessionLiveProjection,
  RuntimeSubscription,
} from './types.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { randomUUID } from 'node:crypto';

/** The events after which the Session list, its Runs or what waits for a person may read differently. */
export const SESSION_LIST_EVENTS: ReadonlySet<RuntimeEventType> = new Set<RuntimeEventType>([
  "session.created", "session.compacted", "session.rewound", "session.active_entry.updated",
  "run.queued", "run.started", "run.updated", "run.completed", "run.failed", "run.cancelled", "run.interrupted",
  "turn.completed", "permission.requested", "permission.resolved", "user_input.requested", "user_input.resolved",
]);

function runtimeEventMergePlan(
  type: RuntimeEventType,
  payload: unknown,
  scope: RuntimeEventEmissionScope,
): RuntimeEventMergePlan | undefined {
  const value = isRecord(payload) ? payload : undefined;
  if (
    (type === "assistant.delta" || type === "thinking.delta")
    && typeof value?.text === "string"
  ) {
    const providerRequestId =
      typeof value.providerRequestId === "string"
        ? value.providerRequestId
        : undefined;
    return {
      key: runtimeEventMergeKey(
        type,
        payload,
        scope,
        providerRequestId === undefined
          ? ""
          : `provider-request:${providerRequestId}`,
      ),
      mode: "append_text",
      bytes: Buffer.byteLength(value.text, "utf-8"),
    };
  }
  if (type === "tool.progress" && typeof value?.partialJson === "string") {
    const meta = isRecord(value.meta) ? value.meta : undefined;
    const toolId = typeof meta?.toolId === "string" ? meta.toolId : "";
    if (toolId.length === 0) return undefined;
    return {
      key: runtimeEventMergeKey(type, payload, scope, `tool:${toolId}`),
      mode: "append_tool_input",
      bytes: Buffer.byteLength(value.partialJson, "utf-8"),
    };
  }
  if (type === "tool.progress" && isRecord(value?.update)) {
    const updateId =
      typeof value.update.id === "string" ? value.update.id : "";
    if (updateId.length === 0) return undefined;
    return {
      key: runtimeEventMergeKey(type, payload, scope, `progress:${updateId}`),
      mode: "latest",
      bytes: runtimeEventPayloadBytes(payload),
      preserveFirst: true,
    };
  }
  if (type === "run.progress" && value?.kind === "managed_task_status") {
    return {
      key: runtimeEventMergeKey(type, payload, scope),
      mode: "latest",
      bytes: runtimeEventPayloadBytes(payload),
    };
  }
  if (type === "workflow.updated") {
    const snapshot = isRecord(value?.snapshot) ? value.snapshot : undefined;
    const workflowRunId =
      typeof snapshot?.runId === "string" ? snapshot.runId : "";
    if (workflowRunId.length === 0) return undefined;
    return {
      key: runtimeEventMergeKey(
        type,
        payload,
        scope,
        `workflow:${workflowRunId}`,
      ),
      mode: "latest",
      bytes: runtimeEventPayloadBytes(payload),
    };
  }
  return undefined;
}

function runtimeEventPayloadBytes(payload: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify(payload) ?? "", "utf-8");
  } catch {
    return MAX_RUNTIME_COALESCED_EVENT_BYTES;
  }
}

function runtimePendingEmissionBytes(
  emission: PendingRuntimeEventEmission,
): number {
  const serialized = JSON.stringify(emission);
  if (serialized === undefined) {
    throw new Error("Runtime event emission is not serializable");
  }
  return Buffer.byteLength(serialized, "utf-8");
}

function snapshotRuntimeEventPayload(payload: unknown): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(payload);
  } catch (error: unknown) {
    throw new Error("Runtime event payload is not serializable", {
      cause: error,
    });
  }
  if (serialized === undefined) {
    throw new Error("Runtime event payload is not serializable");
  }
  return JSON.parse(serialized) as unknown;
}

function runtimeEventMergeKey(
  type: RuntimeEventType,
  payload: unknown,
  scope: RuntimeEventEmissionScope,
  qualifier = "",
): string {
  const value = isRecord(payload) ? payload : undefined;
  const meta = isRecord(value?.meta) ? value.meta : undefined;
  const correlation = isRecord(meta?.workflowCorrelation)
    ? meta.workflowCorrelation
    : undefined;
  const side = [
    meta?.contextKind,
    meta?.contextId,
    meta?.parentContextId,
    meta?.agentId,
    meta?.childAgentId,
    meta?.parentToolId,
    correlation?.workflowRunId,
    correlation?.childAgentId,
    meta?.liveOnly === true ? "live" : "",
  ].map((part) => typeof part === "string" ? part : "").join("\u0001");
  return [
    scope.sessionId,
    scope.runId,
    scope.turnId ?? "",
    type,
    side,
    qualifier,
  ].join("\u0000");
}

function mergeRuntimeEventEmissions(
  previous: PendingRuntimeEventEmission,
  next: PendingRuntimeEventEmission,
): PendingRuntimeEventEmission {
  const previousMerge = previous.merge;
  if (previousMerge === undefined) return next;
  const mode = previousMerge.mode;
  const previousPayload = isRecord(previous.payload) ? previous.payload : {};
  const nextPayload = isRecord(next.payload) ? next.payload : {};
  if (mode === "append_text") {
    return {
      ...previous,
      payload: {
        ...previousPayload,
        ...nextPayload,
        text: `${previousPayload.text ?? ""}${nextPayload.text ?? ""}`,
      },
      merge: {
        ...previousMerge,
        bytes: previousMerge.bytes + (next.merge?.bytes ?? 0),
      },
    };
  }
  if (mode === "append_tool_input") {
    return {
      ...previous,
      payload: {
        ...previousPayload,
        ...nextPayload,
        partialJson:
          `${previousPayload.partialJson ?? ""}${nextPayload.partialJson ?? ""}`,
      },
      merge: {
        ...previousMerge,
        bytes: previousMerge.bytes + (next.merge?.bytes ?? 0),
      },
    };
  }
  return next;
}

export function createRuntimeEventBus(onSessionChanged?: (
  sessionId: string,
  type: RuntimeEventType,
  payload: unknown,
  scope: RuntimeEventEmissionScope,
) => void) {
  let closed = false;
  const seqBySession = new Map<string, number>();
  const liveBySession = new Map<string, RuntimeSessionLiveProjectionState>();
  const pendingEmissions: PendingRuntimeEventEmission[] = [];
  const notificationQueue: RuntimeEvent[] = [];
  const preservedLatestKeysByRun = new Map<string, Set<string>>();
  const closeListeners = new Set<() => void>();
  const invalidationListenersBySession = new Map<
    string,
    Set<(
      message: string,
      reason: RuntimeObservationInvalidation["reason"],
    ) => void>
  >();
  const subscribers = new Set<{
    readonly filter: RuntimeInternalEventFilter;
    readonly listener: RuntimeEventListener;
  }>();
  let pendingBytes = 0;
  let scheduledFlush: ReturnType<typeof setTimeout> | undefined;
  let deliveringNotifications = false;
  let notificationIndex = 0;
  let pendingSerializedBytes = 0;

  const runtimeRunProjectionKey = (
    sessionId: string,
    runId: string,
  ): string => `${sessionId}\u0000${runId}`;

  const matches = (
    event: RuntimeEvent,
    filter: RuntimeInternalEventFilter | undefined,
  ): boolean => {
    if (!filter) return true;
    if (filter.sessionId !== undefined && event.sessionId !== filter.sessionId)
      return false;
    if (filter.runId !== undefined && event.runId !== filter.runId)
      return false;
    if (filter.type !== undefined) {
      const types = Array.isArray(filter.type) ? filter.type : [filter.type];
      if (!types.includes(event.type)) return false;
    }
    return true;
  };

  const notifyOne = (event: RuntimeEvent): void => {
    for (const subscriber of [...subscribers]) {
      if (!matches(event, subscriber.filter)) continue;
      try {
        subscriber.listener(event);
      } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.events",
          level: "error",
          message: `Runtime event listener failed for ${event.type}`,
          detail: {
            eventId: event.id,
            error: normalizeError(error),
          },
        });
      }
    }
  };

  const notify = (batch: readonly RuntimeEvent[]): void => {
    notificationQueue.push(...batch);
    if (deliveringNotifications) return;
    deliveringNotifications = true;
    try {
      while (notificationIndex < notificationQueue.length) {
        const event = notificationQueue[notificationIndex];
        notificationIndex += 1;
        if (event !== undefined) notifyOne(event);
      }
    } finally {
      notificationQueue.splice(0, notificationIndex);
      notificationIndex = 0;
      deliveringNotifications = false;
    }
  };

  const createEvents = (
    emissions: readonly PendingRuntimeEventEmission[],
    firstSeq: number,
  ): RuntimeEvent[] => {
    if (emissions.length === 0) return [];
    return emissions.map((emission, index) => {
      const seq = firstSeq + index;
      return {
        id: `evt_${seq}_${randomUUID().replace(/-/g, "").slice(0, 8)}`,
        seq,
        time: emission.time,
        sessionId: emission.scope.sessionId,
        runId: emission.scope.runId,
        ...(emission.scope.turnId !== undefined
          ? { turnId: emission.scope.turnId }
          : {}),
        type: emission.type,
        payload: emission.payload,
      };
    });
  };

  const commitEvents = (
    sessionId: string,
    count: number,
    create: (firstSeq: number) => readonly RuntimeEvent[],
  ): readonly RuntimeEvent[] => {
    const firstSeq = (seqBySession.get(sessionId) ?? 0) + 1;
    seqBySession.set(sessionId, firstSeq + count - 1);
    return create(firstSeq);
  };

  const applyToLiveProjection = (batch: readonly RuntimeEvent[]): void => {
    for (const event of batch) {
      const live =
        liveBySession.get(event.sessionId) ??
        createRuntimeSessionLiveProjectionState();
      liveBySession.set(event.sessionId, live);
      applyRuntimeSessionEvent(live, event);
      if (isTerminalRuntimeEvent(event.type)) {
        preservedLatestKeysByRun.delete(runtimeRunProjectionKey(
          event.sessionId,
          event.runId,
        ));
      }
    }
  };

  const clearScheduledFlush = (): void => {
    if (scheduledFlush !== undefined) {
      clearTimeout(scheduledFlush);
      scheduledFlush = undefined;
    }
  };

  const removePendingIndices = (
    indices: readonly number[],
  ): readonly PendingRuntimeEventEmission[] => {
    const removed = indices.map((index) => pendingEmissions[index])
      .filter((emission): emission is PendingRuntimeEventEmission => (
        emission !== undefined
      ));
    for (const index of [...indices].sort((left, right) => right - left)) {
      pendingEmissions.splice(index, 1);
    }
    pendingBytes = Math.max(
      0,
      pendingBytes - removed.reduce(
        (total, emission) => total + (emission.merge?.bytes ?? 0),
        0,
      ),
    );
    pendingSerializedBytes = Math.max(
      0,
      pendingSerializedBytes - removed.reduce(
        (total, emission) => total + runtimePendingEmissionBytes(emission),
        0,
      ),
    );
    return removed;
  };

  const removePendingSession = (sessionId: string): void => {
    removePendingIndices(pendingEmissions.flatMap((emission, index) => (
      emission.scope.sessionId === sessionId ? [index] : []
    )));
  };

  const clearPreservedLatestKeys = (sessionId: string): void => {
    const prefix = `${sessionId}\u0000`;
    for (const key of preservedLatestKeysByRun.keys()) {
      if (key.startsWith(prefix)) preservedLatestKeysByRun.delete(key);
    }
  };

  const pendingSessionIds = (): readonly string[] => [
    ...new Set(pendingEmissions.map((emission) => emission.scope.sessionId)),
  ];

  const nextSessionRunBatch = (
    sessionId: string,
  ): { readonly indices: readonly number[]; readonly emissions: readonly PendingRuntimeEventEmission[] } => {
    const indices: number[] = [];
    let runId: string | undefined;
    for (let index = 0; index < pendingEmissions.length; index += 1) {
      const emission = pendingEmissions[index];
      if (emission?.scope.sessionId !== sessionId) continue;
      runId ??= emission.scope.runId;
      if (emission.scope.runId !== runId) break;
      indices.push(index);
    }
    return {
      indices,
      emissions: indices.map((index) => pendingEmissions[index]!),
    };
  };

  const flushSession = (sessionId: string): void => {
    while (true) {
      const batch = nextSessionRunBatch(sessionId);
      if (batch.emissions.length === 0) return;
      const committed = commitEvents(
        sessionId,
        batch.emissions.length,
        (firstSeq) => createEvents(batch.emissions, firstSeq),
      );
      removePendingIndices(batch.indices);
      applyToLiveProjection(committed);
      notify(committed);
    }
  };

  const flushPending = (sessionId?: string): void => {
    clearScheduledFlush();
    for (const pendingSessionId of sessionId === undefined
      ? pendingSessionIds()
      : [sessionId]) {
      flushSession(pendingSessionId);
    }
  };

  const scheduleFlush = (): void => {
    if (closed) return;
    if (scheduledFlush !== undefined) return;
    scheduledFlush = setTimeout(() => {
      scheduledFlush = undefined;
      if (closed) return;
      flushPending();
    }, RUNTIME_EVENT_COALESCE_INTERVAL_MS);
    scheduledFlush.unref?.();
  };

  const commitEmissionDirectly = (
    emission: PendingRuntimeEventEmission,
  ): void => {
    const committed = commitEvents(
      emission.scope.sessionId,
      1,
      (firstSeq) => createEvents([emission], firstSeq),
    );
    applyToLiveProjection(committed);
    notify(committed);
  };

  const replacePendingLatest = (
    emission: PendingRuntimeEventEmission,
  ): void => {
    const merge = emission.merge;
    if (merge?.mode !== "latest") return;
    for (let index = pendingEmissions.length - 1; index >= 0; index -= 1) {
      const candidate = pendingEmissions[index];
      if (candidate?.merge === undefined) break;
      if (
        candidate.scope.sessionId !== emission.scope.sessionId
        || candidate.scope.runId !== emission.scope.runId
      ) break;
      if (
        candidate.merge.mode === "latest"
        && candidate.merge.key === merge.key
      ) {
        pendingEmissions.splice(index, 1);
        pendingBytes = Math.max(0, pendingBytes - candidate.merge.bytes);
        pendingSerializedBytes = Math.max(
          0,
          pendingSerializedBytes - runtimePendingEmissionBytes(candidate),
        );
        break;
      }
    }
    pendingEmissions.push(emission);
    pendingBytes += merge.bytes;
    pendingSerializedBytes += runtimePendingEmissionBytes(emission);
  };

  const shouldPreserveFirstLatest = (
    emission: PendingRuntimeEventEmission,
  ): boolean => {
    const merge = emission.merge;
    if (merge?.mode !== "latest" || merge.preserveFirst !== true) return false;
    const projectionKey = runtimeRunProjectionKey(
      emission.scope.sessionId,
      emission.scope.runId,
    );
    const runKeys =
      preservedLatestKeysByRun.get(projectionKey) ?? new Set<string>();
    if (runKeys.has(merge.key)) return false;
    runKeys.add(merge.key);
    preservedLatestKeysByRun.set(projectionKey, runKeys);
    return true;
  };

  const pendingSessionMetrics = (
    sessionId: string,
  ): { readonly count: number; readonly bytes: number; readonly mergeBytes: number } => {
    let count = 0;
    let bytes = 0;
    let mergeBytes = 0;
    for (const emission of pendingEmissions) {
      if (emission.scope.sessionId !== sessionId) continue;
      count += 1;
      bytes += runtimePendingEmissionBytes(emission);
      mergeBytes += emission.merge?.bytes ?? 0;
    }
    return { count, bytes, mergeBytes };
  };

  const enqueue = (
    type: RuntimeEventType,
    payload: unknown,
    scope: RuntimeEventEmissionScope,
  ): void => {
    if (closed) throw new Error("KodaX runtime event bus is closed");
    const payloadSnapshot = snapshotRuntimeEventPayload(payload);
    const merge = runtimeEventMergePlan(type, payloadSnapshot, scope);
    const emission: PendingRuntimeEventEmission = {
      type,
      payload: payloadSnapshot,
      scope,
      time: new Date().toISOString(),
      ...(merge !== undefined ? { merge } : {}),
    };
    const serializedBytes = runtimePendingEmissionBytes(emission);
    if (serializedBytes > MAX_RUNTIME_PENDING_EVENT_BYTES) {
      flushPending(scope.sessionId);
      commitEmissionDirectly(emission);
      return;
    }
    const sessionMetrics = pendingSessionMetrics(scope.sessionId);
    if (
      sessionMetrics.count >= MAX_RUNTIME_PENDING_EVENTS
      || sessionMetrics.bytes + serializedBytes > MAX_RUNTIME_PENDING_EVENT_BYTES
    ) {
      flushPending(scope.sessionId);
    }
    if (merge === undefined) {
      pendingEmissions.push(emission);
      pendingSerializedBytes += serializedBytes;
      flushPending(scope.sessionId);
      return;
    }
    if (merge.mode === "latest") {
      if (shouldPreserveFirstLatest(emission)) {
        pendingEmissions.push(emission);
        pendingBytes += merge.bytes;
        pendingSerializedBytes += serializedBytes;
        flushPending(scope.sessionId);
        return;
      }
      replacePendingLatest(emission);
    } else {
      const previous = pendingEmissions.at(-1);
      const canMerge =
        previous?.merge?.key === merge.key
        && previous.merge.mode === merge.mode
        && previous.scope.sessionId === emission.scope.sessionId
        && previous.scope.runId === emission.scope.runId;
      if (
        canMerge
        && previous.merge.bytes + merge.bytes
          > MAX_RUNTIME_COALESCED_EVENT_BYTES
      ) {
        flushPending(scope.sessionId);
        pendingEmissions.push(emission);
        pendingBytes += merge.bytes;
        pendingSerializedBytes += serializedBytes;
      } else if (canMerge) {
        const merged = mergeRuntimeEventEmissions(previous, emission);
        pendingBytes += (merged.merge?.bytes ?? 0) - previous.merge.bytes;
        pendingSerializedBytes += runtimePendingEmissionBytes(merged)
          - runtimePendingEmissionBytes(previous);
        pendingEmissions[pendingEmissions.length - 1] = merged;
      } else {
        pendingEmissions.push(emission);
        pendingBytes += merge.bytes;
        pendingSerializedBytes += serializedBytes;
      }
    }
    if (pendingEmissions.length > 0) scheduleFlush();
  };

  const service: RuntimeInternalEventService = {
    subscribe(filter, listener) {
      if (closed) {
        throw new Error("KodaX runtime event bus is closed");
      }
      const subscriber = { filter, listener };
      subscribers.add(subscriber);
      return {
        close() {
          subscribers.delete(subscriber);
        },
      };
    },
  };

  const invalidateSessionObservations = (
    sessionId: string,
    message: string,
    reason: RuntimeObservationInvalidation["reason"] = "delivery_failed",
  ): void => {
    for (const listener of [...(invalidationListenersBySession.get(sessionId) ?? [])]) {
      try {
        listener(message, reason);
      } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.sessions.observe",
          level: "error",
          message: "Session observation invalidation listener failed.",
          detail: normalizeError(error),
        });
      }
    }
  };

  return {
    service,
    subscribeClose(listener: () => void): RuntimeSubscription {
      if (closed) {
        listener();
        return { close() {} };
      }
      closeListeners.add(listener);
      return {
        close() {
          closeListeners.delete(listener);
        },
      };
    },
    subscribeSessionInvalidation(
      sessionId: string,
      listener: (
        message: string,
        reason: RuntimeObservationInvalidation["reason"],
      ) => void,
    ): RuntimeSubscription {
      const listeners = invalidationListenersBySession.get(sessionId) ?? new Set();
      listeners.add(listener);
      invalidationListenersBySession.set(sessionId, listeners);
      return {
        close() {
          listeners.delete(listener);
          if (listeners.size === 0) invalidationListenersBySession.delete(sessionId);
        },
      };
    },
    invalidateSessionObservations(
      sessionId: string,
      message: string,
      reason?: RuntimeObservationInvalidation["reason"],
    ): void {
      invalidateSessionObservations(sessionId, message, reason);
    },
    emit(
      type: RuntimeEventType,
      payload: unknown,
      scope: RuntimeEventEmissionScope,
    ): void {
      onSessionChanged?.(scope.sessionId, type, payload, scope);
      enqueue(type, payload, scope);
    },
    emitCommitted(
      type: RuntimeEventType,
      payload: unknown,
      scope: RuntimeEventEmissionScope,
      afterStateChange?: () => void,
    ): RuntimeEvent {
      flushPending(scope.sessionId);
      const emission: PendingRuntimeEventEmission = {
        type,
        payload,
        scope,
        time: new Date().toISOString(),
      };
      const event = commitEvents(
        scope.sessionId,
        1,
        (firstSeq) => createEvents([emission], firstSeq),
      )[0]!;
      afterStateChange?.();
      applyToLiveProjection([event]);
      notify([event]);
      return event;
    },
    projectSession(sessionId: string): RuntimeSessionLiveProjection {
      flushPending(sessionId);
      const live = liveBySession.get(sessionId);
      return live === undefined
        ? snapshotRuntimeSessionLiveProjection(
            createRuntimeSessionLiveProjectionState(),
          )
        : snapshotRuntimeSessionLiveProjection(live);
    },
    currentSessionSeq(sessionId: string): number {
      flushPending(sessionId);
      return seqBySession.get(sessionId) ?? 0;
    },
    close() {
      if (closed) return;
      closed = true;
      clearScheduledFlush();
      pendingEmissions.splice(0, pendingEmissions.length);
      pendingBytes = 0;
      pendingSerializedBytes = 0;
      for (const listener of [...closeListeners]) {
        try {
          listener();
        } catch (error: unknown) {
          emitKodaXDiagnostic({
            source: "runtime.events",
            level: "error",
            message: "Runtime event close listener failed.",
            detail: normalizeError(error),
          });
        }
      }
      closeListeners.clear();
      invalidationListenersBySession.clear();
      subscribers.clear();
      liveBySession.clear();
      seqBySession.clear();
    },
    retireSessionEvents(sessionId: string): void {
      flushPending(sessionId);
      liveBySession.delete(sessionId);
      clearPreservedLatestKeys(sessionId);
      invalidateSessionObservations(
        sessionId,
        `Session ${sessionId} was deleted; discard observations and resync.`,
        "runtime_changed",
      );
    },

    prepareSessionEvents(sessionId: string): void {
      removePendingSession(sessionId);
      seqBySession.delete(sessionId);
      liveBySession.delete(sessionId);
      clearPreservedLatestKeys(sessionId);
      invalidateSessionObservations(
        sessionId,
        `Session ${sessionId} was recreated with a fresh event sequence; discard observations and resync.`,
        "runtime_changed",
      );
    },
  };
}
