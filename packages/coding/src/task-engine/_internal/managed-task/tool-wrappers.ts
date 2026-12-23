

import type { ProposedFileChange } from '../../../tools/file-change.js';
import type { KodaXToolDefinition } from '@kodax-ai/llm';
import { admitSlottedToolResultImages } from '../../../tools/registry.js';
import {
  isStructuredToolResult,
  type KodaXHandoffRequest,
  type StructuredToolResult,
  type ToolHandlerReturn,
} from '../../../tools/types.js';
import { runActiveToolAfterHook } from '../../../extensions/runtime.js';
import { extensionActorIdentity } from '../../../agent-runtime/permission-gate.js';
import type {
  RunnableTool,
  RunnerToolContext,
  RunnerToolResult,
} from '@kodax-ai/agent';
import { incrementManagedBudgetUsage } from './budget.js';
import { isToolResultErrorContent } from '../../../agent-runtime/tool-result-classify.js';
import { recordWrittenFile } from '../../../agent-runtime/written-files.js';
import { resolveExecutionCwd } from '../../../runtime-paths.js';
import type { ManagedTaskBudgetController } from './budget.js';
import { recordResearchEvidenceForTool } from './craft-reflection.js';
import type {
  KodaXEvents,
  KodaXShellHostExecutionAuthorizer,
  KodaXToolExecutionContext,
  ManagedMutationTracker,
} from '../../../types.js';
import { matchesShellPattern, SHELL_WRITE_PATTERNS } from './tool-policy.js';
import { invalidateAutoFilesystemOverviewCache } from '../../../repo-intelligence/index.js';

// =============================================================================
// Tool wrapping: coding handler -> RunnableTool
// =============================================================================

/**
 * File-mutating tool names. MUST mirror every tool registered with
 * `sideEffect: 'mutates-fs'` in `tool-definitions.ts`; a Worker that uses any
 * of them contributes to managed-task mutation accounting.
 *
 * This is hardcoded rather than derived from `BUILTIN_TOOL_DEFINITIONS` at
 * module load. Importing that registry here pulls its handler chain, which has
 * a transitive cycle back through `construction/agent-resolver.ts` and leaves
 * `BUILTIN_TOOL_DEFINITIONS` uninitialised mid-load. The drift risk is closed
 * by a registry-parity unit test in `tool-wrappers.test.ts`.
 */
export const MUTATES_FS_TOOL_NAMES: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'multi_edit',
  'insert_after_anchor',
  'undo',
  'worktree_create',
  'worktree_remove',
  'stage_construction',
  'stage_agent_construction',
  'stage_self_modify',
]);

/**
 * The subset of `MUTATES_FS_TOOL_NAMES` whose mutated file path is not carried
 * in the tool input because the handler computes it internally. Each call bumps
 * `unattributedWriteOps` so managed-task accounting still sees the mutation.
 */
const UNATTRIBUTED_WRITE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'undo',
  'worktree_create',
  'worktree_remove',
  'stage_construction',
  'stage_agent_construction',
  'stage_self_modify',
]);

const SHELL_STATE_CHANGE_PATTERNS: readonly string[] = [
  '\\bchmod\\b',
  '\\bchown\\b',
  '\\bgit\\s+(?:add|commit|push|merge|rebase|reset|checkout\\s+[^-]|rm)\\b',
  '\\bnpm\\s+(?:install|publish|update|rm|add|remove)\\b',
  '\\bpnpm\\s+(?:install|publish|update|rm|add|remove)\\b',
  '\\byarn\\s+(?:add|publish|remove|install|upgrade)\\b',
];

const RISKY_SHELL_MUTATION_PATTERNS: readonly string[] = [
  ...SHELL_WRITE_PATTERNS,
  ...SHELL_STATE_CHANGE_PATTERNS,
];
const RISKY_SHELL_MUTATION_PATTERNS_LOWER: readonly string[] =
  RISKY_SHELL_MUTATION_PATTERNS.map((pattern) => pattern.toLowerCase());

function lineCount(text: unknown): number {
  return typeof text === 'string' ? text.split('\n').length : 0;
}

function matchesRiskyShellMutation(command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  return (
    matchesShellPattern(trimmed, RISKY_SHELL_MUTATION_PATTERNS)
    || matchesShellPattern(trimmed.toLowerCase(), RISKY_SHELL_MUTATION_PATTERNS_LOWER)
  );
}

