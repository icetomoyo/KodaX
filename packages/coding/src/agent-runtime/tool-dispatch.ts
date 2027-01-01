import { withToolBudget } from './tool-budget.js';
import { formatSerialScopeHaltedMessage } from './script/control.js';
/**
 * Tool dispatch — CAP-024 + CAP-025 + CAP-077 + CAP-078 + CAP-079
 *
 * Capability inventory:
 *   - docs/features/v0.7.29-capability-inventory.md#cap-024-tool-execution-dispatch
 *   - docs/features/v0.7.29-capability-inventory.md#cap-025-mcp-fallback-resolution
 *   - docs/features/v0.7.29-capability-inventory.md#cap-077-tool-dispatch-parallelization-bash-sequential-non-bash-parallel
 *   - docs/features/v0.7.29-capability-inventory.md#cap-078-per-result-post-processing-chain-mutation-reflection-outcome-tracking-edit-recovery-visibility-events
 *   - docs/features/v0.7.29-capability-inventory.md#cap-079-applytoolresultguardrail-post-tool-truncation-wrapping
 *
 * Class 1 (substrate middleware). The dispatch core: per-`tool_use`
 * block execution + MCP fallback + tool-result block construction +
 * parallel/sequential dispatch split + per-result post-processing.
 *
 * **`createToolResultBlock`** — assembles the `tool_result` content
 * block sent back to the assistant. Sets `is_error: true` when the
 * content matches the CAP-037 error envelope, otherwise omits the
 * field. Used in the dispatch loop's success / cancel / error paths
 * (4 call sites in agent.ts).
 *
 * **`executeToolCall` (CAP-024)** — invoked once per `tool_use` block
 * extracted from an assistant message. Sequence (load-bearing —
 * each step is a substrate hook in P3):
 *
 *   1. **Abort gate** — if `abortSignal.aborted`, return
 *      `CANCELLED_TOOL_RESULT_MESSAGE` (Issue 088 cancellation).
 *   2. **Visibility + start events** — for non-managed-protocol
 *      tools (CAP-035), emit `tool:start` extension event AND
 *      `events.onToolUseStart` (REPL display). Managed-protocol
 *      tools are silent.
 *   3. **Permission gate (CAP-010)** — `getToolExecutionOverride`
 *      consults the host (REPL prompts user, IDE shows native dialog).
 *      Returning a non-undefined value short-circuits the dispatch
 *      and uses the override as the tool result string.
 *   4. **Active-tool gate** — when `activeToolNames` is supplied (set
 *      by Agent declaration / runtime), an unknown tool returns a
 *      `[Tool Error] <name>: Tool is not active in the current
 *      runtime.` envelope.
 *   5. **Edit-recovery write block (CAP-015)** —
 *      `maybeBlockExistingFileWrite` checks the
 *      `runtimeSessionState.blockedEditWrites` set and returns a
 *      structured block message if the write would clobber an
 *      anchor-recovery target.
 *   6. **Tool execution** — `executeTool(name, input, ctx)` from the
 *      tool registry. The `reportToolProgress` callback is wired only
 *      when `events.onToolProgress` is set, to avoid synthesising the
 *      callback for every dispatch (FEATURE_067 v2).
 *   7. **MCP fallback hint (CAP-025)** — when a built-in tool returns a
 *      `[Tool Error]` envelope AND the context has an extension
 *      runtime, `withMcpFallbackHint` names a same-named MCP tool in the
 *      error. It never runs that tool, and only the 7-tool read-only
 *      allow-list gets a hint.
 *
 * The function returns raw ToolResult content because
 * the substrate dispatch loop also handles cancellation and parallel
 * tool execution at a higher level — wrapping into a block happens in
 * the loop, not here.
 *
 * **`withMcpFallbackHint` (CAP-025)** — see its docstring below.
 *
 * **`runToolDispatch` (CAP-077)** — splits assistant tool_use
 * blocks into bash and non-bash, runs non-bash tools in parallel
 * (`Promise.all`) and bash tools sequentially (so side-effecting bash
 * never races), and returns raw results. `applyPostToolProcessing` owns the
 * aggregate capacity decision only after visibility/reflection have formed
 * the final transcript batch. Individual tools and bridge targets do not
 * pre-truncate their output. Each iteration of the
 * bash sequential loop re-checks `abortSignal` (Issue 088 mid-batch
 * Ctrl+C); the upstream pre-tool abort gate (CAP-076 / `checkPreToolAbort`)
 * prevents this helper from running at all when the user has already
 * aborted before dispatch. Returns a `Map<id, content>` keyed by
 * `tool_use_id`.
 *
 * **`applyPostToolProcessing` (CAP-078 + CAP-079)** — per-result chain that runs
 * AFTER the dispatch map is built and BEFORE history push:
 *
 *   1. Mutation scope reflection (CAP-016 calling site) — appended
 *      ONCE per session when the mutation tracker crosses threshold,
 *      and only to a non-error mutation tool's content.
 *   2. `updateToolOutcomeTracking` (CAP-026 calling site) updates
 *      runtime outcome counters used by the auto-reroute judge.
 *   3. Edit-recovery message synthesis (CAP-015 calling site) — for
 *      `'edit'` tool results that carry an error envelope, build a
 *      synthetic recovery user message accumulated for the caller to
 *      append after the tool_results block.
 *   4. Visibility filter — only visible tool names enter the transcript.
 *   5. Final-batch capacity admission — visible, reflected results and the
 *      synthetic edit-recovery message share one aggregate decision.
 *   6. Visibility events — emit the admitted content to extensions/hosts.
 *
 * Returns `{ toolResults, editRecoveryMessages }` — the caller pushes
 * `toolResults` into history and (if non-empty) the recovery messages
 * as a `_synthetic: true` user message.
 *
 * Migration history: extracted from `agent.ts:873-880`
 * (`createToolResultBlock`), `agent.ts:1306-1379` (`executeToolCall`),
 * `agent.ts:1384-1392` (`MCP_FALLBACK_ALLOWED_TOOLS`),
 * `agent.ts:1394-1428` (`tryMcpFallback`, now `withMcpFallbackHint`) — pre-FEATURE_100 baseline
 * — during FEATURE_100 P2.  `runToolDispatch` and
 * `applyPostToolProcessing` extracted from `agent.ts:1271-1353`
 * — pre-FEATURE_100 baseline — during FEATURE_100 P3.3d.
 */

