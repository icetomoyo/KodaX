import { firstActiveRunId, type InkClientPlane } from '@kodax-ai/repl';
import type { KodaXProductClient } from '@kodax-ai/coding/client-contract';

/** The REPL plane over the v1 product client. The REPL runs on v2 (src/repl-host/plane.ts); this goes with v1 at T15 (FEATURE_314). */
export function createCliClientPlane(client: KodaXProductClient): InkClientPlane {
  return {
    updateSettings: (sessionId, patch) => client.sessions.updateSettings(sessionId, patch).then(() => undefined),
    appendNotice: (sessionId, input) => client.sessions.appendNotice(sessionId, input),
    openSide: sessionId => client.sessions.openSide(sessionId),
    delete: sessionId => client.sessions.delete(sessionId),
    executeTool: input => client.runs.startTool(input),
    cancelSession: input => client.sessions.cancel(input),
    submit: input => client.inputs.submit(input),
    readInput: (sessionId, inputId) => client.inputs.read(sessionId, inputId),
    withdraw: (sessionId, inputId) => client.inputs.withdraw(sessionId, inputId),
    awaitRun: (_sessionId, runId) => client.runs.await(runId),
    stop: runId => client.runs.stop(runId),
    activeRun: async sessionId => {
      let runId: string | undefined;
      const observation = await client.sessions.observe(sessionId, view => { runId = firstActiveRunId(view.runs); });
      try { return runId; }
      finally { observation.close(); }
    },
    observe: (sessionId, listener, options) => client.sessions.observe(sessionId, listener, options)
      .then(observation => () => observation.close()),
    readItem: (sessionId, itemId, options) => client.sessions.readItem(
      sessionId, itemId, typeof options === 'number' ? { offset: options } : options,
    ),
    readHistory: (sessionId, options) => client.sessions.readHistory(sessionId, options),
    readHistoryEntry: (sessionId, itemId, options) => client.sessions.readHistoryEntry(sessionId, itemId, options),
    respondInteraction: (requestId, response) => client.interactions.respond(requestId, response)
      .then(result => result.accepted),
  };
}
