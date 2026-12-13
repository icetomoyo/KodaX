import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';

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
    fs.renameSync(temporary, file);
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
    if (!commit) await fs.promises.rename(temporary, file);
    else if (!commit(temporary)) await fs.promises.rm(temporary);
  } catch (error) {
    try { await fs.promises.rm(temporary, { force: true }); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Runtime write and cleanup failed'); }
    throw error;
  }
}