import type { ProposedFileChange } from '../tools/file-change.js';
import type { StructuredToolResult, ToolResult } from '../tools/types.js';
import { recordWrittenFile } from './written-files.js';
import { resolveExecutionCwd } from '../runtime-paths.js';
import { toolResultText } from '../tools/tool-result-content.js';
import { isSkillToolCall, SKILL_ACTION_DEFERRED } from '../tools/skill.js';
import type {
  KodaXEvents,
  KodaXToolEventMeta,
  KodaXToolExecutionContext,
  KodaXToolResultBlock,
} from '../types.js';
import type { KodaXToolUseBlock } from '@kodax-ai/llm';
import { isMcpCapabilityVisible } from '../tools/mcp-visibility.js';
import { withVisualImageAdmission } from '@kodax-ai/agent/media';
import { countTokens } from '@kodax-ai/agent';
import { projectModelToolDefinition } from '../tools/model-tool-definition.js';
import {
  emitKodaXDiagnostic,
  runToolAfterGuardrails,
  runToolBeforeGuardrails,
  type GuardrailContext,
  type RunnerToolCall,
  type RunnerToolResult,
  type ToolGuardrail,
} from '@kodax-ai/agent';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import { randomUUID } from 'node:crypto';
import { getExtensionExecutionScope, withExtensionExecutionScope } from '../extensions/execution-scope.js';
import {
  admitSlottedToolResultImages,
  executeTool,
  getToolDefinition,
  getRegisteredToolDefinition,
  isToolMutation,
  toolRequiresSerialExecution,
  resolveToolBridgeTarget,
  TOOL_CALL_NAME,
  TOOL_DESCRIBE_NAME,
  withStructuredToolResultCapture,
} from '../tools/index.js';
import type { RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import {
  executeRunScopedTool,
  listRunScopedTools,
  lookupRunScopedTool,
  runScopedToolMap,
  toModelToolDefinition,
} from './run-scoped-tools.js';
import { isToolDiscoverable } from '../tools/tool-search.js';
import { emitActiveExtensionEvent, runActiveToolAfterHook } from '../extensions/runtime.js';
import { isVisibleToolName } from './event-emitter.js';
import { extensionActorIdentity, getToolExecutionOverride, resolveUndoTargetPath } from './permission-gate.js';
import {
  type RunnableToolCall,
  maybeBlockExistingFileWrite,
  buildEditRecoveryUserMessage,
} from './middleware/edit-recovery.js';
import { isCancelledToolResultContent, isToolResultErrorContent } from './tool-result-classify.js';
import type { RuntimeSessionState } from './runtime-session-state.js';
import { applyToolResultBatchGuardrail } from '../tools/tool-result-policy.js';
import type { ToolResultBudget } from '../tools/tool-result-budget.js';
import {
  buildMutationScopeReflection,
  isMutationScopeSignificant,
  isMutationTool,
} from './middleware/mutation-reflection.js';
import { updateToolOutcomeTracking } from './middleware/tool-outcome-tracking.js';
import type { ExtensionEventEmitter } from './stream-handler-wiring.js';
import { estimateTokens } from '../tokenizer.js';

export function createToolResultBlock(
  toolUseId: string,
  content: ToolResult,
  metadata?: KodaXToolResultBlock['metadata'],
  isErrorOverride?: boolean,
): KodaXToolResultBlock {
  const isError = isErrorOverride ?? isToolResultErrorContent(content);
  return {
    type: 'tool_result',
    tool_use_id: toolUseId,
    content,
    ...(isError ? { is_error: true } : {}),
    ...(metadata || isCancelledToolResultContent(content)
      ? { metadata: { ...metadata, ...(isCancelledToolResultContent(content) ? { cancelled: true } : {}) } } : {}),
  };
}

interface ExecuteWithToolAfterParams {
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly toolCallId: string;
  readonly ctx: KodaXToolExecutionContext;
  readonly runScopedDefinition: RunScopedToolDefinition | undefined;
  readonly allowMcpFallback: boolean;
  readonly abortSignal: AbortSignal | undefined;
  readonly executionRecordTarget: RunnableToolCall;
}

async function executeWithToolAfter(params: ExecuteWithToolAfterParams): Promise<ToolResult> {
  let raw: StructuredToolResult;
  if (params.runScopedDefinition === undefined) {
    const { value, structured } = await withStructuredToolResultCapture(
      params.ctx,
      (captureCtx) => executeTool(params.name, params.input, captureCtx),
    );
    raw = structured ?? { content: value };
  } else {
    const result = await executeRunScopedTool(params.ctx, params.runScopedDefinition, params.input);
    raw = { ...result, content: await admitSlottedToolResultImages(result.content, params.ctx) };
  }
  const withHint = params.allowMcpFallback
    ? await withMcpFallbackHint(params.name, params.ctx, raw.content)
    : raw.content;
  const sessionId = params.ctx.contextIdentitySessionId ?? params.ctx.sessionId;
  const actorIdentity = extensionActorIdentity(params.ctx);
  const afterOutcome = await runActiveToolAfterHook(
    {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...actorIdentity,
      ...(params.ctx.runtimeRunId !== undefined ? { runId: params.ctx.runtimeRunId } : {}),
      toolCallId: params.toolCallId,
      name: params.name,
      input: params.input,
      result: {
        content: withHint,
        isError: raw.isError ?? isToolResultErrorContent(withHint),
        ...(raw.metadata !== undefined ? { metadata: raw.metadata } : {}),
        ...(raw.handoff !== undefined ? { handoff: raw.handoff } : {}),
        ...(raw.endRun !== undefined ? { endRun: raw.endRun } : {}),
        ...(raw.stopTurn === true ? { stopTurn: true } : {}),
      },
    },
    params.abortSignal ?? params.ctx.abortSignal,
  );
  const exec = toolExecution(params.executionRecordTarget);
  if (!afterOutcome.failedClosed && afterOutcome.result.handoff) {
    exec.handoffRequested = true;
    params.ctx.onHandoffRequested?.(afterOutcome.result.handoff);
  }
  if (!afterOutcome.failedClosed && afterOutcome.result.endRun) {
    exec.endRun = afterOutcome.result.endRun;
  }
  const rawIsError = raw.isError ?? isToolResultErrorContent(withHint);
  // Lock scope-invalidating signals directly from the raw tool outcome so a
  // failing tool:after hook can never disarm fail-closed halting.
  if (raw.haltSerialScope === true && rawIsError) {
    exec.haltSerialScope = true;
  }
  const readOnlyToolAfterAborted =
    afterOutcome.failedClosed
    && afterOutcome.result.metadata?.cancelled === true
    && raw.metadata?.outcomeUnknown !== true
    && !isToolMutation(
      params.name,
      runScopedToolMap(listRunScopedTools(params.ctx.extensionRuntime)),
    );
  if (
    raw.metadata?.outcomeUnknown === true
    || (!readOnlyToolAfterAborted && afterOutcome.result.metadata?.outcomeUnknown === true)
  ) {
    exec.outcomeUnknown = true;
  }
  if (raw.metadata?.cancelled === true || afterOutcome.result.metadata?.cancelled === true) {
    exec.cancelled = true;
  }
  if (raw.stopTurn === true || afterOutcome.result.stopTurn === true) {
    exec.stopTurn = true;
  }
  if (afterOutcome.result.isError !== undefined) {
    exec.isErrorOverride = afterOutcome.result.isError;
  }
  const contentRewritten = afterOutcome.result.content !== withHint;
  if (afterOutcome.failedClosed) {
    exec.outputPathOverride = null;
  } else if (afterOutcome.outputPathUpdate !== undefined) {
    exec.outputPathOverride = afterOutcome.outputPathUpdate;
  } else if (contentRewritten) {
    exec.outputPathOverride = null;
  }
  if (readOnlyToolAfterAborted) {
    return `[Cancelled] ${params.name}: Tool finished executing, but post-processing was cancelled before its output could be delivered (raw output withheld; read-only tool; no state modified).`;
  }
  return afterOutcome.result.content;
}

/** A `tool:before` handoff defers this call for a person; its record says so. */
function recordingHandoff(events: KodaXEvents, call: RunnableToolCall): KodaXEvents {
  return { ...events, onHandoffRequested: (request) => {
    toolExecution(call).handoffRequested = true;
    events.onHandoffRequested?.(request);
  } };
}

export async function executeToolCall(
  events: KodaXEvents,
  toolCall: RunnableToolCall,
  ctx: KodaXToolExecutionContext,
  runtimeSessionState: RuntimeSessionState,
  activeToolNames?: string[],
  abortSignal?: AbortSignal,
  allowMcpFallback = true,
): Promise<ToolResult> {
  // Issue 088: Check abort signal before executing each tool
  if (abortSignal?.aborted) {
    return CANCELLED_TOOL_RESULT_MESSAGE;
  }

  // NOTE: conservative tool-name repair (`Write` → `write`) happens ONCE
  // upstream in run-substrate via `repairToolBlockNames`, before history,
  // dispatch (bash routing), events, and the incomplete-tool scan read the
  // blocks — so the canonical name is used uniformly and `tool:start` /
  // `tool:result` cannot disagree. By the time a block reaches here its name
  // is already canonical.

  const visibleTool = isVisibleToolName(toolCall.name) && !toolExecution(toolCall).nested;
  const toolMeta = createToolEventMeta(events, toolCall.id, toolExecution(toolCall).id);
  if (visibleTool) {
    await emitActiveExtensionEvent('tool:start', {
      name: toolCall.name,
      id: toolCall.id,
      input: toolCall.input,
    });
    events.onToolUseStart?.({
      name: toolCall.name,
      id: toolCall.id,
      input: toolCall.input,
    }, toolMeta);
  }

  // Bridge meta-tools do not perform the requested operation themselves.
  // `tool_call` re-enters the gate below with the concrete target, while
  // `tool_describe` is read-only. Gating the wrapper as well would produce two
  // indistinguishable permission prompts for one bridged operation.
  const isBridgeMetaTool = toolCall.name === TOOL_CALL_NAME || toolCall.name === TOOL_DESCRIBE_NAME;
  if (!isToolDiscoverable(toolCall.name, ctx)) {
    return `[Tool Error] ${toolCall.name}: Tool is not active in the current runtime.`;
  }
  if (!isBridgeMetaTool) {
    const override = await getToolExecutionOverride(
      recordingHandoff(events, toolCall),
      toolCall.name,
      toolCall.input ?? {},
      toolCall.id,
      ctx.executionCwd,
      ctx.gitRoot,
      ctx.toolResultRecovery,
      ctx.contextIdentitySessionId ?? ctx.sessionId,
      toolCall.name === 'undo' ? resolveUndoTargetPath(ctx.backups) : undefined,
      extensionActorIdentity(ctx),
      abortSignal ?? ctx.abortSignal,
    );
    if (override !== undefined) {
      if (!toolExecution(toolCall).handoffRequested) {
        toolExecution(toolCall).isErrorOverride = true;
      }
      return override;
    }
    if (abortSignal?.aborted) {
      return CANCELLED_TOOL_RESULT_MESSAGE;
    }
  }

  if (activeToolNames && !activeToolNames.includes(toolCall.name)) {
    return `[Tool Error] ${toolCall.name}: Tool is not active in the current runtime.`;
  }

  if (toolCall.name === TOOL_DESCRIBE_NAME) {
    return describeBridgeTools(toolCall.input ?? {}, activeToolNames, ctx);
  }
  if (toolCall.name === TOOL_CALL_NAME) {
    return executeBridgeToolCall({
      events,
      bridgeCall: toolCall,
      ctx,
      runtimeSessionState,
      activeToolNames,
      abortSignal,
      allowMcpFallback,
    });
  }

  const blockedWrite = maybeBlockExistingFileWrite(toolCall, ctx, runtimeSessionState);
  if (blockedWrite) {
    return blockedWrite;
  }

  // FEATURE_067/229: inject per-call host hooks with stable tool/workflow meta.
  // FEATURE_247 (R7): always stamp `toolCallId` (the LLM tool_use block id) onto
  // the per-call ctx so host-registered tools can correlate a handler invocation
  // to its event stream / de-duplicate retries — both the hooks and no-hooks
  // branch carry it.
  // FEATURE_294: run-scoped host tools dispatch before the registry lookup so
  // a materialized lease tool executes through the capability channel even
  // though it never registers in TOOL_REGISTRY.
  // Registry-first mirrors the model-facing table (tool-resolution): a tool
  // registered after the binding wins, so the schema the model saw is the
  // implementation that executes.
  const runScopedDefinition = getToolDefinition(toolCall.name) === undefined
    ? lookupRunScopedTool(ctx.extensionRuntime, toolCall.name)
    : undefined;
  if (runScopedDefinition === undefined
    && getToolDefinition(toolCall.name) === undefined
    && activeToolNames?.includes(toolCall.name)) {
    // The name passed the frozen per-run candidate gate but resolves nowhere
    // live: the run-scoped host tool lease was revoked or expired mid-run.
    return `[Tool Error] ${toolCall.name}: Host tool lease was revoked or the tool is no longer bound to this run.`;
  }
  const ctxWithToolHooks = createContextForToolCall(events, toolCall, ctx);
  ctxWithToolHooks.discoveryToolNames = activeToolNames ?? ctx.discoveryToolNames;
  ctxWithToolHooks.invokeCheckedTool = ctx.invokeCheckedTool ?? ((name, input) => executeToolCall(
    events, nestedToolCall(toolCall, name, input), ctx, runtimeSessionState, activeToolNames, abortSignal, allowMcpFallback,
  ));

  events.onToolExecutionStart?.(
    { id: toolCall.id, name: toolCall.name },
    toolMeta,
  );
  let result: ToolResult;
  try {
    let executionCall = toolCall;
    const executeNative = () => {
      toolExecution(toolCall).executionStarted = true;
      return executeWithToolAfter({
        name: executionCall.name,
        input: executionCall.input ?? {},
        toolCallId: executionCall.id,
        ctx: ctxWithToolHooks,
        runScopedDefinition,
        allowMcpFallback,
        abortSignal,
        executionRecordTarget: toolCall,
      });
    };
    const beforeInvoke = ctxWithToolHooks.beforeToolInvoke;
    const execute = beforeInvoke ? async () => {
      executionCall = { ...toolCall, input: structuredClone(toolCall.input ?? {}) };
      await beforeInvoke({ ...executionCall, input: executionCall.input ?? {} });
      return executeNative();
    } : executeNative;
    result = await executeInExtensionScope(toolCall, ctxWithToolHooks, abortSignal, events, execute);
    recordWrittenFile(ctx.writtenFiles, executionCall, result, resolveExecutionCwd(ctx));

  } finally {
    events.onToolExecutionEnd?.(
      { id: toolCall.id, name: toolCall.name },
      toolMeta,
    );
  }
  return result;
}

export function executeInExtensionScope(
  call: RunnableToolCall, ctx: KodaXToolExecutionContext, signal: AbortSignal | undefined,
  events: KodaXEvents, execute: () => Promise<ToolResult>,
): Promise<ToolResult> {
  const admitted = () => withVisualImageAdmission(ctx.admitVisualObservation ? {
    reserve: (count, sourceKey) => {
      if (!ctx.reserveVisualOutput) throw new Error('MCP image output capacity unavailable.');
      return ctx.reserveVisualOutput(count * (2012 + countTokens(sourceKey)));
    },
    admit: async (bytes, mediaType, validation, sourceKey, imageOrdinal) => (await ctx.admitVisualObservation!(bytes, {
      validation, sourceKey, mediaType, signal: signal ?? ctx.abortSignal, source: { ...ctx.visualSource, imageOrdinal },
    })).content,
  } : undefined, execute);
  if (!ctx.sessionId || !ctx.runtimeRunId || !ctx.invokeCheckedTool) return admitted();
  const identity = { version: 1 as const, sessionId: ctx.sessionId, runId: ctx.runtimeRunId,
    invocationId: call.id, extensionId: getRegisteredToolDefinition(call.name)?.source.id ?? `tool:${call.name}` };
  const progressId = displayToolCallId(call);
  return withExtensionExecutionScope({ ...identity, signal: signal ?? ctx.abortSignal ?? new AbortController().signal,
    actors: ctx.actorControl, invokeTool: ctx.invokeCheckedTool,
    reportProgress: (progress) => {
      if (events.onToolProgress) events.onToolProgress({ id: progressId, message: progress.message,
        extension: { ...identity, extensionId: getExtensionExecutionScope()?.extensionId ?? identity.extensionId,
          data: progress.data } }, createToolEventMeta(events, progressId, toolExecution(call).id));
      else ctx.reportToolProgress?.(progress.message);
    },
  }, (scope) => { ctx.extensionExecution = scope; return admitted(); });
}

export function createToolEventMeta(
  events: Pick<KodaXEvents, 'workflowCorrelation'>,
  toolId: string,
  executionId?: string,
): KodaXToolEventMeta {
  return {
    toolId,
    ...(executionId === undefined ? {} : { executionId }),
    ...(events.workflowCorrelation !== undefined ? { workflowCorrelation: events.workflowCorrelation } : {}),
  };
}

export function createContextForToolCall(
  events: KodaXEvents,
  toolCall: RunnableToolCall,
  ctx: KodaXToolExecutionContext,
): KodaXToolExecutionContext {
  const toolMeta = createToolEventMeta(events, toolCall.id, toolExecution(toolCall).id);
  // Progress belongs to the model-issued call's item. A nested call has no item
  // of its own; its extension handler reports progress through its scope.
  const progressId = displayToolCallId(toolCall);
  const reportsProgress = events.onToolProgress !== undefined && !toolExecution(toolCall).nested;
  const visualSource = ctx.visualObservationOwner ? { visualSource: { ...ctx.visualSource, imageOrdinal: 0,
    toolCallId: toolCall.id, executionId: toolExecution(toolCall).id,
    callOrdinal: toolExecution(toolCall).ordinal ?? ctx.visualSource?.callOrdinal } } : {};
  return events.onToolProgress
      || events.onToolSandboxObservation
      || events.askUser
      || events.askUserMulti
      || events.askUserInput
      || events.onHandoffRequested
    ? {
        ...ctx,
        ...visualSource,
        toolCallId: toolCall.id,
        ...resultKeyedRecorders(ctx, toolCall),
        ...(events.onHandoffRequested
          ? { onHandoffRequested: events.onHandoffRequested }
          : {}),
        ...(reportsProgress
          ? {
              reportToolProgress: (message, detail) => {
                events.onToolProgress?.({ id: progressId, message, ...detail },
                  createToolEventMeta(events, progressId, toolExecution(toolCall).id));
              },
            }
          : {}),
        ...(events.onToolSandboxObservation
          ? {
              reportToolSandboxObservation: (observation) => {
                events.onToolSandboxObservation?.(
                  { id: toolCall.id, observation },
                  toolMeta,
                );
              },
            }
          : {}),
        ...(events.askUser
          ? { askUser: (options) => events.askUser!(options, toolMeta) }
          : {}),
        ...(events.askUserMulti
          ? { askUserMulti: (options) => events.askUserMulti!(options, toolMeta) }
          : {}),
        ...(events.askUserInput
          ? { askUserInput: (options) => events.askUserInput!(options, toolMeta) }
          : {}),
      }
    : { ...ctx, toolCallId: toolCall.id,
      ...visualSource,
      ...resultKeyedRecorders(ctx, toolCall) };
}

/** A tool reports under its call id; the batch keys results by execution, which differs for a nested call. */
function resultKeyedRecorders(
  ctx: KodaXToolExecutionContext, toolCall: RunnableToolCall,
): Pick<KodaXToolExecutionContext, 'recordToolResultArtifact' | 'recordToolFileChange'> {
  const keyOf = (sourceId: string) => (sourceId === toolCall.id ? toolExecution(toolCall).resultKey : sourceId);
  const { recordToolResultArtifact: artifact, recordToolFileChange: fileChange } = ctx;
  return {
    ...(artifact ? { recordToolResultArtifact: (sourceId: string, outputPath: string) => artifact(keyOf(sourceId), outputPath) } : {}),
    ...(fileChange ? { recordToolFileChange: (sourceId: string, change: ProposedFileChange) => fileChange(keyOf(sourceId), change) } : {}),
  };
}

function describeBridgeTools(
  input: Record<string, unknown>,
  activeToolNames: readonly string[] | undefined,
  ctx: KodaXToolExecutionContext,
): string {
  const names = readBridgeToolNames(input);
  if (names.length === 0) {
    return '[Tool Error] tool_describe: `name` or `names` is required.';
  }

  const active = activeToolNames ? new Set(activeToolNames) : undefined;
  const lines: string[] = [];
  for (const name of names) {
    if ((active && !active.has(name)) || !isToolDiscoverable(name, ctx)) {
      lines.push(`<!-- ${name}: not active in the current runtime -->`);
      continue;
    }
    let definition = getToolDefinition(name);
    if (definition === undefined) {
      const runScoped = lookupRunScopedTool(ctx.extensionRuntime, name);
      if (runScoped !== undefined) definition = toModelToolDefinition(runScoped);
    }
    if (!definition) {
      lines.push(`<!-- ${name}: not registered -->`);
      continue;
    }
    definition = projectModelToolDefinition(definition, getRegisteredToolDefinition(definition.name)?.source);
    lines.push(`<function>${JSON.stringify({
      name: definition.name,
      description: definition.description,
      parameters: definition.input_schema,
    })}</function>`);
  }

  return lines.join('\n');
}

function readBridgeToolNames(input: Record<string, unknown>): string[] {
  const names: string[] = [];
  const append = (value: unknown): void => {
    if (typeof value === 'string' && value.trim().length > 0) {
      names.push(value.trim());
    }
  };
  append(input.name);
  append(input.tool_name);
  for (const key of ['names', 'tools']) {
    const value = input[key];
    if (Array.isArray(value)) {
      for (const item of value) append(item);
    }
  }
  return [...new Set(names)];
}

async function executeBridgeToolCall(input: {
  readonly events: KodaXEvents;
  readonly bridgeCall: RunnableToolCall;
  readonly ctx: KodaXToolExecutionContext;
  readonly runtimeSessionState: RuntimeSessionState;
  readonly activeToolNames: readonly string[] | undefined;
  readonly abortSignal: AbortSignal | undefined;
  readonly allowMcpFallback: boolean;
}): Promise<ToolResult> {
  const resolved = resolveToolBridgeTarget(input.bridgeCall);
  if (!resolved?.ok) {
    return `[Tool Error] ${TOOL_CALL_NAME}: ${resolved?.error ?? 'invalid bridge call.'}`;
  }
  const targetCall = resolved.call;
  bindBridgeTarget(targetCall, input.bridgeCall);
  const targetName = targetCall.name;
  const targetInput = targetCall.input;
  if (targetName === TOOL_CALL_NAME || targetName === TOOL_DESCRIBE_NAME) {
    return `[Tool Error] ${TOOL_CALL_NAME}: bridge meta-tools cannot be called through ${TOOL_CALL_NAME}.`;
  }

  if (input.abortSignal?.aborted) {
    return CANCELLED_TOOL_RESULT_MESSAGE;
  }
  if (!isToolDiscoverable(targetName, input.ctx)) {
    return `[Tool Error] ${targetName}: Tool is not active in the current runtime.`;
  }
  const override = await getToolExecutionOverride(
    input.events,
    targetName,
    targetInput,
    targetCall.id,
    input.ctx.executionCwd,
    input.ctx.gitRoot,
    input.ctx.toolResultRecovery,
    input.ctx.contextIdentitySessionId ?? input.ctx.sessionId,
    targetName === 'undo' ? resolveUndoTargetPath(input.ctx.backups) : undefined,
    extensionActorIdentity(input.ctx),
    input.abortSignal ?? input.ctx.abortSignal,
  );
  if (override !== undefined) {
    if (!toolExecution(input.bridgeCall).handoffRequested) {
      toolExecution(input.bridgeCall).isErrorOverride = true;
    }
    return override;
  }
  if (input.abortSignal?.aborted) {
    return CANCELLED_TOOL_RESULT_MESSAGE;
  }
  if (input.activeToolNames && !input.activeToolNames.includes(targetName)) {
    return `[Tool Error] ${targetName}: Tool is not active in the current runtime.`;
  }

  const blockedWrite = maybeBlockExistingFileWrite(targetCall, input.ctx, input.runtimeSessionState);
  if (blockedWrite) {
    return blockedWrite;
  }

  const ctxWithToolHooks = createContextForToolCall(input.events, targetCall, input.ctx);
  ctxWithToolHooks.discoveryToolNames = input.activeToolNames ?? input.ctx.discoveryToolNames;
  ctxWithToolHooks.invokeCheckedTool = input.ctx.invokeCheckedTool ?? ((name, parameters) => executeToolCall(
    input.events, nestedToolCall(targetCall, name, parameters), input.ctx, input.runtimeSessionState,
    input.activeToolNames ? [...input.activeToolNames] : undefined, input.abortSignal, input.allowMcpFallback,
  ));
  const recordTargetArtifact = ctxWithToolHooks.recordToolResultArtifact;
  if (recordTargetArtifact !== undefined) {
    ctxWithToolHooks.recordToolResultArtifact = (toolCallId, outputPath) => {
      recordTargetArtifact(toolCallId, outputPath);
      recordTargetArtifact(toolExecution(input.bridgeCall).resultKey, outputPath);
    };
  }
  const toolMeta = createToolEventMeta(input.events, targetCall.id, toolExecution(targetCall).id);
  const runScopedTarget = getToolDefinition(targetName) === undefined
    ? lookupRunScopedTool(input.ctx.extensionRuntime, targetName)
    : undefined;
  input.events.onToolExecutionStart?.(
    { id: targetCall.id, name: targetName },
    toolMeta,
  );
  let result: ToolResult;
  try {
    toolExecution(input.bridgeCall).executionStarted = true;
    toolExecution(targetCall).executionStarted = true;
    result = await executeInExtensionScope(targetCall, ctxWithToolHooks, input.abortSignal, input.events, () => (
      executeWithToolAfter({
        name: targetName,
        input: targetInput,
        toolCallId: targetCall.id,
        ctx: ctxWithToolHooks,
        runScopedDefinition: runScopedTarget,
        allowMcpFallback: input.allowMcpFallback,
        abortSignal: input.abortSignal,
        executionRecordTarget: input.bridgeCall,
      })
    ));
    recordWrittenFile(input.ctx.writtenFiles, targetCall, result, resolveExecutionCwd(input.ctx));
  } finally {
    input.events.onToolExecutionEnd?.(
      { id: targetCall.id, name: targetName },
      toolMeta,
    );
  }
  return result;
}

// Only read-only / network-fetch tools may point at a same-named MCP tool.
// Write, edit, bash and other mutating tools never redirect to a remote
// capability, even as a suggestion.
export const MCP_FALLBACK_ALLOWED_TOOLS = new Set([
  'web_search',
  'web_fetch',
  'glob',
  'grep',
  'read',
  'code_search',
  'semantic_lookup',
]);

/**
 * CAP-025: when a read-only built-in fails and an MCP tool of the same name
 * exists, name it in the error so the model can choose `mcp_call`. The MCP
 * tool is never run here: running it under the built-in's permission would
 * skip the plan, accept-edits and Auto checks that `mcp_call` goes through.
 */
export async function withMcpFallbackHint(
  toolName: string,
  ctx: KodaXToolExecutionContext,
  output: ToolResult,
): Promise<ToolResult> {
  if (!MCP_FALLBACK_ALLOWED_TOOLS.has(toolName) || !ctx.extensionRuntime) return output;
  if (!toolResultText(output).startsWith('[Tool Error]')) return output;
  let id: string | undefined;
  try {
    const hits = await ctx.extensionRuntime.searchCapabilities('mcp', toolName, { kind: 'tool', limit: 1 });
    const hit = hits[0] as { id?: string; name?: string } | undefined;
    const matches = hit?.id !== undefined && (hit.name === toolName || hit.id.endsWith(`:${toolName}`));
    id = matches && isMcpCapabilityVisible(hit.id!, ctx) ? hit.id : undefined;
  } catch (error) {
    // Best effort: the original error still reaches the model unchanged.
    emitKodaXDiagnostic({
      source: 'coding:tool-dispatch',
      level: 'debug',
      message: `MCP fallback lookup failed for ${toolName}.`,
      detail: error,
    });
  }
  if (id === undefined) return output;
  const hint = `An MCP tool with the same name is available. If it fits this request, call mcp_call with id "${id}".`;
  return typeof output === 'string'
    ? `${output}

${hint}`
    : [...output, { type: 'text', text: hint }];
}

export interface RunToolDispatchInput {
  readonly toolBlocks: readonly KodaXToolUseBlock[];
  readonly events: KodaXEvents;
  readonly ctx: KodaXToolExecutionContext;
  readonly runtimeSessionState: RuntimeSessionState;
  readonly activeToolNames: string[] | undefined;
  readonly abortSignal: AbortSignal | undefined;
  /** Internal nested-execution boundary. Omission preserves native fallback behavior. */
  readonly allowMcpFallback?: boolean;
  readonly toolGuardrails?: readonly ToolGuardrail[];
  readonly guardrailContext?: GuardrailContext;
  /** Supplies the post-commit transcript to after-tool guardrails. */
  readonly getAfterGuardrailContext?: () => GuardrailContext;
  /** Receives the post-rewrite call keyed by the immutable provider tool id. */
  readonly finalToolBlocks?: Map<string, KodaXToolUseBlock>;
  /** Fires after every before-guardrail settles and before any tool executes. */
  readonly onToolCallsPrepared?: (blocks: readonly KodaXToolUseBlock[]) => void | Promise<void>;
  /**
   * Set for calls an extension handler makes through its execution scope. They
   * are not model tool calls, so Hosts get no item for them; `displayId` names
   * the model-issued call whose item shows the handler's progress.
   */
  readonly nested?: { readonly displayId?: string };
}

interface PreparedToolCall {
  readonly index: number;
  readonly call: RunnerToolCall;
  readonly blockedContent?: ToolResult;
}

interface ToolExecution {
  readonly id: string;
  readonly resultKey: string;
  readonly ordinal?: number;
  /** Model-issued call whose Host item represents this execution. */
  readonly displayId?: string;
  /** An extension handler's internal call: it has no Host item of its own. */
  readonly nested?: true;
  /** Explicit isError set by `tool:after` when overriding content-inferred error state. */
  isErrorOverride?: boolean;
  /** Explicit replacement or invalidation (`null`) of the recorded artifact `outputPath` from `tool:after`. */
  outputPathOverride?: string | null;
  /** The tool asked to end the Run once its batch settles. */
  endRun?: { readonly reason?: string };
  /** This call asked for a person; the request itself went to `onHandoffRequested`. */
  handoffRequested?: true;
  /** The host tool failed with an unknown side-effect outcome (disconnect/timeout/revoked/error). */
  outcomeUnknown?: true;
  /** The tool failed with a scope-invalidating error for its `serialScope`. */
  haltSerialScope?: true;
  /** Set right before tool execution starts (strictly after CAP-010 permission gate). */
  executionStarted?: true;
  /** The tool was cancelled by caller abort or cancel grace expiry. */
  cancelled?: true;
  /** Decoupled loop-control bit asking the turn loop to enter cancellation terminal. */
  stopTurn?: true;
}
const toolExecutions = new WeakMap<object, ToolExecution>();
export function toolExecution(call: { readonly id: string }): ToolExecution {
  let execution = toolExecutions.get(call);
  if (!execution) { execution = { id: `execution_${randomUUID()}`, resultKey: call.id }; toolExecutions.set(call, execution); }
  return execution;
}

/** Preserve a call's existing ToolExecution record on a cloned or hook-updated call block. */
export function inheritToolExecution(target: { readonly id: string }, source: { readonly id: string }): void {
  toolExecutions.set(target, toolExecution(source));
}

/** The model-issued call id a Host uses for this execution's item and progress. */
export function displayToolCallId(call: { readonly id: string }): string {
  return toolExecution(call).displayId ?? call.id;
}

/** A bridged target runs for its bridge call, which owns the Host item. */
export function bindBridgeTarget(target: { readonly id: string }, bridge: { readonly id: string }): void {
  toolExecutions.set(target, { ...toolExecution(target), displayId: displayToolCallId(bridge),
    ...(toolExecution(bridge).nested ? { nested: true as const } : {}) });
}

function nestedToolCall(owner: { readonly id: string }, name: string, input: Record<string, unknown>): RunnableToolCall {
  const call = { id: randomUUID(), name, input };
  toolExecutions.set(call, { id: `execution_${randomUUID()}`, resultKey: call.id, displayId: displayToolCallId(owner), nested: true });
  return call;
}

/**
 * CAP-077: dispatch the assistant's tool_use blocks. Non-bash
 * tools run in parallel via `Promise.all`; bash tools run sequentially
 * with a per-iteration `abortSignal` recheck (mid-batch Ctrl+C honored).
 * Results remain raw here because visibility filtering and mutation
 * reflection have not formed the final transcript batch yet.
 *
 * Returns a `Map<id, content>` keyed by tool_use_id. Caller threads the
 * map into `applyPostToolProcessing` (CAP-078).
 */
export async function runToolDispatch(
  input: RunToolDispatchInput,
): Promise<Map<string, ToolResult>> {
  const resultMap = new Map<string, ToolResult>();
  const preparedByIndex = new Map<number, PreparedToolCall>();
  const nonBashEntries = input.toolBlocks
    .map((block, index) => ({ block, index }))
    .filter(({ block }) => !requiresSerialToolExecution(block) && resolveToolSerialScope(block, input.ctx) === undefined);
  const preparedNonBash = await Promise.all(nonBashEntries.map(
    ({ block, index }) => prepareToolBlock(input, block, index),
  ));
  for (const prepared of preparedNonBash) {
    preparedByIndex.set(prepared.index, prepared);
  }
  for (let index = 0; index < input.toolBlocks.length; index += 1) {
    const block = input.toolBlocks[index]!;
    if (!requiresSerialToolExecution(block) && resolveToolSerialScope(block, input.ctx) === undefined) continue;
    preparedByIndex.set(index, await prepareToolBlock(input, block, index));
  }
  const preparedCalls = input.toolBlocks.map((_, index) => {
    const prepared = preparedByIndex.get(index);
    if (!prepared) throw new Error(`Tool call at index ${index} was not prepared.`);
    return prepared;
  });

  // The host commits these canonical calls to transcript/session before any
  // observer, permission hook, or executor can consume them.
  await input.onToolCallsPrepared?.(
    preparedCalls.map((prepared) => runnerCallToToolBlock(prepared.call)),
  );

  for (const prepared of preparedCalls) {
    if (prepared.blockedContent === undefined) continue;
    await emitToolCallStart(input.events, prepared.call);
    resultMap.set(toolExecution(prepared.call).resultKey, prepared.blockedContent);
  }

  // Read Skill results before planning task actions. Defer sibling actions
  // even on refused loads, including bridge and guardrail-blocked calls.
  const skillCalls = preparedCalls.filter(prepared => isSkillToolCall(prepared.call));
  for (const prepared of skillCalls) {
    const content = prepared.blockedContent ?? await executePreparedToolCall(input, prepared.call);
    resultMap.set(toolExecution(prepared.call).resultKey, content);
  }
  if (skillCalls.length > 0) {
    for (const sibling of preparedCalls) {
      const key = toolExecution(sibling.call).resultKey;
      if (resultMap.has(key)) continue;
      await emitToolCallStart(input.events, sibling.call);
      resultMap.set(key, input.abortSignal?.aborted ? CANCELLED_TOOL_RESULT_MESSAGE : SKILL_ACTION_DEFERRED);
    }
    return resultMap;
  }
  const parallel: PreparedToolCall[] = [];
  const scopedQueues = new Map<string, PreparedToolCall[]>();
  const serial: PreparedToolCall[] = [];
  const callScopes = new Map<PreparedToolCall, string>();
  const globalSerialCalls = new Set<PreparedToolCall>();
  const serialAffectedScopes = new Set<string>();
  const runnableCalls = preparedCalls.filter((prepared) => prepared.blockedContent === undefined);
  for (const prepared of runnableCalls) {
    const scope = resolveToolSerialScope(prepared.call, input.ctx)
      ?? resolveToolSerialScope(input.toolBlocks[prepared.index]!, input.ctx);
    if (scope !== undefined) callScopes.set(prepared, scope);
    if (
      requiresSerialToolExecution(input.toolBlocks[prepared.index]!)
      || requiresSerialToolExecution(prepared.call)
    ) {
      globalSerialCalls.add(prepared);
      if (scope !== undefined) serialAffectedScopes.add(scope);
    }
  }
  for (const prepared of runnableCalls) {
    const scope = callScopes.get(prepared);
    if (globalSerialCalls.has(prepared) || (scope !== undefined && serialAffectedScopes.has(scope))) {
      serial.push(prepared);
    } else if (scope !== undefined) {
      const queue = scopedQueues.get(scope);
      if (queue) queue.push(prepared);
      else scopedQueues.set(scope, [prepared]);
    } else {
      parallel.push(prepared);
    }
  }
  const haltedScopes = new Map<string, { readonly tool: string; readonly reason: 'outcome_unknown' | 'scope_invalidated' }>();
  const executeIntoResultMap = async (prepared: PreparedToolCall): Promise<void> => {
    const exec = toolExecution(prepared.call);
    try {
      const content = await executePreparedToolCall(input, prepared.call);
      resultMap.set(exec.resultKey, content);
    } catch (error) {
      const abortedWithError = (input.abortSignal?.aborted && isAbortLikeError(error, input.abortSignal))
        || (input.ctx.abortSignal?.aborted && isAbortLikeError(error, input.ctx.abortSignal));
      if (abortedWithError) {
        const bridge = resolveToolBridgeTarget(prepared.call);
        const toolName = bridge?.ok ? bridge.call.name : prepared.call.name;
        resultMap.set(
          exec.resultKey,
          resolveAbortedPreparedToolCall(input, prepared.call, toolName, Boolean(exec.executionStarted)),
        );
        return;
      }
      exec.isErrorOverride = true;
      if (exec.executionStarted) {
        exec.outcomeUnknown = true;
      }
      emitKodaXDiagnostic({
        source: 'coding:tool-dispatch',
        level: 'warn',
        message: `Unexpected tool dispatch error for "${prepared.call.name}".`,
        detail: error,
      });
      const message = error instanceof Error ? error.message : String(error);
      resultMap.set(exec.resultKey, `[Tool Error] ${prepared.call.name}: ${message}`);
    }
  };
  const runPreparedWithScope = async (prepared: PreparedToolCall): Promise<void> => {
    if (input.abortSignal?.aborted || input.ctx.abortSignal?.aborted) {
      const exec = toolExecution(prepared.call);
      exec.cancelled = true;
      exec.stopTurn = true;
      resultMap.set(exec.resultKey, CANCELLED_TOOL_RESULT_MESSAGE);
      return;
    }
    const scope = callScopes.get(prepared);
    const halted = scope !== undefined ? haltedScopes.get(scope) : undefined;
    if (scope !== undefined && halted !== undefined) {
      toolExecution(prepared.call).isErrorOverride = true;
      await emitToolCallStart(input.events, prepared.call);
      resultMap.set(
        toolExecution(prepared.call).resultKey,
        formatSerialScopeHaltedMessage(prepared.call.name, scope, halted.tool, halted.reason),
      );
      return;
    }
    await executeIntoResultMap(prepared);
    if (scope !== undefined && !haltedScopes.has(scope)) {
      const exec = toolExecution(prepared.call);
      if (exec.outcomeUnknown || exec.haltSerialScope) {
        haltedScopes.set(scope, {
          tool: prepared.call.name,
          reason: exec.outcomeUnknown ? 'outcome_unknown' : 'scope_invalidated',
        });
      }
    }
  };

  const concurrentTasks: Promise<void>[] = parallel.map((prepared) => executeIntoResultMap(prepared));
  for (const queue of scopedQueues.values()) {
    concurrentTasks.push((async () => {
      for (const prepared of queue) {
        await runPreparedWithScope(prepared);
      }
    })());
  }
  if (concurrentTasks.length > 0) {
    await Promise.allSettled(concurrentTasks);
  }

  for (const prepared of serial) {
    await runPreparedWithScope(prepared);
  }

  return resultMap;
}

function resolveToolSerialScope(
  call: { readonly id: string; readonly name: string; readonly input?: Record<string, unknown> },
  ctx?: KodaXToolExecutionContext,
): string | undefined {
  const target = resolveToolBridgeTarget(call);
  const name = target?.ok === true ? target.call.name : call.name;
  return getRegisteredToolDefinition(name)?.serialScope
    ?? lookupRunScopedTool(ctx?.extensionRuntime, name)?.serialScope;
}

export { formatSerialScopeHaltedMessage };

function requiresSerialToolExecution(
  call: { readonly id: string; readonly name: string; readonly input?: Record<string, unknown> },
): boolean {
  const target = resolveToolBridgeTarget(call);
  if (target?.ok === true) return toolRequiresSerialExecution(target.call.name, target.call.input);
  return toolRequiresSerialExecution(call.name, call.input ?? {});
}

async function prepareToolBlock(
  input: RunToolDispatchInput,
  block: KodaXToolUseBlock,
  index: number,
): Promise<PreparedToolCall> {
  const original: RunnerToolCall = {
    id: block.id,
    name: block.name,
    input: block.input as Record<string, unknown>,
  };
  let prepared: PreparedToolCall = { index, call: original };
  if (!input.abortSignal?.aborted && input.toolGuardrails?.length) {
    if (!input.guardrailContext) {
      throw new Error('Tool guardrails require a GuardrailContext.');
    }
    const outcome = await runToolBeforeGuardrails(
      original,
      input.toolGuardrails,
      input.guardrailContext,
      null,
    );
    prepared = outcome.kind === 'block'
      ? {
          index,
          call: outcome.call,
          blockedContent: normalizeGuardrailResult(outcome.result.content, true),
        }
      : { index, call: outcome.call };
  }
  const id = `execution_${randomUUID()}`;
  const execution: ToolExecution = { id, resultKey: input.toolBlocks.filter(candidate => candidate.id === block.id).length > 1 ? id : block.id, ordinal: index,
    ...(input.nested ? { nested: true as const, ...(input.nested.displayId ? { displayId: input.nested.displayId } : {}) } : {}) };
  toolExecutions.set(prepared.call, execution);
  toolExecutions.set(block, execution);
  input.finalToolBlocks?.set(block.id, runnerCallToToolBlock(prepared.call));
  return prepared;
}

const BASH_CANCEL_GRACE_MS = 3_000;
const DEFAULT_CANCEL_GRACE_MS = 750;

function isAbortLikeError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted && error === signal.reason) return true;
  return (
    typeof error === 'object'
    && error !== null
    && (error as { readonly name?: unknown }).name === 'AbortError'
  );
}

