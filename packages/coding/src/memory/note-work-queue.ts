let tail: Promise<void> = Promise.resolve();

/** Runs `task` after the earlier ones, so two finishing runs never write the same store together. */
export function enqueueNoteWork(task: () => Promise<void>): Promise<void> {
  const next = tail.then(task);
  tail = next.catch(() => undefined);
  return next;
}

/** Settles once everything queued so far has finished; never rejects. */
export function noteWorkSettled(): Promise<void> {
  return tail;
}

/** Gives queued note reads and reflection a bounded window to finish during shutdown. */
export async function awaitNoteWork(timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      tail,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
