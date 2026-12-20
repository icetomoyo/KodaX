/**
 * Shared tool-capability name sets for prompt gating, permission framing, and
 * zero-config workspace probe gating (FEATURE_345 T01).
 *
 * Semantic contract:
 * - `availableToolNames === undefined` means no capability snapshot was supplied
 *   and preserves legacy full-capability rendering.
 * - Any explicit array (including `[]`) is authoritative.
 */

export const SHELL_TOOL_NAMES = ['bash'] as const;

export const FS_READ_TOOL_NAMES = ['read', 'grep', 'glob'] as const;

export const FS_WRITE_TOOL_NAMES = ['write', 'edit', 'multi_edit', 'insert_after_anchor'] as const;

export const DIFF_TOOL_NAMES = ['changed_diff', 'changed_diff_bundle'] as const;

/** Tools that fetch/read multi-page files, web pages, or remote retrieval payloads. */
export const SCRIPT_RETRIEVAL_TOOL_NAMES = [
  ...FS_READ_TOOL_NAMES,
  'web_fetch',
  'web_search',
  'code_search',
  'semantic_lookup',
  'mcp_call',
  'mcp_read_resource',
  'mcp_search',
  'mcp_describe',
  'mcp_get_prompt',
] as const;

// Tools the REPO INTELLIGENCE lines teach; without one of them the block may not claim that heading.
export const REPO_GUIDED_TOOLS = [
  'relationship_scan',
  'module_context',
  'symbol_context',
  'impact_estimate',
  'process_context',
  'repo_overview',
  'changed_scope',
  'changed_diff',
  'changed_diff_bundle',
  'semantic_lookup',
  'lsp_workspace_symbols',
  'lsp_implementation',
  'lsp_incoming_calls',
  'lsp_outgoing_calls',
] as const;

// Tools that start, steer or read child Agents; the integration rules apply only with one of them.
export const AGENT_CONTROL_TOOLS = [
  'spawn_agent',
  'wait_agent',
  'send_message',
  'followup_task',
  'list_agents',
  'agent_output',
  'interrupt_agent',
] as const;

export const LOCAL_WORKSPACE_TOOL_NAMES: readonly string[] = [
  ...new Set<string>([
    ...SHELL_TOOL_NAMES,
    ...FS_READ_TOOL_NAMES,
    ...FS_WRITE_TOOL_NAMES,
    ...DIFF_TOOL_NAMES,
    ...REPO_GUIDED_TOOLS,
  ]),
];

export const REPO_INTELLIGENCE_SECTION_TOOL_NAMES: readonly string[] = [
  ...new Set<string>([
    ...REPO_GUIDED_TOOLS,
    ...DIFF_TOOL_NAMES,
    ...FS_READ_TOOL_NAMES,
    ...SHELL_TOOL_NAMES,
    'skill',
  ]),
];

export const FS_WRITE_OR_SHELL_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>([
  ...FS_WRITE_TOOL_NAMES,
  ...SHELL_TOOL_NAMES,
]);

export function hasAnyToolName(
  availableToolNames: readonly string[] | undefined,
  candidates: readonly string[],
): boolean {
  if (availableToolNames === undefined) return true;
  return candidates.some((name) => availableToolNames.includes(name));
}