function resolveAbortedPreparedToolCall(
  input: RunToolDispatchInput,
  call: RunnerToolCall,
  name: string,
  entered: boolean,
  cancelGraceMs?: number,
): ToolResult {
  const execution = toolExecution(call);
  execution.cancelled = true;
  execution.stopTurn = true;
  if (!entered || !execution.executionStarted) {
    return CANCELLED_TOOL_RESULT_MESSAGE;
  }
  const mutating = isToolMutation(
    name,
    runScopedToolMap(listRunScopedTools(input.ctx.extensionRuntime)),
  );
  if (!mutating) {
    return `[Cancelled] ${name}: Operation cancelled while running (read-only tool; no state modified).`;
  }
  execution.outcomeUnknown = true;
  execution.isErrorOverride = true;
  const prefix = cancelGraceMs !== undefined
    ? `Cancellation timed out after ${cancelGraceMs}ms while the tool was running`
    : 'Operation was interrupted while running';
  return `[Tool Error] ${name}: ${prefix} — its outcome is unknown and it may still be running or have partially modified state. Inspect files, processes, or external state and wait or stop any running work before retrying.`;
}

async function executePreparedToolCall(
  input: RunToolDispatchInput,
  call: RunnerToolCall,
): Promise<ToolResult> {
  const parents = [input.abortSignal, input.ctx.abortSignal].filter((value): value is AbortSignal => !!value);
  const signal = AbortSignal.any(parents);
  const bridge = resolveToolBridgeTarget(call);
  const name = bridge?.ok ? bridge.call.name : call.name;
  let entered = false;
  try {
    return await withToolBudget(input.ctx, name, signal, !!input.nested, async () => {
      entered = true;
      const controller = new AbortController();
      const leaf = AbortSignal.any([signal, controller.signal]);
      const timeout = ['grep', 'glob', 'code_search'].includes(name) ? 30_000
        : ['read', 'edit', 'multi_edit', 'changed_diff', 'changed_diff_bundle'].includes(name) ? 60_000 : 3_660_000;
      const cancelGraceMs = name === 'bash' ? BASH_CANCEL_GRACE_MS : DEFAULT_CANCEL_GRACE_MS;
      let timer: NodeJS.Timeout | undefined;
      let cancelScheduled = false;
      let onCancel!: () => void;
      const expired = new Promise<ToolResult>(resolve => {
        onCancel = () => {
          if (cancelScheduled) return;
          cancelScheduled = true;
          clearTimeout(timer);
          // Cooperative tools return their own receipt during cancellation.
          // Script detaches first and records an unknown effect for stuck calls.
          timer = setTimeout(() => {
            resolve(resolveAbortedPreparedToolCall(input, call, name, true, cancelGraceMs));
          }, cancelGraceMs);
        };
        signal.addEventListener('abort', onCancel, { once: true });
        if (signal.aborted) {
          onCancel();
        } else {
          timer = setTimeout(() => {
            controller.abort(new Error('Tool deadline exceeded.'));
            resolve('[Tool Error] ' + name + ' timed out. Effects may be incomplete.');
          }, timeout);
        }
      });
      const admittedTask = executeAdmittedTool({
        ...input, abortSignal: leaf, ctx: { ...input.ctx, abortSignal: leaf },
        guardrailContext: input.guardrailContext && { ...input.guardrailContext, abortSignal: leaf },
      }, call);
      // Avoid unhandled rejections if cancel/deadline grace resolves before a failing tool settles.
      admittedTask.catch(() => undefined);
      try {
        return await Promise.race([expired, admittedTask]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onCancel);
      }
    });
  } catch (error) {
    if (signal.aborted && isAbortLikeError(error, signal)) {
      return resolveAbortedPreparedToolCall(input, call, name, entered);
    }
    throw error;
  }
}

