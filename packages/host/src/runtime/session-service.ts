import type { RuntimeSessionOperations, RuntimeSessionServiceDeps } from './session-service-deps.js';
import { createSessionTitles } from './session-titles.js';
import { createSessionProjection } from './session-projection.js';
import { createSessionSnapshotStore } from './session-snapshot-store.js';
import { createSessionSnapshotCapture } from './session-snapshot-capture.js';
import { createSessionSnapshotLifecycle } from './session-snapshot-lifecycle.js';
import { createSessionObservationSnapshot } from './session-observation-snapshot.js';
import { createSessionLineageMutations } from './session-lineage-mutations.js';
import { createSessionCreation } from './session-creation.js';
import { createSessionDerivation } from './session-derivation.js';
import { createSessionLifecycleCommands } from './session-lifecycle-commands.js';
import { createSessionTranscriptQueries } from './session-transcript-queries.js';
import { createSessionConversationQueries } from './session-conversation-queries.js';
import { createSessionHistoryQueries } from './session-history-queries.js';
import { createSessionObservationQueries } from './session-observation-queries.js';
import { createSessionLineageCommands } from './session-lineage-commands.js';
import { createSessionHistoryMutations } from './session-history-mutations.js';
import { createSessionArchive } from './session-archive.js';

export function createRuntimeSessionService(deps: RuntimeSessionServiceDeps): RuntimeSessionOperations {
  const titles = createSessionTitles(deps);
  const projection = createSessionProjection(deps);
  const snapshots = createSessionSnapshotStore();
  const capture = createSessionSnapshotCapture(deps, { snapshots });
  const snapshotLifecycle = createSessionSnapshotLifecycle(deps, { snapshots, titles });
  const observation = createSessionObservationSnapshot(deps, { capture, snapshots, projection });
  const mutations = createSessionLineageMutations(deps, { snapshotLifecycle, projection });
  // Commands that call another public Session operation use the fully assembled service.
  const creation = createSessionCreation(deps, { mutations, get service() { return service; }, capture, projection });
  const derivation = createSessionDerivation(deps, { mutations, creation, projection });
  const lifecycle = createSessionLifecycleCommands(deps, { creation, projection, snapshotLifecycle, get service() { return service; } });
  const transcript = createSessionTranscriptQueries(deps, { capture, snapshots });
  const conversation = createSessionConversationQueries(deps, { capture, creation, projection, snapshots });
  const history = createSessionHistoryQueries(deps, { get service() { return service; }, snapshots, capture });
  const observations = createSessionObservationQueries(deps, { observation });
  const lineage = createSessionLineageCommands(deps, { mutations, capture, projection, derivation, creation });
  const historyMutations = createSessionHistoryMutations(deps, { mutations, projection, snapshotLifecycle });
  const archive = createSessionArchive(deps, { mutations, titles, get service() { return service; }, projection, snapshotLifecycle });
  const service: RuntimeSessionOperations = {
    ...lifecycle,
    ...transcript,
    ...conversation,
    ...history,
    ...observations,
    ...lineage,
    ...historyMutations,
    ...archive,
  };
  return service;
}
