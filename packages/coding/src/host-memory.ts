import type { KodaXOptions } from './types.js';
import { applyToolVisibilityPolicy } from './agent-runtime/tool-resolution.js';
import { MEMORY_TOOL_NAME } from './tools/memory.js';
import { MEMORY_INTENT_TOOL_NAME } from './tools/memory-intent.js';
import { MEMORY_RECALL_TOOL_NAME } from './tools/memory-recall.js';

export const NOTE_MEMORY_ENV = 'KODAX_MEMORY_NOTES';

/** On by default; `KODAX_MEMORY_NOTES=0` falls back to the legacy memory, which stays until it is removed. */
export function isNoteMemoryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[NOTE_MEMORY_ENV] !== '0';
}

/**
 * Whether a Run, root or child, sees the Host owner's memory. A Run marked
 * `hostMemory: 'off'` does not, and neither does one whose tool policy leaves
 * out the memory tools of the active memory: removing them is how a Session
 * runs without Host memory, so the prompt must not index it and no review may
 * write it.
 */
export function hostMemoryVisible(options: KodaXOptions): boolean {
  if (options.context?.hostMemory === 'off') return false;
  const policy = options.context?.toolVisibilityPolicy;
  if (policy === undefined) return true;
  const memoryTools = isNoteMemoryEnabled() ? [MEMORY_TOOL_NAME] : [MEMORY_INTENT_TOOL_NAME, MEMORY_RECALL_TOOL_NAME];
  return applyToolVisibilityPolicy(memoryTools, policy).length > 0;
}

/** Only a root Run that sees Host memory reads it at start or writes it afterwards; child Agents share their root's. */
export function usesHostMemory(options: KodaXOptions): boolean {
  return options.context?.currentAgentId === undefined
    && options.context?.parentAgentId === undefined
    && hostMemoryVisible(options);
}