async function executeAdmittedTool(input: RunToolDispatchInput, call: RunnerToolCall): Promise<ToolResult> {
  const authorize = input.ctx.authorizeShellHostExecution;
  const ctx = {
    ...input.ctx,
    ...(authorize !== undefined && input.guardrailContext !== undefined
      ? {
        authorizeShellHostExecution: (request: Parameters<typeof authorize>[0]) => (
          authorize(request, input.guardrailContext)
        ),
      }
      : {}),
    invokeCheckedTool: async (name: string, parameters: Record<string, unknown>) => {
      const id = randomUUID();
      const results = await runToolDispatch({ ...input,
        toolBlocks: [{ type: 'tool_use', id, name, input: parameters }],
        finalToolBlocks: undefined, onToolCallsPrepared: undefined, nested: { displayId: displayToolCallId(call) },
      });
      return results.get(id) ?? '[Tool Error] Nested tool did not return a result.';
    },
  };
  let content = await executeToolCall(
    input.events,
    call,
    ctx,
    input.runtimeSessionState,
    input.activeToolNames,
    input.abortSignal,
    input.allowMcpFallback,
  );
  if (input.toolGuardrails?.length && input.guardrailContext) {
    const initialResult: RunnerToolResult = {
      content,
      isError: toolExecution(call).isErrorOverride ?? isToolResultErrorContent(content),
    };
    const result = await runToolAfterGuardrails(
      call,
      initialResult,
      input.toolGuardrails,
      input.getAfterGuardrailContext?.() ?? input.guardrailContext,
      null,
    );
    if (result !== initialResult) {
      if (result.isError !== undefined) {
        toolExecution(call).isErrorOverride = result.isError;
      }
      const blockedByGuardrail = result.isError === true
        && (!initialResult.isError
          || (typeof result.content === 'string' && result.content.startsWith('[Guardrail ')));
      content = normalizeGuardrailResult(result.content, blockedByGuardrail);
    }
  }
  return content;
}

