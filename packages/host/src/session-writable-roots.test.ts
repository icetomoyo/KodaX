import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  assertSessionRootsCompatible,
  MAX_READ_ONLY_ROOTS,
  MAX_WRITABLE_ROOTS,
  normalizeReadOnlyRoots,
  normalizeWritableRoots,
  usableReadOnlyRoots,
  usableSessionRoots,
  usableWritableRoots,
} from './session-writable-roots.js';

let root: string;
let agentHome: string;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'kodax-writable-roots-'));
  agentHome = path.join(root, 'agent-home');
  mkdirSync(agentHome);
  vi.stubEnv('KODAX_HOME', agentHome);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function dir(name: string): string {
  const created = path.join(root, name);
  mkdirSync(created, { recursive: true });
  return created;
}

it('keeps existing absolute directories once each', () => {
  const docs = dir('docs');
  const assets = dir('assets');
  expect(normalizeWritableRoots([docs, assets, docs])).toEqual([docs, assets]);
});

it.each([
  ['a relative path', (): string => 'docs', 'absolute'],
  ['a missing directory', (): string => path.join(root, 'missing'), 'existing directory'],
  ['a file', (): string => { const file = path.join(root, 'note.txt'); writeFileSync(file, 'x'); return file; }, 'existing directory'],
  ['the filesystem root', (): string => path.parse(root).root, 'protected'],
  ['the user home', (): string => os.homedir(), 'protected'],
  ['the KodaX home', (): string => agentHome, 'protected'],
  ['a directory holding the KodaX home', (): string => root, 'protected'],
] as const)('refuses %s as invalid params', (_name, candidate, message) => {
  const value = candidate();
  expect(() => normalizeWritableRoots([value])).toThrow(expect.objectContaining({
    code: 'invalid_params',
    message: expect.stringContaining(message),
  }));
});

function homeDir(relative: string): string {
  const created = path.join(agentHome, relative);
  mkdirSync(created, { recursive: true });
  return created;
}

it.each([
  'wikis/team-wiki',
  'wikis',
  'artifacts/report',
  'wikis/demo/wiki/runtime',
  'wikis/demo/wiki/integrations',
  'wikis/demo/wiki/processes',
  'wikis/demo/wiki/learned',
  'wikis/demo/wiki/sandbox-runtime',
  'wikis/demo/wiki/mcp-tokens',
  'wikis/demo/wiki/mcp-clients',
])('allows %s, a KodaX home directory the agent writes on its own', (relative) => {
  const open = homeDir(relative);
  expect(normalizeWritableRoots([open])).toEqual([open]);
  expect(usableWritableRoots([open])).toEqual([open]);
});

it.each([
  'runtime', 'runtime/daemon', 'processes', 'sandbox-runtime', 'learned',
  'extensions', 'extensions/tool', 'integrations', 'mcp-tokens', 'mcp-clients',
  'memory-scopes', 'notes', 'projects', 'projects/repo', 'projects/repo/memory', 'projects/repo/notes',
  'wikis/config.json', 'wikis/auth.json.md', 'wikis/credentials', 'wikis/.ssh', 'exec-policy.jsonc',
])('refuses %s in the KodaX home, which only KodaX or the user may change', (relative) => {
  const closed = homeDir(relative);
  expect(() => normalizeWritableRoots([closed])).toThrow(expect.objectContaining({
    code: 'invalid_params',
    message: expect.stringContaining('protected'),
  }));
  expect(usableWritableRoots([closed])).toEqual([]);
});

