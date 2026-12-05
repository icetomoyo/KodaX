import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  MAX_WRITABLE_ROOTS,
  normalizeWritableRoots,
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
