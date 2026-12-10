import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getKodaXRuntimeOwnerState, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';
import { createArtifactSdk } from '@kodax-ai/kodax/artifacts';
import { createKodaXArtifactHostPort } from '@kodax-ai/kodax/artifacts/client';

const root = fileURLToPath(new URL('../', import.meta.url));
const artifactEntry = fileURLToPath(new URL('./runtime-entry.js', import.meta.resolve('@kodax-ai/kodax/artifacts/runtime')));
const run = promisify(execFile);
test('built worker rejects a changed manifest before executing or writing artifact output', async () => {
 const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact tamper '));
 try {
  const manifest = path.join(directory, '.artifact-request-' + randomUUID() + '.json');
  await fs.writeFile(manifest, JSON.stringify({ request: { operation: 'create', input: { output: 'bad.pptx', slides: [{ elements: [] }] } }, options: { workspaceRoot: directory, browserExecutable: 'untrusted.exe' } }));
  await assert.rejects(run(process.execPath, [artifactEntry, manifest, 'a'.repeat(64)]), error => /changed after admission/.test(error.stderr));
  assert.deepEqual(await fs.readdir(directory), []);
 } finally { await fs.rm(directory, { recursive: true, force: true }); }
});

// The artifact Host port starts named tool Runs on a v2 Host client.
const v2Host = home => ensureKodaXHostClient({ homeDir: home, daemonStartupTimeoutMs: 30_000,
 client: { name: 'artifact-host-smoke', version: '1.0.0' } });
const stopV2Host = async host => {
 try { await host.call('host.stop', { requestId: randomUUID() }); } finally { host.close(); }
};

test('built Host client reads exact evidence bytes from the shared Host without a model', { timeout: 120_000 }, async () => {
 const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact Product Host '));
 const home = path.join(directory, 'home'), work = path.join(directory, 'work');
 await fs.mkdir(path.join(home, '.kodax', 'extensions'), { recursive: true }); await fs.mkdir(work);
 const bytes = await fs.readFile(path.join(root, 'tests/fixtures/images/valid-png.png')); await fs.writeFile(path.join(work, 'a.png'), bytes);
 await fs.writeFile(path.join(home, '.kodax', 'extensions', 'artifacts.mjs'),
  'import {registerArtifactTools} from ' + JSON.stringify(import.meta.resolve('@kodax-ai/kodax/artifacts/kodax')) + ';\n' +
  'import {executeManagedProcess} from ' + JSON.stringify(pathToFileURL(path.join(root, 'dist/sdk-coding.js')).href) + ';\n' +
  'export default api=>registerArtifactTools(api,{execute:executeManagedProcess,nodeExecutable:' + JSON.stringify(process.execPath) + '});');
 let host, owner;
 try {
  host = await v2Host(home);
  owner = getKodaXRuntimeOwnerState({ homeDir: home }).owner;
  const sessionId = (await host.call('session.create', { requestId: randomUUID(), projectRoot: work })).session.id;
  await host.call('session.settings.update', { requestId: randomUUID(), sessionId, patch: { permissionMode: 'full-access', provider: 'openai' } });
  const sdk = createArtifactSdk(createKodaXArtifactHostPort(host, sessionId));
  const readHistory = () => host.call('history.read', { sessionId, limit: 200 });
  const opened = await sdk.open({ path: 'a.png' }); assert.equal(opened.status, 'ready');
  const rendered = await sdk.render({ path: 'a.png', expectedSourceHash: opened.artifact.sourceHash }); assert.equal(rendered.status, 'ready');
  const image = await sdk.readEvidence({ source: rendered.evidence.source, raster: rendered.evidence.evidence[0] });
  assert.equal(image.status, 'ready'); assert.deepEqual(Buffer.from(image.image.dataBase64, 'base64'), bytes);
  const history = await readHistory(); assert.ok(history.items.some(item => item.attachments?.length));
  assert.ok(!JSON.stringify(history).includes(image.image.dataBase64));
 } finally {
  if (host) await stopV2Host(host);
  if (owner) {
   const stopped = await waitForRuntimeDaemonShutdown({ configHome: path.join(home, '.kodax'), owner });
   assert.equal(stopped.status, 'succeeded', JSON.stringify(stopped));
  }
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
 }
});

