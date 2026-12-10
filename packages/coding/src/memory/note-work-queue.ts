import * as path from 'node:path';
import { canonicalizeAgentHomePolicyPath } from '../permissions/agent-home-policy.js';

const tails = new Map<string, Promise<void>>();

/** Passes sharing either store wait for one another. Independent Hosts can finish concurrently. */
export function enqueueNoteWork(roots: readonly string[], task: () => Promise<void>): Promise<void> {
  const keys = roots.map(root => {
    const absolute = canonicalizeAgentHomePolicyPath(path.resolve(root)) ?? path.resolve(root);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  });
  const next = Promise.allSettled(keys.map(key => tails.get(key))).then(task);
  for (const key of keys) tails.set(key, next);
  const release = () => {
    for (const key of keys) if (tails.get(key) === next) tails.delete(key);
  };
  void next.then(release, release);
  return next;
}

/** Gives queued note reads and reflection a bounded window to finish during shutdown. */
export async function awaitNoteWork(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(tails.values()),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
