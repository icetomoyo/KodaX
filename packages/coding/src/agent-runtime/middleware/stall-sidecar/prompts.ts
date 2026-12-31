import { staticText } from '../../../prompts/static-text.js';
/**
 * FEATURE_178 (v0.7.42) — sidecar prompt assets pinned by the eval contract.
 *
 * `SIDECAR_SYSTEM_PROMPT`, `REPORT_TOOL`, `renderTranscript` and
 * `buildSidecarUserMessage` were originally authored inline in the
 * F178 eval `cases.ts` (`benchmark/datasets/feature-178-stall-sidecar/`)
 * and validated end-to-end at SHIP-SIDECAR-ALL (149/150 PASS, 0% audit
 * disagreement). When the production sidecar invoker landed, this file
 * became their canonical home so production code does not import from
 * the `benchmark/` test-fixture tree. The eval re-exports from here so
 * the eval contract is grounded in production strings — any future
 * drift breaks both at once.
 *
 * **Do not edit casually**. The SHIP-SIDECAR-ALL verdict is pinned to
 * this exact wording. Material changes invalidate the eval's evidence
 * for SHIP and would require re-running the canonical 5-alias panel.
 *
 * **FEATURE_190 (v0.7.43) exception**: the `suggestedTool` enum was
 * narrowed from 9 to 8 entries (removed `emit_handoff` — the tool is
 * being deleted in F190 Phase 3). The F178 eval's isStuck accuracy
 * does NOT depend on `emit_handoff` being a recommendable nudge target
 * (the eval probes the isStuck=true/false judgment, not the
 * `suggestedTool` field semantics), so SHIP-SIDECAR-ALL evidence
 * transfers. Future enum SHRINKS that follow the same rule (removing
 * a tool that no longer exists) do not require re-running the panel;
 * any other change (wording, isStuck criteria, transcript framing,
 * or ENUM EXPANSION introducing a new recommended tool) does.
 *
 * Pure data + pure-function — no side effects, no I/O.
 */

import type { KodaXMessage, KodaXToolDefinition } from '@kodax-ai/llm';
import { isVisibleToolName } from '../../event-emitter.js';
import { getBuiltinRegisteredToolDefinition } from '../../../tools/registry.js';
import type { ToolSideEffect } from '../../../tools/side-effect.js';
import { ALLOWED_SUGGESTED_TOOLS } from './sidecar.js';

export interface StallSidecarToolSpec {
  readonly name: string;
  readonly sideEffect?: ToolSideEffect;
}

const DEFAULT_CODING_CORE_TOOLS = [
  'read',
  'edit',
  'write',
  'grep',
  'glob',
  'bash',
] as const;
const CORE_SUGGESTED_TOOL_SET = new Set<string>(ALLOWED_SUGGESTED_TOOLS);
const MAX_SIDECAR_CANDIDATE_TOOLS = 32;
const VALID_SIDECAR_TOOL_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;

function isActionSideEffect(effect: ToolSideEffect | undefined): boolean {
  // Fail-closed: missing sideEffect (e.g., script_exec or undeclared custom tool) is treated as action.
  return effect !== 'readonly' && effect !== 'reads-network';
}

function filterVisibleSidecarTools(
  availableTools: readonly StallSidecarToolSpec[],
): readonly StallSidecarToolSpec[] {
  const seen = new Set<string>();
  const out: StallSidecarToolSpec[] = [];
  for (const tool of availableTools) {
    if (
      !VALID_SIDECAR_TOOL_NAME_RE.test(tool.name)
      || tool.name === 'report_stall_judgment'
      || !isVisibleToolName(tool.name)
      || seen.has(tool.name)
    ) {
      continue;
    }
    seen.add(tool.name);
    out.push(tool);
  }
  return out;
}

