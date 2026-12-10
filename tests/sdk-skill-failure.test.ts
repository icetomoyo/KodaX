import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createKodaXRuntime, type RuntimeEvent } from "./runtime-fixture.js";
import { connectTestHost } from './repl-v2-host.js';
import type { KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

// A v2 client cannot send a Skill invocation, so the engine starts these Runs;
// the v2 Host projects the failure each one ended with.
it('keeps local Skill failures for the engine and a v2 client, then executes after trusted registration', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-skill-daemon-failure-'));
  const project = path.join(root, 'project');
  const privateSkills = path.join(root, 'main', '.kodax', 'skills');
  const name = 'draft-response';
  const skill = '---\nname: draft-response\ndescription: Draft a response\nallowed-tools: Read\n---\nDraft a short response.\n';
  const requests: string[] = [];
  let providerOutcome: 'success' | 'network' | 401 | 429 = 'success';
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    request.resume();
    request.on('end', () => {
      if (providerOutcome === 'network') { response.destroy(); return; }
      if (providerOutcome !== 'success') {
        response.writeHead(providerOutcome, { 'content-type': 'application/json', 'retry-after': '0' });
        response.end(JSON.stringify({ error: { code: 'skill_not_found',
          message: 'Upstream Skill text must not be classified as a local Skill failure.' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = [{ role: 'assistant', content: 'Draft complete.' }, {}].map((delta, index) => ({
        id: 'skill-test', object: 'chat.completion.chunk', created: 1, model: 'skill-model',
        choices: [{ index: 0, delta, finish_reason: index === 0 ? null : 'stop' }],
      }));
      response.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n');
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not bind fixture Provider.');
  vi.stubEnv('KODAX_SKILL_FAILURE_TEST_KEY', 'test-only');
  let engine: Awaited<ReturnType<typeof createKodaXRuntime>> | undefined;
  let main: Awaited<ReturnType<typeof createKodaXRuntime>> | undefined;
  let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    await mkdir(project, { recursive: true });
    await mkdir(path.join(privateSkills, name), { recursive: true });
    await writeFile(path.join(privateSkills, name, 'SKILL.md'), skill);
    await mkdir(path.join(root, '.kodax'), { recursive: true });
    await writeFile(path.join(root, '.kodax', 'config.json'), JSON.stringify({
      provider: 'skill-fixture', model: 'skill-model',
      customProviders: [{ name: 'skill-fixture', protocol: 'openai',
        baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_SKILL_FAILURE_TEST_KEY', model: 'skill-model' }],
    }));
    main = await createKodaXRuntime({ homeDir: path.join(root, 'main'), sharedDaemonHost: true });
    const prepared = await main.invocations.prepareSkill({ projectRoot: project, name });
    expect(prepared.kind).toBe('prepared');
    if (prepared.kind !== 'prepared') throw new Error('Main did not discover fixture Skill.');
    expect(prepared.invocation.skillInvocation.runtimePolicy.enforceAtRuntime).toBe(true);

    engine = await createKodaXRuntime({ homeDir: root, sharedDaemonHost: true });
    const paths = resolveRuntimeDaemonPaths(root);
    const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: engine.identity.runtimeId, pid: process.pid, createdAt: engine.identity.startedAt });
    if (!lock) throw new Error('Could not acquire the Skill failure Host.');
    const endpoint = process.platform === 'win32'
      ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-skill-failure-${randomUUID()}` }
      : { kind: 'unix' as const, path: path.join(root, 'host.sock') };
    host = await startRuntimeDaemonHost({ runtime: engine, paths, lock, endpoint });
    client = await connectTestHost(host, paths);
    const session = await engine.sessions.create({ projectPath: project });
    await engine.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
    const input = { sessionId: session.id, prompt: prepared.invocation.prompt,
      options: { context: { skillInvocation: prepared.invocation.skillInvocation },
        timeouts: { llm: { maxRetryDelaySec: 0.01 } } } };
    const failures: RuntimeEvent[] = [];
    const subscription = engine.events.subscribe({ sessionId: session.id, type: ['run.failed'] }, event => failures.push(event));
    try {
      const run = await engine.runs.start(input);
      const result = await run.result;
      expect(requests).toHaveLength(0);
      const detail = { failureKind: 'local_execution', stage: 'skill_load',
        providerErrorCode: 'skill_not_found', skillName: name };
      expect(result).toMatchObject({ phase: 'failed', failureDetail: detail,
        terminal: { kind: 'failed', failureKind: 'local_execution' } });
      expect(result.error?.message).toContain(name);
      expect(result.error?.message).toContain('trusted discovery sources');
      expect(result.error?.message).not.toContain('Provider');
      expect(JSON.stringify(result.failureDetail)).not.toContain(root);
      expect(JSON.stringify(result.failureDetail)).not.toContain('private-main-registration');
      await expect(engine.runs.get(run.runId)).resolves.toMatchObject({ failureDetail: detail });
      await expect.poll(() => failures.length, { timeout: 15_000 }).toBe(1);
      expect(JSON.stringify(failures)).toContain('skill_not_found');
      expect(JSON.stringify(await engine.sessions.diagnostics({ sessionId: session.id }))).toContain('skill_not_found');
      const { run: projected } = await client.call('run.get', { runId: run.runId });
      expect(projected.outcome).toMatchObject({ status: 'failed', failure: {
        kind: 'local_execution', stage: 'skill_load', code: 'skill_not_found', skillName: name } });
      expect(JSON.stringify(projected.outcome?.failure)).not.toContain(root);

      await mkdir(path.join(project, '.kodax', 'skills', name), { recursive: true });
      await writeFile(path.join(project, '.kodax', 'skills', name, 'SKILL.md'), skill);
      const next = await engine.runs.start(input);
      await expect(next.result).resolves.toMatchObject({ phase: 'completed' });
      expect(requests.length).toBeGreaterThan(0);

      for (const [outcome, failureKind, providerErrorCode] of [
        [401, 'auth', 'authentication_failed'],
        [429, 'rate_limit', 'rate_limited'],
        ['network', 'network', 'network_error'],
      ] as const) {
        providerOutcome = outcome;
        const before = requests.length;
        const failed = await engine.runs.start(input);
        const providerFailure = await failed.result;
        expect(requests.length).toBeGreaterThan(before);
        expect(providerFailure).toMatchObject({ phase: 'failed',
          failureDetail: { failureKind, stage: outcome === 401 ? 'credential' : 'transport', providerErrorCode } });
        expect(providerFailure.failureDetail).not.toHaveProperty('skillName');
        expect(providerFailure.failureDetail?.safeMessage).not.toContain('Upstream Skill');
        const { run: projectedFailure } = await client.call('run.get', { runId: failed.runId });
        expect(projectedFailure.outcome?.failure).toMatchObject({ kind: failureKind, code: providerErrorCode,
          ...(outcome === 'network' ? {} : { httpStatus: outcome }) });
        expect(projectedFailure.outcome?.failure).not.toHaveProperty('skillName');
      }
    } finally { await subscription.close(); }
  } finally {
    client?.close();
    await host?.close();
    await engine?.close();
    await main?.close();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
