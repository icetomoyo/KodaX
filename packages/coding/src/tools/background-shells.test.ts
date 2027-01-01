import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  MAX_FINISHED_BACKGROUND_SHELLS, MONITOR_BATCH_MS, MONITOR_LINES_PER_MINUTE, SessionBackgroundShells, backgroundShellEndNotice, monitorLinesNotice,
  toolBackgroundShells, type BackgroundShellEnd, type MonitorLines,
} from './background-shells.js';
import type { KodaXToolExecutionContext } from '../types.js';

function registry() {
  const ends: BackgroundShellEnd[] = [];
  const changes = vi.fn();
  const shells = new SessionBackgroundShells({ onEnd: end => ends.push(end), onChange: changes });
  return { shells, ends, changes };
}

describe('SessionBackgroundShells', () => {
  it('lists a running command until it ends, then reports how it ended', () => {
    const { shells, ends, changes } = registry();
    const started = shells.start({ command: 'npm run build', outputFile: '/tmp/build.log', stop: vi.fn() });
    expect(shells.list()).toEqual([expect.objectContaining({ id: started.id, command: 'npm run build', outputFile: '/tmp/build.log', status: 'running' })]);
    started.settle({ exitCode: 2 });
    started.settle({ exitCode: 0 });
    expect(shells.listRunning()).toEqual([]);
    expect(shells.list()).toEqual([
      expect.objectContaining({ id: started.id, status: 'failed', exitCode: 2, endedAt: expect.any(Number) }),
    ]);
    expect(ends).toEqual([{ shell: expect.objectContaining({ id: started.id, status: 'failed', exitCode: 2 }), exitCode: 2, stopped: false }]);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('keeps running shells first and caps retained finished shells at 50', () => {
    const { shells } = registry();
    for (let i = 0; i < MAX_FINISHED_BACKGROUND_SHELLS + 5; i += 1) {
      const s = shells.start({ command: `cmd-${i}`, outputFile: `/tmp/${i}.log`, stop: vi.fn() });
      s.settle({ exitCode: 0 });
    }
    const stillRunning = shells.start({ command: 'npm run dev', outputFile: '/tmp/dev.log', stop: vi.fn() });
    const all = shells.list();
    expect(all).toHaveLength(MAX_FINISHED_BACKGROUND_SHELLS + 1);
    expect(all[0]).toMatchObject({ id: stillRunning.id, status: 'running' });
    expect(all[1]).toMatchObject({ command: `cmd-${MAX_FINISHED_BACKGROUND_SHELLS + 4}`, status: 'done', exitCode: 0 });
    expect(shells.listRunning()).toHaveLength(1);
  });

  it('stops one command or all of them, and marks their ends as stopped', () => {
    const { shells, ends } = registry();
    const stopA = vi.fn();
    const stopB = vi.fn();
    const a = shells.start({ command: 'a', outputFile: 'a.log', stop: stopA });
    const b = shells.start({ command: 'b', outputFile: 'b.log', stop: stopB });
    expect(shells.stop('no-such-shell')).toBe(false);
    expect(shells.stop(a.id)).toBe(true);
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(shells.stopAll()).toBe(1);
    expect(stopB).toHaveBeenCalledTimes(1);
    a.settle({ exitCode: 143 });
    b.settle({ error: 'killed' });
    expect(ends.map(end => end.stopped)).toEqual([true, true]);
  });

  it('gives every command its own id, so a restarted Host never reuses a delivered one', () => {
    const first = registry().shells.start({ command: 'x', outputFile: 'x', stop: vi.fn() });
    const second = registry().shells.start({ command: 'x', outputFile: 'x', stop: vi.fn() });
    expect(first.id).not.toBe(second.id);
  });
});

describe('a monitor', () => {
  function monitors() {
    const ends: BackgroundShellEnd[] = [];
    const batches: MonitorLines[] = [];
    const shells = new SessionBackgroundShells({ onEnd: end => ends.push(end), onMonitorLines: batch => batches.push(batch) });
    return { shells, ends, batches };
  }

  it('hands over the lines printed close together as one batch and skips blank ones', () => {
    vi.useFakeTimers();
    try {
      const { shells, batches } = monitors();
      const started = shells.start({ command: 'tail -f app.log', outputFile: 'app.log', stop: vi.fn(), monitor: {} });
      expect(started.id).toMatch(/^mon_/);
      expect(shells.list()[0]).toMatchObject({ monitor: true });
      started.line('ERROR one');
      started.line('   ');
      started.line('ERROR two');
      expect(batches).toEqual([]);
      vi.advanceTimersByTime(MONITOR_BATCH_MS);
      expect(batches).toEqual([{ shell: expect.objectContaining({ id: started.id }), lines: ['ERROR one', 'ERROR two'], dropped: 0 }]);
      started.line('ERROR three');
      started.settle({ exitCode: 0 });
      expect(batches.at(-1)?.lines).toEqual(['ERROR three']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops the lines over its rate limit and says how many it dropped', () => {
    vi.useFakeTimers();
    try {
      const { shells, batches } = monitors();
      const started = shells.start({ command: 'noisy', outputFile: 'noisy.log', stop: vi.fn(), monitor: {} });
      for (let index = 0; index < MONITOR_LINES_PER_MINUTE + 5; index += 1) started.line(`line ${index}`);
      vi.advanceTimersByTime(MONITOR_BATCH_MS);
      expect(batches).toHaveLength(1);
      expect(batches[0]!.lines).toHaveLength(MONITOR_LINES_PER_MINUTE);
      expect(batches[0]!.dropped).toBe(5);
      expect(monitorLinesNotice(batches[0]!)).toContain('5 more lines were dropped');
      vi.advanceTimersByTime(60_000);
      started.line('after a minute');
      vi.advanceTimersByTime(MONITOR_BATCH_MS);
      expect(batches.at(-1)).toMatchObject({ lines: ['after a minute'], dropped: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('is stopped once its time runs out, and its end says it timed out rather than that someone stopped it', async () => {
    vi.useFakeTimers();
    try {
      const { shells, ends } = monitors();
      const stop = vi.fn();
      const started = shells.start({ command: 'watch', outputFile: 'missing.log', stop, monitor: { timeoutMs: 5_000 } });
      vi.advanceTimersByTime(5_000);
      expect(stop).toHaveBeenCalledTimes(1);
      started.settle({ exitCode: 143 });
      expect(ends).toEqual([expect.objectContaining({ stopped: false, timedOut: true })]);
      vi.useRealTimers();
      const notice = await backgroundShellEndNotice(ends[0]!);
      expect(notice).toContain(`<monitor-ended id="${started.id}" timed_out="true">`);
      expect(notice).toContain('</monitor-ended>');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands over nothing once someone stopped it', () => {
    vi.useFakeTimers();
    try {
      const { shells, batches } = monitors();
      const started = shells.start({ command: 'watch', outputFile: 'w.log', stop: vi.fn(), monitor: {} });
      started.line('late line');
      shells.stop(started.id);
      started.settle({ exitCode: 143 });
      expect(batches).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('background_shells tool', () => {
  const ctx = (backgroundShells?: SessionBackgroundShells) => ({ backgroundShells }) as KodaXToolExecutionContext;

  it('lists the running commands and stops the one it is asked to', async () => {
    const { shells } = registry();
    const stop = vi.fn();
    const started = shells.start({ command: 'npm run dev', outputFile: '/tmp/dev.log', stop });
    const listed = String(await toolBackgroundShells({}, ctx(shells)));
    expect(listed).toContain(started.id);
    expect(listed).toContain('npm run dev');
    expect(listed).toContain('/tmp/dev.log');
    expect(String(await toolBackgroundShells({ stop: started.id }, ctx(shells)))).toContain(started.id);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(String(await toolBackgroundShells({ stop: 'nope' }, ctx(shells)))).toMatch(/^\[Tool Error\]/);
  });

  it('reports an honest scoped empty state and refuses where no Host keeps commands', async () => {
    const empty = String(await toolBackgroundShells({}, ctx(registry().shells)));
    expect(empty).not.toBe('No background commands are running.');
    expect(empty).toMatch(/run_in_background/i);
    expect(empty).toMatch(/monitor/i);
    expect(empty).toMatch(/pre-restart|orphaned|foreground/i);
    expect(String(await toolBackgroundShells({}, ctx()))).toMatch(/^\[Tool Error\]/);
  });

  it('appends up to 5 recently finished commands (newest first) when nothing is running', async () => {
    const { shells } = registry();
    const ids: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const started = shells.start({ command: `cmd-${i}`, outputFile: `/tmp/cmd-${i}.log`, stop: vi.fn() });
      ids.push(started.id);
      started.settle({ exitCode: i === 6 ? 2 : 0 });
    }
    const output = String(await toolBackgroundShells({}, ctx(shells)));
    expect(output).toMatch(/run_in_background/i);
    expect(output).toMatch(/pre-restart|orphaned|foreground/i);
    // Most recent 5 (cmd-6 down to cmd-2) are included with id, status, exitCode, command, outputFile
    expect(output).toContain(ids[6]!);
    expect(output).toContain('failed');
    expect(output).toContain('2');
    expect(output).toContain('cmd-6');
    expect(output).toContain('/tmp/cmd-6.log');
    expect(output).toContain(ids[2]!);
    expect(output).toContain('cmd-2');
    // Older than the 5 most recent (cmd-0, cmd-1) are excluded
    expect(output).not.toContain(ids[0]!);
    expect(output).not.toContain(ids[1]!);
    // Newest appears before older
    expect(output.indexOf(ids[6]!)).toBeLessThan(output.indexOf(ids[2]!));
  });

  it('includes recently finished commands alongside running commands when present', async () => {
    const { shells } = registry();
    const done = shells.start({ command: 'npm run build', outputFile: '/tmp/build.log', stop: vi.fn() });
    done.settle({ exitCode: 0 });
    const running = shells.start({ command: 'npm run dev', outputFile: '/tmp/dev.log', stop: vi.fn() });
    const output = String(await toolBackgroundShells({}, ctx(shells)));
    expect(output).toContain(running.id);
    expect(output).toContain('npm run dev');
    expect(output).toContain(done.id);
    expect(output).toContain('done');
    expect(output).toContain('npm run build');
    expect(output).toContain('/tmp/build.log');
  });
});

describe('the notice of a command that ended', () => {
  it('says how it ended and carries the end of its output', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-bg-notice-'));
    try {
      const outputFile = path.join(dir, 'out.log');
      await fs.writeFile(outputFile, `${'x'.repeat(5_000)}TAIL
[Exit: 1]
`);
      const shell = { id: 'sh_1', command: 'npm test', outputFile, startedAt: 0 };
      const notice = await backgroundShellEndNotice({ shell, exitCode: 1, stopped: false });
      expect(notice).toMatch(/^<background-shell-ended id="sh_1" exit_code="1">/);
      expect(notice).toContain('Command: npm test');
      expect(notice).toContain('TAIL');
      expect(notice.length).toBeLessThan(4_300);
      const unread = await backgroundShellEndNotice({ shell: { ...shell, outputFile: path.join(dir, 'gone.log') }, error: 'spawn failed', stopped: false });
      expect(unread).toContain('error="spawn failed"');
      expect(unread).toContain('could not be read');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
