import type { NoteScope, NoteStore } from "@kodax-ai/agent";
import { noteStoresFor, resolveNotePlace } from "@kodax-ai/coding";

export interface RuntimeMemoryService {
  notes(projectRoot: string): Promise<Readonly<Record<NoteScope, NoteStore>>>;
}

export function createRuntimeMemoryService(input: {
  readonly configHome: string;
  readonly ensureOpen: () => void;
}): RuntimeMemoryService {
  return {
    async notes(projectRoot) {
      input.ensureOpen();
      return noteStoresFor(resolveNotePlace({ provider: "", context: { configHome: input.configHome } }, projectRoot));
    },
  };
}
