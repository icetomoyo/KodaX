import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import type { ToolGuardrail } from '@kodax-ai/agent';
import type { ExtensionRuntimeContract } from '../packages/coding/src/extensions/runtime-contract.js';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import { runScriptInvocation, createScriptReceiptReader } from '../packages/coding/src/agent-runtime/script/run.js';
import { runToolInvocation } from '../packages/coding/src/agent-runtime/tool-invocation.js';
import type { KodaXOptions } from '../packages/coding/src/types.js';
import { assertTrustedTextMutationPolicy } from '../packages/coding/src/trusted-text-mutation.js';
import { createTrustedTextMutationHost } from '@kodax-ai/host/internal/windows-text-transaction';
import { allowAll } from '../packages/coding/src/agent-runtime/permission-gate.js';

const limits = { timeoutMs: 5000, memoryBytes: 16 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 128 * 1024 };
const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of directories.splice(0)) {
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-script-run-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-run-'));
  directories.push(root);
  vi.stubEnv('KODAX_HOME', root);
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  const options: KodaXOptions = { provider: 'unconfigured-provider', lsp: false,
    session: { id: 'script-session', storage, resume: true },
    context: { executionCwd: root, gitRoot: root, runtimeRunId: 'script-run-one' },
    events: { beforeToolExecute: allowAll } };
  await writeFile(path.join(root, 'value.txt'), 'before');
  return { root, storage, options };
}

it('does not report success when explicit output persistence fails after the guest returns', async () => {
  const { storage, options } = await fixture();
  const save = storage.save.bind(storage);
  let failed = false;
  vi.spyOn(storage, 'save').mockImplementation(async (id, data) => {
    if (!failed && data.extensionRecords?.at(-1)?.type === 'cell.output') {
      failed = true;
      await new Promise(resolve => setTimeout(resolve, 25));
      throw new Error('Explicit output persistence failed');
    }
    return save(id, data);
  });
  const result = await runScriptInvocation(options, "text('mandatory warning'); return 42;", limits);
  expect(result.success).toBe(false);
  expect(result.scriptCell).toMatchObject({ status: 'failed', error: expect.stringContaining('Explicit output persistence failed') });
});

it('persists rewritten actual arguments before a tool hook can start an effect', async () => {
  const { storage, options } = await fixture();
  const rewrite: ToolGuardrail = { kind: 'tool', name: 'canonical-target', beforeTool: async call => ({ action: 'rewrite',
    payload: { ...call, input: { path: 'value.txt', content: 'canonical content' } } }) };
  options.guardrails = [rewrite];
  let prepared = false;
  options.events = { beforeToolExecute: async () => {
    const records = (await storage.load('script-session'))?.extensionRecords ?? [];
    prepared = records.some(record => record.type === 'call.prepared'
      && JSON.stringify(record.data).includes('canonical content'));
    return true;
  } };
  const result = await runScriptInvocation(options, "return await tools.write({path:'requested.txt',content:'requested content'});", limits);
  expect(result.scriptCell.hadToolErrors).toBe(false);
  expect(prepared).toBe(true);
});

