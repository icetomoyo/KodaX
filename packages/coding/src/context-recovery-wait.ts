import { ContextCapacityError, GenerationSuspensionError, type ContextCapacityWaitReason } from '@kodax-ai/agent';
import { KodaXContextOverflowError, type KodaXMessage } from '@kodax-ai/llm';
import type { KodaXEvents } from './types.js';

const SAFE_CONTEXT_WAIT_DETAIL: Record<ContextCapacityWaitReason, string> = {
  capacity_exceeded: 'Request exceeds the active model context window',
  provider_overflow: 'Provider rejected request due to context length limit',
  compaction_failed: 'Automatic history compaction failed to fit within context limits',
  input_retention_failed: 'Unable to safely retain oversized user input within context limits',
  read_tool_unavailable: 'Cannot page oversized user input because the read tool is unavailable',
};

function safeContextWaitDetail(reason: ContextCapacityWaitReason): string {
  return SAFE_CONTEXT_WAIT_DETAIL[reason] ?? SAFE_CONTEXT_WAIT_DETAIL.capacity_exceeded;
}

/** Suspend only at the next-generation boundary, after exact history is durable. */
export async function waitForContextRecovery(
  error: unknown, messages: readonly KodaXMessage[], events: KodaXEvents | undefined,
  signal?: AbortSignal,
  configurationRevision?: number,
  budget?: { readonly remainingIterations: number; readonly remainingContinuationIterations: number },
): Promise<boolean> {
  if (!(error instanceof ContextCapacityError || error instanceof KodaXContextOverflowError || error instanceof GenerationSuspensionError)
    || !events?.onContextCapacityBlocked) return false;
  signal?.throwIfAborted();
  await events.onCompactedMessages?.([...messages], { preCompactionMessages: messages });
  signal?.throwIfAborted();
  await events.onContextCapacityBlocked({
    ...budget,
    ...(error instanceof ContextCapacityError
      ? {
          requiredTokens: error.requiredTokens,
          availableTokens: error.availableTokens,
          reason: error.reason,
          detail: safeContextWaitDetail(error.reason),
        }
      : error instanceof KodaXContextOverflowError
        ? {
            reason: 'provider_overflow',
            detail: SAFE_CONTEXT_WAIT_DETAIL.provider_overflow,
          }
        : {}),
    ...(configurationRevision !== undefined ? { configurationRevision } : {}),
  }, signal);
  signal?.throwIfAborted();
  return true;
}
