/**
 * What stays on the v1 product client until T15 removes it with the feature:
 * Auto-mode statistics, the reason a compaction did nothing, and the legacy
 * Memory controller. The other domain calls are tested over v2 in
 * sdk-client.domains-v2.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
  type KodaXToolDefinition, type KodaXReasoningRequest, type KodaXProviderStreamOptions,
} from '@kodax-ai/llm';
import { connectKodaXClient } from '@kodax-ai/kodax/client';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { createReplRuntimeAutoModeControl } from '../tests/repl-v1-auto-mode-control.js';
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';

let requests: KodaXMessage[][] = [];
let requestOptions: { system: string; model?: string; sidecar: boolean; ephemeralSuffix?: string }[] = [];
let onProviderRequest: ((messages: KodaXMessage[]) => Promise<void>) | undefined;
class DomainProvider extends KodaXBaseProvider {
  readonly name = 'product-domains-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_DOMAINS_TEST_KEY', model: 'product-domains-test', supportsThinking: false,
  };
  async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[], system: string, _reasoning?: boolean | KodaXReasoningRequest, options?: KodaXProviderStreamOptions): Promise<KodaXStreamResult> {
    requests.push(structuredClone(messages));
    const sidecar = _tools.some(tool => tool.name === 'emit_sidecar_verdict');
    requestOptions.push({ system, model: options?.modelOverride, sidecar, ephemeralSuffix: options?.ephemeralSuffix?.content });
    if (sidecar) return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'sidecar-accept', name: 'emit_sidecar_verdict', input: { verdict: 'accept' } }], stopReason: 'tool_use' };
    await onProviderRequest?.(messages);
    return { textBlocks: [{ type: 'text', text: 'The user is preparing a release. Preserve the release gate decisions and the supplied evidence. Run the agreed checks before shipping and retain any unresolved verification requirements.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;
let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>>;
let first: Awaited<ReturnType<typeof connectKodaXClient>>;
let second: Awaited<ReturnType<typeof connectKodaXClient>>;
let endpointPath: string;

beforeEach(async () => {
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-domains-'));
  requests = [];
  requestOptions = [];
  onProviderRequest = undefined;
  registerModelProvider('product-domains-test', () => new DomainProvider());
  vi.stubEnv('KODAX_PRODUCT_DOMAINS_TEST_KEY', 'test-only');
  vi.stubEnv('KODAX_HOME', path.join(homeDir, '.kodax'));
  runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'product-domains-test' });
  const paths = resolveRuntimeDaemonPaths(homeDir);
  const lock = tryAcquireRuntimeDaemonLock(paths, {
    runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
  });
  if (!lock) throw new Error('Could not acquire isolated domains Host.');
  endpointPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\kodax-domains-${randomUUID()}`
    : path.join(homeDir, 'host.sock');
  const endpoint = process.platform === 'win32'
    ? { kind: 'pipe' as const, path: endpointPath }
    : { kind: 'unix' as const, path: endpointPath };
  host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
  first = await connectKodaXClient({ homeDir, endpoint: endpointPath, clientInfo: { name: 'domain-test', instanceId: 'first' } });
  second = await connectKodaXClient({ homeDir, endpoint: endpointPath, clientInfo: { name: 'domain-test', instanceId: 'second' } });
});

afterEach(async () => {
  await Promise.all([first?.disconnect(), second?.disconnect()]);
  await host?.close();
  await runtime?.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

it('reads the same active Auto diagnostics through Product after the CLI control switches to Auto', async () => {
  const session = await first.sessions.create({ projectPath: homeDir });
  const control = createReplRuntimeAutoModeControl(second);
  await control.syncSettings?.(session.id, 'auto', {});
  expect(await first.sessions.getSettings(session.id)).toMatchObject({ permissionMode: 'auto' });
  let release: (() => void) | undefined;
  const held = new Promise<void>(resolve => { release = resolve; });
  let markEntered = () => {};
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  onProviderRequest = () => { markEntered(); return held; };
  try {
    const accepted = await first.inputs.submit({ sessionId: session.id, inputId: 'auto-diagnostic', text: 'Wait for diagnostic inspection.' });
    await entered;
    expect(requests.length).toBeGreaterThan(0);
    expect(await first.sessions.getAutoModeStats(session.id)).toMatchObject({
      classifierHealth: 'healthy', denials: { consecutive: 0, cumulative: 0 }, breaker: { timestamps: [] },
    });
    expect(await second.sessions.getAutoModeStats(session.id)).toEqual(await first.sessions.getAutoModeStats(session.id));
    release?.();
    await first.runs.await(accepted.runId!);
    await control.syncSettings?.(session.id, 'plan', {});
    expect(await first.sessions.getSettings(session.id)).toMatchObject({ permissionMode: 'plan' });
  } finally { release?.(); }
});

it('compacts through the product client with custom instructions and shared committed lineage', async () => {
  const session = await first.sessions.create({ projectPath: homeDir });
  await first.sessions.updateSettings(session.id, { provider: 'product-domains-test', permissionMode: 'full-access' });
  expect(await first.sessions.compact(session.id)).toMatchObject({ compacted: false, reason: 'no compaction needed' });
  for (let index = 0; index < 3; index += 1) {
    const accepted = await first.inputs.submit({ sessionId: session.id, inputId: `warmup-${index}`, text: `Release decision ${index}. ` + 'Evidence for the release. '.repeat(600) });
    await first.runs.await(accepted.runId!);
  }
  await first.sessions.updateSettings(session.id, { compactionTriggerTokens: 5_000 });
  const compacted = await first.sessions.compact(session.id, { customInstructions: 'Keep the release gate decisions verbatim.' });
  expect(compacted.compacted, compacted.reason).toBe(true);
  expect(compacted.tokensBefore).toBeGreaterThan(0);
  expect(compacted.tokensAfter).toBeGreaterThan(0);
  const reachedProvider = requests.some((messages) => JSON.stringify(messages).includes('Keep the release gate decisions verbatim.'))
    || requestOptions.some((opts) => opts.ephemeralSuffix?.includes('Keep the release gate decisions verbatim.') === true);
  expect(reachedProvider).toBe(true);
  expect((await second.sessions.readLineage(session.id))?.entries.some((entry) => entry.type === 'compaction')).toBe(true);
  expect((await second.sessions.readHistory(session.id)).items.length).toBeGreaterThan(0);
}, 60_000);

it('manages project Memory through both clients and rejects stale approval and forget previews', async () => {
  const plane = await first.memory.forProject(homeDir);
  const other = await second.memory.forProject(homeDir);
  expect(await plane.rebuild()).toMatchObject({ status: 'missing-dir' });
  expect(await plane.listReviews()).toEqual([]);
  expect(typeof plane.reviewerProviderConfigured()).toBe('boolean');
  await plane.controller.remember({ statement: 'Deploy on Fridays.', claimKind: 'policy', claimKey: 'deploy.window' });
  const refs = await other.controller.listRefs({ kinds: ['memdir'], lifecycles: ['active', 'trusted'] });
  expect(refs).toHaveLength(1);
  const before = await other.controller.readRef(refs[0]!);
  expect(before.body).toContain('Deploy on Fridays.');
  // Incoming client paths are hints: Host resolves the exact identity again.
  expect(await other.controller.readRef({ ...refs[0]!, storageUri: path.join(homeDir, 'unrelated.txt') }))
    .toMatchObject({ body: before.body, bodyFingerprint: before.bodyFingerprint });
  await plane.controller.remember({ statement: 'Never deploy on Fridays.', claimKind: 'policy', claimKey: 'deploy.window' });
  const inbox = await other.controller.listInbox();
  expect(inbox).toHaveLength(1);
  const preview = await other.controller.showProposal(inbox[0]!.id);
  if (!preview) throw new Error('Expected a conflicting Memory proposal.');
  const target = preview.targetRefs.find((ref) => ref.storageUri !== undefined)?.storageUri;
  if (!target) throw new Error('Expected proposal target file.');
  // An editor can change the file after either UI has shown the preview.
  await appendFile(target, '\nEdited after preview.');
  expect(await plane.controller.approveProposal(preview.id, preview.expectedFingerprints, preview.revision)).toMatchObject({ applied: false });
  expect(await plane.controller.forgetRef(refs[0]!.id, before.bodyFingerprint)).toMatchObject({ acknowledged: false });
  const current = await other.controller.showProposal(preview.id);
  if (!current) throw new Error('Expected pending proposal after stale approval.');
  expect(await other.controller.rejectProposal(current.id, 'Keep the edited policy.', current.revision)).toMatchObject({ rejected: true });
  const latest = await other.controller.readRef(refs[0]!);
  await plane.controller.forgetRef(refs[0]!.id, latest.bodyFingerprint);
  expect(await other.controller.listRefs({ kinds: ['memdir'], lifecycles: ['active', 'trusted'] })).toEqual([]);
  const topic = path.join(plane.memoryRoot, 'release.md');
  const topicBody = '---\nname: Release\ndescription: Release policy\ntype: policy\n---\nRun checks.';
  await writeFile(topic, topicBody);
  expect(await plane.rebuild()).toMatchObject({ status: 'rebuilt', entryCount: 1 });
  expect(await readFile(topic, 'utf8')).toBe(topicBody);
  expect(await plane.ensureOpenTarget(plane.entrypointPath)).toBe(plane.entrypointPath);
  await expect(plane.ensureOpenTarget(homeDir)).rejects.toThrow(/escapes the project memory root/);
}, 60_000);
