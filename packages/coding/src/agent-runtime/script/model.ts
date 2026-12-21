import { staticText } from '../../prompts/static-text.js';
import {
  hasAnyToolName,
  LOCAL_WORKSPACE_TOOL_NAMES,
  SCRIPT_RETRIEVAL_TOOL_NAMES,
  SHELL_TOOL_NAMES,
} from '../../prompts/tool-capabilities.js';
import { isDeepStrictEqual } from 'node:util';
import { isRunnableTool, type Agent, type RunnableTool } from '@kodax-ai/agent';
import { resolveToolBridgeTarget, TOOL_CALL_NAME } from '../../tools/tool-bridge.js';
import type { KodaXToolDefinition, KodaXToolUseBlock } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext } from '../../types.js';
import { markRegistryManagedAgent } from '../../tools/model-tool-definition.js';
import { validateScriptCell, type ScriptCellResult } from './cell.js';
import { createScriptModelSession, type ScriptModelRun, type ScriptObservation } from './model-session.js';
import { renderScriptToolSignatures, type ScriptSignatureLeaf } from './ts-schema.js';

export type ScriptModelLeafDefinition = ScriptSignatureLeaf;

export const SCRIPT_TOOL_NAME = 'script_exec';
/** The Script entry and its companions; their leaf calls carry the tool gates, not the entries. */
export const SCRIPT_MODEL_TOOL_NAMES: readonly string[] = [SCRIPT_TOOL_NAME, 'script_read', 'script_wait'];
// Safety bounds for one isolated cell, separate from the existing parent work budget.
export const SCRIPT_MODEL_LIMITS = { timeoutMs: 60_000, memoryBytes: 32 * 1024 * 1024,
  maxCalls: 64, maxTransferBytes: 1024 * 1024 };
interface ScriptModelContracts {
  readonly entry: KodaXToolDefinition;
  readonly leaves: readonly ScriptModelLeafDefinition[];
  readonly foldBash?: boolean;
}
const scriptContracts = new WeakMap<Agent, ScriptModelContracts>();
const scriptSessions = new WeakMap<Agent, ReturnType<typeof createScriptModelSession>>();

const SCRIPT_LEAF_TYPE = 'type Leaf<T = unknown> = { isError: boolean; text(): string; json(): T; content: string; sourceContent?: string | unknown[]; data?: { kind: "json"; value: T } | { kind: "text"; text: string; lineCount: number; complete: boolean; next?: object }; metadata?: object }\n'
  + '  | { result_ref: { callId: number }; isError: boolean };';

export async function closeScriptModelSession(agent: Agent): Promise<void> {
  const session = scriptSessions.get(agent);
  if (!session) return;
  try { await session.close(); }
  finally { scriptSessions.delete(agent); }
}

function isParallelReadonlyLeaf(tool: ScriptModelLeafDefinition): boolean {
  return (tool.sideEffect === undefined || tool.sideEffect === 'readonly')
    && !tool.serialScope
    && !tool.requiresSerialExecution;
}

function buildScriptDescriptionProse(
  leaves: readonly ScriptModelLeafDefinition[],
  typedLeafCount: number,
): string {
  const leafNames = leaves.map((tool) => tool.name);
  const hasParallelReadonly = leaves.some(isParallelReadonlyLeaf);
  const distinctScopes = new Set(leaves.flatMap((tool) => (tool.serialScope ? [tool.serialScope] : [])));
  const concurrencyKey = distinctScopes.size >= 2
    ? (hasParallelReadonly ? 'script.description.concurrency.mixed' : 'script.description.concurrency.scoped')
    : (hasParallelReadonly ? 'script.description.concurrency.parallel' : 'script.description.concurrency.serial');
  const hasRetrievalTools = hasAnyToolName(leafNames, SCRIPT_RETRIEVAL_TOOL_NAMES);
  const readingKey = leaves.length > 0 && typedLeafCount === leaves.length
    ? 'script.description.reading.typed'
    : (!hasRetrievalTools && typedLeafCount > 0
        ? 'script.description.reading.mixed'
        : 'script.description.reading');
  const hasBash = hasAnyToolName(leafNames, SHELL_TOOL_NAMES);
  const hasWorkspaceTools = hasAnyToolName(leafNames, LOCAL_WORKSPACE_TOOL_NAMES);
  const nativeSuffix = hasBash && hasWorkspaceTools
    ? ' Foreground shell only; agent control tools and undo run natively.'
    : hasBash
      ? ' Foreground shell only.'
      : hasWorkspaceTools
        ? ' Agent control tools and undo run natively.'
        : '';
  return [
    staticText('script.description.intro'),
    staticText(readingKey),
    staticText(concurrencyKey),
    staticText(hasRetrievalTools ? 'script.description.store.retrieval' : 'script.description.store.compact'),
    `${staticText('script.description.safety.base')}${nativeSuffix}`,
  ].join('\n');
}

/**
 * Structured contracts are serialized once as concise TypeScript signatures,
 * never recovered by parsing generated teaching.
 */
