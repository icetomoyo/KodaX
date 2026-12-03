import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { isNoteReflectionRequest } from '../tests/note-reflection-request.js';

// The default Skill itself is covered by host-rpc "runs each input of a Session through its default Skill".
// This keeps what a client sees around it: the persona, the original question, and a dynamic command the Host runs.
it('applies a Session default Skill in the Host while preserving the original question and persona', async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-default-skill-'));
  const home = path.join(root, '.kodax');
  const project = path.join(root, 'project');
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    // A finished Run may also start a background note reflection on the same provider.
    if (!isNoteReflectionRequest(body)) requests.push(JSON.parse(body));
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0,
      delta: { content: 'Fixture answer.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback fixture port.');
  vi.stubEnv('KODAX_EXPERT_FIXTURE_KEY', 'fixture-only');
  await mkdir(home, { recursive: true });
  const skillDir = path.join(project, '.kodax', 'skills', 'expert-method');
  await mkdir(skillDir, { recursive: true });
  await writeFile(path.join(skillDir, 'SKILL.md'), [
    '---', 'name: expert-method', 'description: Fixture expert method.', '---',
    'DEFAULT-EXPERT-METHOD: Use this method for $ARGUMENTS.', '!`echo DYNAMIC-CONTEXT`',
  ].join('\n'));
  const explicitDir = path.join(project, '.kodax', 'skills', 'explicit-method');
  await mkdir(explicitDir, { recursive: true });
  await writeFile(path.join(explicitDir, 'SKILL.md'), '---\nname: explicit-method\ndescription: Explicit method.\n---\nEXPLICIT-METHOD-ONLY $ARGUMENTS');
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ customProviders: [{ name: 'expert-fixture',
    protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_EXPERT_FIXTURE_KEY', model: 'fixture' }] }));
  const host = await createKodaXHost({ home, defaultProvider: 'expert-fixture' });
  const client = await host.connect({ client: { name: 'default-skill-test', version: '1.0.0' } });
  try {
    const policy = { agentProfile: { name: 'Fixture expert', instructions: 'KEEP-EXPERT-PERSONA' }, defaultSkill: { name: 'expert-method' } };
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: project, policy });
    const ask = async (text: string): Promise<void> => {
      const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text });
      expect((await client.call('run.wait', { runId: input.runId! })).run.outcome).toMatchObject({ status: 'completed' });
    };
    await ask('My original question');
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0]).includes('DEFAULT-EXPERT-METHOD'), 'Host-expanded default method').toBe(true);
    expect(JSON.stringify(requests[0]).includes('KEEP-EXPERT-PERSONA'), 'Session persona').toBe(true);
    expect(requests[0]!.messages.filter(message => message.role === 'user').at(-1)?.content).toBe('My original question');
    expect((await client.call('history.read', { sessionId: session.id })).items.find(item => item.type === 'user')?.text).toBe('My original question');
    expect(JSON.stringify(requests[0]).includes('!`echo DYNAMIC-CONTEXT`'), 'Dynamic command was expanded by Host').toBe(false);
    await ask('/explicit-method This round');
    await ask('Back to the expert');
    expect(JSON.stringify(requests[1]).includes('EXPLICIT-METHOD-ONLY')).toBe(true);
    expect(JSON.stringify(requests[1]).includes('KEEP-EXPERT-PERSONA'), 'An explicit Skill keeps the persona').toBe(true);
    expect(JSON.stringify(requests[2]).includes('DEFAULT-EXPERT-METHOD')).toBe(true);
    await client.call('session.policy.update', { requestId: createRequestId(), sessionId: session.id,
      policy: { ...policy, defaultSkill: { name: 'uninstalled-method' } } });
    await expect(client.call('input.submit', { requestId: createRequestId(), sessionId: session.id, text: 'Must not lose my method' }))
      .rejects.toMatchObject({ reason: 'default_skill_unavailable' });
    expect(requests).toHaveLength(3);
  } finally {
    await client.close();
    await host.close();
    vi.unstubAllEnvs();
    wire.closeAllConnections();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
