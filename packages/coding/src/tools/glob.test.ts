import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../extensions/runtime.js';
import { buildToolExecutionContext } from '../agent-runtime/tool-execution-context.js';
import { toolGlob } from './glob.js';

describe('toolGlob', () => {
  let tempDir = '';

  afterEach(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('projects the matched paths as a structured file list beside the display text', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kodax-glob-projection-'));
    mkdirSync(join(tempDir, 'src'), { recursive: true });
    writeFileSync(join(tempDir, 'src', 'first.ts'), '', 'utf8');
    writeFileSync(join(tempDir, 'src', 'second.ts'), '', 'utf8');
    const recordToolResultProjection = vi.fn();

    const result = await toolGlob({ pattern: 'src/*.ts' }, {
      backups: new Map(), executionCwd: tempDir, toolCallId: 'glob-call', recordToolResultProjection,
    });
    const empty = await toolGlob({ pattern: 'src/*.missing' }, {
      backups: new Map(), executionCwd: tempDir, toolCallId: 'glob-empty', recordToolResultProjection,
    });

    expect(recordToolResultProjection).toHaveBeenCalledWith('glob-call',
      { content: result, data: { kind: 'json', value: { files: result.split('\n') } } });
    expect(empty).toBe('No files found');
    expect(recordToolResultProjection).toHaveBeenCalledWith('glob-empty',
      { content: empty, data: { kind: 'json', value: { files: [] } } });
  });

  it('returns every exact path and leaves capacity admission to the outer owner', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kodax-glob-'));
    mkdirSync(join(tempDir, 'src'), { recursive: true });
    for (let index = 0; index < 120; index++) {
      writeFileSync(join(tempDir, 'src', `file-${index.toString().padStart(3, '0')}.ts`), '', 'utf8');
    }

    const result = await toolGlob({ pattern: 'src/*.ts' }, {
      backups: new Map(),
      executionCwd: tempDir,
    });

    expect(result.split('\n')).toHaveLength(120);
    expect(result).toContain('file-000.ts');
    expect(result).toContain('file-119.ts');
    expect(result).not.toContain('... (more files)');
  });

  it('rejects absolute, UNC, drive, home, and escaping parent patterns before enumeration', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kodax-glob-bounds-'));
    const workspaceDir = join(tempDir, 'workspace');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    writeFileSync(join(tempDir, 'outside-secret.txt'), 'secret', 'utf8');
    writeFileSync(join(workspaceDir, 'src', 'inside.ts'), 'ok', 'utf8');

    const escapingPatterns = [
      '/etc/**',
      '//server/share/**',
      '\\\\server\\share\\**',
      'C:\\Windows\\**',
      'C:/Windows/**',
      'C:secret.txt',
      '~',
      '~/secret/**',
      '~\\secret\\**',
      '../**',
      '..\\**',
      '../outside-secret.txt',
      'src/../../outside-secret.txt',
      '**/../*',
      '{src/*.ts,../outside-secret.txt}',
      '{/etc/passwd,src/*.ts}',
      'src/{ok,../../outside-secret.txt}',
    ];

    for (const pattern of escapingPatterns) {
      const result = await toolGlob({ pattern }, {
        backups: new Map(),
        executionCwd: workspaceDir,
      });
      expect(result, `expected pattern "${pattern}" to be rejected`).toMatch(/^\[Tool Error\]/);
      expect(result).not.toContain(join(tempDir, 'outside-secret.txt'));
    }
  });

  it('allows normalized in-bounds patterns and preserves explicit path base directories', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'kodax-glob-inbounds-'));
    const workspaceDir = join(tempDir, 'workspace');
    const otherDir = join(tempDir, 'other');
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });
    mkdirSync(join(workspaceDir, 'lib'), { recursive: true });
    mkdirSync(otherDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'lib', 'helper.ts'), 'export const x = 1;', 'utf8');
    writeFileSync(join(otherDir, 'target.ts'), 'export const y = 2;', 'utf8');

    const normalized = await toolGlob({ pattern: 'src/../lib/*.ts' }, {
      backups: new Map(),
      executionCwd: workspaceDir,
    });
    expect(normalized).toContain('helper.ts');

    const explicitPath = await toolGlob({ pattern: '*.ts', path: otherDir }, {
      backups: new Map(),
      executionCwd: workspaceDir,
    });
    expect(explicitPath).toContain('target.ts');

    const escapeExplicitPath = await toolGlob({ pattern: '../workspace/**/*.ts', path: otherDir }, {
      backups: new Map(),
      executionCwd: workspaceDir,
    });
    expect(escapeExplicitPath).toMatch(/^\[Tool Error\]/);
  });

  it('prunes denied subtrees before recursion and blocks symlinks, hardlinks, and literal paths via path:read', async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'kodax-glob-guard-')));
    const privateDir = join(tempDir, 'private');
    const nestedPrivateDir = join(privateDir, 'nested');
    const publicDir = join(tempDir, 'public');
    mkdirSync(nestedPrivateDir, { recursive: true });
    mkdirSync(publicDir, { recursive: true });
    const secretFile = join(nestedPrivateDir, 'secret.txt');
    const publicFile = join(publicDir, 'visible.txt');
    writeFileSync(secretFile, 'top secret', 'utf8');
    writeFileSync(publicFile, 'hello', 'utf8');

    // Directory symlink/junction into protected subtree + hardlink to protected file.
    const linkDir = join(publicDir, 'linked-private');
    symlinkSync(privateDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const hardlinkFile = join(publicDir, 'hardlinked-secret.txt');
    linkSync(secretFile, hardlinkFile);
    const secretStat = statSync(secretFile);

    const seen: Array<{ sessionId?: string; path: string; kind: 'file' | 'directory' }> = [];
    const runtime = createExtensionRuntime();
    runtime.registerHook('path:read', (hookCtx) => {
      seen.push(hookCtx);
      if (hookCtx.path === privateDir || hookCtx.path.startsWith(`${privateDir}${process.platform === 'win32' ? '\\' : '/'}`)) {
        return 'protected subtree';
      }
      if (hookCtx.kind === 'file') {
        const candidateStat = statSync(hookCtx.path);
        if (candidateStat.dev === secretStat.dev && candidateStat.ino === secretStat.ino) {
          return false;
        }
      }
    });

    const ctx = buildToolExecutionContext({
      options: { provider: 'offline-fixture', context: { executionCwd: tempDir } },
      sessionId: 'sess-glob-1',
      runtime,
      managedProtocolPayloadRef: { current: undefined },
    });

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const result = await withExtensionRuntimeContext(
        () => toolGlob({ pattern: '**/*' }, ctx),
        runtime,
      );
      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(result).toContain(publicFile);
      expect(result).not.toContain('secret.txt');
      expect(result).not.toContain('hardlinked-secret.txt');
      // Nested directory under `private/` must NEVER be reached because `private` was denied first.
      expect(seen.some((entry) => entry.kind === 'directory' && entry.path === privateDir)).toBe(true);
      expect(seen.some((entry) => entry.path === nestedPrivateDir)).toBe(false);
      expect(seen.every((entry) => entry.sessionId === 'sess-glob-1')).toBe(true);

      // Direct literal path inside a denied directory must also be blocked.
      const literalResult = await withExtensionRuntimeContext(
        () => toolGlob({ pattern: 'private/nested/secret.txt' }, ctx),
        runtime,
      );
      expect(literalResult).toBe('No files found');

      // Explicit `path` pointing directly at (or inside) a symlink/junction to a denied dir must also be blocked.
      const linkedBaseResult = await withExtensionRuntimeContext(
        () => toolGlob({ pattern: '**/*', path: linkDir }, ctx),
        runtime,
      );
      expect(linkedBaseResult).toBe('No files found');

      const linkedNestedBaseResult = await withExtensionRuntimeContext(
        () => toolGlob({ pattern: '**/*', path: join(linkDir, 'nested') }, ctx),
        runtime,
      );
      expect(linkedNestedBaseResult).toBe('No files found');
    } finally {
      setTimeoutSpy.mockRestore();
      await runtime.dispose();
    }
  });

  it('supports async path:read hooks and fails closed when a hook throws', async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'kodax-glob-async-')));
    mkdirSync(join(tempDir, 'allowed'), { recursive: true });
    mkdirSync(join(tempDir, 'blocked', 'deep'), { recursive: true });
    writeFileSync(join(tempDir, 'allowed', 'ok.ts'), 'ok', 'utf8');
    writeFileSync(join(tempDir, 'blocked', 'deep', 'secret.ts'), 'secret', 'utf8');

    const seenDirs: string[] = [];
    const asyncRuntime = createExtensionRuntime();
    asyncRuntime.registerHook('path:read', async (hookCtx) => {
      if (hookCtx.kind === 'directory') seenDirs.push(basename(hookCtx.path));
      await Promise.resolve();
      if (basename(hookCtx.path) === 'blocked') return false;
    });

    const asyncCtx = buildToolExecutionContext({
      options: { provider: 'offline-fixture', context: { executionCwd: tempDir } },
      runtime: asyncRuntime,
      managedProtocolPayloadRef: { current: undefined },
    });
    const asyncResult = await withExtensionRuntimeContext(
      () => toolGlob({ pattern: '**/*.ts' }, asyncCtx),
      asyncRuntime,
    );
    expect(asyncResult).toContain('ok.ts');
    expect(asyncResult).not.toContain('secret.ts');
    expect(seenDirs).toContain('blocked');
    expect(seenDirs).not.toContain('deep');
    await asyncRuntime.dispose();

    const throwingRuntime = createExtensionRuntime();
    throwingRuntime.registerHook('path:read', () => {
      throw new Error('guard crash');
    });
    const throwingCtx = buildToolExecutionContext({
      options: { provider: 'offline-fixture', context: { executionCwd: tempDir } },
      runtime: throwingRuntime,
      managedProtocolPayloadRef: { current: undefined },
    });
    const throwingResult = await withExtensionRuntimeContext(
      () => toolGlob({ pattern: '**/*.ts' }, throwingCtx),
      throwingRuntime,
    );
    expect(throwingResult).toBe('No files found');
    await throwingRuntime.dispose();
  });
});