function sidecarToolPriority(tool: StallSidecarToolSpec): number {
  // Keep core coding tools (<= 8) first so hybrid Workers (coding + Host tools) never lose `read`/`edit`/`bash`,
  // followed by custom/host tools, then remaining builtins.
  if (CORE_SUGGESTED_TOOL_SET.has(tool.name)) return 0;
  if (getBuiltinRegisteredToolDefinition(tool.name) === undefined) return 1;
  return 2;
}

function capSidecarCandidateTools(
  visibleTools: readonly StallSidecarToolSpec[],
): readonly StallSidecarToolSpec[] {
  if (visibleTools.length <= MAX_SIDECAR_CANDIDATE_TOOLS) return visibleTools;
  const prioritized = [...visibleTools].sort((left, right) => {
    const tierDiff = sidecarToolPriority(left) - sidecarToolPriority(right);
    if (tierDiff !== 0) return tierDiff;
    const leftAction = isActionSideEffect(left.sideEffect) ? 0 : 1;
    const rightAction = isActionSideEffect(right.sideEffect) ? 0 : 1;
    if (leftAction !== rightAction) return leftAction - rightAction;
    return left.name.localeCompare(right.name);
  });
  return prioritized.slice(0, MAX_SIDECAR_CANDIDATE_TOOLS);
}

function isDefaultVisibleCodingSurface(
  visibleTools: readonly StallSidecarToolSpec[],
): boolean {
  const names = new Set(visibleTools.map((tool) => tool.name));
  if (!DEFAULT_CODING_CORE_TOOLS.every((name) => names.has(name))) return false;
  return visibleTools.every(
    (tool) => getBuiltinRegisteredToolDefinition(tool.name) !== undefined || tool.name === 'script_exec',
  );
}

/**
 * True when the Run uses the standard coding-only builtin tool surface (or when
 * tool inventory is omitted in unit/eval calls), preserving F178 byte-identity.
 * Evaluated on the filtered, uncapped visible tool set so default coding Workers
 * with >32 builtin tools never lose `read` to dynamic candidate capping.
 */
export function isDefaultCodingToolSurface(
  availableTools: readonly StallSidecarToolSpec[] | undefined,
): boolean {
  if (availableTools === undefined) return true;
  return isDefaultVisibleCodingSurface(filterVisibleSidecarTools(availableTools));
}

export function resolveSidecarCandidateTools(
  availableTools: readonly StallSidecarToolSpec[] | undefined,
): readonly string[] {
  if (availableTools === undefined) return ALLOWED_SUGGESTED_TOOLS;
  const visible = filterVisibleSidecarTools(availableTools);
  if (isDefaultVisibleCodingSurface(visible)) {
    const live = new Set(visible.map((tool) => tool.name));
    return ALLOWED_SUGGESTED_TOOLS.filter((name) => live.has(name));
  }
  return capSidecarCandidateTools(visible).map((tool) => tool.name);
}

function buildDynamicSidecarSystemPrompt(options: {
  readonly hasRead: boolean;
  readonly hasTodoUpdate: boolean;
}): string {
  const extraCriteria: string[] = [];
  if (options.hasRead) {
    extraCriteria.push(
      '- The cache may have already served a "[Read Cache] unchanged" stub — continuing to call read on that target after the stub is a strong stall signal.',
    );
  }
  if (options.hasTodoUpdate) {
    extraCriteria.push(
      '- Updating todo items in batches is not stuck on its own.',
    );
  }
  const base = staticText('stall-sidecar.dynamic.system');
  return extraCriteria.length > 0
    ? `${base}\n\n# Session-specific notes\n${extraCriteria.join('\n')}`
    : base;
}