export function buildScriptModelDescription(leaves: readonly ScriptModelLeafDefinition[]): string {
  const { typeDecls, signatures, typedLeafCount } = renderScriptToolSignatures(leaves);
  const head = `${buildScriptDescriptionProse(leaves, typedLeafCount)}\n`
    + `Limits: ${SCRIPT_MODEL_LIMITS.timeoutMs / 1000}s guest deadline (admitted host calls run under their own timeout), ${SCRIPT_MODEL_LIMITS.maxCalls} attempted calls, ${SCRIPT_MODEL_LIMITS.memoryBytes / 1024 / 1024}MiB VM memory, ${SCRIPT_MODEL_LIMITS.maxTransferBytes / 1024 / 1024}MiB per transfer.\n`;
  const body = [SCRIPT_LEAF_TYPE, ...typeDecls, ...signatures].join('\n');
  return `${head}Callable tools (TypeScript signatures; each call resolves to a Leaf):\n${body}`;
}

/** Read-only callable leaf definitions bound to a Script-wrapped Agent. */
export function getBoundScriptModelLeaves(agent: Agent): readonly KodaXToolDefinition[] | undefined {
  return scriptContracts.get(agent)?.leaves;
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

function compactInput(input: Record<string, unknown>): unknown {
  const encoded = JSON.stringify(input);
  return encoded.length <= 240 ? input : `${encoded.slice(0, 240)}...`;
}

/**
 * What the model sees of a cell: what its code selected, every failed call in full, and one
 * entry per call. Successful call results stay in the cell and in durable receipts that
 * script_read pages, so composing calls in a cell keeps their raw output out of the conversation.
 * When a cell itself fails, times out or is cancelled after earlier calls succeeded, include a
 * compact input and preview for settled calls so the model does not blindly replay writes.
 */
function presentCell(cell: ScriptCellResult | ScriptObservation, wrapUpReason?: string): string {
  const { receipts, ...rest } = cell;
  const settledFailure = !['completed', 'running', 'cancelling'].includes(cell.status);
  const calls = receipts.map(({ id, name, input, result }) => {
    const text = textOf(result.content);
    if (result.isError) return { id, name, isError: true, content: text };
    const notes = result.metadata?.scriptModelContent;
    if (settledFailure) {
      const preview = text.length > 160 ? `${text.slice(0, 160)}...` : text;
      return { id, name, input: compactInput(input), chars: text.length, preview, ...(typeof notes === 'string' && notes ? { notes } : {}) };
    }
    return { id, name, chars: text.length, ...(typeof notes === 'string' && notes ? { notes } : {}) };
  });
  const hasSettledSuccess = settledFailure && receipts.some(receipt => !receipt.result.isError);
  return JSON.stringify({
    ...rest,
    calls,
    ...(wrapUpReason
      ? {
          closedForWrapUp: true,
          wrapUpNote: `Cell closed early because "${wrapUpReason}" triggered a wrap-up stop; later calls in the cell were skipped. Synthesize your final answer on the next turn.`,
        }
      : {}),
    ...(hasSettledSuccess ? { settledCallsNote: 'Settled calls above already took effect; do not replay them.' } : {}),
  });
}

/** Only changes the model presentation. Native execution and AMA capability teaching remain intact. */
export function withScriptModelTool(agent: Agent, context: KodaXToolExecutionContext,
  leaves: readonly ScriptModelLeafDefinition[], run: ScriptModelRun,
  readReceipt: (cellId: string, callId: number, offset?: number) => unknown): Agent {
  if (agent.tools?.some(tool => SCRIPT_MODEL_TOOL_NAMES.includes(tool.name))) throw new Error('Script entry conflicts with a host tool.');
  const contracts = Object.freeze(leaves.map(tool => ({
    ...tool,
    input_schema: structuredClone(tool.input_schema),
    ...(tool.outputSchema !== undefined ? { outputSchema: structuredClone(tool.outputSchema) } : {}),
  })));
  let closed = false;
  const described = Object.freeze(contracts.map(tool => tool.name));
  const session = createScriptModelSession((code, caller, scope) => run(code, caller, { ...scope, callableToolNames: described }));
  function render(observed: ScriptCellResult | ScriptObservation) {
    // A Run control is not tool output: a native call's transcript does not show it either.
    const { endRun, wrapUpRun, ...result } = observed;
    const images = result.receipts.flatMap(receipt => typeof receipt.result.content === 'string' ? []
      : receipt.result.content.filter(item => item.type === 'image'));
    const text = presentCell(result, wrapUpRun?.reason);
    return { content: images.length ? [{ type: 'text' as const, text }, ...images] : text,
      isError: !['completed', 'running', 'cancelling'].includes(result.status) || result.hadToolErrors,
      metadata: { scriptCellStatus: result.status, scriptReadPaths: result.receipts.flatMap(receipt => {
        const call = receipt.result.metadata?.toolCall as KodaXToolUseBlock | undefined;
        const name = call?.name ?? receipt.name;
        const path = (call?.input ?? receipt.input).path;
        return name === 'read' && !receipt.result.isError && typeof path === 'string' ? [path] : [];
      }), ...(result.status === 'cancelled' ? { cancelled: true } : {}),
      ...(wrapUpRun ? { closedForWrapUp: true } : {}) },
      ...(endRun ? { endRun } : {}),
      ...(wrapUpRun ? { wrapUpRun } : {}) };
  }
  const entry: RunnableTool = {
    name: SCRIPT_TOOL_NAME,
    description: buildScriptModelDescription(contracts),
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
    name: 'script_wait', description: 'Observe the active or last completed cell. Reuse a cursor to reread output; use the returned cursor for new output. cancel requests cancellation; cleanupComplete alone confirms drain. Observation timeouts do not extend the guest deadline.',
    input_schema: { type: 'object', properties: { cell_id: { type: 'string' }, cursor: { type: 'integer' },
      yield_time_ms: { type: 'integer', minimum: 0, maximum: 60000 }, cancel: { type: 'boolean' } }, required: ['cell_id'] },
    requiresSerialExecution: () => true,
    execute: async (input, caller) => {
      if (typeof input.cell_id !== 'string' || (input.cursor !== undefined && typeof input.cursor !== 'number') || (input.yield_time_ms !== undefined && typeof input.yield_time_ms !== 'number')) return { content: '[Tool Error] Invalid Script observation arguments.', isError: true };
      try { return render(await session.wait(input.cell_id, caller, input.cursor as number | undefined, input.yield_time_ms as number | undefined, input.cancel === true)); }
      catch (error) { return { content: `[Tool Error] ${String(error)}`, isError: true }; }
    },
  };
  // Script mode serves its leaves from cells only; direct or bridged native calls would make it direct again.
  const cellOnly = new Set(described);
  const foldBash = context.allowBackgroundShell === false;
  const native = (agent.tools ?? []).map(tool => !isRunnableTool(tool) ? tool : { ...tool,
    execute: async (input: Parameters<RunnableTool['execute']>[0], caller: Parameters<RunnableTool['execute']>[1]) => {
      if (!closed && cellOnly.has(tool.name) && (foldBash || tool.name !== 'bash')) {
        return { content: `[Tool Error] ${tool.name} runs inside script_exec in this session; call tools["${tool.name}"](input) in a cell.`, isError: true };
      }
      const target = tool.name === TOOL_CALL_NAME ? resolveToolBridgeTarget({ id: '', name: TOOL_CALL_NAME, input }) : undefined;
      if (!closed && target?.ok && cellOnly.has(target.call.name)) {
        return { content: `[Tool Error] ${target.call.name} runs inside script_exec in this session; call tools["${target.call.name}"](input) in a cell.`, isError: true };
      }
      await session.beforeNative(caller);
      return tool.execute(input, caller);
    } });
  const bound = markRegistryManagedAgent(Object.freeze({ ...agent, tools: [...native, entry, wait, read] }), context);
  scriptSessions.set(bound, session);
  scriptContracts.set(bound, { entry: { name: entry.name, description: entry.description,
    input_schema: structuredClone(entry.input_schema) }, leaves: contracts, foldBash });
  return bound;
}

export function projectScriptModelTools<T extends KodaXToolDefinition>(agent: Agent, tools: readonly T[]): readonly T[] {
  const bound = getScriptModelContracts(agent, tools);
  const leaves = bound && new Set(bound.leaves.map(tool => tool.name));
  // Script only qualifies foreground shell; keep the full native path directly callable
  // unless the host explicitly disabled background/monitor shell (`allowBackgroundShell: false`).
  return leaves
    ? tools.filter(tool => (!bound.foldBash && tool.name === 'bash') || !leaves.has(tool.name))
    : tools;
}

/**
 * The Worker system prompt is shared with direct mode and names `read`/`edit`/`grep` as if native.
 * Script mode serves them from cells, so tell the model where hidden leaves live.
 * This section is part of the Script tool contract, so `kodaxGuidance: 'omit'` keeps it.
 */
export function withScriptModeGuidance(agent: Agent, tools: readonly KodaXToolDefinition[], system: string): string {
  const bound = getScriptModelContracts(agent, tools);
  if (!bound) return system;
  const leafNames = bound.leaves.map((tool) => tool.name);
  const hasRetrievalOrWorkspace = hasAnyToolName(leafNames, SCRIPT_RETRIEVAL_TOOL_NAMES)
    || hasAnyToolName(leafNames, LOCAL_WORKSPACE_TOOL_NAMES);
  const guidance = staticText(hasRetrievalOrWorkspace ? 'script.mode-guidance.cells' : 'script.mode-guidance.cells.compact');
  const section = ['SCRIPT MODE', guidance].join('\n');
  return `${system}\n\n${section}`;
}

/** Recovery needs a callable read path, not necessarily a native read schema. */
export function canReadWithModelTools(agent: Agent, tools: readonly KodaXToolDefinition[]): boolean {
  return tools.some(tool => tool.name === 'read')
    || getScriptModelContracts(agent, tools)?.leaves.some(tool => tool.name === 'read') === true;
}