/**
 * Estimated touched lines for a mutation, not net delta. An 80-line function
 * rewritten into another 80-line function touches about 80 lines, not 0.
 */
function estimateTouchedLines(input: Record<string, unknown>): number {
  if (typeof input.content === 'string') return lineCount(input.content);
  if (Array.isArray(input.edits)) {
    const sum = input.edits.reduce((acc: number, raw) => {
      const edit = raw as { old_string?: unknown; new_string?: unknown };
      return acc + Math.max(lineCount(edit.old_string), lineCount(edit.new_string));
    }, 0);
    return sum || 1;
  }
  return Math.max(lineCount(input.old_string), lineCount(input.new_string)) || 1;
}

export interface RecordMutationOptions {
  readonly viaScript?: boolean;
}

export function recordMutationForTool(
  tracker: ManagedMutationTracker | undefined,
  toolName: string,
  input: Record<string, unknown>,
  options?: RecordMutationOptions,
): void {
  if (!tracker) return;
  const normalized = toolName.toLowerCase();
  if (MUTATES_FS_TOOL_NAMES.has(normalized)) {
    invalidateAutoFilesystemOverviewCache();
    const filePath = typeof input.file_path === 'string'
      ? input.file_path
      : typeof input.path === 'string'
        ? input.path
        : undefined;
    if (filePath) {
      tracker.files.set(filePath, (tracker.files.get(filePath) ?? 0) + estimateTouchedLines(input));
    } else if (UNATTRIBUTED_WRITE_TOOL_NAMES.has(normalized)) {
      tracker.unattributedWriteOps = (tracker.unattributedWriteOps ?? 0) + 1;
    }
    if (options?.viaScript) tracker.viaScript = true;
    tracker.totalOps += 1;
  } else if (normalized === 'bash') {
    invalidateAutoFilesystemOverviewCache();
    const cmd = typeof input.command === 'string' ? input.command : '';
    if (matchesRiskyShellMutation(cmd)) {
      if (options?.viaScript) tracker.viaScript = true;
      tracker.totalOps += 1;
      tracker.riskyShellOps = (tracker.riskyShellOps ?? 0) + 1;
    }
  }
}

/**
 * A Runner-executed tool has no dispatch-level guardrail context, so an Auto
 * host review would see no caller. Bind the current call's agent, transcript
 * and cancellation, as the direct engine's tool dispatch does.
 */
function bindShellHostReviewContext(
  baseCtx: KodaXToolExecutionContext,
  runnerCtx: RunnerToolContext,
): KodaXShellHostExecutionAuthorizer {
  const authorize = baseCtx.authorizeShellHostExecution!;
  return (request) => authorize(request, {
    agent: runnerCtx.agent,
    ...(runnerCtx.abortSignal ? { abortSignal: runnerCtx.abortSignal } : {}),
    ...(runnerCtx.transcript ? { messages: runnerCtx.transcript } : {}),
    ...(baseCtx.permissionIntent ? { permissionIntent: baseCtx.permissionIntent } : {}),
  });
}

export interface WrapCodingToolOptions {
  readonly requiresSerialExecution?: (input: Record<string, unknown>) => boolean;
  readonly resolveSerialScope?: (input: Record<string, unknown>) => string | undefined;
}