function runnerCallToToolBlock(call: RunnerToolCall): KodaXToolUseBlock {
  const block = {
    id: call.id,
    name: call.name,
    type: 'tool_use',
    input: call.input,
  } as KodaXToolUseBlock;
  toolExecutions.set(block, toolExecution(call));
  return block;
}

function normalizeGuardrailResult(content: RunnerToolResult['content'], isError: boolean): ToolResult {
  if (!isError || isToolResultErrorContent(content)) return content;
  return typeof content === 'string'
    ? `[Blocked] ${content}`
    : [{ type: 'text', text: '[Blocked]' }, ...content];
}

async function emitToolCallStart(
  events: KodaXEvents,
  call: RunnerToolCall,
): Promise<void> {
  if (!isVisibleToolName(call.name) || toolExecution(call).nested) return;
  await emitActiveExtensionEvent('tool:start', {
    name: call.name,
    id: call.id,
    input: call.input,
  });
  events.onToolUseStart?.({
    name: call.name,
    id: call.id,
    input: call.input,
  }, createToolEventMeta(events, call.id, toolExecution(call).id));
}

export interface PostToolProcessingInput {
  readonly toolBlocks: readonly KodaXToolUseBlock[];
  readonly resultMap: Map<string, ToolResult>;
  readonly events: KodaXEvents;
  readonly emitActiveExtensionEvent: ExtensionEventEmitter;
  /**
   * Tool execution context. The function MUTATES
   * `ctx.mutationTracker.reflectionInjected` to `true` on the first
   * significant mutation result it processes — this latch is owned
   * by the caller's tracker (per-session, propagates back through the
   * shared reference). The `readonly` modifier on this field protects
   * the input wrapper, NOT the tracker's interior. Callers passing a
   * non-shared tracker will lose the once-per-session invariant.
   */
  readonly ctx: KodaXToolExecutionContext;
  readonly runtimeSessionState: RuntimeSessionState;
  readonly toolResultBudget?: ToolResultBudget;
  /** A parent Runner owns review teaching; keep legacy standalone behavior by default. */
  readonly mutationScopeReflection?: boolean;
  /** Trusted artifacts recorded by tools during this dispatch. */
  readonly toolResultArtifactPaths?: ReadonlyMap<string, string>;
  /** What file tools changed during this dispatch, by result key. */
  readonly toolFileChanges?: ReadonlyMap<string, ProposedFileChange>;
}

