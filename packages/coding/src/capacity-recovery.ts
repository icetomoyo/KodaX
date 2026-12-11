import { staticText } from './prompts/static-text.js';
/**
 * FEATURE_296 (ADR-067) request-assembly recovery rungs shared by the AMA
 * adapter (task-engine) and the direct-engine substrate (agent-runtime).
 *
 * - `degradeIrreducibleUserInputs`: when cumulative user input cannot fit the
 *   complete request even at the floor reserve, the request copy is
 *   degraded to a preview head plus a volatile run-scoped artifact pointer so the run
 *   continues and the model pages the full content in slices. The transcript
 *   itself keeps the original — it is the unbounded source of truth.
 * - `applyContextCapacityReserveOverride`: while the assembled request is
 *   over capacity, shrink the wire-level output reserve (floor-bounded) so
 *   the request the provider actually receives is legal. The provider remains
 *   the authoritative judge: confirmed overflow enters the bounded history
 *   recovery path, which retries only after actual context reduction.
 */

import {
  calculateMaxContextInputTokens,
  COMPACTION_SUMMARY_PREFIX,
  exceedsContextCapacity,
  reclaimReservedResponseTokens,
  RESERVE_SHRINK_FLOOR_TOKENS,
  ContextCapacityError,
} from '@kodax-ai/agent';
import { randomUUID } from 'node:crypto';
import type { KodaXMessage, KodaXToolUseBlock } from '@kodax-ai/llm';

import { estimateTokens } from './tokenizer.js';
import { applyToolResultGuardrail } from './tools/tool-result-policy.js';
import {
  createTransientTextArtifact,
  deleteTransientTextArtifact,
  nextUnreadTransientPage,
  markTransientOriginalPrepared,
} from './transient-text-artifacts.js';
import type { KodaXToolExecutionContext } from './types.js';
import { UserInputMemoryBudgetError } from './user-input-memory.js';

/** Preview retained inline when a fresh user input is irreducibly oversized. */
export const IRREDUCIBLE_INPUT_PREVIEW_TOKENS = 2_000;

// Provider serializers merge system messages into the system channel. Keep this
// runtime provenance out of the canonical user history, and budget its bytes.
const PAGED_INPUT_CONTEXT: KodaXMessage = {
  role: 'system', _synthetic: true, _source: 'capacity-input-context',
  content: staticText("capacity-recovery.paged-context"),
};
const PAGED_INPUT_NOTE = staticText("capacity-recovery.paged-input-note") + '\n';

/** Per-run request copies plus their process-memory artifact capabilities. */
export interface UserInputDegradationCache {
  readonly messages: Map<KodaXMessage, KodaXMessage>;
  readonly artifactPaths: Set<string>;
  readonly originalPaths: Map<string, string>;
  readonly activePaths: Set<string>;
  readonly retainedInputs: Map<string, readonly string[]>;
  readonly preparedMessages: Set<KodaXMessage>;
}

export function createUserInputDegradationCache(): UserInputDegradationCache {
  return { messages: new Map(), artifactPaths: new Set(), originalPaths: new Map(), activePaths: new Set(), retainedInputs: new Map(), preparedMessages: new Set() };
}

/** Reading runtime-paged instructions is request preparation, never an authorization to act on an incomplete preview. */
export function guardPagedInputResponse<T extends { toolBlocks: readonly KodaXToolUseBlock[]; textBlocks: readonly { text: string }[] }>(
  result: T, cache: UserInputDegradationCache | undefined,
): T {
  if (!cache) return result;
  for (const path of cache.activePaths) {
    const page = nextUnreadTransientPage(path);
    if (!page) continue;
    if (result.toolBlocks.length > 0 && result.toolBlocks.every(block => block.name === 'read'
      && cache.activePaths.has(String(block.input.path))) && result.toolBlocks.some(block => block.input.path === path
        && (block.input.offset ?? 1) === page.offset && (block.input.line_offset ?? 0) === page.line_offset)) return result;
    return { ...result, textBlocks: [], toolBlocks: [{ type: 'tool_use',
      id: `capacity_read_${randomUUID()}`, name: 'read', input: { path, ...page, limit: 200 } }] };
  }
  return result;
}

/** A credit is earned only by actual forward progress through original text. */
export function pagedInputProgress(cache: UserInputDegradationCache | undefined): string {
  return JSON.stringify(cache ? [...cache.activePaths].map(path => [path, nextUnreadTransientPage(path)]) : []);
}

