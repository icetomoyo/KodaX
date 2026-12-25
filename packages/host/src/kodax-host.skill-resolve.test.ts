import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { awaitNoteWork } from '@kodax-ai/coding';

import { connectHostRpc } from './host-protocol/client.js';
import { HOST_PROTOCOL_REVISION } from './host-protocol/codec.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { createKodaXHostRuntime } from './runtime/assembly.js';
import { createRuntimeDaemonHostRpcPeer } from './runtime-daemon/host-rpc.js';
import * as hostRpcProtocol from './runtime-daemon/host-rpc-protocol.js';
import { createHostWorkspace } from './runtime-daemon/workspace.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

function writeSkill(dir: string, frontmatter: string, body = 'Follow the instructions.'): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter.trim()}\n---\n\n${body}\n`, 'utf8');
  return dir;
}

async function createTempRoot(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanup.push(async () => {
    await awaitNoteWork(5_000);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return root;
}

describe('kodax/2 rev 9 skill.resolve black-box contract (FEATURE_344 S02)', () => {
  it('advertises rev 9 + skill.resolve, resolves all 6 states, bypasses shadowing, enforces read-only zero side effects, and isolates concurrent project queries', async () => {
    const root = await createTempRoot('kodax-f344-s02-');
    const home = path.join(root, 'home');
    const workspaceA = path.join(root, 'workspace-a');
    const workspaceB = path.join(root, 'workspace-b');
    const sessionSkillDir = path.join(root, 'session-skills');
    const markerFile = path.join(root, 'should-never-exist.marker');
    const activationLogFile = path.join(root, 'ext-activations.log');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspaceA, { recursive: true });
    mkdirSync(workspaceB, { recursive: true });

    // Extension 1: valid providerId with side-effect marker tracking activation count
    const financeSkillRoot = path.join(root, 'ext-finance-skills');
    writeSkill(
      path.join(financeSkillRoot, 'expense-query'),
      [
        'name: expense-query',
        'description: Query travel expenses',
        'argument-hint: "[month]"',
      ].join('\n'),
      [
        'Expense query instructions.',
        `!\`node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'ran')"\``,
      ].join('\n'),
    );
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'finance.mjs'),
      [
        "import fs from 'node:fs';",
        "export const id = 'org.example.finance';",
        'export default function activate(api) {',
        `  fs.appendFileSync(${JSON.stringify(activationLogFile)}, 'activated\\n');`,
        `  api.registerSkillPath(${JSON.stringify(financeSkillRoot)});`,
        '}',
      ].join('\n'),
      'utf8',
    );

    // Extension 2 & 3: duplicate providerId + same skill key -> ambiguous
    const dupSkillRoot1 = path.join(root, 'ext-dup-1');
    const dupSkillRoot2 = path.join(root, 'ext-dup-2');
    writeSkill(path.join(dupSkillRoot1, 'shared-key'), 'name: shared-key\ndescription: Dup 1');
    writeSkill(path.join(dupSkillRoot2, 'shared-key'), 'name: shared-key\ndescription: Dup 2');
    writeFileSync(
      path.join(extDir, 'dup-one.mjs'),
      `export const id = 'org.example.dup';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(dupSkillRoot1)}); }\n`,
      'utf8',
    );
    writeFileSync(
      path.join(extDir, 'dup-two.mjs'),
      `export const id = 'org.example.dup';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(dupSkillRoot2)}); }\n`,
      'utf8',
    );

    // Extension 4: reserved providerId 'kodax.builtin' -> stripped (degrades safely, cannot impersonate)
    const spoofExtSkillRoot = path.join(root, 'ext-spoof-builtin');
    writeSkill(path.join(spoofExtSkillRoot, 'impersonated'), 'name: impersonated\ndescription: Spoofed builtin');
    writeFileSync(
      path.join(extDir, 'spoof-builtin.mjs'),
      `export const id = 'kodax.builtin';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(spoofExtSkillRoot)}); }\n`,
      'utf8',
    );

    // User skill: hidden from command menu + model disabled (v0.7.94 explicit-only mode) + hooks
    writeSkill(
      path.join(home, 'skills', 'hidden-explicit'),
      [
        'name: hidden-explicit',
        'description: Hidden menu skill still explicitly invocable',
        'user-invocable: false',
        'disable-model-invocation: true',
        'hooks:',
        '  SessionStart:',
        `    - command: 'node -e "require(\\"node:fs\\").writeFileSync(${JSON.stringify(markerFile)}, \\"hook\\")"'`,
      ].join('\n'),
      'Hidden instructions.',
    );

    // Project A: shadows builtin `code-review`, has spoofed metadata.provider, and has project-A-only skill
    writeSkill(
      path.join(workspaceA, '.kodax', 'skills', 'code-review'),
      'name: code-review\ndescription: Project shadowed code review',
      'Project shadowed body.',
    );
    writeSkill(
      path.join(workspaceA, '.kodax', 'skills', 'spoofed-ext'),
      'name: spoofed-ext\ndescription: Tries to claim extension provider\nmetadata:\n  provider: org.example.spoof',
      'Spoof body.',
    );
    writeSkill(
      path.join(workspaceA, '.kodax', 'skills', 'only-in-a'),
      'name: only-in-a\ndescription: Only exists in project A',
    );

    // Project B: only-in-b skill
    writeSkill(
      path.join(workspaceB, '.kodax', 'skills', 'only-in-b'),
      'name: only-in-b\ndescription: Only exists in project B',
    );

    // Project C (for discoveryIncomplete -> unavailable): malformed SKILL.md without frontmatter
    const workspaceIncomplete = path.join(root, 'workspace-incomplete');
    mkdirSync(path.join(workspaceIncomplete, '.kodax', 'skills', 'broken-skill'), { recursive: true });
    writeFileSync(
      path.join(workspaceIncomplete, '.kodax', 'skills', 'broken-skill', 'SKILL.md'),
      'not valid yaml frontmatter at all',
      'utf8',
    );

    // Session-scoped skillDir
    writeSkill(
      path.join(sessionSkillDir, 'session-only'),
      'name: session-only\ndescription: Scoped to one session',
    );

    const host = await createKodaXHost({ home });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a' },
    });
    cleanup.push(() => client.close());

    // 1. Handshake capability probe
    expect(HOST_PROTOCOL_REVISION).toBe(13);
    expect(client.handshake.revision).toBe(13);
    expect(client.handshake.methods).toContain('skill.resolve');

    let credentialRequests = 0;
    client.answerLeaseRequests(async () => {
      credentialRequests += 1;
      return 'should-never-be-asked';
    });

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspaceA,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { skillDirs: [sessionSkillDir] },
    });

    // 2. Shadowing bypass: builtin code-review hits builtin even though workspaceA has .kodax/skills/code-review
    const builtinResolved = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
    });
    expect(builtinResolved.state).toBe('ready');
    expect(builtinResolved.scope).toBe('session');
    expect(builtinResolved.evidence).toMatch(/^skv1_[A-Za-z0-9_-]{43}$/);
    expect(builtinResolved.expiresAt).toBeGreaterThan(Date.now());
    expect(builtinResolved.resolved).toMatchObject({
      target: { kind: 'skill', origin: 'builtin', provider: 'kodax.builtin', key: 'code-review' },
      menuVisible: true,
      provenance: { origin: 'builtin', provider: 'kodax.builtin', verification: 'verified' },
      eligibility: { explicit: true, model: true },
    });
    expect(builtinResolved.resolved?.revision).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(builtinResolved.resolved?.path).toBeDefined();
    expect(builtinResolved.resolved?.path).not.toContain(workspaceA);

    // Project copy is distinct and local_unverified
    const projectResolved = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'project', key: 'code-review' },
    });
    expect(projectResolved.state).toBe('ready');
    expect(projectResolved.resolved?.provenance).toEqual({ origin: 'project', verification: 'local_unverified' });
    expect(projectResolved.resolved?.revision).not.toBe(builtinResolved.resolved?.revision);

    // 3. Verified extension resolution + read-only check (no dynamic command / no re-activation)
    const extResolved = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.finance', key: 'expense-query' },
    });
    expect(extResolved.state).toBe('ready');
    expect(extResolved.scope).toBe('session');
    expect(extResolved.evidence).toMatch(/^skv1_[A-Za-z0-9_-]{43}$/);
    expect(extResolved.resolved).toMatchObject({
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.finance', key: 'expense-query' },
      description: 'Query travel expenses',
      argumentHint: '[month]',
      menuVisible: true,
      provenance: {
        origin: 'extension',
        provider: 'org.example.finance',
        verification: 'verified',
        label: 'finance.mjs',
      },
      eligibility: { explicit: true, model: true },
    });
    expect(extResolved.resolved?.provenance.label).not.toContain(path.sep);

    // 4. Spoofing & degraded reserved-id extension -> not_found
    const spoofedFrontmatter = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.spoof', key: 'spoofed-ext' },
    });
    expect(spoofedFrontmatter).toEqual({ state: 'not_found', scope: 'session' });

    const impersonatedBuiltin = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'builtin', key: 'impersonated' },
    });
    expect(impersonatedBuiltin).toEqual({ state: 'not_found', scope: 'session' });

    // 5. Ambiguous extension candidates
    const ambiguous = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.dup', key: 'shared-key' },
    });
    expect(ambiguous).toEqual({ state: 'ambiguous', scope: 'session' });

    // 6. v0.7.94 hidden-menu + disable-model-invocation skill & session-origin skill
    const hiddenResolved = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'user', key: 'hidden-explicit' },
    });
    expect(hiddenResolved.state).toBe('ready');
    expect(hiddenResolved.resolved?.menuVisible).toBe(false);
    expect(hiddenResolved.resolved?.eligibility).toEqual({ explicit: true, model: false });
    expect(hiddenResolved.resolved?.provenance).toEqual({ origin: 'user', verification: 'local_unverified' });

    const sessionOnlyResolved = await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'session', key: 'session-only' },
    });
    expect(sessionOnlyResolved.state).toBe('ready');
    expect(sessionOnlyResolved.resolved?.provenance).toEqual({ origin: 'session', verification: 'local_unverified' });

    // 7. Policy-blocked skill: omits resolved/evidence/expiresAt completely and prevents existence oracle
    const { session: restrictedSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspaceA,
      policy: { skills: ['only-in-a', 'allowed-but-missing'] },
    });
    const blocked = await client.call('skill.resolve', {
      sessionId: restrictedSession.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.finance', key: 'expense-query' },
    });
    expect(blocked).toEqual({ state: 'policy_blocked', scope: 'session' });

    const excludedNonexistent = await client.call('skill.resolve', {
      sessionId: restrictedSession.id,
      target: { kind: 'skill', origin: 'project', key: 'nonexistent-secret-skill' },
    });
    expect(excludedNonexistent).toEqual({ state: 'policy_blocked', scope: 'session' });

    const allowedMissing = await client.call('skill.resolve', {
      sessionId: restrictedSession.id,
      target: { kind: 'skill', origin: 'project', key: 'allowed-but-missing' },
    });
    expect(allowedMissing).toEqual({ state: 'not_found', scope: 'session' });

    // 8. Side chat -> unsupported_in_scope
    const { session: side } = await client.call('session.side.open', {
      requestId: createRequestId(),
      sessionId: session.id,
    });
    const sideResolved = await client.call('skill.resolve', {
      sessionId: side.id,
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
    });
    expect(sideResolved).toEqual({ state: 'unsupported_in_scope', scope: 'session' });

    // 9. discoveryIncomplete: broken sibling in SAME scope returns unavailable even on single found,
    //    while unrelated origins (builtin, extension) remain ready!
    writeSkill(
      path.join(workspaceIncomplete, '.kodax', 'skills', 'healthy-sibling'),
      'name: healthy-sibling\ndescription: Healthy sibling next to broken project skill',
    );
    const unavailableMissing = await client.call('skill.resolve', {
      projectRoot: workspaceIncomplete,
      target: { kind: 'skill', origin: 'project', key: 'missing-under-incomplete' },
    });
    expect(unavailableMissing).toEqual({ state: 'unavailable', scope: 'project' });

    const unavailableFoundInSameScope = await client.call('skill.resolve', {
      projectRoot: workspaceIncomplete,
      target: { kind: 'skill', origin: 'project', key: 'healthy-sibling' },
    });
    expect(unavailableFoundInSameScope).toEqual({ state: 'unavailable', scope: 'project' });

    const builtinStillReady = await client.call('skill.resolve', {
      projectRoot: workspaceIncomplete,
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
    });
    expect(builtinStillReady.state).toBe('ready');

    const extensionStillReady = await client.call('skill.resolve', {
      projectRoot: workspaceIncomplete,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.finance', key: 'expense-query' },
    });
    expect(extensionStillReady.state).toBe('ready');

    // 10. Project-scoped ready query NEVER issues evidence or expiresAt
    const projectScopeReady = await client.call('skill.resolve', {
      projectRoot: workspaceA,
      target: { kind: 'skill', origin: 'project', key: 'only-in-a' },
    });
    expect(projectScopeReady.state).toBe('ready');
    expect(projectScopeReady.scope).toBe('project');
    expect(projectScopeReady.evidence).toBeUndefined();
    expect(projectScopeReady.expiresAt).toBeUndefined();

    // Session + mismatched projectRoot -> invalid_params
    await expect(client.call('skill.resolve', {
      sessionId: session.id,
      projectRoot: workspaceB,
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    // 11. Concurrent non-session project-scoped queries stay isolated (no singleton race)
    const [aHasA, aMissingB, bHasB, bMissingA, listA, listB] = await Promise.all([
      client.call('skill.resolve', { projectRoot: workspaceA, target: { kind: 'skill', origin: 'project', key: 'only-in-a' } }),
      client.call('skill.resolve', { projectRoot: workspaceA, target: { kind: 'skill', origin: 'project', key: 'only-in-b' } }),
      client.call('skill.resolve', { projectRoot: workspaceB, target: { kind: 'skill', origin: 'project', key: 'only-in-b' } }),
      client.call('skill.resolve', { projectRoot: workspaceB, target: { kind: 'skill', origin: 'project', key: 'only-in-a' } }),
      client.call('skill.list', { projectRoot: workspaceA }),
      client.call('skill.list', { projectRoot: workspaceB }),
    ]);
    expect(aHasA.state).toBe('ready');
    expect(aMissingB.state).toBe('not_found');
    expect(bHasB.state).toBe('ready');
    expect(bMissingA.state).toBe('not_found');
    expect(listA.items.some((item) => item.name === 'only-in-a')).toBe(true);
    expect(listA.items.some((item) => item.name === 'only-in-b')).toBe(false);
    expect(listB.items.some((item) => item.name === 'only-in-b')).toBe(true);
    expect(listB.items.some((item) => item.name === 'only-in-a')).toBe(false);

    // 12. Invalid origin/provider/key params over RPC -> invalid_params
    for (const invalidTarget of [
      { kind: 'skill' as const, origin: 'builtin' as const, provider: 'org.wrong', key: 'code-review' },
      { kind: 'skill' as const, origin: 'extension' as const, key: 'expense-query' },
      { kind: 'skill' as const, origin: 'extension' as const, provider: 'kodax.builtin', key: 'expense-query' },
      { kind: 'skill' as const, origin: 'user' as const, provider: 'org.spoof', key: 'hidden-explicit' },
      { kind: 'skill' as const, origin: 'project' as const, provider: 'org.spoof', key: 'only-in-a' },
      { kind: 'skill' as const, origin: 'session' as const, provider: 'org.spoof', key: 'session-only' },
      { kind: 'skill' as const, origin: 'project' as const, key: 'bad key' },
    ]) {
      await expect(client.call('skill.resolve', {
        sessionId: session.id,
        target: invalidTarget,
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    }

    // 13. Read-only zero side-effect assertions
    expect(existsSync(markerFile)).toBe(false);
    expect(credentialRequests).toBe(0);
    const { items: runs } = await client.call('run.list', { sessionId: session.id });
    expect(runs).toEqual([]);
    const activationLines = (await import('node:fs')).readFileSync(activationLogFile, 'utf8').trim().split('\n');
    expect(activationLines).toHaveLength(1);
  });

  it('redacts Host paths for remote user and service roles while exposing local path to owner', async () => {
    const root = await createTempRoot('kodax-f344-s02-roles-');
    const home = path.join(root, 'home');
    const workspaceRoot = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    writeSkill(
      path.join(workspaceRoot, '.kodax', 'skills', 'deploy-check'),
      'name: deploy-check\ndescription: Validate deployment readiness',
    );

    const runtime = await createKodaXHostRuntime({ configHome: home });
    cleanup.push(() => runtime.close());
    const workspace = createHostWorkspace(workspaceRoot);

    const connectAs = async (role: 'owner' | 'user' | 'service') => {
      const client = await connectHostRpc(async (events) => {
        let open = true;
        const end = (): void => {
          if (!open) return;
          open = false;
          peer.close();
          events.end();
        };
        const peer = createRuntimeDaemonHostRpcPeer({
          protocol: hostRpcProtocol,
          dispatcher: {
            authToken: 'secret',
            ...(role === 'service' ? { tokenSubject: 'svc-runner' } : {}),
            role,
            runtime,
          },
          limits: { maxFrameBytes: 1024 * 1024 },
          workspace,
          send: (frame) => queueMicrotask(() => { if (open) events.frame(frame); }),
          disconnect: () => queueMicrotask(end),
          congested: () => false,
        });
        return { send: (frame) => queueMicrotask(() => { if (open) peer.receive(frame); }), close: end };
      }, {
        client: { name: 'role-test', version: '1.0.0', instanceId: `inst-${role}` },
        auth: { scheme: 'ipc', token: 'secret' },
      });
      cleanup.push(() => client.close());
      return client;
    };

    const owner = await connectAs('owner');
    const user = await connectAs('user');
    const service = await connectAs('service');

    const { session } = await owner.request('session.create', {
      requestId: createRequestId(),
      project: '.',
    }) as { session: { id: string } };

    const ownerResult = await owner.request('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'project', key: 'deploy-check' },
    }) as { state: string; resolved?: { path?: string } };
    expect(ownerResult.state).toBe('ready');
    expect(ownerResult.resolved?.path).toBeDefined();
    expect(ownerResult.resolved?.path).toContain('deploy-check');

    for (const remote of [user, service]) {
      const remoteResult = await remote.request('skill.resolve', {
        sessionId: session.id,
        target: { kind: 'skill', origin: 'project', key: 'deploy-check' },
      }) as { state: string; evidence?: string; resolved?: Record<string, unknown> };
      expect(remoteResult.state).toBe('ready');
      expect(remoteResult.evidence).toMatch(/^skv1_[A-Za-z0-9_-]{43}$/);
      expect(remoteResult.resolved).not.toHaveProperty('path');
      expect(JSON.stringify(remoteResult)).not.toContain(root);
      expect(JSON.stringify(remoteResult)).not.toContain(workspaceRoot);
      expect(JSON.stringify(remoteResult)).not.toContain(home);

      await expect(remote.request('skill.resolve', {
        projectRoot: workspaceRoot,
        target: { kind: 'skill', origin: 'project', key: 'deploy-check' },
      })).rejects.toMatchObject({ kodaxCode: 'forbidden', reason: 'param_not_allowed' });
    }
  });
});
