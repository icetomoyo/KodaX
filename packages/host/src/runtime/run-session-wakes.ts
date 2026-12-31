import { type ProductExecutionContext, withProductExecution } from '../product-execution-authorization.js';
import { type RuntimeRequester, sameRequester } from '../requester-identity.js';
import { ScheduleRequestError } from '../session-schedules.js';
import {
  MAX_SESSION_MESSAGE_CHARS,
  SESSION_WAKE_SOURCE,
  sessionMessageText,
  sessionWakeText,
  wakeTaskResultFields,
} from '../session-wake.js';
import { isSideId } from '../side-chat.js';
import { normalizeError } from './errors.js';
import type { RuntimeRunRecord, RuntimeTrustedStartRunInput } from './internal-types.js';
import { statusFromRecord } from './run-state.js';
import { MAX_LISTED_PEERS, requesterOf, scheduleInfo, sessionPeer } from './session-peers.js';
import type { RuntimeRunStatus } from './types.js';
import { isRecord } from './validation.js';
import { actorQueueId, emitKodaXDiagnostic, getMessageQueue } from '@kodax-ai/agent';
import {
  backgroundShellEndNotice,
  type KodaXMessage,
  type KodaXSessionMessages,
  type KodaXSessionSchedules,
  monitorLinesNotice,
  SessionBackgroundShells,
} from '@kodax-ai/coding';
import { type KodaXTaskResultMetadata } from '@kodax-ai/llm';
import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunAdmission } from './run-admission.js';

interface WakesDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly admission: ReturnType<typeof createRunAdmission>;
}

