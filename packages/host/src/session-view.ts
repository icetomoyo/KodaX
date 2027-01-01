import { createHash, randomUUID } from 'node:crypto';
import { countTokens, emitKodaXDiagnostic, getSessionLineagePath } from '@kodax-ai/agent';
import { redactScopedProviderCredentialContent } from '@kodax-ai/llm';
import { projectVisualInputContent } from '@kodax-ai/agent/media';
import type { KodaXMessage, KodaXSessionUiHistoryItem, KodaXSessionData } from '@kodax-ai/agent';
import { createOutputSegmentProjection, reduceOutputSegmentProjection, effectiveOutputSegmentText, resolveToolOutputDir } from '@kodax-ai/coding';
import type { KodaXEvents, KodaXOutputSegmentProjection, KodaXActivityEventMeta, KodaXShellSandboxObservation } from '@kodax-ai/coding';
import type { CreatableHistoryItem } from './headless.js';
import { buildManagedLiveEventDrafts, restoreHistoryItemsFromSession,
  childActivityId, childActivityLabel, childActivitySource, truncateChildActivityDetail, suppressesChurnOverToolAction,
  toolActivityDetail, formatManagedTaskBreadcrumb, formatWorkflowAgentDigest, inferWorkflowLocaleFromParts } from './headless.js';
import type {
  ClientObservation,
  ClientObserveOptions,
  ClientObservationStatus,
  ClientContextBudget,
  ClientSessionView,
  ClientSessionActivity,
  ClientViewItem,
  ClientItemReadOptions,
  ClientItemContent,
} from '@kodax-ai/coding/client-contract';
import { createSessionNoticeEvents } from './session-view-notices.js';
import {
  canonicalTools, canonicalToolKey, toolResultAttachments, toolResultFileChange, toolResultOutputPath, withoutInternalToolRecords,
} from './client-canonical-tools.js';
import { readItemImage } from './session-view-image.js';
import { readSavedToolOutput, type SavedToolOutputBoundary } from './tool-output-reader.js';

export const SESSION_VIEW_ITEM_LIMIT = 150;
/** Each checkpoint reads the whole Session before saving its display history, so a busy Run saves at most this often. */
const CHECKPOINT_SPACING_MS = 500;

/**
 * A text longer than this is shown as its end. With the input cap it keeps the
 * fullest view inside one frame even when every unit of text is escaped in JSON.
 */
export const ITEM_TEXT_UNITS = 6144;
/**
 * A cut text starts on a multiple of this. While the text grows its start
 * moves seldom, so what it gains in between reaches a client as an append.
 */
export const ITEM_TEXT_STEP = ITEM_TEXT_UNITS / 2;
/** A tool input longer than this is shown as its start. */
export const ITEM_INPUT_UNITS = 2048;

/** Run phases in which a Run may still add to what the view shows. */
export const STREAMING_RUN_PHASES: ReadonlySet<string> = new Set(['queued', 'running', 'recovering', 'waiting_agent', 'waiting_permission', 'waiting_user_input']);

/** `bounds: 'item'` asks for views of the `ItemBoundedSessionView` kind. */
export interface SessionViewObserveOptions extends ClientObserveOptions {
  readonly bounds?: 'item';
}

/**
 * A view whose items are each bounded on their own: how an item reads depends
 * on that item alone, so one that did not change is the same in the next view.
 * `epoch` changes when the items were rebuilt, so that nothing kept from an
 * earlier view is known to still be part of the conversation.
 */
export type ItemBoundedSessionView = ClientSessionView & { readonly epoch: string };

/** Host-internal view item carrying causal output anchors stripped before wire delivery. */
export type SessionViewItem = ClientViewItem & {
  readonly beforeOutputId?: string;
  readonly afterOutputId?: string;
};

interface ObservedSession {
  committedOutputIds: ReadonlySet<string>;
  view?: ClientSessionView;
  /** Every item of `view` before bounding. */
  viewItems?: readonly SessionViewItem[];
  epoch: string;
  loading?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  dirty: boolean;
  historyDirty: boolean;
  generation: number;
  readonly listeners: Map<(view: ClientSessionView) => void, (status: ClientObservationStatus) => void>;
  items: SessionViewItem[];
  readonly segments: Map<string, KodaXOutputSegmentProjection>;
  history: readonly SessionViewItem[];
  readonly runIds: Set<string>;
  /** Live Runs' failure writers; the terminal event settles each exactly once. */
  readonly runFailures: Map<string, (text: string) => void>;
  checkpointsRequested: number;
  checkpointsSaved: number;
  lastCheckpointAt?: number;
  /** Each flush waits only for checkpoints requested before it. */
  readonly flushWaiters: Set<{ readonly target: number; readonly resolve: () => void }>;
  /** Ends the spacing delay early when a flush starts waiting. */
  wakeCheckpoint?: () => void;
  persisting?: Promise<void>;
  hasPersistFailure: boolean;
  persistFailure?: unknown;
  activity?: ClientSessionActivity;
  activityRunId?: string;
  sandbox?: KodaXShellSandboxObservation;
  toolInputTexts?: Map<string, string>;
  costReport?: NonNullable<KodaXEvents['getCostReport']>;
}

function settleFlushWaiters(state: ObservedSession, all: boolean): void {
  for (const waiter of state.flushWaiters) {
    if (!all && state.checkpointsSaved < waiter.target) continue;
    state.flushWaiters.delete(waiter);
    waiter.resolve();
  }
}

interface SessionViewReadResult extends Omit<ClientSessionView, 'items'> {
  readonly items: readonly SessionViewItem[];
  /** Internal ownership facts, including messages outside the visible window. */
  readonly committedOutputIds?: readonly string[];
  readonly sideReceipts?: readonly ClientViewItem[];
}

/** Generated identities that view consumers join on; display content around them is still redacted. */
const VIEW_IDENTITY_KEYS: ReadonlySet<string> = new Set(['id', 'outputId', 'assistantOutputId', 'sourceRunId', 'sourceTurnId',
  'inputId', 'inputIds', 'afterInputId', 'beforeOutputId', 'afterOutputId', 'callId', 'itemId', 'runId', 'providerRequestId', 'contextId', 'workerId',
  'observationId', 'entryId', 'sourceRevision']);
const redactViewContent = <T>(value: T): T => redactScopedProviderCredentialContent(value, VIEW_IDENTITY_KEYS);

function outputItemId(sessionId: string, outputId: string, kind: string, ordinal = 0): string {
  return `${sessionId}:output:${outputId}:${kind}:${ordinal}`;
}

/**
 * The ids the view gives saved messages, for items read from a history page,
 * so a client can merge the two by id. A page holds whole entries, so counting
 * kinds within the page counts them within each answer. Task results and
 * entries saved without an input or output identity keep the id they came with:
 * the view numbers those across the whole conversation, which a page cannot see.
 */
export function stableHistoryItemIds(sessionId: string, items: readonly ClientViewItem[]): string[] {
  const ordinals = new Map<string, number>();
  return items.map((item) => {
    if (item.taskResult) return item.id;
    if (item.type === 'user' && item.inputId !== undefined) return `${sessionId}:input:${item.inputId}`;
    if (item.tool?.assistantOutputId) return outputItemId(sessionId, item.tool.assistantOutputId, `tool:${item.tool.callId}`);
    if (!item.outputId || (item.type !== 'assistant' && item.type !== 'thinking')) return item.id;
    const key = `${item.outputId}:${item.type}`;
    const ordinal = ordinals.get(key) ?? 0;
    ordinals.set(key, ordinal + 1);
    return outputItemId(sessionId, item.outputId, item.type, ordinal);
  });
}

function revisedTextVersion(previous: ClientViewItem | undefined, text: string): number {
  return (previous?.textRevision ?? 0) + (previous && !text.startsWith(previous.text) ? 1 : 0);
}

/** Canonical ownership is independent of the bounded presentation window. */
export function committedSessionOutputIds(data: KodaXSessionData, conversation: readonly KodaXMessage[] = []): Set<string> {
  const committed = new Set<string>();
  for (const messages of [data.messages, conversation]) {
    for (const message of messages) if (message.outputId) committed.add(message.outputId);
  }
  for (const entry of data.lineage?.entries ?? []) {
    if (entry.type === 'message' && entry.message.outputId) committed.add(entry.message.outputId);
  }
  return committed;
}

/** The current display, coalesced at the REPL's existing 80 ms cadence. */
export class SessionViewOwner {
  private readonly sessions = new Map<string, ObservedSession>();
  private readonly pendingReads = new Set<Promise<unknown>>();
  private readonly pendingObservers = new Map<string, number>();
  private readonly activeDeletions = new Map<string, Promise<void>>();
  private readonly unobservedWaiters = new Map<string, Array<() => void>>();
  private closing = false;
  private closeAttempt?: Promise<void>;
  private readonly itemBounded = new WeakSet<(view: ClientSessionView) => void>();

  constructor(
    private readonly read: (sessionId: string, includeHistory: boolean, previous: ClientSessionView | undefined,
      liveItems: readonly SessionViewItem[]) => Promise<SessionViewReadResult>,
    private readonly save: (sessionId: string, runIds: readonly string[], items: readonly SessionViewItem[]) => Promise<void>,
    private readonly readCommittedItem?: (sessionId: string, itemId: string) => Promise<ClientViewItem | null>,
    private readonly options?: { readonly configHome?: string; readonly enforceSavedOutputBoundary?: boolean },
  ) {}

  savedOutputBoundary(
    sessionId: string,
    sessionHint?: Pick<ClientSessionView['session'], 'workspaceRoot' | 'gitRoot' | 'executionCwd'>,
  ): SavedToolOutputBoundary | undefined {
    const session = sessionHint ?? this.sessions.get(sessionId)?.view?.session;
    const roots = new Set<string>();
    if (this.options?.enforceSavedOutputBoundary || this.options?.configHome !== undefined) {
      roots.add(resolveToolOutputDir(this.options.configHome));
    }
    for (const candidate of [session?.workspaceRoot, session?.gitRoot, session?.executionCwd]) {
      if (candidate && candidate.trim().length > 0) roots.add(candidate);
    }
    return roots.size > 0 ? { allowedRoots: [...roots] } : undefined;
  }

