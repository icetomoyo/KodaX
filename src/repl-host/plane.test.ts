/**
 * The REPL's client plane over v2, against a real Host with a scripted model.
 */
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { readClientItemRange } from '@kodax-ai/coding';

import { preparePromptInputArtifacts } from '../../packages/repl/src/common/input-artifacts.js';
import { createClientInputQueue } from '../../packages/repl/src/ui/client-input-queue.js';
import {
  ClientRunDetachedError,
  listBackgroundWork,
  readClientPlaneHistory,
  runClientPlaneRound,
} from '../../packages/repl/src/ui/client-plane.js';
import { disposeReplHosts, LONG_REPLY, MODEL, replHost, viewWhere } from '../../tests/repl-v2-host.js';
import { createRequestId } from '@kodax-ai/host/host-client';
import { SUGGESTION_TIMEOUT_MS } from '@kodax-ai/host/internal/next-step-suggestion';
import { TITLE_TIMEOUT_MS } from '@kodax-ai/host/internal/session-title';
import { createReplLeases } from './leases.js';

// The Vitest setup turns the automatic title off; these tests cover it.
beforeEach(() => { vi.stubEnv('KODAX_INTERNAL_TEST_AUTO_TITLE_OFF', ''); });
afterEach(disposeReplHosts, 60_000);
afterEach(() => { vi.unstubAllEnvs(); });

