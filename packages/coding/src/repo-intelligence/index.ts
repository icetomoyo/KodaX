import fs from 'fs/promises';
import path from 'path';
import { createHash } from 'node:crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { assertNoGitInstallPrompt, mayHaveGitWorktree } from '@kodax-ai/agent';
import { resolveWorkspaceTargetPath } from '../runtime-paths.js';
import type { KodaXToolExecutionContext } from '../types.js';
import {
  debugLogRepoIntelligence,
  recordChangedScopeSnapshot,
  resolveRepoIntelligenceStorageRoot,
  safeReadJson,
  ensureRepoIntelligenceStorageDir,
  writeJsonFileAtomic,
} from './internal.js';

const execFileAsync = promisify(execFile);

const MANIFEST_FILE = 'manifest.json';
const OVERVIEW_FILE = 'repo-overview.json';
const OVERVIEW_INVENTORY_FILE = 'repo-overview-inventory.json';
const OVERVIEW_BASELINE_FILE = 'repo-overview-baseline.json';
const OVERVIEW_BASELINE_INVENTORY_FILE = 'repo-overview-inventory-baseline.json';
const SCHEMA_VERSION = 3;
const MAX_TRACKED_FILES = 12000;
const MAX_OUTPUT_AREAS = 8;
const MAX_OUTPUT_FILES = 20;
const MAX_SAMPLE_FILES = 3;
const GIT_TIMEOUT_MS = 5000;
const MANAGED_METADATA_PREFIXES = ['.agent/', '.kodax/'];