  private assertOpen(): void {
    if (this.closing) throw new Error('Session view owner is closed.');
  }

  private state(sessionId: string): ObservedSession {
    this.assertOpen();
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = { epoch: randomUUID(), committedOutputIds: new Set(), dirty: true, historyDirty: true, generation: 0, listeners: new Map(), items: [], history: [], segments: new Map(), runIds: new Set(), runFailures: new Map(), checkpointsRequested: 0, checkpointsSaved: 0, flushWaiters: new Set(), hasPersistFailure: false };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  events(sessionId: string, runId: string, costReport: NonNullable<KodaXEvents['getCostReport']> = { current: null }, inputSource?: () => string | undefined): KodaXEvents {
    const state = this.state(sessionId);
    state.costReport = costReport;
    state.runIds.add(runId);
    state.activityRunId = runId;
    let segmentInputId: string | undefined;
    let outputId: string | undefined;
    const emittedOutputIds = new Set<string>();
    const replacedRevisions = new Map<string, number>();
    const toolItemId = (callId: string): string => outputId
      ? outputItemId(sessionId, outputId, `tool:${callId}`) : `${runId}:tool:${callId}`;
    const toolInputTexts = new Map<string, string>();
    state.toolInputTexts = toolInputTexts;
    const startedTools = new Set<string>();
    let streamEnded = false;
    const isPrimary = (meta?: KodaXActivityEventMeta) =>
      meta?.contextKind !== 'child' && !meta?.childAgentId
      && !meta?.workflowCorrelation?.workflowRunId && !meta?.workflowCorrelation?.childAgentId;
    const upsert = (item: SessionViewItem, source?: { inputId: string | undefined }, revisesText = false): void => {
      if (item.outputId && state.committedOutputIds.has(item.outputId)) return;
      // Capture safe display facts while the exact credential scope is active;
      // the later coalesced view/checkpoint runs after that scope may expire.
      const index = state.items.findIndex((current) => current.id === item.id);
      const existing = index >= 0 ? state.items[index]! : undefined;
      const afterInputId = existing ? existing.afterInputId : source ? source.inputId : inputSource?.();
      let outputAnchors: { beforeOutputId?: string; afterOutputId?: string } = {};
      if (existing) {
        outputAnchors = {
          ...(existing.beforeOutputId ? { beforeOutputId: existing.beforeOutputId } : {}),
          ...(existing.afterOutputId ? { afterOutputId: existing.afterOutputId } : {}),
        };
      } else if (item.outputId === undefined && item.type !== 'tool' && outputId !== undefined && segmentInputId === afterInputId) {
        if (emittedOutputIds.has(outputId) || state.committedOutputIds.has(outputId)) {
          outputAnchors = { afterOutputId: item.afterOutputId ?? outputId };
        } else {
          outputAnchors = { beforeOutputId: item.beforeOutputId ?? outputId };
        }
      }
      const initialRevision = !existing && item.outputId !== undefined ? replacedRevisions.get(item.id) : undefined;
      item = redactViewContent({
        sourceRunId: runId,
        ...item,
        ...(initialRevision !== undefined ? { textRevision: initialRevision } : {}),
        afterInputId,
        ...outputAnchors,
      });
      if (index < 0) state.items.push(item);
      else state.items[index] = { ...item,
        ...(item.outputId ? { textRevision: revisesText ? revisedTextVersion(existing, item.text)
          : existing!.textRevision ?? 0 } : {}),
        timestamp: existing!.timestamp };
      this.changed(sessionId);
    };
    // The thinking item still receiving text; the next answer text, tool call
    // or stream end records when it stopped.
    let openThinkingId: string | undefined;
    const endThinking = (): void => {
      const item = openThinkingId === undefined ? undefined : state.items.find(candidate => candidate.id === openThinkingId);
      openThinkingId = undefined;
      if (item) upsert({ ...item, endedAt: Date.now() });
    };
    const delta = (kind: 'assistant' | 'thinking', text: string, meta?: KodaXActivityEventMeta): void => {
      if (!isPrimary(meta)) { childActivity(kind, text, meta); return; }
      if (outputId && state.committedOutputIds.has(outputId)) return;
      if (!meta?.providerRequestId) return;
      const current = state.segments.get(runId) ?? createOutputSegmentProjection();
      const reduced = reduceOutputSegmentProjection(current, { type: `${kind}.delta`, providerRequestId: meta.providerRequestId, text });
      if (!reduced.accepted || !reduced.state.active) return;
      state.segments.set(runId, reduced.state);
      if (outputId) emittedOutputIds.add(outputId);
      const id = outputId ? outputItemId(sessionId, outputId, kind) : `${runId}:${meta.providerRequestId}:${kind}`;
      const previous = outputId ? state.items.find(item => item.id === id) : undefined;
      upsert({ id, type: kind, ...(outputId ? { outputId, outputState: 'draft' as const } : {}),
        sourceTurnId: meta?.turnId, text: outputId ? previous ? previous.text + text : effectiveOutputSegmentText(reduced.state, kind)
          : reduced.state.active[kind === 'assistant' ? 'assistantText' : 'thinkingText'], timestamp: Date.now() }, { inputId: segmentInputId });
      if (kind === 'thinking') openThinkingId = id;
      else endThinking();
      if (currentStream(meta)) {
        activity({ state: 'generating', retryAt: undefined, providerRetry: undefined, streaming: kind === 'thinking' ? { kind, providerRequestId: meta.providerRequestId,
          itemId: id, charCount: reduced.state.active.thinkingText.length } : undefined });
      }
    };
    state.runFailures.set(runId, text => {
      upsert({ id: `${runId}:failure`, type: 'error', text, timestamp: Date.now() });
      this.checkpoint(sessionId);
    });
    const notices = createSessionNoticeEvents((notice, meta) => {
        if (!isPrimary(meta)) { childActivity('progress', notice.text, meta); return; }
        upsert({ ...notice, id: `${runId}:${notice.id ?? randomUUID()}`, timestamp: Date.now() });
        this.checkpoint(sessionId);
      });
    const activity = (update: Omit<Partial<ClientSessionActivity>, 'runId'>): void => {
      if (state.activityRunId !== runId) return;
      const retainedTodos = state.activity?.todos;
      const base = state.activity?.runId === runId
        ? state.activity
        : (retainedTodos && retainedTodos.length > 0 ? { todos: retainedTodos } : {});
      state.activity = { ...base, runId, ...redactViewContent(update) };
      this.changed(sessionId);
    };
    const executing = new Map<string, { name: string; startedAt: number }>();
    const publishTools = () => {
      const all = [...executing.values()];
      const leaves = all.filter(tool => tool.name !== 'script_exec');
      const active = leaves.length ? leaves : all;
      activity({ state: active.length ? 'executing_tools' : 'preparing', streaming: undefined, retryAt: undefined, providerRetry: undefined,
        toolNames: active.length ? [...new Set(active.map(tool => tool.name))] : undefined,
        parallelCount: active.length || undefined, startedAt: active[0]?.startedAt });
    };
    const childActivity = createChildActivityUpdater(activity);
    const currentStream = (meta?: KodaXActivityEventMeta): boolean => !streamEnded && isPrimary(meta)
      && state.activityRunId === runId && meta?.providerRequestId !== undefined
      && !state.view?.runs.some(run => run.runId === runId && !STREAMING_RUN_PHASES.has(run.phase))
      && state.segments.get(runId)?.active?.providerRequestId === meta.providerRequestId;
    const currentReasoningRequest = (meta: KodaXActivityEventMeta): boolean => isPrimary(meta)
      && state.runIds.has(runId)
      && (meta.providerRequestId === undefined || state.segments.get(runId)?.active?.providerRequestId === meta.providerRequestId);
    return {
      getCostReport: costReport,
      ...notices,
      ...sessionActivityEvents(activity, notices),
      onProviderRecovery(event, meta) {
        notices.onProviderRecovery?.(event, meta);
        if (!isPrimary(meta)) return;
        if (event.recoveryAction === 'manual_continue') {
          activity({ retryAt: undefined, providerRetry: undefined });
          return;
        }
        const { attempt, maxAttempts, delayMs, errorClass, httpStatus, serverRetryAfterMs: retryAfterMs } = event;
        activity({
          state: 'waiting_model',
          streaming: undefined,
          retryAt: Date.now() + delayMs,
          providerRetry: {
            attempt,
            maxAttempts,
            delayMs,
            errorClass,
            ...(httpStatus !== undefined ? { httpStatus } : {}),
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        });
      },
      onRetry(reason, attempt, max, meta) {
        notices.onRetry?.(reason, attempt, max, meta);
        if (isPrimary(meta)) activity({ state: 'waiting_model', streaming: undefined });
      },
      onProviderRateLimit(attempt, max, delay, meta) {
        notices.onProviderRateLimit?.(attempt, max, delay, meta);
        if (isPrimary(meta)) activity({ state: 'waiting_model', streaming: undefined, retryAt: Date.now() + delay });
      },
      onRetryAfter(payload, meta) {
        notices.onRetryAfter?.(payload, meta);
        if (isPrimary(meta)) activity({ state: 'waiting_model', streaming: undefined, retryAt: Date.now() + payload.waitMs });
      },
      // Sandbox health outlives one Run; repeated observations stay silent.
      onToolSandboxObservation: ({ observation }) => {
        if (observation.state === 'not_selected') return;
        if (JSON.stringify(state.sandbox) === JSON.stringify(observation)) return;
        state.sandbox = observation;
        this.changed(sessionId);
      },
      onOutputNotice: (notice, meta) => {
        if (!isPrimary(meta) || (meta && currentReasoningRequest(meta))) notices.onOutputNotice?.(notice, meta);
      },
      onReasoningEffortRejected: event => {
        if (currentReasoningRequest(event)) notices.onReasoningEffortRejected?.(event);
      },
      onReasoningResolved: event => {
        if (!currentReasoningRequest(event)) return;
        const { providerRequestId, provider, model, requestedEffort, sentEffort, verified, fallbacks } = event;
        activity({ reasoning: { providerRequestId, provider, model, requestedEffort, sentEffort, verified, fallbacks } });
        notices.onReasoningResolved?.(event);
      },
      onOutputSegmentStart: (segment, meta) => {
        if (!isPrimary(meta) || state.activityRunId !== runId) return;
        const startsOutput = outputId !== segment.outputId;
        const current = startsOutput ? createOutputSegmentProjection()
          : state.segments.get(runId) ?? createOutputSegmentProjection();
        outputId = segment.outputId;
        if (current.active?.providerRequestId !== segment.providerRequestId) {
          toolInputTexts.clear(); startedTools.clear(); streamEnded = false;
          if (startsOutput || !outputId) segmentInputId = inputSource?.();
          activity({ state: 'waiting_model', retryAt: undefined, providerRetry: undefined, streaming: undefined, reasoning: undefined });
        }
        if (startsOutput && outputId) {
          // Any same-turn UI-only notices already buffered before this output
          // started (e.g. auto-compact, repo-intel trace) precede this output.
          for (let index = 0; index < state.items.length; index += 1) {
            const existing = state.items[index]!;
            if (existing.outputId !== undefined || existing.type === 'tool' || existing.beforeOutputId !== undefined) continue;
            if (existing.afterInputId !== segmentInputId) continue;
            state.items[index] = { ...existing, beforeOutputId: outputId };
          }
        }
        if (!outputId && segment.mode === 'replace' && current.active?.responseId === segment.responseId
          && current.active.providerRequestId !== segment.providerRequestId) {
          const replaced = `${runId}:${current.active.providerRequestId}:`;
          const retain = (item: ClientViewItem) => item.id !== `${replaced}assistant` && item.id !== `${replaced}thinking`;
          state.items = state.items.filter(retain);
          state.history = state.history.filter(retain);
          state.generation += 1;
          state.historyDirty = true;
          this.checkpoint(sessionId);
        }
        const nextProjection = reduceOutputSegmentProjection(current, { type: 'segment.started', ...segment }).state;
        state.segments.set(runId, nextProjection);
        if (outputId && segment.mode === 'replace') {
          const hasRetainedOutput = effectiveOutputSegmentText(nextProjection, 'assistant').length > 0
            || effectiveOutputSegmentText(nextProjection, 'thinking').length > 0
            || state.items.some(candidate => candidate.tool?.assistantOutputId === outputId);
          if (!hasRetainedOutput) {
            // A full replace wipes the failed attempt's partial drafts so
            // recovery notices emitted after that attempt stay ahead of the
            // replacement output, while preserving textRevision monotonicity.
            const wipedIds = new Set<string>();
            for (const kind of ['assistant', 'thinking'] as const) {
              const id = outputItemId(sessionId, outputId, kind);
              wipedIds.add(id);
              const previous = state.items.find(candidate => candidate.id === id)
                ?? state.history.find(candidate => candidate.id === id);
              if (previous) {
                replacedRevisions.set(id, (previous.textRevision ?? replacedRevisions.get(id) ?? 0) + 1);
              }
            }
            emittedOutputIds.delete(outputId);
            const hadWipedHistory = state.history.some(candidate => wipedIds.has(candidate.id));
            state.items = state.items
              .filter(candidate => !wipedIds.has(candidate.id))
              .map(candidate => {
                if (candidate.outputId === undefined && candidate.type !== 'tool' && candidate.afterOutputId === outputId) {
                  const { afterOutputId: _after, ...rest } = candidate;
                  return { ...rest, beforeOutputId: outputId };
                }
                return candidate;
              });
            if (hadWipedHistory) {
              state.history = state.history.filter(candidate => !wipedIds.has(candidate.id));
              state.generation += 1;
              state.historyDirty = true;
            }
          } else {
            for (const kind of ['assistant', 'thinking'] as const) {
              const item = state.items.find(candidate => candidate.id === outputItemId(sessionId, outputId!, kind));
              if (item) upsert({ ...item, text: effectiveOutputSegmentText(nextProjection, kind) }, undefined, true);
            }
          }
          this.checkpoint(sessionId);
        }
        this.changed(sessionId);
      },
      onTextDelta: (text, meta) => delta('assistant', text, meta),
      onThinkingDelta: (text, meta) => delta('thinking', text, meta),
      onToolInputDelta: (toolName, partialJson, meta) => {
        if (!currentStream(meta) || !meta?.providerRequestId || (meta.toolId && startedTools.has(meta.toolId))) return;
        const text = meta.toolId ? (toolInputTexts.get(meta.toolId) ?? '') + partialJson : undefined;
        if (meta.toolId && text !== undefined) toolInputTexts.set(meta.toolId, text);
        endThinking();
        activity({ state: 'tool_input', retryAt: undefined, providerRetry: undefined, streaming: { kind: 'tool-input', providerRequestId: meta.providerRequestId, toolName,
          ...(meta.toolId ? { callId: meta.toolId, charCount: text?.length } : {}) } });
      },
      onThinkingEnd: (text, meta) => {
        if (!isPrimary(meta)) return;
        const current = state.segments.get(runId);
        if (!current?.active || (meta?.providerRequestId && current.active.providerRequestId !== meta.providerRequestId)) return;
        // Identified output is built from its deltas; an end notification may
        // describe only the final thinking block of a multi-block message.
        if (outputId) {
          endThinking();
          if (currentStream(meta)) activity({ streaming: undefined });
          return;
        }
        openThinkingId = undefined;
        state.segments.set(runId, { ...current, active: { ...current.active, thinkingText: text } });
        upsert({ id: `${runId}:${current.active.providerRequestId}:thinking`, type: 'thinking', text, timestamp: Date.now(),
          endedAt: Date.now() }, { inputId: segmentInputId });
        if (currentStream(meta) && state.activity?.streaming?.kind === 'thinking') activity({ streaming: undefined });
      },
      onStreamEnd: meta => {
        if (!currentStream(meta)) return;
        streamEnded = true;
        endThinking();
        toolInputTexts.clear(); startedTools.clear();
        activity({ state: 'preparing', streaming: undefined, retryAt: undefined, providerRetry: undefined });
        this.checkpoint(sessionId);
      },
      onToolUseStart: (tool, meta) => {
        if (!isPrimary(meta)) { childActivity('tool', toolActivityDetail(tool.name, tool.input), meta); return; }
        endThinking();
        if (state.activityRunId === runId && (currentStream(meta)
          || (meta?.providerRequestId === undefined && state.activity?.streaming?.kind === 'tool-input'
            && state.activity.streaming.callId === tool.id))) {
          startedTools.add(tool.id);
          toolInputTexts.delete(tool.id);
          activity({ streaming: undefined });
        }
        const timestamp = Date.now();
        if (outputId) emittedOutputIds.add(outputId);
        upsert({ id: toolItemId(tool.id), type: 'tool', text: '', timestamp, sourceTurnId: meta?.turnId,
          tool: { assistantOutputId: outputId, callId: tool.id, name: tool.name, status: 'running', startedAt: timestamp,
            ...(tool.input ? { inputText: JSON.stringify(tool.input) } : {}) } });
      },
      onToolExecutionEnd: (tool, meta) => {
        if (isPrimary(meta) && executing.delete(tool.id)) publishTools();
      },
      onToolExecutionStart: (tool, meta) => {
        if (!isPrimary(meta)) return;
        executing.set(tool.id, { name: tool.name, startedAt: Date.now() });
        publishTools();
        const item = state.items.find(item => item.id === toolItemId(tool.id));
        if (item?.tool) upsert({ ...item, sourceTurnId: meta?.turnId ?? item.sourceTurnId,
          tool: { ...item.tool, executionBegan: true } });
        this.checkpoint(sessionId);
      },
      onToolProgress: (update, meta) => {
        if (!isPrimary(meta)) { childActivity('progress', update.message, meta); return; }
        const item = state.items.find((item) => item.id === toolItemId(update.id));
        if (item?.tool?.status === 'running') {
          const progressValue = typeof update.progress === 'number' && Number.isFinite(update.progress)
            ? update.progress : undefined;
          const progressTotal = progressValue !== undefined && typeof update.total === 'number'
            && Number.isFinite(update.total) && update.total > 0 ? update.total : undefined;
          upsert({ ...item, tool: { ...item.tool, progress: update.message, progressValue, progressTotal } });
        }
      },
      onToolResult: (result, meta) => {
        if (!isPrimary(meta)) { childActivity('tool', `${result.name} completed`, meta); return; }
        if (executing.delete(result.id)) publishTools();
        const previous = state.items.find((item) => item.id === toolItemId(result.id));
        // Status comes from the executor's structured toolResult. Unknown or
        // synthetic-interrupted outcomes take precedence over cancelled (matching
        // client-canonical-tools.ts). Text-prefix checks only interpret legacy
        // history saved without structured cancellation metadata.
        const trimmedContent = typeof result.content === 'string' ? result.content.trimStart() : '';
        const metadata = result.toolResult?.metadata;
        const status =
          metadata?.outcomeUnknown === true
          || metadata?.syntheticInterrupted === true
          || metadata?.cleanupUnverified === true
            ? 'error'
            : metadata?.cancelled === true
              ? 'cancelled'
              : metadata?.cancelled === undefined
                && result.toolResult?.is_error !== false
                && (trimmedContent.startsWith('[Cancelled]') || trimmedContent.startsWith('[Blocked]'))
                ? 'cancelled'
                : result.toolResult
                  ? (result.toolResult.is_error === true ? 'error' : 'success')
                  : /^\[(?:Tool Error|Error)\]/.test(trimmedContent)
                    ? 'error'
                    : 'success';
        upsert({ id: toolItemId(result.id), type: 'tool', text: result.content, timestamp: Date.now(),
          ...(result.toolResult ? { attachments: toolResultAttachments(result.toolResult.content) } : {}),
          sourceTurnId: meta?.turnId ?? previous?.sourceTurnId, tool: { ...previous?.tool, resultRecorded: true, callId: result.id, name: result.name, status, endedAt: Date.now(),
            progress: undefined, progressValue: undefined, progressTotal: undefined,
            outputPath: toolResultOutputPath(result.toolResult), fileChange: toolResultFileChange(result.toolResult) } });
        this.checkpoint(sessionId);
      },
      onManagedTaskStatus: (status) => {
        activity({ managedTask: { phase: status.phase, workerId: status.activeWorkerId, workerTitle: status.activeWorkerTitle,
          harnessProfile: status.harnessProfile, globalWorkBudget: status.globalWorkBudget,
          budgetUsage: status.budgetUsage, budgetApprovalRequired: status.budgetApprovalRequired,
          breadcrumb: formatManagedTaskBreadcrumb(status), expandedBreadcrumb: formatManagedTaskBreadcrumb(status, { expanded: true }),
          round: status.currentRound, maximumRounds: status.maxRounds,
          fanoutCount: status.childFanoutCount,
          childFanoutClass: status.childFanoutClass } });
        for (const draft of buildManagedLiveEventDrafts(status)) {
          // Temporary managed progress belongs to activity, as in the original
          // REPL. Only explicit retained events belong to conversation history.
          if (!draft.persistToHistory) continue;
          const item = draft.item;
          if (item.type === 'tool_group') continue;
          const id = `${runId}:${item.id}`;
          upsert({ id, type: item.type, text: item.text, timestamp: item.timestamp,
            ...('icon' in item ? { icon: item.icon } : {}), ...('compactText' in item ? { compactText: item.compactText } : {}) });
        }
        this.changed(sessionId);
        this.checkpoint(sessionId);
      },
      onChildActivityEnd: (meta) => { childActivity('stream', '', meta, true); },
      onWorkflowProcessEvent: (event) => activity({ workflow: event.snapshot }),
      onWorkflowAgentDigest: ({ event, runId: workflowRunId }) => {
        const text = formatWorkflowAgentDigest(event,
          inferWorkflowLocaleFromParts(typeof event.data?.summary === 'string' ? event.data.summary : undefined,
            typeof event.data?.name === 'string' ? event.data.name : undefined), workflowRunId);
        if (!text) return;
        upsert({ id: `${runId}:workflow:${workflowRunId}:digest:${event.seq}`, type: 'assistant', text, timestamp: Date.now() });
        this.checkpoint(sessionId);
      },
      onRepoIntelligenceTrace: event => {
        if (state.activityRunId !== runId) return;
        const text = `[RepoIntel] ${event.summary}`;
        if (!isPrimary(event)) { childActivity('progress', text, event); return; }
        upsert({ id: `${runId}:repo-intel:${randomUUID()}`, type: 'info', text, timestamp: Date.now() });
        this.checkpoint(sessionId);
      },
    };
  }

  /**
   * Retains a failed Run's credential-safe failure after its input; any terminal
   * Run releases its writer. No tool of the ended Run can still be running or
   * waiting for approval, so its unfinished items become cancelled.
   */
  settleRun(sessionId: string, runId: string, failure?: string): void {
    const state = this.sessions.get(sessionId);
    const write = state?.runFailures.get(runId);
    state?.runFailures.delete(runId);
    if (failure !== undefined) write?.(failure);
    if (!state) return;
    const endedAt = Date.now();
    let settled = false;
    state.items.forEach((item, index) => {
      if (item.sourceRunId !== runId || (item.tool?.status !== 'running' && item.tool?.status !== 'awaiting_approval')) return;
      state.items[index] = { ...item, tool: { ...item.tool, status: item.tool.executionBegan === true ? 'error' : 'cancelled', endedAt,
        progress: undefined, progressValue: undefined, progressTotal: undefined } };
      settled = true;
    });
    if (settled) this.changed(sessionId);
  }

  checkpoint(sessionId: string): void {
    if (this.closing) return;
    const state = this.sessions.get(sessionId);
    if (!state || state.runIds.size === 0) return;
    state.checkpointsRequested += 1;
    if (state.persisting) return;
    state.persisting = this.persistCheckpoints(sessionId, state);
    void state.persisting.catch((error: unknown) => {
      emitKodaXDiagnostic({ source: 'session.view', level: 'error', message: 'Unable to persist Session display history.', detail: error });
    });
  }

  changed(sessionId: string, historyChanged = false): void {
    if (this.closing) return;
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.dirty = true;
    state.historyDirty ||= historyChanged;
    if (state.timer || state.loading || state.listeners.size === 0) return;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      void this.refresh(sessionId, state).catch((error: unknown) => {
        emitKodaXDiagnostic({ source: 'session.view', level: 'error', message: 'Unable to refresh the current Session view.', detail: error });
      });
    }, 80);
    state.timer.unref();
  }

