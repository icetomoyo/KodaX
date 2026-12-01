import type { ClientRunWaiting } from '@kodax-ai/coding/client-contract';

interface ContextWait {
  readonly waitingSince: string;
  readonly requiredTokens?: number;
  readonly availableTokens?: number;
}

/**
 * What a Run waits for, read from the context waits the Host holds for it.
 * The caller leaves out Runs that ended or were asked to stop.
 */
export function contextWaiting(
  recovery: (ContextWait & { readonly children?: readonly ContextWait[] }) | undefined,
): ClientRunWaiting | undefined {
  if (recovery === undefined) return undefined;
  // A Host that closes also stops the Run's other generations at a boundary.
  // Those waits carry no counts, so the counts come from the wait that has them.
  const wait = [recovery, ...(recovery.children ?? [])]
    .find(each => each.requiredTokens !== undefined || each.availableTokens !== undefined) ?? recovery;
  return {
    kind: 'context',
    since: wait.waitingSince,
    ...(wait.requiredTokens === undefined ? {} : { requiredTokens: Math.round(wait.requiredTokens) }),
    ...(wait.availableTokens === undefined ? {} : { availableTokens: Math.round(wait.availableTokens) }),
  };
}
