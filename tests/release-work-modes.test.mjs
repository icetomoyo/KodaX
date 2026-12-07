import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { createRequestId, ensureKodaXHostClient } from '../dist/sdk-client.js';
import { FileSessionStorage } from '../dist/sdk-repl.js';

// The archive is the CLI binary, and the CLI speaks protocol v2 only, so this
// gate drives the packaged Host over v2. Space ships the npm package, whose
// v1 client is gated by the package tests until T15.
const exec = promisify(execFile);
function finish(response, delta, reason = 'stop') {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify({ id: 'offline-release', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: reason }] })}\n\ndata: [DONE]\n\n`);
}
async function until(read) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (await read()) return; await delay(50); }
  throw new Error('Timed out waiting for a durable Script read receipt');
}
async function awaitRun(client, runId) {
  for (;;) {
    try { return (await client.call('run.wait', { runId, timeoutMs: 60_000 })).run; } catch (error) {
      if (error.kodaxCode !== 'timeout') throw error;
    }
  }
}
const updateSettings = (client, sessionId, patch, ifRevision) => client.call('session.settings.update', {
  requestId: createRequestId(), sessionId, patch, ...(ifRevision === undefined ? {} : { ifRevision }) });

async function verifyArchiveHistory(client, storage, workspace, previouslyAdmitted) {
  const id = previouslyAdmitted ? 'archive-history-active' : 'archive-history-cold';
  const first = 'Archive history first question ARCHIVEHISTORYANCHOR7';
  const second = 'Archive history follow up';
  await storage.save(id, { title: 'Archive history fixture', gitRoot: workspace, messages: [
    { role: 'user', content: first }, { role: 'assistant', content: 'First answer' },
    { role: 'user', content: second }, { role: 'assistant', content: 'Second answer' },
  ] });
  if (previouslyAdmitted) await updateSettings(client, id, { permissionMode: 'full-access' });
  const search = await client.call('history.search', { sessionId: id, query: 'ARCHIVEHISTORYANCHOR7' });
  assert.equal(search.items.length, 1);
  const page = await client.call('history.read', { sessionId: id, limit: 1, around: { itemId: search.items[0].itemId } });
  const selected = page.items.find(item => item.text === first);
  assert.ok(selected, JSON.stringify(page));
  assert.equal(page.locatedItemId, selected.id);
  assert.ok(page.newerCursor);
  assert.equal((await client.call('history.read', { sessionId: id, limit: 1, cursor: page.newerCursor })).items[0].text, 'First answer');
  // Full text routes through the daemon's own lazily loaded history reader.
  assert.equal((await client.call('item.read', { sessionId: id, itemId: selected.id })).text, first);
  const target = await client.call('history.resolveTurn', { sessionId: id, turn: { kind: 'item', itemId: selected.id } });
  assert.equal(target.turn?.excerpt, first, JSON.stringify(target));
  assert.equal(target.turn.hasLaterTurn, true);
  const { session: child } = await client.call('session.fork', { requestId: createRequestId(), sessionId: id, turn: target.turn.ref });
  const contents = async sessionId => (await client.call('history.read', { sessionId })).items.map(item => item.text);
  assert.deepEqual(await contents(child.id), [first, 'First answer']);
  assert.deepEqual(await contents(id), [first, 'First answer', second, 'Second answer']);
  const rewind = async () => {
    const confirmation = await client.call('history.resolveTurn', { sessionId: id, turn: { kind: 'index', index: 0 } });
    assert.ok(confirmation.turn, JSON.stringify(confirmation));
    await client.call('session.rewind', { requestId: createRequestId(), sessionId: id, turn: confirmation.turn.ref });
  };
  let refreshedColdBoundary = false;
  try { await rewind(); } catch (error) {
    if (previouslyAdmitted || error.kodaxCode !== 'resync_required') throw error;
    // A first write can acquire a durable Actor claim on a cold legacy session.
    assert.deepEqual(await contents(id), [first, 'First answer', second, 'Second answer']);
    refreshedColdBoundary = true;
    await rewind();
  }
  assert.deepEqual(await contents(id), [first, 'First answer']);
  return { session: previouslyAdmitted ? 'admitted' : 'cold', refreshedColdBoundary };
}

// Invoked on the matching native CI runner after creating the exact release archive.
// Every provider request terminates at this loopback fixture; no external model is used.
test('release archive preserves work modes, partial effects, cancellation and restart on its shipped runtime', { timeout: 180_000 }, async t => {
  const archive = process.env.KODAX_MODE_RELEASE_ARCHIVE;
  assert.ok(archive, 'Set KODAX_MODE_RELEASE_ARCHIVE to the archive for this host platform');
  const temporary = await realpath(os.tmpdir());
  const root = await mkdtemp(path.join(temporary, 'kodax-release-modes-'));
  const evidence = process.env.KODAX_MODE_RELEASE_EVIDENCE
    ? path.resolve(process.env.KODAX_MODE_RELEASE_EVIDENCE)
    : await mkdtemp(path.join(temporary, 'kodax-release-evidence-'));
  await mkdir(evidence, { recursive: true });
  const packageDir = path.join(root, 'package');
  const homeDir = path.join(root, 'home');
  const configHome = path.join(homeDir, '.kodax');
  const workspace = path.join(root, 'workspace');
  const binary = path.join(packageDir, process.platform === 'win32' ? 'kodax.exe' : 'kodax');
  const requests = [];
  const primaryRequests = [];
  const failures = [];
  const cases = [];
  let nativeShellContract;
  let active;
  let client;
  let sessionId;
  let release = () => {};
  let hostStarted = false;
  let completedAssertions = false;
  const phase = name => process.stderr.write(`[release-mode] ${name}\n`);
  const wait = async (promise, signal = t.signal) => {
    signal.throwIfAborted();
    let abort;
    const aborted = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
    });
    try { return await Promise.race([promise, aborted]); }
    finally { signal.removeEventListener('abort', abort); }
  };
  // Preserve the OS PowerShell module search path: rebuilding it can stall
  // Add-Type on Windows runners. Do not forward provider credentials, proxy
  // configuration or ambient KodaX overrides.
  const systemEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|PROCESSOR_ARCHITECTURE|PSModulePath|LANG|LC_ALL)$/i.test(key)));
  const environment = { ...systemEnvironment, KODAX_HOME: configHome, KODAX_TRACING: '0',
    KODAX_RELEASE_MODE_KEY: 'offline-only', NODE_PATH: '', NODE_OPTIONS: '',
    // Windows keeps OS utilities but removes Node/Bun/Git installations from child PATH.
    ...(process.platform === 'win32' ? { PATH: [process.env.SystemRoot, path.join(process.env.SystemRoot, 'System32'),
      path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0')].join(';') } : {}) };
  const cli = (args, signal = t.signal) => exec(binary, args, { cwd: workspace, env: environment, windowsHide: true,
    signal, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
  const server = createServer(async (request, response) => {
    try {
      let body = ''; for await (const chunk of request) body += chunk;
      const parsed = JSON.parse(body);
      requests.push(parsed);
      assert.ok(requests.length <= 32, 'Offline request guard exceeded');
      const names = (parsed.tools ?? []).map(tool => tool.function?.name ?? tool.name);
      if (!names.includes('todo_update')) {
        // Record auxiliary requests separately. This fixture does not evaluate memory generation.
        finish(response, { content: '{}' }); return;
      }
      primaryRequests.push(parsed);
      assert.ok(active, 'Unexpected root generation');
      const step = active.requests.length;
      active.requests.push(parsed);
      assert.ok(names.includes('undo') && names.includes('bash') && names.includes('spawn_agent'));
      const expectsScript = active.toolMode === 'script';
      assert.equal(names.includes('script_exec'), expectsScript);
      assert.equal(names.includes('read'), !expectsScript);
      // This fixture runs with repoIntelligenceMode 'off', and the AMA Worker
      // now honors that: no repository-intelligence tool ships in any mode.
      assert.equal(names.includes('relationship_scan'), false);
      const definitions = (parsed.tools ?? []).map(tool => tool.function ?? tool);
      const shell = definitions.find(tool => tool.name === 'bash');
      assert.ok(shell?.description);
      assert.equal(shell.parameters?.properties?.run_in_background?.type, 'boolean');
      if (nativeShellContract) assert.deepEqual(shell, nativeShellContract,
        'All work modes retain the same native shell contract');
      else nativeShellContract = shell;
      if (expectsScript) {
        assert.ok(definitions.find(tool => tool.name === 'script_exec').description.includes('Callable tools (TypeScript signatures'));
      } else {
        assert.equal(definitions.find(tool => tool.name === 'glob').description, 'Find file paths by glob.');
      }
      assert.ok(step < (active.code ? 2 : 1), 'Unexpected extra root generation');
      if (active.gate && step === 0) { active.enter(); await active.gate; }
      if (active.code && step === 0) {
        finish(response, { tool_calls: [{ index: 0, id: `cell-${active.name}`, type: 'function',
          function: { name: 'script_exec', arguments: JSON.stringify({ code: active.code }) } }] }, 'tool_calls');
      } else {
        if (active.code) {
          const result = parsed.messages.find(message => message.role === 'tool' && message.tool_call_id === `cell-${active.name}`);
          assert.ok(result, 'Missing original Script result');
          assert.match(result.content, /RELEASE_VALUE/);
          if (active.name === 'partial') assert.match(result.content, /intentional partial stop/);
        }
        finish(response, { content: active.name === 'partial' ? 'The edit completed; the cell then failed intentionally.' : 'Offline evidence verified.' });
      }
    } catch (error) {
      failures.push(String(error));
      process.stderr.write(`Offline release fixture failed: ${String(error)}\n`);
      if (!response.headersSent) response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
  const connect = async () => {
    phase('starting packaged daemon');
    // The packaged daemon's cold start on a runner can exceed the CLI's 5s
    // default readiness budget; ask for the same 60s ceiling used elsewhere.
    await cli(['host', 'start', '--home', homeDir, '--timeout-ms', '60000', '--json']); hostStarted = true;
    const descriptor = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.json'), 'utf8'));
    client = await wait(ensureKodaXHostClient({ homeDir, daemonStartupTimeoutMs: 60_000,
      client: { name: 'release-work-modes', version: '1.0.0' } }));
    // A Host this SDK started in place of the packaged one would prove nothing about the archive.
    assert.equal(client.handshake.host.id, descriptor.runtimeId);
    return descriptor.runtimeId;
  };
  const stop = async () => {
    phase('stopping packaged daemon');
    try {
      // Close first: the client would otherwise start a Host again once the packaged one stops.
      client?.close();
      if (client) await wait(client.closed, AbortSignal.timeout(10_000));
    } finally {
      client = undefined;
      if (hostStarted) {
        const result = JSON.parse((await cli(['host', 'stop', '--home', homeDir, '--json'], AbortSignal.timeout(20_000))).stdout);
        assert.ok(result.stopped || result.reason === 'stopped', JSON.stringify(result));
        hostStarted = false;
      }
    }
  };
  const readSettings = () => client.call('session.settings.get', { sessionId });
  const update = (patch, ifRevision) => updateSettings(client, sessionId, patch, ifRevision);
  const run = async (name, mode, toolMode, code, gated = false) => {
    phase(`running ${name} (${mode}/${toolMode})`);
    let enter = () => {};
    const entered = new Promise(resolve => { enter = resolve; });
    active = { name, mode, toolMode, code, requests: [], enter,
      ...(gated ? { gate: new Promise(resolve => { release = resolve; }) } : {}) };
    const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId, text: `Release check: ${name}.` });
    assert.ok(input.runId, JSON.stringify(input));
    const handle = { runId: input.runId, result: awaitRun(client, input.runId) };
    if (gated) {
      await wait(Promise.race([entered, handle.result.then(result => { throw new Error(`Run ended before gate: ${JSON.stringify(result)}`); })]));
      const snapshot = await readSettings();
      await assert.rejects(update({ workMode: 'coding' }), { kodaxCode: 'conflict' });
      await assert.rejects(update({ workMode: 'coding' }, snapshot.revision), { kodaxCode: 'conflict' });
      release();
    }
    return handle;
  };
  const complete = async handle => {
    const result = await wait(handle.result);
    assert.equal(result.outcome?.status, 'completed', JSON.stringify(result));
    assert.equal(active.requests.length, active.code ? 2 : 1);
    cases.push({ name: active.name, mode: active.mode, toolMode: active.toolMode, primaryRequests: active.requests.length, outcome: result.outcome.status });
    phase(`completed ${active.name}`);
  };
  const newSession = async (title, workMode, toolMode) => {
    const { session } = await client.call('session.create', { requestId: createRequestId(), projectRoot: workspace, title });
    sessionId = session.id;
    await update({ permissionMode: 'full-access', effort: 'off', repoIntelligenceMode: 'off',
      ...(workMode === undefined ? {} : { workMode }),
      ...(toolMode === undefined ? {} : { toolMode }) });
  };
  try {
    await wait((async () => {
      phase('extracting archive');
      await Promise.all([mkdir(packageDir), mkdir(workspace), mkdir(configHome, { recursive: true })]);
      // MSYS GNU tar treats drive-letter arguments (C:/...) as remote tape
      // specs; keep both tar paths relative to the extraction directory.
      await exec('tar', ['-xf', path.relative(packageDir, path.resolve(archive)), '-C', '.'], { cwd: packageDir, signal: t.signal, windowsHide: true, timeout: 60_000 });
      const windowsPrograms = JSON.parse(await readFile(path.join(packageDir, 'windows-effect-job-programs.json'), 'utf8'));
      assert.deepEqual(Object.fromEntries(Object.entries(windowsPrograms).map(([name, text]) =>
        [name, createHash('sha256').update(text, 'utf8').digest('hex')])), {
        effectJob: 'c9696ac7595a83d47d40f8e714f76ae6d1991836c39b163251a97a1b4097fe61',
        sidProbe: '02307259d2398a467692c41e5673fccd141f7ad08d4862601e99f6fae63f05ce',
      });
      if (process.platform === 'win32') for (const runtime of ['node', 'bun']) {
        await assert.rejects(exec(path.join(process.env.SystemRoot, 'System32/where.exe'), [runtime], { env: environment, windowsHide: true }), { code: 1 });
      }
      await writeFile(path.join(workspace, 'fixture.txt'), 'RELEASE_VALUE=1\n');
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ provider: 'release-local', model: 'fixture',
        permissionMode: 'full-access', lsp: false, repoIntelligenceMode: 'off', customProviders: [{
          name: 'release-local', protocol: 'openai', baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
          apiKeyEnv: 'KODAX_RELEASE_MODE_KEY', model: 'fixture', contextWindow: 128000, reasoning: 'none' }] }));
      assert.match((await cli(['--help'])).stdout, /--work-mode/);
      const firstHost = await connect();
      await newSession('Default Coding mode');
      assert.equal((await readSettings()).settings.workMode ?? 'coding', 'coding');
      assert.equal((await readSettings()).settings.toolMode ?? 'script', 'script');
      await complete(await run('default', 'coding', 'script'));
      await newSession('First Agent selection', 'agent', 'direct');
      await complete(await run('agent', 'agent', 'direct', undefined, true));
      const locked = await readSettings();
      assert.equal(locked.workModeLocked, true);
      const beforeLockedRequests = primaryRequests.length;
      await assert.rejects(update({ workMode: 'coding' }), { kodaxCode: 'conflict' });
      await assert.rejects(update({ workMode: null }), { kodaxCode: 'conflict' });
      await assert.rejects(update({ workMode: null }, locked.revision), { kodaxCode: 'conflict' });
      active = { name: 'locked-cli-override', mode: 'coding', toolMode: 'direct', requests: [] };
      await assert.rejects(cli(['-p', 'Do not change the locked Agent mode.', '--session', sessionId,
        '--work-mode', 'coding', '--effort', 'off']), error => /Work mode is fixed/.test(String(error.stderr || error.message)));
      assert.equal(primaryRequests.length, beforeLockedRequests);
      assert.equal(active.requests.length, 0);
      assert.equal((await readSettings()).settings.workMode, 'agent');
      cases.push({ name: active.name, mode: 'agent', toolMode: 'direct', primaryRequests: 0, outcome: 'rejected' });
      await newSession('First Script selection', 'coding', 'script');
      await assert.rejects(update({ workMode: 'script' }), { kodaxCode: 'invalid_params' });
      await complete(await run('partial', 'coding', 'script', "await tools.read({path:'fixture.txt'}); await tools.edit({path:'fixture.txt',edits:[{old_string:'RELEASE_VALUE=1',new_string:'RELEASE_VALUE=2'}]}); throw Error('intentional partial stop');"));
      assert.equal(await readFile(path.join(workspace, 'fixture.txt'), 'utf8'), 'RELEASE_VALUE=2\n');
      const storage = new FileSessionStorage({ sessionsDir: path.join(configHome, 'sessions'), configHome });
      const before = (await storage.load(sessionId)).extensionRecords.filter(record => record.extensionId === 'kodax.script');
      assert.ok(before.some(record => record.type === 'call.settled'));
      await update({ model: 'fixture-next' });
      assert.equal((await readSettings()).settings.workMode, 'coding');
      assert.equal((await readSettings()).settings.toolMode, 'script');
      await stop();
      assert.notEqual(await connect(), firstHost);
      assert.equal((await readSettings()).settings.workMode, 'coding');
      assert.equal((await readSettings()).settings.toolMode, 'script');
      const after = (await storage.load(sessionId)).extensionRecords;
      for (const record of before) assert.ok(after.some(saved => JSON.stringify(saved) === JSON.stringify(record)));
      await complete(await run('restored', 'coding', 'script', "return (await tools.read({path:'fixture.txt'})).text();"));
      assert.equal(active.requests[0].model, 'fixture-next');
      assert.equal(await readFile(path.join(workspace, 'fixture.txt'), 'utf8'), 'RELEASE_VALUE=2\n');

      const cancellationCode = "const read = await tools.read({path:'fixture.txt'}); const end=Date.now()+5000; while(Date.now()<end) {} await tools.write({path:'cancel-probe.txt',content:'reachable'}); return read.text();";
      const cancelled = await run('cancelled', 'coding', 'script', cancellationCode);
      await until(async () => (await storage.load(sessionId)).extensionRecords.some(record => record.type === 'call.settled' && record.data?.runId === cancelled.runId));
      await client.call('run.stop', { requestId: createRequestId(), runId: cancelled.runId });
      assert.equal((await wait(cancelled.result)).outcome?.status, 'interrupted');
      assert.equal(active.requests.length, 1);
      await assert.rejects(readFile(path.join(workspace, 'cancel-probe.txt')), { code: 'ENOENT' });
      cases.push({ name: 'cancelled', mode: 'coding', toolMode: 'script', primaryRequests: 1, outcome: 'interrupted' });
      // Identical code without cancellation reaches the write; absence above is not an unreachable-code tautology.
      await complete(await run('cancel-control', 'coding', 'script', cancellationCode));
      assert.equal(await readFile(path.join(workspace, 'cancel-probe.txt'), 'utf8'), 'reachable');

      await newSession('First CLI Agent selection');
      active = { name: 'cli-first-selection', mode: 'agent', toolMode: 'script', requests: [] };
      await cli(['-p', 'Check first Agent selection.', '--session', sessionId, '--work-mode', 'agent', '--effort', 'off']);
      assert.equal(active.requests.length, 1);
      const selected = await readSettings();
      assert.equal(selected.settings.workMode, 'agent');
      assert.equal(selected.workModeLocked, true);
      cases.push({ name: active.name, mode: active.mode, toolMode: active.toolMode, primaryRequests: 1 });
      await newSession('Clear before first Run', 'agent', 'direct');
      assert.equal((await readSettings()).workModeLocked, false);
      await update({ workMode: null, toolMode: null });
      await complete(await run('cleared-default', 'coding', 'script'));
      // Stop the daemon so the fresh Host has not cached a proven Script executor.
      await stop();
      const worker = path.join(packageDir, 'script-worker.cjs');
      await rename(worker, `${worker}.missing`);
      try {
        await connect();
        await newSession('Missing Script worker preflight', undefined, 'direct');
        // Completed Runs can still have owned Memory review requests in flight.
        // Missing-worker preflight must not start a new primary generation.
        const requestCount = primaryRequests.length;
        await assert.rejects(update({ toolMode: 'script' }), { kodaxCode: 'unavailable', reason: 'script_executor_unavailable' });
        assert.equal((await readSettings()).settings.workMode ?? 'coding', 'coding');
        assert.equal((await readSettings()).settings.toolMode, 'direct');
        assert.equal(primaryRequests.length, requestCount);
      } finally { await rename(`${worker}.missing`, worker); }
      phase('verifying saved history and exact mutations on the packaged host');
      for (const previouslyAdmitted of [true, false]) {
        const result = await verifyArchiveHistory(client, storage, workspace, previouslyAdmitted);
        cases.push({ name: 'history-locate-resolve-fork-rewind', primaryRequests: 0, ...result });
      }
      assert.deepEqual(failures, []);
      completedAssertions = true;
    })());
  } catch (error) {
    failures.push(`Harness: ${String(error)}`);
    throw error;
  } finally {
    phase('cleaning up fixture');
    release();
    try {
      const cleanupSignal = AbortSignal.timeout(20_000);
      try {
        if (client) {
          const { activeRunIds, queuedRunIds } = await wait(client.call('host.preflight', {}), cleanupSignal);
          for (const runId of [...activeRunIds, ...queuedRunIds]) {
            await wait(client.call('run.stop', { requestId: createRequestId(), runId }), cleanupSignal);
          }
        }
      } finally {
        await stop();
      }
    } catch (error) {
      failures.push(`Cleanup: ${String(error)}`);
      throw error;
    } finally {
      server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve));
      await writeFile(path.join(evidence, 'requests.json'), JSON.stringify(requests, null, 2));
      await writeFile(path.join(evidence, 'report.json'), JSON.stringify({ platform: process.platform, arch: process.arch,
        archiveSha256: createHash('sha256').update(await readFile(archive)).digest('hex'), cases, failures,
        primaryRequests: primaryRequests.length, auxiliaryRequests: requests.length - primaryRequests.length,
        capturedRequests: requests.length,
        externalModelCalls: 0, completedAssertions }, null, 2));
      process.stderr.write(`Offline release evidence: ${evidence}\n`);
      if ((!completedAssertions || failures.length > 0) && existsSync(path.join(configHome, 'runtime'))) {
        await cp(path.join(configHome, 'runtime'), path.join(evidence, 'runtime'), {
          recursive: true, filter: source => path.basename(source) !== 'daemon.token',
        });
      }
      if (path.dirname(root) !== temporary || !path.basename(root).startsWith('kodax-release-modes-')) throw new Error('Unsafe cleanup');
      if (completedAssertions && failures.length === 0) {
        await rm(root, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
      } else {
        process.stderr.write(`Retained failed release fixture: ${root}\n`);
      }
    }
  }
});