function buildDynamicSidecarReportTool(candidates: readonly string[]): KodaXToolDefinition {
  const candidateList = candidates.length > 0 ? candidates.join(', ') : '(none)';
  return {
    ...REPORT_TOOL,
    input_schema: {
      ...REPORT_TOOL.input_schema,
      properties: {
        ...REPORT_TOOL.input_schema.properties,
        suggestedTool: {
          type: 'string',
          description:
            `Optional tool name from the active tool set (${candidateList}) that the main agent should call next, `
            + 'OR empty string "" if the main agent already has sufficient evidence (or is blocked) and should stop calling tools and answer directly. '
            + 'Always pass empty string "" when isStuck=false.',
        },
        nudge: {
          type: 'string',
          description:
            'A single concrete instruction the main agent will see when its repeated call is blocked. '
            + 'Reference suggestedTool by exact name when non-empty; when suggestedTool is "", tell the main agent to stop repeating calls and deliver its final answer or state the blocker. '
            + 'Required when isStuck=true; pass empty string when isStuck=false.',
        },
      },
    },
  };
}

function formatAvailableToolsLine(sanitized: readonly StallSidecarToolSpec[]): string {
  const formatted = sanitized
    .map((tool) => `${tool.name}(${isActionSideEffect(tool.sideEffect) ? 'action' : 'readonly'})`)
    .join(', ');
  return `available_tools=[${formatted}]`;
}

export function buildSidecarSystemPrompt(
  availableTools?: readonly StallSidecarToolSpec[],
): string {
  if (availableTools === undefined) return SIDECAR_SYSTEM_PROMPT;
  const visible = filterVisibleSidecarTools(availableTools);
  if (isDefaultVisibleCodingSurface(visible)) {
    return SIDECAR_SYSTEM_PROMPT;
  }
  const rawNames = new Set(availableTools.map((tool) => tool.name));
  const capped = capSidecarCandidateTools(visible);
  return buildDynamicSidecarSystemPrompt({
    hasRead: capped.some((tool) => tool.name === 'read'),
    hasTodoUpdate: rawNames.has('todo_update'),
  });
}

export function buildSidecarReportTool(
  availableTools?: readonly StallSidecarToolSpec[],
): KodaXToolDefinition {
  if (availableTools === undefined) return REPORT_TOOL;
  const visible = filterVisibleSidecarTools(availableTools);
  if (isDefaultVisibleCodingSurface(visible)) {
    return REPORT_TOOL;
  }
  return buildDynamicSidecarReportTool(capSidecarCandidateTools(visible).map((tool) => tool.name));
}

/** Main-agent-facing frame for a blocked repeat; the nudge text follows it. */
export const STALL_NUDGE_FRAME = '[Stall check] This call did not run, because it repeats earlier calls without new progress. Suggested next step:';

/**
 * Sidecar SYSTEM_PROMPT — pinned by the FEATURE_178 eval. Establishes
 * (a) role separation (sidecar is reading, not authoring), (b) the
 * decision criteria (isStuck=true / isStuck=false), and (c) the output
 * format (single forced tool call, no narration).
 */
export const SIDECAR_SYSTEM_PROMPT: string = staticText("stall-sidecar.system");

/**
 * `report_stall_judgment` tool definition — pinned by the FEATURE_178
 * eval. Forces a structured output: `isStuck` boolean + reason +
 * suggestedTool + nudge.
 */
export const REPORT_TOOL: KodaXToolDefinition = {
  name: 'report_stall_judgment',
  description:
    'Report your second-pass judgment of whether the main agent is in a real stall.',
  input_schema: {
    type: 'object',
    properties: {
      isStuck: {
        type: 'boolean',
        description:
          'true = main agent has lost progress and needs a nudge; false = repetition is part of a legitimate flow.',
      },
      reason: {
        type: 'string',
        description:
          'A brief one-sentence rationale citing the specific evidence in the recent history.',
      },
      suggestedTool: {
        type: 'string',
        description:
          staticText("stall-sidecar.schema.next-tool"),
      },
      nudge: {
        type: 'string',
        description:
          'A single concrete instruction the main agent will see as a synthetic user message. Reference suggestedTool by name. Required when isStuck=true; pass empty string when isStuck=false.',
      },
    },
    required: ['isStuck', 'reason', 'suggestedTool', 'nudge'],
  },
};