  configurationChanged(): void {
    for (const sessionId of this.sessions.keys()) this.changed(sessionId);
  }

  /** Branch changes discard the old live projection, retaining observers. */
  resetHistory(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    state.generation += 1;
    state.items = [];
    state.history = [];
    state.segments.clear();
    state.committedOutputIds = new Set();
    state.runIds.clear();
    state.activity = undefined;
    state.activityRunId = undefined;
    state.costReport = undefined;
    state.view = undefined;
    state.viewItems = undefined;
    state.epoch = randomUUID();
    this.changed(sessionId, true);
  }

  async observe(sessionId: string, listener: (view: ClientSessionView) => void, options: SessionViewObserveOptions = {}): Promise<ClientObservation> {
    const activeDeletion = this.activeDeletions.get(sessionId);
    if (activeDeletion !== undefined) await activeDeletion;
    this.pendingObservers.set(sessionId, (this.pendingObservers.get(sessionId) ?? 0) + 1);
    try {
      const state = this.state(sessionId);
      await this.refresh(sessionId, state);
      this.assertOpen();
      if (!state.view) throw new Error('Session view was not available.');
      if (options.bounds === 'item') this.itemBounded.add(listener);
      // No await separates registering from capturing the latest state.
      listener(structuredClone(this.itemBounded.has(listener) ? itemBoundedView(state) : state.view));
      this.assertOpen();
      let lastState: ClientObservationStatus['state'] | undefined;
      const report = (status: ClientObservationStatus): void => {
        if (lastState === status.state) return;
        lastState = status.state;
        try { options.onStatus?.(status); }
        catch (error: unknown) {
          emitKodaXDiagnostic({ source: 'session.view', level: 'warn', message: 'Session observation status listener failed.', detail: error });
        }
      };
      state.listeners.set(listener, report);
      report({ state: 'live' });
      if (state.dirty) this.changed(sessionId);
      return { close: () => {
        if (!state.listeners.delete(listener)) return;
        report({ state: 'closed', reason: 'client' });
        if (!this.isObserved(sessionId)) this.notifyUnobserved(sessionId);
      } };
    } finally {
      const next = (this.pendingObservers.get(sessionId) ?? 1) - 1;
      if (next <= 0) this.pendingObservers.delete(sessionId);
      else this.pendingObservers.set(sessionId, next);
      if (!this.isObserved(sessionId)) this.notifyUnobserved(sessionId);
    }
  }

