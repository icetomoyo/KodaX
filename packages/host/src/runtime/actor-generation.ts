import { captureGenerationResume } from '../runtime-generation-recovery.js';
import type { RuntimePersistence, RuntimeRunRecord } from './internal-types.js';
import { createHash } from 'node:crypto';

export function actorGenerationRunId(sessionId: string, turnId: string): string {
  return `actor_${createHash('sha256').update(JSON.stringify([sessionId, turnId])).digest('hex')}`;
}

export function persistGenerationRecovery(record: RuntimeRunRecord, persistence: RuntimePersistence,
  pendingInputs?: readonly import('../session-input-queue.js').PendingSessionInput[]): void {
  const version = record.executionBinding !== undefined
    || record.start?.options.context?.skillInvocation?.runtimePolicy?.admission !== undefined
    || record.start?.options.context?.commandInvocation?.runtimePolicy?.admission !== undefined ? 2 : 1;
  const guardrails = record.start?.options.guardrails?.filter(guardrail => guardrail.name !== 'auto-mode');
  const checkpoint = record.contextRecovery?.checkpoint;
  if (!checkpoint || !record.start) return;
  persistence.saveGenerationRecovery(record.runId, { version: record.requiredWorkMode === undefined ? version : 3, checkpoint,
    start: captureGenerationResume({ prompt: record.start.prompt, options: {
      ...record.start.options, guardrails: guardrails?.length ? guardrails : undefined,
      extensionRuntime: record.recoveryRequiresExtensionRuntime ? record.start.options.extensionRuntime : undefined,
    } }), requiresCredential: record.hadProviderCredential,
    requiresHostTools: record.recoveryRequiresExtensionRuntime === true,
    actorTurnBaseline: [...(record.actorTurnBaseline ?? [])],
    interruptInputs: record.interruptInputs,
    ...(pendingInputs ? { pendingInputs } : {}),
  });
}