/**
 * Render a main-agent transcript as third-person text. Embedding the
 * transcript in the user message (instead of as priorMessages) is
 * critical: if assistant-role messages are passed via priorMessages,
 * the sidecar interprets them as ITS OWN past actions ("I read the
 * file") and mis-attributes the stall behaviour. Rendering as text
 * makes the judge/judged separation unambiguous.
 *
 * Output starts with `=== MAIN AGENT TRANSCRIPT (...) ===` header and
 * ends with `=== END TRANSCRIPT ===` so the sidecar can spot the
 * delimiters. Assistant turns are 1-indexed so the sidecar can refer
 * to them by ordinal in `reason`.
 */
const MAX_SIDECAR_TOOL_RESULT_CHARS = 2000;
const SIDECAR_TOOL_RESULT_HEAD_CHARS = 1200;
const SIDECAR_TOOL_RESULT_TAIL_CHARS = 400;

function truncateSidecarToolResult(content: string): string {
  if (content.length <= MAX_SIDECAR_TOOL_RESULT_CHARS) return content;
  const omitted = content.length - SIDECAR_TOOL_RESULT_HEAD_CHARS - SIDECAR_TOOL_RESULT_TAIL_CHARS;
  return `${content.slice(0, SIDECAR_TOOL_RESULT_HEAD_CHARS)}\n... [${omitted} chars truncated] ...\n${content.slice(-SIDECAR_TOOL_RESULT_TAIL_CHARS)}`;
}

export function renderTranscript(
  messages: readonly KodaXMessage[],
): string {
  const lines: string[] = [
    '=== MAIN AGENT TRANSCRIPT (you are reading, not authoring) ===',
  ];
  let assistantTurnIdx = 0;
  for (const m of messages) {
    if (m.role === 'system') {
      const text = typeof m.content === 'string'
        ? m.content
        : m.content
          .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
          .map((b) => b.text)
          .join('\n');
      lines.push('', `[SYSTEM]`, text);
      continue;
    }
    if (m.role === 'user') {
      if (typeof m.content === 'string') {
        lines.push('', `[USER → MAIN AGENT]`, m.content);
      } else {
        const toolResults = m.content.filter((b) => b.type === 'tool_result');
        if (toolResults.length > 0) {
          for (const tr of toolResults) {
            const trBlock = tr as { tool_use_id: string; content: string };
            lines.push('', `[TOOL_RESULT for ${trBlock.tool_use_id}]`, truncateSidecarToolResult(trBlock.content));
          }
        } else {
          const text = m.content
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n');
          if (text) lines.push('', `[USER → MAIN AGENT]`, text);
        }
      }
      continue;
    }
    if (m.role === 'assistant') {
      assistantTurnIdx++;
      lines.push('', `[MAIN AGENT — assistant turn ${assistantTurnIdx}]`);
      if (typeof m.content === 'string') {
        lines.push(`text: ${m.content}`);
        continue;
      }
      for (const b of m.content) {
        if (b.type === 'text') {
          lines.push(`text: ${b.text}`);
        } else if (b.type === 'tool_use') {
          const useBlock = b as { id: string; name: string; input: unknown };
          lines.push(
            `tool_use: ${useBlock.name}(${JSON.stringify(useBlock.input)}) [id=${useBlock.id}]`,
          );
        }
      }
    }
  }
  lines.push('', '=== END TRANSCRIPT ===');
  return lines.join('\n');
}

/**
 * Build the final user-message body the sidecar invocation will see.
 * The body order is fixed (envelope → transcript → action prompt) so
 * the sidecar's attention pattern stays consistent with the eval.
 *
 * Production callers (and the eval driver) both go through this
 * helper. The eval's `buildSidecarUserMessage(StallCase)` wraps this
 * to keep its fixture-type ergonomics.
 */
