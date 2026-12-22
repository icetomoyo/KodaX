import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeRuntimeJsonAtomic, writeRuntimeJsonAtomicAsync } from './atomic-writes.js';

const require = createRequire(import.meta.url);
const mutableNodeFs = require('node:fs') as typeof import('node:fs') & {
  renameSync: typeof import('node:fs').renameSync;
  promises: typeof import('node:fs').promises;
};

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('runtime atomic writes', () => {
  it.skipIf(process.platform !== 'win32')(
    'retries transient Windows EPERM and EBUSY rename failures in sync and async atomic writes',
    async () => {
      const dir = mkdtempSync(path.join(os.tmpdir(), 'kodax-atomic-win-'));
      tempDirs.push(dir);
      const syncTarget = path.join(dir, 'status-sync.json');
      const asyncTarget = path.join(dir, 'status-async.json');

      const realRenameSync = mutableNodeFs.renameSync;
      const realRenameAsync = mutableNodeFs.promises.rename;
      let syncAttempts = 0;
      let asyncAttempts = 0;
      mutableNodeFs.renameSync = ((source, destination) => {
        if (String(destination) === syncTarget) {
          syncAttempts += 1;
          if (syncAttempts === 1) {
            throw Object.assign(new Error('reader holds target'), { code: 'EPERM' });
          }
          if (syncAttempts === 2) {
            throw Object.assign(new Error('scanner holds target'), { code: 'EBUSY' });
          }
        }
        return realRenameSync(source, destination);
      }) as typeof mutableNodeFs.renameSync;
      mutableNodeFs.promises.rename = (async (source, destination) => {
        if (String(destination) === asyncTarget) {
          asyncAttempts += 1;
          if (asyncAttempts === 1) {
            throw Object.assign(new Error('reader holds target'), { code: 'EPERM' });
          }
          if (asyncAttempts === 2) {
            throw Object.assign(new Error('scanner holds target'), { code: 'EBUSY' });
          }
        }
        return realRenameAsync(source, destination);
      }) as typeof mutableNodeFs.promises.rename;
      syncBuiltinESMExports();
      try {
        writeRuntimeJsonAtomic(syncTarget, { ok: 'sync' });
        expect(syncAttempts).toBe(3);
        expect(JSON.parse(readFileSync(syncTarget, 'utf-8'))).toEqual({ ok: 'sync' });

        await writeRuntimeJsonAtomicAsync(asyncTarget, { ok: 'async' });
        expect(asyncAttempts).toBe(3);
        expect(JSON.parse(readFileSync(asyncTarget, 'utf-8'))).toEqual({ ok: 'async' });
      } finally {
        mutableNodeFs.renameSync = realRenameSync;
        mutableNodeFs.promises.rename = realRenameAsync;
        syncBuiltinESMExports();
      }
    },
  );

  it('propagates non-transient rename errors immediately without retrying', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'kodax-atomic-err-'));
    tempDirs.push(dir);
    const syncTarget = path.join(dir, 'status-sync.json');
    const asyncTarget = path.join(dir, 'status-async.json');

    const realRenameSync = mutableNodeFs.renameSync;
    const realRenameAsync = mutableNodeFs.promises.rename;
    let syncAttempts = 0;
    let asyncAttempts = 0;
    mutableNodeFs.renameSync = ((source, destination) => {
      if (String(destination) === syncTarget) {
        syncAttempts += 1;
        throw Object.assign(new Error('synthetic I/O failure'), { code: 'EIO' });
      }
      return realRenameSync(source, destination);
    }) as typeof mutableNodeFs.renameSync;
    mutableNodeFs.promises.rename = (async (source, destination) => {
      if (String(destination) === asyncTarget) {
        asyncAttempts += 1;
        throw Object.assign(new Error('synthetic async I/O failure'), { code: 'EIO' });
      }
      return realRenameAsync(source, destination);
    }) as typeof mutableNodeFs.promises.rename;
    syncBuiltinESMExports();
    try {
      expect(() => writeRuntimeJsonAtomic(syncTarget, { ok: false })).toThrow('synthetic I/O failure');
      expect(syncAttempts).toBe(1);

      await expect(writeRuntimeJsonAtomicAsync(asyncTarget, { ok: false })).rejects.toThrow('synthetic async I/O failure');
      expect(asyncAttempts).toBe(1);
    } finally {
      mutableNodeFs.renameSync = realRenameSync;
      mutableNodeFs.promises.rename = realRenameAsync;
      syncBuiltinESMExports();
    }
  });
});
