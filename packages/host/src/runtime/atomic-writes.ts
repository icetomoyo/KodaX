import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';

const WINDOWS_RENAME_RETRY_BUDGET_MS = 1_000;
const WINDOWS_RENAME_RETRY_STEP_MS = 10;

function errorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function isTransientWindowsRenameError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const code = errorCode(error);
  return code === 'EPERM' || code === 'EBUSY';
}

export function renameRuntimeAtomicSync(temporary: string, file: string): void {
  try {
    fs.renameSync(temporary, file);
  } catch (error: unknown) {
    if (!isTransientWindowsRenameError(error)) throw error;
    // Concurrent lock-free async readers or antivirus scanners on Windows can
    // briefly deny atomic replacement. Keep both files intact and retry within
    // a bounded monotonic budget while the caller holds its writer lock.
    const deadline = performance.now() + WINDOWS_RENAME_RETRY_BUDGET_MS;
    const waitCell = new Int32Array(new SharedArrayBuffer(4));
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      Atomics.wait(waitCell, 0, 0, Math.min(WINDOWS_RENAME_RETRY_STEP_MS, remaining));
      try {
        fs.renameSync(temporary, file);
        return;
      } catch (next: unknown) {
        if (!isTransientWindowsRenameError(next)) throw next;
        if (performance.now() >= deadline) throw next;
      }
    }
  }
}

export async function renameRuntimeAtomicAsync(temporary: string, file: string): Promise<void> {
  try {
    await fs.promises.rename(temporary, file);
  } catch (error: unknown) {
    if (!isTransientWindowsRenameError(error)) throw error;
    const deadline = performance.now() + WINDOWS_RENAME_RETRY_BUDGET_MS;
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw error;
      await new Promise<void>(resolve => {
        setTimeout(resolve, Math.min(WINDOWS_RENAME_RETRY_STEP_MS, remaining));
      });
      try {
        await fs.promises.rename(temporary, file);
        return;
      } catch (next: unknown) {
        if (!isTransientWindowsRenameError(next)) throw next;
        if (performance.now() >= deadline) throw next;
      }
    }
  }
}

export function writeRuntimeJsonAtomic(file: string, value: unknown): void {
  writeRuntimeTextAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

export function writeRuntimeTextAtomic(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  let descriptor: number | undefined;
  let operationCompleted = false;
  let operationError: unknown;
  try {
    descriptor = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(descriptor, content, "utf-8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    renameRuntimeAtomicSync(temporary, file);
    operationCompleted = true;
  } catch (error: unknown) {
    operationError = error;
  }
  // A successful rename consumes the temporary path; there is nothing left to clean.
  if (operationCompleted) return;
  const cleanupErrors: unknown[] = [];
  if (descriptor !== undefined) {
    try {
      fs.closeSync(descriptor);
    } catch (error: unknown) {
      cleanupErrors.push(error);
    }
  }
  try {
    fs.rmSync(temporary, { force: true });
  } catch (error: unknown) {
    cleanupErrors.push(error);
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(
      [operationError, ...cleanupErrors],
      `Runtime atomic write and cleanup both failed: ${file}`,
    );
  }
  throw operationError;
}

/** Resolve only after the durable replacement, before publishing the new revision. */
export async function writeRuntimeJsonAtomicAsync(
  file: string, value: unknown, commit?: (temporary: string) => boolean,
): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {
      flag: 'wx', mode: 0o600, flush: true,
    });
    if (!commit) await renameRuntimeAtomicAsync(temporary, file);
    else if (!commit(temporary)) {
      // Once commit() returns false, the caller either observed a conflict or
      // committed via a fallback write; temp cleanup must stay best-effort so a
      // transient AV/scanner handle cannot reject an already-committed write.
      try { await fs.promises.rm(temporary, { force: true }); }
      catch { /* abandoned temporary files are reclaimed by daemon maintenance */ }
    }
  } catch (error) {
    try { await fs.promises.rm(temporary, { force: true }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Runtime write and cleanup failed'); }
    throw error;
  }
}