const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.java', '.go', '.rs', '.cpp', '.cc', '.cxx', '.c', '.hpp', '.h',
  '.cs', '.rb', '.php', '.swift', '.kt', '.kts', '.scala', '.sh',
]);
const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt']);
const TEST_SEGMENTS = new Set(['test', 'tests', '__tests__', '__mocks__', 'spec', 'specs']);
const SPECIAL_AREA_KINDS = new Map<string, RepoAreaKind>([
  ['docs', 'docs'],
  ['test', 'tests'],
  ['tests', 'tests'],
  ['scripts', 'scripts'],
  ['bin', 'scripts'],
  ['tools', 'scripts'],
  ['src', 'directory'],
  ['server', 'directory'],
  ['client', 'directory'],
  ['web', 'directory'],
  ['api', 'directory'],
  ['cmd', 'directory'],
  ['examples', 'directory'],
  ['example', 'directory'],
]);
const PACKAGE_CONTAINERS = new Set(['packages', 'apps', 'libs', 'services']);
const CONFIG_FILE_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'yarn.lock',
  'tsconfig.json',
  'tsconfig.build.json',
  'vitest.config.ts',
  'vitest.config.js',
  'vite.config.ts',
  'vite.config.js',
  'pyproject.toml',
  'requirements.txt',
  'Cargo.toml',
  'Cargo.lock',
  'go.mod',
  'go.sum',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'Makefile',
  'Dockerfile',
]);
const AREA_LABEL_MANIFEST_NAMES = new Set([
  'package.json',
  'pyproject.toml',
  'Cargo.toml',
]);
const KEY_DOC_NAMES = new Set([
  'README.md',
  'README_CN.md',
  'AGENTS.md',
  'CLAUDE.md',
  'docs/HLD.md',
  'docs/PRD.md',
  'docs/ADR.md',
  'docs/DD.md',
  'docs/FEATURE_LIST.md',
]);
const ENTRY_HINT_BASENAMES = [
  'index.ts',
  'index.js',
  'main.ts',
  'main.js',
  'app.ts',
  'app.js',
  'server.ts',
  'server.js',
  'cli.ts',
  'cli.js',
  'kodax_cli.ts',
  'main.py',
];
const IGNORED_DIR_NAMES = new Set([
  '.git',
  '.agent',
  '.kodax',
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

export type RepoAreaKind = 'package' | 'directory' | 'docs' | 'tests' | 'scripts' | 'root';
export type ChangedFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface RepoAreaOverview {
  id: string;
  label: string;
  kind: RepoAreaKind;
  root: string;
  fileCount: number;
  manifests: string[];
  sampleFiles: string[];
}

export interface RepoOverview {
  schemaVersion: number;
  workspaceRoot: string;
  source: 'git' | 'filesystem';
  generatedAt: string;
  truncated: boolean;
  git?: {
    branch?: string;
    head?: string;
    hasUncommittedChanges?: boolean;
  };
  fileStats: {
    totalFiles: number;
    sourceFiles: number;
    docFiles: number;
    testFiles: number;
    configFiles: number;
  };
  manifests: string[];
  keyDocs: string[];
  entryHints: string[];
  areas: RepoAreaOverview[];
}

export interface RepoOverviewInventory {
  schemaVersion: number;
  workspaceRoot: string;
  overviewGeneratedAt: string;
  source: 'git' | 'filesystem';
  allFiles: string[];
  sourceFiles: string[];
}

export interface RepoOverviewSnapshot {
  workspaceRoot: string;
  source: 'git' | 'filesystem';
  overview: RepoOverview;
  inventory: RepoOverviewInventory | null;
  dirtyPaths?: string[];
  /** @internal Live porcelain candidates captured alongside the Git summary so changed_scope avoids a second git status spawn. */
  gitStatusCandidates?: readonly ParsedPorcelainCandidate[];
}

interface ParsedPorcelainCandidate {
  readonly status: string;
  readonly path: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
}

interface GitWorkspaceState {
  readonly git: GitSummary;
  readonly dirtyPaths: string[];
  readonly candidates: readonly ParsedPorcelainCandidate[];
}

export interface ChangedScopeAreaSummary {
  areaId: string;
  label: string;
  root: string;
  kind: RepoAreaKind;
  fileCount: number;
  files: string[];
}

export interface ChangedFileEntry {
  path: string;
  status: ChangedFileStatus;
  category: 'source' | 'docs' | 'tests' | 'config' | 'other';
  areaId: string;
}

export interface ChangedScopeReport {
  schemaVersion: number;
  workspaceRoot: string;
  analyzedAt: string;
  scope: 'unstaged' | 'staged' | 'all' | 'compare';
  baseRef?: string;
  overviewGeneratedAt?: string;
  totalChangedFiles: number;
  changedLineCount: number;
  addedLineCount: number;
  deletedLineCount: number;
  categories: Record<'source' | 'docs' | 'tests' | 'config' | 'other', number>;
  areasTouched: ChangedScopeAreaSummary[];
  files: ChangedFileEntry[];
  riskHints: string[];
}

interface GitSummary {
  branch?: string;
  head?: string;
  hasUncommittedChanges?: boolean;
}

interface ChangedFileCandidate {
  path: string;
  status: ChangedFileStatus;
}

interface ChangedLineStats {
  changedLineCount: number;
  addedLineCount: number;
  deletedLineCount: number;
}

interface RepoOverviewManifest {
  schemaVersion: number;
  generatedAt: string;
  workspaceRoot: string;
  git: GitSummary | null;
  snapshotKind: 'clean' | 'dirty';
  head?: string;
  branch?: string;
  dirtyPathsFingerprint?: string;
  dirtySemanticFingerprint?: string;
}

interface DirtyOverviewIdentity {
  dirtyPaths: string[];
  dirtyPathsFingerprint: string;
  dirtySemanticFingerprint: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isRepoAreaOverview(value: unknown): value is RepoAreaOverview {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.label === 'string'
    && typeof value.kind === 'string'
    && typeof value.root === 'string'
    && typeof value.fileCount === 'number'
    && Array.isArray(value.manifests)
    && Array.isArray(value.sampleFiles);
}

function isRepoOverviewPayload(value: unknown): value is RepoOverview {
  return isRecord(value)
    && typeof value.schemaVersion === 'number'
    && typeof value.workspaceRoot === 'string'
    && (value.source === 'git' || value.source === 'filesystem')
    && typeof value.generatedAt === 'string'
    && typeof value.truncated === 'boolean'
    && isRecord(value.fileStats)
    && typeof value.fileStats.totalFiles === 'number'
    && typeof value.fileStats.sourceFiles === 'number'
    && typeof value.fileStats.docFiles === 'number'
    && typeof value.fileStats.testFiles === 'number'
    && typeof value.fileStats.configFiles === 'number'
    && Array.isArray(value.manifests)
    && Array.isArray(value.keyDocs)
    && Array.isArray(value.entryHints)
    && Array.isArray(value.areas)
    && value.areas.every((area) => isRepoAreaOverview(area));
}

function isRepoOverviewInventoryPayload(value: unknown): value is RepoOverviewInventory {
  return isRecord(value)
    && typeof value.schemaVersion === 'number'
    && typeof value.workspaceRoot === 'string'
    && typeof value.overviewGeneratedAt === 'string'
    && (value.source === 'git' || value.source === 'filesystem')
    && Array.isArray(value.allFiles)
    && value.allFiles.every((filePath) => typeof filePath === 'string')
    && Array.isArray(value.sourceFiles)
    && value.sourceFiles.every((filePath) => typeof filePath === 'string');
}

function isGitSummaryPayload(value: unknown): value is GitSummary {
  return isRecord(value)
    && (value.branch === undefined || typeof value.branch === 'string')
    && (value.head === undefined || typeof value.head === 'string')
    && (value.hasUncommittedChanges === undefined || typeof value.hasUncommittedChanges === 'boolean');
}

function isRepoOverviewManifestPayload(value: unknown): value is RepoOverviewManifest {
  return isRecord(value)
    && typeof value.schemaVersion === 'number'
    && typeof value.generatedAt === 'string'
    && typeof value.workspaceRoot === 'string'
    && (value.git === null || isGitSummaryPayload(value.git))
    && (value.snapshotKind === 'clean' || value.snapshotKind === 'dirty')
    && (value.head === undefined || typeof value.head === 'string')
    && (value.branch === undefined || typeof value.branch === 'string')
    && (value.dirtyPathsFingerprint === undefined || typeof value.dirtyPathsFingerprint === 'string')
    && (value.dirtySemanticFingerprint === undefined || typeof value.dirtySemanticFingerprint === 'string');
}

async function runGit(args: string[], cwd: string): Promise<string> {
  await assertNoGitInstallPrompt({ cwd });
  const result = await execFileAsync('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.stdout.toString();
}

async function exists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function ensureStorageDir(workspaceRoot: string): Promise<string> {
  const storageRoot = resolveRepoIntelligencePath(workspaceRoot);
  await ensureRepoIntelligenceStorageDir(storageRoot);
  return storageRoot;
}

function normalizeRelativePath(filePath: string): string {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function computePathFingerprint(filePaths: Iterable<string>): string {
  const hash = createHash('sha256');
  for (const filePath of Array.from(filePaths, (entry) => normalizeRelativePath(entry)).sort((left, right) => left.localeCompare(right))) {
    hash.update(filePath);
    hash.update('|');
  }
  return hash.digest('hex');
}

function isAreaLabelSensitiveManifestPath(filePath: string): boolean {
  return AREA_LABEL_MANIFEST_NAMES.has(path.posix.basename(normalizeRelativePath(filePath)));
}

function sameNormalizedPathList(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (normalizeRelativePath(left[index] ?? '') !== normalizeRelativePath(right[index] ?? '')) {
      return false;
    }
  }
  return true;
}

function resolveManagedStorageRelativePrefix(workspaceRoot?: string): string | undefined {
  if (!workspaceRoot) {
    return undefined;
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  const resolvedStorage = path.resolve(resolveRepoIntelligenceStorageRoot(resolvedRoot));
  const relative = path.relative(resolvedRoot, resolvedStorage);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return undefined;
  }
  const normalized = normalizeRelativePath(relative).replace(/\/+$/, '');
  return normalized.length > 0 ? normalized : undefined;
}

function isManagedMetadataPath(filePath: string, storageRelativePrefix?: string): boolean {
  const normalized = normalizeRelativePath(filePath);
  if (
    normalized === '.agent'
    || normalized === '.kodax'
    || MANAGED_METADATA_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return true;
  }
  if (!storageRelativePrefix) {
    return false;
  }
  const left = process.platform === 'win32' ? normalized.toLowerCase() : normalized;
  const right = process.platform === 'win32' ? storageRelativePrefix.toLowerCase() : storageRelativePrefix;
  return left === right || left.startsWith(`${right}/`);
}

function sameResolvedPath(left: string, right: string): boolean {
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

async function isDirectGitRootForTarget(targetPath: string, knownGitRoot: string): Promise<boolean> {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedRoot = path.resolve(knownGitRoot);
  if (!(await exists(path.join(resolvedRoot, '.git')))) {
    return false;
  }
  let current = resolvedTarget;
  while (true) {
    if (sameResolvedPath(current, resolvedRoot)) {
      return true;
    }
    if (await exists(path.join(current, '.git'))) {
      return false;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

async function resolveWorkspaceRoot(
  targetPath: string,
  knownGitRoot?: string,
): Promise<{ workspaceRoot: string; source: 'git' | 'filesystem' }> {
  try {
    if (!mayHaveGitWorktree(targetPath)) return { workspaceRoot: path.resolve(targetPath), source: 'filesystem' };
    if (knownGitRoot && await isDirectGitRootForTarget(targetPath, knownGitRoot)) {
      return { workspaceRoot: path.resolve(knownGitRoot), source: 'git' };
    }
    const root = (await runGit(['rev-parse', '--show-toplevel'], targetPath)).trim();
    if (root) {
      return { workspaceRoot: path.resolve(root), source: 'git' };
    }
  } catch {
    // Fall through to filesystem mode.
  }

  return { workspaceRoot: path.resolve(targetPath), source: 'filesystem' };
}

/** Lightweight Git workspace check without scanning files or writing overview artifacts. */
export async function isGitBackedWorkspace(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  targetPath?: string,
): Promise<boolean> {
  const targetDir = await resolveTargetDirectory(resolveWorkspaceTargetPath(targetPath, context));
  const { source } = await resolveWorkspaceRoot(targetDir, context.gitRoot);
  return source === 'git';
}

async function resolveTargetDirectory(targetPath: string): Promise<string> {
  try {
    const stat = await fs.stat(targetPath);
    return stat.isDirectory() ? targetPath : path.dirname(targetPath);
  } catch {
    return targetPath;
  }
}

async function listGitFiles(workspaceRoot: string): Promise<{ files: string[]; truncated: boolean }> {
  const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
  const tracked = (await runGit(['ls-files', '-z'], workspaceRoot)).split('\0').filter(Boolean);
  const untracked = (await runGit(['ls-files', '--others', '--exclude-standard', '-z'], workspaceRoot))
    .split('\0')
    .filter(Boolean);
  const files = Array.from(new Set([...tracked, ...untracked]
    .map(normalizeRelativePath)
    .filter((file) => !isManagedMetadataPath(file, managedStoragePrefix))));
  return {
    files: files.slice(0, MAX_TRACKED_FILES),
    truncated: files.length > MAX_TRACKED_FILES,
  };
}

async function walkFilesystemFiles(workspaceRoot: string): Promise<{ files: string[]; truncated: boolean }> {
  const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
  const files: string[] = [];
  let truncated = false;

  async function walk(currentDir: string): Promise<void> {
    if (files.length >= MAX_TRACKED_FILES) {
      truncated = true;
      return;
    }

    const entries = await fs.opendir(currentDir);
    for await (const entry of entries) {
      if (files.length >= MAX_TRACKED_FILES) {
        truncated = true;
        return;
      }

      if (entry.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name)) {
          continue;
        }
        const childRelative = normalizeRelativePath(path.relative(workspaceRoot, path.join(currentDir, entry.name)));
        if (isManagedMetadataPath(childRelative, managedStoragePrefix)) {
          continue;
        }
        await walk(path.join(currentDir, entry.name));
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const relativePath = normalizeRelativePath(path.relative(workspaceRoot, path.join(currentDir, entry.name)));
      if (!isManagedMetadataPath(relativePath, managedStoragePrefix)) {
        files.push(relativePath);
      }
    }
  }

  await walk(workspaceRoot);
  return { files, truncated };
}

function isTestFile(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath).toLowerCase();
  const parts = normalized.split('/');
  if (parts.some((segment) => TEST_SEGMENTS.has(segment))) {
    return true;
  }
  return /\.(test|spec)\.[^.]+$/.test(normalized);
}

/** Pure path classifier shared by changed-scope and captured review packets. */
export function classifyFileCategory(relativePath: string): 'source' | 'docs' | 'tests' | 'config' | 'other' {
  const normalized = normalizeRelativePath(relativePath);
  const ext = path.extname(normalized).toLowerCase();
  const base = path.posix.basename(normalized);

  if (CONFIG_FILE_NAMES.has(base)) {
    return 'config';
  }
  if (normalized.startsWith('docs/') || KEY_DOC_NAMES.has(normalized) || DOC_EXTENSIONS.has(ext)) {
    return 'docs';
  }
  if (isTestFile(normalized)) {
    return 'tests';
  }
  if (SOURCE_EXTENSIONS.has(ext)) {
    return 'source';
  }
  return 'other';
}

async function readAreaLabel(workspaceRoot: string, areaRoot: string): Promise<string> {
  if (areaRoot === '.') {
    return 'Workspace Root';
  }

  const packageJsonPath = path.join(workspaceRoot, areaRoot, 'package.json');
  const pyprojectPath = path.join(workspaceRoot, areaRoot, 'pyproject.toml');
  const cargoTomlPath = path.join(workspaceRoot, areaRoot, 'Cargo.toml');

  if (await exists(packageJsonPath)) {
    try {
      const content = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as { name?: string };
      if (content.name?.trim()) {
        return content.name.trim();
      }
    } catch {
      // Fall back to directory name.
    }
  }

  for (const candidate of [pyprojectPath, cargoTomlPath]) {
    if (!(await exists(candidate))) {
      continue;
    }

    try {
      const content = await fs.readFile(candidate, 'utf8');
      const match = content.match(/^\s*name\s*=\s*["']([^"']+)["']/m);
      if (match?.[1]) {
        return match[1];
      }
    } catch {
      // Fall back to directory name.
    }
  }

  return path.posix.basename(areaRoot);
}

async function buildAreas(workspaceRoot: string, files: string[]): Promise<RepoAreaOverview[]> {
  const roots = new Map<string, RepoAreaKind>();

  for (const file of files) {
    const normalized = normalizeRelativePath(file);
    const parts = normalized.split('/');

    if (parts.length === 1) {
      roots.set('.', 'root');
      continue;
    }

    if (PACKAGE_CONTAINERS.has(parts[0] ?? '') && parts[1]) {
      roots.set(`${parts[0]}/${parts[1]}`, 'package');
      continue;
    }

    const specialKind = SPECIAL_AREA_KINDS.get(parts[0] ?? '');
    if (specialKind) {
      roots.set(parts[0]!, specialKind);
    }
  }

  if (roots.size === 0) {
    roots.set('.', 'root');
  }

  const areas: RepoAreaOverview[] = [];
  for (const [root, kind] of Array.from(roots.entries()).sort((left, right) => left[0].localeCompare(right[0]))) {
    const rootPrefix = root === '.' ? '' : `${root}/`;
    const areaFiles = files
      .filter((file) => root === '.' ? !file.includes('/') : file === root || file.startsWith(rootPrefix))
      .sort((left, right) => left.localeCompare(right));
    const manifests = areaFiles.filter((file) => {
      const relativeToArea = root === '.' ? file : file.slice(rootPrefix.length);
      return !relativeToArea.includes('/') && CONFIG_FILE_NAMES.has(path.posix.basename(file));
    });

    areas.push({
      id: root,
      label: await readAreaLabel(workspaceRoot, root),
      kind,
      root,
      fileCount: areaFiles.length,
      manifests: manifests.slice(0, MAX_SAMPLE_FILES),
      sampleFiles: areaFiles.slice(0, MAX_SAMPLE_FILES),
    });
  }

  return areas.sort((left, right) => {
    if (right.fileCount !== left.fileCount) {
      return right.fileCount - left.fileCount;
    }
    return left.root.localeCompare(right.root);
  });
}

function findNthSpace(value: string, count: number): number {
  let seen = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] === ' ') {
      seen += 1;
      if (seen === count) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * Capture branch, HEAD, dirty paths, and porcelain change candidates in a
 * single `git status --porcelain=v2 --branch -z --untracked-files=all` call.
 */
async function inspectGitWorkspaceState(workspaceRoot: string): Promise<GitWorkspaceState | undefined> {
  try {
    const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
    const output = await runGit(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], workspaceRoot);
    const chunks = output.split('\0');
    let branch: string | undefined;
    let head: string | undefined;
    let hasUncommittedChanges = false;
    const dirtyPaths = new Set<string>();
    const candidates: ParsedPorcelainCandidate[] = [];

    for (let index = 0; index < chunks.length; index += 1) {
      const chunk = chunks[index];
      if (!chunk) {
        continue;
      }
      if (chunk.startsWith('# branch.oid ')) {
        const rawOid = chunk.slice('# branch.oid '.length).trim();
        if (rawOid && rawOid !== '(initial)') {
          head = rawOid;
        }
        continue;
      }
      if (chunk.startsWith('# branch.head ')) {
        const rawHead = chunk.slice('# branch.head '.length).trim();
        if (rawHead && rawHead !== '(detached)') {
          branch = rawHead;
        }
        continue;
      }
      if (chunk.startsWith('# ') || chunk.startsWith('! ')) {
        continue;
      }
      if (chunk.startsWith('1 ')) {
        const xy = chunk.slice(2, 4);
        const pathStart = findNthSpace(chunk, 8);
        if (pathStart < 0) continue;
        const normalizedPath = normalizeRelativePath(chunk.slice(pathStart + 1));
        if (normalizedPath && !isManagedMetadataPath(normalizedPath, managedStoragePrefix)) {
          hasUncommittedChanges = true;
          dirtyPaths.add(normalizedPath);
          candidates.push({
            status: xy,
            path: normalizedPath,
            staged: xy[0] !== '.',
            unstaged: xy[1] !== '.',
          });
        }
        continue;
      }
      if (chunk.startsWith('2 ')) {
        const xy = chunk.slice(2, 4);
        const pathStart = findNthSpace(chunk, 9);
        const destPath = pathStart >= 0 ? normalizeRelativePath(chunk.slice(pathStart + 1)) : '';
        const origPath = normalizeRelativePath(chunks[index + 1] ?? '');
        index += 1;
        if (destPath && !isManagedMetadataPath(destPath, managedStoragePrefix)) {
          hasUncommittedChanges = true;
          dirtyPaths.add(destPath);
          candidates.push({
            status: xy,
            path: destPath,
            staged: xy[0] !== '.',
            unstaged: xy[1] !== '.',
          });
        }
        if (origPath && !isManagedMetadataPath(origPath, managedStoragePrefix)) {
          hasUncommittedChanges = true;
          dirtyPaths.add(origPath);
        }
        continue;
      }
      if (chunk.startsWith('u ')) {
        const xy = chunk.slice(2, 4);
        const pathStart = findNthSpace(chunk, 10);
        if (pathStart < 0) continue;
        const normalizedPath = normalizeRelativePath(chunk.slice(pathStart + 1));
        if (normalizedPath && !isManagedMetadataPath(normalizedPath, managedStoragePrefix)) {
          hasUncommittedChanges = true;
          dirtyPaths.add(normalizedPath);
          candidates.push({
            status: xy,
            path: normalizedPath,
            staged: true,
            unstaged: true,
          });
        }
        continue;
      }
      if (chunk.startsWith('? ')) {
        const normalizedPath = normalizeRelativePath(chunk.slice(2));
        if (normalizedPath && !isManagedMetadataPath(normalizedPath, managedStoragePrefix)) {
          hasUncommittedChanges = true;
          dirtyPaths.add(normalizedPath);
          candidates.push({
            status: '??',
            path: normalizedPath,
            staged: false,
            unstaged: true,
          });
        }
      }
    }

    return {
      git: {
        branch,
        head,
        hasUncommittedChanges,
      },
      dirtyPaths: Array.from(dirtyPaths).sort((left, right) => left.localeCompare(right)),
      candidates,
    };
  } catch (error) {
    // Callers treat an unknown Git state as changed, so no cached snapshot is reused.
    debugLogRepoIntelligence('Could not read the Git workspace state; treating the workspace as changed.', error);
    return undefined;
  }
}

export async function collectWorkspaceFilesForSource(
  workspaceRoot: string,
  source: 'git' | 'filesystem',
): Promise<{ files: string[]; truncated: boolean }> {
  if (source === 'git') {
    try {
      return await listGitFiles(workspaceRoot);
    } catch {
      return walkFilesystemFiles(workspaceRoot);
    }
  }

  return walkFilesystemFiles(workspaceRoot);
}

export async function readRepoOverviewInventory(
  workspaceRoot: string,
  overviewGeneratedAt?: string,
): Promise<RepoOverviewInventory | null> {
  const inventory = await readStoredRepoOverviewInventory(workspaceRoot, OVERVIEW_INVENTORY_FILE);
  if (!inventory) {
    return null;
  }
  if (inventory.schemaVersion !== SCHEMA_VERSION) {
    return null;
  }
  if (overviewGeneratedAt && inventory.overviewGeneratedAt !== overviewGeneratedAt) {
    return null;
  }
  return inventory;
}

export async function collectWorkspaceDirtyPaths(workspaceRoot: string): Promise<string[]> {
  const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
  const output = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], workspaceRoot);
  const chunks = output.split('\0');
  const dirtyPaths = new Set<string>();

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    if (!chunk || chunk.length < 4) {
      continue;
    }

    const status = chunk.slice(0, 2);
    const primaryPath = normalizeRelativePath(chunk.slice(3));
    if (primaryPath && !isManagedMetadataPath(primaryPath, managedStoragePrefix)) {
      dirtyPaths.add(primaryPath);
    }

    if (status.includes('R') || status.includes('C')) {
      const secondaryPath = normalizeRelativePath(chunks[index + 1] ?? '');
      if (secondaryPath && !isManagedMetadataPath(secondaryPath, managedStoragePrefix)) {
        dirtyPaths.add(secondaryPath);
      }
      index += 1;
    }
  }

  return Array.from(dirtyPaths).sort((left, right) => left.localeCompare(right));
}

async function readStoredRepoOverview(
  workspaceRoot: string,
  fileName: string,
): Promise<RepoOverview | null> {
  return safeReadJson<RepoOverview>(
    resolveRepoIntelligencePath(workspaceRoot, fileName),
    isRepoOverviewPayload,
  );
}

async function readStoredRepoOverviewInventory(
  workspaceRoot: string,
  fileName: string,
): Promise<RepoOverviewInventory | null> {
  return safeReadJson<RepoOverviewInventory>(
    resolveRepoIntelligencePath(workspaceRoot, fileName),
    isRepoOverviewInventoryPayload,
  );
}

async function readStoredRepoOverviewManifest(
  workspaceRoot: string,
): Promise<RepoOverviewManifest | null> {
  return safeReadJson<RepoOverviewManifest>(
    resolveRepoIntelligencePath(workspaceRoot, MANIFEST_FILE),
    isRepoOverviewManifestPayload,
  );
}

async function computeDirtySemanticFingerprint(
  workspaceRoot: string,
  dirtyPaths: string[],
): Promise<string> {
  const hash = createHash('sha256');
  hash.update(computePathFingerprint(dirtyPaths));

  for (const filePath of dirtyPaths) {
    const absolutePath = path.join(workspaceRoot, filePath);
    hash.update(filePath);
    hash.update(':');
    try {
      await fs.stat(absolutePath);
      hash.update('present:');
      if (isAreaLabelSensitiveManifestPath(filePath)) {
        const content = await fs.readFile(absolutePath, 'utf8');
        hash.update(createHash('sha256').update(content).digest('hex'));
      }
    } catch (error) {
      const code = isRecord(error) && typeof error.code === 'string' ? error.code : undefined;
      hash.update(code === 'ENOENT' ? 'missing' : 'unreadable');
    }
    hash.update('|');
  }

  return hash.digest('hex');
}

async function buildDirtyOverviewIdentity(
  workspaceRoot: string,
  dirtyPaths: string[],
): Promise<DirtyOverviewIdentity> {
  const normalizedPaths = dirtyPaths
    .map((filePath) => normalizeRelativePath(filePath))
    .sort((left, right) => left.localeCompare(right));

  return {
    dirtyPaths: normalizedPaths,
    dirtyPathsFingerprint: computePathFingerprint(normalizedPaths),
    dirtySemanticFingerprint: await computeDirtySemanticFingerprint(workspaceRoot, normalizedPaths),
  };
}

async function applyDirtyPathPatchToFiles(
  workspaceRoot: string,
  files: string[],
  dirtyPaths: string[],
): Promise<string[]> {
  const fileSet = new Set(files.map((filePath) => normalizeRelativePath(filePath)));
  for (const filePath of dirtyPaths) {
    const absolutePath = path.join(workspaceRoot, filePath);
    if (await exists(absolutePath)) {
      fileSet.add(filePath);
    } else {
      fileSet.delete(filePath);
    }
  }
  return Array.from(fileSet).sort((left, right) => left.localeCompare(right));
}

async function buildRepoOverviewArtifacts(
  workspaceRoot: string,
  source: 'git' | 'filesystem',
  files: string[],
  truncated: boolean,
  git?: GitSummary,
): Promise<{ overview: RepoOverview; inventory: RepoOverviewInventory }> {
  const normalizedFiles = files.map((filePath) => normalizeRelativePath(filePath));
  const overview: RepoOverview = {
    schemaVersion: SCHEMA_VERSION,
    workspaceRoot,
    source,
    generatedAt: new Date().toISOString(),
    truncated,
    git,
    fileStats: {
      totalFiles: normalizedFiles.length,
      sourceFiles: normalizedFiles.filter((file) => classifyFileCategory(file) === 'source').length,
      docFiles: normalizedFiles.filter((file) => classifyFileCategory(file) === 'docs').length,
      testFiles: normalizedFiles.filter((file) => classifyFileCategory(file) === 'tests').length,
      configFiles: normalizedFiles.filter((file) => classifyFileCategory(file) === 'config').length,
    },
    manifests: normalizedFiles.filter((file) => CONFIG_FILE_NAMES.has(path.posix.basename(file))).slice(0, 12),
    keyDocs: normalizedFiles
      .filter((file) => KEY_DOC_NAMES.has(file) || (/^README/i.test(path.posix.basename(file)) && DOC_EXTENSIONS.has(path.extname(file).toLowerCase())))
      .slice(0, 8),
    entryHints: normalizedFiles
      .filter((file) => ENTRY_HINT_BASENAMES.includes(path.posix.basename(file)))
      .slice(0, 8),
    areas: await buildAreas(workspaceRoot, normalizedFiles),
  };

  return {
    overview,
    inventory: {
      schemaVersion: SCHEMA_VERSION,
      workspaceRoot,
      overviewGeneratedAt: overview.generatedAt,
      source,
      allFiles: [...normalizedFiles].sort((left, right) => left.localeCompare(right)),
      sourceFiles: normalizedFiles
        .filter((filePath) => classifyFileCategory(filePath) === 'source')
        .sort((left, right) => left.localeCompare(right)),
    },
  };
}

async function writeRepoOverviewArtifacts(
  storageRoot: string,
  overview: RepoOverview,
  inventory: RepoOverviewInventory,
  options: { writeBaseline?: boolean; dirtyIdentity?: DirtyOverviewIdentity } = {},
): Promise<void> {
  const manifestPayload: RepoOverviewManifest = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: overview.generatedAt,
    workspaceRoot: overview.workspaceRoot,
    git: overview.git ?? null,
    snapshotKind: overview.source === 'git' && overview.git?.hasUncommittedChanges === true ? 'dirty' : 'clean',
    head: overview.git?.head,
    branch: overview.git?.branch,
    dirtyPathsFingerprint: options.dirtyIdentity?.dirtyPathsFingerprint,
    dirtySemanticFingerprint: options.dirtyIdentity?.dirtySemanticFingerprint,
  };
  await writeJsonFileAtomic(path.join(storageRoot, MANIFEST_FILE), manifestPayload);
  await writeJsonFileAtomic(path.join(storageRoot, OVERVIEW_FILE), overview);
  await writeJsonFileAtomic(path.join(storageRoot, OVERVIEW_INVENTORY_FILE), inventory);

  if (options.writeBaseline === true) {
    await writeJsonFileAtomic(path.join(storageRoot, OVERVIEW_BASELINE_FILE), overview);
    await writeJsonFileAtomic(path.join(storageRoot, OVERVIEW_BASELINE_INVENTORY_FILE), inventory);
  }
}

function canUseOverviewBaseline(
  baselineOverview: RepoOverview | null,
  baselineInventory: RepoOverviewInventory | null,
  liveGit: GitSummary | undefined,
): baselineOverview is RepoOverview {
  return Boolean(
    liveGit?.hasUncommittedChanges === true
      && baselineOverview
      && baselineInventory
      && baselineOverview.schemaVersion === SCHEMA_VERSION
      && baselineInventory.schemaVersion === SCHEMA_VERSION
      && baselineOverview.source === 'git'
      && baselineInventory.source === 'git'
      && baselineOverview.git?.hasUncommittedChanges !== true
      && baselineOverview.git?.head
      && baselineOverview.git?.head === liveGit.head
      && baselineOverview.git?.branch === liveGit.branch
      && baselineInventory.workspaceRoot === baselineOverview.workspaceRoot
      && baselineInventory.overviewGeneratedAt === baselineOverview.generatedAt,
  );
}

function canDirectReuseDirtyOverview(
  cachedOverview: RepoOverview | null,
  cachedManifest: RepoOverviewManifest | null,
  liveGit: GitSummary | undefined,
  dirtyIdentity: DirtyOverviewIdentity,
): cachedOverview is RepoOverview {
  return Boolean(
    cachedOverview
      && cachedManifest
      && cachedOverview.schemaVersion === SCHEMA_VERSION
      && cachedManifest.schemaVersion === SCHEMA_VERSION
      && cachedOverview.source === 'git'
      && cachedOverview.generatedAt === cachedManifest.generatedAt
      && cachedOverview.workspaceRoot === cachedManifest.workspaceRoot
      && cachedManifest.snapshotKind === 'dirty'
      && liveGit?.hasUncommittedChanges === true
      && cachedManifest.head === liveGit.head
      && cachedManifest.branch === liveGit.branch
      && cachedManifest.dirtyPathsFingerprint === dirtyIdentity.dirtyPathsFingerprint
      && cachedManifest.dirtySemanticFingerprint === dirtyIdentity.dirtySemanticFingerprint,
  );
}

async function tryBuildDirtyRepoOverviewFromBaseline(
  workspaceRoot: string,
  liveGit: GitSummary,
  dirtyIdentity: DirtyOverviewIdentity,
): Promise<RepoOverview | null> {
  const baselineOverview = await readStoredRepoOverview(workspaceRoot, OVERVIEW_BASELINE_FILE);
  const baselineInventory = await readStoredRepoOverviewInventory(workspaceRoot, OVERVIEW_BASELINE_INVENTORY_FILE);
  if (!canUseOverviewBaseline(baselineOverview, baselineInventory, liveGit)) {
    return null;
  }
  const stableBaselineInventory = baselineInventory!;
  const { dirtyPaths } = dirtyIdentity;

  const baselineFileSet = new Set(stableBaselineInventory.allFiles);
  if (baselineOverview.truncated) {
    for (const filePath of dirtyPaths) {
      const absolutePath = path.join(workspaceRoot, filePath);
      if (!baselineFileSet.has(filePath) || await exists(absolutePath) === false) {
        return null;
      }
    }
  }

  const fileSet = new Set(baselineFileSet);
  for (const filePath of dirtyPaths) {
    const absolutePath = path.join(workspaceRoot, filePath);
    if (await exists(absolutePath)) {
      fileSet.add(filePath);
    } else {
      fileSet.delete(filePath);
    }
  }

  const patchedFiles = Array.from(fileSet).sort((left, right) => left.localeCompare(right));
  const truncated = baselineOverview.truncated || patchedFiles.length > MAX_TRACKED_FILES;
  const effectiveFiles = truncated ? patchedFiles.slice(0, MAX_TRACKED_FILES) : patchedFiles;
  const { overview, inventory } = await buildRepoOverviewArtifacts(
    workspaceRoot,
    'git',
    effectiveFiles,
    truncated,
    liveGit,
  );
  const storageRoot = await ensureStorageDir(workspaceRoot);
  await writeRepoOverviewArtifacts(storageRoot, overview, inventory, {
    dirtyIdentity,
  });
  return overview;
}

async function canDirectReuseFilesystemOverview(
  workspaceRoot: string,
  cachedOverview: RepoOverview | null,
  cachedInventory: RepoOverviewInventory | null,
  liveFiles: string[],
  liveTruncated: boolean,
): Promise<boolean> {
  if (
    !cachedOverview
    || !cachedInventory
    || cachedOverview.schemaVersion !== SCHEMA_VERSION
    || cachedOverview.source !== 'filesystem'
    || cachedInventory.schemaVersion !== SCHEMA_VERSION
    || cachedInventory.source !== 'filesystem'
    || cachedInventory.workspaceRoot !== workspaceRoot
    || cachedInventory.overviewGeneratedAt !== cachedOverview.generatedAt
    || cachedOverview.truncated !== liveTruncated
  ) {
    return false;
  }

  const normalizedLiveFiles = liveFiles
    .map((filePath) => normalizeRelativePath(filePath))
    .sort((left, right) => left.localeCompare(right));
  if (!sameNormalizedPathList(cachedInventory.allFiles, normalizedLiveFiles)) {
    return false;
  }

  for (const area of cachedOverview.areas) {
    if (await readAreaLabel(workspaceRoot, area.root) !== area.label) {
      return false;
    }
  }

  return true;
}

async function buildRepoOverviewSnapshotForWorkspace(
  workspaceRoot: string,
  source: 'git' | 'filesystem',
  git: GitSummary | undefined,
  dirtyIdentity?: DirtyOverviewIdentity,
  collected?: { files: string[]; truncated: boolean },
): Promise<RepoOverviewSnapshot> {
  const { files, truncated } = collected ?? await collectWorkspaceFilesForSource(workspaceRoot, source);
  const patchedFiles = source === 'git' && dirtyIdentity?.dirtyPaths.length
    ? await applyDirtyPathPatchToFiles(workspaceRoot, files, dirtyIdentity.dirtyPaths)
    : files.map((filePath) => normalizeRelativePath(filePath));
  const effectiveTruncated = truncated || patchedFiles.length > MAX_TRACKED_FILES;
  const effectiveFiles = effectiveTruncated ? patchedFiles.slice(0, MAX_TRACKED_FILES) : patchedFiles;
  const storageRoot = await ensureStorageDir(workspaceRoot);
  const { overview, inventory } = await buildRepoOverviewArtifacts(
    workspaceRoot,
    source,
    effectiveFiles,
    effectiveTruncated,
    git,
  );
  await writeRepoOverviewArtifacts(storageRoot, overview, inventory, {
    writeBaseline: source === 'git' && git?.hasUncommittedChanges === false,
    dirtyIdentity,
  });

  return {
    workspaceRoot,
    source,
    overview,
    inventory,
    dirtyPaths: dirtyIdentity?.dirtyPaths,
  };
}

const inFlightRepoOverviewSnapshots = new Map<string, Promise<RepoOverviewSnapshot>>();

interface AutoFilesystemOverviewCacheEntry {
  readonly snapshot: RepoOverviewSnapshot;
  readonly rootMtimeNs: bigint;
  readonly expiresAt: number;
}

const MAX_AUTO_FILESYSTEM_OVERVIEW_CACHE = 32;
const autoFilesystemOverviewCache = new Map<string, AutoFilesystemOverviewCacheEntry>();

function normalizeWorkspaceCacheKey(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Invalidate the opt-in auto-context filesystem overview cache (for example,
 * right after a mutating tool or shell command runs in the workspace).
 */
export function invalidateAutoFilesystemOverviewCache(workspaceRoot?: string): void {
  if (workspaceRoot === undefined) {
    autoFilesystemOverviewCache.clear();
    return;
  }
  const normalized = normalizeWorkspaceCacheKey(workspaceRoot);
  for (const key of autoFilesystemOverviewCache.keys()) {
    if (
      key === normalized
      || key.startsWith(`${normalized}${path.sep}`)
      || normalized.startsWith(`${key}${path.sep}`)
    ) {
      autoFilesystemOverviewCache.delete(key);
    }
  }
}

async function readAutoFilesystemOverviewCache(
  workspaceRoot: string,
  now: number,
): Promise<RepoOverviewSnapshot | undefined> {
  const key = normalizeWorkspaceCacheKey(workspaceRoot);
  const entry = autoFilesystemOverviewCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    autoFilesystemOverviewCache.delete(key);
    return undefined;
  }
  try {
    const stats = await fs.stat(workspaceRoot, { bigint: true });
    if (stats.mtimeNs === entry.rootMtimeNs) {
      return entry.snapshot;
    }
  } catch {
    // Workspace disappeared or became unreadable — drop cache.
  }
  autoFilesystemOverviewCache.delete(key);
  return undefined;
}

async function recordAutoFilesystemOverviewCache(
  snapshot: RepoOverviewSnapshot,
  ttlMs: number,
): Promise<void> {
  if (snapshot.source !== 'filesystem' || ttlMs <= 0) return;
  try {
    const stats = await fs.stat(snapshot.workspaceRoot, { bigint: true });
    const key = normalizeWorkspaceCacheKey(snapshot.workspaceRoot);
    autoFilesystemOverviewCache.delete(key);
    autoFilesystemOverviewCache.set(key, {
      snapshot,
      rootMtimeNs: stats.mtimeNs,
      expiresAt: Date.now() + ttlMs,
    });
    if (autoFilesystemOverviewCache.size > MAX_AUTO_FILESYSTEM_OVERVIEW_CACHE) {
      const oldest = autoFilesystemOverviewCache.keys().next().value;
      if (oldest !== undefined) autoFilesystemOverviewCache.delete(oldest);
    }
  } catch {
    // Best-effort cache population only.
  }
}

async function resolveRepoOverviewSnapshotUncached(
  workspaceRoot: string,
  source: 'git' | 'filesystem',
  refresh: boolean,
): Promise<RepoOverviewSnapshot> {
  const cached = await readStoredRepoOverview(workspaceRoot, OVERVIEW_FILE);
  const cachedManifest = await readStoredRepoOverviewManifest(workspaceRoot);
  const gitState = source === 'git' ? await inspectGitWorkspaceState(workspaceRoot) : undefined;
  const liveGit: GitSummary | undefined = gitState?.git;
  let dirtyIdentity: DirtyOverviewIdentity | undefined;

  if (!refresh) {
    if (source !== 'git') {
      const cachedInventory = cached?.schemaVersion === SCHEMA_VERSION
        ? await readRepoOverviewInventory(workspaceRoot, cached.generatedAt)
        : null;
      const filesystemFiles = await collectWorkspaceFilesForSource(workspaceRoot, source);
      if (await canDirectReuseFilesystemOverview(
        workspaceRoot,
        cached,
        cachedInventory,
        filesystemFiles.files,
        filesystemFiles.truncated,
      )) {
        return {
          workspaceRoot,
          source,
          overview: cached!,
          inventory: cachedInventory,
        };
      }

      return buildRepoOverviewSnapshotForWorkspace(
        workspaceRoot,
        source,
        liveGit,
        undefined,
        filesystemFiles,
      );
    }

    const gitMatches = source === 'git'
      && (
        cached?.schemaVersion === SCHEMA_VERSION
        && cached.source === 'git'
        && liveGit?.hasUncommittedChanges === false
        && cached.git?.head === liveGit?.head
        && cached.git?.branch === liveGit?.branch
        && cached.git?.hasUncommittedChanges === liveGit?.hasUncommittedChanges
      );
    if (gitMatches && cached) {
      return {
        workspaceRoot,
        source,
        overview: cached,
        inventory: await readRepoOverviewInventory(workspaceRoot, cached.generatedAt),
        ...(gitState ? { gitStatusCandidates: gitState.candidates } : {}),
      };
    }

    if (source === 'git' && liveGit?.hasUncommittedChanges === true) {
      const dirtyPaths = gitState?.dirtyPaths ?? await collectWorkspaceDirtyPaths(workspaceRoot).catch((error) => {
        debugLogRepoIntelligence('Could not collect dirty workspace paths for repo overview.', error);
        return null;
      });
      if (dirtyPaths) {
        dirtyIdentity = await buildDirtyOverviewIdentity(workspaceRoot, dirtyPaths);
        if (canDirectReuseDirtyOverview(cached, cachedManifest, liveGit, dirtyIdentity)) {
          return {
            workspaceRoot,
            source,
            overview: cached,
            inventory: await readRepoOverviewInventory(workspaceRoot, cached.generatedAt),
            dirtyPaths: dirtyIdentity.dirtyPaths,
            ...(gitState ? { gitStatusCandidates: gitState.candidates } : {}),
          };
        }

        const dirtyOverview = await tryBuildDirtyRepoOverviewFromBaseline(workspaceRoot, liveGit, dirtyIdentity);
        if (dirtyOverview) {
          return {
            workspaceRoot,
            source,
            overview: dirtyOverview,
            inventory: await readRepoOverviewInventory(workspaceRoot, dirtyOverview.generatedAt),
            dirtyPaths: dirtyIdentity.dirtyPaths,
            ...(gitState ? { gitStatusCandidates: gitState.candidates } : {}),
          };
        }
      }
    }

    const built = await buildRepoOverviewSnapshotForWorkspace(
      workspaceRoot,
      source,
      liveGit,
      dirtyIdentity,
    );
    return gitState ? { ...built, gitStatusCandidates: gitState.candidates } : built;
  }

  if (source === 'git' && liveGit?.hasUncommittedChanges === true) {
    const dirtyPaths = gitState?.dirtyPaths ?? await collectWorkspaceDirtyPaths(workspaceRoot).catch((error) => {
      debugLogRepoIntelligence('Could not collect dirty workspace paths for refreshed repo overview.', error);
      return null;
    });
    if (dirtyPaths) {
      dirtyIdentity = await buildDirtyOverviewIdentity(workspaceRoot, dirtyPaths);
    }
  }

  const built = await buildRepoOverviewSnapshotForWorkspace(
    workspaceRoot,
    source,
    liveGit,
    dirtyIdentity,
  );
  return gitState ? { ...built, gitStatusCandidates: gitState.candidates } : built;
}

export async function resolveRepoOverviewSnapshot(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  options: { targetPath?: string; refresh?: boolean } = {},
): Promise<RepoOverviewSnapshot> {
  const targetDir = await resolveTargetDirectory(resolveWorkspaceTargetPath(options.targetPath, context));
  const { workspaceRoot, source } = await resolveWorkspaceRoot(targetDir, context.gitRoot);
  const refresh = options.refresh === true;
  const key = `${process.platform === 'win32' ? workspaceRoot.toLowerCase() : workspaceRoot}\0${source}\0${refresh ? '1' : '0'}`;
  const existing = inFlightRepoOverviewSnapshots.get(key);
  if (existing) {
    return existing;
  }
  const promise = resolveRepoOverviewSnapshotUncached(workspaceRoot, source, refresh).finally(() => {
    if (inFlightRepoOverviewSnapshots.get(key) === promise) {
      inFlightRepoOverviewSnapshots.delete(key);
    }
  });
  inFlightRepoOverviewSnapshots.set(key, promise);
  return promise;
}

export async function buildRepoOverview(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  targetPath?: string,
): Promise<RepoOverview> {
  const snapshot = await resolveRepoOverviewSnapshot(context, {
    targetPath,
    refresh: true,
  });
  return snapshot.overview;
}

export async function getRepoOverview(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  options: { targetPath?: string; refresh?: boolean } = {},
): Promise<RepoOverview> {
  const snapshot = await resolveRepoOverviewSnapshot(context, options);
  return snapshot.overview;
}

function formatList(label: string, items: string[]): string[] {
  if (items.length === 0) {
    return [];
  }
  return [`${label}: ${items.join(' | ')}`];
}

export function renderRepoOverview(overview: RepoOverview): string {
  const lines: string[] = [
    `Repository overview for ${path.basename(overview.workspaceRoot)}`,
    `Root: ${overview.workspaceRoot}`,
  ];

  if (overview.git?.branch || overview.git?.head) {
    lines.push(`Git: branch=${overview.git.branch ?? 'unknown'} head=${overview.git.head?.slice(0, 12) ?? 'unknown'} dirty=${overview.git.hasUncommittedChanges ? 'yes' : 'no'}`);
  }

  lines.push(
    `Files: ${overview.fileStats.totalFiles} total | ${overview.fileStats.sourceFiles} source | ${overview.fileStats.docFiles} docs | ${overview.fileStats.testFiles} tests | ${overview.fileStats.configFiles} config`,
  );
  if (overview.truncated) {
    lines.push(`[Overview truncated after ${MAX_TRACKED_FILES} files. Refresh in a narrower workspace if you need higher fidelity.]`);
  }

  lines.push(...formatList('Key manifests', overview.manifests.slice(0, 6)));
  lines.push(...formatList('Key docs', overview.keyDocs.slice(0, 6)));
  lines.push(...formatList('Entry hints', overview.entryHints.slice(0, 6)));

  lines.push('Areas:');
  const areas = overview.areas.slice(0, MAX_OUTPUT_AREAS);
  for (const area of areas) {
    const manifestSuffix = area.manifests.length > 0 ? ` | manifests: ${area.manifests.join(', ')}` : '';
    const sampleSuffix = area.sampleFiles.length > 0 ? ` | sample: ${area.sampleFiles.join(', ')}` : '';
    lines.push(`- ${area.root} [${area.kind}] ${area.label}: ${area.fileCount} files${manifestSuffix}${sampleSuffix}`);
  }
  if (overview.areas.length > areas.length) {
    lines.push(`- ... ${overview.areas.length - areas.length} more areas`);
  }

  return lines.join('\n');
}

export async function buildRepoIntelligenceContext(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  options: {
    targetPath?: string;
    includeRepoOverview?: boolean;
    includeChangedScope?: boolean;
    refreshOverview?: boolean;
    changedScope?: 'unstaged' | 'staged' | 'all' | 'compare';
    baseRef?: string;
    precomputedSnapshot?: RepoOverviewSnapshot;
    precomputedChangedScope?: ChangedScopeReport;
    /** Opt-in TTL for non-Git auto-context reuse, validated against root mtime and invalidated on tool mutations. */
    filesystemReuseTtlMs?: number;
  } = {},
): Promise<string> {
  const sections: string[] = [];
  const includeRepoOverview = options.includeRepoOverview !== false;
  const includeChangedScope = options.includeChangedScope === true;
  if (!includeRepoOverview && !includeChangedScope) {
    return '';
  }
  const canReusePrecomputedSnapshot = options.precomputedSnapshot !== undefined && options.refreshOverview !== true;
  if (!includeRepoOverview && includeChangedScope && !canReusePrecomputedSnapshot && !(await isGitBackedWorkspace(context, options.targetPath))) {
    return '';
  }
  let snapshot: RepoOverviewSnapshot;
  if (canReusePrecomputedSnapshot) {
    snapshot = options.precomputedSnapshot!;
  } else if (options.refreshOverview !== true && options.filesystemReuseTtlMs !== undefined && options.filesystemReuseTtlMs > 0) {
    const targetDir = await resolveTargetDirectory(resolveWorkspaceTargetPath(options.targetPath, context));
    const { workspaceRoot, source } = await resolveWorkspaceRoot(targetDir, context.gitRoot);
    const cachedFilesystem = source === 'filesystem'
      ? await readAutoFilesystemOverviewCache(workspaceRoot, Date.now())
      : undefined;
    if (cachedFilesystem) {
      snapshot = cachedFilesystem;
    } else {
      snapshot = await resolveRepoOverviewSnapshot(context, {
        targetPath: options.targetPath,
        refresh: options.refreshOverview,
      });
      if (snapshot.source === 'filesystem') {
        await recordAutoFilesystemOverviewCache(snapshot, options.filesystemReuseTtlMs);
      }
    }
  } else {
    snapshot = await resolveRepoOverviewSnapshot(context, {
      targetPath: options.targetPath,
      refresh: options.refreshOverview,
    });
  }

  if (includeRepoOverview && snapshot) {
    sections.push(['## Repository Intelligence', renderRepoOverview(snapshot.overview)].join('\n'));
  }

  if (includeChangedScope && snapshot) {
    try {
      const requestedScope = options.changedScope ?? 'all';
      const canReuseChangedScope = options.precomputedChangedScope !== undefined
        && options.refreshOverview !== true
        && options.precomputedChangedScope.scope === requestedScope
        && options.precomputedChangedScope.baseRef === options.baseRef;
      const report = canReuseChangedScope
        ? options.precomputedChangedScope!
        : await analyzeChangedScopeFromSnapshot(snapshot, {
            scope: requestedScope,
            baseRef: options.baseRef,
          });
      // Both sections use this snapshot; standalone scope still needs its identity.
      sections.push(['## Repository Change Scope', renderChangedScopeContent(report, !includeRepoOverview)].join('\n'));
    } catch {
      // Non-git workspaces can still benefit from repo_overview without failing prompt construction.
    }
  }

  return sections.join('\n\n');
}

function resolveChangedStatus(rawStatus: string): ChangedFileStatus {
  if (rawStatus.includes('R')) {
    return 'renamed';
  }
  if (rawStatus.includes('D')) {
    return 'deleted';
  }
  if (rawStatus.includes('A')) {
    return 'added';
  }
  if (rawStatus === '??') {
    return 'untracked';
  }
  return 'modified';
}

function parsePorcelainEntry(entry: string): { status: string; path: string; staged: boolean; unstaged: boolean } | null {
  if (entry.length < 4) {
    return null;
  }

  const status = entry.slice(0, 2);
  // NUL-delimited porcelain supplies the destination verbatim, without Git quoting.
  const normalizedPath = normalizeRelativePath(entry.slice(3));
  const staged = status[0] !== ' ' && status[0] !== '?';
  const unstaged = status[1] !== ' ' && status[1] !== '?';

  return {
    status,
    path: normalizedPath,
    staged,
    unstaged: unstaged || status === '??',
  };
}

function includesCandidate(
  candidate: ReturnType<typeof parsePorcelainEntry>,
  scope: 'unstaged' | 'staged' | 'all',
): boolean {
  if (!candidate) {
    return false;
  }
  if (scope === 'staged') {
    return candidate.staged;
  }
  if (scope === 'unstaged') {
    return candidate.unstaged;
  }
  return candidate.staged || candidate.unstaged;
}

function findAreaForFile(filePath: string, areas: RepoAreaOverview[]): RepoAreaOverview {
  const normalized = normalizeRelativePath(filePath);
  const sorted = [...areas].sort((left, right) => right.root.length - left.root.length);
  for (const area of sorted) {
    if (area.root === '.') {
      continue;
    }
    if (normalized === area.root || normalized.startsWith(`${area.root}/`)) {
      return area;
    }
  }

  return areas.find((area) => area.root === '.') ?? {
    id: '.',
    label: 'Workspace Root',
    kind: 'root',
    root: '.',
    fileCount: 0,
    manifests: [],
    sampleFiles: [],
  };
}

function buildRiskHints(
  changedFiles: ChangedFileEntry[],
  areasTouched: ChangedScopeAreaSummary[],
): string[] {
  const hints: string[] = [];
  if (areasTouched.length > 1) {
    hints.push(`Cross-area change touches ${areasTouched.length} areas.`);
  }
  const configTouched = changedFiles.filter((file) => file.category === 'config').map((file) => file.path);
  if (configTouched.length > 0) {
    hints.push(`Config or manifest changes detected: ${configTouched.slice(0, 4).join(' | ')}.`);
  }
  const docOnly = changedFiles.length > 0 && changedFiles.every((file) => file.category === 'docs' || file.category === 'tests');
  if (docOnly) {
    hints.push('Changes are currently limited to docs/tests; implementation files are untouched.');
  }
  // A root CHANGELOG or README edit carries no repo-wide risk; as a bare mandate this hint
  // sent narrow reviews across the whole repository.
  if (changedFiles.some((file) => file.areaId === '.' && file.category !== 'docs' && file.category !== 'tests')) {
    hints.push('Workspace-root source or config changed; its effects can reach every package.');
  }
  return hints;
}

async function collectChangedFiles(
  workspaceRoot: string,
  scope: 'unstaged' | 'staged' | 'all' | 'compare',
  baseRef?: string,
): Promise<ChangedFileCandidate[]> {
  const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
  if (scope === 'compare') {
    const compareBase = baseRef?.trim() || 'HEAD~1';
    if (!compareBase || compareBase.startsWith('-') || /[\u0000-\u001f\s]/.test(compareBase)) {
      throw new Error(`Invalid base ref "${compareBase}".`);
    }
    try {
      await runGit(['rev-parse', '--verify', '--quiet', `${compareBase}^{commit}`], workspaceRoot);
    } catch (error) {
      debugLogRepoIntelligence(`Rejected compare base ref "${compareBase}".`, error);
      throw new Error(`Could not resolve base ref "${compareBase}".`);
    }
    const output = await runGit(['diff', '--name-status', '-z', `${compareBase}...HEAD`], workspaceRoot);
    const chunks = output.split('\0');
    const candidates: ChangedFileCandidate[] = [];
    for (let index = 0; index < chunks.length - 1;) {
      const status = chunks[index++];
      let candidatePath = chunks[index++];
      // Unlike status -z, diff -z lists a rename/copy source before its destination.
      if (status.startsWith('R') || status.startsWith('C')) candidatePath = chunks[index++];
      const normalizedPath = normalizeRelativePath(candidatePath);
      if (!isManagedMetadataPath(normalizedPath, managedStoragePrefix)) candidates.push({ path: normalizedPath, status: resolveChangedStatus(status) });
    }
    return candidates;
  }

  const output = await runGit(['status', '--porcelain=v1', '-z', '--untracked-files=all'], workspaceRoot);
  const chunks = output.split('\0');
  const deduped = new Map<string, ChangedFileCandidate>();
  for (let index = 0; index < chunks.length; index += 1) {
    const candidate = parsePorcelainEntry(chunks[index]);
    if (!candidate) continue;
    // status -z has destination first, followed by a separate source field.
    if (candidate.status.includes('R') || candidate.status.includes('C')) index += 1;
    if (!includesCandidate(candidate, scope) || isManagedMetadataPath(candidate.path, managedStoragePrefix)) {
      continue;
    }
    deduped.set(candidate.path, {
      path: candidate.path,
      status: resolveChangedStatus(candidate.status),
    });
  }

  return Array.from(deduped.values());
}

async function collectChangedLineStats(
  workspaceRoot: string,
  scope: 'unstaged' | 'staged' | 'all' | 'compare',
  baseRef?: string,
): Promise<ChangedLineStats> {
  const managedStoragePrefix = resolveManagedStorageRelativePrefix(workspaceRoot);
  let output = '';
  if (scope === 'compare') {
    const compareBase = baseRef?.trim() || 'HEAD~1';
    output = await runGit(['diff', '--numstat', `${compareBase}...HEAD`], workspaceRoot);
  } else if (scope === 'staged') {
    output = await runGit(['diff', '--cached', '--numstat'], workspaceRoot);
  } else if (scope === 'unstaged') {
    output = await runGit(['diff', '--numstat'], workspaceRoot);
  } else {
    output = await runGit(['diff', '--numstat', 'HEAD'], workspaceRoot);
  }

  let addedLineCount = 0;
  let deletedLineCount = 0;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = line.match(/^(\d+|-)\s+(\d+|-)\s+(.+)$/);
    if (!match) {
      continue;
    }
    const [, addedRaw, deletedRaw, filePathRaw] = match;
    const normalizedPath = normalizeRelativePath(filePathRaw.split(' -> ').pop() ?? filePathRaw);
    if (isManagedMetadataPath(normalizedPath, managedStoragePrefix)) {
      continue;
    }
    const added = addedRaw === '-' ? 0 : Number.parseInt(addedRaw, 10);
    const deleted = deletedRaw === '-' ? 0 : Number.parseInt(deletedRaw, 10);
    if (Number.isFinite(added)) {
      addedLineCount += added;
    }
    if (Number.isFinite(deleted)) {
      deletedLineCount += deleted;
    }
  }

  return {
    changedLineCount: addedLineCount + deletedLineCount,
    addedLineCount,
    deletedLineCount,
  };
}

