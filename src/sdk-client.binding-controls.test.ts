import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { isNoteReflectionRequest } from '../tests/note-reflection-request.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

function gate() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

/**
 * A loopback provider whose answers the test releases one by one, two Skills,
 * and a Session whose policy runs inputs through `default-method`.
 */
async function controlsFixture() {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-binding-controls-'));
  const configHome = path.join(homeDir, '.kodax');
  const requests: string[] = [];
  const firstRequest = gate();
  const responseGates = [firstRequest];
  const releases = [firstRequest.release];
  const wire = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += String(chunk);
    // Host memory reflects on a finished Run in the background; only the Runs' own requests count.
    if (!isNoteReflectionRequest(body)) {
      const index = requests.push(body) - 1;
      await responseGates[index]?.promise;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback fixture port.');
  for (const name of ['default-method', 'explicit-method']) {
    const directory = path.join(configHome, 'skills', name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture method.\n---\nMETHOD-${name} $ARGUMENTS`);
  }
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{ name: 'controls-fixture', protocol: 'openai',
    baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_BINDING_CONTROLS_KEY', model: 'fixture' }] }));
  vi.stubEnv('KODAX_BINDING_CONTROLS_KEY', 'fixture-only');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  const close = async () => {
    for (const release of releases) release();
    client?.close();
    await host?.close();
    await runtime.close();
    vi.unstubAllEnvs();
    wire.closeAllConnections();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  try {
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const lock = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
    });
    if (!lock) throw new Error('Could not acquire the binding controls Host.');
    const endpoint = process.platform === 'win32'
      ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-binding-controls-${randomUUID()}` }
      : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
    host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
    client = await connectTestHost(host, paths);
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir,
      surface: 'partner', policy: { defaultSkill: { name: 'default-method' } } });
    await runtime.sessions.updateSettings(session.id, { provider: 'controls-fixture', model: 'fixture', workMode: 'agent', permissionMode: 'full-access' });
    const v2 = client;
    return { runtime, client: v2, sessionId: session.id, requests, firstRequest, configHome, close,
      holdNextResponse() { const pending = gate(); responseGates[requests.length] = pending; releases.push(pending.release); return pending; },
      submit(requestId: string, text: string, delivery?: 'after_turn' | 'redirect', targetRunId?: string) {
        return v2.call('input.submit', { requestId, sessionId: session.id, text,
          ...(delivery === undefined ? {} : { delivery }), ...(targetRunId === undefined ? {} : { targetRunId }) });
      },
      async input(inputId: string) { return (await v2.call('input.get', { sessionId: session.id, inputId })).input; },
      async outcome(runId: string) { return (await v2.call('run.wait', { runId })).run.outcome?.status; },
    };
  } catch (error: unknown) { await close(); throw error; }
}

it('accepts a steer once for the Run it names and refuses one that names another', async () => {
  const fixture = await controlsFixture();
  const { runtime, sessionId } = fixture;
  try {
    const active = await runtime.runs.acceptInput({ sessionId, inputId: 'initial', text: 'Start' });
    await expect.poll(() => fixture.requests.length, { timeout: 15_000 }).toBe(1);
    const steer = { sessionId, inputId: 'steer', text: 'Keep this constraint', delivery: 'steer' as const, targetRunId: active.runId! };
    await expect(runtime.runs.acceptInput(steer)).resolves.toMatchObject({ state: 'queued', runId: active.runId });
    // A retry reconciles the accepted intent instead of steering twice.
    await expect(runtime.runs.acceptInput(steer)).resolves.toMatchObject({ state: 'queued', runId: active.runId });
    await expect(runtime.runs.acceptInput({ ...steer, inputId: 'wrong-target', targetRunId: 'run_missing' })).rejects.toMatchObject({ code: 'conflict' });
    expect(await runtime.runs.getInput(sessionId, 'wrong-target')).toBeNull();
    fixture.firstRequest.release();
    expect((await runtime.runs.await(active.runId!)).phase).toBe('completed');
    expect(fixture.requests).toHaveLength(2);
    expect(fixture.requests[1]!.split('Keep this constraint')).toHaveLength(2);
  } finally { await fixture.close(); }
}, 90_000);