test('built KodaX Host owns PPT tool Runs and returns current pixels through the managed bridge', { timeout: 120_000 }, async () => {
 const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'artifact Host 中文 '));
 const home = path.join(directory, 'home'), workspace = path.join(directory, 'work');
 await fs.mkdir(path.join(home, '.kodax', 'extensions'), { recursive: true }); await fs.mkdir(workspace);
 const options = { nodeExecutable: process.execPath, browserExecutable: process.env.KODAX_ARTIFACT_TEST_BROWSER };
 const modelRecord = path.join(home, 'model-observations.json');
 const modelScenario = path.join(home, 'model-scenario');
 await fs.writeFile(path.join(home, '.kodax', 'extensions', 'artifacts.mjs'),
  'import {registerArtifactTools} from ' + JSON.stringify(import.meta.resolve('@kodax-ai/kodax/artifacts/kodax')) + ';\n' +
  'import {executeManagedProcess} from ' + JSON.stringify(pathToFileURL(path.join(root, 'dist/sdk-coding.js')).href) + ';\n' +
  'import {KodaXBaseProvider} from ' + JSON.stringify(pathToFileURL(path.join(root, 'dist/sdk-llm.js')).href) + ';\n' +
  'import {existsSync,writeFileSync} from "node:fs";\n' + `
 let modelCalls = 0;
 class NoModel extends KodaXBaseProvider {
  name = 'artifact-no-model'; supportsThinking = false;
  config = { apiKeyEnv: 'KODAX_ARTIFACT_TEST_KEY', model: 'offline', supportsThinking: false };
  async stream(messages) {
   modelCalls++;
   writeFileSync(${JSON.stringify(modelRecord)}, JSON.stringify({modelCalls,messages}));
   if (!existsSync(${JSON.stringify(modelScenario)})) throw new Error('Tool-only smoke must not call a model.');
   return { textBlocks: modelCalls === 1 ? [] : [{ type: 'text', text: 'Evidence prepared; no visual approval.' }], thinkingBlocks: [],
    toolBlocks: modelCalls === 1 ? [{ type: 'tool_use', id: 'scripted-render', name: 'artifact_render', input: { path: 'deck.pptx', pages: [1] } }] : [],
    stopReason: modelCalls === 1 ? 'tool_use' : 'end_turn', usage: { inputTokens: 100, outputTokens: 20 } };
  }
 }
 export default api=>{
  api.registerModelProvider({name:'artifact-no-model',factory:()=>new NoModel()});
  return registerArtifactTools(api,{execute:executeManagedProcess,...${JSON.stringify(options)}});
 };`);
 const previousKey = process.env.KODAX_ARTIFACT_TEST_KEY;
 process.env.KODAX_ARTIFACT_TEST_KEY = 'offline-fixture';
 const modelPrompt = 'Render deck.pptx with artifact_render once and return evidence readiness only.';
 let host, owner;
 try {
  host = await v2Host(home);
  owner = getKodaXRuntimeOwnerState({ homeDir: home }).owner;
  assert.notEqual(owner.pid, process.pid, 'PPT execution must live in the shared Host');
  assert.equal((await host.call('extension.list', {})).extensions.length, 1);
  const sessionId = (await host.call('session.create', { requestId: randomUUID(), projectRoot: workspace, title: 'Artifact Host smoke' })).session.id;
  await host.call('session.settings.update', { requestId: randomUUID(), sessionId,
   patch: { permissionMode: 'full-access', provider: 'artifact-no-model', model: 'offline', repoIntelligenceMode: 'off' } });
  const sdk = createArtifactSdk(createKodaXArtifactHostPort(host, sessionId));
  const invoke = (name, input) => sdk[name.slice('artifact_'.length)](input);
  const runModel = async () => {
   const { input } = await host.call('input.submit', { requestId: randomUUID(), sessionId, text: modelPrompt, budget: { maxIter: 3 } });
   const { outcome } = (await host.call('run.wait', { runId: input.runId, timeoutMs: 60_000 })).run;
   assert.equal(outcome?.status, 'completed', JSON.stringify(outcome));
  };
  const created = await invoke('artifact_create', { output: 'deck.pptx', slides: [{ elements: [{ type: 'text', text: 'Current pixels', x: 1, y: 1, width: 8, height: 1 }] }] });
  const opened = await invoke('artifact_open', { path: 'deck.pptx' });
  assert.equal(opened.artifact.sourceHash, created.artifact.sourceHash);
  assert.equal(opened.objects[0].text, 'Current pixels');
  const capture = await invoke('artifact_capture', { kind: 'temporal', target: 'owned-surface', expectedSource: { kind: 'surface', target: 'owned-surface', observedAt: '2026-10-13T00:00:00Z' }, locators: [{ kind: 'temporal', time: 0 }] });
  assert.equal(capture.status, 'unverified');
  const rendered = await invoke('artifact_render', { path: 'deck.pptx', expectedSourceHash: opened.artifact.sourceHash, pages: [1] });
  assert.equal(rendered.status, 'ready', 'PPT rendering requires prepared Chromium; run artifact_prepare or SDK prepare() before full acceptance. ' + JSON.stringify(rendered.diagnostics));
  assert.equal(rendered.evidence.source.file.sourceHash, opened.artifact.sourceHash);
  const raster = rendered.evidence.evidence[0];
  assert.equal(createHash('sha256').update(await fs.readFile(raster.path)).digest('hex'), raster.sha256);
  assert.equal(raster.locator.page, 1);
  await assert.rejects(fs.access(modelRecord), { code: 'ENOENT' });
  await fs.writeFile(modelScenario, 'AMA render');
  await runModel();
  const observations = JSON.parse(await fs.readFile(modelRecord, 'utf8'));
  const result = observations.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(item => item.type === 'tool_result' && item.tool_use_id === 'scripted-render');
  assert.ok(result && Array.isArray(result.content), JSON.stringify(result));
  assert.ok(result.content.some(item => item.type === 'image'));
  assert.equal(JSON.parse(result.content.find(item => item.type === 'text').text).status, 'ready');
 } finally {
  if (previousKey === undefined) delete process.env.KODAX_ARTIFACT_TEST_KEY;
  else process.env.KODAX_ARTIFACT_TEST_KEY = previousKey;
  if (host) await stopV2Host(host);
  if (owner) {
   const stopped = await waitForRuntimeDaemonShutdown({ configHome: path.join(home, '.kodax'), owner });
   assert.equal(stopped.status, 'succeeded', JSON.stringify(stopped));
  }
  await fs.rm(directory, { recursive: true, force: true });
 }
});
