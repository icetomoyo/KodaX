import type { ExecutionFactsStore } from '../execution-facts.js';
import type {
  RuntimeDiagnosticIdentityPayload,
  RuntimeEventBus,
  RuntimePermissionRegistry,
  RuntimePermissionToolDecision,
  RuntimeRunRecord,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import { parseEffectiveTaskConfig } from './persisted-run-status.js';
import { captureRuntimeFailureDetail } from './run-failure.js';
import { isTerminalRunPhase } from './run-state.js';
import type { RuntimeContextRecoveryWait, RuntimeEventType, RuntimeRunPhase, RuntimeRunStage } from './types.js';
import { workflowEventType } from './workflow-service.js';
import { boundCompactMemorySeed, type RunnerToolCall } from '@kodax-ai/agent';
import { type KodaXActivityEventMeta, type KodaXEvents, migrateLegacyWorkMode } from '@kodax-ai/coding';
import type { ClientHandoffInteractionOptions } from '@kodax-ai/coding/client-contract';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER, redactScopedProviderCredential } from '@kodax-ai/llm';
import { randomUUID } from 'node:crypto';
import { createRunInteractionHooks } from './run-interaction-hooks.js';

function childParentContextId(rootSessionId: string, agentId: string): string {
  const separator = agentId.lastIndexOf("/");
  if (separator <= 0) return rootSessionId;
  const parentAgentId = agentId.slice(0, separator);
  return parentAgentId === "/root"
    ? rootSessionId
    : `${rootSessionId}/agent/${encodeURIComponent(parentAgentId)}`;
}

function withRuntimeDiagnosticIdentity<
  T extends RuntimeDiagnosticIdentityPayload,
>(event: T, rootSessionId: string): T & RuntimeDiagnosticIdentityPayload {
  const contextKind =
    event.contextKind ?? (event.agentId === undefined ? "root" : "child");
  const contextId =
    event.contextId ??
    (contextKind === "child" && event.agentId !== undefined
      ? `${rootSessionId}/agent/${encodeURIComponent(event.agentId)}`
      : rootSessionId);
  const parentContextId =
    event.parentContextId ??
    (contextKind === "child" && event.agentId !== undefined
      ? childParentContextId(rootSessionId, event.agentId)
      : undefined);
  return {
    ...event,
    contextId,
    contextKind,
    ...(parentContextId !== undefined ? { parentContextId } : {}),
  };
}

export interface RuntimeEventOptions {
  readonly toolCeiling?: readonly string[];
  readonly executionFacts?: ExecutionFactsStore;
  readonly executionTarget?: import('@kodax-ai/coding/client-contract').ClientExecutionTarget;
  readonly onPlanApproved: () => Promise<boolean>;
  readonly display: KodaXEvents;
  readonly bus: RuntimeEventBus;
  readonly original?: KodaXEvents;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly enableSharedInteractions: boolean;
  readonly record: RuntimeRunRecord;
  readonly onTurnStarted: () => void;
  readonly onPhase: (phase: RuntimeRunPhase) => void;
  readonly onContextRecoveryChanged: () => void;
  readonly onEffectiveConfigChanged: () => void;
  readonly onContextRecoveryPrepared?: () => void;
  readonly onStage: (
    stage: RuntimeRunStage,
    activeSubtaskCount?: number,
  ) => void;
  readonly onMidTurnUserMessages: (
    queuedMessageIds: readonly string[],
    queuedMessageEntryIds: Readonly<Record<string, string>> | undefined,
  ) => void;
}

