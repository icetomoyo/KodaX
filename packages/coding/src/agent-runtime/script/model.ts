import { staticText } from '../../prompts/static-text.js';
import { isDeepStrictEqual } from 'node:util';
import { isRunnableTool, type Agent, type RunnableTool } from '@kodax-ai/agent';
import { resolveToolBridgeTarget, TOOL_CALL_NAME } from '../../tools/tool-bridge.js';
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
export function buildScriptModelDescription(leaves: readonly KodaXToolDefinition[], toolMode: ScriptToolMode): string {
  const head = staticText("script.description") + ' '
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

function textOf(content: ScriptCellResult['receipts'][number]['result']['content']): string {
  return typeof content === 'string' ? content
    : content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n');
}

/**
 * What the model sees of a cell: what its code selected, every failed call in full, and one
 * entry per call. Successful call results stay in the cell and in durable receipts that
 * script_read pages, so composing calls in a cell keeps their raw output out of the conversation.
 */
function presentCell(cell: ScriptCellResult | ScriptObservation): string {
  const { receipts, ...rest } = cell;
  const calls = receipts.map(({ id, name, result }) => {
    const text = textOf(result.content);
    if (result.isError) return { id, name, isError: true, content: text };
    const notes = result.metadata?.scriptModelContent;
    return { id, name, chars: text.length, ...(typeof notes === 'string' && notes ? { notes } : {}) };
  });
  return JSON.stringify({ ...rest, calls });
}

/** Only changes the model presentation. Native execution and AMA capability teaching remain intact. */
export function withScriptModelTool(agent: Agent, context: KodaXToolExecutionContext,
  leaves: readonly KodaXToolDefinition[], run: ScriptModelRun,
  readReceipt: (cellId: string, callId: number, offset?: number) => unknown,
  toolMode: ScriptToolMode): Agent {
  if (agent.tools?.some(tool => SCRIPT_MODEL_TOOL_NAMES.includes(tool.name))) throw new Error('Script entry conflicts with a host tool.');
  const contracts = Object.freeze(leaves.map(tool => ({ ...tool, input_schema: structuredClone(tool.input_schema) })));
  let closed = false;
  const described = Object.freeze(contracts.map(tool => tool.name));
  const session = createScriptModelSession((code, caller, scope) => run(code, caller, { ...scope, callableToolNames: described }));
  function render(observed: ScriptCellResult | ScriptObservation) {
    // A Run control is not tool output: a native call's transcript does not show it either.
    const { endRun, ...result } = observed;
    const images = result.receipts.flatMap(receipt => typeof receipt.result.content === 'string' ? []
      : receipt.result.content.filter(item => item.type === 'image'));
    const text = presentCell(result);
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
    description: buildScriptModelDescription(contracts, toolMode),
    input_schema: { type: 'object', properties: { code: { type: 'string', description: 'Async function body. Await or return async helper calls before the cell body finishes; return a JSON value.' },
      yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000, description: 'Observation window only; a running cell continues until its independent deadline or cancellation.' } }, required: ['code'] },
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
      return render(result);
    },
  };
  const read: RunnableTool = {
    name: 'script_read', description: 'Read a complete original Script call receipt in this Session, including actual arguments and result. Follow nextOffset with offset; unknown means no settled evidence, never automatic replay.',
    input_schema: { type: 'object', properties: { cell_id: { type: 'string' }, call_id: { type: 'integer' }, offset: { type: 'integer' } }, required: ['cell_id', 'call_id'] },
    execute: async (input, caller) => {
      session.update(caller);
      if (typeof input.cell_id !== 'string' || typeof input.call_id !== 'number' || (input.offset !== undefined && typeof input.offset !== 'number')) return { content: '[Tool Error] Invalid Script receipt reference.', isError: true };
      try { return { content: JSON.stringify(await readReceipt(input.cell_id, input.call_id, input.offset as number | undefined)) }; }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
    },
  };
  const wait: RunnableTool = {
    name: 'script_wait', description: 'Observe the active or last completed cell. Reuse a cursor to reread output; use the returned cursor for new output. cancel requests cancellation; cleanupComplete alone confirms drain. Observation timeouts do not extend the cell deadline.',
    input_schema: { type: 'object', properties: { cell_id: { type: 'string' }, cursor: { type: 'integer' },
      yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000 }, cancel: { type: 'boolean' } }, required: ['cell_id'] },
    requiresSerialExecution: () => true,
    execute: async (input, caller) => {
      if (typeof input.cell_id !== 'string' || (input.cursor !== undefined && typeof input.cursor !== 'number') || (input.yield_time_ms !== undefined && typeof input.yield_time_ms !== 'number')) return { content: '[Tool Error] Invalid Script observation arguments.', isError: true };
      try { return render(await session.wait(input.cell_id, caller, input.cursor as number | undefined, input.yield_time_ms as number | undefined, input.cancel === true)); }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
    },
  };
  // code_mode_only serves its leaves from cells only; a one-at-a-time bridge would make it direct again.
  const cellOnly = toolMode === 'code_mode_only' ? new Set(described) : undefined;
  const native = (agent.tools ?? []).map(tool => !isRunnableTool(tool) ? tool : { ...tool,
    execute: async (input: Parameters<RunnableTool['execute']>[0], caller: Parameters<RunnableTool['execute']>[1]) => {
      const target = cellOnly && tool.name === TOOL_CALL_NAME ? resolveToolBridgeTarget({ id: '', name: TOOL_CALL_NAME, input }) : undefined;
      if (target?.ok && cellOnly?.has(target.call.name)) {
        return { content: `[Tool Error] ${target.call.name} runs inside script_exec in this session; call tools["${target.call.name}"](input) in a cell.`, isError: true };
      }
      await session.beforeNative(caller);
      return tool.execute(input, caller);
    } });
  const bound = markRegistryManagedAgent(Object.freeze({ ...agent, tools: [...native, entry, wait, read] }), context);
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
  const section = ['SCRIPT MODE',
    staticText(bound.toolMode === 'code_mode' ? "script.mode-guidance.dispatch" : "script.mode-guidance.cells")].join('\n');
  return `${system}\n\n${section}`;
}

/** Recovery needs a callable read path, not necessarily a native read schema. */
export function canReadWithModelTools(agent: Agent, tools: readonly KodaXToolDefinition[]): boolean {
  return tools.some(tool => tool.name === 'read')
    || getScriptModelContracts(agent, tools)?.leaves.some(tool => tool.name === 'read') === true;
}
