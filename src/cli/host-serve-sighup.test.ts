import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resolveHostServeSighupMode,
  waitForShutdownSignal,
} from './host-serve.js';

describe('HC-13: host-serve POSIX SIGHUP handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves shutdown for foreground POSIX, ignore for KODAX_DAEMON_SERVE=1 on POSIX, and none for win32', () => {
    expect(resolveHostServeSighupMode('linux', {})).toBe('shutdown');
    expect(resolveHostServeSighupMode('darwin', { KODAX_DAEMON_SERVE: '0' })).toBe('shutdown');
    expect(resolveHostServeSighupMode('linux', { KODAX_DAEMON_SERVE: '1' })).toBe('ignore');
    expect(resolveHostServeSighupMode('darwin', { KODAX_DAEMON_SERVE: '1' })).toBe('ignore');
    expect(resolveHostServeSighupMode('win32', {})).toBe('none');
    expect(resolveHostServeSighupMode('win32', { KODAX_DAEMON_SERVE: '1' })).toBe('none');
  });

  it('shuts down cleanly on SIGHUP when sighupMode is shutdown and cleans up all signal listeners', async () => {
    const beforeSighup = process.listeners('SIGHUP');
    const baseSigint = process.listenerCount('SIGINT');
    const baseSigterm = process.listenerCount('SIGTERM');

    const onShutdown = vi.fn(async () => undefined);
    const pending = waitForShutdownSignal(onShutdown, undefined, { sighupMode: 'shutdown' });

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

    const pending = waitForShutdownSignal(onShutdown, hostClosed, { sighupMode: 'shutdown' });
    expect(process.listenerCount('SIGHUP')).toBe(baseSighup + 1);

    resolveHostClosed();
    await pending;

    expect(onShutdown).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGHUP')).toBe(baseSighup);
  });

  it('registers an explicit no-op SIGHUP listener for sighupMode ignore and cleans it up on settle', async () => {
    const beforeSighup = process.listeners('SIGHUP');
    const onShutdown = vi.fn(async () => undefined);
    let resolveHostClosed!: () => void;
    const hostClosed = new Promise<void>((resolve) => {
      resolveHostClosed = resolve;
    });

    const pending = waitForShutdownSignal(onShutdown, hostClosed, { sighupMode: 'ignore' });
    const addedWhenIgnore = process.listeners('SIGHUP').filter((fn) => !beforeSighup.includes(fn));
    expect(addedWhenIgnore).toHaveLength(1);

    // Invoking the registered no-op listener multiple times must NOT trigger shutdown or detach it.
    (addedWhenIgnore[0] as () => void)();
    (addedWhenIgnore[0] as () => void)();
    await Promise.resolve();
    expect(onShutdown).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup.length + 1);

    resolveHostClosed();
    await pending;
    expect(onShutdown).not.toHaveBeenCalled();
    expect(process.listenerCount('SIGHUP')).toBe(beforeSighup.length);
  });

  it('does not register SIGHUP when sighupMode is none or omitted', async () => {
    const beforeSighup = process.listeners('SIGHUP');
    const onShutdown = vi.fn(async () => undefined);
    let resolveHostClosed!: () => void;
    const hostClosed = new Promise<void>((resolve) => {
      resolveHostClosed = resolve;
    });

    const pending = waitForShutdownSignal(onShutdown, hostClosed, { sighupMode: 'none' });
    const addedWhenNone = process.listeners('SIGHUP').filter((fn) => !beforeSighup.includes(fn));
    expect(addedWhenNone).toHaveLength(0);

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
    'exercises real resolveHostServeSighupMode and waitForShutdownSignal on real POSIX SIGHUP',
    async () => {
      const hostServeUrl = new URL('./host-serve.ts', import.meta.url).href;
      const runChild = (daemonServe: boolean) => new Promise<{
        readonly survivedSighup: boolean;
        readonly shutdownCalled: boolean;
        readonly code: number | null;
        readonly signal: NodeJS.Signals | null;
      }>((resolve, reject) => {
        const script = [
          `import { resolveHostServeSighupMode, waitForShutdownSignal } from ${JSON.stringify(hostServeUrl)};`,
          'const keepAlive = setInterval(() => {}, 10_000);',
          'const mode = resolveHostServeSighupMode();',
          'const waiting = waitForShutdownSignal(async () => {',
          '  process.stdout.write("SHUTDOWN\\n");',
          '}, undefined, { sighupMode: mode });',
          'process.stdout.write(`READY:${mode}\\n`);',
          'await waiting;',
          'clearInterval(keepAlive);',
        ].join('\n');
        const child = spawn(
          process.execPath,
          ['--import', 'tsx', '--input-type=module', '-e', script],
          {
            env: {
              ...process.env,
              KODAX_DAEMON_SERVE: daemonServe ? '1' : '0',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        let out = '';
        let errOut = '';
        let sentSighup = false;
        let survivedSighup = false;
        let aliveTimer: ReturnType<typeof setTimeout> | undefined;
        const timeout = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error(`Timed out waiting for SIGHUP child test. stdout=${out} stderr=${errOut}`));
        }, 15_000);

        child.stderr?.on('data', (chunk: Buffer) => {
          errOut += chunk.toString('utf8');
        });
        child.stdout?.on('data', (chunk: Buffer) => {
          out += chunk.toString('utf8');
          if (!sentSighup && out.includes('READY:')) {
            sentSighup = true;
            child.kill('SIGHUP');
            if (daemonServe) {
              aliveTimer = setTimeout(() => {
                survivedSighup = child.exitCode === null && child.signalCode === null && !out.includes('SHUTDOWN');
                child.kill('SIGTERM');
              }, 200);
            }
          }
        });
        child.once('error', (error) => {
          clearTimeout(timeout);
          if (aliveTimer) clearTimeout(aliveTimer);
          reject(error);
        });
        child.once('exit', (code, signal) => {
          clearTimeout(timeout);
          if (aliveTimer) clearTimeout(aliveTimer);
          resolve({
            survivedSighup,
            shutdownCalled: out.includes('SHUTDOWN'),
            code,
            signal,
          });
        });
      });

      const foreground = await runChild(false);
      expect(foreground).toEqual({
        survivedSighup: false,
        shutdownCalled: true,
        code: 0,
        signal: null,
      });

      const daemon = await runChild(true);
      expect(daemon).toEqual({
        survivedSighup: true,
        shutdownCalled: true,
        code: 0,
        signal: null,
      });
    },
  );
});
