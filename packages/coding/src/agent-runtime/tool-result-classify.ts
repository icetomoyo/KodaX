/**
 * Tool result classification — CAP-032 + CAP-037
 *
 * Capability inventory:
 *   - docs/features/v0.7.29-capability-inventory.md#cap-032-structured-tool-error-code-extraction
 *   - docs/features/v0.7.29-capability-inventory.md#cap-037-tool-result-errorcancellation-classification
 *
 * Class 1 (substrate middleware). Three pure predicates / extractors that
 * inspect the `string` content of a tool result block:
 *
 *   - `isToolResultErrorContent` — does this content begin with one of
 *     the error/cancel/block prefixes (`[Tool Error]`, `[Cancelled]`,
 *     `[Blocked]`, `[Error]`)? Used by:
 *       (a) `createToolResultBlock` to set `is_error: true`;
 *       (b) the dispatch loop to skip mutation-reflection / edit-recovery
 *           on success (CAP-016 / CAP-015 gates);
 *       (c) the edit-tool branch to trigger edit-recovery (CAP-015) on
 *           failure.
 *
 *   - `isCancelledToolResultContent` — narrower predicate: was this
 *     specifically a user-initiated cancellation (`[Cancelled]` prefix
 *     from `CANCELLED_TOOL_RESULT_PREFIX`)? Distinguished from generic
 *     errors so the post-tool judge / round-boundary logic can treat
 *     cancellations as terminal-but-not-failure.
 *
 *   - `extractStructuredToolErrorCode` — when a `[Tool Error] <name>:
 *     <CODE>:` envelope is present, pull out the `<CODE>` token
 *     (`[A-Z_]+`) for downstream policy decisions (e.g. retry-decision
 *     middleware reads `runtimeSessionState.lastToolErrorCode`).
 *     Also recognizes source-owned Todo failures and Exec Policy JSON rejection codes so policy failures
 *     retain error status and provenance. Returns `undefined` otherwise.
 *
 * The three operate as a coherent triple — `isToolResultErrorContent`
 * gates whether to look further; `isCancelledToolResultContent` and
 * `extractStructuredToolErrorCode` extract the discriminating signal
 * for the policy chain.
 *
 * Migration history:
 *   - `isToolResultErrorContent` extracted from `agent.ts:773-775`
 *   - `isCancelledToolResultContent` extracted from `agent.ts:777-779`
 *   - `extractStructuredToolErrorCode` extracted from `agent.ts:897-900`
 *   pre-FEATURE_100 baseline, during FEATURE_100 P2.
 */

import type { ToolResult } from '../tools/types.js';
import { toolResultText } from '../tools/tool-result-content.js';
import { CANCELLED_TOOL_RESULT_PREFIX } from '../constants.js';

export function isToolResultErrorContent(content: ToolResult): boolean {
  const text = toolResultText(content);
  return /^\[(?:Tool Error|Cancelled|Blocked|Error|Stall check)\]/.test(text)
    || structuredJsonErrorCode(text) !== undefined;
}

export function isCancelledToolResultContent(content: ToolResult): boolean {
  return toolResultText(content).startsWith(CANCELLED_TOOL_RESULT_PREFIX);
}

export function extractStructuredToolErrorCode(content: ToolResult): string | undefined {
  const text = toolResultText(content).trim();
  const match = /^\[Tool Error\]\s+[^:]+:\s+([A-Z_]+):/.exec(text);
  return match?.[1] ?? structuredJsonErrorCode(text);
}

function structuredJsonErrorCode(text: string): string | undefined {
  if (!text.trimStart().startsWith('{')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined; // Ordinary tool text is not required to be JSON.
  }
  if (value === null || typeof value !== 'object') return undefined;
  if ('ok' in value && value.ok === false
    && 'reason' in value && typeof value.reason === 'string'
    && 'code' in value && typeof value.code === 'string'
    && ['todo_invalid_input', 'todo_unavailable', 'todo_hook_veto', 'todo_state_conflict'].includes(value.code)) {
    return value.code;
  }
  if (!('retryable' in value) || value.retryable !== false
    || !('denialSource' in value) || !('code' in value)) return undefined;
  if (!['explicit_rule', 'builtin_fallback', 'policy_configuration'].includes(String(value.denialSource))) {
    return undefined;
  }
  return typeof value.code === 'string'
    && ['exec_policy_forbidden', 'exec_policy_prompt_unavailable', 'exec_policy_invalid'].includes(value.code)
    ? value.code
    : undefined;
}