export async function analyzeChangedScope(
  context: Pick<KodaXToolExecutionContext, 'executionCwd' | 'gitRoot'>,
  options: {
    targetPath?: string;
    scope?: 'unstaged' | 'staged' | 'all' | 'compare';
    baseRef?: string;
    refreshOverview?: boolean;
  } = {},
): Promise<ChangedScopeReport> {
  if (!(await isGitBackedWorkspace(context, options.targetPath))) {
    throw new Error('changed_scope requires a git-backed workspace.');
  }
  const snapshot = await resolveRepoOverviewSnapshot(context, {
    targetPath: options.targetPath,
    refresh: options.refreshOverview,
  });
  const report = await analyzeChangedScopeFromSnapshot(snapshot, options);
  recordChangedScopeSnapshot(report, snapshot);
  return report;
}

export async function analyzeChangedScopeFromSnapshot(
  snapshot: RepoOverviewSnapshot,
  options: {
    scope?: 'unstaged' | 'staged' | 'all' | 'compare';
    baseRef?: string;
  } = {},
): Promise<ChangedScopeReport> {
  const scope = options.scope ?? 'all';
  const overview = snapshot.overview;

  if (overview.source !== 'git') {
    throw new Error('changed_scope requires a git-backed workspace.');
  }

  const managedStoragePrefix = resolveManagedStorageRelativePrefix(overview.workspaceRoot);
  const changedCandidates: ChangedFileCandidate[] = scope !== 'compare' && snapshot.gitStatusCandidates !== undefined
    ? Array.from(
        snapshot.gitStatusCandidates
          .filter((candidate) => includesCandidate(candidate, scope) && !isManagedMetadataPath(candidate.path, managedStoragePrefix))
          .reduce((deduped, candidate) => {
            deduped.set(candidate.path, {
              path: candidate.path,
              status: resolveChangedStatus(candidate.status),
            });
            return deduped;
          }, new Map<string, ChangedFileCandidate>())
          .values(),
      )
    : await collectChangedFiles(overview.workspaceRoot, scope, options.baseRef);
  const needsLineStats = scope === 'compare' || changedCandidates.some((candidate) => candidate.status !== 'untracked');
  const changedLineStats = needsLineStats
    ? await collectChangedLineStats(overview.workspaceRoot, scope, options.baseRef)
        .catch((error) => {
          debugLogRepoIntelligence('Changed scope could not load line stats.', error);
          return {
            changedLineCount: 0,
            addedLineCount: 0,
            deletedLineCount: 0,
          } satisfies ChangedLineStats;
        })
    : {
        changedLineCount: 0,
        addedLineCount: 0,
        deletedLineCount: 0,
      } satisfies ChangedLineStats;
  const changedFiles: ChangedFileEntry[] = changedCandidates.map((candidate) => {
    const area = findAreaForFile(candidate.path, overview.areas);
    return {
      path: candidate.path,
      status: candidate.status,
      category: classifyFileCategory(candidate.path),
      areaId: area.id,
    };
  });

  const areasTouchedMap = new Map<string, ChangedScopeAreaSummary>();
  for (const file of changedFiles) {
    const area = findAreaForFile(file.path, overview.areas);
    const current = areasTouchedMap.get(area.id) ?? {
      areaId: area.id,
      label: area.label,
      root: area.root,
      kind: area.kind,
      fileCount: 0,
      files: [],
    };
    areasTouchedMap.set(area.id, {
      ...current,
      fileCount: current.fileCount + 1,
      files: current.files.length < MAX_SAMPLE_FILES
        ? [...current.files, file.path]
        : current.files,
    });
  }

  const categories: ChangedScopeReport['categories'] = {
    source: 0,
    docs: 0,
    tests: 0,
    config: 0,
    other: 0,
  };
  for (const file of changedFiles) {
    categories[file.category] += 1;
  }

  const report: ChangedScopeReport = {
    schemaVersion: SCHEMA_VERSION,
    workspaceRoot: overview.workspaceRoot,
    analyzedAt: new Date().toISOString(),
    scope,
    baseRef: scope === 'compare' ? (options.baseRef?.trim() || 'HEAD~1') : undefined,
    overviewGeneratedAt: overview.generatedAt,
    totalChangedFiles: changedFiles.length,
    changedLineCount: changedLineStats.changedLineCount,
    addedLineCount: changedLineStats.addedLineCount,
    deletedLineCount: changedLineStats.deletedLineCount,
    categories,
    areasTouched: Array.from(areasTouchedMap.values()).sort((left, right) => {
      if (right.fileCount !== left.fileCount) {
        return right.fileCount - left.fileCount;
      }
      return left.root.localeCompare(right.root);
    }),
    files: changedFiles,
    riskHints: buildRiskHints(changedFiles, Array.from(areasTouchedMap.values())),
  };

  return report;
}