/**
 * What the display guardrail admitted for one visible result, captured before
 * `events.onToolResult` observers run. Observers receive the live result block
 * and may rewrite it in place; without this snapshot a caller cannot tell an
 * observer rewrite apart from the guardrail's own truncation.
 */
export interface AdmittedToolResult {
  readonly content: KodaXToolResultBlock['content'];
  readonly isError: boolean;
}

export interface PostToolProcessingOutput {
  readonly toolResults: KodaXToolResultBlock[];
  readonly editRecoveryMessages: string[];
  /** Index-aligned with `toolResults`. */
  readonly admittedResults: readonly AdmittedToolResult[];
  /** True when any executed tool requested turn termination via `stopTurn`. */
  readonly shouldStopTurn: boolean;
}

/**
 * CAP-078: per-result post-processing chain. For each tool_use block,
 * in order:
 *   1. Mutation scope reflection — appended once when the tracker
 *      crosses threshold and the result is a non-error mutation tool.
 *   2. `updateToolOutcomeTracking` — outcome counters for the
 *      auto-reroute judge.
 *   3. Edit recovery message synthesis — for `'edit'` results carrying
 *      an error envelope.
 *   4. Visibility filter into the final `tool_result` accumulator.
 *   5. Aggregate capacity admission over the final visible/reflected batch
 *      plus its same-request edit-recovery message.
 *   6. Visibility events carrying the admitted content.
 *
 * Invisible tools (managed-protocol) are silently dropped from the
 * transcript: they neither emit visibility events nor push a
 * `tool_result` block. The `resultMap` lookup falls back to
 * `'[Error] No result'` for any block missing from the map.
 */
