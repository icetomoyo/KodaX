/**
 * Serves v2 subscriptions to a single child actor's conversation (`view.subscribe`
 * with `target: { kind: 'actor', sessionId, actorPath }`, FEATURE_324 U13).
 *
 * Projects `AgentDetail` (turns, objectives, live progress, outputs, errors, and
 * mailbox messages) into the same `ViewItem` shape used by Session views, diffs
 * changes with `diffSessionView`, and wakes immediately on actor events.
 */
import { randomUUID } from 'node:crypto';
import type { AgentDetail, AgentEvent, AgentTurn } from '@kodax-ai/agent';

import { hostRpcNotification, newHostIncident, type HostIncident } from '../host-protocol/codec.js';
import type { ActorView, LocalActorView, ViewItem } from '../host-protocol/view.js';
import { diffSessionView, type SyncItem, type SyncView } from '../host-protocol/view-sync.js';
import type { HostViewSubscription } from './host-view.js';

type View = SyncView<SyncItem>;

const WAIT_STEP_MS = 1500;
export const MAX_ITEM_TEXT_LEN = 32_768;

function utcMs(value: string | undefined): number {
  if (!value) return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

function boundText(text: string): { text: string; textTotal?: number } {
  if (text.length <= MAX_ITEM_TEXT_LEN) return { text };
  return {
    text: text.slice(-MAX_ITEM_TEXT_LEN),
    textTotal: text.length,
  };
}

function actorStatusFromTurns(turns: readonly AgentTurn[]): 'running' | 'done' | 'failed' | 'stopped' {
  const latest = turns.at(-1);
  if (!latest) return 'done';
  if (latest.state === 'accepted' || latest.state === 'running') return 'running';
  if (latest.state === 'failed') return 'failed';
  if (latest.state === 'interrupted') return 'stopped';
  return 'done';
}

/** Projects a Runtime `AgentDetail` into a v2 `ActorView` reusing `ViewItem` items. */
export function buildActorView(detail: AgentDetail): ActorView {
  const turns = [...detail.turns].sort((a, b) => a.sequence - b.sequence);
  const items: ViewItem[] = [];

  const directMessages = detail.mailbox.filter(
    message => message.kind === 'message' && message.recipientPath === detail.actor.path,
  );
  const messagesByTurn = new Map<string, typeof directMessages>();
  const orphanMessages: typeof directMessages = [];
  for (const message of directMessages) {
    if (message.turnId) {
      const list = messagesByTurn.get(message.turnId) ?? [];
      list.push(message);
      messagesByTurn.set(message.turnId, list);
    } else {
      orphanMessages.push(message);
    }
  }

  for (const turn of turns) {
    const isRunning = turn.state === 'accepted' || turn.state === 'running';
    if (turn.objective.trim()) {
      items.push({
        id: `actor:${turn.turnId}:objective`,
        type: 'user',
        state: 'settled',
        ...boundText(turn.objective),
        at: utcMs(turn.createdAt),
      });
    }

    const turnMessages = messagesByTurn.get(turn.turnId) ?? [];
    for (const message of turnMessages) {
      items.push({
        id: `actor:msg:${message.messageId}`,
        type: 'user',
        state: 'settled',
        ...boundText(message.content),
        at: utcMs(message.createdAt),
      });
    }

    const progressList = turn.progress ?? [];
    for (let i = 0; i < progressList.length; i += 1) {
      const entry = progressList[i]!;
      const isLastLive = isRunning && i === progressList.length - 1;
      items.push({
        id: `actor:${turn.turnId}:progress:${entry.sequence}`,
        type: 'info',
        state: isLastLive ? 'live' : 'settled',
        ...boundText(entry.summary),
        at: utcMs(entry.createdAt),
      });
    }

    if (turn.output && turn.output.trim()) {
      items.push({
        id: `actor:${turn.turnId}:output`,
        type: 'assistant',
        state: isRunning ? 'live' : 'settled',
        ...boundText(turn.output),
        at: utcMs(turn.completedAt ?? turn.startedAt ?? turn.createdAt),
      });
    }

    if (turn.error && turn.error.trim()) {
      items.push({
        id: `actor:${turn.turnId}:error`,
        type: 'error',
        state: 'settled',
        ...boundText(turn.error),
        at: utcMs(turn.completedAt ?? turn.createdAt),
      });
    }
  }

  for (const message of orphanMessages) {
    items.push({
      id: `actor:msg:${message.messageId}`,
      type: 'user',
      state: 'settled',
      ...boundText(message.content),
      at: utcMs(message.createdAt),
    });
  }

  const latestTurn = turns.at(-1);
  const status = actorStatusFromTurns(turns);
  const activeTurnId = latestTurn && (latestTurn.state === 'accepted' || latestTurn.state === 'running')
    ? latestTurn.turnId
    : undefined;

  return {
    items,
    actor: {
      path: detail.actor.path,
      taskName: detail.actor.taskName,
      kind: detail.actor.kind,
      state: detail.actor.state,
      ...(detail.actor.parentPath ? { parentPath: detail.actor.parentPath } : {}),
      createdAt: utcMs(detail.actor.createdAt),
      updatedAt: utcMs(detail.actor.updatedAt),
    },
    status,
    ...(activeTurnId ? { activeTurnId } : {}),
  };
}

export interface HostActorViewSource {
  read(): Promise<AgentDetail>;
  waitEvent(afterSequence: number | undefined, timeoutMs: number, signal: AbortSignal): Promise<AgentEvent | undefined>;
}

interface Stream {
  readonly subscriptionId: string;
  readonly actorPath: string;
  readonly source: HostActorViewSource;
  readonly abort: AbortController;
  readonly epoch: string;
  copy?: { seq: number; view: View };
  answered: boolean;
  pending?: View;
  ended?: { readonly reason: string; readonly incidentId?: string };
}

export interface HostActorViewStreamsOptions {
  readonly contract: typeof ActorView | typeof LocalActorView;
  readonly send: (frame: string) => void;
  readonly congested: () => boolean;
  readonly onInternalError: (method: string, error: unknown, incident: HostIncident) => void;
}

export interface HostActorViewStreams {
  subscribe(subscriptionId: string, actorPath: string, source: HostActorViewSource): Promise<HostViewSubscription>;
  unsubscribe(subscriptionId: string): void;
  drained(): void;
  close(): void;
}

export function createHostActorViewStreams(options: HostActorViewStreamsOptions): HostActorViewStreams {
  const streams = new Map<string, Stream>();

  const notify = (method: string, params: Readonly<Record<string, unknown>>): void => {
    options.send(JSON.stringify(hostRpcNotification(method, params)));
  };

  const parse = (detail: AgentDetail): View => options.contract.parse(buildActorView(detail)) as View;

  const flush = (stream: Stream): void => {
    const { copy, pending } = stream;
    if (copy === undefined || pending === undefined || !stream.answered || options.congested()) return;
    stream.pending = undefined;
    const ops = diffSessionView(copy.view, pending);
    if (ops.length === 0) return;
    copy.seq += 1;
    copy.view = pending;
    notify('view.patch', { subscriptionId: stream.subscriptionId, epoch: stream.epoch, seq: copy.seq, ops });
  };

  const release = (stream: Stream): void => {
    stream.abort.abort();
    if (streams.get(stream.subscriptionId) === stream) streams.delete(stream.subscriptionId);
  };

  const fail = (stream: Stream, error: unknown): void => {
    if (stream.abort.signal.aborted || streams.get(stream.subscriptionId) !== stream) return;
    const incident = newHostIncident();
    options.onInternalError('view.subscribe', error, incident);
    release(stream);
    const closed = { reason: 'internal', incidentId: incident.incidentId };
    if (stream.answered) notify('view.closed', { subscriptionId: stream.subscriptionId, ...closed });
    else stream.ended = closed;
  };

  const followLoop = async (stream: Stream): Promise<void> => {
    let afterSequence: number | undefined;
    while (!stream.abort.signal.aborted && streams.get(stream.subscriptionId) === stream) {
      let event: AgentEvent | undefined;
      try {
        event = await stream.source.waitEvent(afterSequence, WAIT_STEP_MS, stream.abort.signal);
      } catch (error: unknown) {
        if (stream.abort.signal.aborted) return;
        fail(stream, error);
        return;
      }
      if (stream.abort.signal.aborted || streams.get(stream.subscriptionId) !== stream) return;
      if (event) {
        afterSequence = event.sequence;
        if (event.actorPath !== stream.actorPath) continue;
      }
      try {
        const detail = await stream.source.read();
        if (stream.abort.signal.aborted || streams.get(stream.subscriptionId) !== stream) return;
        stream.pending = parse(detail);
        flush(stream);
      } catch (error: unknown) {
        if (stream.abort.signal.aborted) return;
        fail(stream, error);
        return;
      }
    }
  };

  return {
    async subscribe(subscriptionId, actorPath, source) {
      const previous = streams.get(subscriptionId);
      if (previous) release(previous);
      const stream: Stream = {
        subscriptionId,
        actorPath,
        source,
        abort: new AbortController(),
        epoch: randomUUID(),
        answered: false,
      };
      streams.set(subscriptionId, stream);
      try {
        const initial = parse(await source.read());
        if (streams.get(subscriptionId) !== stream) {
          throw new Error('The subscription was replaced before its first view arrived.');
        }
        stream.copy = { seq: 0, view: initial };
        void followLoop(stream);
        return {
          answer: { subscriptionId, epoch: stream.epoch, seq: 0, snapshot: initial },
          answered() {
            stream.answered = true;
            if (stream.ended !== undefined) {
              notify('view.closed', { subscriptionId, ...stream.ended });
              return;
            }
            flush(stream);
          },
        };
      } catch (error: unknown) {
        release(stream);
        throw error;
      }
    },
    unsubscribe(subscriptionId) {
      const stream = streams.get(subscriptionId);
      if (stream) release(stream);
    },
    drained() {
      for (const stream of streams.values()) flush(stream);
    },
    close() {
      for (const stream of [...streams.values()]) release(stream);
    },
  };
}
