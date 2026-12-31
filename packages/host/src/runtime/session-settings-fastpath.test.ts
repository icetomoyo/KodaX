import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { createSessionManager, SessionReadError } from '../headless.js';
import { createRuntimeSessionAdmission } from './session-admission.js';
import { createSessionLineageCommands } from './session-lineage-commands.js';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';

function createCommandsForManager(
  manager: ReturnType<typeof createSessionManager>,
  enforced = false,
) {
  const admission = createRuntimeSessionAdmission('default', manager, enforced, () => true);
  const settingsOwner = {
    read: vi.fn(async () => ({ revision: 1, value: { workMode: 'coding' as const } })),
  };
  const sessionViews = {
    flush: vi.fn(async () => undefined),
  };
  const commands = createSessionLineageCommands(
    {
      activeRunOwner: async () => undefined,
      admission,
      bus: { emit: vi.fn() } as unknown as RuntimeSessionServiceDeps['bus'],
      configHome: process.cwd(),
      ensureOpen: () => undefined,
      manager,
      persistence: {} as unknown as RuntimeSessionServiceDeps['persistence'],
      readAutoModeStats: () => undefined,
      sessionOperations: {
        run: async (_id, fn) => fn(),
        close: async () => undefined,
      },
      sessionViews: sessionViews as unknown as RuntimeSessionServiceDeps['sessionViews'],
      settingsOwner: settingsOwner as unknown as RuntimeSessionServiceDeps['settingsOwner'],
    },
    {
      mutations: {} as unknown as Parameters<typeof createSessionLineageCommands>[1]['mutations'],
      capture: {} as unknown as Parameters<typeof createSessionLineageCommands>[1]['capture'],
      projection: {} as unknown as Parameters<typeof createSessionLineageCommands>[1]['projection'],
      derivation: {} as unknown as Parameters<typeof createSessionLineageCommands>[1]['derivation'],
      creation: {} as unknown as Parameters<typeof createSessionLineageCommands>[1]['creation'],
    },
  );
  return { commands, admission, settingsOwner, sessionViews };
}

