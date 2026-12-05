import { afterEach, expect, it, vi } from 'vitest';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { registerRuntimeAgentHome } from '@kodax-ai/agent';
import {
  agentHomeWriteRefusal,
  isAgentHomeHardMutationTarget,
  isAgentHomeCredentialPath,
  isAgentHomeHostLoadedTarget,
  isAutoReadableAgentHomePath,
  isAutoWritableAgentHomePath,
  namesAgentHomeHostLoadedTarget,
  isProtectedAgentHomeReadTarget,
  isProtectedAgentHomeMutationTarget,
} from './agent-home-policy.js';

afterEach(() => vi.unstubAllEnvs());
it.each(['auth.json', 'auth.json.fixture.tmp', 'auth.json.bak', '.auth.json.fixture.tmp'])('protects managed credential path %s including unpublished copies', name => {
  const home = path.join(tmpdir(), 'kodax-auth-protection-fixture'); vi.stubEnv('KODAX_HOME', home);
  const file = path.join(home, name);
  expect(isAutoReadableAgentHomePath(file, home)).toBe(false);
  expect(isProtectedAgentHomeReadTarget(file)).toBe(true);
  expect(isProtectedAgentHomeMutationTarget(file)).toBe(true);
});

// Text tools read none of these outside Full Access; the rest of Agent Home stays readable.
it.each([
  ['auth.json', true], ['auth.json.staging', true], ['.auth.json.fixture.tmp', true],
  ['mcp-tokens/server.json', true], ['mcp-clients/server.json', true],
  ['config.json', false], ['custom-providers.json', false], ['memory-scopes/user.md', false], ['wikis/auth.json.md', false],
] as const)('treats %s as a credential store: %s', (relative, credential) => {
  const home = path.join(tmpdir(), 'kodax-credential-read-fixture'); vi.stubEnv('KODAX_HOME', home);
  expect(isAgentHomeCredentialPath(path.join(home, relative))).toBe(credential);
  expect(isAgentHomeCredentialPath(path.join(tmpdir(), 'kodax-credential-project', relative))).toBe(false);
});

// The Host loads these directories as trusted code and live integrations, so a
// write needs the user's own approval: it is protected, but not unapprovable.
it.each(['extensions', 'extensions/planted.mjs', 'integrations', 'integrations/mcp.json'])(
  'leaves Host-loaded state %s to the user', relative => {
    const home = path.join(tmpdir(), 'kodax-host-loaded-fixture'); vi.stubEnv('KODAX_HOME', home);
    const file = path.join(home, relative);
    expect(isAgentHomeHardMutationTarget(file)).toBe(false);
    expect(agentHomeWriteRefusal(file)).toBeUndefined();
    expect(isAgentHomeHostLoadedTarget(file)).toBe(true);
    expect(namesAgentHomeHostLoadedTarget(file)).toBe(true);
    expect(isProtectedAgentHomeMutationTarget(file)).toBe(true);
  },
);

// Credentials, config and Exec Policy need the user; Memory and live Host state
// take no approval at all.
it.each([
  ['config.json', 'user'], ['exec-policy.jsonc', 'user'], ['mcp-tokens/server.json', 'user'],
  ['runtime/daemon.json', 'refused'], ['sandbox-runtime/state.json', 'refused'],
  ['memory-scopes/user.md', 'refused'], ['notes/todo.md', 'refused'], ['wikis/todo.md', 'open'],
] as const)('classifies an Agent Home write to %s as %s', (relative, tier) => {
  const home = path.join(tmpdir(), 'kodax-write-tier-fixture'); vi.stubEnv('KODAX_HOME', home);
  const file = path.join(home, relative);
  expect(agentHomeWriteRefusal(file) !== undefined).toBe(tier === 'refused');
  expect(isAutoWritableAgentHomePath(file, home)).toBe(tier === 'open');
});

it('keeps extension source readable and ordinary Agent Home files writable', () => {
  const home = path.join(tmpdir(), 'kodax-host-loaded-fixture'); vi.stubEnv('KODAX_HOME', home);
  expect(isAutoReadableAgentHomePath(path.join(home, 'extensions', 'planted.mjs'), home)).toBe(true);
  expect(isAgentHomeHardMutationTarget(path.join(home, 'scratch', 'todo.md'))).toBe(false);
  expect(isAgentHomeHardMutationTarget(path.join(home, 'extensions-notes.md'))).toBe(false);
  // Host control state stays approvable for text tools through the outer permission policy.
  expect(isAgentHomeHostLoadedTarget(path.join(home, 'runtime', 'daemon.json'))).toBe(false);
  expect(isAgentHomeHostLoadedTarget(path.join(home, 'extensions-notes.md'))).toBe(false);
});

