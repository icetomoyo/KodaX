import type { ExecutionFactsStore } from '../execution-facts.js';
import { createRepoIntelEngineHost, relayRunEventToRepoIntel } from '../repo-intel-engine-host.js';
import type { SessionViewOwner } from '../session-view.js';
import { createRuntimeEventBus, SESSION_LIST_EVENTS } from './events.js';
import type { RuntimeRunRecord } from './internal-types.js';
import { isTerminalRuntimeEvent } from './live-projection.js';
import type { RuntimeRunStatus } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';

export function createSessionEventBridge({
  configHome, executionFacts, runs, sessionViews,
}: {
  readonly configHome: string;
  readonly executionFacts: ExecutionFactsStore;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly sessionViews: SessionViewOwner;
}) {
  const sessionListListeners = new Set<() => void>();
  const sessionListChanged = (): void => {
    for (const listener of [...sessionListListeners]) listener();
  };
  // Lazy: no engine process starts until a Run opens a repository.
  const repoIntelEngine = createRepoIntelEngineHost({ configHome, env: process.env,
    onLog: (level, message) => emitKodaXDiagnostic({ source: "repo-intel", level, message }) });
  const bus = createRuntimeEventBus((sessionId, type, payload, scope) => {
    if (type === 'session.created') executionFacts.created(sessionId);
    if (repoIntelEngine && (type === 'run.started' || type === 'tool.finished')) {
      const record = runs.get(scope.runId);
      const root = record?.admittedSessionContext?.gitRoot ?? record?.start?.options.context?.executionCwd;
      if (root) relayRunEventToRepoIntel(repoIntelEngine, type, payload, root);
    }
    if (SESSION_LIST_EVENTS.has(type)) sessionListChanged();
    if (type === 'session.rewound' || type === 'session.active_entry.updated') {
      sessionViews.resetHistory(sessionId);
    }
    // The second argument is the history-reload flag, not a refresh gate:
    // every listed event refreshes the view; only settings updates skip the
    // history reload because they cannot change display items.
    sessionViews.changed(sessionId, (type.startsWith('session.') && type !== 'session.settings.updated')
      || type === 'run.started' || type === 'turn.started' || type === 'run.input.delivered' || isTerminalRuntimeEvent(type));
    if (isTerminalRuntimeEvent(type)) {
      // run.failed carries the terminal Run status; its safe failure joins the conversation.
      const failure = type === 'run.failed' ? (payload as Partial<RuntimeRunStatus>).failureDetail?.safeMessage : undefined;
      sessionViews.settleRun(sessionId, scope.runId, failure);
      sessionViews.checkpoint(sessionId);
    }
  });
  return { bus, sessionListChanged, repoIntelEngine, sessionListListeners };
}
