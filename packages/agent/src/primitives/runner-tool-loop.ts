/**
 * Runner Tool Loop — FEATURE_084 Shard 1 (v0.7.26).
 *
 * Extends the Layer A Runner generic-dispatch path with tool-call support.
 * Before Shard 1 the Runner could only do a single `system+user → assistant`
 * turn. Now the injected LLM callback may return a structured result that
 * declares tool calls; the Runner executes them, appends tool_use +
 * tool_result content blocks, and loops until the LLM stops emitting tool
 * calls (or MAX_TOOL_LOOP_ITERATIONS is reached).
 *
 * This Shard only landed the capability. At the time no built-in Agent
 * consumed it — the coding preset (the direct-engine path) continued to
 * dispatch through `registerPresetDispatcher` unchanged.
 *
 * @experimental Shape may be refined during the v0.7.26 shard rollout.
 */

import type {
  KodaXAssistantBlock,
  KodaXAnthropicHistory,
  KodaXContentBlock,
  KodaXRedactedThinkingBlock,
  KodaXTextBlock,
  KodaXThinkingBlock,
  KodaXToolResultBlock,
  KodaXToolResultContentItem,
  KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { reconcileAssistantContent, retainAnthropicNativeHistory } from '@kodax-ai/llm';
import type { Span } from '../tracing/index.js';

import type { Agent, AgentMessage, AgentTool } from './agent.js';

/**
 * Hard ceiling on tool-loop iterations. A single run may invoke at most this
 * many LLM turns (counting the initial turn); if the model keeps returning
 * tool calls past this limit we abort to prevent runaway behaviour.
 */
export const MAX_TOOL_LOOP_ITERATIONS = 20;

/**
 * Additional Runner iterations that lifecycle continuations may reserve beyond
 * the configured tool-loop cap. This is an internal safety allowance, not a
 * second unbounded loop: accepted input can still receive its promised next
 * generation, while a continuously submitting embedder cannot keep one Run
 * alive forever.
 */
export const MAX_RUN_CONTINUATION_ITERATIONS = 8;

/**
 * One tool invocation requested by the LLM.
 */
export interface RunnerToolCall {
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

/**
 * Structured LLM result. Returning this instead of a plain string lets the
 * Runner drive a tool loop. If `toolCalls` is empty or omitted the loop
 * terminates and `text` becomes the final output.
 */
export interface RunnerLlmResult {
  readonly nativeHistory?: KodaXAnthropicHistory;
  readonly contentBlocks?: readonly KodaXAssistantBlock[];
  /** Trusted adapter: bounded request preparation earns a turn credit only after verified progress. */
  readonly contextPreparationProgress?: () => boolean;
  readonly text: string;
  /** Identity shared by live output and the assistant message committed from this result. */
  readonly outputId?: string;
  readonly toolCalls?: readonly RunnerToolCall[];
  readonly stopReason?: string;
  /** Adapter could not finish a truncated text response. */
  readonly outputLimitReached?: boolean;
  /**
   * Provider-visible input messages synthesized by the LLM adapter for this
   * exact generation (for example a runtime reminder). Runner commits them
   * immediately before the generated assistant message so the authoritative
   * transcript remains a faithful prefix of the next provider request.
   */
  readonly injectedInputMessages?: readonly AgentMessage[];
  /**
   * v0.7.26 parity: extended-thinking blocks from the provider stream.
   * Must be preserved on the assistant message so (a) session resume can
   * re-render them and (b) Anthropic's extended-thinking API contract is
   * honoured — provider rejects the next turn with a 400 when a tool_use
   * turn's `thinking` block is missing from prior assistant history.
   */
  readonly thinkingBlocks?: readonly (KodaXThinkingBlock | KodaXRedactedThinkingBlock)[];
}

/**
 * LLM callback return type. `string` preserves the v0.7.23 single-turn
 * behaviour; `RunnerLlmResult` opts into the tool loop.
 */
export type RunnerLlmReturn = string | RunnerLlmResult;

/**
 * Observer callbacks fired around every tool invocation. Preset
 * dispatchers (e.g. the coding Runner-driven path) pass these through
 * `RunOptions.toolObserver` so REPL / CLI consumers see live
 * `onToolCall` / `onToolResult` events, matching the legacy task-engine
 * event surface (v0.7.22 agent.ts fired `events.onToolResult` at three
 * sites per invocation).
 */
/**
 * Structured block verdict returned from `RunnerToolObserver.beforeTool`.
 * Allows an observer to block a tool call with a synthetic error message, and
 * optionally trigger either an immediate ADR-102 `endRun` or a single-turn
 * `wrapUpRun` synthesis (used by runtime circuit breakers).
 */
export interface RunnerWrapUpSignal {
  readonly reason: string;
  readonly instruction?: string;
}

export interface RunnerBeforeToolBlock {
  readonly block: string;
  readonly endRun?: { readonly reason?: string };
  readonly wrapUpRun?: RunnerWrapUpSignal;
}

export type RunnerBeforeToolVerdict =
  | boolean
  | string
  | RunnerBeforeToolBlock
  | undefined;

export interface RunnerToolObserver {
  /**
   * Permission / policy gate fired BEFORE each tool invocation. Return
   * `true` (or `undefined`) to allow, `false` to block with a generic
   * message, a `string` to block with that message as the tool result,
   * or `{ block, endRun? }` to block and optionally terminate the run.
   * Used to hook plan-mode / accept-edits / extension `tool:before`
   * policies onto the Runner-driven path (v0.7.22 parity — legacy
   * `events.beforeToolExecute` surface).
   */
  readonly beforeTool?: (call: RunnerToolCall) => Promise<RunnerBeforeToolVerdict>;
  readonly onToolCall?: (call: RunnerToolCall) => void;
  readonly onToolResult?: (call: RunnerToolCall, result: RunnerToolResult) => void;
  readonly onToolExecutionStart?: (call: RunnerToolCall) => void;
  readonly onToolExecutionEnd?: (call: RunnerToolCall) => void;
}

/**
 * Context passed to a RunnableTool's `execute` function.
 */
export interface RunnerToolContext {
  readonly agent: Agent;
  readonly abortSignal?: AbortSignal;
  /** Transcript that the resulting tool_result batch will extend. */
  readonly transcript?: readonly AgentMessage[];
  /** The agent's Span, so tool implementations can nest custom spans if needed. */
  readonly agentSpan?: Span | null;
  /**
   * Current tool_use call id. Passed through so tool wrappers can correlate
   * progress events (`onToolProgress`) and other per-call side-effects with
   * the REPL's tool-block in the transcript. Populated by `executeRunnerToolCall`.
   */
  readonly toolCallId?: string;
  /** Exact prepared invocation; Provider ids alone need not be unique. */
  readonly toolCall?: RunnerToolCall;
  /** Exact ordinal in the prepared batch; provider call IDs may repeat. */
  readonly toolCallIndex?: number;
}

/**
 * Value returned by `RunnableTool.execute`. The `content` is what the LLM
 * sees in the next turn as `tool_result`:
 *
 *   - `string` — plain text (the default for most tools).
 *   - `readonly KodaXToolResultContentItem[]` — an array of typed items
 *     (text + image), used by multimodal tools like `read` on an image
 *     path. Provider serializers lower each item to the wire format
 *     (Anthropic accepts inline; image-capable OpenAI providers attach images
 *     after the paired tool responses, otherwise use a text placeholder).
 */
export interface RunnerToolResult {
  readonly content: string | readonly KodaXToolResultContentItem[];
  readonly isError?: boolean;
  readonly metadata?: Record<string, unknown>;
  /**
   * Ends the run once this batch settles, without another model call. The
   * run completes; `reason` reaches `RunResult.endedByTool`.
   */
  readonly endRun?: { readonly reason?: string };
  /**
   * Requests a single final wrap-up turn (no further tools executed) once this
   * batch settles, keeping gathered evidence instead of discarding the turn.
   */
  readonly wrapUpRun?: RunnerWrapUpSignal;
  /**
   * When `true` alongside `isError: true` on a tool with `resolveSerialScope`,
   * halts remaining calls in the same serial scope for this tool batch.
   */
  readonly haltSerialScope?: boolean;
}

/** Complete settled batch presented once before the tool_result message. */
export interface RunnerToolResultBatch {
  readonly calls: readonly RunnerToolCall[];
  readonly results: readonly RunnerToolResult[];
  readonly transcript: readonly AgentMessage[];
}

/** Optional host-owned transform for aggregate result admission. */
export type RunnerToolResultBatchTransform = (
  batch: RunnerToolResultBatch,
) => Promise<readonly RunnerToolResult[]>;

/**
 * A tool bundled with its executor. Extends `AgentTool` (the wire-format
 * `KodaXToolDefinition`) so it can be passed through to the provider
 * unchanged while also carrying a function the Runner can invoke.
 */
export interface RunnableTool extends AgentTool {
  /** Dynamic bridges retain the concrete target's serial execution requirement. */
  readonly requiresSerialExecution?: (input: Record<string, unknown>) => boolean;
  /** Optional stateful resource isolation key resolver (kept as a function so it is never serialized on the wire). */
  readonly resolveSerialScope?: (input: Record<string, unknown>) => string | undefined;
  readonly execute: (
    input: Record<string, unknown>,
    ctx: RunnerToolContext,
  ) => Promise<RunnerToolResult>;
}

/**
 * Narrowing helper — distinguishes a `RunnableTool` from a plain
 * `AgentTool`. An agent may declare both: the Runner only executes the
 * tools that carry an `execute` function.
 */
export function isRunnableTool(tool: AgentTool): tool is RunnableTool {
  return typeof (tool as { execute?: unknown }).execute === 'function';
}

export function requiresSerialToolExecution(agent: Agent, call: RunnerToolCall): boolean {
  if (call.name === 'bash') return true;
  const tool = agent.tools?.find(candidate => candidate.name === call.name);
  return tool !== undefined && isRunnableTool(tool) && tool.requiresSerialExecution?.(call.input) === true;
}

export function resolveToolSerialScope(agent: Agent, call: RunnerToolCall): string | undefined {
  const tool = agent.tools?.find(candidate => candidate.name === call.name);
  return tool !== undefined && isRunnableTool(tool) ? tool.resolveSerialScope?.(call.input) : undefined;
}

export function formatRunnerSerialScopeHaltedMessage(
  name: string,
  serialScope: string,
  causeTool: string,
  reason: 'outcome_unknown' | 'scope_invalidated',
): string {
  const detail = reason === 'outcome_unknown' ? 'unknown side-effect outcome' : 'scope-invalidating error';
  return `[Tool Error] SERIAL_SCOPE_HALTED: tool "${name}" in serial scope "${serialScope}" was not run because earlier call "${causeTool}" ended with ${detail}. Inspect settled calls and re-observe state before retrying.`;
}

/**
 * Narrowing helper for the LLM callback return shape.
 */
export function isRunnerLlmResult(value: unknown): value is RunnerLlmResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    'text' in value &&
    typeof (value as RunnerLlmResult).text === 'string'
  );
}

