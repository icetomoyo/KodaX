import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitNoteWork, type KodaXExtensionAPI } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';
import { z } from 'zod/v4';

import { HostProtocolError, parseHostRpcFrame } from './host-protocol/codec.js';
import { createRequestId } from './host-protocol/host-client.js';
import { hostCommandParams } from './host-protocol/methods.js';
import { connectKodaXHost } from './host-protocol/remote-host.js';
import { createKodaXHost } from './kodax-host.js';
import { createKodaXHostRuntime } from './runtime/assembly.js';
import { createRuntimeDaemonHostRpcPeer } from './runtime-daemon/host-rpc.js';
import * as hostRpcProtocol from './runtime-daemon/host-rpc-protocol.js';
import { createRuntimeDaemonReverseBridgeHub } from './runtime-daemon/reverse-bridge.js';
import { createHostWorkspace } from './runtime-daemon/workspace.js';

const revisionSpy = vi.hoisted(() => ({ count: 0 }));

vi.mock('@kodax-ai/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/agent')>();
  return {
    ...actual,
    computeSkillRevision: async (...args: Parameters<typeof actual.computeSkillRevision>) => {
      revisionSpy.count += 1;
      return actual.computeSkillRevision(...args);
    },
  };
});

interface WsSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: 'message', listener: (data: Buffer) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'open', listener: () => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
}

interface WsServer {
  address(): AddressInfo;
  on(event: 'connection', listener: (socket: WsSocket) => void): void;
  close(callback: () => void): void;
  clients: Set<WsSocket>;
}

const { WebSocketServer, WebSocket: NodeWebSocket } = createRequire(import.meta.url)('ws') as {
  WebSocketServer: new (options: { port: number; host: string }, ready: () => void) => WsServer;
  WebSocket: new (url: string) => WsSocket;
};

const cleanup: Array<() => Promise<void> | void> = [];
let providerCounter = 0;

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

