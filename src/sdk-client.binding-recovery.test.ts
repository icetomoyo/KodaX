import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createSessionLineage } from '@kodax-ai/agent';
import { FileSessionStorage } from '@kodax-ai/repl';
import type { KodaXOptions } from '@kodax-ai/coding';
import { applyRuntimeSkillInvocationPolicy } from '../packages/coding/src/skill-invocation-policy.js';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';

it.each([
  { name: 'legacy after-turn explicit', delivery: 'after_turn', text: '/missing-old-method Original legacy question', marker: {}, rejects: true },
  { name: 'legacy redirect explicit', delivery: 'redirect', text: '/missing-old-method Original legacy question', marker: {}, rejects: true },
  { name: 'legacy ambiguous explicit redirect', delivery: 'redirect', text: '/missing-old-method and /other-method Original question', marker: {}, rejects: true },
  { name: 'legacy plain redirect', delivery: 'redirect', text: 'Original plain redirect question', marker: {
    admissionError: { code: 'default_skill_unavailable', message: 'Legacy queued Skill identity requires explicit confirmation.' },
  }, rejects: false },
  { name: 'marked plain redirect with unknown slash', delivery: 'redirect', text: '/unknown-method Original raw question', marker: { plainRunBoundary: true }, rejects: false },
] as const)('cold-recovers the original persona, prepared Skill and tool ceiling, and $name', async ({ delivery, text, marker, rejects }) => {
  const homeDir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'kodax-binding-recovery-'));
  const configHome = path.join(homeDir, '.kodax');
  const requests: string[] = [];
  // A completed root episode may also start a background Memory review on the same provider.
  const turns = () => requests.filter(body => !body.includes('learning-review'));
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    requests.push(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', choices: [{ index: 0, delta: { content: 'Recovered.' }, finish_reason: 'stop' }] })}\n\n`
      + 'data: [DONE]\n\n');
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port.');
  vi.stubEnv('RECOVERY_FIXTURE_KEY', 'fixture-key');
  const skillPath = path.join(configHome, 'skills', 'original-method', 'SKILL.md');
  await mkdir(path.dirname(skillPath), { recursive: true });
  await writeFile(skillPath, '---\nname: original-method\ndescription: Original method.\n---\nORIGINAL-METHOD-BODY');
  await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{ name: 'recovery-fixture', protocol: 'openai',
    model: 'fixture', apiKeyEnv: 'RECOVERY_FIXTURE_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1` }] }));
  const sessionId = 'original-session';
  const runId = 'original-run';
  const messages = [{ role: 'user' as const, content: 'Original question' }];
  const lineage = createSessionLineage(messages);
  const options: KodaXOptions = { provider: 'recovery-fixture', workMode: 'agent', context: {
    gitRoot: homeDir, executionCwd: homeDir, rawUserInput: 'Original question', agentProfile: { instructions: 'ORIGINAL-PERSONA' },
    skillInvocation: { name: 'original-method', path: skillPath, expandedContent: 'ORIGINAL-PREPARED-CONTEXT', runtimePolicy: { enforceAtRuntime: true } },
  } };
  await applyRuntimeSkillInvocationPolicy(options, 'Original question');
  await new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome }).save(sessionId,
    { title: 'Cold recovery', gitRoot: homeDir, messages, lineage, runtimeInfo: { surface: 'partner' } });
  const checkpoint = { version: 1, sessionId, turnId: 'original-turn', activeEntryId: lineage.activeEntryId,
    messagesDigest: createHash('sha256').update(JSON.stringify(messages)).digest('hex') };
  // A Run a stopped shared Host left at its recovery boundary. Its queued input waits
  // for its submitter to send it again with fresh authority.
  const runDir = path.join(configHome, 'runtime', 'profiles', 'default', 'runs', runId);
  await mkdir(runDir, { recursive: true });
  await writeFile(path.join(runDir, 'status.json'), JSON.stringify({ runId, sessionId, phase: 'recovering', provider: 'recovery-fixture',
    model: 'fixture', startedAt: '2026-11-01T00:00:00Z',
    effectiveConfig: { agentProfile: options.context!.agentProfile },
    contextRecovery: { waitingSince: '2026-11-01T00:00:00Z', checkpoint },
    _runtime: { revision: 1, owner: { ownerId: 'stopped-owner', runtimeId: 'stopped-runtime', pid: 2147483647, startedAt: '2026-11-01T00:00:00Z' } } }));
  await writeFile(path.join(runDir, 'generation-recovery.json'), JSON.stringify({ version: 2, checkpoint,
    start: { prompt: 'Original question', options: { ...options, executionToolCeiling: { tools: ['read', 'write'] } }, requiredBindings: [] },
    requiresCredential: false, requiresHostTools: false, actorTurnBaseline: [],
    pendingInputs: [{ skill: true, ...(delivery === 'redirect' ? { explicitSkill: null } : {}), ...marker,
      input: { sessionId, inputId: 'legacy-method', text, delivery,
        ...(delivery === 'redirect' ? { targetRunId: runId } : {}) } }] }));
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    expect(await runtime.runs.recover({ runId })).toMatchObject({ sessionId, runId });
    expect((await runtime.runs.await(runId)).phase).toBe('completed');
    // The original profile without intersect resolves to Coding. Recovery
    // must not turn its requested Agent string into a new selection.
    expect(await runtime.runs.get(runId)).toMatchObject({ workMode: 'coding' });
    await expect(runtime.sessions.updateSettings(sessionId, { workMode: 'agent' })).rejects.toMatchObject({ code: 'conflict' });
    await runtime.sessions.updateSettings(sessionId, { provider: 'recovery-fixture', model: 'fixture', workMode: 'coding', permissionMode: 'full-access' });
    expect(turns()).toHaveLength(1);
    expect(turns()[0]!.includes('ORIGINAL-PERSONA')).toBe(true);
    expect(turns()[0]!.includes('ORIGINAL-PREPARED-CONTEXT')).toBe(true);
    // The saved tool ceiling still bounds the recovered Run.
    const payload = JSON.parse(turns()[0]!) as { tools?: { function: { name: string } }[] };
    const tools = payload.tools?.map(tool => tool.function.name) ?? [];
    expect(tools).toContain('read');
    expect(tools.filter(name => name !== 'read' && name !== 'write')).toEqual([]);
    expect((await runtime.sessions.readHistory(sessionId)).items.filter(item => item.type === 'user').map(item => item.text)).toEqual(['Original question']);
    expect(await runtime.runs.getInput(sessionId, 'legacy-method')).toMatchObject({ state: 'queued' });
    expect((await runtime.runs.getInput(sessionId, 'legacy-method'))?.runId).toBeUndefined();
    await runtime.runs.acceptInput({ sessionId, inputId: 'legacy-method', text, delivery,
      ...(delivery === 'redirect' ? { targetRunId: runId } : {}) });
    await expect.poll(async () => {
      const input = await runtime.runs.getInput(sessionId, 'legacy-method');
      return input?.state === 'submitted' || input?.admissionError !== undefined;
    }, { timeout: 15_000 }).toBe(true);
    const input = await runtime.runs.getInput(sessionId, 'legacy-method');
    if (rejects) {
      expect(input?.admissionError?.code).toBe('default_skill_unavailable');
      expect(turns()).toHaveLength(1);
      expect((await runtime.runs.withdrawInput(sessionId, 'legacy-method')).text).toBe(text);
    } else {
      expect(input).toMatchObject({ state: 'submitted' });
      expect(input?.admissionError).toBeUndefined();
      expect((await runtime.runs.await(input!.runId!)).phase).toBe('completed');
      expect(turns()).toHaveLength(2);
      expect(turns()[1]).toContain(text);
    }
  } finally {
    const status = await runtime.runs.get(runId);
    if (status.phase === 'recovering' || status.phase === 'running') await runtime.runs.abort(runId);
    const pending = await runtime.runs.getInput(sessionId, 'legacy-method');
    if (pending?.runId) await runtime.runs.await(pending.runId);
    await runtime.close();
    vi.unstubAllEnvs();
    wire.closeAllConnections();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 120_000);