export async function applyPostToolProcessing(
  input: PostToolProcessingInput,
): Promise<PostToolProcessingOutput> {
  const toolResults: KodaXToolResultBlock[] = [];
  const editRecoveryMessages: string[] = [];
  let shouldStopTurn = false;

  for (const tc of input.toolBlocks) {
    const execution = toolExecution(tc);
    if (execution.stopTurn === true) {
      shouldStopTurn = true;
    }
    let content = input.resultMap.get(execution.resultKey) ?? '[Error] No result';
    // Scope reflection: when mutation tracker crosses threshold, append
    // once to a write tool result.
    if (
      input.mutationScopeReflection !== false
      && input.ctx.mutationTracker
      && !input.ctx.mutationTracker.reflectionInjected
      && !isToolResultErrorContent(content)
      && isMutationTool(tc.name)
      && isMutationScopeSignificant(input.ctx.mutationTracker)
    ) {
      const reflection = buildMutationScopeReflection(input.ctx.mutationTracker);
      content = typeof content === 'string'
        ? content + reflection
        : [...content, { type: 'text', text: reflection }];
      // MUTATION: latches the once-per-session contract — see
      // `PostToolProcessingInput.ctx` JSDoc for the ownership note.
      input.ctx.mutationTracker.reflectionInjected = true;
    }
    updateToolOutcomeTracking(tc, content, input.runtimeSessionState, input.ctx);
    if (tc.name === 'edit' && isToolResultErrorContent(content)) {
      const recoveryMessage = await buildEditRecoveryUserMessage(
        tc,
        toolResultText(content),
        input.runtimeSessionState,
        input.ctx,
      );
      if (recoveryMessage) {
        editRecoveryMessages.push(recoveryMessage);
      }
    }
    if (isVisibleToolName(tc.name)) {
      const outputPath = execution.outputPathOverride !== undefined
        ? (execution.outputPathOverride ?? undefined)
        : input.toolResultArtifactPaths?.get(execution.resultKey);
      const fileChange = input.toolFileChanges?.get(execution.resultKey);
      const metadata: Record<string, unknown> = {};
      if (outputPath) {
        metadata.truncated = true;
        metadata.capacityFallback = true;
        metadata.outputPath = outputPath;
      }
      if (fileChange) {
        metadata.fileChange = fileChange;
      }
      if (execution.cancelled === true) {
        metadata.cancelled = true;
      }
      if (execution.outcomeUnknown === true) {
        metadata.outcomeUnknown = true;
      }
      toolResults.push(createToolResultBlock(
        tc.id,
        content,
        Object.keys(metadata).length > 0 ? metadata : undefined,
        execution.isErrorOverride,
      ));
    }
  }

  const admission = await admitAndEmitVisibleToolResults(
    input,
    toolResults,
    editRecoveryMessages,
  );
  return {
    toolResults: admission.results,
    editRecoveryMessages,
    admittedResults: admission.admitted,
    shouldStopTurn,
  };
}

