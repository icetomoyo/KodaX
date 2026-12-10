/** FEATURE_308 — the small fs helpers every note-store file uses. */
import * as fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import * as path from 'node:path';

/** Identify the same store through symlinks, even before its directory exists. */
export function noteStoreKey(root: string): string {
  const absolute = path.resolve(root);
  let prefix = absolute;
  for (;;) {
    try {
      const physical = path.join(realpathSync.native(prefix), path.relative(prefix, absolute));
      return process.platform === 'win32' ? physical.toLowerCase() : physical;
    } catch (error) {
      const parent = path.dirname(prefix);
      if (!isNotFound(error) || parent === prefix) throw error;
      prefix = parent;
    }
  }
}

const rootQueues = new Map<string, Promise<unknown>>();

export function serializeNoteWrite<T>(root: string, task: () => Promise<T>): Promise<T> {
  const key = noteStoreKey(root);
  const next = (rootQueues.get(key) ?? Promise.resolve()).then(task, task);
  rootQueues.set(key, next);
  const release = () => { if (rootQueues.get(key) === next) rootQueues.delete(key); };
  void next.then(release, release);
  return next;
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

export async function readOrUndefined(file: string): Promise<string | undefined> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

let tempCounter = 0;

/** Temp file + rename, so a reader never sees a torn file. */
export async function atomicWrite(file: string, content: string): Promise<void> {
  const temp = `${file}.tmp-${process.pid}-${tempCounter++}`;
  try {
    await fs.writeFile(temp, content, 'utf8');
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}