// An inline Runtime loads extensions and keeps permission grants in its own agent
// home, which may differ from the process agent home.
it('applies the Agent Home write tiers to a registered Runtime agent home', () => {
  vi.stubEnv('KODAX_HOME', path.join(tmpdir(), 'kodax-process-home-fixture'));
  const runtimeHome = path.join(tmpdir(), 'kodax-runtime-home-fixture');
  const planted = path.join(runtimeHome, 'extensions', 'planted.mjs');
  const grants = path.join(runtimeHome, 'runtime', 'permission-grants.json');
  expect(isAgentHomeHostLoadedTarget(planted)).toBe(false);
  expect(isAgentHomeHardMutationTarget(grants)).toBe(false);

  const release = registerRuntimeAgentHome(runtimeHome);
  try {
    expect(isAgentHomeHostLoadedTarget(planted)).toBe(true);
    expect(isAgentHomeHostLoadedTarget(path.join(runtimeHome, 'integrations', 'mcp.json'))).toBe(true);
    expect(isAgentHomeHardMutationTarget(planted)).toBe(false);
    expect(isAgentHomeHardMutationTarget(grants)).toBe(true);
    expect(isAgentHomeHardMutationTarget(path.join(runtimeHome, 'memory-scopes', 'user.md'))).toBe(true);
    expect(isAgentHomeHostLoadedTarget(grants)).toBe(false);
    expect(isAgentHomeHardMutationTarget(path.join(runtimeHome, 'scratch', 'todo.md'))).toBe(false);
    expect(isAgentHomeHardMutationTarget(path.join(runtimeHome, 'notes', 'todo.md'))).toBe(true);
  } finally {
    release();
  }
  expect(isAgentHomeHostLoadedTarget(planted)).toBe(false);
  expect(isAgentHomeHardMutationTarget(grants)).toBe(false);
});

// KodaX's own top-level state directory names only identify KodaX state at the
// root of KODAX_HOME; nested subdirectories under open areas like wikis/ remain open.
it.each([
  'wikis/demo/wiki/runtime',
  'wikis/demo/wiki/runtime/v8.md',
  'wikis/demo/wiki/integrations',
  'wikis/demo/wiki/integrations/stripe.md',
  'wikis/demo/wiki/processes',
  'wikis/demo/wiki/processes/worker.md',
  'wikis/demo/wiki/learned',
  'wikis/demo/wiki/learned/patterns.md',
  'wikis/demo/wiki/sandbox-runtime/notes.md',
  'wikis/demo/wiki/mcp-tokens/guide.md',
  'wikis/demo/wiki/mcp-clients/guide.md',
  'wikis/demo/.env.example',
])('allows nested open Agent Home path %s that reuses a KodaX top-level state name', relative => {
  const home = path.join(tmpdir(), 'kodax-nested-open-fixture'); vi.stubEnv('KODAX_HOME', home);
  const file = path.join(home, relative);
  expect(isAutoWritableAgentHomePath(file, home)).toBe(true);
  expect(isAutoReadableAgentHomePath(file, home)).toBe(true);
  expect(isProtectedAgentHomeMutationTarget(file)).toBe(false);
  expect(isProtectedAgentHomeReadTarget(file)).toBe(false);
  expect(isAgentHomeHardMutationTarget(file)).toBe(false);
  expect(isAgentHomeHostLoadedTarget(file)).toBe(false);
  expect(agentHomeWriteRefusal(file)).toBeUndefined();
});

it.each([
  'runtime',
  'runtime/daemon.json',
  'runtime/permission-grants.json',
  'runtime/daemon/default/daemon.token',
  'runtime/processes/children/1.json',
  'processes/worker.json',
  'learned/index.json',
  'integrations/mcp.json',
  'sandbox-runtime/state.json',
  'mcp-tokens/server.json',
  'mcp-clients/server.json',
])('keeps top-level KodaX state path %s protected from automatic writes', relative => {
  const home = path.join(tmpdir(), 'kodax-top-level-state-fixture'); vi.stubEnv('KODAX_HOME', home);
  const file = path.join(home, relative);
  expect(isAutoWritableAgentHomePath(file, home)).toBe(false);
  expect(isProtectedAgentHomeMutationTarget(file)).toBe(true);
});

it('preserves runtime/ read exceptions while keeping sensitive runtime subpaths protected', () => {
  const home = path.join(tmpdir(), 'kodax-runtime-read-fixture'); vi.stubEnv('KODAX_HOME', home);
  expect(isAutoReadableAgentHomePath(path.join(home, 'runtime', 'sessions', 'info.json'), home)).toBe(true);
  for (const relative of [
    'runtime',
    'runtime/permission-grants.json',
    'runtime/daemon/default/daemon.token',
    'runtime/processes/children/1.json',
    'runtime/config.json',
    'processes/worker.json',
    'learned/index.json',
    'integrations/mcp.json',
    'sandbox-runtime/state.json',
    'mcp-tokens/server.json',
    'mcp-clients/server.json',
  ]) {
    expect(isAutoReadableAgentHomePath(path.join(home, relative), home)).toBe(false);
  }
});

it.each([
  'wikis/config.json',
  'wikis/demo/config.json',
  'wikis/auth.json.md',
  'wikis/demo/auth.json',
  'wikis/demo/.auth.json.tmp',
  'wikis/.ssh',
  'wikis/demo/.ssh/id_rsa',
  'wikis/credentials',
  'wikis/demo/credentials.json',
  'wikis/demo/.env',
  'wikis/demo/.aws/config',
  'wikis/demo/.claude/settings.json',
])('keeps generic sensitive path %s protected at any depth', relative => {
  const home = path.join(tmpdir(), 'kodax-nested-sensitive-fixture'); vi.stubEnv('KODAX_HOME', home);
  const file = path.join(home, relative);
  expect(isAutoWritableAgentHomePath(file, home)).toBe(false);
  expect(isAutoReadableAgentHomePath(file, home)).toBe(false);
  expect(isProtectedAgentHomeMutationTarget(file)).toBe(true);
  expect(isProtectedAgentHomeReadTarget(file)).toBe(true);
});