describe('getSettingsVersioned metadata fast path', () => {
  it('avoids full jsonl reads when workModeLocked is true or legacy undefined', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-settings-fast-'));
    try {
      const manager = createSessionManager({ sessionsDir: dir });
      await manager.storage.save('locked-sess', {
        title: 'Locked',
        gitRoot: dir,
        messages: [{ role: 'user', content: 'hello' }],
        runtimeInfo: { workModeLocked: true, surface: 'partner' },
      });
      await manager.storage.save('legacy-sess', {
        title: 'Legacy',
        gitRoot: dir,
        messages: [],
        runtimeInfo: { surface: 'partner' },
      });

      const readSpy = vi.spyOn(manager.storage, 'read');
      const metaSpy = vi.spyOn(manager.storage, 'readActorMetadata');
      const { commands } = createCommandsForManager(manager, true);

      const locked = await commands.getSettingsVersioned('locked-sess');
      expect(locked.workModeLocked).toBe(true);
      expect(locked.revision).toBe(1);

      const legacy = await commands.getSettingsVersioned('legacy-sess');
      expect(legacy.workModeLocked).toBe(true);

      expect(readSpy).not.toHaveBeenCalled();
      expect(metaSpy).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('falls back to full read only when workModeLocked is explicitly false', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-settings-unlocked-'));
    try {
      const manager = createSessionManager({ sessionsDir: dir });
      await manager.storage.save('new-empty', {
        title: 'New',
        gitRoot: dir,
        messages: [],
        runtimeInfo: { workModeLocked: false },
      });
      await manager.storage.save('new-with-msg', {
        title: 'NewWithMsg',
        gitRoot: dir,
        messages: [{ role: 'user', content: 'first prompt' }],
        runtimeInfo: { workModeLocked: false },
      });

      const readSpy = vi.spyOn(manager.storage, 'read');
      const { commands } = createCommandsForManager(manager, false);

      const emptyRes = await commands.getSettingsVersioned('new-empty');
      expect(emptyRes.workModeLocked).toBe(false);

      const withMsgRes = await commands.getSettingsVersioned('new-with-msg');
      expect(withMsgRes.workModeLocked).toBe(true);

      expect(readSpy).toHaveBeenCalledTimes(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves session_not_found, session_not_admitted, and data_changed retry semantics', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-settings-errors-'));
    try {
      const manager = createSessionManager({ sessionsDir: dir });
      await manager.storage.save('foreign-sess', {
        title: 'Foreign',
        gitRoot: dir,
        messages: [],
        runtimeInfo: { workModeLocked: true, surface: 'unknown-surface' },
      });

      const { commands: nonEnforced } = createCommandsForManager(manager, false);
      await expect(nonEnforced.getSettingsVersioned('missing-sess')).rejects.toMatchObject({
        code: 'not_found',
      });

      const { commands: enforced } = createCommandsForManager(manager, true);
      await expect(enforced.getSettingsVersioned('foreign-sess')).rejects.toMatchObject({
        code: 'session_not_admitted',
      });

      // Legacy headerless message-only JSONL (no leading `_type: 'meta'` line) must fall back cleanly
      await writeFile(
        path.join(dir, 'legacy-headerless.jsonl'),
        `${JSON.stringify({ role: 'user', content: 'old message without meta line' })}\n`,
        'utf8',
      );
      const headerlessRes = await nonEnforced.getSettingsVersioned('legacy-headerless');
      expect(headerlessRes.workModeLocked).toBe(true);

      // Verify transient data_changed on readActorMetadata is retried
      await manager.storage.save('retry-sess', {
        title: 'Retry',
        gitRoot: dir,
        messages: [],
        runtimeInfo: { workModeLocked: true, surface: 'partner' },
      });
      const originalMeta = manager.storage.readActorMetadata.bind(manager.storage);
      let attempts = 0;
      const retrySpy = vi.spyOn(manager.storage, 'readActorMetadata').mockImplementation(async (id, opts) => {
        attempts += 1;
        if (attempts === 1) {
          throw new SessionReadError('data_changed', 'simulated transient writer');
        }
        return originalMeta(id, opts);
      });
      try {
        const res = await enforced.getSettingsVersioned('retry-sess');
        expect(res.workModeLocked).toBe(true);
        expect(attempts).toBe(2);
      } finally {
        retrySpy.mockRestore();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('watchSessions unref behavior', () => {
  it('unrefs watcher timers so an unclosed watcher does not keep the event loop alive', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-watch-unref-'));
    let handle: { close: () => void } | undefined;
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      const manager = createSessionManager({ sessionsDir: dir });
      const events: Array<{ kind: string; sessionId: string }> = [];
      handle = manager.watchSessions((event) => events.push(event));

      if (process.platform === 'win32') {
        expect(setIntervalSpy).toHaveBeenCalled();
        const timer = setIntervalSpy.mock.results.at(-1)?.value as NodeJS.Timeout | undefined;
        expect(timer?.hasRef()).toBe(false);
      }

      // Still detects a newly added session file on the async poll
      await writeFile(path.join(dir, 'added-sess.jsonl'), '{"_type":"meta","title":"T"}\n', 'utf8');
      await new Promise((resolve) => setTimeout(resolve, 1300));
      expect(events.some((e) => e.kind === 'add' && e.sessionId === 'added-sess')).toBe(true);

      // Transient directory read errors on Windows must retain lastSnapshot and NOT emit false removals
      if (process.platform === 'win32') {
        const fsPromises = await import('node:fs/promises');
        const readdirSpy = vi.spyOn(fsPromises.default, 'readdir').mockRejectedValue(
          Object.assign(new Error('EBUSY: simulated transient lock'), { code: 'EBUSY' }),
        );
        try {
          await new Promise((resolve) => setTimeout(resolve, 1300));
          expect(events.some((e) => e.kind === 'remove' && e.sessionId === 'added-sess')).toBe(false);
        } finally {
          readdirSpy.mockRestore();
        }
      }
    } finally {
      handle?.close();
      setIntervalSpy.mockRestore();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
