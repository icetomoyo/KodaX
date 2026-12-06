import { staticText } from '../../prompts/static-text.js';
import { isDeepStrictEqual } from 'node:util';
import { isRunnableTool, type Agent, type RunnableTool } from '@kodax-ai/agent';
import type { KodaXToolDefinition, KodaXToolUseBlock } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext, KodaXToolMode } from '../../types.js';
import { markRegistryManagedAgent } from '../../tools/model-tool-definition.js';
import { validateScriptCell, type ScriptCellResult } from './cell.js';
import { createScriptModelSession, type ScriptModelRun, type ScriptObservation } from './model-session.js';

export const SCRIPT_TOOL_NAME = 'script_exec';
/** The Script entry and its companions; their leaf calls carry the tool gates, not the entries. */
export const SCRIPT_MODEL_TOOL_NAMES: readonly string[] = [SCRIPT_TOOL_NAME, 'script_read', 'script_wait'];
// Safety bounds for one isolated cell, separate from the existing parent work budget.
export const SCRIPT_MODEL_LIMITS = { timeoutMs: 60_000, memoryBytes: 32 * 1024 * 1024,
  maxCalls: 64, maxTransferBytes: 1024 * 1024 };
/** The two tool modes that bind a Script entry; `direct` never reaches this module. */
export type ScriptToolMode = Exclude<KodaXToolMode, 'direct'>;
interface ScriptModelContracts {
  readonly entry: KodaXToolDefinition;
  readonly leaves: readonly KodaXToolDefinition[];
  readonly toolMode: ScriptToolMode;
}
const scriptContracts = new WeakMap<Agent, ScriptModelContracts>();
const scriptSessions = new WeakMap<Agent, ReturnType<typeof createScriptModelSession>>();

export async function closeScriptModelSession(agent: Agent): Promise<void> {
  const session = scriptSessions.get(agent);
  if (!session) return;
  try { await session.close(); }
  finally { scriptSessions.delete(agent); }
}

/**
 * Structured contracts are serialized once, never recovered by parsing generated teaching.
 * `code_mode` keeps the same leaves natively, so it lists their names and leaves the
 * schemas where the model already reads them; the list is fixed when the entry binds,
 * which keeps an activation or a capacity reclaim from rewriting the prompt every turn.
 */
export function buildScriptModelDescription(leaves: readonly KodaXToolDefinition[], nativeBridge: boolean,
  toolMode: ScriptToolMode): string {
  const head = staticText("script.description") + ' '
    + (nativeBridge ? 'Native tool_call({name,input}) can call these same tools one at a time without a Script cell. ' : '')
    + `Use native bash for background commands. Limits: ${SCRIPT_MODEL_LIMITS.timeoutMs / 1000}s cell deadline (admitted host calls drain before return), ${SCRIPT_MODEL_LIMITS.maxCalls} attempted calls, ${SCRIPT_MODEL_LIMITS.memoryBytes / 1024 / 1024}MiB VM memory, ${SCRIPT_MODEL_LIMITS.maxTransferBytes / 1024 / 1024}MiB per transfer.\n`;
  if (toolMode === 'code_mode') {
    return `${head}${staticText("script.code-mode.callable-tools")}\n`
      + `${leaves.map(tool => tool.name).join(', ')}\n${staticText("script.code-mode.unlisted-tools")}`;
  }
  return `${head}Callable contracts (JSON Schema):\n`
    + leaves.map(tool => `tools[${JSON.stringify(tool.name)}](input): ${JSON.stringify(tool)}`).join('\n');
}

/** Only actually disclosed, unchanged bindings prove leaf-contract coverage. */
export function getScriptModelContracts(agent: Agent, tools: readonly KodaXToolDefinition[]): ScriptModelContracts | undefined {
  const bound = scriptContracts.get(agent);
  return bound && tools.some(tool => tool.name === SCRIPT_TOOL_NAME
    && tool.description === bound.entry.description && isDeepStrictEqual(tool.input_schema, bound.entry.input_schema))
    ? bound : undefined;
}

