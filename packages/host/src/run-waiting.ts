import type { ClientRunWaiting } from '@kodax-ai/coding/client-contract';

interface ContextWait {
  readonly waitingSince: string;
  readonly suspensionKind?: 'context' | 'paused' | 'handoff';
  readonly reason?: string;
  readonly detail?: string;
  readonly interactionId?: string;
  readonly requiredTokens?: number;
  readonly availableTokens?: number;
}

/**
 * What a Run waits for, read from the suspension/context waits the Host holds for it.
 * The caller leaves out Runs that ended or were asked to stop.
 */
export function contextWaiting(
  recovery: (ContextWait & { readonly children?: readonly ContextWait[] }) | undefined,
): ClientRunWaiting | undefined {
  if (recovery === undefined) return undefined;
  const kind = recovery.suspensionKind ?? 'context';
  if (kind === 'paused' || kind === 'handoff') {
    return {
      kind,
      since: recovery.waitingSince,
      ...(recovery.reason === undefined ? {} : { reason: recovery.reason }),
      ...(recovery.interactionId === undefined ? {} : { interactionId: recovery.interactionId }),
    };
  }
  // A Host that closes also stops the Run's other generations at a boundary.
  // Those waits carry no counts, so the counts come from the wait that has them.
  const candidates = [recovery, ...(recovery.children ?? [])];
  const wait = candidates.find(each => each.requiredTokens !== undefined || each.availableTokens !== undefined)
    ?? candidates.find(each => each.reason !== undefined || each.detail !== undefined)
    ?? recovery;
  const reason = wait.reason ?? recovery.reason;
  const detail = wait.detail ?? recovery.detail;
  return {
    kind: 'context',
    since: wait.waitingSince,
    ...(reason === undefined ? {} : { reason }),
    ...(detail === undefined ? {} : { detail }),
    ...(wait.requiredTokens === undefined ? {} : { requiredTokens: Math.round(wait.requiredTokens) }),
    ...(wait.availableTokens === undefined ? {} : { availableTokens: Math.round(wait.availableTokens) }),
  };
}
