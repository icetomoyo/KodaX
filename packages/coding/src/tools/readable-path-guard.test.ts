import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KodaXToolExecutionContext } from '../types.js';
import { checkReadablePathEntry } from './readable-path-guard.js';

const windowsIt = process.platform === 'win32' ? it : it.skip;

function shortNameOf(longPath: string): string {
  const result = spawnSync(
    'cmd',
    ['/d', '/c', `for %I in ("${longPath}") do @echo %~sI`],
    { encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true },
  );
  expect(result.status).toBe(0);
  return result.stdout.trim();
}

describe('checkReadablePathEntry', () => {
  windowsIt('checks the long-name target of a path spelled with an 8.3 short name', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-guard-short-'));
    try {
      const secretDir = path.join(root, 'protected-secrets-directory');
      fs.mkdirSync(secretDir);
      fs.writeFileSync(path.join(secretDir, 'key.txt'), 'secret');
      const short = shortNameOf(secretDir);
      // Volumes without short-name generation have no alias to bypass with.
      if (path.basename(short).toLowerCase() === path.basename(secretDir).toLowerCase()) return;

      const deniedPrefix = fs.realpathSync.native(secretDir).toLowerCase();
      const ctx = {
        backups: new Map(),
        assertReadablePath: (candidate: string) => {
          if (candidate.toLowerCase().startsWith(deniedPrefix)) throw new Error('denied');
        },
      } as KodaXToolExecutionContext;

      expect(await checkReadablePathEntry(ctx, path.join(secretDir, 'key.txt'), 'file')).toBe(false);
      expect(await checkReadablePathEntry(ctx, path.join(short, 'key.txt'), 'file')).toBe(false);
      expect(await checkReadablePathEntry(ctx, path.join(root, 'other.txt'), 'file')).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
