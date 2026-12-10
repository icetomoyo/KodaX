import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveScopedMemoryRoot } from '@kodax-ai/agent';
import { expect, it } from 'vitest';

import { canonicalMemoryProjectId, deriveCodingMemoryIdentity } from './note-identity.js';

it('derives stable local identity without exposing the project identity in its scoped path', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'note-identity-'));
  try {
    const home = path.join(cwd, 'home');
    const identity = deriveCodingMemoryIdentity({
      provider: 'anthropic', context: { configHome: home, agentProfile: { id: 'partner-profile' } },
    }, cwd, 'session-1');
    expect(identity).toMatchObject({
      tenantId: `local:${home}`, userId: `local:${home}`, agentId: 'partner-profile',
      sessionId: 'session-1', projectId: `local:${path.resolve(cwd).toLowerCase()}`,
    });
    const root = resolveScopedMemoryRoot(identity, 'project');
    expect(root).not.toContain(identity.tenantId);
    expect(root).not.toContain(identity.projectId!);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('canonicalizes HTTPS, SCP and SSH without retaining credentials and hashes unparseable remotes', () => {
  for (const remote of [
    'https://oauth2:fixture-secret@GitHub.com/KodaX/Repo.git?token=also-secret',
    'git@github.com:KodaX/Repo.git',
    'ssh://git@GitHub.com/KodaX/Repo.git',
  ]) {
    expect(canonicalMemoryProjectId(remote)).toBe('remote:github.com/KodaX/Repo');
  }
  for (const invalid of ['not a parseable remote', 'https://oauth2:fixture-secret@[invalid/Repo']) {
    expect(canonicalMemoryProjectId(invalid)).toMatch(/^remote-hash:[0-9a-f]{64}$/);
  }
  expect(canonicalMemoryProjectId('file:///repo.git')).toBe('remote:file/repo');
  expect(canonicalMemoryProjectId('file://localhost/path with spaces/repo.git')).toBe('remote:file/localhost/path with spaces/repo');
});
