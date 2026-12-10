import type { KodaXOptions } from './types.js';
import { applyToolVisibilityPolicy } from './agent-runtime/tool-resolution.js';
import { MEMORY_TOOL_NAME } from './tools/memory.js';

/** An explicit opt-out or a tool policy omitting memory hides the Host's notes from this Run. */
export function hostMemoryVisible(options: KodaXOptions): boolean {
  if (options.context?.hostMemory === 'off') return false;
  const policy = options.context?.toolVisibilityPolicy;
  if (policy === undefined) return true;
  return applyToolVisibilityPolicy([MEMORY_TOOL_NAME], policy).length > 0;
}

/** Only a root Run that sees Host memory reads it at start or writes it afterwards; child Agents share their root's. */
export function usesHostMemory(options: KodaXOptions): boolean {
  return options.context?.currentAgentId === undefined
    && options.context?.parentAgentId === undefined
    && hostMemoryVisible(options);
}