function describeChangedScope(report: ChangedScopeReport): string {
  switch (report.scope) {
    case 'staged':
      return 'staged (index vs HEAD)';
    case 'unstaged':
      return 'unstaged (working tree vs index)';
    case 'compare':
      return `compare (${report.baseRef ?? 'HEAD~1'}...HEAD — committed range)`;
    case 'all':
    default:
      return 'all (uncommitted working tree vs HEAD — excludes committed history)';
  }
}

export function renderChangedScope(report: ChangedScopeReport, options: { fileOffset?: number } = {}): string {
  return renderChangedScopeContent(report, true, options.fileOffset ?? 0);
}

function renderChangedFiles(report: ChangedScopeReport, fileOffset: number): string[] {
  const total = report.files.length;
  const page = report.files.slice(fileOffset, fileOffset + MAX_OUTPUT_FILES);
  const lines = ['Changed files:'];
  if (fileOffset > 0) {
    lines.push(page.length > 0
      ? `Showing files ${fileOffset + 1}-${fileOffset + page.length} of ${total}`
      : `Showing no files: offset ${fileOffset} is past the last of ${total} files`);
  }
  for (const file of page) {
    lines.push(`- ${file.status} ${file.path} [${file.category}] -> ${file.areaId}`);
  }
  const nextOffset = fileOffset + page.length;
  if (page.length > 0 && nextOffset < total) {
    lines.push(`- ... ${total - nextOffset} more file(s); call changed_scope with offset=${nextOffset} to list them`);
  }
  return lines;
}