export function wrapCodingToolAsRunnable(
  definition: KodaXToolDefinition,
  handler: (
    input: Record<string, unknown>,
    ctx: KodaXToolExecutionContext,
  ) => Promise<ToolHandlerReturn>,
  baseCtx: KodaXToolExecutionContext,
  budget?: ManagedTaskBudgetController,
  events?: KodaXEvents,
  options?: WrapCodingToolOptions,
): RunnableTool {
  return {
    ...definition,
    ...(options?.requiresSerialExecution ? { requiresSerialExecution: options.requiresSerialExecution } : {}),
    ...(options?.resolveSerialScope ? { resolveSerialScope: options.resolveSerialScope } : {}),
    execute: async (
      input: Record<string, unknown>,
      runnerCtx?: RunnerToolContext,
    ): Promise<RunnerToolResult> => {
      if (budget) incrementManagedBudgetUsage(budget, 1);
      recordMutationForTool(baseCtx.mutationTracker, definition.name, input);
      const toolCallId = runnerCtx?.toolCallId;
      let outputPath: string | undefined;
      let fileChange: ProposedFileChange | undefined;
      const toolResultCapacityTokens = runnerCtx?.transcript
        ? baseCtx.resolveToolResultCapacityTokens?.(runnerCtx.transcript)
        : undefined;
      const { createContextForToolCall, withMcpFallbackHint } = await import('../../../agent-runtime/tool-dispatch.js');
      const call = runnerCtx?.toolCall ?? { id: toolCallId ?? definition.name, name: definition.name, input };
      const ctxForCall = createContextForToolCall(events ?? {}, call, {
        ...baseCtx,
        ...(baseCtx.visualObservationOwner ? { visualSource: { ...baseCtx.visualSource, imageOrdinal: 0,
          runId: baseCtx.runtimeRunId, callOrdinal: runnerCtx?.toolCallIndex } } : {}),
        ...(runnerCtx?.abortSignal ? { abortSignal: runnerCtx.abortSignal } : {}),
        ...(toolCallId ? { toolCallId } : {}),
        ...(baseCtx.authorizeShellHostExecution && runnerCtx
          ? { authorizeShellHostExecution: bindShellHostReviewContext(baseCtx, runnerCtx) }
          : {}),
        ...(toolResultCapacityTokens !== undefined ? { toolResultCapacityTokens } : {}),
        ...(runnerCtx?.transcript && baseCtx.visualOutputReservations ? {
          reserveVisualOutput: (tokens: number) => baseCtx.visualOutputReservations!.reserve(
            runnerCtx.transcript!, toolResultCapacityTokens ?? 0, tokens),
        } : {}),
        ...(toolCallId
          ? {
              recordToolResultArtifact: (recordedToolCallId, recordedOutputPath) => {
                if (recordedToolCallId === toolCallId) outputPath = recordedOutputPath;
                baseCtx.recordToolResultArtifact?.(recordedToolCallId, recordedOutputPath);
              },
              recordToolFileChange: (recordedToolCallId, change) => {
                if (recordedToolCallId === toolCallId) fileChange = change;
                baseCtx.recordToolFileChange?.(recordedToolCallId, change);
              },
            }
          : {}),
      });
      if (baseCtx.invokeCheckedTool) {
        ctxForCall.invokeCheckedTool = (name, parameters) => baseCtx.invokeCheckedTool!(name, parameters, runnerCtx);
      }
      let structuredMeta: Readonly<Record<string, unknown>> | undefined;
      let structuredIsError: boolean | undefined;
      let structuredHandoff: KodaXHandoffRequest | undefined;
      let structuredEndRun: StructuredToolResult['endRun'];
      let structuredHaltSerialScope: boolean | undefined;
      let content: RunnerToolResult['content'];
      let handlerThrew = false;
      try {
        // Mirrors the direct engine's dispatch: a failed read-only tool may
        // name a same-named MCP tool (CAP-025).
        const execute = async (): Promise<RunnerToolResult['content']> => {
          const raw = await handler(input, ctxForCall);
          if (isStructuredToolResult(raw)) {
            structuredMeta = raw.metadata;
            structuredIsError = raw.isError;
            structuredHandoff = raw.handoff;
            structuredEndRun = raw.endRun;
            structuredHaltSerialScope = raw.haltSerialScope;
            return admitSlottedToolResultImages(
              await withMcpFallbackHint(definition.name, ctxForCall, raw.content),
              ctxForCall,
            );
          }
          return admitSlottedToolResultImages(
            await withMcpFallbackHint(definition.name, ctxForCall, raw),
            ctxForCall,
          );
        };
        // Lazy import avoids the registry -> construction -> AMA module cycle.
        content = ctxForCall.invokeCheckedTool && toolCallId
          ? await (await import('../../../agent-runtime/tool-dispatch.js')).executeInExtensionScope(
            call, ctxForCall, runnerCtx?.abortSignal,
            events ?? {}, execute)
          : await execute();
      } catch (err) {
        handlerThrew = true;
        const message = err instanceof Error ? err.message : String(err);
        content = `[Tool Error] ${definition.name}: ${message}`;
        structuredIsError = true;
      }

      const mergedMetadata = !handlerThrew && (structuredMeta || outputPath || fileChange)
        ? {
            ...(structuredMeta ?? {}),
            ...(outputPath ? { truncated: true, capacityFallback: true, outputPath } : {}),
            ...(fileChange ? { fileChange } : {}),
          }
        : undefined;
      const rawIsError = structuredIsError ?? isToolResultErrorContent(content);
      // Lock scope-invalidating signals directly from the raw tool outcome so a
      // failing tool:after hook can never disarm fail-closed halting.
      const lockedHaltSerialScope = structuredHaltSerialScope === true && rawIsError;
      const lockedOutcomeUnknown = !handlerThrew && structuredMeta?.outcomeUnknown === true;
      const initialResult: StructuredToolResult = {
        content,
        isError: rawIsError,
        ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
        ...(structuredHandoff ? { handoff: structuredHandoff } : {}),
        ...(structuredEndRun ? { endRun: structuredEndRun } : {}),
        ...(lockedHaltSerialScope ? { haltSerialScope: true } : {}),
      };
      const sessionId = baseCtx.contextIdentitySessionId ?? baseCtx.sessionId;
      const actorIdentity = extensionActorIdentity(baseCtx);
      const effectiveToolCallId = toolCallId ?? call.id;
      const afterOutcome = await runActiveToolAfterHook(
        {
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...actorIdentity,
          ...(baseCtx.runtimeRunId !== undefined ? { runId: baseCtx.runtimeRunId } : {}),
          ...(effectiveToolCallId !== undefined ? { toolCallId: effectiveToolCallId } : {}),
          name: definition.name,
          input,
          result: initialResult,
        },
        runnerCtx?.abortSignal ?? baseCtx.abortSignal,
      );
      if (!afterOutcome.failedClosed && afterOutcome.result.handoff) {
        (events?.onHandoffRequested ?? ctxForCall.onHandoffRequested)?.(afterOutcome.result.handoff);
      }
      const contentRewritten = afterOutcome.result.content !== content;
      const effectiveOutputPathUpdate = afterOutcome.failedClosed
        ? null
        : afterOutcome.outputPathUpdate !== undefined
          ? afterOutcome.outputPathUpdate
          : contentRewritten
            ? null
            : undefined;
      let finalMetadata = afterOutcome.result.metadata;
      if (!afterOutcome.failedClosed && effectiveOutputPathUpdate === null && finalMetadata !== undefined) {
        const {
          outputPath: _removedPath,
          truncated: _removedTruncated,
          capacityFallback: _removedFallback,
          ...rest
        } = finalMetadata;
        finalMetadata = Object.keys(rest).length > 0 ? rest : undefined;
      } else if (!afterOutcome.failedClosed && typeof effectiveOutputPathUpdate === 'string') {
        finalMetadata = {
          ...(finalMetadata ?? {}),
          truncated: true,
          capacityFallback: true,
          outputPath: effectiveOutputPathUpdate,
        };
      }
      if (lockedOutcomeUnknown && finalMetadata?.outcomeUnknown !== true) {
        finalMetadata = { ...(finalMetadata ?? {}), outcomeUnknown: true };
      }
      const isError = afterOutcome.result.isError ?? isToolResultErrorContent(afterOutcome.result.content);
      if (!handlerThrew) {
        const execCwd = resolveExecutionCwd(ctxForCall);
        recordWrittenFile(
          baseCtx.writtenFiles,
          { name: definition.name, input },
          afterOutcome.result.content,
          execCwd,
        );
        recordResearchEvidenceForTool(baseCtx.researchEvidenceTracker, {
          toolName: definition.name,
          input,
          content: afterOutcome.result.content,
          isError,
          metadata: finalMetadata,
          cwd: execCwd,
          viaScript: false,
        });
      }
      return {
        content: afterOutcome.result.content,
        ...(isError ? { isError: true } : {}),
        ...(finalMetadata ? { metadata: finalMetadata } : {}),
        ...(!afterOutcome.failedClosed && afterOutcome.result.endRun ? { endRun: afterOutcome.result.endRun } : {}),
        ...(lockedHaltSerialScope ? { haltSerialScope: true } : {}),
      };
    },
  };
}
