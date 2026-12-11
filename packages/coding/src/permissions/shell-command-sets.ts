import { listBuiltinToolDefinitions } from '../tools/registry.js';
export { BASH_SAFE_READ_COMMANDS, BASH_WRITE_COMMANDS } from './bash-command-sets.js';

/** Permission sets shared by the REPL gate and the auto-mode analyzer. */
const builtinTools = listBuiltinToolDefinitions();

export const FILE_MODIFICATION_TOOLS: Set<string> = new Set(
  builtinTools
    .filter((tool) => tool.sideEffect === 'mutates-fs' && tool.requiredParams.includes('path'))
    .map((tool) => tool.name),
);

export const MODIFICATION_TOOLS: Set<string> = new Set(
  builtinTools.filter((tool) => tool.sideEffect !== 'readonly').map((tool) => tool.name),
);
