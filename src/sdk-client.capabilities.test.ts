import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { registerCustomProviders } from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import { startRuntimeDaemonHost } from './runtime-daemon/host.js';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock } from './runtime-daemon/state.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createReplClientPlane } from './repl-host/plane.js';
import { createReplCatalog, createReplConfig } from './repl-host/settings.js';
import { connectTestHost } from '../tests/repl-v2-host.js';
import { BUILTIN_COMMANDS, type CommandCallbacks, type CurrentConfig } from '../packages/repl/src/interactive/commands.js';
import { createInteractiveContext } from '../packages/repl/src/interactive/context.js';

it('probes and forgets capabilities in the actual Host used by subsequent direct and AMA requests', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-capabilities-'));
  const requestedEfforts: (string | undefined)[] = [];
  const requests: unknown[] = [];
  let rejectActualEffort: string | undefined;
  const providerServer = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += String(chunk);
    const input = JSON.parse(body) as { reasoning_effort?: string; max_completion_tokens?: number };
    requests.push(input);
    if (input.max_completion_tokens === 16 && input.reasoning_effort === 'high'
      || rejectActualEffort !== undefined && input.reasoning_effort === rejectActualEffort) {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: `Unsupported value: reasoning_effort '${input.reasoning_effort}'.`, type: 'invalid_request_error', param: 'reasoning_effort', code: 'unsupported_value' } }));
      return;
    }
    if (input.max_completion_tokens !== 16) requestedEfforts.push(input.reasoning_effort);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', resolve));
  const address = providerServer.address();
  if (!address || typeof address === 'string') throw new Error('Expected a local Provider port.');
  await mkdir(path.join(homeDir, '.kodax'));
  await writeFile(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({ customProviders: [{
    name: 'product-capability-test', protocol: 'openai', model: 'test-model',
    apiKeyEnv: 'KODAX_PRODUCT_CAPABILITY_TEST_KEY', baseUrl: `http://127.0.0.1:${address.port}/v1`,
    reasoning: { efforts: ['low', 'medium', 'high'], default: 'medium' },
  }] }));
  vi.stubEnv('KODAX_PRODUCT_CAPABILITY_TEST_KEY', 'test-only');
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true });
  try {
    const paths = resolveRuntimeDaemonPaths(homeDir);
    const lock = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: runtime.identity.runtimeId, pid: process.pid, createdAt: runtime.identity.startedAt,
    });
    if (!lock) throw new Error('Could not acquire isolated test Host.');
    const endpoint = process.platform === 'win32'
      ? { kind: 'pipe' as const, path: `\\\\.\\pipe\\kodax-capabilities-${randomUUID()}` }
      : { kind: 'unix' as const, path: path.join(homeDir, 'host.sock') };
    const host = await startRuntimeDaemonHost({ runtime, paths, lock, endpoint });
    try {
      const client = await connectTestHost(host, paths);
      // The REPL's faces over v2; the provider key comes from the Host's environment, so nothing is lent.
      const catalog = createReplCatalog(client, async () => undefined);
      const config = createReplConfig(client);
      const plane = createReplClientPlane(client, async () => undefined);
      const createSession = async () =>
        (await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir })).session;
      const updateSettings = (sessionId: string, patch: { provider: string; model: string; effort: string; permissionMode: 'full-access' }) =>
        client.call('session.settings.update', { requestId: createRequestId(), sessionId, patch });
      const submit = async (sessionId: string, inputId: string, text: string) =>
        (await client.call('input.submit', { requestId: inputId, sessionId, text })).input;
      try {
        const selection = { provider: 'product-capability-test', model: 'test-model' };
        expect(await catalog.providers()).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: selection.provider, model: selection.model, source: 'config', configured: true }),
        ]));
        expect(await catalog.models({ provider: selection.provider })).toEqual([
          { provider: selection.provider, models: [selection.model] },
        ]);
        expect(await catalog.reasoningEfforts(selection)).toContain('high');
        expect(await catalog.probeReasoningEfforts({ ...selection, efforts: ['high'] }), JSON.stringify(requests))
          .toEqual([{ effort: 'high', status: 'rejected', error: expect.stringContaining("Unsupported value: reasoning_effort 'high'") }]);
        // Catalog reads have no acquired identity; only physical requests narrow scoped efforts.
        expect(await catalog.reasoningEfforts(selection)).toContain('high');
        const providerCommand = BUILTIN_COMMANDS.find(command => command.name === 'provider')!;
        const context = await createInteractiveContext({ gitRoot: homeDir });
        const callbacks: CommandCallbacks = {
          providerCapabilities: catalog,
          exit() {}, async saveSession() {}, async loadSession() { return 'missing'; },
          async listSessions() {}, clearHistory() {}, printHistory() {},
          ui: {
            async select() { throw new Error('Unexpected selection'); },
            async confirm() { throw new Error('Unexpected confirmation'); },
            async input() { throw new Error('Unexpected input'); },
          },
        };
        const current: CurrentConfig = {
          ...selection, agentMode: 'ama', thinking: true, reasoningMode: 'auto', permissionMode: 'accept-edits',
        };
        const beforeProbe = requests.length;
        await providerCommand.handler(['probe'], context, callbacks, current);
        expect(requests.slice(beforeProbe)).toEqual(expect.arrayContaining([
          expect.objectContaining({ reasoning_effort: 'high' }),
        ]));
        expect(requests.length).toBeGreaterThan(beforeProbe);
        for (const entry of ['runs.start', 'inputs.submit'] as const) {
          const session = await createSession();
          await updateSettings(session.id, { ...selection, permissionMode: 'full-access', effort: 'high' });
          requestedEfforts.length = 0;
          const runId = entry === 'runs.start'
            ? (await runtime.runs.start({ sessionId: session.id, prompt: 'Reply briefly.' })).runId
            : (await submit(session.id, 'narrow-ama', 'Reply briefly.')).runId;
          if (!runId) throw new Error('Expected an immediate Run.');
          expect((await runtime.runs.get(runId)).mode).toBe('managed_task');
          await runtime.runs.await(runId);
          await awaitLatestCodingMemoryReviewDrain(5_000);
          expect(requestedEfforts.length).toBeGreaterThan(0);
          expect(requestedEfforts).not.toContain('high');
        }
        const forget = runtime.catalog.forgetCapabilities;
        let releaseForget!: () => void;
        let forgetEntered = false;
        const forgetGate = new Promise<void>(resolve => { releaseForget = resolve; });
        runtime.catalog.forgetCapabilities = async input => {
          forgetEntered = true;
          await forgetGate;
          await forget(input);
        };
        let forgetSettled = false;
        const forgetting = providerCommand.handler(['forget-capability', `${selection.provider}/${selection.model}`], context, callbacks, current)
          .then(result => { forgetSettled = true; return result; });
        try {
          await expect.poll(() => forgetEntered).toBe(true);
          expect(forgetSettled).toBe(false);
        } finally { releaseForget(); }
        expect(await forgetting).toMatchObject({ success: true });
        runtime.catalog.forgetCapabilities = forget;
        expect(await catalog.reasoningEfforts(selection)).toContain('high');
        const restored = await createSession();
        await updateSettings(restored.id, { ...selection, effort: 'high', permissionMode: 'full-access' });
        requestedEfforts.length = 0;
        const accepted = await submit(restored.id, 'restored', 'Reply briefly.');
        if (!accepted.runId) throw new Error('Expected an immediate Run.');
        await runtime.runs.await(accepted.runId);
        await awaitLatestCodingMemoryReviewDrain(5_000);
        expect(requestedEfforts).toContain('high');
        // The Run inherits high; only an actual rejection may lower the wire effort.
        rejectActualEffort = 'high';
        const sentEffort = 'medium';
        await awaitLatestCodingMemoryReviewDrain(5_000);
        await catalog.forgetCapabilities(selection);
        const session = await createSession();
        await updateSettings(session.id, { ...selection, effort: 'high', permissionMode: 'full-access' });
        const saved = await client.call('session.settings.get', { sessionId: session.id });
        const defaults = await config.read();
        const notices: string[] = [];
        const noticeIds = new Set<string>(), completedRuns = new Set<string>();
        let actualReasoning: import('@kodax-ai/coding/client-contract').ClientSessionActivity['reasoning'];
        const closeObservation = await plane.observe(session.id, view => {
          notices.push(...view.items.filter(item => item.type === 'info').map(item => item.text));
          for (const item of view.items) if (item.type === 'info' && item.text.startsWith('[Reasoning]')) noticeIds.add(item.id);
          for (const run of view.runs) if (run.phase === 'completed') completedRuns.add(run.runId);
          actualReasoning = view.activity?.reasoning;
        });
        try {
          const run = await submit(session.id, 'rejected', 'Reply briefly.');
          expect((await client.call('run.wait', { runId: run.runId! })).run).toMatchObject({ phase: 'completed' });
          await expect.poll(() => notices.join('\n')).toContain(`rejected effort '${rejectActualEffort}'`);
          await expect.poll(() => notices.join('\n')).toContain(`sent effort '${sentEffort}' (requested '${rejectActualEffort}'; unverified)`);
          expect(actualReasoning).toMatchObject({ requestedEffort: 'high', sentEffort: 'medium', verified: false });
          // A rejected effort changes what is sent, never the saved settings. (`workModeLocked` follows history, not settings.)
          expect(await client.call('session.settings.get', { sessionId: session.id }))
            .toMatchObject({ settings: saved.settings, revision: saved.revision });
          expect(await config.read()).toEqual(defaults);
          const beforeNext = requests.length, noticeCount = noticeIds.size;
          const next = await submit(session.id, 'learned', 'Reply briefly again.');
          expect((await client.call('run.wait', { runId: next.runId! })).run).toMatchObject({ phase: 'completed' });
          await expect.poll(() => completedRuns.has(next.runId!)).toBe(true);
          expect(requests.slice(beforeNext)).not.toContainEqual(expect.objectContaining({ reasoning_effort: 'high' }));
          expect(noticeIds.size).toBe(noticeCount);
          expect(actualReasoning).toMatchObject({ requestedEffort: 'high', sentEffort: 'medium', verified: false });
        } finally { closeObservation(); }
        await client.close();
        const beforeDisconnectedCommands = requests.length;
        expect(await providerCommand.handler(['probe'], context, callbacks, current)).toMatchObject({ success: false });
        expect(await providerCommand.handler(['forget-capability'], context, callbacks, current)).toMatchObject({ success: false });
        expect(requests.length).toBe(beforeDisconnectedCommands);
      } finally { await client.close(); }
    } finally { await host.close(); }
  } finally {
    await runtime.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    registerCustomProviders([]);
    await new Promise<void>((resolve, reject) => providerServer.close((error) => error ? reject(error) : resolve()));
    vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true });
  }
});
