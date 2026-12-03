import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { resolveExecutionPath, resolveWorkspaceTargetPath } from './runtime-paths.js';

describe('resolveWorkspaceTargetPath', () => {
  const gitRoot = path.resolve('repo');
  const executionCwd = path.join(gitRoot, 'packages', 'app');

  it('defaults to the execution directory', () => {
    expect(resolveWorkspaceTargetPath(undefined, { executionCwd, gitRoot })).toBe(executionCwd);
  });

  it('accepts paths anywhere inside the Git root', () => {
    expect(resolveWorkspaceTargetPath('../../docs', { executionCwd, gitRoot })).toBe(path.join(gitRoot, 'docs'));
    expect(resolveWorkspaceTargetPath('src/index.ts', { executionCwd, gitRoot })).toBe(path.join(executionCwd, 'src', 'index.ts'));
  });

  it('rejects paths that leave the workspace', () => {
    expect(() => resolveWorkspaceTargetPath('../../..', { executionCwd, gitRoot })).toThrow('target_path must stay inside the workspace');
    expect(() => resolveWorkspaceTargetPath(path.resolve('elsewhere'), { executionCwd, gitRoot })).toThrow('target_path must stay inside the workspace');
    expect(() => resolveWorkspaceTargetPath('..', { executionCwd: gitRoot })).toThrow('target_path must stay inside the workspace');
  });
});

describe('resolveExecutionPath', () => {
  const context = { executionCwd: path.resolve('/workspace/app') };

  it('expands the home directory like the permission layer does', () => {
    expect(resolveExecutionPath('~', context)).toBe(path.resolve(os.homedir()));
    expect(resolveExecutionPath('~/notes/a.md', context)).toBe(path.join(os.homedir(), 'notes', 'a.md'));
  });

  it.each(['$TMPDIR', '$TEMP', '$TMP', '%TEMP%', '%TMP%', '$env:TEMP'])('expands the %s temp alias', (alias) => {
    expect(resolveExecutionPath(`${alias}/plan.md`, context)).toBe(resolveExecutionPath(path.join(os.tmpdir(), 'plan.md'), context));
  });

  // The trusted text host refuses 8.3 components, and Windows TEMP is often one (C:\Users\RUNNER~1\...).
  it.runIf(process.platform === 'win32')('expands Windows 8.3 short names of existing entries', (ctx) => {
    const long = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-short-name-probe-'));
    try {
      // cmd needs its own quoting, which only spawn's typed options can request.
      const probe = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${long}") do @echo %~sI`],
        { encoding: 'utf8', windowsVerbatimArguments: true });
      expect(probe.status).toBe(0);
      const short = probe.stdout.trim();
      if (!/~[0-9]/.test(path.basename(short))) ctx.skip();
      const longName = path.join(fs.realpathSync.native(long), 'new', 'file.txt');
      expect(resolveExecutionPath(path.join(short, 'new', 'file.txt'), context)).toBe(longName);
    } finally {
      fs.rmSync(long, { recursive: true, force: true });
    }
  });

  it('keeps ordinary relative paths under the execution directory', () => {
    expect(resolveExecutionPath('src/~notes.md', context)).toBe(path.join(context.executionCwd, 'src', '~notes.md'));
  });
});
