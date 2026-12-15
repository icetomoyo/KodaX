import { toClientSessionSettings } from '../client-settings.js';
import { assembleConversationHistoryEntry, readFollowingMessage } from '../conversation-entry-reader.js';
import { contextWaiting } from '../run-waiting.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import {
  committedSessionOutputIds,
  persistSessionViewItems,
  restoreSessionContentItems,
  restoreSessionViewItems,
  SessionViewOwner,
} from '../session-view.js';
import { readRuntimeConfig } from './config-values.js';
import { resolveClientContextBudget } from './context-budget.js';
import { createRuntimeResyncError, isTransientConversationBoundaryError, normalizeError } from './errors.js';
import type {
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeSessionAdmission,
  RuntimeSessionSettingsOwner,
} from './internal-types.js';
import { MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES } from './limits.js';
import { backgroundShellsView } from './run-options.js';
import { isTerminalRunPhase, statusFromRecord, withLastRun } from './run-state.js';
import { fullSideLineage } from './session-admission.js';
import { resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import type {
  CreateKodaXHostRuntimeOptions,
  RuntimeConversationHistorySliceEntry,
  RuntimeInteractionService,
  RuntimeRunStatus,
  RuntimeSessionService,
} from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { estimateTokens, type KodaXMessage } from '@kodax-ai/coding';
import type { SessionManager } from '../headless.js';

export function createHostSessionViews(deps: {
  readonly sessionManager: SessionManager;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly sessionService: RuntimeSessionService;
  readonly sessionRecoveries: SessionRecoveryTracker;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly configFile: string | undefined;
  readonly options: CreateKodaXHostRuntimeOptions;
  readonly persistence: RuntimePersistence;
  readonly runService: RuntimeRunServiceInternal;
  readonly interactions: RuntimeInteractionService;
}): SessionViewOwner {
  const { sessionManager, sessionAdmission, runs, configFile, options, persistence } = deps;
  // The view's history source is the canonical conversation (lineage-resolved,
  // so pre-compaction entries survive); the recent storage tail is only the
  // fallback when the conversation page cannot be served.
  const conversationHistoryFallbacks = new Set<string>();
  const locateConversationSources = async (sessionId: string, revision: string, sourceKeys: readonly string[]) => {
    const cached = await sessionManager.storage.readConversationPageCache(sessionId, {
      sourceKeys, limit: 80,
      maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES, maxInlineEntryBytes: 0, reservedBytes: 0,
      authorize: admission => sessionAdmission.assertCachedIdentity(sessionId, admission),
    });
    if (cached) {
      if (cached.revision !== revision) throw createRuntimeResyncError('Conversation changed during source lookup.');
      return cached;
    }
    // A legacy/read-only store may serve an immutable snapshot without a cache.
    // Keep that compatibility path readable; prepared caches never scan bodies.
    const pending = new Set(sourceKeys);
    const entries: RuntimeConversationHistorySliceEntry[] = [];
    let cursor: string | undefined;
    do {
      const page = await deps.sessionService.conversationPage({ sessionId, limit: 80, ...(cursor ? { cursor } : {}) });
      if (!page || page.revision !== revision) throw createRuntimeResyncError('Conversation changed during source lookup.');
      for (const entry of page.entries) {
        const source = entry.entry ?? await assembleConversationHistoryEntry(
          input => deps.sessionService.conversationEntryChunk(input), sessionId, revision, entry.index);
        if (!source) continue;
        const keys = [...(source.message.outputId ? [`output:${source.message.outputId}`] : []),
          ...[source.message.inputId, ...(source.message.inputIds ?? [])].flatMap(id => id ? [`input:${id}`] : []),
          ...(typeof source.message.content === 'string' ? [] : source.message.content.flatMap(block =>
            block.type === 'tool_use' ? [`tool-use:${block.id}`] : block.type === 'tool_result' ? [`tool-result:${block.tool_use_id}`] : []))];
        if (!keys.some(key => pending.has(key))) continue;
        for (const key of keys) pending.delete(key);
        entries.push(entry);
      }
      cursor = page.hasMore ? page.nextCursor : undefined;
    } while (cursor && pending.size > 0);
    return { revision, entries: entries.sort((left, right) => left.index - right.index) };
  };
  type ViewConversation = {
    readonly messages: readonly KodaXMessage[];
    readonly boundaries: ReadonlyMap<KodaXMessage, { readonly entryId: string; readonly sourceRevision: string }>;
  };
  const readConversationHistory = async (
    sessionId: string,
    retainedSourceKeys: readonly string[],
  ): Promise<ViewConversation | null> => {
    const readOnce = (): Promise<ViewConversation | null> =>
      deps.sessionService.conversationPage({ sessionId, limit: 80 }).then(async (page) => {
        if (!page) return null;
        const sources = retainedSourceKeys.length === 0 ? null : await locateConversationSources(sessionId, page.revision, retainedSourceKeys);
        // Positions come from this exact canonical revision, never physical lineage order.
        const entries = new Map(page.entries.map(entry => [entry.index, entry]));
        for (const entry of sources?.entries ?? []) if (!entries.has(entry.index)) entries.set(entry.index, entry);
        const messages: KodaXMessage[] = [];
        const boundaries = new Map<KodaXMessage, { entryId: string; sourceRevision: string }>();
        for (const entry of [...entries.values()].sort((left, right) => left.index - right.index)) {
          const source = entry.entry ?? await assembleConversationHistoryEntry(
            input => deps.sessionService.conversationEntryChunk(input), sessionId, page.revision, entry.index);
          if (source) {
            messages.push(source.message);
            if (entry.boundaryId) boundaries.set(source.message, { entryId: entry.boundaryId, sourceRevision: page.sourceRevision });
            if (!entries.has(entry.index + 1) && source.message.role === 'assistant'
              && Array.isArray(source.message.content) && source.message.content.some(block => block.type === 'tool_use')) {
              const successor = await readFollowingMessage(input => deps.sessionService.conversationEntryChunk(input),
                sessionId, page.revision, entry.index);
              if (successor?.role === 'user') messages.push(successor);
            }
          }
        }
        return messages.length > 0 ? { messages, boundaries } : null;
      });
    // One re-armed history reload per session so an idle view eventually
    // picks the conversation back up after a transient boundary miss;
    // repeated misses stay on the tail instead of looping refreshes.
    const armOneHistoryRetry = (): void => {
      if (conversationHistoryFallbacks.has(sessionId)) return;
      conversationHistoryFallbacks.add(sessionId);
      sessionViews.changed(sessionId, true);
    };
    try {
      let result: ViewConversation | null;
      try {
        // The page cache reads under a strict quiescent boundary; a session
        // lock released mid-read right after activity is a transient miss.
        result = await readOnce();
      } catch (error: unknown) {
        if (!isTransientConversationBoundaryError(error)) throw error;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 50);
          timer.unref?.();
        });
        result = await readOnce();
      }
      if (result !== null) {
        conversationHistoryFallbacks.delete(sessionId);
        return result;
      }
      armOneHistoryRetry();
      return null;
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: "session.view",
        level: "warn",
        message: `Conversation history was unavailable for the Session view: ${sessionId}`,
        detail: normalizeError(error),
      });
      armOneHistoryRetry();
      return null;
    }
  };
  const sessionViews = new SessionViewOwner(async (sessionId, includeHistory, previous, liveItems) => {
    const readingData = includeHistory ? sessionManager.storage.load(sessionId) : Promise.resolve(undefined);
    const [session, data, conversation] = await Promise.all([
      includeHistory || !previous ? deps.sessionService.load(sessionId) : deps.sessionRecoveries.attach(withLastRun(runs.values(), previous.session)),
      readingData,
      includeHistory && !sessionManager.storage.isDraft(sessionId) ? readingData.then(data => readConversationHistory(sessionId, [...new Set([
        ...(data?.uiHistory ?? []).flatMap(item => [
          ...(item.afterInputId ? [`input:${item.afterInputId}`] : []),
          ...(item.type === 'tool_group' ? item.tools.flatMap(tool => tool.assistantOutputId
            ? [`output:${tool.assistantOutputId}`] : [`tool-use:${tool.id}`, `tool-result:${tool.id}`])
            : item.inputId ? [`input:${item.inputId}`] : []),
        ]),
        ...liveItems.flatMap(item => [
          ...(item.afterInputId ? [`input:${item.afterInputId}`] : []),
          ...(item.inputId ? [`input:${item.inputId}`] : []),
          ...(item.tool ? item.tool.assistantOutputId ? [`output:${item.tool.assistantOutputId}`]
            : [`tool-use:${item.tool.callId}`, `tool-result:${item.tool.callId}`] : []),
        ]),
      ])])) : undefined,
    ]);
    const rawSettings = (deps.settingsOwner.peek(sessionId) ?? await deps.settingsOwner.read(sessionId)).value;
    const currentRuns = [...runs.values()].filter((run) => run.sessionId === sessionId).map(statusFromRecord);
    const latest = currentRuns.reduce<RuntimeRunStatus | undefined>((last, run) =>
      !last || run.startedAt > last.startedAt ? run : last, undefined);
    const config = readRuntimeConfig(configFile);
    const activeRun = [...runs.values()].find(run => run.sessionId === sessionId && !run.terminalEmitted);
    const effectiveSettings = resolveEffectiveRuntimeSessionSettings(config, rawSettings, true);
    const settings = { ...effectiveSettings,
      ...(activeRun ? { agentMode: 'ama' as const } : {}) };
    const contextBudget = resolveClientContextBudget(config, effectiveSettings, options.defaultProvider, options.defaultModel);
    const side = persistence.sideChats.get(sessionId);
    const receipts = side ? [side] : persistence.sideChats.visibleTo(sessionId);
    const sourceId = side?.parent ?? sessionId;
    const source = includeHistory && side?.letters.length ? await sessionManager.storage.load(sourceId) : data;
    const reportLineage = includeHistory && receipts.some(b => b.letters.length)
      ? await fullSideLineage(sessionManager, sourceId, source?.lineage) : undefined;
    persistence.sideChats.reconcile(receipts, reportLineage);
    const currentReceipts = receipts.flatMap(b => persistence.sideChats.get(b.id) ?? []);
    const sideReceipts = includeHistory ? persistence.sideChats.receipts(currentReceipts, reportLineage, !!side)
      : previous?.items.filter(item => item.id.startsWith('side-report:'));
    return { session, settings: toClientSessionSettings(settings), contextBudget, sideReceipts, items: restoreSessionViewItems(sessionId, data, conversation?.messages, liveItems, conversation?.boundaries),
      ...(data ? { committedOutputIds: [...committedSessionOutputIds(data, conversation?.messages ?? [])] } : {}),
      parentContextTokens: data ? estimateTokens(data.messages) : previous?.parentContextTokens,
      queue: deps.runService.queuedInputs(sessionId),
      ...(deps.runService.wakeSummary(sessionId) === undefined ? {} : { wake: deps.runService.wakeSummary(sessionId) }),
      ...(deps.runService.suggestion(sessionId) === undefined ? {} : { suggestion: deps.runService.suggestion(sessionId) }),
      ...backgroundShellsView(deps.runService.backgroundShells(sessionId).list()),
      interactions: await deps.interactions.list({ sessionId }),
      runs: currentRuns.filter((run) => !isTerminalRunPhase(run.phase) || run.runId === latest?.runId)
        .map(({ runId, phase, stage, stageChangedAt, provider, model, error, stop, contextRecovery }) => ({ runId, phase, stage, stageChangedAt, provider, model, error,
          ...(isTerminalRunPhase(phase) || stop !== undefined ? {} : { waiting: contextWaiting(contextRecovery) }) })) };
  }, async (sessionId, runIds, items) => {
    // Mid-Run checkpoints append an unsynced delta; once no Run is active,
    // append a durable fsync'd delta while cumulative UI delta bytes stay
    // within UI_HISTORY_APPEND_LIMIT_BYTES (compacting automatically above it).
    const hasActiveRun = [...runs.values()].some(run => run.sessionId === sessionId && !run.terminalEmitted);
    const found = await sessionManager.storage.mutateUiHistory(sessionId, (history, data) => {
      const committed = committedSessionOutputIds(data);
      const currentIds = new Set(items.map(item => item.id));
      const older = history.filter((item) => !currentIds.has(item.id ?? '')
        && !runIds.some((runId) => item.id?.startsWith(`${runId}:`)));
      return [...older, ...persistSessionViewItems(items)].filter(item =>
        item.type === 'tool_group' || !item.outputId || !committed.has(item.outputId)).slice(-150);
    }, { append: true, sync: !hasActiveRun });
    if (!found) throw new Error(`Session ${sessionId} was removed before display history could be saved.`);
  }, async (sessionId, itemId) => {
    const prefix = `${sessionId}:output:`;
    const identity = itemId.startsWith(prefix) ? /^(.*):(assistant|thinking):\d+$/.exec(itemId.slice(prefix.length)) : null;
    // Native output IDs are output_<UUID>; provider call IDs remain opaque
    // and may themselves contain the tool delimiter.
    const toolIdentity = itemId.startsWith(prefix) ? /^([^:]+):tool:(.*):0$/.exec(itemId.slice(prefix.length)) : null;
    const toolId = toolIdentity ? toolIdentity[2] : itemId.startsWith('tool:') ? itemId.slice(5)
      : itemId.includes(':tool:') ? itemId.slice(itemId.indexOf(':tool:') + 6) : undefined;
    const inputPrefix = `${sessionId}:input:`;
    const inputId = itemId.startsWith(inputPrefix) ? itemId.slice(inputPrefix.length) : undefined;
    if (!identity && !toolId && inputId === undefined) return null;
    const boundary = await deps.sessionService.conversationPage({ sessionId, limit: 1 });
    if (!boundary) return null;
    const sources = await locateConversationSources(sessionId, boundary.revision, identity
      ? [`output:${identity[1]}`] : inputId !== undefined ? [`input:${inputId}`]
        : toolIdentity ? [`output:${toolIdentity[1]}`] : [`tool-use:${toolId}`, `tool-result:${toolId}`]);
    const messages: KodaXMessage[] = [];
    for (const entry of sources.entries) {
      const source = entry.entry ?? await assembleConversationHistoryEntry(
        input => deps.sessionService.conversationEntryChunk(input), sessionId, sources.revision, entry.index);
      if (source) {
        messages.push(source.message);
        if (toolIdentity && source.message.outputId === toolIdentity[1]) {
          const successor = await readFollowingMessage(input => deps.sessionService.conversationEntryChunk(input),
            sessionId, sources.revision, entry.index);
          if (successor?.role === 'user') messages.push(successor);
        }
      }
    }
    const restored = restoreSessionContentItems(sessionId, { title: '', gitRoot: '', messages }, messages)
      .find(item => identity || toolIdentity || inputId !== undefined ? item.id === itemId : item.tool?.callId === toolId);
    return restored ? { ...restored, id: itemId } : null;
  }, { enforceSavedOutputBoundary: true, ...(options.configHome !== undefined ? { configHome: options.configHome } : {}) });
  return sessionViews;
}
