/**
 * FEATURE_298 T17 — the Ink client plane.
 *
 * The Host session view is the single display authority: input submission,
 * run completion, stop, item paging, and interaction answers all travel
 * through this binding. The repl package names the operations; the product
 * CLI wires them from the runtime (embedded in-process or daemon RPC —
 * both implement the same faces). Unbound REPLs keep the standalone
 * in-process paths.
 */
import { readClientItemRange } from '@kodax-ai/coding';
import type {
  ClientInteraction,
  ClientHistoryPage,
  ClientHistoryReadOptions,
  ClientInteractionResponse,
  ClientItemContent,
  ClientPermissionInteractionOptions,
  ClientRunStopReceipt,
  ClientSessionCancelInput,
  ClientSessionCancelReceipt,
  ClientToolInvocationInput,
  ClientSessionView,
  ClientObserveOptions,
  ClientSessionSettingsPatch,
  ClientViewItem,
} from '@kodax-ai/coding/client-contract';
import {
  CANCELLED_TOOL_RESULT_MESSAGE,
  type AskUserAnswer,
  type AskUserUnanswered,
  type AskUserMultiOptions,
  type AskUserQuestionOptions,
  type KodaXInputArtifact,
  type KodaXResult,
} from '@kodax-ai/coding';
import type { ClientItemReadOptions } from '@kodax-ai/coding/client-contract';
import { emitKodaXDiagnostic, isAskUserUnanswered } from '@kodax-ai/agent';
import { resolveReplRuntimePermissionDecision } from '../runtime-permission.js';
import type { ConfirmResult } from '../permission/types.js';
import type { HistoryItem, ToolCall, ToolCallStatus } from './types.js';
import { ToolCallStatus as RenderToolStatus } from './types.js';
import type { RuntimeStopCallbacks } from '../interactive/runtime-stop.js';
import { formatToolProgressLine } from './utils/tool-display.js';
import { formatActivityDuration, formatShellTokens } from './view-models/shell-chrome.js';

/** Terminal projection of one client round; `result` is the legacy shape Ink's loop expects. */
export interface ClientRoundOutcome {
  readonly phase: string;
  readonly result?: KodaXResult;
  readonly error?: string;
  readonly failureDetail?: { readonly historyRejected?: boolean };
  /** What the Run took, from its record. */
  readonly summary?: ClientRunSummary;
}

export interface ClientRunSummary {
  /** UTC milliseconds. */
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly model?: string;
  readonly outputTokens?: number;
}

/** `Worked for 4m 02s · model · ↓41k`, with `interrupted` when the Run was stopped. */
export function formatRunSummary(outcome: ClientRoundOutcome): string | undefined {
  const { startedAt, endedAt, model, outputTokens } = outcome.summary ?? {};
  if (startedAt === undefined || endedAt === undefined) return undefined;
  return [
    `Worked for ${formatActivityDuration(endedAt - startedAt)}`,
    model,
    outputTokens ? `↓${formatShellTokens(outputTokens)}` : undefined,
    INTERRUPTED_RUN_PHASES.has(outcome.phase) ? 'interrupted' : undefined,
  ].filter(Boolean).join(' · ');
}

/** Keeps the Host's history-rejection fact on the error, where the recovery offer reads it. */
function outcomeError(outcome: ClientRoundOutcome & { readonly error: string }): Error {
  const error = new Error(outcome.error);
  return outcome.failureDetail?.historyRejected === true ? Object.assign(error, { historyRejected: true }) : error;
}

/** One piece of a Session's background work, which a Stop of its turn leaves running. */
export interface ClientBackgroundItem {
  /** The shell command's id, or the child Agent's path. */
  readonly id: string;
  readonly kind: 'shell' | 'monitor' | 'agent';
  /** The command, or the Agent's task. */
  readonly label: string;
  /** Epoch milliseconds, when known. */
  readonly startedAt?: number;
  /** Where a shell command writes its output. */
  readonly outputFile?: string;
  /** The Agent's turn in progress; stopping names it so a late stop leaves a later turn alone. */
  readonly turnId?: string;
}

/** One child Agent in the Session's task panel (running or finished). */
export interface ClientTaskAgent {
  readonly path: string;
  readonly taskName: string;
  readonly state: 'running' | 'done' | 'failed' | 'stopped';
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly turnId?: string;
  readonly summary?: string;
}

/** Live conversation view of one child Agent (`view.subscribe` actor target, FEATURE_324 U13). */
export interface ClientActorView {
  readonly actor: {
    readonly path: string;
    readonly taskName: string;
    readonly kind: string;
    readonly state: string;
    readonly parentPath?: string;
    readonly createdAt: number;
    readonly updatedAt: number;
  };
  readonly status: 'running' | 'done' | 'failed' | 'stopped';
  readonly activeTurnId?: string;
  readonly items: readonly ClientViewItem[];
}

/** Live Host-wide snapshot of non-archived Sessions, active Runs, and pending interactions (FEATURE_324 U17). */
export interface ClientHostDocument {
  readonly sessions: readonly import("@kodax-ai/coding/client-contract").ClientSession[];
  readonly runs: readonly { readonly id: string; readonly sessionId: string; readonly phase: string }[];
  readonly interactions: readonly import("@kodax-ai/coding/client-contract").ClientInteraction[];
}

