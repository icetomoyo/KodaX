import { resolveProvider, type KodaXBaseProvider, type KodaXMessage } from '@kodax-ai/llm';

import { emitResilienceDebug } from '../agent-runtime/resilience-debug.js';
import type { KodaXOptions } from '../types.js';
import { resolveNotePlace, shouldReflectNotes } from './note-memory.js';
import { scheduleNoteRunFinish } from './note-reflection-job.js';

export interface NoteFollowUpRun {
  readonly sessionId: string;
  readonly messages: readonly KodaXMessage[];
  readonly earlierCalls: ReadonlySet<string>;
  readonly providerName: string;
  readonly model: string | undefined;
}

/**
 * Once a root run is saved, count the notes it opened and reflect on the
 * session in the background. Not awaited: the run is over.
 */
export function scheduleNoteFollowUp(options: KodaXOptions, run: NoteFollowUpRun): void {
  let provider: KodaXBaseProvider;
  try {
    provider = resolveProvider(run.providerName);
  } catch (error) {
    emitResilienceDebug('[memory:note-follow-up:error]', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  void scheduleNoteRunFinish({
    place: resolveNotePlace(options),
    reflect: shouldReflectNotes(options),
    ownWork: options.events?.runMemoryWork,
    sessionId: run.sessionId,
    messages: run.messages,
    earlierCalls: run.earlierCalls,
    provider,
    ...(run.model === undefined ? {} : { model: run.model }),
  });
}
