import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  shouldHandleHostServeSighup,
  waitForShutdownSignal,
} from './host-serve.js';

describe('HC-13: host-serve POSIX SIGHUP handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('enables SIGHUP shutdown only for foreground POSIX hosts and exempts KODAX_DAEMON_SERVE=1 and win32', () => {
    expect(shouldHandleHostServeSighup('linux', {})).toBe(true);
    expect(shouldHandleHostServeSighup('darwin', { KODAX_DAEMON_SERVE: '0' })).toBe(true);
    expect(shouldHandleHostServeSighup('linux', { KODAX_DAEMON_SERVE: '1' })).toBe(false);
    expect(shouldHandleHostServeSighup('darwin', { KODAX_DAEMON_SERVE: '1' })).toBe(false);
    expect(shouldHandleHostServeSighup('win32', {})).toBe(false);
    expect(shouldHandleHostServeSighup('win32', { KODAX_DAEMON_SERVE: '0' })).toBe(false);
  });

  it('shuts down cleanly on SIGHUP when handleSighup is true and cleans up all signal listeners', async () => {
    const beforeSighup = process.listeners('SIGHUP');
    const baseSigint = process.listenerCount('SIGINT');
    const baseSigterm = process.listenerCount('SIGTERM');

    const onShutdown = vi.fn(async () => undefined);
    const pending = waitForShutdownSignal(onShutdown, undefined, { handleSighup: true });

    const addedSighup = process.listeners('SIGHUP').filter((fn) => !beforeSighup.includes(fn));
    expect(addedSighup).toHaveLength(1);
    expect(process.listenerCount('SIGINT')).toBe(baseSigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigterm + 1);

    (addedSighup[0] as () => void)();
    await pending;

    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup.length);
    expect(process.listenerCount('SIGINT')).toBe(baseSigint);
    expect(process.listenerCount('SIGTERM')).toBe(baseSigterm);
  });

  it('removes the SIGHUP listener when hostClosed settles first', async () => {
    const baseSighup = process.listenerCount('SIGHUP');
    const onShutdown = vi.fn(async () => undefined);
    let resolveHostClosed!: () => void;
    const hostClosed = new Promise<void>((resolve) => {
      resolveHostClosed = resolve;
    });

    const pending = waitForShutdownSignal(onShutdown, hostClosed, { handleSighup: true });
    expect(process.listenerCount('SIGHUP')).toBe(baseSighup + 1);

    resolveHostClosed();
    await pending;

    expect(onShutdown).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGHUP')).toBe(baseSighup);
  });

  it('does not register SIGHUP when handleSighup is false or omitted (daemon exemption)', async () => {
    const beforeSighup = process.listeners('SIGHUP');
    const onShutdown = vi.fn(async () => undefined);
    let resolveHostClosed!: () => void;
    const hostClosed = new Promise<void>((resolve) => {
      resolveHostClosed = resolve;
    });

    const pending = waitForShutdownSignal(onShutdown, hostClosed, { handleSighup: false });
    const addedWhenFalse = process.listeners('SIGHUP').filter((fn) => !beforeSighup.includes(fn));
    expect(addedWhenFalse).toHaveLength(0);

    resolveHostClosed();
    await pending;
    expect(onShutdown).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup.length);

    let resolveOmitted!: () => void;
    const omittedHostClosed = new Promise<void>((resolve) => {
      resolveOmitted = resolve;
    });
    const pendingOmitted = waitForShutdownSignal(onShutdown, omittedHostClosed);
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup.length);
    resolveOmitted();
    await pendingOmitted;
    expect(onShutdown).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')(
    'terminates foreground process on real POSIX SIGHUP while KODAX_DAEMON_SERVE=1 stays alive',
    async () => {
      const runChild = (daemonServe: boolean) => new Promise<{
        readonly exitedOnSighup: boolean;
        readonly code: number | null;
      }>((resolve, reject) => {
        const script = [
          'const daemon = process.env.KODAX_DAEMON_SERVE === "1";',
          'if (daemon) { process.on("SIGHUP", () => { process.stdout.write("IGNORED\\n"); }); }',
          'else { process.once("SIGHUP", () => { process.stdout.write("SHUTDOWN\\n"); process.exit(0); }); }',
          'process.once("SIGTERM", () => process.exit(0));',
          'process.stdout.write("READY\\n");',
          'setInterval(() => {}, 10_000);',
        ].join(' ');
        const child = spawn(process.execPath, ['-e', script], {
          env: {
            ...process.env,
            KODAX_DAEMON_SERVE: daemonServe ? '1' : '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let sentSighup = false;
        let sawIgnored = false;
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Timed out waiting for SIGHUP child test'));
        }, 10_000);

        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (!sentSighup && out.includes('READY')) {
            sentSighup = true;
            child.kill('SIGHUP');
          } else if (daemonServe && !sawIgnored && out.includes('IGNORED')) {
            sawIgnored = true;
            child.kill('SIGTERM');
          }
        });
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve({ exitedOnSighup: out.includes('SHUTDOWN'), code });
        });
      });

      const foreground = await runChild(false);
      expect(foreground).toEqual({ exitedOnSighup: true, code: 0 });

      const daemon = await runChild(true);
      expect(daemon).toEqual({ exitedOnSighup: false, code: 0 });
    },
  );
});
