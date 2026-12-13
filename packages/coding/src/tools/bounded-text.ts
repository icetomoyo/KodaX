import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';

const MAX_BYTES = 2 * 1024 * 1024;

/** Probe and read the same descriptor. A concurrent append cannot enlarge the allocation. */
export async function probeText(handle: FileHandle): Promise<number> {
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Expected a regular text file of at most 2 MiB.');
  const probe = Buffer.allocUnsafe(Math.min(8192, stat.size));
  const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
  if (probe.subarray(0, bytesRead).includes(0)) throw new Error('Binary file (NUL in prefix).');
  return stat.size;
}

export async function readBoundedText(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const size = await probeText(handle);
    const buffer = Buffer.allocUnsafe(size);
    for (let offset = 0; offset < size;) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (!bytesRead) throw new Error('File changed while reading.');
      offset += bytesRead;
    }
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

export async function checkEditTarget(file: string): Promise<void> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Expected a regular text file of at most 2 MiB.');
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try { await probeText(handle); }
    finally { await handle.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