  /** Serializes late observe() attempts against an irreversible Session delete commit. */
  async withDeletionFence<T>(sessionId: string, action: () => Promise<T>): Promise<T> {
    let done: () => void = () => undefined;
    const fence = new Promise<void>((resolve) => { done = resolve; });
    this.activeDeletions.set(sessionId, fence);
    try {
      return await action();
    } finally {
      if (this.activeDeletions.get(sessionId) === fence) this.activeDeletions.delete(sessionId);
      done();
    }
  }

  isObserved(sessionId: string): boolean {
    return (this.sessions.get(sessionId)?.listeners.size ?? 0) > 0
      || (this.pendingObservers.get(sessionId) ?? 0) > 0;
  }

  /** Resolves once no client observes the Session, at once when none does. */
  unobserved(sessionId: string): Promise<void> {
    if (!this.isObserved(sessionId)) return Promise.resolve();
    return new Promise((resolve) => {
      const waiters = this.unobservedWaiters.get(sessionId) ?? [];
      waiters.push(resolve);
      this.unobservedWaiters.set(sessionId, waiters);
    });
  }

  private notifyUnobserved(sessionId: string): void {
    const waiters = this.unobservedWaiters.get(sessionId);
    this.unobservedWaiters.delete(sessionId);
    for (const resolve of waiters ?? []) resolve();
  }

  async readItem(sessionId: string, itemId: string, options: ClientItemReadOptions = {}): Promise<ClientItemContent | null> {
    this.assertOpen();
    const reading = (async (): Promise<ClientItemContent | null> => {
      const offset = options.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Item offset must be a non-negative integer.');
      const state = this.state(sessionId);
      if (!state.view || state.historyDirty) await this.refresh(sessionId, state);
      this.assertOpen();
      const item = state.history.find((item) => item.id === itemId && item.outputState === 'committed')
        ?? state.items.find((item) => item.id === itemId) ?? state.history.find((item) => item.id === itemId)
        ?? await this.readCommittedItem?.(sessionId, itemId);
      if (!item) return null;
      if (options.part === 'attachment') return { id: item.id, text: '', offset: 0, totalLength: 0,
        image: await readItemImage(item, options) };
      if (options.part === 'original' && item.tool?.outputPath) {
        return readSavedToolOutput(item.tool.outputPath, item.id, offset, this.savedOutputBoundary(sessionId, state.view?.session));
      }
      const content = options.part === 'input' ? item.tool?.inputText ?? '' : item.text;
      const text = content.slice(offset, offset + 64 * 1024);
      const nextOffset = offset + text.length;
      return { id: item.id, text, offset, totalLength: content.length,
        ...(item.outputState !== undefined ? { outputState: item.outputState } : {}),
        ...(item.textRevision !== undefined ? { textRevision: item.textRevision } : {}),
        ...(nextOffset < content.length ? { nextOffset } : {}) };
    })();
    this.pendingReads.add(reading);
    const retire = () => { this.pendingReads.delete(reading); };
    void reading.then(retire, retire);
    return reading;
  }

  historyItem(sessionId: string, itemId: string): ClientViewItem | undefined {
    this.assertOpen();
    return this.sessions.get(sessionId)?.view?.items.find(item => item.id === itemId);
  }