/** Same-response reference only; guest results and durable receipts remain complete. */
function serializeModelReceipt(cell: ScriptCellResult | ScriptObservation, selected = false, readable = false): string {
  const receipts = cell.receipts.map(({ id, name, result }) => {
    const notes = result.metadata?.scriptModelContent;
    const original = { cell_id: cell.cellId, call_id: id };
    let presented = selected && !result.isError && typeof notes === 'string'
      ? { ...result, content: notes, contentOmitted: true, original } : result;
    if (readable && result.sourceContent !== undefined) {
      const source = result.sourceContent;
      const duplicate = typeof source === 'string' ? source.trim() ? source : undefined
        : source.length ? JSON.stringify(source).slice(1, -1) : undefined;
      const displayed = duplicate !== undefined && (typeof source === 'string'
        ? typeof presented.content === 'string' ? presented.content.includes(duplicate)
          : presented.content.some(item => item.type === 'text' && item.text.includes(duplicate))
        : typeof presented.content !== 'string' && JSON.stringify(presented.content).includes(duplicate));
      const reference = { sourceContentOmitted: true, original };
      if (displayed && Buffer.byteLength(JSON.stringify(reference))
        < Buffer.byteLength(JSON.stringify({ sourceContent: source }))) {
        const { sourceContent: _source, ...rest } = presented;
        presented = { ...rest, ...reference };
      }
    }
    if (readable && result.data?.kind === 'text') {
      const { text: _text, ...range } = result.data;
      return { id, name, result: { ...presented, data: { ...range, textOmitted: true, original } } };
    }
    if (readable && result.data?.kind === 'json') {
      const value = result.data.value;
      const duplicate = value === null ? undefined : typeof value === 'string' ? value.trim() ? value : undefined : JSON.stringify(value);
      const displayed = duplicate && (typeof presented.content === 'string' ? presented.content.includes(duplicate)
        : presented.content.some(item => item.type === 'text' && item.text.includes(duplicate)));
      if (displayed) {
        const data = { kind: 'json' as const, valueOmitted: true, original };
        if (Buffer.byteLength(JSON.stringify(data)) < Buffer.byteLength(JSON.stringify(result.data))) {
          return { id, name, result: { ...presented, data } };
        }
      }
    }
    return { id, name, result: presented };
  });
  const full = JSON.stringify({ ...cell, receipts });
  if (selected) return full;
  const findReference = (value: unknown): { id: number; field: 'result' | 'content' } | undefined => {
    for (const receipt of receipts) {
      if (isDeepStrictEqual(value, receipt.result)) return { id: receipt.id, field: 'result' };
      if (isDeepStrictEqual(value, receipt.result.content)) return { id: receipt.id, field: 'content' };
    }
    return undefined;
  };
  const matching = findReference(cell.value);
  let projected: object;
  if (matching) {
    const { value: _value, ...rest } = cell;
    projected = { ...rest, receipts, value_from_receipt: matching };
  } else if (cell.value && typeof cell.value === 'object' && !Array.isArray(cell.value)) {
    // Only immediate return fields; no recursive compression or cross-response references.
    const entries = Object.entries(cell.value);
    const references = entries.flatMap(([key, value]) => {
      const reference = findReference(value);
      return reference ? [[key, reference] as const] : [];
    });
    if (!references.length) return full;
    const shared = new Set(references.map(([key]) => key));
    projected = { ...cell, receipts, value: Object.fromEntries(entries.filter(([key]) => !shared.has(key))),
      value_fields_from_receipts: Object.fromEntries(references) };
  } else return full;
  const compact = JSON.stringify({ ...projected,
    value_reference_note: staticText("script.value-reference-note") });
  return compact.length < full.length ? compact : full;
}