/** Shallow per-item copy: enough to detect an observer rewriting a block in place. */
function snapshotAdmittedContent(content: KodaXToolResultBlock['content']): KodaXToolResultBlock['content'] {
  return typeof content === 'string' ? content : content.map(item => ({ ...item }));
}

async function admitAndEmitVisibleToolResults(
  input: PostToolProcessingInput,
  toolResults: readonly KodaXToolResultBlock[],
  editRecoveryMessages: readonly string[],
): Promise<{ results: KodaXToolResultBlock[]; admitted: readonly AdmittedToolResult[] }> {
  const visibleBlocks = input.toolBlocks.filter(block => isVisibleToolName(block.name));
  toolResults.forEach((result, index) => {
    input.ctx.toolResultRecovery?.observeResult(visibleBlocks[index]!, result.is_error === true);
  });
  const recoveryMessageTokens = editRecoveryMessages.length > 0
    ? estimateTokens([{
        role: 'user',
        content: editRecoveryMessages.join('\n\n'),
        _synthetic: true,
      }])
    : 0;
  const guardedBatch = await applyToolResultBatchGuardrail(
    toolResults.map((result, index) => ({
      id: toolExecution(visibleBlocks[index]!).resultKey,
      toolName: visibleBlocks[index]!.name,
      content: result.content,
      ...(typeof result.metadata?.outputPath === 'string' && result.metadata.outputPath.length > 0
        ? { outputPath: result.metadata.outputPath }
        : {}),
    })),
    { ...input.ctx, canReadPagedContent: input.runtimeSessionState.activeTools.includes('read') },
    input.toolResultBudget,
    recoveryMessageTokens,
  );
  const guardedById = new Map(guardedBatch.entries.map((entry) => [entry.id, entry]));
  const finalResults = toolResults.map((sourceResult, index) => {
    const result = { ...sourceResult, is_error: sourceResult.is_error === true };
    const guarded = guardedById.get(toolExecution(visibleBlocks[index]!).resultKey);
    if (!guarded || guarded.content === result.content) {
      // FEATURE_296 (ADR-067): an over-budget batch admits with debt metadata
      // so the pair commits; the recovery ladder owns the next request.
      return guardedBatch.capacityDebt
        ? { ...result, metadata: { ...(result.metadata ?? {}), capacityDebt: true } }
        : result;
    }
    return {
      ...result,
      content: guarded.content,
      metadata: {
        ...(result.metadata ?? {}),
        truncated: true,
        capacityFallback: true,
        ...(guardedBatch.capacityDebt ? { capacityDebt: true } : {}),
        ...(guarded.outputPath ? { outputPath: guarded.outputPath } : {}),
      },
    };
  });
  const admitted = finalResults.map((result): AdmittedToolResult => ({
    content: snapshotAdmittedContent(result.content), isError: result.is_error === true }));
  for (const [index, result] of finalResults.entries()) {
    const toolBlock = visibleBlocks[index];
    if (!toolBlock) continue;
    const displayContent = toolResultText(result.content);
    await input.emitActiveExtensionEvent('tool:result', {
      id: toolBlock.id,
      name: toolBlock.name,
      content: displayContent,
    });
    input.events.onToolResult?.(
      { id: toolBlock.id, name: toolBlock.name, content: displayContent, toolResult: result },
      createToolEventMeta(input.events, toolBlock.id, toolExecution(toolBlock).id),
    );
  }
  return { results: finalResults, admitted };
}