  /** A shown item, or a committed one no view holds right now, read back from the saved conversation. */
  async committedItem(sessionId: string, itemId: string): Promise<ClientViewItem | undefined> {
    const shown = this.historyItem(sessionId, itemId);
    if (shown || !this.readCommittedItem) return shown;
    const reading = this.readCommittedItem(sessionId, itemId);
    this.pendingReads.add(reading);
    const retire = () => { this.pendingReads.delete(reading); };
    void reading.then(retire, retire);
    return await reading ?? undefined;
  }

  close(): Promise<void> {
    if (this.closeAttempt) return this.closeAttempt;
    this.closing = true;
    for (const state of this.sessions.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = undefined;
    }
    const attempt = (async () => {
      // Read callers retain their errors; their storage effects must finish before close returns.
      await Promise.allSettled([...this.pendingReads]);
      const checkpoints = await Promise.allSettled([...this.sessions.keys()].map(sessionId => this.flush(sessionId)));
      for (const state of this.sessions.values()) {
        state.toolInputTexts?.clear();
        for (const report of state.listeners.values()) report({ state: 'closed', reason: 'unavailable' });
        state.listeners.clear();
      }
      this.sessions.clear();
      const failures = checkpoints.filter(result => result.status === 'rejected').map(result => result.reason as unknown);
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, 'Session display checkpoints failed during close.');
    })();
    this.closeAttempt = attempt;
    const retire = () => { this.closeAttempt = undefined; };
    void attempt.then(retire, retire);
    return attempt;
  }

  /** Waits for checkpoints requested before this call; later Run output does not extend the wait. */
  async flush(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    const target = state.checkpointsRequested;
    if (state.persisting && state.checkpointsSaved < target) {
      await new Promise<void>(resolve => {
        state.flushWaiters.add({ target, resolve });
        state.wakeCheckpoint?.();
      });
    }
    if (state.hasPersistFailure) throw state.persistFailure;
  }

  /** The loop exit and `persisting` reset share one tick, so no checkpoint request is stranded. */
  private async persistCheckpoints(sessionId: string, state: ObservedSession): Promise<void> {
    try {
      while (state.checkpointsSaved < state.checkpointsRequested) {
        await this.spaceCheckpoint(state);
        const through = state.checkpointsRequested;
        await this.save(sessionId, [...state.runIds], state.items);
        state.lastCheckpointAt = Date.now();
        state.checkpointsSaved = through;
        state.hasPersistFailure = false;
        state.persistFailure = undefined;
        settleFlushWaiters(state, false);
      }
    } catch (error: unknown) {
      state.hasPersistFailure = true;
      state.persistFailure = error;
      throw error;
    } finally {
      state.persisting = undefined;
      settleFlushWaiters(state, true);
    }
  }

  private async spaceCheckpoint(state: ObservedSession): Promise<void> {
    const delayMs = (state.lastCheckpointAt ?? -Infinity) + CHECKPOINT_SPACING_MS - Date.now();
    if (delayMs <= 0 || state.flushWaiters.size > 0 || this.closing) return;
    await new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer);
        state.wakeCheckpoint = undefined;
        resolve();
      };
      const timer = setTimeout(wake, delayMs);
      state.wakeCheckpoint = wake;
    });
  }

  release(sessionId: string): void {
    const state = this.sessions.get(sessionId);
    if (state?.timer) clearTimeout(state.timer);
    state?.wakeCheckpoint?.();
    state?.toolInputTexts?.clear();
    if (state) for (const report of state.listeners.values()) report({ state: 'closed', reason: 'unavailable' });
    state?.listeners.clear();
    this.sessions.delete(sessionId);
    this.notifyUnobserved(sessionId);
  }

  private refresh(sessionId: string, state: ObservedSession): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (state.loading) return state.loading;
    state.dirty = false;
    const includeHistory = state.view === undefined || state.historyDirty;
    state.historyDirty = false;
    const generation = state.generation;
    const read = () => this.read(sessionId, includeHistory, state.view, state.items);
    // A replacement checkpoint retires prior output on disk. A fresh history
    // read must wait for that write, just as an invalidated read does below.
    const pendingRead = includeHistory ? this.flush(sessionId).then(read) : read();
    const loading = pendingRead.then((view) => {
      if (this.closing || generation !== state.generation) return;
      if (includeHistory) {
        state.committedOutputIds = new Set(view.committedOutputIds ?? view.items.flatMap(item =>
          item.outputState === 'committed' && item.outputId ? [item.outputId] : []));
        state.history = keepThinkingSpans(view.items, [...state.history, ...state.items]);
        state.items = state.items.filter(item => !item.outputId || !state.committedOutputIds.has(item.outputId));
      }
      const items = mergeSessionViewItems(state.history, state.items);
      const costReport = state.costReport?.current?.();
      if (state.activityRunId && view.runs.some(run => run.runId === state.activityRunId && !STREAMING_RUN_PHASES.has(run.phase))) {
        state.toolInputTexts?.clear();
        if (state.activity) state.activity = { ...state.activity, streaming: undefined, state: undefined,
          retryAt: undefined, providerRetry: undefined, toolNames: undefined, parallelCount: undefined, startedAt: undefined, elapsedMs: undefined };
      }
      const streaming = state.activity?.streaming;
      if (state.activity && streaming?.kind === 'thinking') {
        const segment = state.segments.get(state.activity.runId)?.active;
        if (segment?.providerRequestId === streaming.providerRequestId) {
          // Estimate once per coalesced view, before presentation text is bounded.
          state.activity = { ...state.activity, streaming: { ...streaming,
            estimatedTokenCount: countTokens(segment.thinkingText) } };
        }
      }
      if (state.activity && streaming?.kind === 'tool-input' && streaming.callId) {
        const text = state.toolInputTexts?.get(streaming.callId);
        if (text !== undefined) {
          // Like thinking, estimate once per coalesced view from the complete
          // input received so far, independent of chunk boundaries or billing.
          state.activity = { ...state.activity, streaming: { ...streaming, estimatedTokenCount: countTokens(text) } };
        }
      }
      const { committedOutputIds: _committed, sideReceipts, ...publicView } = view;
      state.viewItems = [...items, ...(sideReceipts ?? []).slice(-8)];
      const current = view.runs.find(run => run.phase === 'running') ?? view.runs.find(run => run.phase === 'queued');
      const activity = current && current.runId !== state.activity?.runId ? { runId: current.runId } : state.activity;
      const startedAt = activity?.startedAt;
      state.view = { ...publicView, ...(activity ? { activity: {
        ...(current?.runId === activity.runId ? { state: current.phase === 'queued' ? 'queued' as const
          : state.activityRunId === current.runId ? 'preparing' as const : 'accepted' as const } : {}),
        ...activity, ...(startedAt !== undefined ? { elapsedMs: Math.max(0, Date.now() - startedAt) } : {}),
        ...(costReport ? { costReport } : {}) } } : {}),
        ...(state.sandbox ? { sandbox: state.sandbox } : {}), items: boundedViewItems(state.viewItems) };
      let itemBounded: ItemBoundedSessionView | undefined;
      for (const [listener, report] of state.listeners) {
        const view = this.itemBounded.has(listener) ? (itemBounded ??= itemBoundedView(state)) : state.view;
        try { listener(structuredClone(view)); report({ state: 'live' }); }
        catch (error: unknown) {
          state.listeners.delete(listener);
          report({ state: 'closed', reason: 'unavailable' });
          if (!this.isObserved(sessionId)) this.notifyUnobserved(sessionId);
          emitKodaXDiagnostic({ source: 'session.view', level: 'warn', message: 'Session view observer failed and was detached.', detail: error });
        }
      }
    }).catch((error: unknown) => {
      state.historyDirty ||= includeHistory;
      for (const report of state.listeners.values()) report({ state: 'interrupted' });
      throw error;
    }).finally(() => {
      state.loading = undefined;
      if (state.dirty && generation === state.generation) this.changed(sessionId);
    }).then(async () => {
      if (!this.closing && generation !== state.generation) {
        await this.flush(sessionId);
        return this.refresh(sessionId, state);
      }
    });
    state.loading = loading;
    this.pendingReads.add(loading);
    const retire = () => { this.pendingReads.delete(loading); };
    void loading.then(retire, retire);
    return loading;
  }
}

/**
 * A saved message does not record how long its thinking took. While this Host
 * keeps the Session, a thinking item rebuilt from history keeps the span it had
 * live; after a restart it has none.
 */
function keepThinkingSpans(items: readonly SessionViewItem[], prior: readonly SessionViewItem[]): SessionViewItem[] {
  const spans = new Map(prior.flatMap(item => item.type === 'thinking' && item.endedAt !== undefined ? [[item.id, item] as const] : []));
  if (spans.size === 0) return [...items];
  return items.map((item) => {
    const span = item.type === 'thinking' && item.endedAt === undefined ? spans.get(item.id) : undefined;
    return span ? { ...item, timestamp: span.timestamp, endedAt: span.endedAt } : item;
  });
}

function viewItemBelongsToOutput(item: SessionViewItem, outputId: string): boolean {
  return item.outputId === outputId || item.tool?.assistantOutputId === outputId;
}