export function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && error === signal.reason) return true;
  return (
    typeof error === 'object'
    && error !== null
    && (error as { readonly name?: unknown }).name === 'AbortError'
  );
}

/**
 * Execute one tool call against the agent's declared tools. Emits a
 * ToolCallSpan under `ctx.agentSpan` when tracing is active. Returns a
 * `RunnerToolResult` — tool errors do not throw, they are surfaced with
 * `isError: true` so the LLM can see them in the next turn and react.
 */
export async function executeRunnerToolCall(
  call: RunnerToolCall,
  agent: Agent,
  ctx: RunnerToolContext,
): Promise<RunnerToolResult> {
  const throwIfAborted = (): void => {
    if (!ctx.abortSignal?.aborted) return;
    const error = new Error('Runner cancelled by caller.');
    error.name = 'AbortError';
    throw error;
  };
  throwIfAborted();
  const tool = agent.tools?.find((t) => t.name === call.name);
  const toolSpan = ctx.agentSpan
    ? ctx.agentSpan.addChild(`tool_call:${call.name}`, {
        kind: 'tool_call',
        toolName: call.name,
        inputPreview: safePreview(call.input),
        status: 'ok',
      })
    : null;

  if (!tool) {
    const error = new Error(
      `tool "${call.name}" not declared on agent "${agent.name}"`,
    );
    if (toolSpan) {
      toolSpan.setError(error);
      toolSpan.end();
    }
    return { content: `Error: ${error.message}`, isError: true };
  }

  if (!isRunnableTool(tool)) {
    const error = new Error(
      `tool "${call.name}" is declared on agent "${agent.name}" but has no executor — the Runner generic path only runs RunnableTool instances`,
    );
    if (toolSpan) {
      toolSpan.setError(error);
      toolSpan.end();
    }
    return { content: `Error: ${error.message}`, isError: true };
  }

  try {
    // Propagate the tool_use call id into the execute context so tool
    // wrappers can attach per-call side-effects (progress events,
    // telemetry, etc.) without threading the id through every layer.
    const executeCtx: RunnerToolContext = { ...ctx, toolCallId: call.id, toolCall: call };
    const result = await tool.execute(call.input, executeCtx);
    if (toolSpan) {
      if (result.isError) {
        toolSpan.setError(new Error(typeof result.content === 'string' ? result.content : '[non-text content]'));
      }
      toolSpan.end();
    }
    return result;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    if (toolSpan) {
      toolSpan.setError(error);
      toolSpan.end();
    }
    if (ctx.abortSignal?.aborted && isAbortLikeError(err, ctx.abortSignal)) throw error;
    return { content: `Error: ${error.message}`, isError: true };
  }
}

