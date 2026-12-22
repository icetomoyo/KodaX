/** Bound even empty control frames on both sides before enqueueing work. */
export function createScriptControlBudget(limits: { maxCalls: number; maxTransferBytes: number }) {
  let events = 0;
  let bytes = 0;
  const maximum = Math.min(1024, Math.max(128, limits.maxCalls * 4));
  return (payloadBytes: number): void => {
    if (++events > maximum || (bytes += 32 + payloadBytes) > limits.maxTransferBytes) {
      throw new Error('Script control event or byte limit exceeded.');
    }
  };
}

/**
 * Shared by both `script/cell.ts` (bundled standalone into `dist/script-cell.js`)
 * and `tool-dispatch.ts`. Keep this module free of workspace imports.
 */
export function formatSerialScopeHaltedMessage(
  name: string,
  serialScope: string,
  causeTool: string,
  reason: 'outcome_unknown' | 'scope_invalidated',
  causeCallId?: number,
): string {
  const causeRef = causeCallId !== undefined ? `#${causeCallId} "${causeTool}"` : `"${causeTool}"`;
  const detail = reason === 'outcome_unknown' ? 'unknown side-effect outcome' : 'scope-invalidating error';
  return `[Tool Error] SERIAL_SCOPE_HALTED: tool "${name}" in serial scope "${serialScope}" was not run because earlier call ${causeRef} ended with ${detail}. Inspect settled calls and re-observe state before retrying.`;
}