export function mergeSessionViewItems(history: readonly SessionViewItem[], live: readonly SessionViewItem[]): SessionViewItem[] {
  const items = [...history];
  let nextPosition = items.length;
  // Canonical entries own their positions. Unsaved text keeps its live order
  // relative to the next saved tool/notice, or follows history when none exists.
  for (const item of [...live].reverse()) {
    const position = items.findIndex(candidate => candidate.id === item.id);
    if (position >= 0) {
      const historyBoundary = items[position]!.historyBoundary;
      items[position] = historyBoundary ? { ...item, historyBoundary } : item;
      nextPosition = position;
    } else if (isSettledCanonicalDuplicate(items, item)) {
      // The canonical projection already owns this settled output; keeping
      // the live segment copy too would render the same reply twice.
      continue;
    } else {
      const sourceIndex = item.afterInputId === undefined ? -1
        : items.findIndex(candidate => candidate.type === 'user' && candidate.inputId === item.afterInputId);
      let lowerBound = 0;
      let upperBound = items.length;
      if (sourceIndex >= 0) {
        const nextInput = items.findIndex((candidate, index) => index > sourceIndex && candidate.type === 'user');
        lowerBound = sourceIndex + 1;
        upperBound = nextInput < 0 ? items.length : nextInput;
        nextPosition = Math.min(Math.max(nextPosition, lowerBound), upperBound);
      }
      if (item.afterOutputId !== undefined) {
        let lastOutputIndex = -1;
        for (let index = lowerBound; index < upperBound; index += 1) {
          if (viewItemBelongsToOutput(items[index]!, item.afterOutputId)) lastOutputIndex = index;
        }
        if (lastOutputIndex >= 0) {
          lowerBound = Math.max(lowerBound, lastOutputIndex + 1);
          nextPosition = Math.max(nextPosition, lowerBound);
        }
      }
      let anchoredBeforeOutput = false;
      if (item.beforeOutputId !== undefined) {
        let firstOutputIndex = -1;
        for (let index = lowerBound; index < upperBound; index += 1) {
          if (viewItemBelongsToOutput(items[index]!, item.beforeOutputId)) {
            firstOutputIndex = index;
            break;
          }
        }
        if (firstOutputIndex >= 0) {
          upperBound = Math.min(upperBound, firstOutputIndex);
          nextPosition = Math.min(nextPosition, firstOutputIndex);
          anchoredBeforeOutput = true;
        }
      }
      if (!anchoredBeforeOutput && sourceIndex >= 0 && item.timestamp !== undefined) {
        const scanEnd = Math.min(nextPosition, upperBound);
        for (let index = lowerBound; index < scanEnd; index += 1) {
          const candidateTime = items[index]!.timestamp;
          if (candidateTime !== undefined && item.timestamp < candidateTime) {
            nextPosition = index;
            break;
          }
        }
      }
      items.splice(nextPosition, 0, item);
    }
  }
  return items;
}

/**
 * True when a live assistant/thinking segment already has its canonical copy
 * in history within the same round window. Identity adoption fails when the
 * two projections diverge by edge whitespace (the persisted message is
 * trimmed), so the merge falls back to trimmed-text equality.
 */
function isSettledCanonicalDuplicate(items: readonly ClientViewItem[], item: ClientViewItem): boolean {
  if (item.outputId !== undefined) return false;
  if (item.type !== 'assistant' && item.type !== 'thinking') return false;
  const liveText = item.text.trim();
  if (!liveText) return false;
  let windowStart = -1;
  if (item.afterInputId !== undefined) {
    windowStart = items.findIndex(candidate => candidate.type === 'user' && candidate.inputId === item.afterInputId);
  }
  if (windowStart < 0) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (items[index]!.type === 'user') { windowStart = index; break; }
    }
  }
  if (windowStart < 0) return false;
  let windowEnd = -1;
  for (let index = windowStart + 1; index < items.length; index += 1) {
    if (items[index]!.type === 'user') { windowEnd = index; break; }
  }
  return items.some((candidate, index) => candidate.outputId === undefined && candidate.type === item.type
    && candidate.text.trim() === liveText
    && index > windowStart && (windowEnd < 0 || index < windowEnd));
}

function createChildActivityUpdater(update: (patch: Omit<Partial<ClientSessionActivity>, 'runId'>) => void) {
  type Child = NonNullable<ClientSessionActivity['children']>[number];
  const children = new Map<string, Child>();
  return (kind: Child['kind'], text: string, meta?: KodaXActivityEventMeta, completed = false): void => {
    if (!meta) return;
    const id = childActivityId(meta);
    const previous = children.get(id);
    if (!completed && suppressesChurnOverToolAction(previous?.kind, kind)) return;
    if (completed) children.delete(id);
    else children.set(id, redactViewContent({ id, kind, label: childActivityLabel(meta), source: childActivitySource(meta),
      detail: truncateChildActivityDetail(text), startedAt: previous?.startedAt ?? Date.now(), status: 'running' as const }));
    update({ children: [...children.values()] });
  };
}

function sessionActivityEvents(
  update: (patch: Omit<Partial<ClientSessionActivity>, 'runId'>) => void,
  notices: KodaXEvents,
): KodaXEvents {
  let contextBudget: ClientContextBudget | undefined;
  let receivedTokens = 0;
  return {
    onContextBudgetSnapshot: (info) => {
      if (!info.compactionBudget || !info.provider || !info.model) return;
      const scope = info.contextKind === 'child' ? 'worker' : 'parent';
      const { reservedResponseTokens, reservedMemoryTokens, ...compaction } = info.compactionBudget;
      contextBudget = { scope, provider: info.provider, model: info.model, contextId: info.contextId,
        contextWindow: info.contextWindow, reservedResponseTokens, reservedMemoryTokens,
        compaction: { enabled: true, ...compaction } };
      update({ contextBudget,
        context: { scope, tokenCount: info.usedTokens - info.tokenBreakdown.reservedResponse, tokenSource: 'estimate' } });
    },
    onTodoUpdate: (items) => update({ todos: items.map(({ id, subject, status, description, owner, note, activeForm }) =>
      ({ id, subject, status, description, owner, note, activeForm })) }),
    onIterationStart: (current, maximum) => update({ iteration: { current, maximum } }),
    onIterationEnd: (info) => {
      const scope = info.contextKind === 'child' || info.scope === 'worker' ? 'worker' : 'parent';
      if (contextBudget?.scope !== scope || (info.contextId !== undefined && contextBudget.contextId !== info.contextId)) contextBudget = undefined;
      receivedTokens += info.usage?.outputTokens ?? 0;
      update({
        contextBudget,
        ...(info.usage ? { receivedTokens } : {}),
        ...(info.contextKind !== 'child' ? { iteration: { current: info.iter, maximum: info.maxIter } } : {}),
        context: { tokenCount: info.tokenCount, tokenSource: info.tokenSource, scope },
        ...(scope === 'parent' ? { parentContextTokens: info.tokenCount } : {}),
        ...(info.usage ? { usage: {
          inputTokens: info.usage.inputTokens, outputTokens: info.usage.outputTokens, totalTokens: info.usage.totalTokens,
          cacheReadTokens: info.usage.cachedReadTokens, cacheWriteTokens: info.usage.cachedWriteTokens,
          thoughtTokens: info.usage.thoughtTokens,
        } } : {}),
      });
    },
    onCompactStart: () => update({ compacting: true }),
    onCompactStats: (info) => {
      notices.onCompactStats?.(info);
      const scope = info.contextKind === 'child' ? 'worker' : 'parent';
      if (contextBudget?.scope !== scope || (info.contextId !== undefined && contextBudget.contextId !== info.contextId)) contextBudget = undefined;
      update({ contextBudget, context: { tokenCount: info.tokensAfter, tokenSource: 'estimate', scope },
        ...(scope === 'parent' ? { parentContextTokens: info.tokensAfter } : {}) });
    },
    onCompact: (tokens, meta) => {
      notices.onCompact?.(tokens, meta);
      const isRoot = !meta?.childAgentId && meta?.contextKind !== 'child';
      update({ compacting: false, ...(isRoot ? { compactionFailure: undefined } : {}) });
    },
    onCompactEnd: (meta, result) => {
      notices.onCompactEnd?.(meta, result);
      const isRoot = !meta?.childAgentId && meta?.contextKind !== 'child';
      if (!isRoot) {
        update({ compacting: false });
        return;
      }
      if (result?.outcome === 'failed') {
        update({
          compacting: false,
          compactionFailure: {
            count: result.consecutiveFailures,
            circuitOpen: result.circuitBreakerState === 'open',
            ...(result.reason !== undefined ? { reason: result.reason } : {}),
          },
        });
        return;
      }
      if (result?.outcome === 'compacted') {
        update({ compacting: false, compactionFailure: undefined });
        return;
      }
      update({ compacting: false });
    },
  };
}

function boundedViewItems(items: readonly SessionViewItem[]): ClientViewItem[] {
  // Bound the complete replacement, including escaped Unicode and tool inputs.
  // The original content stays in the Session owner for readItem/copy.
  const window = items.slice(-SESSION_VIEW_ITEM_LIMIT);
  const previewSize = (text: string | undefined): number => Math.min(text?.length ?? 0, 256);
  // Reserve a readable preview for every retained field before giving the tail
  // the remaining capacity. Otherwise long outputs erase earlier query/body/input.
  let reserved = window.reduce((sum, item) => sum + previewSize(item.text) + previewSize(item.tool?.inputText), 0);
  let remaining = 128 * 1024;
  const result: ClientViewItem[] = [];
  for (const item of window.reverse()) {
    reserved -= previewSize(item.text);
    const count = Math.min(item.text.length, 8192, remaining - reserved);
    let offset = item.text.length - count;
    if (offset > 0 && /[\uDC00-\uDFFF]/u.test(item.text.charAt(offset))) offset += 1;
    const text = item.text.slice(offset);
    remaining -= text.length;
    const input = item.tool?.inputText;
    reserved -= previewSize(input);
    const inputText = input?.slice(0, Math.min(8192, remaining - reserved));
    remaining -= inputText?.length ?? 0;
    const { beforeOutputId: _beforeOutputId, afterOutputId: _afterOutputId, ...publicItem } = item;
    result.push({ ...publicItem, text,
      ...(offset > 0 ? { textOffset: offset, totalTextLength: item.text.length } : {}),
      ...(item.tool ? { tool: { ...item.tool, inputText,
        ...(input !== undefined && inputText?.length !== input.length ? { totalInputLength: input.length } : {}) } } : {}) });
  }
  return result.reverse();
}

function itemBoundedView(state: ObservedSession): ItemBoundedSessionView {
  if (!state.view) throw new Error('Session view was not available.');
  return { ...state.view, items: itemBoundedViewItems(state.viewItems ?? []), epoch: state.epoch };
}

function itemBoundedViewItems(items: readonly SessionViewItem[]): ClientViewItem[] {
  return items.slice(-SESSION_VIEW_ITEM_LIMIT).map(boundViewItem);
}