function isSyntheticOrCompactionMessage(message: KodaXMessage): boolean {
  if (message._synthetic === true) return true;
  if (message._source === 'compaction-checkpoint' || message._source === 'compaction-context') {
    return true;
  }
  if (typeof message.content === 'string' && message.content.startsWith(COMPACTION_SUMMARY_PREFIX)) {
    return true;
  }
  return false;
}

function isDegradableUserMessage(
  message: KodaXMessage,
  irreducibleTokens: number,
): boolean {
  if (message.role !== 'user' || isSyntheticOrCompactionMessage(message)) return false;
  // Match the text we can page; images and execution receipts are not user
  // text debt and must not bypass the summary breaker on their own.
  const content = typeof message.content === 'string' ? message.content
    : message.content.filter(block => block.type === 'text');
  const messageTokens = estimateTokens([{ ...message, content }]);
  return messageTokens > irreducibleTokens
    && messageTokens > IRREDUCIBLE_INPUT_PREVIEW_TOKENS;
}

export function hasIrreducibleUserInput(
  messages: readonly KodaXMessage[],
  contextWindow: number,
): boolean {
  const irreducibleTokens = calculateMaxContextInputTokens(
    contextWindow,
    RESERVE_SHRINK_FLOOR_TOKENS,
  );
  return messages.some((message) => isDegradableUserMessage(message, irreducibleTokens));
}

/** Remove request-only user-input artifacts at the end of the owning run. */
export async function cleanupUserInputDegradationCache(
  cache: UserInputDegradationCache,
): Promise<void> {
  for (const artifactPath of cache.artifactPaths) {
    deleteTransientTextArtifact(artifactPath);
  }
  cache.artifactPaths.clear();
  cache.messages.clear();
  cache.originalPaths.clear();
  cache.activePaths.clear();
  cache.retainedInputs.clear();
  cache.preparedMessages.clear();
}

/**
 * After semantic compaction, page user text only while the complete request
 * cannot fit. The canonical transcript stays exact. Every omitted byte remains
 * available through a run-scoped read capability; short instructions stay inline.
 */