/** Only changes the model presentation. Native execution and AMA capability teaching remain intact. */
export function withScriptModelTool(agent: Agent, context: KodaXToolExecutionContext,
  leaves: readonly KodaXToolDefinition[], run: ScriptModelRun,
  readReceipt: ((cellId: string, callId: number, offset?: number) => unknown) | undefined,
  toolMode: ScriptToolMode): Agent {
  if (agent.tools?.some(tool => SCRIPT_MODEL_TOOL_NAMES.includes(tool.name))) throw new Error('Script entry conflicts with a host tool.');
  const contracts = Object.freeze(leaves.map(tool => ({ ...tool, input_schema: structuredClone(tool.input_schema) })));
  let closed = false;
  const described = Object.freeze(contracts.map(tool => tool.name));
  const session = createScriptModelSession((code, caller, scope) => run(code, caller, { ...scope, callableToolNames: described }));
  function render(observed: ScriptCellResult | ScriptObservation, selected: boolean) {
    // A Run control is not tool output: a native call's transcript does not show it either.
    const { endRun, ...result } = observed;
    const images = result.receipts.flatMap(receipt => typeof receipt.result.content === 'string' ? []
      : receipt.result.content.filter(item => item.type === 'image'));
    const readable = readReceipt !== undefined && result.cellId !== undefined;
    const text = serializeModelReceipt(result, selected && readable, readable);
    return { content: images.length ? [{ type: 'text' as const, text }, ...images] : text,
      isError: !['completed', 'running', 'cancelling'].includes(result.status) || result.hadToolErrors,
      metadata: { scriptCellStatus: result.status, scriptReadPaths: result.receipts.flatMap(receipt => {
        const call = receipt.result.metadata?.toolCall as KodaXToolUseBlock | undefined;
        const name = call?.name ?? receipt.name;
        const path = (call?.input ?? receipt.input).path;
        return name === 'read' && !receipt.result.isError && typeof path === 'string' ? [path] : [];
      }), ...(result.status === 'cancelled' ? { cancelled: true } : {}) },
      ...(endRun ? { endRun } : {}) };
  }
  const entry: RunnableTool = {
    name: SCRIPT_TOOL_NAME,
    description: buildScriptModelDescription(contracts, agent.tools?.some(tool => tool.name === 'tool_call') === true, toolMode),
    input_schema: { type: 'object', properties: { code: { type: 'string', description: 'Async function body. Await or return async helper calls before the cell body finishes; return a JSON value.' },
      yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000, description: 'Observation window only; a running cell continues until its independent deadline or cancellation.' },
      selected_output: { type: 'boolean', description: 'Return your selected value and mandatory notes; unclassified tool output remains complete.' } }, required: ['code'] },
    requiresSerialExecution: () => true,
    execute: async (input, caller) => {
      if (closed) return { content: '[Tool Error] Script cells are closed for this session after a host failure. Calls that already ran keep their effects, so confirm what changed before repeating one. Continue with the native tools.', isError: true };
      if (session.active) return { content: '[Tool Error] A Script cell is still running; use script_wait before starting another.', isError: true };
      if (typeof input.code !== 'string') return { content: '[Tool Error] code must be a string.', isError: true };
      try { validateScriptCell(input.code, SCRIPT_MODEL_LIMITS); }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
      if (input.yield_time_ms !== undefined && (typeof input.yield_time_ms !== 'number' || !Number.isSafeInteger(input.yield_time_ms) || input.yield_time_ms < 0 || input.yield_time_ms > 60_000)) return { content: '[Tool Error] yield_time_ms must be an integer from 0 to 60000.', isError: true };
      let result: ScriptCellResult | ScriptObservation;
      try { result = await session.start(input.code, caller, input.yield_time_ms as number | undefined); }
      catch (error) { closed = true; throw error; }
      return render(result, input.selected_output === true);
    },
  };
  const read: RunnableTool = {
    name: 'script_read', description: 'Read a complete original Script call receipt in this Session, including actual arguments and result. Follow nextOffset with offset; unknown means no settled evidence, never automatic replay.',
    input_schema: { type: 'object', properties: { cell_id: { type: 'string' }, call_id: { type: 'integer' }, offset: { type: 'integer' } }, required: ['cell_id', 'call_id'] },
    execute: async (input, caller) => {
      session.update(caller);
      if (typeof input.cell_id !== 'string' || typeof input.call_id !== 'number' || (input.offset !== undefined && typeof input.offset !== 'number')) return { content: '[Tool Error] Invalid Script receipt reference.', isError: true };
      try { return { content: JSON.stringify(await readReceipt!(input.cell_id, input.call_id, input.offset as number | undefined)) }; }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
    },
  };
  const wait: RunnableTool = {
    name: 'script_wait', description: 'Observe the active or last completed cell. Reuse a cursor to reread output; use the returned cursor for new output. cancel requests cancellation; cleanupComplete alone confirms drain. Observation timeouts do not extend the cell deadline.',
    input_schema: { type: 'object', properties: { cell_id: { type: 'string' }, cursor: { type: 'integer' },
      yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000 }, cancel: { type: 'boolean' }, selected_output: { type: 'boolean' } }, required: ['cell_id'] },
    requiresSerialExecution: () => true,
    execute: async (input, caller) => {
      if (typeof input.cell_id !== 'string' || (input.cursor !== undefined && typeof input.cursor !== 'number') || (input.yield_time_ms !== undefined && typeof input.yield_time_ms !== 'number')) return { content: '[Tool Error] Invalid Script observation arguments.', isError: true };
      try { return render(await session.wait(input.cell_id, caller, input.cursor as number | undefined, input.yield_time_ms as number | undefined, input.cancel === true), input.selected_output === true); }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
    },
  };
  const native = (agent.tools ?? []).map(tool => !isRunnableTool(tool) ? tool : { ...tool,
    execute: async (input: Parameters<RunnableTool['execute']>[0], caller: Parameters<RunnableTool['execute']>[1]) => {
      await session.beforeNative(caller);
      return tool.execute(input, caller);
    } });
  const bound = markRegistryManagedAgent(Object.freeze({ ...agent, tools: [...native, entry, wait, ...(readReceipt ? [read] : [])] }), context);
  scriptSessions.set(bound, session);
  scriptContracts.set(bound, { entry: { name: entry.name, description: entry.description,
    input_schema: structuredClone(entry.input_schema) }, leaves: contracts, toolMode });
  return bound;
}

