import fs from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

import type { KodaXShellSandbox } from '../types.js';
import { SessionBackgroundShells, type BackgroundShellEnd } from './background-shells.js';
import { toolBash } from './bash.js';

/** Runs `script` with this Node, so the test does not depend on a platform shell. */
function nodeSandbox(script: string): KodaXShellSandbox {
  return {
    prepare: async () => ({
      executable: process.execPath,
      args: ['-e', script],
      env: { ...process.env },
      processTreeContainment: 'native-job',
      cleanup: async () => undefined,
    }),
  };
}

function sessionShells() {
  let ended!: (end: BackgroundShellEnd) => void;
  const end = new Promise<BackgroundShellEnd>((resolve) => { ended = resolve; });
  const lines: string[] = [];
  const shells = new SessionBackgroundShells({ onEnd: value => ended(value), onMonitorLines: batch => lines.push(...batch.lines) });
  return { shells, end, lines };
}

describe('a background command in a Session that outlives its Run', () => {
  it('keeps running when the Run is stopped and reports its exit code with its output written', async () => {
    const { shells, end } = sessionShells();
    const run = new AbortController();
    const result = String(await toolBash({ command: 'build', run_in_background: true }, {
      backups: new Map(),
      abortSignal: run.signal,
      backgroundShells: shells,
      shellSandbox: nodeSandbox("setTimeout(() => { process.stdout.write('built'); process.exit(3); }, 800)"),
    }));
    expect(result).toContain(`as ${shells.list()[0]!.id}`);
    run.abort();
    const ended = await end;
    expect(ended).toMatchObject({ exitCode: 3, stopped: false, shell: { command: 'build' } });
    const log = await fs.readFile(ended.shell.outputFile, 'utf8');
    expect(log).toContain('built');
    expect(log).toContain('[Exit: 3]');
    expect(shells.listRunning()).toEqual([]);
    expect(shells.list()).toMatchObject([{ command: 'build', status: 'failed', exitCode: 3 }]);
  }, 30_000);

  it('ends when the Session stops it', async () => {
    const { shells, end } = sessionShells();
    await toolBash({ command: 'serve', run_in_background: true }, {
      backups: new Map(),
      backgroundShells: shells,
      shellSandbox: nodeSandbox('setInterval(() => undefined, 1000)'),
    });
    expect(shells.stopAll()).toBe(1);
    await expect(end).resolves.toMatchObject({ stopped: true, shell: { command: 'serve' } });
  }, 60_000);
});

describe('a monitor', () => {
  it('hands the Session each line the command prints to stdout, also those printed before it was registered', async () => {
    const { shells, end, lines } = sessionShells();
    const result = String(await toolBash({ command: 'watch', monitor: true }, {
      backups: new Map(),
      backgroundShells: shells,
      shellSandbox: nodeSandbox("console.log('ready'); setTimeout(() => { process.stdout.write('first\\nsecond'); process.exit(0); }, 300)"),
    }));
    expect(result).toMatch(/^Monitor started as mon_/);
    await expect(end).resolves.toMatchObject({ exitCode: 0, stopped: false, shell: { monitor: true } });
    expect(lines).toEqual(['ready', 'first', 'second']);
  }, 30_000);

  it('is refused where nothing keeps the Session running to hear its lines', async () => {
    const result = String(await toolBash({ command: 'watch', monitor: true }, {
      backups: new Map(),
      shellSandbox: nodeSandbox('setInterval(() => undefined, 1000)'),
    }));
    expect(result).toMatch(/^\[Tool Error\] monitor is unavailable here/);
  });
});