export interface InkClientPlane {
  openSide?(sessionId: string): Promise<import("@kodax-ai/coding/client-contract").ClientSession>;
  /** Rename the Session manually, or omit `title` to regenerate it from recent conversation. */
  renameSession?(sessionId: string, title?: string): Promise<{
    readonly title: string;
    readonly titleSource?: import("@kodax-ai/coding/client-contract").ClientSessionTitleSource;
  }>;
  /** All child Agents of the Session (running first, then finished), for the task panel. */
  listTaskAgents?(sessionId: string): Promise<readonly ClientTaskAgent[]>;
  /** Live conversation stream for one child Agent; resolves with the closer. */
  observeActor?(
    sessionId: string,
    actorPath: string,
    onView: (view: ClientActorView) => void,
    options?: { readonly onClosed?: (reason: string) => void },
  ): Promise<() => void>;
  /** Live Host document stream (all Sessions, active Runs, pending interactions); resolves with the closer. */
  observeHost?(
    onDocument: (doc: ClientHostDocument) => void,
    options?: { readonly onClosed?: (reason: string) => void },
  ): Promise<() => void>;
  /** Remove a Session the Host owns; an active Run must be stopped first. */
  delete?(sessionId: string): Promise<void>;
  executeTool(input: ClientToolInvocationInput): Promise<{ readonly runId: string; readonly sessionId: string }>;
  cancelSession(input: ClientSessionCancelInput): Promise<ClientSessionCancelReceipt>;
  /** Child Agents of the Session still at work; the view lists its background shell commands. */
  listBackgroundAgents?(sessionId: string): Promise<readonly ClientBackgroundItem[]>;
  /** Stops one item, or all of the Session's background work; resolves with how many were asked to stop. */
  stopBackground?(sessionId: string, item?: ClientBackgroundItem): Promise<number>;
  /** True when the Host ends once its clients leave, which ends the background work with it. */
  hostEndsWithClients?(): boolean;
  /** Configure the Host-owned Session before starting or changing a round. */
  updateSettings?(sessionId: string, patch: ClientSessionSettingsPatch): Promise<void>;
  /** Persist client-only command feedback without submitting model input. */
  appendNotice?(sessionId: string, input: { content: string; source?: string }): Promise<void>;
  /**
   * Submit user text. 'immediate' starts the run, 'after_turn' queues
   * Host-side, 'redirect' queues and cancels the target run (FEATURE_149
   * fast-redirect parity; requires targetRunId).
   */
  submit(input: {
    readonly sessionId: string;
    readonly text: string;
    readonly inputId: string;
    readonly delivery?: 'immediate' | 'after_turn' | 'steer' | 'redirect';
    readonly targetRunId?: string;
    readonly inputArtifacts?: readonly KodaXInputArtifact[];
  }): Promise<{
    readonly runId?: string;
    readonly state?: 'submitted' | 'queued' | 'withdrawn' | 'dropped';
  }>;
  /** Withdraw a queued input, retaining attachments; standalone bindings may return plain text. */
  withdraw(sessionId: string, inputId: string): Promise<string | {
    readonly text: string;
    readonly inputArtifacts?: readonly KodaXInputArtifact[];
  } | undefined>;
  /** Resolve uncertain acceptance without starting new work. */
  readInput?(sessionId: string, inputId: string): Promise<{
    readonly state: 'submitted' | 'queued' | 'withdrawn' | 'dropped';
  } | null>;
  /** Resolve when the run reaches a terminal phase; optional signal detaches waiting without stopping the run. */
  awaitRun(sessionId: string, runId: string, signal?: AbortSignal): Promise<ClientRoundOutcome>;
  /** Request a stop for one run (Esc); the receipt never implies terminal state. */
  stop(runId: string): Promise<ClientRunStopReceipt | undefined>;
  /** Newest run in a live phase for the session, or undefined when idle. */
  activeRun(sessionId: string): Promise<string | undefined>;
  /** Live current-state replacement; resolves with the closer. */
  observe(
    sessionId: string,
    onView: (view: ClientSessionView) => void,
    options?: ClientObserveOptions,
  ): Promise<() => void>;
  /** Page the complete content of a bounded view item by stable id. */
  readItem(
    sessionId: string,
    itemId: string,
    options?: ClientItemReadOptions | number,
  ): Promise<ClientItemContent | null>;
  readHistory?(sessionId: string, options?: ClientHistoryReadOptions): Promise<ClientHistoryPage>;
  readHistoryEntry?(sessionId: string, itemId: string, options?: ClientItemReadOptions): Promise<ClientItemContent | null>;
  /** Answer a pending Host question/permission; first valid answer wins. */
  respondInteraction(
    requestId: string,
    response: ClientInteractionResponse,
  ): Promise<boolean>;
}

/** A partial or stale read must never be presented as complete content. */
export async function readClientPlaneItemText(
  plane: Pick<InkClientPlane, 'readItem' | 'readHistoryEntry'>,
  sessionId: string,
  itemId: string,
  part: 'text' | 'input' = 'text',
  historyEntry = false,
  captured?: { readonly length: number; readonly textRevision?: number;
    readonly outputState?: ClientViewItem['outputState']; readonly signal?: AbortSignal },
): Promise<string> {
  const read = historyEntry ? plane.readHistoryEntry : plane.readItem;
  if (!read) throw new Error('Full transcript content is unavailable.');
  return readClientItemRange(offset => read(sessionId, itemId, { offset, part }), itemId, captured ? {
    length: captured.length, signal: captured.signal,
    ...(captured.textRevision !== undefined ? { version: captured } : {}),
  } : undefined);
}

/**
 * The newest assistant reply in a view, in full; undefined when the newest
 * turn has no reply yet. A view may hold only the tail of a long reply, so the
 * rest is read from the Host.
 */
