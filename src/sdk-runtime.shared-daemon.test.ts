import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { FileSessionStorage } from '@kodax-ai/repl';

import {
  createKodaXRuntime,
  getKodaXRuntimeOwnerState,
} from "../tests/runtime-fixture.js";
import { ensureRuntimeDaemonProcess } from '@kodax-ai/host/internal/runtime-daemon/process';
import {
  readRuntimeOwnerProcessStartIdentity,
  releaseRuntimeDaemonLock,
  resolveRuntimeDaemonPaths,
  tryAcquireRuntimeDaemonLock,
  updateRuntimeOwnerPolicy,
} from '@kodax-ai/host/internal/runtime-daemon/state';

const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) {
    fs.rmSync(home, { force: true, recursive: true });
  }
});

describe('F269 shared Runtime contracts', () => {
  it('uses revision CAS for session settings and never silently overwrites', async () => {
    const runtime = await createKodaXRuntime({ homeDir: makeHome() });
    const session = await runtime.sessions.create({ title: 'CAS' });
    const initial = await runtime.sessions.getSettingsVersioned(session.id);

    const applied = await runtime.sessions.updateSettingsVersioned(
      session.id,
      { model: 'model-a', agentMode: 'ama' },
      { expectedRevision: initial.revision },
    );

    expect(applied).toEqual({
      revision: 1,
      value: { model: 'model-a', agentMode: 'ama' },
      workModeLocked: false,
    });
    await expect(runtime.sessions.updateSettingsVersioned(
      session.id,
      { model: 'model-b' },
      { expectedRevision: initial.revision },
    )).rejects.toMatchObject({ code: 'conflict' });
    await expect(runtime.sessions.getSettingsVersioned(session.id)).resolves.toEqual(applied);
    await runtime.close();
  });

  it('admits Partner sessions without rewriting identity and keeps unknown surfaces denied', async () => {
    const homeDir = makeHome();
    const sessionsDir = path.join(homeDir, 'sessions');
    const original = await createKodaXRuntime({ homeDir, sessionsDir });
    const session = await original.sessions.create({ sessionId: 'partner-session', title: 'Partner',
      surface: 'partner', profileId: 'kodax-space.partner' });
    const unknown = await original.sessions.create({ surface: 'custom-product' });
    await original.close();
    const daemon = await createKodaXRuntime({ homeDir, sessionsDir, sharedDaemonHost: true });
    try {
      await expect(daemon.sessions.load(session.id)).resolves.toMatchObject({ surface: 'partner', profileId: 'kodax-space.partner' });
      await expect(daemon.sessions.getSettingsVersioned(session.id)).resolves.toBeDefined();
      await expect(daemon.sessions.transcript(session.id)).resolves.toBeDefined();
      await expect(daemon.sessions.list()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: session.id })]));
      await expect(daemon.sessions.create({ surface: 'partner', profileId: 'kodax-space.partner' })).resolves.toMatchObject({ surface: 'partner' });
      await expect(daemon.sessions.create({ surface: 'custom-product' })).rejects.toMatchObject({ code: 'session_not_admitted' });
      await expect(daemon.sessions.load(unknown.id)).rejects.toMatchObject({ code: 'session_not_admitted' });
      expect(await daemon.catalog.executionTools!(session.id)).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'write' })]));
    } finally { await daemon.close(); }
  });

  it('joins with an atomic snapshot and emits each later event once', async () => {
    const runtime = await createKodaXRuntime({ homeDir: makeHome() });
    const session = await runtime.sessions.create({ title: 'Observe' });
    const received: string[] = [];

    const observation = await runtime.sessions.observe(session.id, (event) => {
      received.push(event.id);
    });
    await runtime.sessions.updateSettingsVersioned(
      session.id,
      { model: 'model-a' },
      { expectedRevision: observation.snapshot.settings.revision },
    );

    expect(observation.snapshot.runtimeId).toBe(runtime.identity.runtimeId);
    expect(observation.snapshot.transcriptRevision).toMatch(/^sha256:/);
    expect(observation.snapshot.session.id).toBe(session.id);
    expect(observation.snapshot.runs).toEqual([]);
    expect(observation.snapshot.pendingPermissions).toEqual([]);
    expect(received).toHaveLength(1);
    expect(new Set(received).size).toBe(received.length);

    observation.close();
    await runtime.close();
  });

  it('takes a session snapshot while unrelated sessions keep emitting events', async () => {
    const runtime = await createKodaXRuntime({ homeDir: makeHome() });
    const target = await runtime.sessions.create({ title: 'Target' });
    const noisy = await runtime.sessions.create({ title: 'Noisy' });
    let churning = true;
    const churn = (async () => {
      while (churning) await runtime.sessions.load(noisy.id);
    })();

    try {
      const observation = await runtime.sessions.observe(target.id, () => undefined);
      expect(observation.snapshot.session.id).toBe(target.id);
      observation.close();
    } finally {
      churning = false;
      await churn;
      await runtime.close();
    }
  });


  it('fences daemon auto-start while a live legacy inline owner owns the Host slot', async () => {
    const homeDir = makeHome();
    // What a KodaX from before 0.7.97-beta.6 leaves while its inline Runtime runs.
    const paths = resolveRuntimeDaemonPaths(homeDir, 'default');
    expect(updateRuntimeOwnerPolicy(paths, 'inline', 0)).toMatchObject({ mode: 'inline', revision: 1 });
    const processStartIdentity = readRuntimeOwnerProcessStartIdentity(process.pid);
    const inline = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: 'inline-before-beta6', pid: process.pid, createdAt: new Date().toISOString(), kind: 'inline',
      ...(processStartIdentity === undefined ? {} : { processStartIdentity }),
    });
    if (!inline) throw new Error('Expected the inline owner lock.');
    try {
      const before = getKodaXRuntimeOwnerState({ homeDir });
      await expect(ensureRuntimeDaemonProcess({ homeDir, profile: 'default' }))
        .rejects.toThrow(/Runtime owner is active or its liveness is unverified/i);
      expect(getKodaXRuntimeOwnerState({ homeDir })).toEqual(before);
    } finally {
      releaseRuntimeDaemonLock(inline);
    }
  });

  it('keeps persistent permission grants under the single Runtime owner', async () => {
    const homeDir = makeHome();
    const runtime = await createKodaXRuntime({
      homeDir,
      sharedDaemonHost: true,
    });
    const decision = runtime.permissions.request({
      sessionId: 'session-grant',
      runId: 'run-grant',
      toolName: 'write',
      toolInput: { path: 'notes.md', content: 'hello' },
      executionCwd: homeDir,
    });
    const [pending] = await runtime.permissions.listPending({ runId: 'run-grant' });
    if (!pending) throw new Error('expected permission request');
    const persistent = pending.grantSuggestions
      ?.find((suggestion) => suggestion.kind === 'persistent');
    if (!persistent) throw new Error('expected Runtime-issued persistent suggestion');
    expect(await runtime.permissions.respond(pending.id, {
      type: 'allow_always',
      suggestionId: persistent.id,
    })).toBe(true);
    await expect(decision).resolves.toMatchObject({ type: 'allow_always' });
    await runtime.close();

    const reopened = await createKodaXRuntime({
      homeDir,
      sharedDaemonHost: true,
    });
    await expect(reopened.permissions.listGrants()).resolves.toMatchObject({
      revision: 1,
      value: [expect.objectContaining({
        scope: expect.objectContaining({
          toolName: 'write',
          matcher: expect.objectContaining({ kind: 'exact-path' }),
        }),
      })],
    });
    await reopened.close();
  });
});

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-f269-runtime-'));
  homes.push(home);
  return home;
}