it('refuses more roots than the cap', () => {
  const roots = Array.from({ length: MAX_WRITABLE_ROOTS + 1 }, (_, index) => dir(`d${index}`));
  expect(() => normalizeWritableRoots(roots)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
});

it('refuses a value that is not a list of strings', () => {
  expect(() => normalizeWritableRoots('docs')).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  expect(() => normalizeWritableRoots([1])).toThrow(expect.objectContaining({ code: 'invalid_params' }));
});

it('drops at Run start a root that was removed or became protected', () => {
  const docs = dir('docs');
  const gone = dir('gone');
  rmSync(gone, { recursive: true });
  expect(usableWritableRoots([docs, gone, agentHome])).toEqual([docs]);
  expect(usableWritableRoots(undefined)).toEqual([]);
});

it('normalizes and deduplicates existing readOnlyRoots up to the cap', () => {
  const project = dir('project');
  const wiki = dir(path.join('project', '.agent', 'wiki'));
  const raw = homeDir('wikis/demo/raw');
  const runtimeSub = homeDir('wikis/demo/wiki/runtime');
  expect(normalizeReadOnlyRoots([wiki, raw, runtimeSub, wiki])).toEqual([wiki, raw, runtimeSub]);
  expect(normalizeReadOnlyRoots([project])).toEqual([project]);

  const overCap = Array.from({ length: MAX_READ_ONLY_ROOTS + 1 }, (_, index) => dir(`ro${index}`));
  expect(() => normalizeReadOnlyRoots(overCap)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  expect(() => normalizeReadOnlyRoots('wiki')).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  expect(() => normalizeReadOnlyRoots([42])).toThrow(expect.objectContaining({ code: 'invalid_params' }));
});

it.each([
  ['a relative path', (): string => '.agent/wiki', 'absolute'],
  ['a missing directory', (): string => path.join(root, 'missing-ro'), 'existing directory'],
  ['a file', (): string => { const file = path.join(root, 'ro-note.txt'); writeFileSync(file, 'x'); return file; }, 'existing directory'],
  ['the filesystem root', (): string => path.parse(root).root, 'protected'],
  ['the user home', (): string => os.homedir(), 'protected'],
  ['the KodaX home', (): string => agentHome, 'protected'],
  ['a directory holding the KodaX home', (): string => root, 'protected'],
  ['a protected KodaX runtime directory', (): string => homeDir('runtime'), 'protected'],
  ['a protected KodaX credentials path', (): string => homeDir('wikis/.ssh'), 'protected'],
] as const)('refuses %s in readOnlyRoots as invalid params', (_name, candidate, message) => {
  const value = candidate();
  expect(() => normalizeReadOnlyRoots([value])).toThrow(expect.objectContaining({
    code: 'invalid_params',
    message: expect.stringContaining(message),
  }));
});

it('allows readOnlyRoot strictly inside workspaceRoot or writableRoot, and refuses reverse nesting or equality', () => {
  const workspaceRoot = dir('workspace');
  const projectWiki = dir(path.join('workspace', '.agent', 'wiki'));
  const wikiRoot = homeDir('wikis/demo');
  const wikiRaw = homeDir('wikis/demo/raw');
  const siblingWorkspace = dir('workspace-other');

  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    writableRoots: [wikiRoot],
    readOnlyRoots: [projectWiki, wikiRaw],
  })).not.toThrow();

  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    writableRoots: [siblingWorkspace],
    readOnlyRoots: [projectWiki],
  })).not.toThrow();

  // readOnlyRoot equal to workspaceRoot -> refused
  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    readOnlyRoots: [workspaceRoot],
  })).toThrow(expect.objectContaining({ code: 'invalid_params' }));

  // readOnlyRoot ancestor of workspaceRoot -> refused
  const parentWorkspace = dir('parent');
  const nestedWorkspace = dir(path.join('parent', 'repo'));
  expect(() => assertSessionRootsCompatible({
    workspaceRoot: nestedWorkspace,
    readOnlyRoots: [parentWorkspace],
  })).toThrow(expect.objectContaining({ code: 'invalid_params' }));

  // writableRoot equal to readOnlyRoot -> refused
  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    writableRoots: [wikiRaw],
    readOnlyRoots: [wikiRaw],
  })).toThrow(expect.objectContaining({ code: 'invalid_params' }));

  // writableRoot strictly inside readOnlyRoot -> refused
  const nestedWritable = homeDir('wikis/demo/raw/writable-hole');
  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    writableRoots: [nestedWritable],
    readOnlyRoots: [wikiRaw],
  })).toThrow(expect.objectContaining({ code: 'invalid_params' }));
});

it('detects symlinked conflicts between writableRoots, readOnlyRoots, and workspaceRoot', () => {
  const workspaceRoot = dir('ws-sym');
  const roDir = dir('ro-target');
  const subInsideRo = dir(path.join('ro-target', 'nested'));
  const linkToNested = path.join(root, 'link-to-nested');
  symlinkSync(subInsideRo, linkToNested, process.platform === 'win32' ? 'junction' : 'dir');

  expect(() => assertSessionRootsCompatible({
    workspaceRoot,
    writableRoots: [linkToNested],
    readOnlyRoots: [roDir],
  })).toThrow(expect.objectContaining({ code: 'invalid_params' }));
});

it('refuses a readOnlyRoot over the temporary directory sandboxed commands write to', () => {
  const outer = dir('host');
  const temp = dir(path.join('host', 'temp'));
  const hole = dir(path.join('host', 'temp', 'notes'));
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, temp);

  expect(() => assertSessionRootsCompatible({ readOnlyRoots: [outer] })).toThrow(expect.objectContaining({
    code: 'invalid_params',
    message: expect.stringContaining('temporary directory'),
  }));
  expect(() => assertSessionRootsCompatible({ readOnlyRoots: [hole] })).not.toThrow();
  expect(usableReadOnlyRoots([outer, hole])).toEqual([hole]);
});

it('drops removed, protected, or now-conflicting readOnlyRoots at Run start', () => {
  const workspaceRoot = dir('run-ws');
  const validInWs = dir(path.join('run-ws', '.agent', 'wiki'));
  const writable = homeDir('wikis/run-demo');
  const validInWritable = homeDir('wikis/run-demo/raw');
  const gone = dir('run-gone');
  rmSync(gone, { recursive: true });
  const conflictWithWritable = homeDir('wikis/run-conflict');
  const writableInsideConflict = homeDir('wikis/run-conflict/sub');

  expect(usableReadOnlyRoots(
    [validInWs, validInWritable, gone, agentHome, workspaceRoot, conflictWithWritable],
    { workspaceRoot, writableRoots: [writable, writableInsideConflict] },
  )).toEqual([validInWs, validInWritable]);
  expect(usableReadOnlyRoots(undefined)).toEqual([]);
});

it('resolves both usable writableRoots and readOnlyRoots together via usableSessionRoots', () => {
  const workspaceRoot = dir('combined-ws');
  const validInWs = dir(path.join('combined-ws', '.agent', 'wiki'));
  const writable = homeDir('wikis/combined-demo');
  const validInWritable = homeDir('wikis/combined-demo/raw');
  const gone = dir('combined-gone');
  rmSync(gone, { recursive: true });
  const conflictWithWritable = homeDir('wikis/combined-conflict');
  const writableInsideConflict = homeDir('wikis/combined-conflict/sub');

  expect(usableSessionRoots(
    {
      writableRoots: [writable, writableInsideConflict, gone, agentHome],
      readOnlyRoots: [validInWs, validInWritable, gone, workspaceRoot, conflictWithWritable],
    },
    workspaceRoot,
  )).toEqual({
    writableRoots: [writable, writableInsideConflict],
    readOnlyRoots: [validInWs, validInWritable],
  });
  expect(usableSessionRoots({}, workspaceRoot)).toEqual({
    writableRoots: [],
    readOnlyRoots: [],
  });
});
