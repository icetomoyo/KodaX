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
