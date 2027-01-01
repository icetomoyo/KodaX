import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isRunnableTool, type Agent, type RunnerToolObserver, type RunnerWrapUpSignal } from '@kodax-ai/agent';
import type { KodaXToolResultBlock, KodaXToolUseBlock } from '@kodax-ai/llm';
import type { KodaXManagedWorkBudget, ToolResultProjection } from '../../types.js';
import type { ToolResult } from '../../tools/types.js';
import { getRegisteredToolDefinition, getToolDefinition, getBuiltinToolDefinition, isToolMutation } from '../../tools/index.js';
import { withManualToolBranding } from '../../self-knowledge/tool-description.js';
import { isToolDiscoverable } from '../../tools/tool-search.js';
import { isToolDeferredLoading, isToolScriptCallable } from '../../tools/registry.js';
import { projectModelToolDefinition } from '../../tools/model-tool-definition.js';
import { shellToolDescription } from '../../tools/tool-definitions.js';
import { emitActiveExtensionEvent } from '../../extensions/runtime.js';
import { incrementManagedBudgetUsage } from '../../task-engine/_internal/managed-task/budget.js';
import { recordResearchEvidenceForTool } from '../../task-engine/_internal/managed-task/craft-reflection.js';
import { recordMutationForTool } from '../../task-engine/_internal/managed-task/tool-wrappers.js';
import { resolveExecutionCwd } from '../../runtime-paths.js';
import { applyPostToolProcessing, inheritToolExecution, runToolDispatch, toolExecution,
  type AdmittedToolResult, type RunToolDispatchInput } from '../tool-dispatch.js';
import { readOnlyWithoutApproval } from '../permission-gate.js';
import { runScriptCell, type ScriptCellLimits, type ScriptCellInput, type ScriptToolResult } from './cell.js';
import { validateJsonSchemaInput, type JsonSchemaNode, type ScriptSignatureLeaf } from './ts-schema.js';
import { listRunScopedTools, lookupRunScopedTool, runScopedToolMap, toModelToolDefinition } from '../run-scoped-tools.js';
import type { ReadFileStateCache } from '../../multi-instance/read-file-state-cache.js';

function sameToolResultContent(left: ToolResult, right: ToolResult): boolean {
  return typeof left === 'string' || typeof right === 'string' ? left === right : isDeepStrictEqual(left, right);
}

/**
 * The guest reads the producer's own evidence only while the model-visible copy
 * still derives from it. A `tool:after` rewrite or an in-place `onToolResult`
 * edit may have redacted that copy, so the original is withdrawn instead of
 * handing the sandbox what the hooks removed. Display-guardrail truncation is
 * the one accepted difference: the guest still receives the full source under
 * `maxTransferBytes` and `read_result` paging.
 */
function faithfulProjection(projection: ToolResultProjection | undefined, dispatched: ToolResult | undefined,
  result: KodaXToolResultBlock, admitted: AdmittedToolResult | undefined): ToolResultProjection | undefined {
  if (!projection || dispatched === undefined || !sameToolResultContent(dispatched, projection.content)) return undefined;
  if (!admitted || admitted.isError || result.is_error === true
    || !sameToolResultContent(result.content, admitted.content)) return undefined;
  const truncatedForDisplay = result.metadata?.truncated === true && result.metadata.capacityFallback === true;
  return sameToolResultContent(result.content, projection.content) || truncatedForDisplay ? projection : undefined;
}

/**
 * The leaf's own execution record. A call its handler made through
 * `invokeCheckedTool` has a record of its own, so it never controls the Run.
 */
function leafRunControl(block: KodaXToolUseBlock): Pick<ScriptToolResult, 'endRun' | 'handoffRequested' | 'outcomeUnknown' | 'haltSerialScope'> {
  const { endRun, handoffRequested, outcomeUnknown, haltSerialScope } = toolExecution(block);
  return {
    ...(endRun ? { endRun } : {}),
    ...(handoffRequested ? { handoffRequested } : {}),
    ...(outcomeUnknown ? { outcomeUnknown } : {}),
    ...(haltSerialScope ? { haltSerialScope } : {}),
  };
}

type PilotDispatch = Omit<RunToolDispatchInput, 'toolBlocks' | 'abortSignal'> & {
  readonly abortSignal?: AbortSignal;
  readonly toolObserver?: RunnerToolObserver;
  readonly mutationScopeReflection?: boolean;
};

/** Internal Script qualification probe. Not a public work mode or an alternative AMA executor.
 * The caller supplies raw host events, not a second budget-charging wrapper.
 */
