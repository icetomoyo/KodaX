import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { isNoteReflectionRequest } from '../tests/note-reflection-request.js';

it('merges a plain after-turn input into the busy Run and holds a queued explicit Skill removed before consumption', async () => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-binding-'));
  const configHome = path.join(homeDir, '.kodax');
  const turns: string[] = [];
  const gates = Array.from({ length: 2 }, () => {
    let release = () => {};
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  });
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    // A finished Run may also start a background note reflection on the same provider.
    if (!isNoteReflectionRequest(body)) {
      const index = turns.push(body) - 1;
      if (gates[index]) await gates[index]!.promise;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0,
      delta: { content: 'Fixture answer.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback fixture port.');
  vi.stubEnv('KODAX_BINDING_FIXTURE_KEY', 'fixture-only');
  const skillDirectory = path.join(configHome, 'skills', 'expert-a');
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(path.join(skillDirectory, 'SKILL.md'), '---\nname: expert-a\ndescription: Fixture method.\n---\nMETHOD-expert-a: Apply this method to $ARGUMENTS.');
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{ name: 'binding-fixture',
    protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_BINDING_FIXTURE_KEY', model: 'fixture' }] }));
  const runtime = await createKodaXRuntime({ homeDir });
  let sessionId: string | undefined;
  const inputIds: string[] = [];
  try {
    const session = await runtime.sessions.create({ title: '', projectPath: homeDir, surface: 'partner' });
    sessionId = session.id;
    await runtime.sessions.updateSettings(session.id, { provider: 'binding-fixture', model: 'fixture', workMode: 'agent',
      permissionMode: 'full-access' });
    inputIds.push('plain-first', 'plain-follow-up', 'removed-explicit');
    const first = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'plain-first', text: 'Plain first question' });
    await expect.poll(() => turns.length, { timeout: 15_000 }).toBe(1);
    await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'plain-follow-up', text: 'Plain follow-up constraint', delivery: 'after_turn' });
    gates[0]!.release();
    await expect.poll(() => turns.length, { timeout: 15_000 }).toBe(2);
    expect(turns[1]!.includes('Plain follow-up constraint')).toBe(true);
    // A Skill input never merges into a Run, so it waits for the next one.
    expect(await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'removed-explicit',
      text: '/expert-a Original explicit method', delivery: 'after_turn' })).toMatchObject({ state: 'queued' });
    await rm(skillDirectory, { recursive: true });
    gates[1]!.release();
    expect((await runtime.runs.await(first.runId!)).phase).toBe('completed');
    expect((await runtime.runs.getInput(session.id, 'plain-follow-up'))?.runId).toBe(first.runId);
    await expect.poll(async () => (await runtime.runs.getInput(session.id, 'removed-explicit'))?.admissionError?.code, { timeout: 15_000 })
      .toBe('default_skill_unavailable');
    expect(turns).toHaveLength(2);
    expect((await runtime.runs.withdrawInput(session.id, 'removed-explicit')).text).toBe('/expert-a Original explicit method');
    const history = await runtime.sessions.readHistory(session.id);
    expect(history.items.filter(item => item.type === 'user').map(item => item.text)).toEqual([
      'Plain first question', 'Plain follow-up constraint',
    ]);
  } finally {
    for (const gate of gates) gate.release();
    if (sessionId) for (const inputId of inputIds) {
      const input = await runtime.runs.getInput(sessionId, inputId);
      if (input?.runId) await runtime.runs.await(input.runId);
      else if (input?.state === 'queued') await runtime.runs.withdrawInput(sessionId, inputId);
    }
    await runtime.close();
    vi.unstubAllEnvs();
    wire.closeAllConnections();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
