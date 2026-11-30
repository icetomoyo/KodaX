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
    expect(resolveExecutionPath(`${alias}/plan.md`, context)).toBe(path.join(os.tmpdir(), 'plan.md'));
  });

  it('keeps ordinary relative paths under the execution directory', () => {
    expect(resolveExecutionPath('src/~notes.md', context)).toBe(path.join(context.executionCwd, 'src', '~notes.md'));
  });
});