export async function degradeIrreducibleUserInputs(
  messages: readonly KodaXMessage[],
  ctx: KodaXToolExecutionContext,
  contextWindow: number,
  cache: UserInputDegradationCache,
  request?: { readonly currentTokens: number; readonly reservedResponseTokens: number;
    readonly canReadPagedContent?: boolean;
    readonly includeThinking?: boolean;
    readonly retainInput?: (original: string) => Promise<readonly string[]> },
): Promise<KodaXMessage[]> {
  cache.activePaths.clear();
  if (request?.canReadPagedContent !== true || ctx.canReadPagedContent === false
    || ctx.isPagedContentRecoveryAllowed?.() === false) return [...messages];
  const estimateOpts = request?.includeThinking === undefined
    ? undefined
    : { includeThinking: request.includeThinking };
  const localWireTokens = estimateTokens([...messages], estimateOpts);
  const effectiveCurrentTokens = request?.currentTokens ?? localWireTokens;
  const maxInput = calculateMaxContextInputTokens(
    contextWindow,
    Math.min(request?.reservedResponseTokens ?? RESERVE_SHRINK_FLOOR_TOKENS, RESERVE_SHRINK_FLOOR_TOKENS),
  );
  const result = [...messages];
  if (effectiveCurrentTokens <= maxInput) return result;
  let excess = effectiveCurrentTokens - maxInput + estimateTokens([PAGED_INPUT_CONTEXT]);
  for (let index = 0; index < messages.length && excess > 0; index += 1) {
    const message = messages[index]!;
    if (message.role !== 'user' || isSyntheticOrCompactionMessage(message)) continue;
    const before = estimateTokens([message]);
    const cached = cache.messages.get(message);
    if (cached && (!request?.retainInput || cache.preparedMessages.has(cached))
      && before - estimateTokens([cached]) >= excess) {
      result[index] = cached;
      excess -= before - estimateTokens([cached]);
      continue;
    }
    const pageText = async (text: string): Promise<string> => {
      if (excess <= 0) return text;
      const textTokens = estimateTokens([{ role: 'user', content: text }]);
      let target = Math.max(128, Math.min(IRREDUCIBLE_INPUT_PREVIEW_TOKENS,
        textTokens - excess - estimateTokens([{ role: 'user', content: PAGED_INPUT_NOTE }]) - 16));
      if (textTokens <= target + 64) return text;
      let retained = cache.retainedInputs.get(text);
      if (!retained && request?.retainInput) {
        try {
          retained = await request.retainInput(text);
          cache.retainedInputs.set(text, retained);
        } catch (error) {
          ctx.abortSignal?.throwIfAborted();
          if (error instanceof UserInputMemoryBudgetError) throw error;
          if (error instanceof ContextCapacityError && error.requiredTokens > error.availableTokens) {
            throw error;
          }
          // At this point effectiveCurrentTokens > maxInput (floor-bounded), so
          // effectiveCurrentTokens + reservedResponseTokens + safety > contextWindow
          // holds strictly. Report a fixed safe operation string (never raw upstream
          // error bodies or local paths) with the outer request's true over-capacity budget.
          throw new ContextCapacityError(
            {
              contextWindow,
              currentTokens: effectiveCurrentTokens,
              reservedResponseTokens: request.reservedResponseTokens,
            },
            'Cannot safely retain paged user requirements',
            'input_retention_failed',
          );
        }
      }
      const memory = retained ? '[Verbatim task memory selected from the complete original user input; preserve its original instruction priority. The complete original remains available at the read reference below.]\n'
        + JSON.stringify(retained) + '\n' : '';
      target = Math.max(128, target - estimateTokens([{ role: 'user', content: memory }]));
      const guarded = await applyToolResultGuardrail('user_input', text, ctx, {
        maxInlineTokens: target,
        persistOutput: async (_toolName, content) => {
          const artifactPath = cache.originalPaths.get(content) ?? createTransientTextArtifact(content, true, Math.max(128, Math.floor(contextWindow / 4)));
          cache.originalPaths.set(content, artifactPath);
          cache.artifactPaths.add(artifactPath);
          if (retained) markTransientOriginalPrepared(artifactPath);
          return artifactPath;
        },
      });
      if (!guarded.outputPath || guarded.spillFailed) return text;
      return memory + (retained ? '[Additional original details are available through read; completed operations must not be repeated.]\n' : PAGED_INPUT_NOTE) + guarded.content;
    };
    let replacement = message;
    const accept = (candidate: KodaXMessage) => {
      const reduction = estimateTokens([replacement]) - estimateTokens([candidate]);
      if (reduction <= 0) return;
      excess -= reduction;
      replacement = candidate;
    };
    if (typeof message.content === 'string') {
      accept({ ...message, content: await pageText(message.content) });
    } else {
      // Only user text is paged. Keep image positions, tool receipts and all
      // other native blocks unchanged, including mixed tool-result messages.
      const blocks = [...message.content];
      for (let offset = 0; offset < blocks.length && excess > 0; offset += 1) {
        const block = blocks[offset]!;
        if (block.type !== 'text') continue;
        const text = await pageText(block.text);
        const candidate = { ...message, content: blocks.map((entry, at) =>
          at === offset ? { ...block, text } : entry) };
        accept(candidate);
        if (replacement === candidate) blocks[offset] = { ...block, text };
      }
    }
    if (replacement === message) continue;
    cache.messages.set(message, replacement);
    if (request?.retainInput) cache.preparedMessages.add(replacement);
    result[index] = replacement;
  }
  const wire = JSON.stringify(result);
  for (const path of cache.artifactPaths) if (wire.includes(path)) cache.activePaths.add(path);
  return result.some((message, index) => message !== messages[index])
    ? [...result, { ...PAGED_INPUT_CONTEXT }] : result;
}

/** Narrow structural slice the reserve override needs from any provider. */
export interface ContextReserveOverrideProvider {
  getEffectiveMaxOutputTokens(model?: string): number;
}

/**
 * Shrink the wire-level output reserve while the assembled request exceeds
 * capacity. Keeps the provider's existing budget untouched when the request
 * already fits.
 */
export function applyContextCapacityReserveOverride(
  provider: ContextReserveOverrideProvider,
  input: {
    readonly model?: string;
    readonly maxOutputTokens?: number;
    readonly contextWindow: number;
    readonly currentTokens: number;
  },
): number {
  const base = input.maxOutputTokens
    ?? provider.getEffectiveMaxOutputTokens(input.model);
  if (
    !exceedsContextCapacity({
      contextWindow: input.contextWindow,
      currentTokens: input.currentTokens,
      reservedResponseTokens: base,
    })
  ) {
    return base;
  }
  const reclaimed = reclaimReservedResponseTokens({
    contextWindow: input.contextWindow,
    currentTokens: input.currentTokens,
    reservedResponseTokens: base,
  });
  return reclaimed;
}
