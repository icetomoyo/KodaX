import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXMessage, type KodaXStreamResult } from '@kodax-ai/llm';
import { awaitNoteWork, type KodaXPromptSpec } from '@kodax-ai/coding';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { createRequestId, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { startRuntimeDaemonHost } from '@kodax-ai/host/internal/runtime-daemon/host';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from '@kodax-ai/host/internal/runtime-daemon/state';

const directories: string[] = [];
const spec: KodaXPromptSpec = { kodaxGuidance: 'omit', context: [
  { key: 'house-style', kind: 'rule', text: 'x'.repeat(32_000 - 'APP_RULE_SENTINELAPP_REFERENCE_SENTINEL'.length) + 'APP_RULE_SENTINEL' },
  { key: 'faq', kind: 'reference', text: 'APP_REFERENCE_SENTINEL' },
] };

afterEach(async () => {
  await awaitNoteWork(5_000);
  clearRuntimeModelProviders(); vi.unstubAllEnvs();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })));
});

it('applies a Session persona and prompt to the Run envelope a v2 client starts', async () => {
  const homeDir = await mkdtemp(join(await realpath(tmpdir()), 'kodax-prompt-spec-')); directories.push(homeDir);
  const configHome = join(homeDir, '.kodax');
  const requests: { messages: { role: string; content: unknown }[] }[] = [];
  const wire = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    requests.push(JSON.parse(body) as { messages: { role: string; content: unknown }[] });
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', model: 'fixture', choices: [{ index: 0,
      delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>(resolve => wire.listen(0, '127.0.0.1', resolve));
  const address = wire.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback fixture port.');
  await mkdir(configHome, { recursive: true });
  await writeFile(join(configHome, 'config.json'), JSON.stringify({ customProviders: [{ name: 'prompt-spec-loopback',
    protocol: 'openai', baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_PROMPT_SPEC_UNUSED_KEY', model: 'fixture' }] }));
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  let host: Awaited<ReturnType<typeof startRuntimeDaemonHost>> | undefined;
  let client: KodaXHostClient<'local'> | undefined;
  try {
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const lock = tryAcquireRuntimeDaemonLock(paths, { runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt });
    if (!lock) throw new Error('Could not acquire the prompt spec Host.');
    const endpoint = process.platform === 'win32'
      ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-prompt-spec-${randomUUID()}` }
      : { kind: 'unix' as const, path: join(homeDir, 'host.sock') };
    host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
    client = await connectTestHost(host, paths);
    // The key reaches the provider only through the client's lease.
    client.answerLeaseRequests(async () => 'fixture-only');
    const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['prompt-spec-loopback'] });
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, surface: 'partner',
      policy: { agentProfile: { id: 'partner', instructions: 'PERSONA_SENTINEL' }, prompt: { ...spec, context: [...spec.context ?? []] } } });
    await runtime.sessions.updateSettings(session.id, { provider: 'prompt-spec-loopback', model: 'fixture', workMode: 'agent',
      permissionMode: 'full-access', reasoningMode: 'off' });
    const { input } = await client.call('input.submit', { requestId: 'first', sessionId: session.id, text: 'Answer the customer.',
      leases: { credential: lease.id } });
    const { run } = await client.call('run.wait', { runId: input.runId! });
    expect(run.outcome?.status, JSON.stringify(run)).toBe('completed');
    const [system, ...rest] = requests[0]!.messages;
    expect(system!.role).toBe('system');
    const systemText = JSON.stringify(system!.content);
    const conversation = JSON.stringify(rest);
    expect(systemText.startsWith('"PERSONA_SENTINEL')).toBe(true);
    expect(systemText).not.toContain('Assigned native agent identity');
    expect(systemText).not.toContain('APP_RULE_SENTINEL');
    expect(conversation).toContain('## Application rule: house-style');
    expect(conversation).toContain('## Session Environment');
    expect(conversation).toContain('APP_RULE_SENTINEL');
    expect(conversation).toContain('APP_REFERENCE_SENTINEL');
  } finally {
    client?.close();
    await host?.close();
    await runtime.close();
    wire.closeAllConnections();
    await new Promise<void>((resolve, reject) => wire.close(error => error ? reject(error) : resolve()));
  }
}, 120_000);

it('runs a deprecated coding-mode start on the managed Worker and rejects a malformed spec', async () => {
  const homeDir = await mkdtemp(join(tmpdir(), 'kodax-prompt-spec-direct-')); directories.push(homeDir);
  const requests: string[] = [];
  vi.stubEnv('KODAX_PROMPT_SPEC_KEY', 'fixture');
  class Provider extends KodaXBaseProvider {
    readonly name = 'prompt-spec-fixture'; readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_PROMPT_SPEC_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
      requests.push(JSON.stringify(messages));
      return { textBlocks: [{ type: 'text', text: 'Done' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('prompt-spec-fixture', () => new Provider());
  const diagnostics: KodaXDiagnostic[] = [];
  const restoreSink = setKodaXDiagnosticSink(diagnostic => { diagnostics.push(diagnostic); });
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'prompt-spec-fixture' });
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await expect(runtime.runs.start({ sessionId: session.id, prompt: 'Reply.', mode: 'managed_task',
      options: { context: { prompt: { kodaxGuidance: 'replace' } as never } } }))
      .rejects.toMatchObject({ code: 'invalid_params' });
    expect(requests).toEqual([]);
    const handle = await runtime.runs.start({ sessionId: session.id, prompt: 'Reply.', mode: 'coding',
      options: { context: { prompt: spec } } });
    await expect(handle.result).resolves.toMatchObject({ phase: 'completed' });
    await expect(runtime.runs.get(handle.runId)).resolves.toMatchObject({ mode: 'managed_task' });
    expect(requests.join('\n')).toContain('APP_RULE_SENTINEL');
    expect(diagnostics).toContainEqual(expect.objectContaining({ source: 'runtime.runs.start', level: 'warn' }));
  } finally { restoreSink(); await runtime.close(); }
});