export function projectScriptModelTools<T extends KodaXToolDefinition>(agent: Agent, tools: readonly T[]): readonly T[] {
  const bound = getScriptModelContracts(agent, tools);
  // `code_mode` offers the same leaves natively, so there is nothing to withdraw.
  const leaves = bound?.toolMode === 'code_mode_only' && new Set(bound.leaves.map(tool => tool.name));
  // Script only qualifies foreground shell; keep the full native path directly callable.
  return leaves ? tools.filter(tool => tool.name === 'bash' || !leaves.has(tool.name)) : tools;
}

/**
 * The Worker system prompt is shared with coding mode and names `read`/`edit`/`grep` as if native.
 * `code_mode_only` serves them from cells, so models called the missing native tools and failed;
 * `code_mode` keeps them native and needs the choice between a direct call and a cell instead.
 * This section is part of the Script tool contract, so `kodaxGuidance: 'omit'` keeps it.
 */
export function withScriptModeGuidance(agent: Agent, tools: readonly KodaXToolDefinition[], system: string): string {
  const bound = getScriptModelContracts(agent, tools);
  if (!bound) return system;
  const bridge = tools.some(tool => tool.name === 'tool_call');
  const section = ['SCRIPT MODE',
    staticText(bound.toolMode === 'code_mode' ? "script.mode-guidance.dispatch" : "script.mode-guidance.cells"),
    ...(bridge ? [staticText("script.mode-guidance.bridge")] : [])].join('\n');
  return `${system}\n\n${section}`;
}

/** Recovery needs a callable read path, not necessarily a native read schema. */
export function canReadWithModelTools(agent: Agent, tools: readonly KodaXToolDefinition[]): boolean {
  return tools.some(tool => tool.name === 'read')
    || getScriptModelContracts(agent, tools)?.leaves.some(tool => tool.name === 'read') === true;
}