export function createRunSessionWakes(deps: Pick<RuntimeRunServiceDeps,
  'actorRegistry' | 'isClosed' | 'persistence' | 'runs' | 'sessionAdmission' | 'sessionManager'
  | 'sessionOperations' | 'sessionViews'
>, owners: WakesDependencies) {
  const { activeRunBySession, productQueue, sessionSchedules, wakeInbox } = owners.inputState;
  const { startRun } = owners.admission;

  const newestInMemorySessionRunStatus = (
    sessionId: string,
    requester: RuntimeRequester | undefined | 'any',
  ): RuntimeRunStatus | undefined => {
    const matches = (origin: RuntimeRequester | undefined) => requester === 'any' || sameRequester(origin, requester);
    const newest = [...deps.runs.values()].filter(run => run.sessionId === sessionId && matches(run.origin))
      .sort((a, b) => b.sessionOrder - a.sessionOrder)[0];
    return newest ? (deps.persistence.loadRunStatus(newest.runId)?.status ?? statusFromRecord(newest)) : undefined;
  };

  /** The Session's newest Run for this requester, or for anyone when requester is 'any'. */
  const lastSessionRunStatus = async (sessionId: string, requester: RuntimeRequester | undefined | 'any'): Promise<RuntimeRunStatus | undefined> => {
    const inMemory = newestInMemorySessionRunStatus(sessionId, requester);
    if (inMemory !== undefined) return inMemory;
    const matches = (origin: RuntimeRequester | undefined) => requester === 'any' || sameRequester(origin, requester);
    return (await deps.persistence.loadRunStatusesAsync())
      .map(run => run.status).filter(run => run.sessionId === sessionId && matches(run.origin))
      .sort((a, b) => (b.sessionOrder ?? 0) - (a.sessionOrder ?? 0))[0];
  };

  /**
   * How a wake's turn runs: on the leases the Session binds, or on the Host's
   * defaults when its turns ran on them. A Session whose turns ran on a key a
   * client lent per input waits for that client's next input.
   */
  const resolveWakeExecution = async (sessionId: string, requester: RuntimeRequester | undefined): Promise<ProductExecutionContext | undefined> => {
    const leased = await owners.inputState.wakeExecution?.(sessionId, requester);
    if (leased !== undefined) return leased;
    const last = await lastSessionRunStatus(sessionId, requester);
    if (last?.sideWakeWithHostDefaults === true) return undefined;
    throw Object.assign(new Error(last === undefined ? 'the first input in this Session'
      : 'the next input from the client that lends this Session its key'), { code: 'execution_binding_unavailable' });
  };

  /** Starts a turn for the wakes a Session may take now. Queued user input goes first and carries them. */
  const drainSessionWakes = (sessionId: string): Promise<void> => deps.sessionOperations.run(sessionId, async () => {
    if (deps.isClosed() || activeRunBySession.has(sessionId) || productQueue.list(sessionId).length > 0) return;
    const ready = wakeInbox.ready(sessionId);
    const first = ready[0];
    if (!first) return;
    if (!await deps.sessionManager.storage.load(sessionId)) { wakeInbox.release(sessionId); return; }
    // One requester per turn: the turn acts for whoever caused its wakes.
    const wakes = ready.filter(wake => sameRequester(wake.requester, first.requester));
    const ids = wakes.map(wake => wake.id);
    const runId = 'run_' + createHash('sha256').update(`session-wake:${sessionId}:${first.id}`).digest('hex');
    if (deps.persistence.loadRunStatus(runId)) { wakeInbox.delivered(sessionId, ids, true); return; }
    let execution: ProductExecutionContext | undefined;
    try { execution = await resolveWakeExecution(sessionId, first.requester); }
    catch (error: unknown) {
      if (!isRecord(error) || error.code !== 'execution_binding_unavailable') throw error;
      wakeInbox.hold(sessionId, { reason: 'client', waitingFor: normalizeError(error).message });
      return;
    }
    const principalId = first.requester?.principalId;
    await withProductExecution(execution, () => startRun({
      sessionId, trustedRunId: runId, productSession: true, wake: { ids, fields: wakeTaskResultFields(wakes) },
      prompt: sessionWakeText(wakes, wakeInbox.dropped(sessionId)),
      ...(principalId === undefined ? {} : { origin: { principalId,
        ...(first.requester?.subject === undefined ? {} : { subject: first.requester.subject }) } }),
    } as RuntimeTrustedStartRunInput, 'runtime.runs.start'));
  });

  const wakeSessionSoon = (sessionId: string): void => {
    void drainSessionWakes(sessionId).catch((error: unknown) => emitKodaXDiagnostic({
      source: 'runtime.session-wake', level: 'error',
      message: `Session wake could not start a turn: ${sessionId}`, detail: normalizeError(error),
    }));
  };

  /**
   * Child Agent mail to the Session root that no Run will read: it arrived
   * while the Session was idle, or the Run that could read it has ended. The
   * wake inbox owns its delivery from here, so a completion is acknowledged
   * now and a restart does not publish it again. The turn it starts acts for
   * whoever ran the Session last.
   */
  const pendingRootMailMove = new Map<string, Promise<void>>();

  const moveRootMailToWakes = (sessionId: string): void => {
    if (deps.isClosed() || activeRunBySession.has(sessionId) || !deps.actorRegistry.ownsAdmittedSession(sessionId)) return;
    const filter = {
      agentId: actorQueueId(sessionId, '/root'),
      maxPriority: 'background' as const,
      predicate: (message: { readonly mode?: string }) =>
        message.mode === 'task-notification' || message.mode === 'agent-message',
    };
    if (!getMessageQueue().has(filter)) return;
    const drainAndEnqueue = (requester: RuntimeRequester | undefined, allowWhileRunStarting: boolean): void => {
      if (deps.isClosed() || (!allowWhileRunStarting && activeRunBySession.has(sessionId)) || !deps.actorRegistry.ownsAdmittedSession(sessionId)) return;
      const mail = getMessageQueue().dequeue(filter);
      if (mail.length === 0) return;
      const completed: string[] = [];
      for (const message of mail) {
        const turnId = message.taskResult?.source === 'child_task' ? message.taskResult.taskId : undefined;
        if (turnId !== undefined) completed.push(turnId);
        if (isClientWorkflowEnd(message.taskResult)) continue;
        // Queue ids restart with the process, so a message is named by when it came and what it says.
        const id = turnId === undefined
          ? `agent-message:${message.enqueuedAt}:${createHash('sha256').update(message.content).digest('hex').slice(0, 16)}`
          : `agent:${turnId}`;
        wakeInbox.add(sessionId, { id, source: 'agent', text: message.content, createdAt: message.enqueuedAt,
          ...(message.taskResult === undefined ? {} : { taskResult: message.taskResult }),
          ...(requester === undefined ? {} : { requester }) });
      }
      if (completed.length > 0) {
        void deps.actorRegistry.root(sessionId).then(root => root.acknowledgeCompletions(completed)).catch((error: unknown) =>
          emitKodaXDiagnostic({ source: 'runtime.session-wake', level: 'warn',
            message: `Child results moved to the wake inbox of ${sessionId} but were not acknowledged; a restart publishes them again and the inbox drops the repeats.`,
            detail: normalizeError(error) }));
      }
      wakeSessionSoon(sessionId);
    };
    const inMemory = newestInMemorySessionRunStatus(sessionId, 'any');
    if (inMemory !== undefined) {
      drainAndEnqueue(requesterFromOrigin(inMemory.origin), false);
      return;
    }
    const cachedPersisted = deps.persistence.peekCachedRunStatuses?.();
    if (cachedPersisted !== undefined) {
      const cachedNewest = cachedPersisted
        .map(run => run.status)
        .filter(run => run.sessionId === sessionId)
        .sort((a, b) => (b.sessionOrder ?? 0) - (a.sessionOrder ?? 0))[0];
      drainAndEnqueue(requesterFromOrigin(cachedNewest?.origin), false);
      return;
    }
    // Keep messages in the queue until requester lookup succeeds; a lookup error
    // or concurrent shutdown must neither drop mail nor mutate state post-close.
    // Track the in-flight move so joinSessionWakes awaits it if a Run starts concurrently.
    let move: Promise<void> | undefined;
    move = lastRequester(sessionId)
      .then((requester) => drainAndEnqueue(requester, true))
      .catch((error: unknown) => emitKodaXDiagnostic({
        source: 'runtime.session-wake', level: 'error',
        message: `Could not resolve requester for Session wakes: ${sessionId}`, detail: normalizeError(error),
      }))
      .finally(() => {
        if (pendingRootMailMove.get(sessionId) === move) pendingRootMailMove.delete(sessionId);
      });
    pendingRootMailMove.set(sessionId, move);
  };

  /**
   * The end of a Workflow a client started is the end of its own Run, whose
   * result history already shows, so it starts no turn. A Workflow the model
   * started with `run_workflow` has no Run of its own, and its end does.
   */
  const isClientWorkflowEnd = (result: KodaXTaskResultMetadata | undefined): boolean => {
    const runId = result?.source === 'child_task' ? /^\/root\/workflow:(.+)$/.exec(result.title ?? '')?.[1] : undefined;
    return runId !== undefined && (deps.runs.has(runId) || deps.persistence.loadRunStatus(runId) !== undefined);
  };

  const requesterFromOrigin = (origin: RuntimeRequester | undefined): RuntimeRequester | undefined =>
    origin === undefined ? undefined : {
      ...(origin.principalId === undefined ? {} : { principalId: origin.principalId }),
      ...(origin.subject === undefined ? {} : { subject: origin.subject }),
    };

  /** Who ran the Session last; a turn a wake starts acts for them. */
  const lastRequester = async (sessionId: string): Promise<RuntimeRequester | undefined> =>
    requesterFromOrigin((await lastSessionRunStatus(sessionId, 'any'))?.origin);

  /**
   * The background shell commands of each Session. A command outlives the Run
   * that started it; when it ends on its own the Session hears how. A command
   * someone stopped is not announced: whoever stopped it already knows.
   */
  const backgroundShells = new Map<string, SessionBackgroundShells>();
  const backgroundShellsOf = (sessionId: string): SessionBackgroundShells => {
    const existing = backgroundShells.get(sessionId);
    if (existing !== undefined) return existing;
    const wake = (id: string, source: 'background_shell' | 'monitor', text: string): void => {
      if (deps.isClosed()) return;
      const deliver = (requester: RuntimeRequester | undefined): void => {
        if (deps.isClosed()) return;
        wakeInbox.add(sessionId, { id, source, text, createdAt: Date.now(), ...(requester === undefined ? {} : { requester }) });
        wakeSessionSoon(sessionId);
      };
      const inMemory = newestInMemorySessionRunStatus(sessionId, 'any');
      if (inMemory !== undefined) {
        deliver(requesterFromOrigin(inMemory.origin));
        return;
      }
      void lastRequester(sessionId).then(deliver, (error: unknown) => {
        emitKodaXDiagnostic({
          source: 'runtime.session-wake', level: 'warn',
          message: `Could not resolve requester for background shell wake; delivering without requester: ${sessionId}`,
          detail: normalizeError(error),
        });
        deliver(undefined);
      });
    };
    let monitorBatches = 0;
    const shells = new SessionBackgroundShells({
      onChange: () => deps.sessionViews.changed(sessionId, true),
      onMonitorLines: (batch) => {
        monitorBatches += 1;
        wake(`monitor:${batch.shell.id}:${monitorBatches}`, 'monitor', monitorLinesNotice(batch));
      },
      onEnd: (end) => {
        if (end.stopped || deps.isClosed()) return;
        const source = end.shell.monitor ? 'monitor' : 'background_shell';
        void backgroundShellEndNotice(end).then(text => wake(`${source}:${end.shell.id}`, source, text));
      },
    });
    backgroundShells.set(sessionId, shells);
    return shells;
  };

  /** The Session's schedules as the turn's tools see them: they act for the turn's requester. */
  const schedulesFor = (record: RuntimeRunRecord): KodaXSessionSchedules => ({
    create: (input) => {
      if (record.startedBySchedule) {
        throw new ScheduleRequestError('A turn a schedule started cannot create schedules, so schedules cannot multiply without the user. Tell the user instead.');
      }
      return scheduleInfo(sessionSchedules.create(record.sessionId, { ...input, ...requesterOf(record.origin) }));
    },
    list: () => sessionSchedules.list(record.sessionId).map(scheduleInfo),
    delete: id => sessionSchedules.delete(record.sessionId, id),
  });

  /**
   * Messages from this turn to the other Sessions of the Host. A message waits
   * in the target's wake inbox, which keeps it across a restart until a turn
   * there has it in its history, and the turn it starts acts for this turn's
   * requester. Two Sessions answering each other stop at the wake limit.
   */
  const sessionMessagesFor = (record: RuntimeRunRecord): KodaXSessionMessages => ({
    list: async () => {
      const summaries = await deps.sessionManager.listSessions({ limit: Number.MAX_SAFE_INTEGER });
      return summaries
        .filter(summary => summary.id !== record.sessionId
          && !isSideId(summary.id)
          && summary.runtimeInfo?.temporary !== true
          && deps.sessionAdmission.admitsSummary(summary))
        .slice(0, MAX_LISTED_PEERS)
        .map(summary => sessionPeer(summary, activeRunBySession.has(summary.id)));
    },
    send: async ({ sessionId, message }) => {
      const text = message.trim();
      if (sessionId === record.sessionId) throw new Error('This is the Session itself; a message goes to another Session.');
      if (isSideId(sessionId)) throw new Error('A side chat takes no messages from other Sessions.');
      if (text === '') throw new Error('The message is empty.');
      if (text.length > MAX_SESSION_MESSAGE_CHARS) throw new Error(`A message is at most ${MAX_SESSION_MESSAGE_CHARS} characters.`);
      if (deps.isClosed()) throw new Error('The Host is closing.');
      try { await deps.sessionAdmission.loadRequired(sessionId); }
      catch (error: unknown) {
        throw new Error(`There is no Session ${JSON.stringify(sessionId)} this Session can send to. Call list_sessions to find one.`, { cause: error });
      }
      const messageId = `msg_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      wakeInbox.add(sessionId, { id: `session_message:${messageId}`, source: 'session_message', createdAt: Date.now(),
        text: sessionMessageText({ messageId, fromSessionId: record.sessionId, text }), ...requesterOf(record.origin) });
      wakeSessionSoon(sessionId);
      return { messageId };
    },
  });

  /** A running turn takes the wakes of its requester at its next step. */
  const joinSessionWakes = async (record: RuntimeRunRecord, persist: (messages: readonly KodaXMessage[]) => Promise<void>): Promise<boolean> => {
    const pendingMove = pendingRootMailMove.get(record.sessionId);
    if (pendingMove !== undefined) await pendingMove;
    const mine = () => record.independentActorRef === undefined
      ? wakeInbox.ready(record.sessionId, true).filter(wake => sameRequester(wake.requester, record.origin)) : [];
    if (mine().length === 0) return false;
    return deps.sessionOperations.run(record.sessionId, async () => {
      if (activeRunBySession.get(record.sessionId) !== record.runId || record.stop || record.abortController?.signal.aborted) return false;
      const wakes = mine();
      if (wakes.length === 0) return false;
      const ids = wakes.map(wake => wake.id);
      await persist([{ role: 'user', content: sessionWakeText(wakes, wakeInbox.dropped(record.sessionId)),
        _synthetic: true, _source: SESSION_WAKE_SOURCE, inputIds: ids, ...wakeTaskResultFields(wakes), timestamp: new Date().toISOString() }]);
      wakeInbox.delivered(record.sessionId, ids, false);
      deps.sessionViews.changed(record.sessionId, true);
      return true;
    });
  };
  return {
    wakeSessionSoon,
    moveRootMailToWakes,
    backgroundShellsOf,
    schedulesFor,
    sessionMessagesFor,
    joinSessionWakes,
    backgroundShells,
  };
}
