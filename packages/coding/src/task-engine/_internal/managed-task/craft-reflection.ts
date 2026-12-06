import type { KodaXEphemeralSuffix } from '@kodax-ai/llm';

import { isMutationScopeSignificant } from '../../../agent-runtime/middleware/mutation-reflection.js';
import { staticText } from '../../../prompts/static-text.js';
import type { KodaXOptions, ManagedMutationTracker } from '../../../types.js';

export interface CraftReflectionGateInput {
  readonly effort: KodaXOptions['effort'];
  readonly omitKodaxGuidance?: boolean;
}

export interface CodeCraftReflectionInput extends CraftReflectionGateInput {
  readonly tracker: ManagedMutationTracker | undefined;
}

const DISABLED_CRAFT_REFLECTION_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
]);

/**
 * Shared L1 gate (ADR-042 + kodaxGuidance): disabled on low/minimal/none effort
 * or when caller explicitly omitted KodaX guidance. Enabled on medium+, auto,
 * or unset default. Reused by both code craft (T04) and research evidence-gap
 * (T05) ephemeral cues.
 */
export function isCraftReflectionEnabled(gate: CraftReflectionGateInput): boolean {
  if (gate.omitKodaxGuidance) return false;
  if (gate.effort !== undefined && DISABLED_CRAFT_REFLECTION_EFFORTS.has(gate.effort)) {
    return false;
  }
  return true;
}

/** Combine multiple optional ephemeral suffixes onto a single request tail. */
export function composeEphemeralSuffixes(
  ...suffixes: readonly (KodaXEphemeralSuffix | undefined)[]
): KodaXEphemeralSuffix | undefined {
  const parts = suffixes
    .map((suffix) => suffix?.content.trim())
    .filter((content): content is string => Boolean(content));
  if (parts.length === 0) return undefined;
  return { content: parts.join('\n\n') };
}

function formatCodeChangeFactHeader(tracker: ManagedMutationTracker): string {
  const fileCount = tracker.files.size;
  const totalLines = [...tracker.files.values()].reduce((sum, lines) => sum + lines, 0);
  const createdCount = Math.min(tracker.createdFiles?.size ?? 0, fileCount);
  const fileLabel = fileCount === 1 ? '1 file modified' : `${fileCount} files modified`;
  const createdPart = createdCount > 0 ? ` (${createdCount} created)` : '';
  const scriptPart = tracker.viaScript ? '; batch-edited in script_exec' : '';
  return `[Change Fact: ${fileLabel}${createdPart}, ~${totalLines} lines touched${scriptPart}]`;
}

/**
 * One-shot Fact-First L1 code craft suffix (ADR-083 / ADR-103).
 * Returns undefined on Turn 1, trivial edits, low/minimal/none effort,
 * omitted guidance, or once already injected.
 */
export function consumeCodeCraftReflectionSuffix(
  input: CodeCraftReflectionInput,
): KodaXEphemeralSuffix | undefined {
  if (!isCraftReflectionEnabled(input)) return undefined;
  const { tracker } = input;
  if (!tracker || tracker.reflectionInjected) return undefined;
  if (!isMutationScopeSignificant(tracker)) return undefined;

  tracker.reflectionInjected = true;
  const header = formatCodeChangeFactHeader(tracker);
  const question = tracker.viaScript
    ? staticText('craft-reflection.code-question-script')
    : staticText('craft-reflection.code-question');
  return { content: `${header}\n${question}` };
}