export function createScriptPilot(dispatch: PilotDispatch, budget: KodaXManagedWorkBudget, ordinaryRoot?: Agent) {
  const parentReadCache = dispatch.ctx.readFileStateCache;
  // This cache describes model-visible reads, not data available to a fresh VM.
  // Guest selection may omit the body; mutations still invalidate native reads.
  const guestReadCache: ReadFileStateCache | undefined = parentReadCache && {
    lookup: () => ({ kind: 'miss' }), record: () => {},
    forget: path => parentReadCache.forget(path),
    clear: () => parentReadCache.clear(),
    size: () => parentReadCache.size(),
  };
  const activeToolNames = dispatch.activeToolNames ?? [];
  const deferredLoadingActive = activeToolNames.includes('tool_search')
    && activeToolNames.includes('tool_call')
    && getRegisteredToolDefinition('tool_search')?.source.kind === 'builtin'
    && getRegisteredToolDefinition('tool_call')?.source.kind === 'builtin'
    && isToolDiscoverable('tool_search', dispatch.ctx)
    && isToolDiscoverable('tool_call', dispatch.ctx);
  // A host tool reusing a builtin name is not the builtin the Script contract was qualified for.
  const registrations = new Map(activeToolNames.flatMap(name => {
    const registration = getRegisteredToolDefinition(name);
    const shadowsBuiltin = registration?.source.kind !== 'builtin' && getBuiltinToolDefinition(name) !== undefined;
    const deferred = deferredLoadingActive && isToolDeferredLoading(name);
    return registration && !shadowsBuiltin && !deferred && isToolScriptCallable(registration) && isToolDiscoverable(name, dispatch.ctx)
      ? [[name, registration] as const] : [];
  }));
  const scoped = runScopedToolMap(listRunScopedTools(dispatch.ctx.extensionRuntime).filter(tool => tool.scriptCallable !== false
    && !(deferredLoadingActive && isToolDeferredLoading(tool.name, tool))
    && !getRegisteredToolDefinition(tool.name) && activeToolNames.includes(tool.name) && isToolDiscoverable(tool.name, dispatch.ctx)));
  const tools: ScriptSignatureLeaf[] = [...registrations].map(([name, registration]): ScriptSignatureLeaf => {
    const projected = withManualToolBranding(
      projectModelToolDefinition(getToolDefinition(name)!, registration.source),
      dispatch.ctx.selfManual?.productName,
    );
    const base: ScriptSignatureLeaf = {
      ...projected,
      sideEffect: registration.sideEffect,
      ...(registration.outputSchema !== undefined ? { outputSchema: registration.outputSchema } : {}),
      ...(registration.serialScope !== undefined ? { serialScope: registration.serialScope } : {}),
      ...(registration.requiresSerialExecution ? { requiresSerialExecution: registration.requiresSerialExecution } : {}),
    };
    if (name !== 'bash') return base;
    const shellMode = dispatch.ctx.allowBackgroundShell === false ? 'foreground-only' : 'foreground';
    const { monitor: _monitor, ...shellProps } = base.input_schema.properties;
    return { ...base, description: base.description === shellToolDescription('native') ? shellToolDescription(shellMode)
      : `${base.description} This Script pilot supports foreground commands only.`,
      input_schema: { ...base.input_schema, properties: { ...shellProps,
        run_in_background: { type: 'boolean', const: false, description: 'Must be false in this Script pilot.' } } } };
  }).concat([...scoped.values()].map((definition): ScriptSignatureLeaf => ({
    ...toModelToolDefinition(definition),
    sideEffect: definition.sideEffect,
    ...(definition.outputSchema !== undefined ? { outputSchema: definition.outputSchema } : {}),
    ...(definition.serialScope !== undefined ? { serialScope: definition.serialScope } : {}),
  })));
  const signals = [dispatch.abortSignal, dispatch.ctx.abortSignal].filter((signal): signal is AbortSignal => signal !== undefined);
  const signal = signals.length ? AbortSignal.any(signals) : undefined;
  function assertActive(name: string): void {
    const stable = registrations.has(name) ? getRegisteredToolDefinition(name) === registrations.get(name)
      : scoped.has(name) && !getRegisteredToolDefinition(name)
        && isDeepStrictEqual(lookupRunScopedTool(dispatch.ctx.extensionRuntime, name), scoped.get(name));
    if (!stable
      || !dispatch.activeToolNames?.includes(name) || !isToolDiscoverable(name, dispatch.ctx)) {
      throw new Error(`Tool ${name} is outside this Script pilot or its binding changed.`);
    }
  }
  return {
    tools,
    run: (code: string, limits: ScriptCellLimits, durability: Pick<ScriptCellInput, 'bindings' | 'onCall' | 'onPrepared' | 'onReceipt' | 'storedValues' | 'onStore' | 'onOutput' | 'onYield' | 'workerSlot'> = {}) => runScriptCell({
      code, limits, toolNames: tools.map(tool => tool.name), signal, ...durability, concurrentPreparation: true,
      invoke: async (name, input, signal, sequence, admit, prepare, awaitPerson) => {
        assertActive(name);
        const block: KodaXToolUseBlock = { type: 'tool_use', id: `script_${randomUUID()}_${sequence}`, name, input };
        const finalToolBlocks = new Map<string, KodaXToolUseBlock>();
        const artifacts = new Map<string, string>();
        let projection: ToolResultProjection | undefined;
        let shellExecutionOutcome: { success: boolean } | undefined;
        let observerBlocked = false;
        let observerEndRun: { readonly reason?: string } | undefined;
        let observerWrapUpRun: RunnerWrapUpSignal | undefined;
        let admittedParallel = false;
        let admissionError: unknown;
        const resolveSerialScope = (toolName: string): string | undefined => (
          scoped.get(toolName)?.serialScope ?? registrations.get(toolName)?.serialScope
        );
        const canParallel = (call: { name: string; input: Record<string, unknown> }): boolean => {
          const rootTool = (ordinaryRoot ?? dispatch.guardrailContext?.agent)?.tools?.find(tool => tool.name === call.name);
          return resolveSerialScope(call.name) === undefined
            && !isToolMutation(call.name, scoped)
            && !(rootTool && isRunnableTool(rootTool) && rootTool.requiresSerialExecution?.(call.input) === true);
        };
        const ctx = { ...dispatch.ctx, abortSignal: signal, readFileStateCache: guestReadCache,
          ...(dispatch.ctx.visualObservationOwner ? { visualSource: { ...dispatch.ctx.visualSource,
            imageOrdinal: 0, leafReceiptId: sequence } } : {}),
          beforeToolInvoke: async (call: { readonly id: string; readonly name: string; readonly input: Record<string, unknown> }) => {
            try {
              await dispatch.ctx.beforeToolInvoke?.(call);
              if (call.id === block.id) {
                if (admittedParallel && !canParallel(call)) throw new Error('Hook changed Script call to require serial execution; retry explicitly after this cell settles.');
                await prepare({ id: sequence, name: call.name, input: call.input });
                const updated: KodaXToolUseBlock = { type: 'tool_use', ...call };
                inheritToolExecution(updated, finalToolBlocks.get(block.id) ?? block);
                finalToolBlocks.set(block.id, updated);
                signal.throwIfAborted();
                assertActive(call.name);
              }
            } catch (error) {
              if (call.id === block.id) admissionError = error;
              throw error;
            }
          },
          recordToolResultProjection: (id: string, value: ToolResultProjection) => {
            // A nested `invokeCheckedTool` reports under its own id; adopting it
            // would hand the guest a view of evidence this leaf never returned.
            if (id === block.id) projection = value;
            dispatch.ctx.recordToolResultProjection?.(id, value);
          },
          reportShellExecutionOutcome: (outcome: { success: boolean }) => {
            shellExecutionOutcome = outcome;
            dispatch.ctx.reportShellExecutionOutcome?.(outcome);
          },
          recordToolResultArtifact: (id: string, outputPath: string) => {
            artifacts.set(id, outputPath);
            dispatch.ctx.recordToolResultArtifact?.(id, outputPath);
          },
        };
        const currentCall = () => finalToolBlocks.get(block.id) ?? block;
        const events: typeof dispatch.events = { ...dispatch.events,
          beforeToolExecute: async (...args) => {
            const verdict = await dispatch.toolObserver?.beforeTool?.(currentCall());
            if (verdict !== undefined && verdict !== true) {
              observerBlocked = true;
              if (typeof verdict === 'object' && verdict !== null) {
                if (verdict.endRun !== undefined) observerEndRun = verdict.endRun;
                if (verdict.wrapUpRun !== undefined) observerWrapUpRun = verdict.wrapUpRun;
                return verdict.block;
              }
              return verdict;
            }
            return await awaitPerson(() => (dispatch.events.beforeToolExecute ?? readOnlyWithoutApproval)(...args));
          },
          // Absent, an extension ask is refused; present, it waits for a person.
          ...(dispatch.events.requestToolApproval ? { requestToolApproval: (...args: Parameters<NonNullable<typeof dispatch.events.requestToolApproval>>) =>
            awaitPerson(() => dispatch.events.requestToolApproval!(...args)) } : {}),
          onToolUseStart: (...args) => {
            dispatch.toolObserver?.onToolCall?.(currentCall());
            dispatch.events.onToolUseStart?.(...args);
          },
          onToolExecutionEnd: (...args) => {
            dispatch.toolObserver?.onToolExecutionEnd?.(currentCall());
            dispatch.events.onToolExecutionEnd?.(...args);
          },
          onToolExecutionStart: (...args) => {
          assertActive(args[0].name);
          if (signal.aborted) throw new Error('Script cancelled before execution.');
          if (budget.spentBudget >= budget.totalBudget) throw new Error('Script work budget exhausted.');
          incrementManagedBudgetUsage(budget);
          const call = finalToolBlocks.get(block.id) ?? block;
          if (ctx.mutationTracker) recordMutationForTool(ctx.mutationTracker, call.name, call.input ?? {}, { viaScript: true });
          dispatch.toolObserver?.onToolExecutionStart?.(call);
          dispatch.events.onToolExecutionStart?.(...args);
        } };
        const resultMap = await runToolDispatch({ ...dispatch, ctx, events,
          allowMcpFallback: false,
          toolBlocks: [block], activeToolNames: tools.map(tool => tool.name), abortSignal: signal, finalToolBlocks,
          guardrailContext: dispatch.guardrailContext ? { ...dispatch.guardrailContext, abortSignal: signal } : undefined,
          getAfterGuardrailContext: dispatch.getAfterGuardrailContext
            ? () => ({ ...dispatch.getAfterGuardrailContext!(), abortSignal: signal }) : undefined,
          onToolCallsPrepared: async blocks => {
            for (const prepared of blocks) {
              assertActive(prepared.name);
              if (prepared.name === 'bash' && (prepared.input?.run_in_background || prepared.input?.monitor)) {
                throw new Error('Script pilot supports foreground shell commands only.');
              }
              const rawSchema = (scoped.get(prepared.name)?.inputSchema ?? registrations.get(prepared.name)?.input_schema) as JsonSchemaNode | undefined;
              const validationError = validateJsonSchemaInput(rawSchema, prepared.input);
              if (validationError) {
                throw new Error(`${prepared.name}: invalid input (${validationError})`);
              }
            }
            await dispatch.onToolCallsPrepared?.(blocks);
            const canonical = blocks[0]!;
            admittedParallel = canParallel(canonical);
            await admit(
              admittedParallel,
              { id: sequence, name: canonical.name, input: canonical.input },
              resolveSerialScope(canonical.name),
            );
          },
        });
        if (admissionError !== undefined) throw admissionError;
        const canonical = finalToolBlocks.get(block.id) ?? block;
        // One block per dispatch, so this leaf's result key is its own call id.
        const dispatched = resultMap.get(block.id);
        const processed = await applyPostToolProcessing({ toolBlocks: [canonical], resultMap, events,
          emitActiveExtensionEvent, ctx, runtimeSessionState: dispatch.runtimeSessionState, toolResultArtifactPaths: artifacts,
          mutationScopeReflection: dispatch.mutationScopeReflection });
        const result = processed.toolResults[0];
        if (!result) throw new Error('Script leaf produced no visible result.');
        const matchedProjection = faithfulProjection(projection, dispatched, result, processed.admittedResults[0]);
        // Display truncation protects the model's context, and cell code is not that context: the cell gets the
        // whole result. Its notice would otherwise send the code to reread a saved file it already holds.
        const settled = { content: matchedProjection?.content ?? result.content, isError: observerBlocked || result.is_error === true
          || (canonical.name === 'bash' && shellExecutionOutcome?.success !== true),
          ...(matchedProjection?.sourceContent !== undefined ? { sourceContent: matchedProjection.sourceContent } : {}),
          ...(matchedProjection?.data ? { data: matchedProjection.data } : {}),
          metadata: { ...result.metadata, toolCall: canonical, editRecoveryMessages: processed.editRecoveryMessages,
            ...(typeof matchedProjection?.modelContent === 'string' ? { scriptModelContent: matchedProjection.modelContent } : {}),
            ...(shellExecutionOutcome ? { shellExecutionOutcome } : {}) } };
        recordResearchEvidenceForTool(ctx.researchEvidenceTracker, {
          toolName: canonical.name,
          input: canonical.input ?? {},
          content: settled.content,
          isError: settled.isError,
          metadata: settled.metadata,
          data: settled.data,
          cwd: resolveExecutionCwd(ctx),
          viaScript: true,
        });
        dispatch.toolObserver?.onToolResult?.(canonical, settled);
        const control = leafRunControl(block);
        return {
          ...settled,
          metadata: {
            ...settled.metadata,
            ...(control.outcomeUnknown ? { outcomeUnknown: true } : {}),
          },
          ...control,
          ...(observerEndRun !== undefined && control.endRun === undefined ? { endRun: observerEndRun } : {}),
          ...(observerWrapUpRun !== undefined && control.endRun === undefined && observerEndRun === undefined
            ? { wrapUpRun: observerWrapUpRun }
            : {}),
        };
      },
    }),
  };
}
