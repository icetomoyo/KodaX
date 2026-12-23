import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  analyzeChangedScope,
  buildRepoIntelligenceContext,
  invalidateAutoFilesystemOverviewCache,
  resolveRepoOverviewSnapshot,
  type ChangedScopeReport,
} from './index.js';
import { buildChangeRoutingSignals, getChangeRoutingContext, getChangeRoutingSignals } from './routing-signals.js';

function scope(overrides: Partial<ChangedScopeReport>): ChangedScopeReport {
  return {
    schemaVersion: 1,
    workspaceRoot: 'C:/repo',
    analyzedAt: '',
    scope: 'all',
    totalChangedFiles: 0,
    changedLineCount: 0,
    addedLineCount: 0,
    deletedLineCount: 0,
    categories: { source: 0, docs: 0, tests: 0, config: 0, other: 0 },
    areasTouched: [],
    files: [],
    riskHints: [],
    ...overrides,
  };
}

function areas(count: number): ChangedScopeReport['areasTouched'] {
  return Array.from({ length: count }, (_, index) => ({
    areaId: `area-${index}`,
    label: `area-${index}`,
    root: `area-${index}`,
    kind: 'directory',
    fileCount: 1,
    files: [],
  }));
}

describe('git-only routing signals', () => {
  it('reports no changes when the workspace has no changed scope', () => {
    const signals = buildChangeRoutingSignals('C:/repo', undefined);

    expect(signals).toMatchObject({
      workspaceRoot: 'C:/repo',
      changedFileCount: 0,
      touchedModuleCount: 0,
      crossModule: false,
      reviewScale: 'small',
      suggestedComplexity: 'simple',
      plannerBias: false,
      investigationBias: false,
      lowConfidence: false,
    });
  });

  it('derives scale and bias from the change set without a semantic index', () => {
    const signals = buildChangeRoutingSignals('C:/fallback', scope({
      workspaceRoot: 'C:/repo',
      totalChangedFiles: 12,
      changedLineCount: 900,
      addedLineCount: 700,
      deletedLineCount: 200,
      areasTouched: areas(3),
      riskHints: ['a', 'b', 'c', 'd', 'e'],
    }));

    expect(signals.workspaceRoot).toBe('C:/repo');
    expect(signals.changedModules).toEqual(['area-0', 'area-1', 'area-2']);
    expect(signals.crossModule).toBe(true);
    expect(signals.reviewScale).toBe('large');
    expect(signals.suggestedComplexity).toBe('complex');
    expect(signals.plannerBias).toBe(true);
    expect(signals.investigationBias).toBe(true);
    expect(signals.riskHints).toHaveLength(4);
  });

  it('short-circuits non-git workspaces without scanning or writing overview artifacts', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-non-git-routing-'));
    try {
      await writeFile(path.join(dir, 'index.ts'), 'export const x = 1;\n', 'utf8');

      const result = await getChangeRoutingContext({ executionCwd: dir });
      expect(result.snapshot).toBeUndefined();
      expect(result.changedScope).toBeUndefined();
      expect(result.signals.changedFileCount).toBe(0);

      const signals = await getChangeRoutingSignals({ executionCwd: dir });
      expect(signals.changedFileCount).toBe(0);

      await expect(analyzeChangedScope({ executionCwd: dir })).rejects.toThrow(
        'changed_scope requires a git-backed workspace.',
      );

      // Must not have created .kodax/repo-intelligence artifacts on a non-git routing check
      await expect(stat(path.join(dir, '.kodax', 'repo-intelligence', 'repo-overview.json'))).rejects.toThrow();

      // Standalone includeChangedScope on non-git also returns empty without writing artifacts
      const scopeOnly = await buildRepoIntelligenceContext(
        { executionCwd: dir },
        { includeRepoOverview: false, includeChangedScope: true, refreshOverview: false },
      );
      expect(scopeOnly).toBe('');
      await expect(stat(path.join(dir, '.kodax', 'repo-intelligence', 'repo-overview.json'))).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('coalesces concurrent resolveRepoOverviewSnapshot calls via single-flight', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-single-flight-'));
    try {
      await writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
      const [first, second] = await Promise.all([
        resolveRepoOverviewSnapshot({ executionCwd: dir }, { refresh: false }),
        resolveRepoOverviewSnapshot({ executionCwd: dir }, { refresh: false }),
      ]);
      expect(first).toBe(second);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reuses non-git filesystem overview only when opt-in TTL is set and invalidates on mutation or root change', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-non-git-reuse-'));
    const fsPromises = await import('node:fs/promises');
    const opendirSpy = vi.spyOn(fsPromises.default, 'opendir');
    try {
      await writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');

      const first = await buildRepoIntelligenceContext(
        { executionCwd: dir },
        { includeRepoOverview: true, includeChangedScope: false, refreshOverview: false, filesystemReuseTtlMs: 60_000 },
      );
      expect(first).toContain('Files: 1 total');
      expect(opendirSpy.mock.calls.length).toBeGreaterThan(0);

      // Second auto-context call within TTL reuses cached snapshot without walking directories
      opendirSpy.mockClear();
      const second = await buildRepoIntelligenceContext(
        { executionCwd: dir },
        { includeRepoOverview: true, includeChangedScope: false, refreshOverview: false, filesystemReuseTtlMs: 60_000 },
      );
      expect(second).toBe(first);
      expect(opendirSpy).not.toHaveBeenCalled();

      // Explicit direct call without filesystemReuseTtlMs stays live and does not use the auto cache
      const direct = await buildRepoIntelligenceContext(
        { executionCwd: dir },
        { includeRepoOverview: true, includeChangedScope: false, refreshOverview: false },
      );
      expect(direct).toContain('Files: 1 total');
      expect(opendirSpy.mock.calls.length).toBeGreaterThan(0);

      // Explicit invalidation (as triggered by write/edit/bash tools) forces fresh walk
      opendirSpy.mockClear();
      invalidateAutoFilesystemOverviewCache(dir);
      await writeFile(path.join(dir, 'b.ts'), 'export const b = 2;\n', 'utf8');
      const third = await buildRepoIntelligenceContext(
        { executionCwd: dir },
        { includeRepoOverview: true, includeChangedScope: false, refreshOverview: false, filesystemReuseTtlMs: 60_000 },
      );
      expect(third).toContain('Files: 2 total');
      expect(opendirSpy.mock.calls.length).toBeGreaterThan(0);
    } finally {
      opendirSpy.mockRestore();
      invalidateAutoFilesystemOverviewCache(dir);
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('preserves staged deletions when git rm --cached leaves the file untracked on disk', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-git-rm-cached-'));
    try {
      const git = (args: string[]) => execFileSync('git', args, {
        cwd: dir,
        stdio: 'pipe',
        windowsHide: true,
      });
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test User']);
      await writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
      git(['add', 'a.ts']);
      git(['commit', '-m', 'init']);
      git(['rm', '--cached', 'a.ts']);

      const staged = await analyzeChangedScope({ executionCwd: dir, gitRoot: dir }, { scope: 'staged' });
      expect(staged.totalChangedFiles).toBe(1);
      expect(staged.files[0]).toMatchObject({ path: 'a.ts', status: 'deleted' });
      expect(staged.deletedLineCount).toBe(1);

      const unstaged = await analyzeChangedScope({ executionCwd: dir, gitRoot: dir }, { scope: 'unstaged' });
      expect(unstaged.totalChangedFiles).toBe(1);
      expect(unstaged.files[0]).toMatchObject({ path: 'a.ts', status: 'untracked' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('excludes in-workspace RepoIntel storage artifacts across repeated changed_scope calls', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kodax-in-workspace-home-'));
    const previousHome = process.env.KODAX_HOME;
    try {
      process.env.KODAX_HOME = path.join(dir, 'home');
      const git = (args: string[]) => execFileSync('git', args, {
        cwd: dir,
        stdio: 'pipe',
        windowsHide: true,
      });
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test User']);
      await writeFile(path.join(dir, 'a.ts'), 'export const a = 1;\n', 'utf8');
      git(['add', 'a.ts']);
      git(['commit', '-m', 'init']);
      await writeFile(path.join(dir, 'b.ts'), 'export const b = 2;\n', 'utf8');

      const first = await analyzeChangedScope({ executionCwd: dir, gitRoot: dir }, { scope: 'all' });
      const second = await analyzeChangedScope({ executionCwd: dir, gitRoot: dir }, { scope: 'all' });
      expect(first.files.map((file) => file.path)).toEqual(['b.ts']);
      expect(second.files.map((file) => file.path)).toEqual(['b.ts']);
      expect(second.totalChangedFiles).toBe(1);
    } finally {
      if (previousHome === undefined) {
        delete process.env.KODAX_HOME;
      } else {
        process.env.KODAX_HOME = previousHome;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
});
