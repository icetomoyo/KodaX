import * as childProcess from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

vi.mock('@kodax-ai/agent', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/agent')>(),
  assertNoGitInstallPrompt: vi.fn(async () => {
    throw new Error('macOS command line developer tools are unavailable. Install them to use system Git.');
  }),
}));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  return { ...original, execFile: vi.fn(() => {
    throw new Error('Unexpected subprocess launch');
  }) };
});

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

it.each([
  { scope: 'ordinary', args: [] },
  { scope: 'workflow', args: ['--workflow'] },
  { scope: 'base', args: ['base'] },
  { scope: 'commit', args: ['sha', 'HEAD'] },
])(
  'reports unavailable macOS Git through Product $scope review without launching Git',
  async ({ args }) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-review-git-')));
    let host: Awaited<ReturnType<typeof createKodaXHost>> | undefined;
    try {
      host = await createKodaXHost({ home: path.join(root, 'home') });
      const client = await host.connect({ client: { name: 'review-git-test', version: '1.0.0' } });
      const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: root });
      vi.mocked(childProcess.execFile).mockClear();

      const result = await client.call('review.start', { requestId: createRequestId(), sessionId: session.id, args });

      // The Host finished the command itself: no Run was started for a review it cannot make.
      expect(result).toEqual({
        success: false,
        message: '/review: git failed - macOS command line developer tools are unavailable. Install them to use system Git.',
      });
      expect(childProcess.execFile).not.toHaveBeenCalled();
    } finally {
      await host?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);