it('keeps a queued redirect on the method it named and refuses the default fallback after that method is uninstalled', async () => {
  const fixture = await controlsFixture();
  try {
    const { input: active } = await fixture.submit('initial', 'Start');
    await expect.poll(() => fixture.requests.length, { timeout: 15_000 }).toBe(1);
    // An earlier after-turn input holds the queue, so the redirect is still waiting when its method goes away.
    await fixture.submit('before', 'Earlier queued question', 'after_turn');
    const beforeResponse = fixture.holdNextResponse();
    const redirectText = '/explicit-method Keep this original question';
    expect((await fixture.submit('redirect', redirectText, 'redirect', active.runId)).input).toMatchObject({ state: 'queued' });
    fixture.firstRequest.release();
    expect(await fixture.outcome(active.runId!)).toBe('interrupted');
    await expect.poll(() => fixture.requests.length, { timeout: 15_000 }).toBe(2);
    await rm(path.join(fixture.configHome, 'skills', 'explicit-method'), { recursive: true });
    beforeResponse.release();
    await expect.poll(async () => (await fixture.input('redirect')).admissionError?.code, { timeout: 15_000 })
      .toBe('default_skill_unavailable');
    expect(await fixture.input('redirect')).toMatchObject({ state: 'queued' });
    expect(fixture.requests).toHaveLength(2);
    expect((await fixture.client.call('input.withdraw', { requestId: createRequestId(), sessionId: fixture.sessionId, inputId: 'redirect' })).input)
      .toMatchObject({ id: 'redirect', text: redirectText });

    const method = path.join(fixture.configHome, 'skills', 'explicit-method');
    await mkdir(method, { recursive: true });
    await writeFile(path.join(method, 'SKILL.md'), '---\nname: explicit-method\ndescription: Restored method.\n---\nMETHOD-explicit-method $ARGUMENTS');
    const { input: restored } = await fixture.submit('restored', '/explicit-method Use the restored method');
    expect(await fixture.outcome(restored.runId!)).toBe('completed');
    expect(fixture.requests).toHaveLength(3);
    expect(fixture.requests[2]).toContain('METHOD-explicit-method');
  } finally { await fixture.close(); }
}, 90_000);

it.each([
  { text: 'Plain redirect with no Skill reference', defaultSkill: 'default-method' },
  { text: '/unknown-method Plain redirect with an unrecognized reference', defaultSkill: 'default-method' },
  { text: 'Plain redirect with a newly committed default', defaultSkill: 'explicit-method' },
])('runs a plain redirect behind after-turn input ($text; default=$defaultSkill)', async ({ text, defaultSkill }) => {
  const fixture = await controlsFixture();
  try {
    const { input: active } = await fixture.submit('initial', 'Start');
    await expect.poll(() => fixture.requests.length, { timeout: 15_000 }).toBe(1);
    await fixture.submit('before', 'Earlier queued question', 'after_turn');
    const response = fixture.holdNextResponse();
    await fixture.submit('plain-redirect', text, 'redirect', active.runId);
    fixture.firstRequest.release();
    expect(await fixture.outcome(active.runId!)).toBe('interrupted');
    await expect.poll(() => fixture.requests.length, { timeout: 15_000 }).toBe(2);
    // The Session's default is read when the waiting redirect starts, not when it was sent.
    if (defaultSkill !== 'default-method') {
      await fixture.client.call('session.policy.update', { requestId: createRequestId(), sessionId: fixture.sessionId,
        policy: { defaultSkill: { name: defaultSkill } } });
    }
    response.release();
    await expect.poll(async () => {
      const result = await fixture.input('plain-redirect');
      return result.state === 'submitted' || result.admissionError !== undefined;
    }, { timeout: 15_000 }).toBe(true);
    const accepted = await fixture.input('plain-redirect');
    expect(accepted).toMatchObject({ state: 'submitted' });
    expect(accepted.admissionError).toBeUndefined();
    expect(accepted.runId).not.toBe((await fixture.input('before')).runId);
    expect(await fixture.outcome(accepted.runId!)).toBe('completed');
    expect(fixture.requests).toHaveLength(3);
    expect(fixture.requests[2]).toContain(`METHOD-${defaultSkill}`);
    expect(fixture.requests[2]).toContain(text);
  } finally { await fixture.close(); }
}, 90_000);