function renderChangedScopeContent(report: ChangedScopeReport, includeOverviewIdentity: boolean, fileOffset = 0): string {
  const lines: string[] = [
    `Changed scope for ${path.basename(report.workspaceRoot)}`,
    ...(includeOverviewIdentity ? [`Root: ${report.workspaceRoot}`] : []),
    `Scope: ${describeChangedScope(report)}`,
    `Changed files: ${report.totalChangedFiles}`,
    `Changed lines: ${report.changedLineCount} (+${report.addedLineCount} / -${report.deletedLineCount}; line counts cover tracked diffs only, untracked files excluded)`,
    `Categories: source=${report.categories.source} docs=${report.categories.docs} tests=${report.categories.tests} config=${report.categories.config} other=${report.categories.other}`,
  ];

  lines.push('Areas touched:');
  if (report.areasTouched.length === 0) {
    lines.push('- none');
  } else {
    for (const area of report.areasTouched.slice(0, MAX_OUTPUT_AREAS)) {
      const sampleSuffix = area.files.length > 0 ? ` | sample: ${area.files.join(', ')}` : '';
      lines.push(`- ${area.root} [${area.kind}] ${area.label}: ${area.fileCount} changed file(s)${sampleSuffix}`);
    }
    if (report.areasTouched.length > MAX_OUTPUT_AREAS) {
      lines.push(`- ... ${report.areasTouched.length - MAX_OUTPUT_AREAS} more areas`);
    }
  }

  if (report.riskHints.length > 0) {
    lines.push('Risk hints:');
    for (const hint of report.riskHints) {
      lines.push(`- ${hint}`);
    }
  }

  lines.push(...renderChangedFiles(report, fileOffset));

  return lines.join('\n');
}
function resolveRepoIntelligencePath(workspaceRoot: string, ...segments: string[]): string {
  return path.join(resolveRepoIntelligenceStorageRoot(workspaceRoot), ...segments);
}
