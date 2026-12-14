import { readFile } from 'node:fs/promises';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { getVisualImageAdmission, type VisualOutputReservation } from '@kodax-ai/agent/media';
import { validateImageBytesInRun, type CapabilityResult, type KodaXToolResultContentItem } from '@kodax-ai/llm';
import type { KodaXToolExecutionContext } from '../types.js';

/** Snapshot images before rendering records the source and display projections for Script. */
export async function admitRunToolImages(
  ctx: KodaXToolExecutionContext,
  tool: string,
  result: CapabilityResult,
): Promise<CapabilityResult> {
  const admission = getVisualImageAdmission();
  if (!admission || typeof result.content === 'string' || !result.content?.some(item => item.type === 'image')) return result;
  const content: KodaXToolResultContentItem[] = [];
  let ordinal = 0;
  for (const item of result.content) {
    if (item.type !== 'image') {
      content.push(item);
      continue;
    }
    const imageOrdinal = ordinal++;
    if (ctx.visualObservationOwner?.expectedImageHash?.(item.path)) {
      content.push(item);
      continue;
    }
    const sourceKey = item.retention?.slot.trim() || `host_tool:${tool}`;
    let reservation: VisualOutputReservation | undefined;
    try {
      const bytes = await readFile(item.path, { signal: ctx.abortSignal });
      const validation = await validateImageBytesInRun(bytes);
      if (validation.status === 'invalid') {
        content.push({ type: 'text', text: '[Tool image unavailable: this image cannot be decoded.]' });
        continue;
      }
      reservation = admission.reserve(1, sourceKey);
      const admitted = await admission.admit(bytes, item.mediaType ?? 'image/png', validation, sourceKey, imageOrdinal);
      for (const block of admitted) {
        // Preserve the prepared image's identity in the Run's WeakMap.
        if (block.type === 'image' && item.retention) block.retention = item.retention;
        content.push(block);
      }
    } catch (error) {
      reservation?.cancel();
      ctx.abortSignal?.throwIfAborted();
      if (error instanceof Error && error.name === 'AbortError') throw error;
      // The tool has already completed. Keep its result and never expose a storage path.
      emitKodaXDiagnostic({
        source: 'coding:rolling-image-retention', level: 'warn',
        message: 'Tool image admission failed.', detail: { tool, imageOrdinal },
      });
      content.push({ type: 'text', text: '[Tool image unavailable.]' });
    }
  }
  return { ...result, content };
}