/**
 * Build the assistant message that captures one LLM turn. Preserves
 * thinking blocks (extended-thinking contract), text blocks, and tool_use
 * blocks in the order Anthropic's wire format expects: thinking → text →
 * tool_use. This mirrors v0.7.22 `agent.ts:2230`
 * (`[...thinkingBlocks, ...textBlocks, ...visibleToolBlocks]`) which the
 * Runner-driven path must preserve — without it Anthropic returns 400 on
 * the next turn when extended thinking is active, and session resume
 * loses the reasoning trace.
 */
export function buildAssistantMessageFromLlmResult(
  result: RunnerLlmResult,
): AgentMessage {
  const blocks: KodaXContentBlock[] = [];
  if (result.thinkingBlocks && result.thinkingBlocks.length > 0) {
    for (const tb of result.thinkingBlocks) {
      blocks.push(tb);
    }
  }
  if (result.text.length > 0) {
    const textBlock: KodaXTextBlock = { type: 'text', text: result.text };
    blocks.push(textBlock);
  }
  if (result.toolCalls && result.toolCalls.length > 0) {
    for (const call of result.toolCalls) {
      const useBlock: KodaXToolUseBlock = {
        type: 'tool_use',
        id: call.id,
        name: call.name,
        input: call.input,
      };
      blocks.push(useBlock);
    }
  }
  // If the LLM returned nothing we still emit an empty text block so the
  // message is well-formed.
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: '' } satisfies KodaXTextBlock);
  }
  const content = result.contentBlocks ? reconcileAssistantContent(result.contentBlocks, {
    textBlocks: result.text ? [{ text: result.text }] : [], thinkingBlocks: result.thinkingBlocks,
    toolBlocks: result.toolCalls?.map(call => ({ type: 'tool_use', id: call.id, name: call.name, input: call.input })),
  }) : blocks;
  return { role: 'assistant', content: content.length ? content : [{ type: 'text', text: '' }],
    ...(result.nativeHistory ? { nativeHistory: retainAnthropicNativeHistory(result.nativeHistory, content) } : {}),
    ...(result.outputId !== undefined ? { outputId: result.outputId } : {}) };
}

/**
 * Build the user message that carries tool_result blocks back to the LLM.
 * Provider serializers (Anthropic, OpenAI) both accept tool_result on the
 * user turn.
 */
export function buildToolResultMessage(
  calls: readonly RunnerToolCall[],
  results: readonly RunnerToolResult[],
): AgentMessage {
  const blocks: KodaXContentBlock[] = [];
  for (let i = 0; i < calls.length; i += 1) {
    const call = calls[i]!;
    const result = results[i]!;
    const block: KodaXToolResultBlock = {
      type: 'tool_result',
      tool_use_id: call.id,
      content: result.content,
      is_error: result.isError === true,
      ...(result.metadata ? { metadata: result.metadata } : {}),
    };
    blocks.push(block);
  }
  return { role: 'user', content: blocks, timestamp: new Date().toISOString() };
}

function safePreview(input: unknown): string {
  try {
    const json = JSON.stringify(input);
    if (json === undefined) return '[undefined]';
    return json.length > 200 ? `${json.slice(0, 200)}…` : json;
  } catch {
    return '[unserializable]';
  }
}