export function wrapKodaXEvents(input: RuntimeEventOptions): {
  readonly events: KodaXEvents;
  /**
   * FEATURE_298 T14: the single permission authority for sandbox-boundary
   * escalations. The current call/context is passed directly — no
   * pre-registered receipt and no re-entry into the tool admission hook.
   */
  readonly authorizeForcedPermission: (
    call: RunnerToolCall,
  ) => Promise<RuntimePermissionToolDecision>;
} {
  const {
    bus,
    original,
    permissions,
    enableSharedInteractions,
    record,
    onTurnStarted,
    onPhase,
    onStage,
    onMidTurnUserMessages,
  } = input;
  const scopeFromMeta = (meta?: Partial<KodaXActivityEventMeta>) => ({
    sessionId: meta?.sessionId ?? record.sessionId,
    runId: record.runId,
    turnId: meta?.turnId ?? record.turnId,
  });
  const targetFromMeta = (meta?: Partial<KodaXActivityEventMeta>): import('@kodax-ai/coding/client-contract').ClientExecutionTarget =>
    (meta?.childAgentId ?? meta?.agentId)?.startsWith('/') && meta?.turnId !== undefined
      ? { kind: 'actor_turn', actorPath: (meta.childAgentId ?? meta.agentId)!, turnId: meta.turnId,
        ...(input.executionTarget?.kind === 'actor_turn' ? {} : { parentRunId: record.runId }) }
      : input.executionTarget ?? { kind: 'run', runId: record.runId };
  type ClientExecutionTarget = import('@kodax-ai/coding/client-contract').ClientExecutionTarget;
  const toolIdentityQueues = new Map<string, string[]>();
  const startedToolExecutions = new Set<string>();
  const settledToolExecutions = new Set<string>();
  const endedToolExecutions = new Set<string>();
  const unsettledAbortedExecutions = new Set<string>();
  const endedWithoutResultExecutions = new Map<string, { target: ClientExecutionTarget; toolId: string; toolName: string }>();
  const activeToolCounts = new Map<string, number>();
  let confirmedUnknownToolOutcome = false;
  let abortPromotionRegistered = false;
  const syncUnknownFlag = (): void => {
    record.hasUnknownToolOutcome = confirmedUnknownToolOutcome || unsettledAbortedExecutions.size > 0;
  };
  const registerAbortPromotion = (): void => {
    if (abortPromotionRegistered) return;
    const signal = record.abortController?.signal;
    if (!signal || signal.aborted) return;
    abortPromotionRegistered = true;
    signal.addEventListener('abort', () => {
      if (endedWithoutResultExecutions.size === 0) return;
      for (const [executionId, entry] of endedWithoutResultExecutions) {
        if (settledToolExecutions.has(executionId)) continue;
        unsettledAbortedExecutions.add(executionId);
        input.executionFacts?.tool(
          record.sessionId,
          entry.target,
          executionId,
          entry.toolId,
          entry.toolName,
          { state: 'unknown' },
        );
      }
      endedWithoutResultExecutions.clear();
      syncUnknownFlag();
    }, { once: true });
  };
  const pruneToolIdentityQueue = (key: string): void => {
    const queue = toolIdentityQueues.get(key);
    if (!queue) return;
    const remaining = queue.filter((id) => !(settledToolExecutions.has(id) && endedToolExecutions.has(id)));
    if (remaining.length === 0) toolIdentityQueues.delete(key);
    else toolIdentityQueues.set(key, remaining);
  };
  const toolIdentity = (
    toolId: string,
    meta: Partial<KodaXActivityEventMeta> | undefined,
    phase: 'begin' | 'execute' | 'observe' | 'result' | 'end',
  ): string => {
    const key = JSON.stringify([targetFromMeta(meta), toolId]);
    const explicitId = meta && 'executionId' in meta && typeof meta.executionId === 'string'
      ? meta.executionId
      : undefined;
    const queue = toolIdentityQueues.get(key) ?? [];
    if (phase === 'begin') {
      const id = explicitId ?? `execution_${randomUUID()}`;
      if (!queue.includes(id)) queue.push(id);
      toolIdentityQueues.set(key, queue);
      return id;
    }
    if (phase === 'execute') {
      const id = explicitId
        ?? queue.find((candidate) => !startedToolExecutions.has(candidate) && !settledToolExecutions.has(candidate) && !endedToolExecutions.has(candidate))
        ?? `execution_${randomUUID()}`;
      if (!queue.includes(id)) queue.push(id);
      startedToolExecutions.add(id);
      toolIdentityQueues.set(key, queue);
      return id;
    }
    if (phase === 'observe') {
      if (explicitId !== undefined) {
        if (!queue.includes(explicitId)) queue.push(explicitId);
        toolIdentityQueues.set(key, queue);
        return explicitId;
      }
      const id = queue.find((candidate) => !endedToolExecutions.has(candidate) && !settledToolExecutions.has(candidate))
        ?? queue[0]
        ?? `execution_${randomUUID()}`;
      if (!queue.includes(id)) queue.push(id);
      toolIdentityQueues.set(key, queue);
      return id;
    }
    if (phase === 'result') {
      const id = explicitId
        ?? queue.find((candidate) => !settledToolExecutions.has(candidate))
        ?? `execution_${randomUUID()}`;
      settledToolExecutions.add(id);
      pruneToolIdentityQueue(key);
      return id;
    }
    // phase === 'end'
    const id = explicitId
      ?? queue.find((candidate) => startedToolExecutions.has(candidate) && !endedToolExecutions.has(candidate))
      ?? queue.find((candidate) => !endedToolExecutions.has(candidate))
      ?? `execution_${randomUUID()}`;
    endedToolExecutions.add(id);
    pruneToolIdentityQueue(key);
    return id;
  };
  const externalCallbacks = (): KodaXEvents | undefined =>
    record.actorDurabilityFailure === undefined ? original : undefined;
  const actorDurabilityFenced = (): boolean =>
    record.actorDurabilityFailure !== undefined;
  const emit = (
    type: RuntimeEventType,
    payload: unknown,
    meta?: Partial<KodaXActivityEventMeta>,
  ): void => {
    if (record.actorDurabilityFailure !== undefined) return;
    bus.emit(
      type,
      redactScopedProviderCredential(payload),
      scopeFromMeta(meta),
    );
  };
  const resumeFromTransientPhase = (): void => {
    if (record.phase === "waiting_agent" || record.phase === "recovering") {
      onPhase("running");
    }
  };
  const knownOutputSegments = new Set<string>();
  const implicitOutputSegments = new Map<string, string>();
  const ensureOutputSegment = (
    meta: KodaXActivityEventMeta | undefined,
  ): KodaXActivityEventMeta => {
    const turnId = meta?.turnId ?? record.turnId;
    const scopeKey = [
      turnId ?? "turn",
      meta?.contextKind ?? "root",
      meta?.contextId ?? "",
      meta?.childAgentId ?? "",
    ].join("\u0000");
    const providerRequestId = meta?.providerRequestId
      ?? implicitOutputSegments.get(scopeKey)
      ?? `request_${randomUUID().replace(/-/g, "")}`;
    if (!knownOutputSegments.has(providerRequestId)) {
      knownOutputSegments.add(providerRequestId);
      if (meta?.providerRequestId === undefined) {
        implicitOutputSegments.set(scopeKey, providerRequestId);
      }
      const outputMeta = { ...meta, providerRequestId };
      input.display.onOutputSegmentStart?.({ responseId: turnId ?? `response_${record.runId}`, providerRequestId, mode: 'append' }, outputMeta);
      emit("output.segment.started", {
        responseId: turnId ?? `response_${record.runId}`,
        providerRequestId,
        mode: "append",
        meta: outputMeta,
      }, outputMeta);
    }
    return { ...meta, providerRequestId };
  };
  const { hooks, authorizeForcedPermission, asksNobody } = createRunInteractionHooks(input);
  const events: KodaXEvents = {
    ...original,
    getCostReport: input.display.getCostReport,
    onOutputSegmentStart(segment, meta) {
      if (actorDurabilityFenced()) return;
      const outputMeta = {
        ...meta,
        providerRequestId: segment.providerRequestId,
      };
      knownOutputSegments.add(segment.providerRequestId);
      input.display.onOutputSegmentStart?.(segment, outputMeta);
      emit("output.segment.started", { ...segment, meta: outputMeta }, outputMeta);
      externalCallbacks()?.onOutputSegmentStart?.(segment, outputMeta);
    },
    onOutputNotice(notice, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onOutputNotice?.(notice, meta);
      externalCallbacks()?.onOutputNotice?.(notice, meta);
    },
    onTextDelta(text, meta) {
      if (actorDurabilityFenced()) return;
      resumeFromTransientPhase();
      const outputMeta = ensureOutputSegment(meta);
      input.display.onTextDelta?.(text, outputMeta);
      emit("assistant.delta", {
        text,
        providerRequestId: outputMeta.providerRequestId,
        meta: outputMeta,
      }, outputMeta);
      externalCallbacks()?.onTextDelta?.(text, outputMeta);
    },
    onThinkingDelta(text, meta) {
      if (actorDurabilityFenced()) return;
      resumeFromTransientPhase();
      const outputMeta = ensureOutputSegment(meta);
      input.display.onThinkingDelta?.(text, outputMeta);
      emit("thinking.delta", {
        text,
        providerRequestId: outputMeta.providerRequestId,
        meta: outputMeta,
      }, outputMeta);
      externalCallbacks()?.onThinkingDelta?.(text, outputMeta);
    },
    onThinkingEnd(thinking, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onThinkingEnd?.(thinking, meta);
      emit("thinking.finished", { thinking, meta }, meta);
      externalCallbacks()?.onThinkingEnd?.(thinking, meta);
    },
    onToolUseStart(tool, meta) {
      input.executionFacts?.tool(record.sessionId, targetFromMeta(meta), toolIdentity(tool.id, meta, 'begin'), tool.id, tool.name, { state: 'prepared' });
      if (actorDurabilityFenced()) return;
      input.display.onToolUseStart?.(tool, meta);
      onPhase(tool.name === "wait_agent" ? "waiting_agent" : "running");
      emit("tool.started", { tool, meta }, meta);
      externalCallbacks()?.onToolUseStart?.(tool, meta);
    },
    onToolProgress(update, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onToolProgress?.(update, meta);
      emit("tool.progress", { update, meta }, meta);
      externalCallbacks()?.onToolProgress?.(update, meta);
    },
    onToolSandboxObservation(update, meta) {
      input.display.onToolSandboxObservation?.(update, meta);
      input.executionFacts?.tool(record.sessionId, targetFromMeta(meta), toolIdentity(update.id, meta, 'observe'), update.id, undefined, { observation: update.observation });
      emit("tool.sandbox", { update, meta }, meta);
      externalCallbacks()?.onToolSandboxObservation?.(update, meta);
    },
    onToolInputDelta(toolName, partialJson, meta) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase) || record.abortController?.signal.aborted) return;
      input.display.onToolInputDelta?.(toolName, partialJson, meta);
      emit("tool.progress", { toolName, partialJson, meta }, meta);
      externalCallbacks()?.onToolInputDelta?.(toolName, partialJson, meta);
    },
    onToolResult(result, meta) {
      const executionId = toolIdentity(result.id, meta, 'result');
      unsettledAbortedExecutions.delete(executionId);
      endedWithoutResultExecutions.delete(executionId);
      const metadata = result.toolResult?.metadata;
      const resultText = typeof result.content === 'string'
        ? result.content
        : typeof result.toolResult?.content === 'string'
          ? result.toolResult.content
          : '';
      const outcomeUnknown =
        metadata?.outcomeUnknown === true
        || metadata?.syntheticInterrupted === true
        || metadata?.cleanupUnverified === true
        || resultText.trimStart().startsWith(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
      if (outcomeUnknown) {
        confirmedUnknownToolOutcome = true;
        syncUnknownFlag();
        input.executionFacts?.tool(
          record.sessionId,
          targetFromMeta(meta),
          executionId,
          result.id,
          result.name,
          { state: 'unknown' },
        );
      } else {
        syncUnknownFlag();
        const cellStatus = metadata?.scriptCellStatus;
        const toolOutcome = metadata?.cancelled === true
          ? 'cancelled'
          : typeof cellStatus === 'string'
            ? (cellStatus === 'completed' || cellStatus === 'running' || cellStatus === 'cancelling' ? 'succeeded' : 'failed')
            : result.toolResult?.is_error ? 'failed' : 'succeeded';
        input.executionFacts?.tool(
          record.sessionId,
          targetFromMeta(meta),
          executionId,
          result.id,
          result.name,
          { state: 'completed', result: toolOutcome },
        );
      }
      if (actorDurabilityFenced()) return;
      input.display.onToolResult?.(result, meta);
      if (result.name === "wait_agent") onPhase("running");
      emit("tool.finished", { result, meta }, meta);
      externalCallbacks()?.onToolResult?.(result, meta);
    },
    onToolExecutionStart(tool, meta) {
      input.executionFacts?.tool(record.sessionId, targetFromMeta(meta), toolIdentity(tool.id, meta, 'execute'), tool.id, tool.name, { state: 'executing' });
      if (actorDurabilityFenced()) {
        const error = new Error("Tool execution was fenced by Actor durability failure.");
        error.name = "AbortError";
        throw error;
      }
      input.display.onToolExecutionStart?.(tool, meta);
      activeToolCounts.set(tool.id, (activeToolCounts.get(tool.id) ?? 0) + 1);
      (record.activeTools ??= new Map()).set(tool.id, tool.name);
      record.activeEffectCount = (record.activeEffectCount ?? 0) + 1;
      if (tool.name === "bash") {
        if (record.shellEffectDrain === undefined) {
          let resolve!: () => void;
          const promise = new Promise<void>((done) => { resolve = done; });
          record.shellEffectDrain = { count: 0, promise, resolve };
        }
        record.shellEffectDrain.count++;
      }
    },
    onToolExecutionEnd(tool, meta) {
      const target = targetFromMeta(meta);
      const executionId = toolIdentity(tool.id, meta, 'end');
      if (!settledToolExecutions.has(executionId)) {
        const aborted = record.abortController?.signal.aborted === true || record.stop !== undefined;
        if (aborted) {
          unsettledAbortedExecutions.add(executionId);
          syncUnknownFlag();
        } else {
          endedWithoutResultExecutions.set(executionId, { target, toolId: tool.id, toolName: tool.name });
          registerAbortPromotion();
        }
        input.executionFacts?.tool(
          record.sessionId,
          target,
          executionId,
          tool.id,
          tool.name,
          { state: aborted ? 'unknown' : 'completed' },
        );
      }
      const remainingActive = (activeToolCounts.get(tool.id) ?? 1) - 1;
      if (remainingActive <= 0) {
        activeToolCounts.delete(tool.id);
        record.activeTools?.delete(tool.id);
      } else {
        activeToolCounts.set(tool.id, remainingActive);
      }
      input.display.onToolExecutionEnd?.(tool, meta);
      if (remainingActive <= 0) {
        record.trustedTextApprovals?.revoke(tool.id);
      }
      void meta;
      record.activeEffectCount = Math.max(0, (record.activeEffectCount ?? 0) - 1);
      if (tool.name === "bash" && record.shellEffectDrain !== undefined
        && --record.shellEffectDrain.count === 0) {
        record.shellEffectDrain.resolve();
        record.shellEffectDrain = undefined;
      }
      if ((record.activeEffectCount ?? 0) === 0) {
        const finishAfterEffectDrain = record.finishAfterEffectDrain;
        record.finishAfterEffectDrain = undefined;
        finishAfterEffectDrain?.();
      }
    },
    onStreamEnd(meta) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase) || record.abortController?.signal.aborted) return;
      input.display.onStreamEnd?.(meta);
      emit("run.progress", { kind: "stream_end", meta }, meta);
      externalCallbacks()?.onStreamEnd?.(meta);
    },
    onChildActivityEnd(meta) {
      if (actorDurabilityFenced()) return;
      input.display.onChildActivityEnd?.(meta);
      emit("child_activity.finished", { meta }, meta);
      externalCallbacks()?.onChildActivityEnd?.(meta);
    },
    onSessionStart(info) {
      if (record.actorDurabilityFailure !== undefined) return;
      record.provider = info.provider;
      emit("session.loaded", info, info);
      externalCallbacks()?.onSessionStart?.(info);
    },
    onTurnStarted(event) {
      if (record.actorDurabilityFailure !== undefined) return;
      record.turnId = event.turnId;
      onTurnStarted();
      implicitOutputSegments.clear();
      emit("turn.started", event, event);
      externalCallbacks()?.onTurnStarted?.(event);
    },
    onTurnCompleted(event) {
      emit("turn.completed", event, event);
      externalCallbacks()?.onTurnCompleted?.(event);
    },
    onTurnFailed(event) {
      emit("turn.failed", event, event);
      externalCallbacks()?.onTurnFailed?.(event);
    },
    onIterationStart(iter, maxIter, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onIterationStart?.(iter, maxIter, meta);
      emit(
        "run.progress",
        { kind: "iteration_start", iter, maxIter, meta },
        meta,
      );
      externalCallbacks()?.onIterationStart?.(iter, maxIter, meta);
    },
    onIterationEnd(info) {
      if (actorDurabilityFenced()) return;
      input.display.onIterationEnd?.(info);
      emit("run.progress", { kind: "iteration_end", info }, info);
      externalCallbacks()?.onIterationEnd?.(info);
    },
    onCompactStart(meta) {
      if (actorDurabilityFenced()) return;
      input.display.onCompactStart?.(meta);
      emit("context.compaction.started", { meta }, meta);
      externalCallbacks()?.onCompactStart?.(meta);
    },
    onCompact(estimatedTokens, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onCompact?.(estimatedTokens, meta);
      externalCallbacks()?.onCompact?.(estimatedTokens, meta);
    },
    onCompactStats(info) {
      if (actorDurabilityFenced()) return;
      input.display.onCompactStats?.(info);
      emit("context.compaction.stats", info, info);
      externalCallbacks()?.onCompactStats?.(info);
    },
    async onCompactedMessages(messages, update, meta) {
      const rawMemorySeed = update?.memorySeed ?? update?.anchor?.memorySeed;
      const boundedUpdate =
        update === undefined
          ? undefined
          : {
              hasAnchor: update.anchor !== undefined,
              ...(update.anchor?.tokensBefore !== undefined
                ? { tokensBefore: update.anchor.tokensBefore }
                : {}),
              ...(update.anchor?.tokensAfter !== undefined
                ? { tokensAfter: update.anchor.tokensAfter }
                : {}),
              ...(update.anchor?.entriesRemoved !== undefined
                ? { entriesRemoved: update.anchor.entriesRemoved }
                : {}),
              ...(update.anchor?.reason !== undefined
                ? { reason: update.anchor.reason }
                : {}),
              artifactLedgerEntryCount: update.artifactLedger?.length ?? 0,
              postCompactAttachmentCount:
                update.postCompactAttachments?.length ?? 0,
              exactSnapshotAvailable:
                update.preCompactionMessages !== undefined,
              ...(rawMemorySeed !== undefined
                ? { memorySeed: boundCompactMemorySeed(rawMemorySeed) }
                : {}),
            };
      emit(
        "context.compaction.messages",
        {
          messageCount: messages.length,
          update: boundedUpdate,
          meta,
        },
        meta,
      );
      await externalCallbacks()?.onCompactedMessages?.(messages, update, meta);
    },
    onContextCompactionFinished(event) {
      const afterRevision = event.contextRevision ?? 0;
      const boundedSeed = event.memorySeed !== undefined
        ? boundCompactMemorySeed(event.memorySeed)
        : undefined;
      emit(
        "context.compaction.finished",
        {
          ...event,
          ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
          contextId: event.contextId ?? record.sessionId,
          contextKind: event.contextKind ?? "root",
          contextRevision: afterRevision,
          beforeRevision: Math.max(0, afterRevision - 1),
          afterRevision,
        },
        event,
      );
      externalCallbacks()?.onContextCompactionFinished?.(event);
    },
    onCompactEnd(meta, result) {
      if (actorDurabilityFenced()) return;
      input.display.onCompactEnd?.(meta, result);
      emit("context.compaction.ended", {
        meta,
        ...(result ?? {}),
      }, meta);
      externalCallbacks()?.onCompactEnd?.(meta, result);
    },
    onMidTurnUserMessages(contents, meta) {
      if (actorDurabilityFenced()) return;
      onMidTurnUserMessages(
        meta?.queuedMessageIds ?? [],
        meta?.queuedMessageEntryIds,
      );
      emit(
        "run.progress",
        { kind: "mid_turn_user_messages", contents, meta },
        meta,
      );
      externalCallbacks()?.onMidTurnUserMessages?.(contents, meta);
    },
    onRetry(reason, attempt, maxAttempts, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onRetry?.(reason, attempt, maxAttempts, meta);
      emit("provider.retry", { reason, attempt, maxAttempts, meta }, meta);
      externalCallbacks()?.onRetry?.(reason, attempt, maxAttempts, meta);
    },
    onProviderRateLimit(attempt, maxRetries, delayMs, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onProviderRateLimit?.(attempt, maxRetries, delayMs, meta);
      emit(
        "provider.retry",
        {
          reason: "rate_limit",
          attempt,
          maxAttempts: maxRetries,
          delayMs,
          meta,
        },
        meta,
      );
      externalCallbacks()?.onProviderRateLimit?.(attempt, maxRetries, delayMs, meta);
    },
    onRetryAfter(payload, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onRetryAfter?.(payload, meta);
      emit("provider.retry", { retryAfter: payload, meta }, meta);
      externalCallbacks()?.onRetryAfter?.(payload, meta);
    },
    onReasoningEffortRejected(event) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase) || record.abortController?.signal.aborted) return;
      input.display.onReasoningEffortRejected?.(event);
      emit(
        "provider.recovery",
        { kind: "reasoning_effort_rejected", event },
        event,
      );
      externalCallbacks()?.onReasoningEffortRejected?.(event);
    },
    onReasoningResolved(event) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase) || record.abortController?.signal.aborted) return;
      input.display.onReasoningResolved?.(event);
      emit("provider.recovery", { kind: "reasoning_resolved", event }, event);
      externalCallbacks()?.onReasoningResolved?.(event);
    },
    onRepoIntelligenceTrace(event) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase) || record.abortController?.signal.aborted) return;
      input.display.onRepoIntelligenceTrace?.(event);
      emit("repo_intelligence.trace", event, event);
      externalCallbacks()?.onRepoIntelligenceTrace?.(event);
    },
    onContextBudgetSnapshot(event) {
      const attributed = withRuntimeDiagnosticIdentity(event, record.sessionId);
      input.executionFacts?.context(record.sessionId, targetFromMeta(attributed), attributed);
      input.display.onContextBudgetSnapshot?.(attributed);
      emit("context.budget.snapshot", attributed, attributed);
      externalCallbacks()?.onContextBudgetSnapshot?.(attributed);
    },
    onPromptCacheDiagnostics(event) {
      const attributed = withRuntimeDiagnosticIdentity(event, record.sessionId);
      emit("provider.cache.diagnostics", attributed, attributed);
      externalCallbacks()?.onPromptCacheDiagnostics?.(attributed);
    },
    onToolExposurePlanned(event) {
      const attributed = withRuntimeDiagnosticIdentity(event, record.sessionId);
      emit("tool.exposure.planned", attributed, attributed);
      externalCallbacks()?.onToolExposurePlanned?.(attributed);
    },
    onContextCompactionSkipped(event) {
      const attributed = withRuntimeDiagnosticIdentity(event, record.sessionId);
      emit("context.compaction.skipped", attributed, attributed);
      externalCallbacks()?.onContextCompactionSkipped?.(attributed);
    },
    onTodoUpdate(items, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onTodoUpdate?.(items, meta);
      emit("todo.updated", { items, meta }, meta);
      externalCallbacks()?.onTodoUpdate?.(items, meta);
    },
    onTodoDriftWarning(event) {
      emit("todo.warning", event, event);
      externalCallbacks()?.onTodoDriftWarning?.(event);
    },
    getContextRecoveryRevision: () => record.contextRecoveryRevision ?? 0,
    isGenerationSuspensionRequested: () =>
      record.generationSuspensionRequested === true
      || record.pauseSuspension !== undefined
      || record.pendingHandoffRequest !== undefined,
    onHandoffRequested(request) {
      if (actorDurabilityFenced() || record.stop !== undefined) return;
      if (record.pendingHandoffRequest === undefined) {
        record.pendingHandoffRequest = request;
        for (const wake of [...(record.generationWaiters ?? [])]) wake();
      }
    },
    registerGenerationWait(wake) {
      const waiters = record.generationWaiters ??= new Set();
      waiters.add(wake);
      if (
        record.generationSuspensionRequested
        || record.pauseSuspension !== undefined
        || record.pendingHandoffRequest !== undefined
      ) {
        wake();
      }
      return () => { waiters.delete(wake); };
    },
    async onContextCapacityBlocked(state, signal, meta) {
      const selection = () => ({ ...record.contextRecoverySelection });
      const abortSignal = signal ?? record.abortController?.signal;
      abortSignal?.throwIfAborted();
      if (actorDurabilityFenced() || record.stop !== undefined) {
        throw new DOMException('Context recovery cancelled.', 'AbortError');
      }
      const childAgentId = record.independentActorRef?.actorPath === meta?.childAgentId ? undefined : meta?.childAgentId;
      const explicitSuspension = childAgentId === undefined
        ? (record.pendingHandoffRequest !== undefined
            ? 'handoff' as const
            : record.pauseSuspension !== undefined
              ? 'paused' as const
              : undefined)
        : undefined;
      // Settings may have changed while the failed request or history save was
      // in flight. Do not miss that wake and wait for another user action.
      if (!record.generationSuspensionRequested && explicitSuspension === undefined && state.configurationRevision !== undefined
        && state.configurationRevision !== (record.contextRecoveryRevision ?? 0)) return selection();
      if (!record.generationSuspensionRequested && explicitSuspension === undefined && record.interruptInputs.some(input => input.state === 'queued')) return selection();
      const key = childAgentId === undefined ? 'root' : JSON.stringify([childAgentId, meta?.turnId]);
      const waiters = record.contextCapacityWaiters ??= new Map();
      if (waiters.has(key)) throw new Error('Duplicate context recovery boundary.');
      const projectWaiters = () => {
        const root = waiters.get('root')?.state;
        const children = [...waiters.entries()].filter(([id]) => id !== 'root').map(([, waiter]) => waiter.state);
        const first = root ?? children[0];
        if (first === undefined) delete record.contextRecovery;
        else record.contextRecovery = { ...(root ?? { waitingSince: first.waitingSince }),
          ...(children.length > 0 ? { children } : {}) };
      };
      const activeElapsedMs = childAgentId === undefined && explicitSuspension !== undefined
        ? record.timeLimitControl?.pause()
        : undefined;
      try {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            abortSignal?.removeEventListener('abort', abort);
            waiters.delete(key);
            if (waiters.size === 0) delete record.resumeContextCapacity;
          };
          const abort = () => { cleanup(); reject(new DOMException('Context recovery cancelled.', 'AbortError')); };
          const resume = () => {
            if (record.stop !== undefined || abortSignal?.aborted) { abort(); return; }
            cleanup(); resolve();
          };
          const waitingSince = new Date().toISOString();
          let suspensionFields: Partial<RuntimeContextRecoveryWait> = {};
          if (explicitSuspension === 'handoff' && record.pendingHandoffRequest !== undefined) {
            const req = record.pendingHandoffRequest;
            const interactionId = `handoff_${randomUUID()}`;
            const handoffRequest: ClientHandoffInteractionOptions = {
              reason: req.reason,
              ...(req.instructions !== undefined ? { instructions: req.instructions } : {}),
              ...(req.category !== undefined ? { category: req.category } : {}),
              ...(req.target !== undefined ? { target: req.target } : {}),
            };
            suspensionFields = {
              suspensionKind: 'handoff',
              reason: handoffRequest.reason,
              interactionId,
              handoff: { interactionId, createdAt: waitingSince, request: handoffRequest },
              ...(activeElapsedMs !== undefined ? { activeElapsedMs } : {}),
            };
          } else if (explicitSuspension === 'paused') {
            suspensionFields = {
              suspensionKind: 'paused',
              ...(record.pauseSuspension?.reason !== undefined ? { reason: record.pauseSuspension.reason } : {}),
              ...(activeElapsedMs !== undefined ? { activeElapsedMs } : {}),
            };
          } else {
            suspensionFields = {
              ...(state.reason !== undefined ? { reason: state.reason } : {}),
              ...(state.detail !== undefined ? { detail: state.detail } : {}),
            };
          }
          waiters.set(key, { state: { requiredTokens: state.requiredTokens,
            ...(state.checkpoint ? { checkpoint: state.checkpoint } : {}),
            availableTokens: state.availableTokens, waitingSince,
            ...suspensionFields,
            ...(childAgentId === undefined ? {} : { agentId: childAgentId, turnId: meta?.turnId }) }, resume });
          record.resumeContextCapacity = () => { for (const waiter of [...waiters.values()]) waiter.resume(); };
          projectWaiters();
          abortSignal?.addEventListener('abort', abort, { once: true });
          try {
            input.onContextRecoveryPrepared?.();
            if (childAgentId === undefined) onPhase('recovering');
            input.onContextRecoveryChanged();
          } catch (error) {
            cleanup(); reject(error); return;
          }
          if (record.phase === 'unknown' || actorDurabilityFenced()) {
            cleanup(); reject(new Error('Cannot persist context recovery state.')); return;
          }
          if (childAgentId === undefined && state.checkpoint) record.generationSuspensionPrepared?.();
          if (abortSignal?.aborted || record.stop !== undefined) abort();
        });
      } finally {
        if (!record.generationSuspended) {
          if (childAgentId === undefined) {
            delete record.pauseSuspension;
            delete record.pendingHandoffRequest;
            if (explicitSuspension !== undefined && !abortSignal?.aborted && record.stop === undefined) {
              record.timeLimitControl?.resume();
            }
          }
          projectWaiters();
          if (childAgentId === undefined && !abortSignal?.aborted && record.stop === undefined && record.phase === 'recovering') onPhase('running');
          input.onContextRecoveryChanged();
        }
      }
      return selection();
    },
    onProviderRecovery(event, meta) {
      if (actorDurabilityFenced()) return;
      input.display.onProviderRecovery?.(event, meta);
      if (event.recoveryAction !== 'manual_continue') onPhase("recovering");
      emit("provider.recovery", { event, meta }, meta);
      externalCallbacks()?.onProviderRecovery?.(event, meta);
    },
    onEffectiveConfig(config) {
      if (actorDurabilityFenced() || isTerminalRunPhase(record.phase)) return;
      const snapshot = parseEffectiveTaskConfig(config);
      const changed = JSON.stringify(record.effectiveConfig) !== JSON.stringify(snapshot);
      record.effectiveConfig = snapshot;
      record.workMode = migrateLegacyWorkMode(config.workMode).workMode;
      if (changed) input.onEffectiveConfigChanged();
      emit("config.effective", config, config);
      externalCallbacks()?.onEffectiveConfig?.(config);
    },
    onWorkflowProcessEvent(event) {
      input.display.onWorkflowProcessEvent?.(event);
      const mapped = workflowEventType(event);
      emit(mapped, event, {
        sessionId: event.snapshot.hostMetadata?.sessionId ?? record.sessionId,
      });
      externalCallbacks()?.onWorkflowProcessEvent?.(event);
    },
    onWorkflowAgentDigest(event) {
      input.display.onWorkflowAgentDigest?.(event);
      externalCallbacks()?.onWorkflowAgentDigest?.(event);
    },
    onScoutSuspiciousCompletion(payload) {
      externalCallbacks()?.onScoutSuspiciousCompletion?.(payload);
    },
    hasPendingInputs() {
      return externalCallbacks()?.hasPendingInputs?.() ?? false;
    },
    ...(original?.exitPlanMode === undefined && !enableSharedInteractions
      ? {}
      : {
          exitPlanMode: async (plan: string): Promise<boolean | "not-in-plan-mode"> => {
            if (actorDurabilityFenced() || record.stop !== undefined || record.abortController?.signal.aborted) return false;
            if (!enableSharedInteractions) return original!.exitPlanMode!(plan);
            if (record.permissionMode !== 'plan') return 'not-in-plan-mode';
            if (asksNobody()) return false;
            const previousPhase = record.phase;
            if (record.phase === 'running') onPhase('waiting_permission');
            const pending = permissions.trackAndWait({ sessionId: record.sessionId, runId: record.runId,
              ...(record.turnId !== undefined ? { turnId: record.turnId } : {}),
              toolName: 'exit_plan_mode', plan: redactScopedProviderCredential(plan),
            });
            try {
              const decision = await pending.response;
              return decision.type === 'allow_once' && await input.onPlanApproved();
            } finally {
              if (record.phase === 'waiting_permission') onPhase(previousPhase);
            }
          },
        }),
    onComplete(meta) {
      if (actorDurabilityFenced()) return;
      record.interruptInputOpen = false;
      emit("run.progress", { kind: "complete", meta }, meta);
      externalCallbacks()?.onComplete?.(meta);
    },
    onError(error, meta) {
      if (actorDurabilityFenced()) return;
      record.interruptInputOpen = false;
      const trustedManagedAbort =
        record.mode === "managed_task"
        && record.stop !== undefined
        && record.abortController?.signal.aborted === true
        && error.name === "AbortError";
      emit(
        "runtime.warning",
        {
          source: "coding",
          severity: "error",
          message: trustedManagedAbort
            ? "Managed provider observed Runtime Stop."
            : captureRuntimeFailureDetail(error, record).safeMessage,
        },
        meta,
      );
      externalCallbacks()?.onError?.(error, meta);
    },
    onManagedTaskStatus(status) {
      if (actorDurabilityFenced()) return;
      input.display.onManagedTaskStatus?.(status);
      const phase = status.phase;
      if (record.mode === "managed_task" && phase === "completed") {
        record.interruptInputOpen = false;
        onPhase("running");
        onStage("finalizing", 0);
      } else if (record.mode === "managed_task" && phase !== "completed") {
        onPhase("running");
        onStage(phase ?? "executing", status.phase === "verifying" ? 0 : undefined);
      }
      emit("run.progress", { kind: "managed_task_status", status }, status);
      externalCallbacks()?.onManagedTaskStatus?.(status);
    },
    ...hooks,
  };
  return { events, authorizeForcedPermission };
}