/** The Session's background work: shell commands from its view, then its child Agents at work. */
export async function listBackgroundWork(
  plane: Pick<InkClientPlane, 'listBackgroundAgents'>,
  sessionId: string,
  view: ClientSessionView | null | undefined,
): Promise<readonly ClientBackgroundItem[]> {
  const shells = view?.session.id === sessionId
    ? (view.backgroundShells ?? []).filter(shell => (shell.status ?? 'running') === 'running')
    : [];
  return [
    ...shells.map(({ id, command, startedAt, outputFile, monitor }) => ({
      id, kind: monitor ? 'monitor' as const : 'shell' as const, label: command, startedAt, outputFile,
    })),
    ...(await plane.listBackgroundAgents?.(sessionId) ?? []),
  ];
}

export async function readLastAssistantReply(
  plane: Pick<InkClientPlane, 'readItem'>,
  view: ClientSessionView,
): Promise<string | undefined> {
  for (let index = view.items.length - 1; index >= 0; index -= 1) {
    const item = view.items[index]!;
    if (item.type === 'user') return undefined;
    if (item.type !== 'assistant') continue;
    const complete = item.totalTextLength === undefined
      || ((item.textOffset ?? 0) === 0 && item.text.length === item.totalTextLength);
    return complete ? item.text : readClientPlaneItemText(plane, view.session.id, item.id);
  }
  return undefined;
}

type ViewToolStatus = NonNullable<ClientViewItem['tool']>['status'];

/** Read the omitted prefix without admitting characters produced after the browse snapshot. */
export async function readFrozenClientPlaneItems(
  plane: Pick<InkClientPlane, 'readItem' | 'readHistoryEntry'>,
  sessionId: string,
  items: readonly HistoryItem[],
  signal?: AbortSignal,
): Promise<HistoryItem[]> {
  return Promise.all(items.map(async item => {
    const read = async (part: 'text' | 'input', length: number | undefined): Promise<string | undefined> => {
      if (length === undefined) return undefined;
      const text = await readClientPlaneItemText(plane, sessionId, item.historyItemId ?? item.id, part,
        item.historyItemId !== undefined, { length, signal,
          ...(part === 'text' ? { textRevision: item.textRevision ?? 0, outputState: item.outputState } : {}),
        });
      return text;
    };
    const text = await read('text', item.totalTextLength);
    const inputText = await read('input', item.totalInputLength);
    if (text === undefined && inputText === undefined) return item;
    if (item.type !== 'tool_group' && text !== undefined && text.slice(item.textOffset ?? 0) !== item.text) {
      throw new Error('Frozen transcript content changed during the read.');
    }
    if (item.type === 'tool_group') return { ...item, totalTextLength: undefined, totalInputLength: undefined,
      tools: item.tools.map(tool => ({ ...tool,
        ...(text !== undefined ? { output: text } : {}),
        ...(inputText !== undefined ? { input: { preview: inputText }, inputText, preview: inputText } : {}),
      })) };
    return { ...item, ...(text !== undefined ? { text } : {}), textOffset: 0, totalTextLength: undefined };
  }));
}

/** Load the current conversation only when the user opens transcript history. */
export async function readClientPlaneHistory(
  plane: Pick<InkClientPlane, 'readItem' | 'readHistory' | 'readHistoryEntry'>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<HistoryItem[]> {
  if (!plane.readHistory) throw new Error('Complete transcript history is unavailable.');
  const pages: HistoryItem[][] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let revision: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await plane.readHistory(sessionId, { cursor, limit: 100 });
    revision ??= page.revision;
    if (page.revision !== revision) throw new Error('History changed during loading; reopen transcript and try again.');
    const items: HistoryItem[] = [];
    for (const item of page.items) {
      signal?.throwIfAborted();
      const text = item.totalTextLength !== undefined && item.totalTextLength > item.text.length
        ? await readClientPlaneItemText(plane, sessionId, item.id, 'text', true, { length: item.totalTextLength, signal }) : item.text;
      const inputText = item.tool?.totalInputLength !== undefined && item.tool.totalInputLength > (item.tool.inputText?.length ?? 0)
        ? await readClientPlaneItemText(plane, sessionId, item.id, 'input', true,
          { length: item.tool.totalInputLength, signal }) : item.tool?.inputText;
      const [mapped] = clientViewToHistoryItems([{ ...item, text, textOffset: 0, totalTextLength: undefined,
        ...(item.tool ? { tool: { ...item.tool, inputText, totalInputLength: undefined } } : {}),
      }]);
      if (mapped) items.push({ ...mapped, historyItemId: item.id });
    }
    pages.push(items);
    cursor = page.nextCursor;
    if (cursor !== undefined && cursors.has(cursor)) throw new Error('History paging did not advance.');
    if (cursor !== undefined) cursors.add(cursor);
  } while (cursor !== undefined);
  signal?.throwIfAborted();
  return pages.reverse().flat();
}

const TOOL_STATUS_MAP: Record<ViewToolStatus, ToolCallStatus> = {
  running: RenderToolStatus.Executing,
  success: RenderToolStatus.Success,
  error: RenderToolStatus.Error,
  cancelled: RenderToolStatus.Cancelled,
  awaiting_approval: RenderToolStatus.AwaitingApproval,
};

/** Phases the product loop treats as an interrupted round. */
const INTERRUPTED_RUN_PHASES = new Set(['cancelled', 'interrupted']);

function interruptedPlaneResult(sessionId: string): KodaXResult {
  return {
    success: false,
    interrupted: true,
    signal: 'BLOCKED',
    lastText: '',
    messages: [],
    sessionId,
  };
}