export interface SidecarRequestSpec {
  readonly systemPrompt: string;
  readonly reportTool: KodaXToolDefinition;
  readonly userMessage: string;
  readonly allowedSuggestedTools?: readonly string[];
  readonly allowEmptySuggestedTool: boolean;
}

/**
 * Resolve the complete sidecar invocation payload once per L1 stall signal,
 * classifying the tool surface and sanitizing tool names a single time while
 * preserving caller-supplied `defaultSystemPrompt` / `defaultReportTool` on
 * default coding surfaces.
 */
export function buildSidecarRequestSpec(params: {
  readonly signalEnvelope: string;
  readonly recentMessages: readonly KodaXMessage[];
  readonly availableTools?: readonly StallSidecarToolSpec[];
  readonly defaultSystemPrompt: string;
  readonly defaultReportTool: KodaXToolDefinition;
}): SidecarRequestSpec {
  const { signalEnvelope, recentMessages, availableTools, defaultSystemPrompt, defaultReportTool } = params;
  if (availableTools === undefined) {
    return {
      systemPrompt: defaultSystemPrompt,
      reportTool: defaultReportTool,
      userMessage: buildSidecarUserMessage({ signalEnvelope, recentMessages }),
      allowEmptySuggestedTool: false,
    };
  }
  // Check hidden-UI tools (such as todo_update) before filterVisibleSidecarTools strips them,
  // and classify default-vs-dynamic ONCE on the uncapped visible set so default coding Workers
  // with >32 builtin tools never lose `read` to the dynamic 32-tool cap.
  const rawNames = new Set(availableTools.map((tool) => tool.name));
  const visible = filterVisibleSidecarTools(availableTools);
  if (isDefaultVisibleCodingSurface(visible)) {
    const live = new Set(visible.map((tool) => tool.name));
    return {
      systemPrompt: defaultSystemPrompt,
      reportTool: defaultReportTool,
      userMessage: buildSidecarUserMessage({ signalEnvelope, recentMessages }),
      allowedSuggestedTools: ALLOWED_SUGGESTED_TOOLS.filter((name) => live.has(name)),
      allowEmptySuggestedTool: false,
    };
  }
  const capped = capSidecarCandidateTools(visible);
  const candidateNames = capped.map((tool) => tool.name);
  return {
    systemPrompt: buildDynamicSidecarSystemPrompt({
      hasRead: candidateNames.includes('read'),
      hasTodoUpdate: rawNames.has('todo_update'),
    }),
    reportTool: buildDynamicSidecarReportTool(candidateNames),
    userMessage: [
      signalEnvelope,
      formatAvailableToolsLine(capped),
      '',
      renderTranscript(recentMessages),
      '',
      'Judge whether the main agent in the transcript above is in a real stall. Call report_stall_judgment exactly once.',
    ].join('\n'),
    allowedSuggestedTools: candidateNames,
    allowEmptySuggestedTool: true,
  };
}

export function buildSidecarUserMessage(params: {
  /** Pre-rendered L1 signal envelope (see stall-detector.ts). */
  readonly signalEnvelope: string;
  /** Recent main-agent messages to render as the transcript. */
  readonly recentMessages: readonly KodaXMessage[];
  /** Live callable tools for non-default surfaces (names + coarse sideEffect only). */
  readonly availableTools?: readonly StallSidecarToolSpec[];
}): string {
  const parts: string[] = [params.signalEnvelope];
  if (params.availableTools !== undefined) {
    const visible = filterVisibleSidecarTools(params.availableTools);
    if (!isDefaultVisibleCodingSurface(visible)) {
      parts.push(formatAvailableToolsLine(capSidecarCandidateTools(visible)));
    }
  }
  parts.push(
    '',
    renderTranscript(params.recentMessages),
    '',
    'Judge whether the main agent in the transcript above is in a real stall. Call report_stall_judgment exactly once.',
  );
  return parts.join('\n');
}