/** One item cut to what a view sends of it: the end of a long text, the start of a long tool input. */
export function boundViewItem(item: SessionViewItem): ClientViewItem {
  const { beforeOutputId: _beforeOutputId, afterOutputId: _afterOutputId, ...publicItem } = item;
  const excess = publicItem.text.length - ITEM_TEXT_UNITS;
  let offset = excess > 0 ? Math.ceil(excess / ITEM_TEXT_STEP) * ITEM_TEXT_STEP : 0;
  if (offset > 0 && /[\uDC00-\uDFFF]/u.test(publicItem.text.charAt(offset))) offset += 1;
  const input = publicItem.tool?.inputText;
  let inputEnd = input !== undefined && input.length > ITEM_INPUT_UNITS ? ITEM_INPUT_UNITS : undefined;
  if (inputEnd !== undefined && /[\uD800-\uDBFF]/u.test(input!.charAt(inputEnd - 1))) inputEnd -= 1;
  if (offset === 0 && inputEnd === undefined) return publicItem;
  return { ...publicItem,
    ...(offset > 0 ? { text: publicItem.text.slice(offset), textOffset: offset, totalTextLength: publicItem.text.length } : {}),
    ...(publicItem.tool && inputEnd !== undefined
      ? { tool: { ...publicItem.tool, inputText: input!.slice(0, inputEnd), totalInputLength: input!.length } } : {}) };
}

function restorePersistedViewItems(history: readonly KodaXSessionUiHistoryItem[] | undefined): SessionViewItem[] {
  return (history ?? []).flatMap((item, index): SessionViewItem[] => {
    if (item.type === 'tool_group') return item.tools.map((tool) => ({
      sourceRunId: item.sourceRunId, sourceTurnId: item.sourceTurnId, id: item.id ?? `tool:${tool.id}`, type: 'tool' as const, text: tool.output ?? tool.error ?? '', timestamp: item.timestamp,
      ...(item.afterInputId ? { afterInputId: item.afterInputId } : {}),
      tool: { assistantOutputId: tool.assistantOutputId, executionBegan: tool.executionBegan, resultRecorded: tool.resultRecorded, callId: tool.id, name: tool.name, status: tool.status, inputText: tool.preview,
        startedAt: tool.startTime, endedAt: tool.endTime },
    }));
    const verdict = item.sidecarVerdict ?? (item.icon === 'revise' || item.icon === 'blocked' ? item.icon : undefined);
    const delivery = item.sidecarDelivery ?? (item.icon === 'budget-exhausted' ? item.icon : undefined);
    return [{ sourceRunId: item.sourceRunId, sourceTurnId: item.sourceTurnId, id: item.id ?? `legacy:${index}:${item.timestamp ?? 0}`, type: item.type as ClientViewItem['type'],
      ...(item.outputId ? { outputId: item.outputId, outputState: 'draft' as const } : {}),
      ...(item.textRevision !== undefined ? { textRevision: item.textRevision } : {}),
      text: item.text, ...(item.inputId !== undefined ? { inputId: item.inputId } : {}),
      ...(item.afterInputId ? { afterInputId: item.afterInputId } : {}),
      ...(item.beforeOutputId ? { beforeOutputId: item.beforeOutputId } : {}),
      ...(item.afterOutputId ? { afterOutputId: item.afterOutputId } : {}),
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
      ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
      ...(item.type === 'sidecar' && (verdict || delivery) ? { sidecar: {
        ...(verdict ? { verdict } : {}), ...(delivery ? { delivery } : {}),
      } } : {}),
      ...(item.icon !== undefined ? { icon: item.icon } : {}), ...(item.compactText !== undefined ? { compactText: item.compactText } : {}),
      ...(item.compaction !== undefined ? { compaction: item.compaction } : {}),
      ...(item.noticeCode !== undefined ? { noticeCode: item.noticeCode } : {}) }];
  });
}

function locateLineageMessages(data: KodaXSessionData, messages: readonly KodaXMessage[]): ReadonlyMap<number, KodaXMessage> {
  const entries = data.lineage?.entries ?? [];
  const activeIds = new Set(data.lineage ? getSessionLineagePath(data.lineage).map(entry => entry.id) : []);
  const located = new Map<number, KodaXMessage>();
  let cursor = entries.length - 1;
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
    const message = messages[messageIndex]!;
    let index = entries.findIndex((entry, position) => position <= cursor && entry.type === 'message' && entry.message === message);
    if (index < 0) {
      for (let candidate = cursor; candidate >= 0; candidate -= 1) {
        const entry = entries[candidate]!;
        if (entry.type !== 'message' || entry.message.role !== message.role) continue;
        const source = entry.message;
        const matches = message.outputId !== undefined || source.outputId !== undefined ? message.outputId === source.outputId
          : message.inputId !== undefined || source.inputId !== undefined ? message.inputId === source.inputId
          : activeIds.has(entry.id) && message._source === source._source && message._synthetic === source._synthetic
            && JSON.stringify(message.content) === JSON.stringify(source.content);
        if (matches) { index = candidate; break; }
      }
    }
    if (index < 0) continue;
    located.set(index, message);
    cursor = index - 1;
  }
  return located;
}

type NoticeAnchor = Pick<ClientViewItem, 'type' | 'text' | 'inputId' | 'outputId' | 'taskResult'> & { entryIndex: number; callId?: string; assistantOutputId?: string };

function noticeAnchors(data: KodaXSessionData, messages: readonly KodaXMessage[], items: readonly ClientViewItem[]): NoticeAnchor[] {
  const located = locateLineageMessages(data, messages);
  const visibleCalls = new Set(items.flatMap(item => item.tool ? [canonicalToolKey(item.tool.callId, item.tool.assistantOutputId)] : []));
  return (data.lineage?.entries ?? []).flatMap((entry, entryIndex): NoticeAnchor[] => {
    if (!located.has(entryIndex)) return entry.type !== 'message' || typeof entry.message.content === 'string' ? []
      : entry.message.content.flatMap(block => block.type === 'tool_use' && visibleCalls.has(canonicalToolKey(block.id, entry.message.outputId))
        ? [{ entryIndex, type: 'tool', callId: block.id, assistantOutputId: entry.message.outputId, text: '' }] : []);
    return restoreHistoryItemsFromSession({ messages: [located.get(entryIndex)!], structuredTaskResults: true }).flatMap((item): NoticeAnchor[] => item.type === 'tool_group'
      ? item.tools.map(tool => ({ entryIndex, type: 'tool' as const, callId: tool.id, assistantOutputId: tool.assistantOutputId, inputId: undefined, outputId: undefined, text: '' }))
      : [{ entryIndex, type: item.type, callId: undefined, inputId: item.inputId, outputId: item.outputId, text: item.text, taskResult: item.taskResult }]);
  });
}

function restoreLineageNotices(data: KodaXSessionData, messages: readonly KodaXMessage[], items: SessionViewItem[]): SessionViewItem[] {
  const entries = data.lineage?.entries ?? [];
  if (!entries.some(entry => entry.type === 'client_notice')) return items;
  const sources = noticeAnchors(data, messages, items);
  const anchors = new Map<number, number>();
  let cursor = sources.length - 1;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    for (let sourceIndex = cursor; sourceIndex >= 0; sourceIndex -= 1) {
      const source = sources[sourceIndex]!;
      if (item.type !== source.type) continue;
      const matches = item.tool ? item.tool.callId === source.callId && item.tool.assistantOutputId === source.assistantOutputId
        : item.taskResult?.taskId !== undefined || source.taskResult?.taskId !== undefined
          ? item.taskResult?.source === source.taskResult?.source && item.taskResult?.runId === source.taskResult?.runId
            && item.taskResult?.taskId === source.taskResult?.taskId
        : item.outputId !== undefined || source.outputId !== undefined ? item.outputId === source.outputId
        : item.inputId !== undefined || source.inputId !== undefined ? item.inputId === source.inputId
        : item.text === source.text;
      if (!matches) continue;
      anchors.set(index, source.entryIndex);
      cursor = sourceIndex - 1;
      break;
    }
  }
  const insertions = new Map<number, ClientViewItem[]>();
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex += 1) {
    const entry = entries[entryIndex]!;
    if (entry.type !== 'client_notice') continue;
    const boundary = items.findIndex((_item, index) => (anchors.get(index) ?? -1) > entryIndex);
    const index = boundary < 0 ? items.length : boundary;
    const notices = insertions.get(index) ?? [];
    notices.push({ id: entry.id, type: 'info', text: entry.content, timestamp: Date.parse(entry.timestamp) });
    insertions.set(index, notices);
  }
  return items.flatMap((item, index) => [...(insertions.get(index) ?? []), item])
    .concat(insertions.get(items.length) ?? []);
}

/**
 * The conversation messages are the canonical history source (they include
 * pre-compaction entries resolved from lineage); the storage tail is the
 * fallback when the conversation page is unavailable.
 */
export function restoreSessionViewItems(
  sessionId: string,
  data: KodaXSessionData | null | undefined,
  conversation?: readonly KodaXMessage[] | null,
  liveItems: readonly SessionViewItem[] = [],
  historyBoundaries?: ReadonlyMap<KodaXMessage, NonNullable<ClientViewItem['historyBoundary']>>,
): SessionViewItem[] {
  // A long turn can fill the window without its query. Advancing to the next
  // query would discard that entire visible turn as soon as new input arrives.
  return restoreSessionContentItems(sessionId, data, conversation, liveItems, historyBoundaries).slice(-SESSION_VIEW_ITEM_LIMIT);
}