/** Client-minted input identity; withdraw targets it while the input is queued. */
export function mintInkInputId(): string {
  return `ink-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const CHAIN_POLL_INTERVAL_MS = 100;
/** How long a queued input waits for its run before the round gives up. */
const QUEUED_RUN_WAIT_MS = 10_000;
/** Grace window after a terminal run for the Host to start a continuation. */
const CONTINUATION_WINDOW_MS = 600;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function pollActiveRun(
  plane: Pick<InkClientPlane, 'activeRun'>,
  sessionId: string,
  accept: (runId: string) => boolean,
  timeoutMs: number,
  bail?: () => boolean,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (bail?.()) return undefined;
    const active = await plane.activeRun(sessionId);
    if (bail?.()) return undefined;
    if (active !== undefined && accept(active)) return active;
    if (Date.now() >= deadline) return undefined;
    await sleep(CHAIN_POLL_INTERVAL_MS);
  }
}

/** Session Stop reuses one request identity across retries and never settles the Run locally. */
export function bindClientPlaneSessionStop(input: RuntimeStopCallbacks & { plane: InkClientPlane; sessionId: string },
  currentRun: () => string | undefined): { settled: (outcome: ClientRoundOutcome, runId: string) => void; close: () => void } {
  let target: ClientSessionCancelInput | undefined;
  let pending: Promise<{ state: 'unknown' | 'confirmed' }> | undefined;
  let accepted = false;
  let confirmed = false;
  let terminalOutcome: { runId: string; phase: string } | undefined;
  const confirm = (outcome: string): void => {
    if (accepted && !confirmed) { confirmed = true; input.onStopState?.('confirmed', outcome); }
  };
  input.onStopControl?.({ request: () => {
    if (pending) return pending;
    const expectedRunId = currentRun();
    if (!target && !expectedRunId) return Promise.reject(new Error('No active Run is available to stop.'));
    target ??= { sessionId: input.sessionId, expectedRunId: expectedRunId!, requestId: mintInkInputId() };
    input.onStopState?.('requesting');
    pending = input.plane.cancelSession(target).then(receipt => {
      accepted = true;
      input.onStopState?.('accepted');
      const stopped = receipt.receipts.find(item => item.runId === target!.expectedRunId);
      if (stopped?.state === 'confirmed') confirm(stopped.outcome);
      else if (terminalOutcome?.runId === target!.expectedRunId) confirm(terminalOutcome.phase);
      return { state: receipt.receipts.every(item => item.state === 'confirmed') ? 'confirmed' as const : 'unknown' as const };
    }).catch((error: unknown) => {
      input.onStopState?.('rejected', error instanceof Error ? error.message : String(error));
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  } });
  return {
    settled: (outcome, runId) => {
      if (target && target.expectedRunId !== runId) return;
      if (['completed', 'failed', 'interrupted', 'cancelled'].includes(outcome.phase)) {
        terminalOutcome = { runId, phase: outcome.phase };
        confirm(outcome.phase);
      }
    },
    close: () => input.onStopControl?.(undefined),
  };
}

/** Raised when the client detaches from a live Host run (e.g. switching sessions) without stopping it. */
export class ClientRunDetachedError extends Error {
  override readonly name = 'ClientRunDetachedError';
  constructor() {
    super('Detached from running Host session');
  }
}

export function isClientRunDetachedError(error: unknown): boolean {
  return error instanceof ClientRunDetachedError || (error instanceof Error && error.name === 'ClientRunDetachedError');
}

async function awaitRunWithDetach(
  plane: Pick<InkClientPlane, 'awaitRun'>,
  sessionId: string,
  runId: string,
  detachSignal?: AbortSignal,
): Promise<ClientRoundOutcome> {
  if (!detachSignal) return plane.awaitRun(sessionId, runId);
  if (detachSignal.aborted) throw new ClientRunDetachedError();
  const pending = plane.awaitRun(sessionId, runId, detachSignal);
  return new Promise<ClientRoundOutcome>((resolve, reject) => {
    const onDetach = () => {
      pending.catch(() => undefined);
      reject(new ClientRunDetachedError());
    };
    detachSignal.addEventListener('abort', onDetach, { once: true });
    pending.then(
      (outcome) => {
        detachSignal.removeEventListener('abort', onDetach);
        resolve(outcome);
      },
      (error: unknown) => {
        detachSignal.removeEventListener('abort', onDetach);
        reject(detachSignal.aborted ? new ClientRunDetachedError() : error);
      },
    );
  });
}

/** Follow an already accepted command and its queued continuations without submitting it again. */
export async function followClientPlaneRun(input: {
  readonly plane: InkClientPlane;
  readonly sessionId: string;
  readonly runId: string;
  readonly abortSignal?: AbortSignal;
  /** Detach client waiting without stopping the Host run (used when switching sessions mid-run). */
  readonly detachSignal?: AbortSignal;
  /** Read the Run already displayed to the user synchronously at interruption. */
  readonly getDisplayedRunId?: () => string | undefined;
  /** Each Run this follows, once it ends. */
  readonly onRunSettled?: (runId: string, outcome: ClientRoundOutcome) => void;
} & RuntimeStopCallbacks): Promise<KodaXResult> {
  let currentRunId = input.runId;
  const sessionStop = bindClientPlaneSessionStop(input, () => input.getDisplayedRunId?.() ?? currentRunId);
  const aborted = (): boolean => input.abortSignal?.aborted === true;
  const detached = (): boolean => input.detachSignal?.aborted === true;
  const stopPolling = (): boolean => aborted() || detached();
  let stopping: Promise<void> | undefined;
  const stop = (): void => {
    const runId = input.getDisplayedRunId?.() ?? currentRunId;
    currentRunId = runId;
    stopping = input.plane.stop(runId).then((receipt) => {
      if (receipt?.accepted === false) {
        emitKodaXDiagnostic({ source: 'client.plane', level: 'warn',
          message: `The Host did not accept the stop request for run ${runId}.` });
      }
    }).catch((error: unknown) => {
      emitKodaXDiagnostic({ source: 'client.plane', level: 'warn',
        message: `The stop request for run ${runId} failed.`, detail: error });
    });
  };
  input.abortSignal?.addEventListener('abort', stop, { once: true });
  try {
    if (detached()) throw new ClientRunDetachedError();
    if (input.abortSignal?.aborted) stop();
    let outcome: ClientRoundOutcome;
    for (;;) {
      const awaitedRunId = currentRunId;
      outcome = await awaitRunWithDetach(input.plane, input.sessionId, awaitedRunId, input.detachSignal);
      if (detached()) throw new ClientRunDetachedError();
      sessionStop.settled(outcome, awaitedRunId);
      input.onRunSettled?.(awaitedRunId, outcome);
      const continuation = await pollActiveRun(input.plane, input.sessionId,
        (runId) => runId !== currentRunId, CONTINUATION_WINDOW_MS, stopPolling);
      if (detached()) throw new ClientRunDetachedError();
      if (aborted()) {
        await stopping;
        if (currentRunId !== awaitedRunId) continue;
        break;
      }
      if (continuation === undefined) break;
      currentRunId = continuation;
    }
    if (outcome.error !== undefined) throw outcomeError({ ...outcome, error: outcome.error });
    if (outcome.result !== undefined) return outcome.result;
    if (INTERRUPTED_RUN_PHASES.has(outcome.phase)) return interruptedPlaneResult(input.sessionId);
    throw new Error(outcome.error ?? `Run ${currentRunId} ended in phase '${outcome.phase}' without a result.`);
  } finally {
    sessionStop.close();
    input.abortSignal?.removeEventListener('abort', stop);
  }
}

/** Submit one input, following its Run and the Host's queued continuations. */
export async function runClientPlaneRound(input: {
  readonly plane: InkClientPlane;
  readonly submit?: InkClientPlane['submit'];
  readonly sessionId: string;
  readonly prompt: string;
  readonly abortSignal?: AbortSignal;
  /** Detach client waiting without stopping or withdrawing the Host run (used when switching sessions mid-run). */
  readonly detachSignal?: AbortSignal;
  /** Read the Run already displayed to the user synchronously at interruption. */
  readonly getDisplayedRunId?: () => string | undefined;
  readonly inputArtifacts?: readonly KodaXInputArtifact[];
  /** Called just before the submission leaves, so the caller can echo the input at once. */
  readonly onSubmitting?: (input: PendingClientEchoInput) => void;
  /** Each Run this follows, once it ends. */
  readonly onRunSettled?: (runId: string, outcome: ClientRoundOutcome) => void;
} & RuntimeStopCallbacks): Promise<KodaXResult> {
  const inputId = mintInkInputId();
  input.onSubmitting?.({ inputId, text: input.prompt });
  const aborted = (): boolean => input.abortSignal?.aborted === true;
  const detached = (): boolean => input.detachSignal?.aborted === true;
  const stopPolling = (): boolean => aborted() || detached();
  let stopping: Promise<unknown> | undefined;
  let withdrawalError: Error | undefined;
  const stopRun = (runId: string | undefined): void => {
    if (runId !== undefined) {
      stopping = input.plane.stop(runId).then(
        (receipt) => {
          if (receipt?.accepted === false) {
            emitKodaXDiagnostic({
              source: 'client.plane',
              level: 'warn',
              message: `The Host did not accept the stop request for run ${runId}.`,
            });
          }
        },
        (error: unknown) => {
          emitKodaXDiagnostic({
            source: 'client.plane',
            level: 'warn',
            message: `The stop request for run ${runId} failed.`,
            detail: error,
          });
        },
      );
    } else {
      stopping = input.plane.withdraw(input.sessionId, inputId).then(restored => {
        if (restored === undefined) throw new Error('Input withdrawal was not confirmed; it may still run.');
      }).catch((error: unknown) => {
        withdrawalError = error instanceof Error ? error : new Error(String(error));
        emitKodaXDiagnostic({
          source: 'client.plane',
          level: 'warn',
          message: `The withdraw request for input ${inputId} failed; the queued input may still run.`,
          detail: error,
        });
      });
    }
  };
  const accepted = await (input.submit ?? input.plane.submit)({
    sessionId: input.sessionId,
    text: input.prompt,
    inputId,
    ...(input.inputArtifacts !== undefined && input.inputArtifacts.length > 0
      ? { inputArtifacts: input.inputArtifacts }
      : {}),
  });
  if (accepted.state === 'dropped' || accepted.state === 'withdrawn') {
    throw new Error(
      `The Host ${accepted.state} the input; resubmit with a new input id.`,
    );
  }
  let currentRunId = accepted.runId;
  const sessionStop = bindClientPlaneSessionStop(input, () => input.getDisplayedRunId?.() ?? currentRunId);
  let lastOutcome: ClientRoundOutcome | undefined;
  const stop = (): void => {
    if (currentRunId !== undefined) currentRunId = input.getDisplayedRunId?.() ?? currentRunId;
    stopRun(currentRunId);
  };
  input.abortSignal?.addEventListener('abort', stop, { once: true });
  try {
    if (detached()) throw new ClientRunDetachedError();
    if (aborted()) stopRun(currentRunId);
    for (;;) {
      if (currentRunId === undefined) {
        currentRunId = await pollActiveRun(
          input.plane,
          input.sessionId,
          () => true,
          QUEUED_RUN_WAIT_MS,
          stopPolling,
        );
        if (currentRunId === undefined) {
          if (detached()) throw new ClientRunDetachedError();
          if (aborted()) {
            await stopping;
            if (withdrawalError) throw withdrawalError;
            return interruptedPlaneResult(input.sessionId);
          }
          // The input never started; take it back so it cannot run later
          // after the caller has already surfaced the failure. A failed
          // withdraw must not be silent: the input would stay runnable
          // while the caller believes it was taken back.
          let withdrawNote = '';
          try {
            await input.plane.withdraw(input.sessionId, inputId);
          } catch (error: unknown) {
            withdrawNote = ` The take-back after the timeout also failed (${error instanceof Error ? error.message : String(error)}); the input may still run from the Host queue.`;
            emitKodaXDiagnostic({
              source: 'client.plane',
              level: 'warn',
              message: `The withdraw request for input ${inputId} failed after the queued input never started.`,
              detail: error,
            });
          }
          throw new Error(
            `The queued input did not start a run within the wait window.${withdrawNote}`,
          );
        }
      }
      const awaitedRunId = currentRunId;
      lastOutcome = await awaitRunWithDetach(input.plane, input.sessionId, awaitedRunId, input.detachSignal);
      if (detached()) throw new ClientRunDetachedError();
      sessionStop.settled(lastOutcome, awaitedRunId);
      input.onRunSettled?.(awaitedRunId, lastOutcome);
      const continuation = await pollActiveRun(
        input.plane,
        input.sessionId,
        (runId) => runId !== currentRunId,
        CONTINUATION_WINDOW_MS,
        stopPolling,
      );
      if (detached()) throw new ClientRunDetachedError();
      if (aborted()) {
        await stopping;
        if (currentRunId !== awaitedRunId) continue;
        break;
      }
      if (continuation === undefined) break;
      currentRunId = continuation;
    }
    const outcome = lastOutcome;
    if (outcome === undefined) throw new Error('The client-plane round ended without a run outcome.');
    if (outcome.error !== undefined) throw outcomeError({ ...outcome, error: outcome.error });
    if (outcome.result !== undefined) return outcome.result;
    if (INTERRUPTED_RUN_PHASES.has(outcome.phase)) {
      return interruptedPlaneResult(input.sessionId);
    }
    throw new Error(outcome.error ?? `Run ${currentRunId} ended in phase '${outcome.phase}' without a result.`);
  } finally {
    sessionStop.close();
    input.abortSignal?.removeEventListener('abort', stop);
  }
}

const LIVE_RUN_PHASES = new Set([
  'queued',
  'running',
  'waiting_agent',
  'recovering',
  'waiting_permission',
  'waiting_user_input',
]);

/** First run in a live phase; run lists are ordered oldest-first. */
export function firstActiveRunId(
  runs: readonly { readonly runId: string; readonly phase: string }[],
): string | undefined {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index]!;
    if (LIVE_RUN_PHASES.has(run.phase)) return run.runId;
  }
  return undefined;
}

/** Active run id from the view's run list, or undefined when idle. */
export function viewRunsActive(
  view: Pick<ClientSessionView, 'runs'>,
): string | undefined {
  return firstActiveRunId(view.runs);
}

/** Adapter-side memo entry: reuse the mapped item while the fingerprint holds. */
export interface ClientViewItemMemo {
  readonly entries: Map<string, { fingerprint: string; item: HistoryItem }>;
}

/** djb2 over the string — content-sensitive, cheap, stable across pushes. */
function textHash(value: string | undefined): number {
  if (value === undefined) return -1;
  let hash = 5381;
  for (let index = 0; index < value.length; index += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(index)) | 0;
  }
  return hash;
}

function itemFingerprint(item: ClientViewItem): string {
  return [
    item.type,
    item.outputId ?? '',
    item.outputState ?? '',
    item.textRevision ?? 0,
    `${item.text.length}:${textHash(item.text)}`,
    item.compactText === undefined
      ? '-'
      : `${item.compactText.length}:${textHash(item.compactText)}`,
    item.icon ?? '',
    item.sidecar?.verdict ?? '',
    item.sidecar?.delivery ?? '',
    item.tool?.status ?? '',
    item.tool?.progress ?? '',
    item.tool?.progressValue ?? '',
    item.tool?.progressTotal ?? '',
    item.tool?.endedAt ?? 0,
    item.endedAt ?? 0,
    item.tool?.inputText === undefined
      ? '-'
      : `${item.tool.inputText.length}:${textHash(item.tool.inputText)}`,
    item.totalTextLength ?? -1,
    item.textOffset ?? 0,
    item.tool?.totalInputLength ?? -1,
  ].join('|');
}

/** Suffix the Host adds when a bounded item was sliced; readItem pages the rest. */
const TRUNCATED_SUFFIX = '\n[truncated]';
/** True when the view text is a bounded slice of a longer item. */
export function hasBoundedItemText(text: string): boolean {
  return text.endsWith(TRUNCATED_SUFFIX);
}


function boundedText(item: ClientViewItem): string {
  return item.totalTextLength !== undefined && item.totalTextLength > item.text.length
    ? `${item.text}${TRUNCATED_SUFFIX}`
    : item.text;
}

/** A Run's `Worked for …` line and the item it follows. */
export interface RunSummaryLine {
  readonly item: HistoryItem;
  /** The Run's last item while the view still named its Run. */
  afterItemId?: string;
}

/**
 * Remember each Run's last item while the view still names its Run. Saved
 * items lose their Run id once the next Run starts while a tool item may keep
 * it, so the anchor only moves forward and the line stays under the answer.
 */
export function trackRunSummaryAnchors(
  summaries: ReadonlyMap<string, RunSummaryLine>,
  items: readonly ClientViewItem[],
): void {
  if (summaries.size === 0) return;
  const indexById = new Map(items.map((item, index) => [item.id, index]));
  items.forEach((item, index) => {
    const line = item.sourceRunId === undefined ? undefined : summaries.get(item.sourceRunId);
    if (!line) return;
    const anchor = line.afterItemId === undefined ? undefined : indexById.get(line.afterItemId);
    if (anchor === undefined || index > anchor) line.afterItemId = item.id;
  });
}

/**
 * Map the Host's display items onto the Ink render model (types align by
 * design). Streaming marks only the TRAILING assistant item — the item the
 * active run is appending to. Pass a `memo` (kept across calls by the
 * observer) so unchanged items keep their HistoryItem identity and the
 * memoized renderers skip re-rendering the whole transcript per delta.
 */
export function clientViewToHistoryItems(
  items: readonly ClientViewItem[],
  options: {
    readonly activeRunId?: string;
    readonly memo?: ClientViewItemMemo;
    /** A line per ended Run, placed after the Run's last item. */
    readonly runSummaries?: ReadonlyMap<string, RunSummaryLine>;
  } = {},
): HistoryItem[] {
  const mapped = mapClientViewItems(items, options);
  const summaries = options.runSummaries;
  if (!summaries || summaries.size === 0) return mapped;
  const indexById = new Map(items.map((item, index) => [item.id, index]));
  const lastIndex = new Map<string, number>();
  items.forEach((item, index) => { if (item.sourceRunId && summaries.has(item.sourceRunId)) lastIndex.set(item.sourceRunId, index); });
  const after = new Map<number, HistoryItem>();
  for (const [runId, line] of summaries) {
    const index = (line.afterItemId === undefined ? undefined : indexById.get(line.afterItemId)) ?? lastIndex.get(runId);
    if (index !== undefined) after.set(index, line.item);
  }
  if (after.size === 0) return mapped;
  return mapped.flatMap((item, index) => (after.has(index) ? [item, after.get(index)!] : [item]));
}

function mapClientViewItems(
  items: readonly ClientViewItem[],
  options: { readonly activeRunId?: string; readonly memo?: ClientViewItemMemo },
): HistoryItem[] {
  const trailingAssistantIndex = options.activeRunId === undefined
    ? -1
    : findLastIndex(items, (item) => item.type === 'assistant');
  if (options.memo !== undefined) {
    // Prune entries whose items left the bounded view window (this also
    // clears the cache across session switches).
    const ids = new Set(items.map((item) => item.id));
    for (const id of options.memo.entries.keys()) {
      if (!ids.has(id)) options.memo.entries.delete(id);
    }
  }
  return items.map((item, index) => {
    const memoized = options.memo?.entries.get(item.id);
    const streamingThisItem = index === trailingAssistantIndex || (item.type === 'thinking'
      && item.endedAt === undefined && options.activeRunId !== undefined && item.sourceRunId === options.activeRunId);
    // The streaming position is part of the identity: when the run turns
    // terminal the same text must remap without the streaming marker.
    const fingerprint = `${streamingThisItem ? 'live' : 'done'}|${itemFingerprint(item)}`;
    if (
      memoized !== undefined
      && memoized.fingerprint === fingerprint
      && !streamingThisItem
    ) {
      return memoized.item;
    }
    const mapped = mapViewItem(item, streamingThisItem);
    options.memo?.entries.set(item.id, { fingerprint, item: mapped });
    return mapped;
  });
}

export interface PendingClientEchoInput {
  readonly inputId: string;
  readonly text: string;
}

/** A submitted input the Host view has not shown yet. */
export interface PendingClientEcho extends PendingClientEchoInput {
  readonly sessionId: string;
}

/** True once the view shows the input as a user item, inside a merged one, or in the queue. */
export function viewCarriesInput(
  view: Pick<ClientSessionView, 'items' | 'queue'>,
  inputId: string,
): boolean {
  return view.queue.some(entry => entry.inputId === inputId)
    || view.items.some(item => item.type === 'user'
      && (item.inputId === inputId || item.inputIds?.includes(inputId) === true));
}

/**
 * Append the submitted input while the Host view does not show it yet. The
 * Host adds the user item only after the Run starts (about a second on a cold
 * Host), so without this row the query looks lost. The id matches the Host
 * user item id, so the Host row takes its place without a remount.
 */
export function withPendingClientEcho(
  history: HistoryItem[],
  view: Pick<ClientSessionView, 'session' | 'items' | 'queue'>,
  echo: PendingClientEcho | undefined,
): HistoryItem[] {
  if (echo === undefined || view.session.id !== echo.sessionId || viewCarriesInput(view, echo.inputId)) {
    return history;
  }
  return [...history, {
    id: `${echo.sessionId}:input:${echo.inputId}`,
    type: 'user',
    text: echo.text,
    inputId: echo.inputId,
    timestamp: Date.now(),
    isSessionUiOnly: true,
  }];
}

function findLastIndex(
  items: readonly ClientViewItem[],
  predicate: (item: ClientViewItem) => boolean,
): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index]!)) return index;
  }
  return -1;
}

function mapViewItem(item: ClientViewItem, streaming: boolean): HistoryItem {
  const base = {
    id: item.id,
    ...(item.outputId !== undefined ? { outputId: item.outputId } : {}),
    ...(item.outputState !== undefined ? { outputState: item.outputState } : {}),
    ...(item.textRevision !== undefined ? { textRevision: item.textRevision } : {}),
    ...(item.inputId !== undefined ? { inputId: item.inputId } : {}),
    timestamp: item.timestamp ?? 0,
    isSessionUiOnly: true,
    ...(item.textOffset !== undefined ? { textOffset: item.textOffset } : {}),
    ...(item.totalTextLength !== undefined ? { totalTextLength: item.totalTextLength } : {}),
    ...(item.tool?.totalInputLength !== undefined ? { totalInputLength: item.tool.totalInputLength } : {}),
  };
  if (item.type === 'tool' && item.tool) {
    const tool: ToolCall = {
      id: item.tool.callId,
      name: item.tool.name,
      status: TOOL_STATUS_MAP[item.tool.status],
      ...(item.tool.inputText !== undefined ? {
        input: { preview: item.tool.inputText }, preview: item.tool.inputText, inputText: item.tool.inputText,
      } : {}),
      ...(item.text.length > 0 ? { output: boundedText(item) } : {}),
      ...(item.tool.progress !== undefined
        ? { progressLines: [formatToolProgressLine(item.tool.progress, item.tool.progressValue, item.tool.progressTotal)] }
        : {}),
      startTime: item.tool.startedAt ?? item.timestamp ?? 0,
      ...(item.tool.endedAt !== undefined ? { endTime: item.tool.endedAt } : {}),
    };
    return { ...base, type: 'tool_group' as const, tools: [tool] };
  }
  if (item.type === 'assistant') {
    return {
      ...base,
      type: 'assistant' as const,
      text: item.text,
      ...(item.compactText !== undefined ? { compactText: item.compactText } : {}),
      ...(streaming ? { isStreaming: true } : {}),
    };
  }
  if (item.type === 'sidecar') return {
    ...base, type: 'sidecar', text: item.text,
    ...(item.sidecar?.verdict ? { verdict: item.sidecar.verdict } : {}),
    ...(item.sidecar?.delivery ? { delivery: item.sidecar.delivery } : {}),
  };
  if (item.type === 'thinking') return {
    ...base, type: 'thinking', text: item.text,
    ...(item.compactText !== undefined ? { compactText: item.compactText } : {}),
    ...(item.endedAt !== undefined ? { endedAt: item.endedAt } : {}),
    ...(streaming ? { isStreaming: true } : {}),
  };
  return {
    ...base,
    type: item.type as Exclude<ClientViewItem['type'], 'tool' | 'assistant' | 'thinking'>,
    text: item.text,
    ...(item.compactText !== undefined ? { compactText: item.compactText } : {}),
    ...(item.icon !== undefined ? { icon: item.icon } : {}),
  };
}

/**
 * FEATURE_298 T17 — the dialog surface the plane drives. Ink binds these to
 * its existing askUser/permission dialog implementations; tests inject fakes.
 */
export interface ClientPlaneDialogSurface {
  readonly question: (
    options: AskUserQuestionOptions,
    signal?: AbortSignal,
  ) => Promise<AskUserAnswer | AskUserUnanswered>;
  readonly questionMulti: (
    options: AskUserMultiOptions,
    signal?: AbortSignal,
  ) => Promise<Record<string, AskUserAnswer> | AskUserUnanswered | undefined>;
  readonly questionInput: (
    options: { readonly question: string; readonly default?: string },
    signal?: AbortSignal,
  ) => Promise<string | AskUserUnanswered | undefined>;
  readonly permission: (
    options: ClientPermissionInteractionOptions,
    signal?: AbortSignal,
  ) => Promise<ConfirmResult>;
}

function skippedQuestionResponse(answer: unknown): Extract<ClientInteractionResponse, { kind: 'skip' }> {
  return isAskUserUnanswered(answer) && answer.reason === 'non_interactive'
    ? { kind: 'skip', reason: 'non_interactive' } : { kind: 'skip' };
}

/**
 * Answer one pending Host interaction through the dialog surface and forward
 * the typed response; first valid answer wins Host-side, so a late dialog
 * result simply resolves as `false`.
 */
export async function answerClientPlaneInteraction(
  plane: Pick<InkClientPlane, 'respondInteraction'>,
  interaction: ClientInteraction,
  surface: ClientPlaneDialogSurface,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let response: ClientInteractionResponse;
  switch (interaction.kind) {
    case 'question': {
      const answer = await surface.question(interaction.options, signal);
      if (isAskUserUnanswered(answer) && answer.reason === 'timeout') return false;
      response = isAskUserUnanswered(answer) || answer === CANCELLED_TOOL_RESULT_MESSAGE
        ? skippedQuestionResponse(answer)
        : { kind: 'question', answer };
      break;
    }
    case 'question_multi': {
      const answers = await surface.questionMulti(interaction.options, signal);
      if (isAskUserUnanswered(answers) && answers.reason === 'timeout') return false;
      response = isAskUserUnanswered(answers) || answers === undefined
        ? skippedQuestionResponse(answers)
        : { kind: 'question_multi', answers };
      break;
    }
    case 'question_input': {
      const text = await surface.questionInput(interaction.options, signal);
      if (isAskUserUnanswered(text) && text.reason === 'timeout') return false;
      response = isAskUserUnanswered(text) || text === undefined
        ? skippedQuestionResponse(text)
        : { kind: 'question_input', text };
      break;
    }
    case 'permission': {
      const result = await surface.permission(interaction.options, signal);
      const decision = resolveReplRuntimePermissionDecision(
        {
          id: interaction.requestId,
          toolName: interaction.options.toolName,
          ...(interaction.options.toolCallId !== undefined
            ? { toolCallId: interaction.options.toolCallId }
            : {}),
          input: {},
          ...(interaction.options.reason !== undefined
            ? { reason: interaction.options.reason }
            : {}),
          ...(interaction.options.risk !== undefined ? { risk: interaction.options.risk } : {}),
          ...(interaction.options.executionCwd !== undefined
            ? { executionCwd: interaction.options.executionCwd }
            : {}),
          ...(interaction.options.grantSuggestions !== undefined
            ? { grantSuggestions: interaction.options.grantSuggestions }
            : {}),
        },
        result,
      );
      response = { kind: 'permission', decision };
      break;
    }
    case 'handoff':
      // REPL UI does not render handoff cards yet; leave unanswered for attached clients.
      return false;
  }
  // Observation cleanup is not a user cancellation or permission decision.
  if (signal?.aborted) return false;
  return plane.respondInteraction(interaction.requestId, response);
}
