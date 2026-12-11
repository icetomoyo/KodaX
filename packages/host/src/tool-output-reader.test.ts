import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setAgentConfigHome } from '@kodax-ai/agent';
import { readSavedToolOutput } from './tool-output-reader.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
});

describe('readSavedToolOutput boundary containment', () => {
  it('reads a regular file inside allowedRoots and rejects out-of-bounds, symlink escape, directory, relative, NUL, and credential paths', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-output-reader-')));
    cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

    const allowedDir = path.join(root, 'allowed');
    const siblingDir = path.join(root, 'allowed-evil');
    const homeDir = path.join(root, 'home');
    await mkdir(allowedDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await mkdir(homeDir, { recursive: true });

    const validFile = path.join(allowedDir, 'saved.txt');
    const outsideFile = path.join(siblingDir, 'secret.txt');
    const credentialFile = path.join(homeDir, 'credentials.json');
    await writeFile(validFile, 'hello saved output', 'utf8');
    await writeFile(outsideFile, 'OUTSIDE_SECRET', 'utf8');
    await writeFile(credentialFile, '{"apiKey":"TOP_SECRET"}', 'utf8');

    const previousHome = setAgentConfigHome(homeDir);
    cleanup.push(() => { setAgentConfigHome(previousHome); });

    // Allowed regular file succeeds
    await expect(readSavedToolOutput(validFile, 'item-1', 0, { allowedRoots: [allowedDir] }))
      .resolves.toMatchObject({ id: 'item-1', text: 'hello saved output', totalLength: 18 });

    // Relative path & NUL byte rejected
    await expect(readSavedToolOutput('relative/saved.txt', 'item-rel', 0, { allowedRoots: [allowedDir] }))
      .rejects.toMatchObject({ code: 'permission_denied' });
    await expect(readSavedToolOutput(`${validFile}\0`, 'item-nul', 0, { allowedRoots: [allowedDir] }))
      .rejects.toMatchObject({ code: 'permission_denied' });

    // Directory rejected
    await expect(readSavedToolOutput(allowedDir, 'item-dir', 0, { allowedRoots: [allowedDir] }))
      .rejects.toMatchObject({ code: 'permission_denied' });

    // Prefix-sibling outside allowedRoots rejected (tests separator boundary)
    await expect(readSavedToolOutput(outsideFile, 'item-out', 0, { allowedRoots: [allowedDir] }))
      .rejects.toMatchObject({ code: 'permission_denied' });

    // Credential file rejected even if homeDir were listed in allowedRoots
    await expect(readSavedToolOutput(credentialFile, 'item-cred', 0, { allowedRoots: [homeDir] }))
      .rejects.toMatchObject({ code: 'permission_denied' });

    // Symlink inside allowedDir pointing outside allowedDir rejected
    const escapeLink = path.join(allowedDir, 'escape-link.txt');
    let symlinkCreated = false;
    try {
      await symlink(outsideFile, escapeLink, 'file');
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode / symlink privilege: skip symlink sub-check cleanly
    }
    if (symlinkCreated) {
      await expect(readSavedToolOutput(escapeLink, 'item-link', 0, { allowedRoots: [allowedDir] }))
        .rejects.toMatchObject({ code: 'permission_denied' });
    }
  });
});