function writeSkill(dir: string, frontmatter: string, body = 'Follow the skill instructions.'): string {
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

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

interface RecordedTurn {
  readonly system: string;
  readonly messages: string;
  readonly apiKey: string;
}

function createScriptedProvider(options: {
  readonly brokerCredential?: boolean;
  readonly onStream?: (
    turn: number,
    messages: KodaXMessage[],
    tools: Parameters<KodaXBaseProvider['stream']>[1],
    system: string,
    apiKey: string,
  ) => Promise<KodaXStreamResult> | KodaXStreamResult;
} = {}) {
  const providerName = `f344-s04-provider-${++providerCounter}`;
  if (!options.brokerCredential) {
    vi.stubEnv('KODAX_F344_S04_TEST_KEY', 'offline-fixture');
  }
  const turns: RecordedTurn[] = [];

  class ScriptedAcceptanceProvider extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: options.brokerCredential ? '' : 'KODAX_F344_S04_TEST_KEY',
      ...(options.brokerCredential ? { credentialSource: 'broker' as const } : {}),
      model: `${providerName}-model`,
      supportsThinking: false,
    };

    async stream(
      messages: KodaXMessage[],
      tools: Parameters<KodaXBaseProvider['stream']>[1],
      system: string,
    ): Promise<KodaXStreamResult> {
      if (tools.some((tool) => tool.name === 'memory_reflect')) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      }
      const apiKey = this.getApiKey();
      const index = turns.length;
      turns.push({ system, messages: JSON.stringify(messages), apiKey });
      if (options.onStream) {
        return options.onStream(index, messages, tools, system, apiKey);
      }
      return {
        textBlocks: [{ type: 'text', text: `OK:${index + 1}` }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
  }

  registerModelProvider(providerName, () => new ScriptedAcceptanceProvider());
  return { providerName, turns };
}

async function startWsServer(
  onConnection: (socket: WsSocket) => void,
): Promise<{ readonly url: string; readonly server: WsServer }> {
  const server = await new Promise<WsServer>((resolve) => {
    const created: WsServer = new WebSocketServer({ port: 0, host: '127.0.0.1' }, () => resolve(created));
  });
  server.on('connection', onConnection);
  cleanup.push(() => new Promise<void>((resolve) => {
    for (const socket of server.clients) socket.close();
    server.close(() => resolve());
  }));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}`, server };
}

describe('FEATURE_344 S04 black-box acceptance, counterexamples, and compatibility', () => {
  it('executes design doc §4 connectKodaXHost flow and isolates dual headless callers (subjects, evidence, credentials, sessions)', async () => {
    const root = await createTempRoot('kodax-f344-s04-dual-');
    const home = path.join(root, 'home');
    const workspaceRoot = path.join(root, 'workspace');
    const markerFile = path.join(root, 'param-injection.marker');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });

    const { providerName, turns } = createScriptedProvider({ brokerCredential: true });

    const financeSkillRoot = path.join(root, 'ext-finance');
    writeSkill(
      path.join(financeSkillRoot, 'expense-query'),
      'name: expense-query\ndescription: Query travel expenses',
      'FINANCE_EXACT_BODY\nQueryPayload=[$ARGUMENTS]',
    );
    writeSkill(
      path.join(workspaceRoot, '.kodax', 'skills', 'other'),
      'name: other\ndescription: Decoy skill',
      'DECOY_SKILL_MUST_NOT_RUN',
    );
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'finance.mjs'),
      `export const id = 'org.example.finance';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(financeSkillRoot)}); }\n`,
      'utf8',
    );

    const runtime = await createKodaXHostRuntime({
      configHome: home,
      defaultProvider: providerName,
    });
    cleanup.push(() => runtime.close());
    const reverseBridgeHub = createRuntimeDaemonReverseBridgeHub();
    cleanup.push(() => reverseBridgeHub.close());
    const workspace = createHostWorkspace(workspaceRoot);

    const { url: hostUrl } = await startWsServer((socket) => {
      const peer = createRuntimeDaemonHostRpcPeer({
        protocol: hostRpcProtocol,
        dispatcher: {
          role: 'service',
          runtime,
          reverseBridgeHub,
        },
        authenticate: async (auth) => {
          if (auth?.scheme === 'jwt' && auth.token === 'jwt-runner-a') {
            return { role: 'service', subject: 'caller-a', expiresAt: Date.now() + 600_000 };
          }
          if (auth?.scheme === 'jwt' && auth.token === 'jwt-runner-b') {
            return { role: 'service', subject: 'caller-b', expiresAt: Date.now() + 600_000 };
          }
          throw new HostProtocolError('unauthorized', 'Unknown test credential', { reason: 'invalid_credential' });
        },
        limits: { maxFrameBytes: 1024 * 1024 },
        workspace,
        send: (frame) => socket.send(frame),
        disconnect: () => socket.close(),
        congested: () => false,
      });
      socket.on('message', (data) => peer.receive(data.toString('utf8')));
      socket.on('close', () => peer.close());
    });

    // Two independent headless callers using public connectKodaXHost with zero product identity
    const clientA = await connectKodaXHost({
      url: hostUrl,
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a' },
      credential: () => 'jwt-runner-a',
    });
    cleanup.push(() => clientA.close());

    const clientB = await connectKodaXHost({
      url: hostUrl,
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-b' },
      credential: () => 'jwt-runner-b',
    });
    cleanup.push(() => clientB.close());

    expect(clientA.handshake.subject).toBe('service:caller-a');
    expect(clientB.handshake.subject).toBe('service:caller-b');

    // Design doc §4 capability probe
    const { revision, methods } = clientA.handshake;
    expect(revision).toBeGreaterThanOrEqual(9);
    expect(methods).toEqual(expect.arrayContaining(['skill.resolve', 'input.submit', 'input.get', 'run.wait']));

    // Distinct credential leases per caller
    const leaseA = createRequestId();
    const leaseB = createRequestId();
    await clientA.call('lease.register', { requestId: leaseA, kind: 'credential', providers: [providerName] });
    await clientB.call('lease.register', { requestId: leaseB, kind: 'credential', providers: [providerName] });
    let leaseACalls = 0;
    let leaseBCalls = 0;
    clientA.answerLeaseRequests(async () => {
      leaseACalls += 1;
      return 'secret-credential-alpha';
    });
    clientB.answerLeaseRequests(async () => {
      leaseBCalls += 1;
      return 'secret-credential-beta';
    });

    const { session: sessionA } = await clientA.call('session.create', {
      requestId: createRequestId(),
      project: '.',
    });
    const { session: sessionB } = await clientB.call('session.create', {
      requestId: createRequestId(),
      project: '.',
    });

    const target = {
      kind: 'skill' as const,
      origin: 'extension' as const,
      provider: 'org.example.finance',
      key: 'expense-query',
    };

    // Design doc §4 flow on Caller A (including literal control prefixes, !`...`, ${KODAX_SESSION_ID}, $&)
    const resolvedA = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(resolvedA.state).toBe('ready');
    expect(resolvedA.evidence).toBeDefined();
    expect(resolvedA.resolved?.provenance).toMatchObject({
      origin: 'extension',
      provider: 'org.example.finance',
      verification: 'verified',
    });
    expect(resolvedA.resolved).not.toHaveProperty('path');

    const resolvedB = await clientB.call('skill.resolve', { sessionId: sessionB.id, target });
    expect(resolvedB.state).toBe('ready');
    expect(resolvedB.evidence).toBeDefined();

    // Cross-subject evidence rejection (Caller B using Caller A's evidence on both sessionA and sessionB)
    await expect(clientB.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: 'hijack-a',
      skill: { target, evidence: resolvedA.evidence! },
      leases: { credential: leaseB },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_mismatch' });

    await expect(clientB.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionB.id,
      text: 'hijack-b',
      skill: { target, evidence: resolvedA.evidence! },
      leases: { credential: leaseB },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_mismatch' });

    // Cross-session evidence rejection (Caller A using Session A's evidence on Session B)
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionB.id,
      text: 'cross-session',
      skill: { target, evidence: resolvedA.evidence! },
      leases: { credential: leaseA },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_mismatch' });

    // Cross-caller credential lease rejection (Caller B trying to reference Caller A's lease)
    await expect(clientB.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionB.id,
      text: 'steal-lease',
      skill: { target, evidence: resolvedB.evidence! },
      leases: { credential: leaseA },
    })).rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'lease_not_found' });

    // Both independent callers succeed with their own isolated credentials and evidence
    const requestIdA = 'req-20261216-001';
    const { input: inputA } = await clientA.call('input.submit', {
      requestId: requestIdA,
      sessionId: sessionA.id,
      text: `/skill:other\n!\`node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'x')"\`\n\${KODAX_SESSION_ID} $&\n查询 2026-12 差旅报销`,
      skill: { target, evidence: resolvedA.evidence! },
      leases: { credential: leaseA },
    });
    const { run: runA } = await clientA.call('run.wait', { runId: inputA.runId!, timeoutMs: 30_000 });
    expect(runA.outcome?.status).toBe('completed');

    // The receipt address belongs to the Session, not to the submitting connection.
    const lookup = { sessionId: sessionA.id, inputId: requestIdA };
    expect(await clientB.call('input.get', lookup)).toEqual({ input: inputA });
    await expect(clientB.call('input.get', { ...lookup, sessionId: sessionB.id }))
      .rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'input_not_found' });
    await expect(clientB.call('input.submit', {
      requestId: requestIdA, sessionId: sessionA.id, text: 'other caller',
      skill: { target, evidence: resolvedB.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });
    const { input: inputB } = await clientB.call('input.submit', {
      requestId: requestIdA,
      sessionId: sessionB.id,
      text: 'caller-b-payload',
      skill: { target, evidence: resolvedB.evidence! },
      leases: { credential: leaseB },
    });
    const { run: runB } = await clientB.call('run.wait', { runId: inputB.runId!, timeoutMs: 30_000 });
    expect(runB.outcome?.status).toBe('completed');
    expect(inputB.runId).not.toBe(inputA.runId);

    // Verify strict isolation of credentials, content, and zero parameter injection
    expect(existsSync(markerFile)).toBe(false);
    expect(leaseACalls).toBe(1);
    expect(leaseBCalls).toBe(1);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.apiKey).toBe('secret-credential-alpha');
    expect(turns[0]!.messages).toContain('FINANCE_EXACT_BODY');
    expect(turns[0]!.messages).toContain('/skill:other');
    expect(turns[0]!.messages).toContain('${KODAX_SESSION_ID} $&');
    expect(turns[0]!.messages).not.toContain('DECOY_SKILL_MUST_NOT_RUN');
    expect(turns[1]!.apiKey).toBe('secret-credential-beta');
    expect(turns[1]!.messages).toContain('caller-b-payload');
  }, 60_000);

  it('enforces provenance dedup, ambiguity, invalid/reserved extension id degradation, shadowing bypass, spoofing rejection, and local user/project binding', async () => {
    const root = await createTempRoot('kodax-f344-s04-prov-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName, turns } = createScriptedProvider();
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });

    // 1. Same extension registering the exact same canonical path twice -> deduped (ready, NOT ambiguous)
    const dedupRoot = path.join(root, 'ext-dedup');
    writeSkill(path.join(dedupRoot, 'dedup-skill'), 'name: dedup-skill\ndescription: Deduped skill', 'DEDUP_EXT_BODY');
    writeFileSync(
      path.join(extDir, 'dedup.mjs'),
      [
        "export const id = 'org.example.dedup';",
        'export default function(api) {',
        `  api.registerSkillPath(${JSON.stringify(dedupRoot)});`,
        `  api.registerSkillPath(${JSON.stringify(path.join(dedupRoot, '.'))});`,
        '}',
      ].join('\n'),
      'utf8',
    );

    // 2. Two extensions claiming the same providerId + same key -> ambiguous
    const ambigRoot1 = path.join(root, 'ext-ambig-1');
    const ambigRoot2 = path.join(root, 'ext-ambig-2');
    writeSkill(path.join(ambigRoot1, 'collide-skill'), 'name: collide-skill\ndescription: Collide 1', 'COLLIDE_1');
    writeSkill(path.join(ambigRoot2, 'collide-skill'), 'name: collide-skill\ndescription: Collide 2', 'COLLIDE_2');
    writeFileSync(
      path.join(extDir, 'ambig-1.mjs'),
      `export const id = 'org.example.collide';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(ambigRoot1)}); }\n`,
      'utf8',
    );
    writeFileSync(
      path.join(extDir, 'ambig-2.mjs'),
      `export const id = 'org.example.collide';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(ambigRoot2)}); }\n`,
      'utf8',
    );

    // 3. Invalid id & reserved id ('kodax.builtin'): degrade gracefully (legacy tool + legacy skill still load, NEVER gain verified providerId)
    const reservedSkillRoot = path.join(root, 'ext-reserved');
    writeSkill(path.join(reservedSkillRoot, 'reserved-legacy-skill'), 'name: reserved-legacy-skill\ndescription: Legacy skill from reserved id ext');
    writeFileSync(
      path.join(extDir, 'reserved.mjs'),
      [
        "export const id = 'kodax.builtin';",
        'export default function(api) {',
        `  api.registerSkillPath(${JSON.stringify(reservedSkillRoot)});`,
        '  api.registerTool({',
        "    name: 'legacy_reserved_tool',",
        "    description: 'Still loaded when id is reserved',",
        "    sideEffect: 'readonly',",
        "    toClassifierInput: () => '',",
        "    input_schema: { type: 'object', properties: {} },",
        "    handler: async () => 'ok',",
        '  });',
        '}',
      ].join('\n'),
      'utf8',
    );

    const invalidSkillRoot = path.join(root, 'ext-invalid');
    writeSkill(path.join(invalidSkillRoot, 'invalid-legacy-skill'), 'name: invalid-legacy-skill\ndescription: Legacy skill from invalid id ext');
    writeFileSync(
      path.join(extDir, 'invalid.mjs'),
      [
        "export const id = 'INVALID ID!';",
        'export default function(api) {',
        `  api.registerSkillPath(${JSON.stringify(invalidSkillRoot)});`,
        '  api.registerTool({',
        "    name: 'legacy_invalid_tool',",
        "    description: 'Still loaded when id is invalid',",
        "    sideEffect: 'readonly',",
        "    toClassifierInput: () => '',",
        "    input_schema: { type: 'object', properties: {} },",
        "    handler: async () => 'ok',",
        '  });',
        '}',
      ].join('\n'),
      'utf8',
    );

    // 4. Project shadow over builtin `code-review` + spoofed frontmatter metadata.provider + local user & project skills
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'code-review'),
      'name: code-review\ndescription: Project shadow of builtin',
      'PROJECT_SHADOW_BODY',
    );
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'spoof-ext'),
      'name: spoof-ext\ndescription: Claims provider in frontmatter\nmetadata:\n  provider: org.example.spoof',
      'SPOOF_BODY',
    );
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'local-proj'),
      'name: local-proj\ndescription: Local project helper',
      'LOCAL_PROJECT_BODY',
    );
    writeSkill(
      path.join(home, 'skills', 'local-user'),
      'name: local-user\ndescription: Local user helper',
      'LOCAL_USER_BODY',
    );

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'headless-prov', version: '1.0.0', instanceId: 'prov-runner' },
    });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });

    // Degraded extensions loaded their legacy tools & skills safely
    const { items: tools } = await client.call('tool.list', { sessionId: session.id });
    expect(tools.some((t) => t.name === 'legacy_reserved_tool')).toBe(true);
    expect(tools.some((t) => t.name === 'legacy_invalid_tool')).toBe(true);
    const { items: listedSkills } = await client.call('skill.list', { sessionId: session.id });
    expect(listedSkills.some((s) => s.name === 'reserved-legacy-skill')).toBe(true);
    expect(listedSkills.some((s) => s.name === 'invalid-legacy-skill')).toBe(true);

    // Neither degraded extension can impersonate builtin or claim verified providerId
    expect(await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'builtin', key: 'reserved-legacy-skill' },
    })).toEqual({ state: 'not_found', scope: 'session' });
    await expect(client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'kodax.builtin', key: 'reserved-legacy-skill' },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

    // Same-extension duplicate canonical path deduped -> ready & executes
    const dedupTarget = { kind: 'skill' as const, origin: 'extension' as const, provider: 'org.example.dedup', key: 'dedup-skill' };
    const dedupResolved = await client.call('skill.resolve', { sessionId: session.id, target: dedupTarget });
    expect(dedupResolved.state).toBe('ready');
    const dedupSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: dedupTarget, evidence: dedupResolved.evidence! },
    });
    expect((await client.call('run.wait', { runId: dedupSubmit.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[0]!.messages).toContain('DEDUP_EXT_BODY');

    // Dual-extension same providerId + key -> ambiguous
    expect(await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.collide', key: 'collide-skill' },
    })).toEqual({ state: 'ambiguous', scope: 'session' });

    // Spoofed frontmatter metadata.provider -> not_found
    expect(await client.call('skill.resolve', {
      sessionId: session.id,
      target: { kind: 'skill', origin: 'extension', provider: 'org.example.spoof', key: 'spoof-ext' },
    })).toEqual({ state: 'not_found', scope: 'session' });

    // Shadowing bypass: builtin `code-review` hits builtin despite project `.kodax/skills/code-review`
    const builtinTarget = { kind: 'skill' as const, origin: 'builtin' as const, key: 'code-review' };
    const builtinResolved = await client.call('skill.resolve', { sessionId: session.id, target: builtinTarget });
    expect(builtinResolved.state).toBe('ready');
    expect(builtinResolved.resolved?.provenance).toEqual({ origin: 'builtin', provider: 'kodax.builtin', verification: 'verified' });
    const builtinSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: builtinTarget, evidence: builtinResolved.evidence! },
    });
    expect((await client.call('run.wait', { runId: builtinSubmit.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[1]!.messages).not.toContain('PROJECT_SHADOW_BODY');

    // Local user & project exact binding works (local_unverified) and forbids `provider`
    for (const [origin, key, token] of [
      ['user', 'local-user', 'LOCAL_USER_BODY'],
      ['project', 'local-proj', 'LOCAL_PROJECT_BODY'],
    ] as const) {
      await expect(client.call('skill.resolve', {
        sessionId: session.id,
        target: { kind: 'skill', origin, provider: 'org.example.forged', key },
      })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

      const target = { kind: 'skill' as const, origin, key };
      const res = await client.call('skill.resolve', { sessionId: session.id, target });
      expect(res.state).toBe('ready');
      expect(res.resolved?.provenance).toEqual({ origin, verification: 'local_unverified' });
      const sub = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        skill: { target, evidence: res.evidence! },
      });
      expect((await client.call('run.wait', { runId: sub.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
      expect(turns[turns.length - 1]!.messages).toContain(token);
    }
  }, 60_000);

  it('preserves v0.7.94 visibility vs eligibility matrix and enforces session.policy.skills', async () => {
    const root = await createTempRoot('kodax-f344-s04-v0794-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName, turns } = createScriptedProvider();

    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'hidden-menu-only'),
      'name: hidden-menu-only\ndescription: Hidden from menu, model allowed\nuser-invocable: false',
      'HIDDEN_MENU_MODEL_OK',
    );
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'manual-only'),
      'name: manual-only\ndescription: Visible in menu, model disabled\ndisable-model-invocation: true',
      'MANUAL_ONLY_BODY',
    );
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'hidden-explicit-only'),
      'name: hidden-explicit-only\ndescription: Hidden and model disabled, explicit still allowed\nuser-invocable: false\ndisable-model-invocation: true',
      'HIDDEN_EXPLICIT_ONLY_BODY',
    );

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'v0794-client', version: '1.0.0', instanceId: 'v0794-runner' },
    });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });

    // 1. user-invocable: false -> menuVisible: false, explicit: true, model: true; works via exact AND legacy /skill:
    const t1 = { kind: 'skill' as const, origin: 'project' as const, key: 'hidden-menu-only' };
    const r1 = await client.call('skill.resolve', { sessionId: session.id, target: t1 });
    expect(r1.state).toBe('ready');
    expect(r1.resolved?.menuVisible).toBe(false);
    expect(r1.resolved?.eligibility).toEqual({ explicit: true, model: true });
    const s1 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: t1, evidence: r1.evidence! },
    });
    expect((await client.call('run.wait', { runId: s1.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[0]!.messages).toContain('HIDDEN_MENU_MODEL_OK');
    // Also verify model skill catalog visibility: `hidden-menu-only` IS visible to model, while `manual-only` and `hidden-explicit-only` are NOT
    const fullTurn0Context = `${turns[0]!.system}\n${turns[0]!.messages}`;
    expect(fullTurn0Context).toContain('hidden-menu-only');
    expect(fullTurn0Context).not.toContain('<name>manual-only</name>');
    expect(fullTurn0Context).not.toContain('<name>hidden-explicit-only</name>');

    // Legacy /skill: invocation also succeeds
    const legacy1 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '/skill:hidden-menu-only',
    });
    expect((await client.call('run.wait', { runId: legacy1.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[1]!.messages).toContain('HIDDEN_MENU_MODEL_OK');

    // 2. disable-model-invocation: true -> menuVisible: true, explicit: true, model: false
    const t2 = { kind: 'skill' as const, origin: 'project' as const, key: 'manual-only' };
    const r2 = await client.call('skill.resolve', { sessionId: session.id, target: t2 });
    expect(r2.state).toBe('ready');
    expect(r2.resolved?.menuVisible).toBe(true);
    expect(r2.resolved?.eligibility).toEqual({ explicit: true, model: false });
    const s2 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: t2, evidence: r2.evidence! },
    });
    expect((await client.call('run.wait', { runId: s2.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[2]!.messages).toContain('MANUAL_ONLY_BODY');

    // 3. Hidden explicit-only (user-invocable: false + disable-model-invocation: true) -> ready & executes
    const t3 = { kind: 'skill' as const, origin: 'project' as const, key: 'hidden-explicit-only' };
    const r3 = await client.call('skill.resolve', { sessionId: session.id, target: t3 });
    expect(r3.state).toBe('ready');
    expect(r3.resolved?.menuVisible).toBe(false);
    expect(r3.resolved?.eligibility).toEqual({ explicit: true, model: false });
    const s3 = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: t3, evidence: r3.evidence! },
    });
    expect((await client.call('run.wait', { runId: s3.input.runId!, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');
    expect(turns[3]!.messages).toContain('HIDDEN_EXPLICIT_ONLY_BODY');

    // 4. session.policy.skills blocks with policy_blocked on resolve & forbidden on submit
    await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { skills: ['manual-only'] },
    });
    expect(await client.call('skill.resolve', { sessionId: session.id, target: t3 })).toEqual({
      state: 'policy_blocked',
      scope: 'session',
    });
    await expect(client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: t3, evidence: r3.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'forbidden', reason: 'skill_policy_blocked' });
    expect((await client.call('run.list', { sessionId: session.id })).items).toHaveLength(4);
  }, 60_000);

  it('rejects bundled script drift on exact run.recover while ordinary checkpoints stay compatible, blocks extension unload/replace, and avoids full-dir hashing on normal paths', async () => {
    const root = await createTempRoot('kodax-f344-s04-recover-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    // Skills with bundled scripts for exact vs ordinary recovery
    const exactSkillDir = path.join(workspace, '.kodax', 'skills', 'exact-rec');
    writeSkill(exactSkillDir, 'name: exact-rec\ndescription: Exact recovery skill', 'EXACT_REC_BODY');
    mkdirSync(path.join(exactSkillDir, 'scripts'), { recursive: true });
    const exactScript = path.join(exactSkillDir, 'scripts', 'helper.js');
    writeFileSync(exactScript, 'console.log("exact-v1");\n', 'utf8');

    const plainSkillDir = path.join(workspace, '.kodax', 'skills', 'plain-rec');
    writeSkill(plainSkillDir, 'name: plain-rec\ndescription: Ordinary recovery skill', 'PLAIN_REC_BODY');
    mkdirSync(path.join(plainSkillDir, 'scripts'), { recursive: true });
    const plainScript = path.join(plainSkillDir, 'scripts', 'helper.js');
    writeFileSync(plainScript, 'console.log("plain-v1");\n', 'utf8');

    // Extension for unload/replace checks
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    const extSkillRoot1 = path.join(root, 'ext-swap-1');
    const extSkillRoot2 = path.join(root, 'ext-swap-2');
    writeSkill(path.join(extSkillRoot1, 'swap-skill'), 'name: swap-skill\ndescription: Swap v1', 'SWAP_V1');
    writeSkill(path.join(extSkillRoot2, 'swap-skill'), 'name: swap-skill\ndescription: Swap v2', 'SWAP_V2');
    const swapExtFile = path.join(extDir, 'swap.mjs');
    writeFileSync(
      swapExtFile,
      `export const id = 'org.example.swap';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot1)}); }\n`,
      'utf8',
    );

    let pauseStartedResolve: (() => void) | undefined;
    let releasePauseTool: (() => void) | undefined;
    const pauseExtension = (api: KodaXExtensionAPI) => {
      api.registerTool({
        name: 'f344_pause_tool',
        description: 'Pauses cleanly at a tool boundary',
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        input_schema: { type: 'object', properties: {} },
        handler: async () => {
          pauseStartedResolve?.();
          await new Promise<void>((resolve) => { releasePauseTool = resolve; });
          return 'pause_tool_done';
        },
      });
    };

    let afterRestart = false;
    const { providerName, turns } = createScriptedProvider({
      onStream: async (_index, messages) => {
        const hasToolResult = messages.some((m) =>
          Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'),
        );
        if (!afterRestart && !hasToolResult) {
          return {
            textBlocks: [],
            thinkingBlocks: [],
            toolBlocks: [{ type: 'tool_use', id: `call_${Date.now()}_${Math.random()}`, name: 'f344_pause_tool', input: {} }],
            stopReason: 'tool_use',
          };
        }
        return {
          textBlocks: [{ type: 'text', text: afterRestart ? 'RESUMED_OK' : 'PLAIN_DONE' }],
          thinkingBlocks: [],
          toolBlocks: [],
          stopReason: 'end_turn',
        };
      },
    });

    const host1 = await createKodaXHost({ home, defaultProvider: providerName, extensions: [pauseExtension] });
    let host1Closed = false;
    cleanup.push(async () => { if (!host1Closed) await host1.close(); });
    const client1 = await host1.connect({
      client: { name: 'recover-runner', version: '1.0.0', instanceId: 'recover-1' },
    });
    let client1Closed = false;
    cleanup.push(async () => { if (!client1Closed) await client1.close(); });

    const { session: sessionExact } = await client1.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
    const { session: sessionPlain } = await client1.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
    const { session: sessionSwap } = await client1.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
    for (const sid of [sessionExact.id, sessionPlain.id, sessionSwap.id]) {
      await client1.call('session.settings.update', {
        requestId: createRequestId(),
        sessionId: sid,
        patch: { permissionMode: 'full-access', toolMode: 'direct' },
      });
    }

    // Part A: Normal skill.list, skill.get, and plain input.submit must NOT invoke computeSkillRevision
    revisionSpy.count = 0;
    await client1.call('skill.list', { sessionId: sessionPlain.id });
    await client1.call('skill.get', { sessionId: sessionPlain.id, name: 'plain-rec' });
    expect(revisionSpy.count).toBe(0);

    // Start ordinary /skill:plain-rec run (zero computeSkillRevision calls!) and pause at checkpoint
    const plainPauseStarted = new Promise<void>((resolve) => { pauseStartedResolve = resolve; });
    const plainSub = await client1.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionPlain.id,
      text: '/skill:plain-rec',
    });
    await plainPauseStarted;
    expect(revisionSpy.count).toBe(0);
    await client1.call('run.pause', { requestId: createRequestId(), runId: plainSub.input.runId!, reason: 'checkpoint plain' });
    releasePauseTool?.();
    await waitFor(async () => {
      const { run } = await client1.call('run.get', { runId: plainSub.input.runId! });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    // Start exact skill run (computes revision on resolve + admission) and pause at checkpoint
    const exactTarget = { kind: 'skill' as const, origin: 'project' as const, key: 'exact-rec' };
    const exactResolved = await client1.call('skill.resolve', { sessionId: sessionExact.id, target: exactTarget });
    expect(exactResolved.state).toBe('ready');
    expect(revisionSpy.count).toBeGreaterThan(0);

    const exactPauseStarted = new Promise<void>((resolve) => { pauseStartedResolve = resolve; });
    const exactSub = await client1.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionExact.id,
      skill: { target: exactTarget, evidence: exactResolved.evidence! },
    });
    await exactPauseStarted;
    await client1.call('run.pause', { requestId: createRequestId(), runId: exactSub.input.runId!, reason: 'checkpoint exact' });
    releasePauseTool?.();
    await waitFor(async () => {
      const { run } = await client1.call('run.get', { runId: exactSub.input.runId! });
      return run.waiting?.kind === 'paused' ? run : undefined;
    });

    // Part B: Extension replace & unload fail closed with 0 Runs
    const swapTarget = { kind: 'skill' as const, origin: 'extension' as const, provider: 'org.example.swap', key: 'swap-skill' };
    const swapRes1 = await client1.call('skill.resolve', { sessionId: sessionSwap.id, target: swapTarget });
    expect(swapRes1.state).toBe('ready');

    // Replace extension with a different skill root under the same providerId
    writeFileSync(
      swapExtFile,
      `export const id = 'org.example.swap';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot2)}); }\n`,
      'utf8',
    );
    await client1.call('extension.reload', { requestId: createRequestId() });
    await expect(client1.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionSwap.id,
      skill: { target: swapTarget, evidence: swapRes1.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required' });

    // Resolve again, then unload skill registration from extension & reload -> not_found / skill_not_found
    const swapRes2 = await client1.call('skill.resolve', { sessionId: sessionSwap.id, target: swapTarget });
    expect(swapRes2.state).toBe('ready');
    writeFileSync(
      swapExtFile,
      `export const id = 'org.example.swap';\nexport default function() {}\n`,
      'utf8',
    );
    await client1.call('extension.reload', { requestId: createRequestId() });
    await expect(client1.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionSwap.id,
      skill: { target: swapTarget, evidence: swapRes2.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'skill_not_found' });
    expect((await client1.call('run.list', { sessionId: sessionSwap.id })).items).toEqual([]);

    // Close Host 1, mutate bundled scripts/helper.js for BOTH exact and ordinary skills (leaving SKILL.md untouched)
    client1Closed = true;
    await client1.close();
    host1Closed = true;
    await host1.close();

    writeFileSync(exactScript, 'console.log("exact-tampered-v2");\n', 'utf8');
    writeFileSync(plainScript, 'console.log("plain-tampered-v2");\n', 'utf8');

    // Restart Host 2 and verify exact Run recovery rejects bundled script drift while ordinary Run recovers cleanly
    afterRestart = true;
    const host2 = await createKodaXHost({ home, defaultProvider: providerName, extensions: [pauseExtension] });
    cleanup.push(() => host2.close());
    const client2 = await host2.connect({
      client: { name: 'recover-runner', version: '1.0.0', instanceId: 'recover-2' },
    });
    cleanup.push(() => client2.close());

    const turnsBeforeRecover = turns.length;

    // Exact Run: run.recover + run.resume rejects because full computeSkillRevision changed on scripts/helper.js
    await client2.call('run.recover', { requestId: createRequestId(), runId: exactSub.input.runId! });
    await client2.call('run.resume', { requestId: createRequestId(), runId: exactSub.input.runId! });
    const exactAfter = await client2.call('run.wait', { runId: exactSub.input.runId!, timeoutMs: 30_000 });
    expect(exactAfter.run.outcome?.status).toBe('failed');
    expect(exactAfter.run.outcome?.failure?.code).toBe('skill_policy_restore_failed');
    expect(turns.length).toBe(turnsBeforeRecover);

    // Ordinary non-exact Run: run.recover + run.resume succeeds unaffected
    await client2.call('run.recover', { requestId: createRequestId(), runId: plainSub.input.runId! });
    await client2.call('run.resume', { requestId: createRequestId(), runId: plainSub.input.runId! });
    const plainAfter = await client2.call('run.wait', { runId: plainSub.input.runId!, timeoutMs: 30_000 });
    expect(plainAfter.run.outcome?.status).toBe('completed');
    expect(plainAfter.run.outcome?.finalText).toBe('RESUMED_OK');
  }, 60_000);

  it('recovers accepted leased exact receipts via input.get after lease revocation, edit, reload, disconnect/reconnect, and Host restart', async () => {
    const root = await createTempRoot('kodax-f344-s04-lease-rec-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName } = createScriptedProvider({ brokerCredential: true });

    const extSkillRoot = path.join(root, 'ext-lease');
    const skillDir = path.join(extSkillRoot, 'leased-skill');
    writeSkill(skillDir, 'name: leased-skill\ndescription: Leased skill', 'LEASED_V1');
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'leased.mjs'),
      `export const id = 'org.example.leased';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot)}); }\n`,
      'utf8',
    );

    const host1 = await createKodaXHost({ home, defaultProvider: providerName });
    let host1Closed = false;
    cleanup.push(async () => { if (!host1Closed) await host1.close(); });
    const client1 = await host1.connect({
      client: { name: 'lease-recovery', version: '1.0.0', instanceId: 'lease-rec-1' },
    });
    let client1Closed = false;
    cleanup.push(async () => { if (!client1Closed) await client1.close(); });

    const leaseId = createRequestId();
    await client1.call('lease.register', { requestId: leaseId, kind: 'credential', providers: [providerName] });
    client1.answerLeaseRequests(async () => 'leased-secret-1');

    const { session } = await client1.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    const target = { kind: 'skill' as const, origin: 'extension' as const, provider: 'org.example.leased', key: 'leased-skill' };
    const resolved = await client1.call('skill.resolve', { sessionId: session.id, target });
    expect(resolved.state).toBe('ready');

    const requestId = 'req-leased-exact-001';
    const submitted = await client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'batch-1',
      skill: { target, evidence: resolved.evidence! },
      leases: { credential: leaseId },
    });
    const runId = submitted.input.runId!;
    expect((await client1.call('run.wait', { runId, timeoutMs: 30_000 })).run.outcome?.status).toBe('completed');

    // Revoke the lease, edit SKILL.md, reload extension, and disconnect client1
    await client1.call('lease.revoke', { requestId: createRequestId(), kind: 'credential', leaseId });
    writeSkill(skillDir, 'name: leased-skill\ndescription: Leased skill', 'LEASED_V2');
    await client1.call('extension.reload', { requestId: createRequestId() });
    client1Closed = true;
    await client1.close();

    // Reconnect a fresh client without the revoked lease -> input.get recovers original receipt unconditionally
    const client1b = await host1.connect({
      client: { name: 'lease-recovery', version: '1.0.0', instanceId: 'lease-rec-2' },
    });
    let client1bClosed = false;
    cleanup.push(async () => { if (!client1bClosed) await client1b.close(); });
    const gotAfterDisconnect = await client1b.call('input.get', { sessionId: session.id, inputId: requestId });
    expect(gotAfterDisconnect.input).toMatchObject({ id: requestId, state: 'submitted', runId });
    expect((await client1b.call('run.list', { sessionId: session.id })).items).toHaveLength(1);

    client1bClosed = true;
    await client1b.close();
    host1Closed = true;
    await host1.close();

    // Host restart -> input.get STILL recovers original receipt without any active lease or evidence
    const host2 = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host2.close());
    const client2 = await host2.connect({
      client: { name: 'lease-recovery', version: '1.0.0', instanceId: 'lease-rec-3' },
    });
    cleanup.push(() => client2.close());

    const gotAfterRestart = await client2.call('input.get', { sessionId: session.id, inputId: requestId });
    expect(gotAfterRestart.input).toMatchObject({ id: requestId, state: 'submitted', runId });
    expect((await client2.call('run.list', { sessionId: session.id })).items).toHaveLength(1);
  }, 60_000);

  it('maintains bidirectional rev 8 <-> rev 9 compatibility and rejects forced rev 8 input.submit({ skill }) with invalid_params and 0 Runs', async () => {
    const root = await createTempRoot('kodax-f344-s04-compat-');
    const home = path.join(root, 'home');
    const workspaceRoot = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });

    const { providerName, turns } = createScriptedProvider();
    writeSkill(
      path.join(workspaceRoot, '.kodax', 'skills', 'legacy-compat'),
      'name: legacy-compat\ndescription: Legacy name-based skill',
      'LEGACY_COMPAT_BODY',
    );

    // Part A: rev 8 client talking to real rev 9 Host
    const runtime = await createKodaXHostRuntime({ configHome: home, defaultProvider: providerName });
    cleanup.push(() => runtime.close());
    const workspace = createHostWorkspace(workspaceRoot);

    const { url: rev9HostUrl } = await startWsServer((socket) => {
      const peer = createRuntimeDaemonHostRpcPeer({
        protocol: hostRpcProtocol,
        dispatcher: { authToken: 'secret', role: 'owner', runtime },
        limits: { maxFrameBytes: 1024 * 1024 },
        workspace,
        send: (frame) => socket.send(frame),
        disconnect: () => socket.close(),
        congested: () => false,
      });
      socket.on('message', (data) => peer.receive(data.toString('utf8')));
      socket.on('close', () => peer.close());
    });

    // Open a raw rev 8 WebSocket RPC session against the rev 9 Host
    const rawRev8 = await new Promise<{
      request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;
      close: () => void;
    }>((resolve, reject) => {
      const ws = new NodeWebSocket(`${rev9HostUrl.replace('http', 'ws')}/v2`);
      const pending = new Map<number, { ok: (v: Record<string, unknown>) => void; fail: (e: unknown) => void }>();
      let nextId = 1;
      ws.on('message', (data) => {
        const parsed = parseHostRpcFrame(data.toString('utf8'));
        if (parsed.kind === 'success' && typeof parsed.message.id === 'number') {
          pending.get(parsed.message.id)?.ok(parsed.message.result as Record<string, unknown>);
          pending.delete(parsed.message.id);
        } else if (parsed.kind === 'failure' && typeof parsed.message.id === 'number') {
          pending.get(parsed.message.id)?.fail(parsed.message.error);
          pending.delete(parsed.message.id);
        }
      });
      ws.on('error', reject);
      ws.on('open', () => {
        const api = {
          request: (method: string, params: Record<string, unknown> = {}) =>
            new Promise<Record<string, unknown>>((ok, fail) => {
              const id = nextId++;
              pending.set(id, { ok, fail });
              ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
            }),
          close: () => ws.close(),
        };
        cleanup.push(() => api.close());
        resolve(api);
      });
    });

    const rev8Handshake = await rawRev8.request('initialize', {
      protocol: 'kodax/2',
      revision: 8,
      client: { name: 'legacy-rev8-client', version: '0.7.99', instanceId: 'rev8-client-1' },
      auth: { scheme: 'ipc', token: 'secret' },
    });
    expect(rev8Handshake.revision).toBe(8);

    // Legacy name-based flow works on rev 9 Host
    const created = await rawRev8.request('session.create', { requestId: createRequestId(), project: '.' }) as { session: { id: string } };
    const listed = await rawRev8.request('skill.list', { sessionId: created.session.id }) as { items: Array<{ name: string }> };
    expect(listed.items.some((item) => item.name === 'legacy-compat')).toBe(true);

    const legacySubmit = await rawRev8.request('input.submit', {
      requestId: createRequestId(),
      sessionId: created.session.id,
      text: '/skill:legacy-compat',
    }) as { input: { runId: string } };
    const legacyWait = await rawRev8.request('run.wait', { runId: legacySubmit.input.runId, timeoutMs: 30_000 }) as {
      run: { outcome?: { status: string } };
    };
    expect(legacyWait.run.outcome?.status).toBe('completed');
    expect(turns[0]!.messages).toContain('LEGACY_COMPAT_BODY');

    // Sending rev 9 `skill` over a rev 8 negotiated link fails with invalid_params and 0 extra Runs
    await expect(rawRev8.request('input.submit', {
      requestId: createRequestId(),
      sessionId: created.session.id,
      skill: {
        target: { kind: 'skill', origin: 'project', key: 'legacy-compat' },
        evidence: 'skv1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    })).rejects.toMatchObject({ data: { kodaxCode: 'invalid_params', reason: 'exact_skill_unsupported' } });
    expect((await rawRev8.request('run.list', { sessionId: created.session.id }) as { items: unknown[] }).items).toHaveLength(1);

    // Part B: rev 9 client (`connectKodaXHost`) talking to a rev 8 stub Host (z.strictObject without `skill` & without `skill.resolve`)
    let rev8StubRuns = 0;
    const rev8InputSubmitParams = hostCommandParams({
      sessionId: z.string().min(1).max(256),
      text: z.string().regex(/\S/),
    });

    const { url: rev8StubUrl } = await startWsServer((socket) => {
      socket.on('message', (data) => {
        const parsed = parseHostRpcFrame(data.toString('utf8'));
        if (parsed.kind !== 'request') return;
        const { id, method, params } = parsed.message;
        if (method === 'initialize') {
          const clientRev = typeof params?.revision === 'number' ? params.revision : 8;
          socket.send(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: {
              protocol: 'kodax/2',
              revision: Math.min(clientRev, 8),
              role: 'user',
              subject: 'person',
              host: { id: 'rev8-stub-host', version: '0.7.99-stub' },
              methods: ['ping', 'input.submit'],
              features: [],
              locks: [],
              limits: { maxFrameBytes: 64 * 1024, idleTimeoutMs: 60_000 },
            },
          }));
          return;
        }
        if (method === 'ping') {
          socket.send(JSON.stringify({ jsonrpc: '2.0', id, result: {} }));
          return;
        }
        if (method === 'input.submit') {
          const check = rev8InputSubmitParams.safeParse(params);
          if (!check.success) {
            socket.send(JSON.stringify({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32602,
                message: 'Invalid params: unknown key "skill".',
                data: { kodaxCode: 'invalid_params', reason: 'invalid_params', retryable: false },
              },
            }));
            return;
          }
          rev8StubRuns += 1;
          socket.send(JSON.stringify({
            jsonrpc: '2.0',
            id,
            result: { input: { id: check.data.requestId, state: 'submitted', runId: 'run-1' } },
          }));
          return;
        }
        socket.send(JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Unknown method: ${method}`,
            data: { kodaxCode: 'method_not_found', reason: 'method_not_found', retryable: false },
          },
        }));
      });
    });

    const rev9ClientOnRev8Host = await connectKodaXHost({
      url: rev8StubUrl,
      client: { name: 'rev9-headless', version: '1.0.0', instanceId: 'rev9-on-rev8' },
    });
    cleanup.push(() => rev9ClientOnRev8Host.close());

    // Rev 9 client probes handshake and detects unsupported rev 8 Host cleanly
    expect(rev9ClientOnRev8Host.handshake.revision).toBe(8);
    expect(rev9ClientOnRev8Host.handshake.methods).not.toContain('skill.resolve');

    // Even if a caller forces input.submit({ skill }) to the rev 8 Host, z.strictObject rejects with invalid_params and 0 Runs
    await expect(rev9ClientOnRev8Host.call('input.submit', {
      requestId: createRequestId(),
      sessionId: 'sess-1',
      text: 'hello',
      skill: {
        target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
        evidence: 'skv1_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    expect(rev8StubRuns).toBe(0);
  }, 60_000);

  it('rejects cross-subject idempotent replay of an accepted exact-skill requestId while letting the same subject recover its receipt on reconnect', async () => {
    const root = await createTempRoot('kodax-f344-s04-replay-');
    const home = path.join(root, 'home');
    const workspaceRoot = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });

    const { providerName, turns } = createScriptedProvider();
    writeSkill(
      path.join(workspaceRoot, '.kodax', 'skills', 'audit-check'),
      'name: audit-check\ndescription: Audit replay isolation',
      'AUDIT_REPLAY_BODY [$ARGUMENTS]',
    );

    const runtime = await createKodaXHostRuntime({
      configHome: home,
      defaultProvider: providerName,
    });
    cleanup.push(() => runtime.close());
    const workspace = createHostWorkspace(workspaceRoot);

    const { url: hostUrl } = await startWsServer((socket) => {
      const peer = createRuntimeDaemonHostRpcPeer({
        protocol: hostRpcProtocol,
        dispatcher: {
          role: 'service',
          runtime,
        },
        authenticate: async (auth) => {
          if (auth?.scheme === 'jwt' && auth.token === 'jwt-caller-a') {
            return { role: 'service', subject: 'caller-a', expiresAt: Date.now() + 600_000 };
          }
          if (auth?.scheme === 'jwt' && auth.token === 'jwt-caller-b') {
            return { role: 'service', subject: 'caller-b', expiresAt: Date.now() + 600_000 };
          }
          throw new HostProtocolError('unauthorized', 'Unknown test credential', { reason: 'invalid_credential' });
        },
        limits: { maxFrameBytes: 1024 * 1024 },
        workspace,
        send: (frame) => socket.send(frame),
        disconnect: () => socket.close(),
        congested: () => false,
      });
      socket.on('message', (data) => peer.receive(data.toString('utf8')));
      socket.on('close', () => peer.close());
    });

    const clientA = await connectKodaXHost({
      url: hostUrl,
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a-1' },
      credential: () => 'jwt-caller-a',
    });
    cleanup.push(() => clientA.close());

    const clientB = await connectKodaXHost({
      url: hostUrl,
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-b-1' },
      credential: () => 'jwt-caller-b',
    });
    cleanup.push(() => clientB.close());

    const { session } = await clientA.call('session.create', {
      requestId: createRequestId(),
      project: '.',
    });

    const target = { kind: 'skill' as const, origin: 'project' as const, key: 'audit-check' };
    const resolvedA = await clientA.call('skill.resolve', { sessionId: session.id, target });
    expect(resolvedA.state).toBe('ready');

    const sharedRequestId = 'req-replay-exact-001';
    const submitPayload = {
      requestId: sharedRequestId,
      sessionId: session.id,
      text: 'quarter-4',
      skill: { target, evidence: resolvedA.evidence! },
    };

    const first = await clientA.call('input.submit', submitPayload);
    expect(first.input.state).toBe('submitted');
    expect(first.input.runId).toBeDefined();
    const waited = await clientA.call('run.wait', { runId: first.input.runId!, timeoutMs: 30_000 });
    expect(waited.run.outcome?.status).toBe('completed');
    expect(turns).toHaveLength(1);

    // Different subject replaying caller-a's accepted requestId + identical payload MUST be refused
    await expect(clientB.call('input.submit', submitPayload))
      .rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    // Same subject on the same connection recovers its own receipt with 0 extra runs
    expect(await clientA.call('input.submit', submitPayload)).toEqual(first);

    // Same subject reconnecting with a new client instance recovers its own receipt with 0 extra runs
    const clientAReconnected = await connectKodaXHost({
      url: hostUrl,
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a-2' },
      credential: () => 'jwt-caller-a',
    });
    cleanup.push(() => clientAReconnected.close());
    expect(await clientAReconnected.call('input.submit', submitPayload)).toEqual(first);
    expect(turns).toHaveLength(1);
  }, 60_000);
});