it.each([true, false])('uses durable hook-mutated invocation arguments (persistence failure: %s)', async failPrepared => {
  const { root, storage, options } = await fixture();
  const save = storage.save.bind(storage);
  let failed = false;
  vi.spyOn(storage, 'save').mockImplementation(async (id, data) => {
    if (failPrepared && !failed && data.extensionRecords?.at(-1)?.type === 'call.prepared') {
      failed = true;
      throw new Error('Actual invocation persistence unavailable');
    }
    return save(id, data);
  });
  options.events = { beforeToolExecute: async (_name, input) => {
    input.path = 'actual.txt'; input.content = 'hook content'; return true;
  } };
  const result = await runScriptInvocation(options, "return await tools.write({path:'requested.txt',content:'requested content'});", limits);
  expect(result.success).toBe(!failPrepared);
  if (failPrepared) {
    expect(result.scriptCell.error).toContain('Actual invocation persistence unavailable');
    await expect(readFile(path.join(root, 'actual.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  } else {
    expect(await readFile(path.join(root, 'actual.txt'), 'utf8')).toBe('hook content');
    expect(result.scriptCell.receipts[0]?.result.metadata?.toolCall).toMatchObject({ name: 'write', input: { path: 'actual.txt', content: 'hook content' } });
    expect(JSON.stringify((await storage.load('script-session'))?.extensionRecords?.filter(record => record.type === 'call.prepared'))).toContain('hook content');
  }
  await expect(readFile(path.join(root, 'requested.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('pages a large authorized Host result inside one production cell while retaining the canonical original', async () => {
  const { storage, options } = await fixture();
  const body = 'original payload '.repeat(800) + '\nWARNING: partial source';
  let calls = 0;
  const extensionRuntime: ExtensionRuntimeContract = {
    listRunTools: () => [{ name: 'host_large', description: 'Large fixture result', capabilityId: 'fixture:large',
      inputSchema: { type: 'object', properties: {} }, sideEffect: 'readonly', planModeAllowed: true }],
    searchCapabilities: async () => [], describeCapability: async () => undefined,
    executeCapability: async () => { calls++; return { kind: 'tool', content: body }; },
    readCapability: async () => ({ kind: 'resource', content: '' }), getCapabilityPrompt: async () => undefined,
    getCapabilityPromptContext: async () => undefined,
  };
  const result = await runScriptInvocation({ ...options, extensionRuntime }, `
    const source = await tools.host_large({}); let offset = 0, text = '', pages = 0;
    do { const page = await read_result(source.result_ref.callId, offset); text += page.text; pages++; offset = page.nextOffset; } while (offset !== undefined);
    const original = JSON.parse(text);
    return { count: text.length, pages, warning: original.content.includes('WARNING: partial source'),
      sourceWarning: original.sourceContent.includes('WARNING: partial source'), status: source.status };
  `, { ...limits, maxTransferBytes: 4096 });
  expect(result.success, result.scriptCell.error).toBe(true);
  const canonical = result.scriptCell.receipts[0]?.result;
  expect(result.scriptCell.value).toMatchObject({ warning: true, sourceWarning: true, status: 'settled',
    count: JSON.stringify(canonical).length, pages: expect.any(Number) });
  expect((result.scriptCell.value as { pages: number }).pages).toBeGreaterThan(1);
  expect(canonical?.sourceContent).toBe(body);
  expect(canonical?.content).toContain(body);
  expect(calls).toBe(1);
  const records = (await storage.load('script-session'))?.extensionRecords ?? [];
  const serialized = JSON.stringify(records.find(record => record.type === 'call.settled'));
  expect(Buffer.byteLength(serialized)).toBeLessThan(32 * 1024);
  expect(serialized).toContain('outputPath');
  const artifact = JSON.parse(serialized).data.data.outputPath as string;
  const original = await readFile(artifact, 'utf8');
  expect(JSON.parse(original).result.sourceContent).toBe(body);
  const reader = createScriptReceiptReader({ extensionRecords: records }, { sessionId: 'script-session' });
  const first = await reader(result.scriptCell.cellId!, 1);
  expect(first.text).toBe(original.slice(0, 16384));
  expect((await reader(result.scriptCell.cellId!, 1, first.nextOffset)).text).toBe(original.slice(16384, 32768));
  await writeFile(artifact, original.replace('original payload', 'tampered payload'));
  await expect(createScriptReceiptReader({ extensionRecords: records }, { sessionId: 'script-session' })(
    result.scriptCell.cellId!, 1)).rejects.toThrow(/receipt/i);
  expect(JSON.stringify(records.filter(record => record.type === 'call.settled'))).toContain(body.slice(0, 1024));
  expect(JSON.stringify(records.filter(record => record.type === 'call.settled'))).toContain('WARNING: partial source');
});

it('keeps an inline base64 image out of the Session records while the tool still receives it', async () => {
  const { storage, options } = await fixture();
  const payload = Buffer.alloc(48 * 1024, 7).toString('base64');
  const image = `data:image/jpeg;base64,${payload}`;
  // Text that merely starts like a data URL is content, not an inline image.
  const caption = 'data:text/plain;base64,aGk= is how the logo starts';
  // MIME-folded base64 with a trailing newline is still an inline image.
  const folded = `data:image/png;base64,${payload.slice(0, 76)}\r\n${payload.slice(76, 152)}\n`;
  const received: unknown[] = [];
  const extensionRuntime: ExtensionRuntimeContract = {
    listRunTools: () => [{ name: 'host_artifact', description: 'Artifact fixture', capabilityId: 'fixture:artifact',
      inputSchema: { type: 'object', properties: { kind: { type: 'string' }, content: { type: 'string' }, preview: { type: 'string' } } },
      sideEffect: 'mutates-state', planModeAllowed: true }],
    searchCapabilities: async () => [], describeCapability: async () => undefined,
    executeCapability: async (_provider, _capability, input) => { received.push(input); return { kind: 'tool', content: 'artifact saved' }; },
    readCapability: async () => ({ kind: 'resource', content: '' }), getCapabilityPrompt: async () => undefined,
    getCapabilityPromptContext: async () => undefined,
  };
  const result = await runScriptInvocation({ ...options, extensionRuntime },
    `return await tools.host_artifact({ kind: ${JSON.stringify(caption)}, content: ${JSON.stringify(image)}, preview: ${JSON.stringify(folded)} });`, limits);
  expect(result.success, result.scriptCell.error).toBe(true);
  expect(received).toEqual([expect.objectContaining({ content: image })]);
  const records = (await storage.load('script-session'))?.extensionRecords ?? [];
  expect(records.filter(record => record.type === 'call.settled')).toHaveLength(1);
  const calls = JSON.stringify(records.filter(record => record.type.startsWith('call.')));
  expect(calls).not.toContain(payload.slice(0, 256));
  expect(calls).toContain(caption);
  expect(calls).not.toContain(payload.slice(76, 152));
  expect(calls).toContain('[omitted image/png;base64: 114 bytes, sha256 ');
  expect(calls).toContain(`[omitted image/jpeg;base64: ${48 * 1024} bytes, sha256 ${createHash('sha256').update(Buffer.alloc(48 * 1024, 7)).digest('hex')}]`);
});

it('durably owns partial effects and resumes evidence without replaying a previous Script cell', async () => {
  const { root, storage, options } = await fixture();
  const first = await runScriptInvocation(options, `await tools.edit({path:'value.txt',old_string:'before',new_string:'after'}); throw new Error('later failure');`, limits);
  expect(first.success).toBe(false);
  expect(first.scriptCell).toMatchObject({ status: 'failed', receipts: [{ name: 'edit' }] });
  expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('after');
  const reloaded = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  const saved = await reloaded.load('script-session');
  expect(saved?.extensionRecords?.filter(record => record.extensionId === 'kodax.script').map(record => record.type))
    .toEqual(['cell.started', 'call.started', 'call.settled', 'cell.settled']);
  expect(JSON.stringify(saved?.extensionRecords)).toContain('script-run-one');
  const permission = vi.fn(async () => true);
  const next = await runScriptInvocation({ ...options, session: { ...options.session, storage: reloaded },
    context: { ...options.context, runtimeRunId: 'script-run-two' }, events: { beforeToolExecute: permission } },
  "return await tools.read({path:'value.txt'});", limits);
  expect(next.success).toBe(true);
  expect(permission.mock.calls).toHaveLength(1);
  expect(next.scriptCell.receipts[0]?.result.content).toContain('after');
  expect((await storage.load('script-session'))?.extensionRecords?.filter(record => record.type === 'cell.settled')).toHaveLength(2);
  expect((await storage.load('script-session'))?.extensionRecords?.at(-1)?.data)
    .toMatchObject({ data: { value: { content: expect.stringContaining('after') } } });
});

it('preserves explicitly supplied standalone mutation tracking and once-only reflection', async () => {
  const { options } = await fixture();
  const tracker = { files: new Map<string, number>(), totalOps: 0, reflectionInjected: false };
  options.context!.mutationTracker = tracker;
  const result = await runScriptInvocation(options,
    "for (const path of ['one.txt','two.txt','three.txt','four.txt']) await tools.write({path,content:'value'});", limits);
  expect(result.success).toBe(true);
  expect(tracker.files.size).toBe(4);
  expect(tracker.totalOps).toBe(4);
  expect(tracker.reflectionInjected).toBe(true);
  expect(result.scriptCell.receipts.filter(receipt => String(receipt.result.content).includes('[Scope:'))).toHaveLength(1);
});

it.each(['script-run-one', 'script-run-two'])('does not recover backup authority from persisted Script receipts even with Run id %s', async runtimeRunId => {
  const { root, storage, options } = await fixture();
  vi.stubEnv('NODE_ENV', 'production');
  const host = createTrustedTextMutationHost(() => [root], target => assertTrustedTextMutationPolicy(target, root));
  const commit = vi.spyOn(host, 'commit');
  const bound = { ...options, context: { ...options.context, trustedTextMutationHost: host } };
  const edited = await runScriptInvocation(bound,
    "await tools.edit({path:'value.txt',old_string:'before',new_string:'after'}); throw new Error('later failure');", limits);
  expect(edited.scriptCell).toMatchObject({ status: 'failed', receipts: [{ name: 'edit', result: { isError: false } }] });
  const reloaded = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  expect((await reloaded.load('script-session'))?.extensionRecords?.find(record => record.type === 'call.settled')?.data)
    .toMatchObject({ data: { name: 'edit', result: { isError: false } } });
  const undone = await runToolInvocation({ ...bound, session: { ...options.session, storage: reloaded },
    context: { ...bound.context, runtimeRunId } }, { name: 'undo', input: {} });
  // A non-error no-op is not proof of restoration; inspect the file and actual commits.
  expect(undone).toMatchObject({ success: true, lastText: 'No backups available. Nothing to undo.' });
  expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('after');
  expect(commit).toHaveBeenCalledTimes(1);
  expect((await storage.load('script-session'))?.extensionRecords?.filter(record => record.type === 'call.settled')).toHaveLength(1);
});

it.each([
  { name: 'write', input: { path: 'created/note.txt', content: 'retained' }, expected: 'retained' },
  { name: 'insert_after_anchor', input: { path: 'value.txt', anchor: 'before', content: 'retained' }, expected: 'before\nretained' },
])('uses the production trusted host for $name, retains path refusal and persists partial effects without replay', async ({ name, input: allowed, expected }) => {
  const { root, storage, options } = await fixture();
  vi.stubEnv('NODE_ENV', 'production');
  const host = createTrustedTextMutationHost(() => [root], target => assertTrustedTextMutationPolicy(target, root));
  const snapshot = vi.spyOn(host, 'snapshot');
  const commit = vi.spyOn(host, 'commit');
  const outside = path.join(path.dirname(root), path.basename(root) + '-outside.txt');
  const input = { ...allowed, path: outside, content: 'must not escape' };
  const original = structuredClone(input);
  const bound = { ...options, context: { ...options.context, trustedTextMutationHost: host } };
  const result = await runScriptInvocation(bound, `
    const rejected = await tools[${JSON.stringify(name)}](${JSON.stringify(input)});
    if (!rejected.isError) throw new Error('Expected host path refusal');
    const created = await tools[${JSON.stringify(name)}](${JSON.stringify(allowed)});
    if (created.isError) throw new Error(created.content);
    throw new Error('later script failure');
  `, limits);
  expect(result.scriptCell).toMatchObject({ status: 'failed', error: expect.stringContaining('later script failure') });
  expect(result.scriptCell.receipts.map(receipt => receipt.result.isError)).toEqual([true, false]);
  expect(result.scriptCell.receipts[0]?.input).toEqual(original);
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(commit).toHaveBeenCalledTimes(1);
  await expect(readFile(outside, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(path.join(root, allowed.path), 'utf8')).toBe(expected);
  const saved = await storage.load('script-session');
  expect(saved?.extensionRecords?.filter(record => record.type === 'call.settled')).toHaveLength(2);
  expect(saved?.extensionRecords?.filter(record => record.type === 'call.settled').at(-1)?.data)
    .toMatchObject({ data: { name, input: allowed, result: { isError: false } } });
  const recovered = await runScriptInvocation(bound, `return await tools.read({path:${JSON.stringify(allowed.path)}});`, limits);
  expect(recovered.success).toBe(true);
  expect(recovered.scriptCell.receipts).toHaveLength(1);
  expect(recovered.scriptCell.receipts[0]?.result.content).toContain('retained');
  expect(commit).toHaveBeenCalledTimes(1);
});

it.each([
  { name: 'edit', code: "await tools.edit({path:'value.txt',old_string:'before',new_string:'bad'});" },
  { name: 'write', code: "await tools.write({path:'value.txt',content:'bad'});" },
  { name: 'insert_after_anchor', code: "await tools.insert_after_anchor({path:'value.txt',anchor:'before',content:'bad'});" },
])('waits for an admitted leaf on Run cancellation, persists receipts and admits no later $name', async ({ code }) => {
  const { root, storage, options } = await fixture();
  const controller = new AbortController();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let finished = false;
  const operation = runScriptInvocation({ ...options, abortSignal: controller.signal,
    events: { beforeToolExecute: async name => {
      if (name === 'read') { entered(); await gate; }
      return true;
    } } }, "await tools.read({path:'value.txt'}); " + code, limits)
    .then(result => { finished = true; return result; });
  try {
    await ready;
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(finished).toBe(false);
    release();
    const result = await operation;
    expect(result).toMatchObject({ success: false, interrupted: true, scriptCell: { status: 'cancelled' } });
    expect(result.scriptCell.receipts).toHaveLength(1);
    expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('before');
    expect((await storage.load('script-session'))?.extensionRecords?.at(-1)?.data)
      .toMatchObject({ runId: 'script-run-one', data: { status: 'cancelled' } });
  } finally { release(); await operation; }
});

it('stops after receipt persistence fails, retaining the partial effect and refusing the next queued write', async () => {
  const { root, storage, options } = await fixture();
  const save = storage.save.bind(storage);
  let rejected = false;
  vi.spyOn(storage, 'save').mockImplementation(async (id, data) => {
    if (!rejected && data.extensionRecords?.at(-1)?.type === 'call.settled') {
      rejected = true;
      throw new Error('Fixture disk failure');
    }
    return save(id, data);
  });
  const result = await runScriptInvocation(options, `await tools.edit({path:'value.txt',old_string:'before',new_string:'after'});
    await tools.edit({path:'value.txt',old_string:'after',new_string:'must not execute'});`, limits);
  expect(result.scriptCell).toMatchObject({ status: 'failed', error: expect.stringContaining('Fixture disk failure') });
  expect(result.scriptCell.receipts).toHaveLength(1);
  expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('after');
  expect((await storage.load('script-session'))?.extensionRecords?.at(-1)?.data).toMatchObject({ data: { status: 'failed' } });
});

it('settles an admitted insertion on cancellation without committing or executing the following write', async () => {
  const { root, storage, options } = await fixture();
  vi.stubEnv('NODE_ENV', 'production');
  const host = createTrustedTextMutationHost(() => [root], target => assertTrustedTextMutationPolicy(target, root));
  const commit = host.commit.bind(host);
  const controller = new AbortController();
  const budget = { totalBudget: 2, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const committing = vi.spyOn(host, 'commit').mockImplementation(async input => {
    entered(); await gate;
    return commit(input);
  });
  let finished = false;
  const operation = runScriptInvocation({ ...options, abortSignal: controller.signal,
    context: { ...options.context, trustedTextMutationHost: host, managedWorkBudget: budget } },
  "await tools.insert_after_anchor({path:'value.txt',anchor:'before',content:'bad'}); await tools.write({path:'value.txt',content:'worse'});", limits)
    .then(result => { finished = true; return result; });
  try {
    await Promise.race([ready, operation.then(result => { throw new Error('Insertion did not reach commit: ' + result.lastText); })]);
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(finished).toBe(false);
    release();
    const result = await operation;
    expect(result).toMatchObject({ success: false, interrupted: true, scriptCell: { status: 'cancelled' } });
    expect(result.scriptCell.receipts).toHaveLength(1);
    expect(result.scriptCell.receipts[0]).toMatchObject({ name: 'insert_after_anchor', result: { isError: true } });
    expect(committing).toHaveBeenCalledTimes(1);
    expect(budget.spentBudget).toBe(0);
    expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('before');
    expect((await storage.load('script-session'))?.extensionRecords?.at(-1)?.data).toMatchObject({ data: { status: 'cancelled' } });
  } finally { release(); await operation; }
});

it('refuses effects without durable storage, or if the initial boundary cannot be saved', async () => {
  const { root, storage, options } = await fixture();
  const code = "await tools.edit({path:'value.txt',old_string:'before',new_string:'bad'});";
  await expect(runScriptInvocation({ ...options, session: undefined }, code, limits)).rejects.toThrow('canonical Session storage');
  await expect(runScriptInvocation({ ...options, session: { ...options.session, persistedByHost: true } }, code, limits)).rejects.toThrow('canonical Session storage');
  vi.spyOn(storage, 'save').mockRejectedValue(new Error('Fixture storage unavailable'));
  await expect(runScriptInvocation(options, code, limits)).rejects.toThrow('Fixture storage unavailable');
  expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('before');
});

it('validates cell limits before accepting or persisting its source', async () => {
  const { options, storage } = await fixture();
  const save = vi.spyOn(storage, 'save');
  await expect(runScriptInvocation(options, 'return 42;', { ...limits, maxCalls: 0 })).rejects.toThrow('positive safe integers');
  await expect(runScriptInvocation(options, 'return 42;', { ...limits, maxTransferBytes: 1 })).rejects.toThrow('source exceeds');
  expect(save).not.toHaveBeenCalled();
});

it('runs leaf calls on a nearly spent Run work budget, which counts model turns', async () => {
  const { options } = await fixture();
  const budget = { totalBudget: 2, spentBudget: 1, currentHarness: 'H0_DIRECT' as const };
  const started = vi.fn();
  const result = await runScriptInvocation({ ...options, context: { ...options.context, managedWorkBudget: budget },
    events: { beforeToolExecute: allowAll, onToolExecutionStart: started } },
  "await tools.read({path:'value.txt'}); return await tools.read({path:'value.txt'});", limits);
  expect(started).toHaveBeenCalledTimes(2);
  expect(budget.spentBudget).toBe(1);
  expect(result.success).toBe(true);
});

it('stops a cell at its own call limit', async () => {
  const { options } = await fixture();
  const result = await runScriptInvocation(options,
    "await tools.read({path:'value.txt'}); return await tools.read({path:'value.txt'});", { ...limits, maxCalls: 1 });
  expect(result.success).toBe(false);
  expect(result.scriptCell.receipts).toHaveLength(1);
});

it.each([0, 7])('preserves actual shell exit %i in the durable Run outcome', async exitCode => {
  const { options, storage } = await fixture();
  const result = await runScriptInvocation({ ...options, context: { ...options.context,
    resolveShellPermissionMode: () => 'full-access', authorizeShellHostExecution: async () => true } },
  `return await tools.bash({command:'node -e "process.exit(${exitCode})"'});`, limits);
  expect(result.success).toBe(exitCode === 0);
  expect(result.scriptCell.receipts[0]?.result.content).toContain(`Exit: ${exitCode}`);
  expect(result.scriptCell.receipts[0]?.result.metadata).toMatchObject({ shellExecutionOutcome: { success: exitCode === 0 } });
  const saved = await storage.load('script-session');
  expect(saved?.extensionRecords?.find(record => record.type === 'call.settled')?.data)
    .toMatchObject({ data: { result: { metadata: { shellExecutionOutcome: { success: exitCode === 0 } } } } });
});

it('reloads receipts after abrupt host termination without treating an unfinished cell as a replay queue', async () => {
  const { root, storage, options } = await fixture();
  const source = `import {runScriptInvocation} from ${JSON.stringify(new URL('../packages/coding/src/agent-runtime/script/run.ts', import.meta.url).href)};
    import {FileSessionStorage} from ${JSON.stringify(new URL('../packages/repl/src/interactive/storage.ts', import.meta.url).href)};
    const root=${JSON.stringify(root)};
    await runScriptInvocation({provider:'unconfigured-provider',lsp:false,
      session:{id:'script-session',storage:new FileSessionStorage({sessionsDir:root+'/sessions',configHome:root,cwd:root})},
      context:{executionCwd:root,gitRoot:root,runtimeRunId:'crashed-run'},
      events:{beforeToolExecute:async(name)=>{if(name==='read'){process.stdout.write('RECEIPT_DURABLE');await new Promise(()=>{});}return true;}}},
      "await tools.edit({path:'value.txt',old_string:'before',new_string:'after'}); await tools.read({path:'value.txt'});", ${JSON.stringify({ ...limits, timeoutMs: 30_000 })});`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', source],
    { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_OPTIONS: '' } });
  const exit = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(`Child did not reach durable boundary: ${stderr}`)), 20_000);
      child.stdout.on('data', chunk => {
        output += String(chunk);
        if (output.includes('RECEIPT_DURABLE')) { clearTimeout(timer); resolve(); }
      });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(new Error(`Unexpected child exit: ${stderr}`)); });
    });
    child.kill();
    await exit;
    const saved = await storage.load('script-session');
    expect(saved?.extensionRecords?.map(record => record.type)).toEqual(['cell.started', 'call.started', 'call.settled', 'call.started']);
    expect(await readFile(path.join(root, 'value.txt'), 'utf8')).toBe('after');
    const next = await runScriptInvocation(options, "return await tools.read({path:'value.txt'});", limits);
    expect(next.success).toBe(true);
    expect(next.scriptCell.receipts).toHaveLength(1);
    expect((await storage.load('script-session'))?.extensionRecords?.filter(record => record.type === 'call.settled')).toHaveLength(2);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await exit; }
}, 35_000);
