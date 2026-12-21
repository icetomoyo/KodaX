import { persistToolOutput } from '../tools/truncate.js';
import { randomUUID } from 'node:crypto';
import { collectGuardrails, createAgent } from '@kodax-ai/agent';
import type { KodaXToolUseBlock } from '@kodax-ai/llm';
import type { KodaXOptions, KodaXResult } from '../types.js';
import type { ToolResult } from '../tools/types.js';
import { toolResultText } from '../tools/tool-result-content.js';
import { assertScriptExecutorAvailable } from '../work-mode.js';
import { snapshotRuntimeSessionState } from './runtime-session-state.js';
import { createToolResultBlock, runToolDispatch } from './tool-dispatch.js';
import { isCancelledToolResultContent, isToolResultErrorContent } from './tool-result-classify.js';
import { withHostInvocation, type HostInvocation } from './host-invocation.js';
import { validateScriptCell, type ScriptBindings } from './script/cell.js';
import { SCRIPT_MODEL_LIMITS, SCRIPT_TOOL_NAME } from './script/model.js';
import { withScriptCells } from './script/run.js';

interface ScriptInvocationInput { readonly code: string; readonly bindings?: ScriptBindings }
interface InvocationOutcome { readonly content: ToolResult; readonly success: boolean; readonly interrupted: boolean }

/** Host-only `script_exec` input. `bindings` never appears in the model-facing schema. */
export function parseScriptInvocationInput(input: Record<string, unknown>): ScriptInvocationInput {
  const invalid = (message: string, cause?: unknown) =>
    Object.assign(new Error(message, ...(cause === undefined ? [] : [{ cause }] as const)), { code: 'invalid_params' });
  const { code, bindings, ...rest } = input;
  if (Object.keys(rest).length > 0) throw invalid(`script_exec accepts only code and bindings, not ${Object.keys(rest).join(', ')}.`);
  if (typeof code !== 'string') throw invalid('script_exec code must be a string.');
  try { validateScriptCell(code, SCRIPT_MODEL_LIMITS, bindings); }
  catch (error) { throw invalid(error instanceof Error ? error.message : String(error), error); }
  return { code, ...(bindings === undefined ? {} : { bindings: bindings as ScriptBindings }) };
}

/** Explicit host invocation: the normal tool gates and Run lifetime, without a model turn. */
export async function runToolInvocation(
  original: KodaXOptions,
  invocation: { readonly name: string; readonly input: Record<string, unknown> },
  prompt = `Invoke tool ${invocation.name}`,
): Promise<KodaXResult> {
  // script_exec is never a registered tool, so a cell cannot call itself.
  const script = invocation.name === SCRIPT_TOOL_NAME ? parseScriptInvocationInput(invocation.input) : undefined;
  if (script) await assertScriptExecutorAvailable();
  return withHostInvocation(original, prompt, async host => {
    const { options, sessionId, state, messages, save } = host;
    const call: KodaXToolUseBlock = { type: 'tool_use', id: randomUUID(), name: invocation.name, input: invocation.input };
    const outcome = script ? await runScriptCellInvocation(host, script) : await dispatchInvocation(host, call);
    const lastText = toolResultText(outcome.content);
    // Keep the complete explicit cell available through item.read without
    // duplicating every spilled leaf in the transcript and display history.
    const outputPath = script && Buffer.byteLength(lastText) > 24 * 1024
      ? await persistToolOutput('script_exec', lastText, host.ctx) : undefined;
    const toolResult = createToolResultBlock(call.id, outputPath ? lastText.slice(0, 2048) + '…' : outcome.content,
      outputPath ? { outputPath, truncated: true } : undefined, script ? !outcome.success : undefined);
    messages.push({ role: 'assistant', content: [call] }, { role: 'user', content: [toolResult] });
    options.events?.onToolResult?.({ id: call.id, name: call.name, content: toolResultText(toolResult.content), toolResult });
    await save();
    return { sessionId, messages, lastText, interrupted: outcome.interrupted, success: outcome.success,
      runtimeSessionSnapshot: snapshotRuntimeSessionState(state, { includeUnchanged: false }) };
  });
}

/** One cell under the Run's own lifetime; the result is the complete cell, unshortened. */
async function runScriptCellInvocation(host: HostInvocation, script: ScriptInvocationInput): Promise<InvocationOutcome> {
  const cell = await withScriptCells(
    host,
    SCRIPT_MODEL_LIMITS,
    runCell => runCell(script.code, script.bindings),
    { storedValues: new Map(), postCellCanonicalSnapshot: true },
  );
  return { content: JSON.stringify(cell), interrupted: cell.status === 'cancelled',
    success: cell.status === 'completed' && !cell.hadToolErrors };
}

async function dispatchInvocation({ options, ctx, state, messages }: HostInvocation, call: KodaXToolUseBlock): Promise<InvocationOutcome> {
  let shellSucceeded: boolean | undefined;
  if (call.name === 'bash') ctx.reportShellExecutionOutcome = (outcome) => { shellSucceeded = outcome.success; };
  const toolGuardrails = collectGuardrails(options.guardrails).tool;
  const results = await runToolDispatch({ toolBlocks: [call], ctx, events: options.events ?? {},
    runtimeSessionState: state, activeToolNames: state.activeTools, abortSignal: options.abortSignal, toolGuardrails,
    guardrailContext: { agent: createAgent({ name: 'Host tool invocation', instructions: 'Execute the explicitly requested tool.' }),
      messages, abortSignal: options.abortSignal, permissionIntent: options.context?.permissionIntent },
  });
  const content = results.get(call.id) ?? '[Tool Error] Tool invocation returned no result.';
  // rc.2 fix: a foreground Shell's reported exit wins a later Stop during result delivery.
  const interrupted = isCancelledToolResultContent(content) || (options.abortSignal?.aborted === true
    && (shellSucceeded === undefined || call.input.run_in_background === true));
  return { content, interrupted, success: !interrupted && !isToolResultErrorContent(content)
    && (call.name !== 'bash' || shellSucceeded === true) };
}
