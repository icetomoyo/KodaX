import { isDeepStrictEqual } from 'node:util';
import type { Agent } from '@kodax-ai/agent';
import type { KodaXMessage, KodaXToolDefinition } from '@kodax-ai/llm';
import type { KodaXContextOptions } from '../types.js';
import { usesManagedToolView } from './managed-tool-contract.js';
import { projectModelToolDefinition } from './model-tool-definition.js';
import { getBuiltinToolDefinition, getRegisteredToolDefinition } from './registry.js';

export interface ManagedToolActivationFacts {
  /** Retained for caller signature compatibility; tool exposure stays frozen per session. */
  readonly visualSnapshotEmpty?: boolean;
}

function canonical(tool: KodaXToolDefinition): boolean {
  const builtin = getBuiltinToolDefinition(tool.name);
  if (!builtin || getRegisteredToolDefinition(tool.name)?.source.kind !== 'builtin') return false;
  const expected = projectModelToolDefinition(builtin, { kind: 'builtin' });
  return tool.description === expected.description && isDeepStrictEqual(tool.input_schema, expected.input_schema);
}

/** Standard object signatures only; unfamiliar schema semantics keep their native definition. */
function flatContract(tool: KodaXToolDefinition): string | undefined {
  const schema = tool.input_schema;
  if (schema.type !== 'object' || Object.keys(schema).some(key => !['type', 'properties', 'required'].includes(key))) return;
  const required = new Set(schema.required ?? []), fields: string[] = [];
  if ([...required].some(name => !(name in schema.properties))) return;
  for (const [name, raw] of Object.entries(schema.properties)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const field = raw as Record<string, unknown>;
    if (Object.keys(field).some(key => !['type', 'enum', 'description'].includes(key))
      || !['string', 'boolean', 'number'].includes(String(field.type))
      || (field.description !== undefined && typeof field.description !== 'string')) return;
    if (field.enum !== undefined && (!Array.isArray(field.enum) || field.enum.length === 0
      || !field.enum.every((value: unknown) => typeof value === field.type))) return;
    const type = Array.isArray(field.enum) ? field.enum.map((value: unknown) => JSON.stringify(value)).join(' | ') : String(field.type);
    const comment = typeof field.description === 'string' ? ` // ${field.description.replace(/[\r\n]+/g, ' ')}` : '';
    fields.push(`  ${JSON.stringify(name)}${required.has(name) ? '' : '?'}: ${type};${comment}`);
  }
  return `${tool.name}: ${tool.description}\ninput: {\n${fields.join('\n')}\n}`;
}

/**
 * Managed root request view only. Execution and discovery inventories remain untouched.
 *
 * Prompt-cache stability (ADR-105 / P0-2): tool declarations (names, order, descriptions)
 * are frozen for the session lifetime. Compact and visual-detail tools stay routed through
 * static `tool_call` / `tool_search` contracts instead of mutating `tools[]` mid-session,
 * and `exit_plan_mode` remains statically resident when present (enforced at execution time).
 */
export function projectManagedToolActivation(agent: Agent, tools: readonly KodaXToolDefinition[],
  context?: KodaXContextOptions, _messages: readonly KodaXMessage[] = [],
  _facts: ManagedToolActivationFacts = {}): readonly KodaXToolDefinition[] {
  if (!usesManagedToolView(agent, context)
    || !['tool_call', 'tool_search'].every(name => tools.some(tool => tool.name === name && canonical(tool)))) return tools;
  const compact = new Map<string, string>(), hidden = new Set<string>();
  for (const tool of tools) {
    if (['worktree_create', 'worktree_remove', 'session_history_read'].includes(tool.name) && canonical(tool)) {
      const contract = flatContract(tool);
      if (contract !== undefined) compact.set(tool.name, contract);
    } else if (['visual_inspect', 'visual_read_pixels'].includes(tool.name) && canonical(tool)) {
      hidden.add(tool.name);
    }
  }
  if (!compact.size && !hidden.size) return tools;
  return tools.filter(tool => !compact.has(tool.name) && !hidden.has(tool.name)).map(tool => tool.name === 'tool_call' && compact.size
    ? { ...tool, description: tool.description
      + '\nDirect contracts below: call tool_call({name,input}) with the stated input object; no discovery is required. Policies, permissions and shared budgets still apply.\n'
      + [...compact.values()].join('\n\n') }
    : tool.name === 'tool_search' && hidden.size ? { ...tool, description: tool.description
      + '\nVisual detail tools: visual_inspect inspects accepted image regions; visual_read_pixels measures original raster samples. '
      + 'Read a local image or use visual_history for its observationId first. '
      + 'Use tool_search("select:NAME") to fetch full parameters and call through tool_call when needed.' } : tool);
}