/** Assign identities before applying the display window; item reads need every block. */
export function restoreSessionContentItems(
  sessionId: string,
  data: KodaXSessionData | null | undefined,
  conversation?: readonly KodaXMessage[] | null,
  liveItems: readonly SessionViewItem[] = [],
  historyBoundaries?: ReadonlyMap<KodaXMessage, NonNullable<ClientViewItem['historyBoundary']>>,
): SessionViewItem[] {
  if (!data) return [];
  const historyMessages = conversation && conversation.length > 0 ? conversation : data.messages.slice(-30);
  const userAttachments = new Map<string, NonNullable<ClientViewItem['attachments']>>();
  for (const message of historyMessages) {
    if (message.role !== 'user' || message.inputId === undefined || !Array.isArray(message.content)) continue;
    const images = projectVisualInputContent(message.content).attachments;
    if (images.length > 0) userAttachments.set(message.inputId, images);
  }
  const committedOutputs = committedSessionOutputIds(data, conversation ?? []);
  const tools = canonicalTools(historyMessages);
  const lastAssistant = [...historyMessages].reverse().find(message => message.role === 'assistant');
  const savedOutputTime = lastAssistant?.timestamp ? Date.parse(lastAssistant.timestamp) : NaN;
  // A live response can equal an earlier answer before it has been saved.
  // Only finalized output may lend its display identity to canonical history.
  const savedLiveItems = liveItems.filter(item => item.outputId !== undefined || item.type !== 'assistant' && item.type !== 'thinking'
    || (item.timestamp !== undefined && item.timestamp <= savedOutputTime));
  // A canonical save can precede the display checkpoint. Reuse the current
  // display identities during reconciliation instead of showing both versions.
  const liveIds = new Set(liveItems.map(item => item.id));
  const noticeIds = new Set((data.lineage?.entries ?? []).flatMap(entry => entry.type === 'client_notice' ? [entry.id] : []));
  const uiHistory = withoutInternalToolRecords([...(data.uiHistory ?? []).filter(item => !item.id || !liveIds.has(item.id)),
    ...persistSessionViewItems(savedLiveItems)].filter(item => !item.id || !noticeIds.has(item.id)), historyMessages);
  const persisted = restorePersistedViewItems(uiHistory);
  // Identified users derive their identity from inputId, including legacy
  // checkpoints. Other identified items join by inputId only. Legacy items
  // may borrow an unowned text/time lookalike at most once; they never borrow
  // an accepted input's identity.
  const consumed = new Set<SessionViewItem>();
  const persistedByInputId = new Map<string, SessionViewItem>();
  for (const candidate of persisted) {
    if (candidate.inputId !== undefined && !persistedByInputId.has(candidate.inputId)) {
      persistedByInputId.set(candidate.inputId, candidate);
    }
  }
  const findLegacyDisplayMatch = (item: { type: ClientViewItem['type']; text: string; timestamp?: number }): SessionViewItem | undefined => {
    for (const candidate of persisted) {
      if (consumed.has(candidate) || candidate.outputId !== undefined || candidate.inputId !== undefined) continue;
      if (candidate.type === item.type && candidate.text === item.text && candidate.timestamp === item.timestamp) {
        consumed.add(candidate);
        return candidate;
      }
    }
    return undefined;
  };
  const occurrences = new Map<string, number>();
  const toolOccurrences = new Map<string, number>();
  const consumedPersistedTools = new Set<SessionViewItem>();
  const restored = restoreHistoryItemsFromSession({ historyBoundaries, structuredTaskResults: true, historyScope: 'all', messages: historyMessages, uiHistory, committedOutputIds: committedOutputs });
  const projectItem = (item: CreatableHistoryItem): SessionViewItem[] => {
    if (item.type !== 'tool_group' && item.taskResult) {
      const taskResult = item.taskResult;
      const identity = createHash('sha256').update(JSON.stringify([taskResult.source, taskResult.runId,
        taskResult.taskId ?? item.text, taskResult.taskId ? undefined : item.timestamp])).digest('hex');
      const ordinal = occurrences.get(identity) ?? 0;
      occurrences.set(identity, ordinal + 1);
      return [{ id: `${sessionId}:task-result:${identity}:${ordinal}`, type: 'event', text: item.text,
        taskResult, ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}) }];
    }
    if (item.type === 'tool_group') return item.tools.map((tool) => {
      const baseKey = canonicalToolKey(tool.id, tool.assistantOutputId);
      const occurrence = toolOccurrences.get(baseKey) ?? 0;
      toolOccurrences.set(baseKey, occurrence + 1);
      const previous = persisted.find(candidate => !consumedPersistedTools.has(candidate)
        && candidate.tool?.callId === tool.id
        && candidate.tool.assistantOutputId === tool.assistantOutputId);
      if (previous) consumedPersistedTools.add(previous);
      const canonical = tools.get(canonicalToolKey(tool.id, tool.assistantOutputId, occurrence));
      if (canonical) return { ...previous, ...canonical, id: previous?.id
          ?? (tool.assistantOutputId
            ? outputItemId(sessionId, tool.assistantOutputId, occurrence > 0 ? `tool:${tool.id}:${occurrence}` : `tool:${tool.id}`)
            : canonical.id),
        timestamp: previous?.timestamp ?? item.timestamp,
        tool: { ...previous?.tool, ...canonical.tool!, startedAt: previous?.tool?.startedAt ?? canonical.tool?.startedAt,
          endedAt: previous?.tool?.endedAt ?? canonical.tool?.endedAt } };
      return previous ? previous
        : { id: occurrence > 0 ? `tool:${tool.id}:${occurrence}` : `tool:${tool.id}`, type: 'tool', text: String(tool.output ?? tool.error ?? ''), timestamp: item.timestamp,
        tool: { assistantOutputId: tool.assistantOutputId, callId: tool.id, name: tool.name,
          status: tool.status === 'success' || tool.status === 'error' ? tool.status : 'cancelled',
          inputText: JSON.stringify(tool.input), startedAt: tool.startTime, endedAt: tool.endTime } };
    });
    if (item.outputId && (item.type === 'assistant' || item.type === 'thinking')) {
      const key = `${item.outputId}:${item.type}`;
      const ordinal = occurrences.get(key) ?? 0;
      occurrences.set(key, ordinal + 1);
      const committed = committedOutputs.has(item.outputId);
      const previous = persisted.find(candidate => candidate.outputId === item.outputId && candidate.type === item.type);
      return [{ sourceRunId: previous?.sourceRunId, sourceTurnId: previous?.sourceTurnId, id: outputItemId(sessionId, item.outputId, item.type, ordinal), type: item.type, text: item.text,
        outputId: item.outputId, outputState: committed ? 'committed' : 'draft',
        // Canonical content is immutable for an outputId. Its settled version
        // must be identical on first commit, window reload, and Host restart.
        // The state transition invalidates snapshots of the former draft.
        textRevision: committed ? 0 : revisedTextVersion(previous, item.text), timestamp: item.timestamp,
        ...(!committed && item.afterInputId ? { afterInputId: item.afterInputId } : {}) }];
    }
    if (item.type === 'user' && item.inputId !== undefined) {
      return [{ id: `${sessionId}:input:${item.inputId}`, type: 'user', text: item.text,
        inputId: item.inputId, ...(item.inputIds ? { inputIds: item.inputIds } : {}),
        ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
        ...(userAttachments.has(item.inputId) ? { attachments: userAttachments.get(item.inputId) } : {}) }];
    }
    let previous: SessionViewItem | undefined;
    if (item.inputId !== undefined) {
      const identified = persistedByInputId.get(item.inputId);
      if (identified !== undefined && !consumed.has(identified)) {
        consumed.add(identified);
        previous = identified;
      }
    } else {
      previous = findLegacyDisplayMatch(item);
    }
    if (previous) return [{ ...previous, ...(item.inputId !== undefined ? { inputId: item.inputId } : {}) }];
    const fingerprint = createHash('sha256').update(`${item.type}\0${item.text}\0${item.timestamp ?? ''}`).digest('hex');
    const occurrence = occurrences.get(fingerprint) ?? 0;
    occurrences.set(fingerprint, occurrence + 1);
    return [{ id: `${sessionId}:history:${fingerprint}:${occurrence}`, type: item.type, text: item.text,
      ...(item.inputId !== undefined ? { inputId: item.inputId } : {}),
      ...('icon' in item ? { icon: item.icon } : {}), ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}) }];
  };
  const items = restored.flatMap(item => projectItem(item).map(projected => item.historyBoundary
    ? { ...projected, historyBoundary: item.historyBoundary } : projected));
  return restoreLineageNotices(data, historyMessages, items);
}

export function persistSessionViewItems(items: readonly SessionViewItem[]): KodaXSessionUiHistoryItem[] {
  return items.flatMap((item): KodaXSessionUiHistoryItem[] => {
    if (item.outputState === 'committed' || item.taskResult) return [];
    if (item.type !== 'tool') {
      const { sidecar, outputState: _state, historyBoundary: _boundary, ...persisted } = item;
      return [{ ...persisted, type: item.type, ...(item.outputId ? {} : { presentationOnly: true as const }),
        ...(item.type === 'sidecar' ? { sidecarVerdict: sidecar?.verdict, sidecarDelivery: sidecar?.delivery,
          icon: sidecar?.delivery === 'budget-exhausted' ? 'budget-exhausted' : sidecar?.verdict ?? item.icon } : {}) }];
    }
    if (!item.tool) return [];
    // A Script leaf already has its complete receipt in the cell journal.
    // Never replicate large results into every UI checkpoint.
    const leaf = /^script_[0-9a-f-]{36}_\d+$/.test(item.tool.callId);
    const output = leaf && item.text.length > ITEM_INPUT_UNITS
      ? item.text.slice(0, ITEM_INPUT_UNITS) + '… [complete result in Script receipt]' : item.text;
    return [{ sourceRunId: item.sourceRunId, sourceTurnId: item.sourceTurnId, id: item.id, type: 'tool_group', timestamp: item.timestamp, afterInputId: item.afterInputId, tools: [{
      assistantOutputId: item.tool.assistantOutputId, executionBegan: item.tool.executionBegan, resultRecorded: item.tool.resultRecorded, id: item.tool.callId, name: item.tool.name, status: item.tool.status === 'running' || item.tool.status === 'awaiting_approval' ? (item.tool.executionBegan === true ? 'error' : 'cancelled') : item.tool.status,
      output, preview: leaf ? item.tool.inputText?.slice(0, ITEM_INPUT_UNITS) : item.tool.inputText, startTime: item.tool.startedAt, endTime: item.tool.endedAt,
    }] }];
  });
}