describe('the REPL client plane over v2', () => {
  it('submits an input, follows its Run to the end and reads the whole reply', async () => {
    const { plane, sessionId } = await replHost('answer');
    const accepted = await plane.submit({ sessionId, text: 'hello', inputId: createRequestId() });
    expect(accepted.state).toBe('submitted');
    const outcome = await plane.awaitRun(sessionId, accepted.runId!);
    expect(outcome).toMatchObject({ phase: 'completed', result: { success: true, sessionId } });
    expect(await plane.activeRun(sessionId)).toBeUndefined();

    const view = await viewWhere(plane, sessionId, current => current.items.some(item => item.type === 'assistant'));
    const reply = view.items.find(item => item.type === 'assistant')!;
    expect(view.items.find(item => item.type === 'user')).toMatchObject({ text: 'hello' });
    expect(reply).toMatchObject({ outputState: 'committed', textRevision: 0, totalTextLength: LONG_REPLY.length });
    expect(reply.textOffset).toBeGreaterThan(0);

    // The REPL reads the omitted start of a long reply from the Host, page by page, at the version it saw.
    const close = await plane.observe(sessionId, () => undefined);
    try {
      const whole = await readClientItemRange(offset => plane.readItem(sessionId, reply.id, { offset }), reply.id,
        { length: LONG_REPLY.length, version: { textRevision: 0, outputState: 'committed' } });
      expect(whole).toBe(LONG_REPLY);
      const middle = await plane.readItem(sessionId, reply.id, { offset: 5 });
      expect(middle).toMatchObject({ id: reply.id, offset: 5, totalLength: LONG_REPLY.length });
      expect(middle!.text.startsWith(LONG_REPLY.slice(5, 20))).toBe(true);
    } finally {
      close();
    }

    const history = await readClientPlaneHistory(plane, sessionId);
    expect(history.map(item => item.type)).toEqual(expect.arrayContaining(['user', 'assistant']));
    expect(history.find(item => item.type === 'assistant')).toMatchObject({ text: LONG_REPLY });
  });

  it('shows a question the model asks and takes the first answer only', async () => {
    const { plane, sessionId } = await replHost('ask');
    const accepted = await plane.submit({ sessionId, text: 'pick', inputId: createRequestId() });
    const view = await viewWhere(plane, sessionId, current => current.interactions.length > 0);
    const [question] = view.interactions;
    expect(question).toMatchObject({ sessionId, runId: accepted.runId, kind: 'question' });
    expect(typeof question!.createdAt).toBe('string');
    expect(await plane.respondInteraction(question!.requestId, { kind: 'question', answer: 'red' })).toBe(true);
    expect(await plane.respondInteraction(question!.requestId, { kind: 'question', answer: 'blue' })).toBe(false);
    expect(await plane.awaitRun(sessionId, accepted.runId!)).toMatchObject({ phase: 'completed' });
  });

  it('stops the Session\'s Run and reports what the Host recorded', async () => {
    const { plane, sessionId } = await replHost('hold');
    const accepted = await plane.submit({ sessionId, text: 'wait', inputId: createRequestId() });
    await viewWhere(plane, sessionId, current => current.runs.some(run => run.phase === 'running'));
    expect(await plane.activeRun(sessionId)).toBe(accepted.runId);
    const receipt = await plane.cancelSession({ sessionId, expectedRunId: accepted.runId!, requestId: createRequestId() });
    expect(receipt.receipts).toEqual([expect.objectContaining({ runId: accepted.runId, accepted: true })]);
    const outcome = await plane.awaitRun(sessionId, accepted.runId!);
    expect(['cancelled', 'interrupted']).toContain(outcome.phase);
    expect(outcome.error).toBeUndefined();
    expect(await plane.stop(accepted.runId!)).toMatchObject({ runId: accepted.runId, state: 'confirmed' });
  });

  it('lists the background command a turn left running and stops it', async () => {
    const { plane, sessionId } = await replHost('background');
    // The test Host is a shared daemon: background work outlives its clients.
    expect(plane.hostEndsWithClients!()).toBe(false);
    await plane.updateSettings!(sessionId, { permissionMode: 'full-access' });
    const accepted = await plane.submit({ sessionId, text: 'serve', inputId: createRequestId() });
    expect(await plane.awaitRun(sessionId, accepted.runId!)).toMatchObject({ phase: 'completed' });
    const view = await viewWhere(plane, sessionId, current => (current.backgroundShells?.length ?? 0) > 0);
    const [shell] = await listBackgroundWork(plane, sessionId, view);
    expect(shell).toMatchObject({ kind: 'shell', label: expect.stringContaining('setInterval') });
    expect(await plane.listBackgroundAgents!(sessionId)).toEqual([]);
    expect(await plane.stopBackground!(sessionId, { ...shell!, id: 'sh_gone' })).toBe(0);
    expect(await plane.stopBackground!(sessionId, shell)).toBe(1);
    const stoppedView = await viewWhere(plane, sessionId, current =>
      current.backgroundShells?.some(item => item.id === shell!.id && item.status === 'stopped') === true);
    expect(stoppedView.backgroundShells?.[0]).toMatchObject({
      id: shell!.id,
      status: 'stopped',
      endedAt: expect.any(Number),
    });
    expect(await listBackgroundWork(plane, sessionId, stoppedView)).toEqual([]);
    expect(await plane.stopBackground!(sessionId)).toBe(0);
  });

  it('marks the second identical rejection of a Session, so the REPL can offer /recover', async () => {
    const { plane, sessionId } = await replHost('reject');
    const run = async (text: string) => {
      const accepted = await plane.submit({ sessionId, text, inputId: createRequestId() });
      return plane.awaitRun(sessionId, accepted.runId!);
    };
    expect(await run('first')).toMatchObject({ phase: 'completed' });
    const once = await run('second');
    expect(once).toMatchObject({ phase: 'failed', error: expect.any(String) });
    expect(once.failureDetail).toBeUndefined();
    expect(await run('third')).toMatchObject({ phase: 'failed', failureDetail: { historyRejected: true } });
  });

  it('changes settings v2 knows, leaving out the ones effort replaced, and keeps notices and side chats', async () => {
    const { client, plane, sessionId } = await replHost('answer');
    await plane.updateSettings!(sessionId, { permissionMode: 'plan', reasoningMode: 'deep', thinking: true });
    expect((await client.call('session.settings.get', { sessionId })).settings.permissionMode).toBe('plan');
    await plane.appendNotice!(sessionId, { content: 'Saved by /test', source: 'test' });
    const view = await viewWhere(plane, sessionId, current => current.items.some(item => item.text.includes('Saved by /test')));
    expect(view.session.id).toBe(sessionId);
    const side = await plane.openSide!(sessionId);
    expect(side.id).not.toBe(sessionId);
    await expect(plane.delete!(side.id)).resolves.toBeUndefined();
  });

  // The type the client gave wins over the file name: `capture` has none, `capture.jpg` a different one.
  it.each([
    { filename: 'capture', mode: 'prompt', relative: false },
    { filename: 'capture.jpg', mode: 'prompt', relative: false },
    { filename: 'capture', mode: 'prepared', relative: false },
    { filename: 'capture.jpg', mode: 'prepared', relative: false },
    { filename: 'capture', mode: 'prepared', relative: true },
  ] as const)('takes back another client\'s queued image $filename and sends it again with its type ($mode, relative=$relative)', async ({ filename, mode, relative }) => {
    const { plane, sessionId, homeDir } = await replHost('hold');
    const active = await plane.submit({ sessionId, text: 'wait', inputId: createRequestId() });
    await viewWhere(plane, sessionId, current => current.runs.some(run => run.phase === 'running'));
    const imagePath = path.join(homeDir, filename);
    // The Host decodes an image when it accepts the input.
    await writeFile(imagePath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    const artifact = { kind: 'image' as const, path: imagePath, mediaType: 'image/png' as const, source: 'clipboard' as const };
    // Another client queued it, so this REPL holds no draft that could stand in for what the Host gives back.
    const delivery = 'after_turn' as const;
    expect(await plane.submit({ sessionId, inputId: 'remote', text: 'Inspect', delivery, inputArtifacts: [artifact] }))
      .toMatchObject({ state: 'queued' });
    const queue = createClientInputQueue(plane);
    const restored = await queue.pull(sessionId, ['remote'], homeDir);
    expect(restored).toBe(`Inspect @"${imagePath}"`);
    const recalled = relative ? `Inspect @"${filename}"` : restored!;
    if (mode === 'prompt') await queue.submitPrompt({ sessionId, inputId: 'recalled', text: recalled, delivery }, homeDir);
    else {
      const prepared = preparePromptInputArtifacts(recalled, homeDir);
      await queue.submit({ sessionId, inputId: 'recalled', text: prepared.promptText, delivery,
        inputArtifacts: prepared.inputArtifacts }, recalled);
    }
    // What the Host holds now, read back by taking it again.
    expect(await plane.withdraw(sessionId, 'recalled')).toEqual({ text: expect.any(String), inputArtifacts: [artifact] });
    await plane.cancelSession({ sessionId, expectedRunId: active.runId!, requestId: createRequestId() });
  });

  it('auto-generates a title on first user input, supports manual and regenerated /rename, and protects custom titles', async () => {
    const { client, homeDir, plane } = await replHost('answer');
    const { session: untitled } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: homeDir,
      draft: true,
    });
    expect(untitled.title).toBe('');
    expect(untitled.titleSource).toBeUndefined();

    const submitted = await plane.submit({
      sessionId: untitled.id,
      text: 'Build a TypeScript tank battle game with Vite',
      inputId: createRequestId(),
    });
    await plane.awaitRun(untitled.id, submitted.runId!);

    const titledView = await viewWhere(plane, untitled.id, view => view.session.titleSource === 'generated');
    expect(titledView.session.title).toBe('Scripted Session Title');

    const manual = await plane.renameSession!(untitled.id, '  "My Custom Name."  ');
    expect(manual).toEqual({ title: 'My Custom Name', titleSource: 'custom' });

    const manualView = await viewWhere(plane, untitled.id, view => view.session.title === 'My Custom Name');
    expect(manualView.session.titleSource).toBe('custom');

    const regenerated = await plane.renameSession!(untitled.id);
    expect(regenerated).toEqual({ title: 'Regenerated Conversation Title', titleSource: 'custom' });

    const loaded = await client.call('session.get', { sessionId: untitled.id });
    expect(loaded.session.title).toBe('Regenerated Conversation Title');
    expect(loaded.session.titleSource).toBe('custom');

    // A later turn must not overwrite the custom title.
    const second = await plane.submit({
      sessionId: untitled.id,
      text: 'Add sound effects',
      inputId: createRequestId(),
    });
    await plane.awaitRun(untitled.id, second.runId!);
    const afterSecond = await client.call('session.get', { sessionId: untitled.id });
    expect(afterSecond.session.title).toBe('Regenerated Conversation Title');
    expect(afterSecond.session.titleSource).toBe('custom');

    // Side chats never auto-generate titles.
    const side = await plane.openSide!(untitled.id);
    const sideSubmit = await plane.submit({
      sessionId: side.id,
      text: 'Quick side question',
      inputId: createRequestId(),
    });
    await plane.awaitRun(side.id, sideSubmit.runId!);
    const loadedSide = await client.call('session.get', { sessionId: side.id });
    expect(loadedSide.session.titleSource).not.toBe('generated');
  });

  it('honors config.update autoTitle: false to skip background session title generation and re-enables on true', async () => {
    const { client, homeDir, plane } = await replHost('answer');

    await client.call('config.update', { requestId: createRequestId(), patch: { autoTitle: false } });
    const { session: disabledSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: homeDir,
      draft: true,
    });
    const first = await plane.submit({
      sessionId: disabledSession.id,
      text: 'Keep my first input as title',
      inputId: createRequestId(),
    });
    await plane.awaitRun(disabledSession.id, first.runId!);
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterDisabled = await client.call('session.get', { sessionId: disabledSession.id });
    expect(afterDisabled.session.titleSource).not.toBe('generated');
    expect(afterDisabled.session.title).toContain('Keep my first input');

    // Re-enabling restores automatic title generation on new sessions.
    await client.call('config.update', { requestId: createRequestId(), patch: { autoTitle: true } });
    const { session: enabledSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: homeDir,
      draft: true,
    });
    const second = await plane.submit({
      sessionId: enabledSession.id,
      text: 'Generate title again',
      inputId: createRequestId(),
    });
    await plane.awaitRun(enabledSession.id, second.runId!);
    const titledView = await viewWhere(plane, enabledSession.id, view => view.session.titleSource === 'generated');
    expect(titledView.session.title).toBe('Scripted Session Title');
  });

  it('generates a cache-reusing next-step suggestion after a completed Run, clears on next input, and honors config toggle and plan mode', async () => {
    const { client, sessionId, plane } = await replHost('suggest');

    const first = await plane.submit({ sessionId, text: 'Build tank game', inputId: createRequestId() });
    await plane.awaitRun(sessionId, first.runId!);

    const withSuggestion = await viewWhere(plane, sessionId, view => view.suggestion?.runId === first.runId);
    expect(withSuggestion.suggestion).toEqual({
      text: '把关卡做成可编辑的 JSON',
      runId: first.runId,
    });

    // Next input immediately clears the suggestion; turning off config toggle prevents new suggestions.
    await client.call('config.update', { requestId: createRequestId(), patch: { nextStepSuggestion: false } });
    const second = await plane.submit({ sessionId, text: '把关卡做成可编辑的 JSON', inputId: createRequestId() });
    const clearedView = await viewWhere(plane, sessionId, view => view.suggestion === undefined);
    expect(clearedView.suggestion).toBeUndefined();
    await plane.awaitRun(sessionId, second.runId!);
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterDisabled = await viewWhere(plane, sessionId, view => view.runs.some(run => run.runId === second.runId && run.phase === 'completed'));
    expect(afterDisabled.suggestion).toBeUndefined();

    // Re-enable toggle, switch to plan mode: plan mode must skip suggestion generation.
    await client.call('config.update', { requestId: createRequestId(), patch: { nextStepSuggestion: true } });
    await plane.updateSettings!(sessionId, { permissionMode: 'plan' });
    const third = await plane.submit({ sessionId, text: 'Plan level editor', inputId: createRequestId() });
    await plane.awaitRun(sessionId, third.runId!);
    await new Promise(resolve => setTimeout(resolve, 150));
    const afterPlan = await viewWhere(plane, sessionId, view => view.runs.some(run => run.runId === third.runId && run.phase === 'completed'));
    expect(afterPlan.suggestion).toBeUndefined();
  });

  it('suggests a next step only after a Run the user started by typing, not after an SDK Run', async () => {
    const { plane, runtime, sessionId } = await replHost('suggest');
    const typed = await plane.submit({ sessionId, text: 'Build tank game', inputId: createRequestId() });
    await plane.awaitRun(sessionId, typed.runId!);
    expect((await viewWhere(plane, sessionId, view => view.suggestion !== undefined)).suggestion?.runId).toBe(typed.runId);

    // The Run start clears the shown suggestion; the SDK Run may not bring a new one.
    const sdkRun = await runtime.runs.start({ sessionId, prompt: 'Summarize the repository', mode: 'coding' });
    expect((await sdkRun.result).phase).toBe('completed');
    await new Promise(resolve => setTimeout(resolve, 150));
    expect((await viewWhere(plane, sessionId, () => true)).suggestion).toBeUndefined();
  });

  it('keeps a title the user types while a regenerated title is still on its way', async () => {
    const { client, model, plane, sessionId } = await replHost('stall');
    const first = await plane.submit({ sessionId, text: 'Build a tank game', inputId: createRequestId() });
    await plane.awaitRun(sessionId, first.runId!);
    const regenerating = plane.renameSession!(sessionId);
    await vi.waitFor(() => expect(model.heldKinds()).toContain('conversation-title'));
    expect(await plane.renameSession!(sessionId, 'Typed Name')).toEqual({ title: 'Typed Name', titleSource: 'custom' });
    model.releaseAll();
    expect(await regenerating).toEqual({ title: 'Typed Name', titleSource: 'custom' });
    expect((await client.call('session.get', { sessionId })).session).toMatchObject({ title: 'Typed Name', titleSource: 'custom' });
  });

  it('logs a title or suggestion request that times out and leaves the Session as it was', async () => {
    const { client, homeDir, plane } = await replHost('stall');
    const diagnostics: KodaXDiagnostic[] = [];
    const removeSink = addKodaXDiagnosticSink(diagnostic => { diagnostics.push(diagnostic); });
    // Only the two request deadlines fire early; every other timer keeps its delay.
    const realSetTimeout = globalThis.setTimeout;
    const shorten = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
      const deadline = (ms === TITLE_TIMEOUT_MS || ms === SUGGESTION_TIMEOUT_MS) && String(handler).includes('timedOut');
      return realSetTimeout(() => handler(...rest), deadline ? 100 : ms);
    }) as unknown as typeof setTimeout);
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: homeDir, draft: true });
    try {
      const submitted = await plane.submit({ sessionId: session.id, text: 'Build a tank game', inputId: createRequestId() });
      await plane.awaitRun(session.id, submitted.runId!);
      await vi.waitFor(() => expect(diagnostics.map(diagnostic => diagnostic.message)).toEqual(expect.arrayContaining([
        expect.stringMatching(/session title timed out/i),
        expect.stringMatching(/suggestion timed out/i),
      ])), { timeout: 10_000 });
    } finally {
      shorten.mockRestore();
      removeSink();
    }
    expect(diagnostics.filter(diagnostic => /timed out/.test(diagnostic.message)).map(diagnostic => diagnostic.level))
      .toEqual(['warn', 'warn']);
    expect((await client.call('session.get', { sessionId: session.id })).session.titleSource).not.toBe('generated');
    expect((await viewWhere(plane, session.id, () => true)).suggestion).toBeUndefined();
  });

  it('lists child subagents and observes a child actor conversation live over view.subscribe actor target', async () => {
    const { client, sessionId, plane } = await replHost('answer');

    const spawned = await client.call('actor.spawn', {
      requestId: createRequestId(),
      sessionId,
      taskName: 'explorer',
      objective: 'Find A* helpers',
    });

    const received: import('@kodax-ai/repl').ClientActorView[] = [];
    const close = await plane.observeActor!(sessionId, spawned.actorPath, view => {
      received.push(view);
    });
    try {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const latest = received.at(-1);
        if (latest && latest.status !== 'running' && latest.items.some(item => item.type === 'assistant')) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      const latest = received.at(-1);
      expect(latest).toBeDefined();
      expect(latest!.actor.path).toBe(spawned.actorPath);
      expect(latest!.actor.taskName).toBe('explorer');
      expect(latest!.items.some(item => item.type === 'user' && item.text.includes('Find A* helpers'))).toBe(true);
      expect(latest!.items.some(item => item.type === 'assistant' && item.text.length > 0)).toBe(true);
      expect(latest!.status).toBe('done');
    } finally {
      close();
    }

    const agents = await plane.listTaskAgents!(sessionId);
    expect(agents.some(agent => agent.path === spawned.actorPath && agent.taskName === 'explorer' && agent.state === 'done')).toBe(true);
  });

  it('observes the Host document live and surfaces lastRun.summary on completed Sessions', async () => {
    const { sessionId, plane } = await replHost('answer');

    const docs: import('@kodax-ai/repl').ClientHostDocument[] = [];
    const close = await plane.observeHost!(doc => {
      docs.push(doc);
    });
    try {
      const submitted = await plane.submit({ sessionId, text: 'Say hello', inputId: createRequestId() });
      await plane.awaitRun(sessionId, submitted.runId!);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline) {
        const latest = docs.at(-1);
        const target = latest?.sessions.find(s => s.id === sessionId);
        if (target?.lastRun?.status === 'completed' && target.lastRun.summary) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 60));
      }

      const latest = docs.at(-1);
      const target = latest?.sessions.find(s => s.id === sessionId);
      expect(target).toBeDefined();
      expect(target!.lastRun?.status).toBe('completed');
      expect(target!.lastRun?.summary).toBeTruthy();
    } finally {
      close();
    }
  });

  it('detaches a running Session mid-run so another Session can run concurrently while the first finishes in background', async () => {
    const { plane, client, sessionId: sessionA } = await replHost('ask');
    const detach = new AbortController();
    const roundA = runClientPlaneRound({
      plane,
      sessionId: sessionA,
      prompt: 'pick one',
      detachSignal: detach.signal,
    });
    const viewA = await viewWhere(plane, sessionA, current => current.interactions.length > 0);
    const [questionA] = viewA.interactions;
    expect(questionA).toBeDefined();

    // Switching away detaches client waiting without stopping Session A's Run on Host.
    detach.abort();
    await expect(roundA).rejects.toBeInstanceOf(ClientRunDetachedError);
    expect(await plane.activeRun(sessionA)).toBe(questionA!.runId);

    // Create Session B while Session A is still active on the same Host.
    const createdB = await client.call('session.create', {
      requestId: createRequestId(),
      title: 'Concurrent Session B',
      surface: 'repl',
    });
    const sessionB = createdB.session.id;
    expect(sessionB).not.toBe(sessionA);
    const submittedB = await plane.submit({ sessionId: sessionB, text: 'second session', inputId: createRequestId() });
    expect(submittedB.runId).toBeDefined();
    expect(await plane.activeRun(sessionA)).toBe(questionA!.runId);

    // Answer both Sessions and confirm both settle cleanly on Host.
    expect(await plane.respondInteraction(questionA!.requestId, { kind: 'question', answer: 'red' })).toBe(true);
    const viewB = await viewWhere(plane, sessionB, current => current.interactions.length > 0);
    expect(await plane.respondInteraction(viewB.interactions[0]!.requestId, { kind: 'question', answer: 'blue' })).toBe(true);

    const [outcomeA, outcomeB] = await Promise.all([
      plane.awaitRun(sessionA, questionA!.runId),
      plane.awaitRun(sessionB, submittedB.runId!),
    ]);
    expect(outcomeA.phase).toBe('completed');
    expect(outcomeB.phase).toBe('completed');
  });
});

describe('the leases the REPL lends a v2 Host', () => {
  it('registers a credential lease with the Host and names it for the Run', async () => {
    const { client } = await replHost('answer');
    const leases = createReplLeases(client, async (_request, services) => {
      expect(services.identity.runtimeId).toBe(client.handshake.host.id);
      const lease = await services.credentials.registerScoped({ providers: [MODEL] }, async () => ({ credential: 'key' }) as never);
      return { credential: { leaseId: lease.id, mode: 'scoped', providers: [MODEL] } };
    });
    const leased = await leases({ kind: 'compaction', input: { sessionId: 'any' } });
    expect(leased).toEqual({ credential: expect.any(String) });
  });

  it('lends nothing when the CLI has no keys to lend, and refuses grants v2 cannot carry', async () => {
    const { client } = await replHost('answer');
    expect(await createReplLeases(client, async () => undefined)({ kind: 'compaction', input: { sessionId: 'any' } }))
      .toBeUndefined();
    const granting = createReplLeases(client, async () => ({ tools: ['read'] }));
    await expect(granting({ kind: 'compaction', input: { sessionId: 'any' } })).rejects.toThrow(/takes no tools/);
  });
});
