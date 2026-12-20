import { expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createScriptWorkerSlot, resolveScriptWorkerUrl, runScriptCell } from './cell.js';

const limits = { timeoutMs: 3_000, memoryBytes: 16 * 1024 * 1024, maxCalls: 8, maxTransferBytes: 128 * 1024 };

it.each(['yield_control()', "text('')", "store('same', 1)"])(
  'bounds empty or repeated control messages before Host persistence (%s)', async operation => {
    let events = 0;
    const persisted = async () => { events++; await new Promise(resolve => setTimeout(resolve, 5)); };
    const result = await runScriptCell({ code: `for(let i=0;i<400;i++) ${operation}; return 42;`, toolNames: [],
      limits: { ...limits, timeoutMs: 1000, maxCalls: 1, maxTransferBytes: 1024 }, invoke: vi.fn(),
      onYield: persisted, onOutput: persisted, onStore: () => { events++; } });
    expect(events).toBeLessThanOrEqual(32);
    if (operation === 'yield_control()') { expect(events).toBe(1); expect(result.status).toBe('completed'); }
    else expect(result.status).toBe('failed');
  });

it('evaluates isolated JavaScript and composes dependent calls in one cell', async () => {
  const invoke = vi.fn(async (name: string, input: Record<string, unknown>) => ({ content: name === 'read' ? 'one\ntwo' : String(input.value) }));
  const result = await runScriptCell({ code: 'const r = await tools.read({path:"x"}); return await tools.grep({value:r.content.split("\\n")[1]});',
    toolNames: ['read', 'grep'], limits, invoke });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ content: 'two' });
  expect(result.receipts.map(receipt => receipt.name)).toEqual(['read', 'grep']);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('calls an authorized generic tool through the same bare alias and namespace function', async () => {
  const invoke = vi.fn(async (_name: string, input: Record<string, unknown>) => ({ content: String(input.value) }));
  const result = await runScriptCell({ limits, toolNames: ['lookup_record'], invoke,
    code: 'const first = await lookup_record({value:21}); const second = await tools.lookup_record({value:42}); return {same:lookup_record===tools.lookup_record,values:[first.content,second.content]};' });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ same: true, values: ['21', '42'] });
  expect(result.receipts.map(receipt => ({ id: receipt.id, name: receipt.name, input: receipt.input })))
    .toEqual([{ id: 1, name: 'lookup_record', input: { value: 21 } }, { id: 2, name: 'lookup_record', input: { value: 42 } }]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('has no inherited callable namespace entries while preserving authorized prototype names', async () => {
  const invoke = vi.fn(async (name: string) => ({ content: name }));
  const result = await runScriptCell({ limits, toolNames: ['constructor', '__proto__'], invoke, code: `
    return { inherited: typeof tools.toString, prototype: Object.getPrototypeOf(tools), frozen: Object.isFrozen(tools),
      values: [(await tools['constructor']({})).content, (await tools['__proto__']({})).content] };
  ` });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ inherited: 'undefined', prototype: null, frozen: true, values: ['constructor', '__proto__'] });
  expect(result.receipts.map(receipt => receipt.name)).toEqual(['constructor', '__proto__']);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it('keeps controls and JavaScript globals intact while exposing every authorized name through tools', async () => {
  const names = ['text', 'store', 'load', 'read_result', 'yield_control', 'tools', '__hostCall', '__store', '__load', '__emit',
    'Object', 'Promise', 'JSON', 'Function', 'constructor', '__proto__', 'toString', 'await', 'default', 'eval', 'arguments',
    'a-b', 'capability.inspect', '读取', '$lookup', '_lookup'];
  const invoke = vi.fn(async (name: string) => ({ content: name }));
  let yielded = 0;
  const result = await runScriptCell({ limits: { ...limits, maxCalls: names.length }, toolNames: names, invoke,
    onYield: () => { yielded++; }, code: `
      store('answer', 42); text(load('answer')); yield_control();
      const bare = [读取 === tools['读取'], $lookup === tools.$lookup, _lookup === tools._lookup];
      const protectedNames = ${JSON.stringify(names.slice(0, -3))}.every(name => globalThis[name] !== tools[name]);
      const results = [];
      for (const name of ${JSON.stringify(names)}) results.push((await tools[name]({})).content);
      return { bare, protectedNames, globals: [typeof Object, typeof Promise, typeof JSON.parse, typeof Function, typeof unlisted_tool], results };
    ` });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ bare: [true, true, true], protectedNames: true,
    globals: ['function', 'function', 'function', 'function', 'undefined'], results: names });
  expect(result.outputs).toEqual(['42']);
  expect(yielded).toBe(1);
  expect(result.receipts.map(receipt => receipt.name)).toEqual(names);
  expect(invoke).toHaveBeenCalledTimes(names.length);
});

it('has no host globals, Node modules or host Function constructor escape', async () => {
  const invoke = vi.fn();
  const result = await runScriptCell({ limits, toolNames: ['read'], invoke,
    code: `const imports = await import('node:fs').then(() => 'escaped', () => 'denied');
      return [typeof process, typeof require, typeof fetch, typeof Buffer, typeof WebAssembly,
        tools.read.constructor('return typeof process')(), imports];` });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual(['undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'undefined', 'denied']);
  expect(invoke).not.toHaveBeenCalled();
});

it.each(['require', 'process', 'Buffer', 'module', 'exports', '__dirname', '__filename'])(
  'explains the missing %s global while preserving its original VM exception', async name => {
    const invoke = vi.fn();
    const result = await runScriptCell({ limits, toolNames: [], invoke, code: `return ${name};` });
    expect(result.status).toBe('failed');
    const [original, diagnostic] = result.error!.split('\nScript environment:');
    expect(JSON.parse(original!.slice('Error: '.length))).toMatchObject({
      name: 'ReferenceError', message: `'${name}' is not defined`, stack: expect.stringContaining('eval.js:'),
    });
    expect(diagnostic).toContain('QuickJS, not Node.js.');
    expect(diagnostic).toContain('tools[name](input)');
    expect(invoke).not.toHaveBeenCalled();
  });

it.each([
  ['return missing_local;', 'ReferenceError'],
  ['return require; let require;', 'ReferenceError'],
  ["const require=1; require('fs');", 'TypeError'],
  ["JSON.parse('{');", 'SyntaxError'],
  ["throw new Error('ordinary failure');", 'Error'],
])('keeps ordinary guest failures unchanged (%s)', async (code, name) => {
  const result = await runScriptCell({ limits, toolNames: [], invoke: vi.fn(), code });
  expect(result.status).toBe('failed');
  expect(JSON.parse(result.error!.slice('Error: '.length))).toMatchObject({ name, stack: expect.any(String) });
});

it('preserves supported local and tool aliases, feature detection and non-Error rejections', async () => {
  const invoke = vi.fn(async () => ({ content: 'authorized require tool' }));
  const alias = await runScriptCell({ limits, toolNames: ['require'], invoke, code: 'return (await require({})).content;' });
  expect(alias).toMatchObject({ status: 'completed', value: 'authorized require tool' });
  const local = await runScriptCell({ limits, toolNames: [], invoke,
    code: 'const process = () => 42; return [process(), typeof require];' });
  expect(local).toMatchObject({ status: 'completed', value: [42, 'undefined'] });
  const rejected = await runScriptCell({ limits, toolNames: [], invoke, code: 'throw undefined;' });
  expect(rejected).toMatchObject({ status: 'failed', error: 'Error' });
  expect(invoke).toHaveBeenCalledOnce();
});

it('does not evaluate guest globals to diagnose an error or displace original evidence for a hint', async () => {
  const result = await runScriptCell({ limits, toolNames: [], invoke: vi.fn(), code: `
    Object.defineProperty(globalThis, 'require', {get() { text('getter ran'); throw new ReferenceError("'require' is not defined"); }});
    require('fs');
  ` });
  expect(result.status).toBe('failed');
  expect(result.error).toContain('Script environment:');
  expect(result.outputs).toEqual(['getter ran']);
  const small = await runScriptCell({ limits: { ...limits, maxTransferBytes: 256 }, toolNames: [], invoke: vi.fn(), code: "require('fs');" });
  expect(small.status).toBe('failed');
  expect(JSON.parse(small.error!.slice('Error: '.length))).toMatchObject({
    name: 'ReferenceError', message: "'require' is not defined", stack: expect.stringContaining('eval.js:'),
  });
  expect(Buffer.byteLength(small.error!)).toBeLessThanOrEqual(256);
});

it('denies hidden control/bridge calls even when the guest invokes the transport directly', async () => {
  const invoke = vi.fn();
  const result = await runScriptCell({ limits, toolNames: ['read'], invoke,
    code: `return await __hostCall('tool_call', JSON.stringify({name:'spawn_agent',input:{}}));` });
  expect(result.hadToolErrors).toBe(true);
  expect(result.receipts[0]?.result).toMatchObject({ isError: true });
  expect(invoke).not.toHaveBeenCalled();
});

it('bounds CPU and memory and leaves the next cell usable', async () => {
  const invoke = vi.fn();
  const cpu = await runScriptCell({ limits: { ...limits, timeoutMs: 1_000 }, toolNames: [], invoke, code: 'while(true) {}' });
  expect(['timed_out', 'failed']).toContain(cpu.status);
  const memory = await runScriptCell({ limits, toolNames: [], invoke, code: 'new ArrayBuffer(64 * 1024 * 1024); return "allocation succeeded";' });
  expect(memory.status).toBe('failed');
  expect(memory.error).toMatch(/memory/i);
  const next = await runScriptCell({ limits, toolNames: [], invoke, code: 'return 42;' });
  expect(next.value).toBe(42);
});

it('preserves confirmed effects after failure, and never automatically replays them on recovery', async () => {
  let writes = 0;
  const invoke = vi.fn(async () => ({ content: `write-${++writes}` }));
  const result = await runScriptCell({ limits, toolNames: ['edit'], invoke,
    code: 'await tools.edit({path:"x"}); throw new Error("test failed after edit");' });
  expect(result.status).toBe('failed');
  expect(result.receipts).toHaveLength(1);
  expect(result.receipts[0]?.result.content).toBe('write-1');
  const recovery = await runScriptCell({ limits, toolNames: ['edit'], invoke, code: 'return "Inspect prior receipt; no repeated edit";' });
  expect(recovery.status).toBe('completed');
  expect(writes).toBe(1);
});

it.each(['tools.read', 'read'])('cancels %s, waits for admitted tool cleanup and prevents queued effects', async call => {
  const abort = new AbortController();
  const effects: string[] = [];
  let settled = false;
  const invoke = vi.fn(async (_name, _input, signal: AbortSignal) => {
    effects.push('started');
    signal.addEventListener('abort', () => effects.push('aborted'), { once: true });
    abort.abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    settled = true;
    return { content: '[Tool Error] cancelled', isError: true };
  });
  const result = await runScriptCell({ limits, toolNames: ['read'], invoke, signal: abort.signal,
    code: `await Promise.all([${call}({path:"one"}), ${call}({path:"two"})]);` });
  expect(result.status).toBe('cancelled');
  expect(settled).toBe(true);
  expect(effects).toEqual(['started', 'aborted']);
  expect(invoke).toHaveBeenCalledOnce();
  expect(result.receipts).toHaveLength(1);
});

it.each(['tools.read', 'read'])('caps %s calls and transfer size rather than silently dropping errors or results', async call => {
  const invoke = vi.fn(async () => ({ content: 'ok' }));
  const called = await runScriptCell({ limits: { ...limits, maxCalls: 1 }, toolNames: ['read'], invoke,
    code: `await ${call}({path:"one"}); await ${call}({path:"two"});` });
  expect(called.status).toBe('failed');
  expect(invoke).toHaveBeenCalledOnce();
  const oversized = await runScriptCell({ limits: { ...limits, maxTransferBytes: 128 }, toolNames: ['read'],
    invoke: async () => ({ content: 'x'.repeat(256) }), code: `return await ${call}({});` });
  expect(oversized.status).toBe('failed');
  expect(oversized.error).toContain('transfer limit');
  expect(oversized.receipts[0]?.result.content).toHaveLength(256);
});

it('lets a cell page a durably settled large result and select data without losing warnings or invoking effects again', async () => {
  let durable = false;
  const result = { content: '界'.repeat(3000) + '\nWARNING: original source is incomplete', isError: true,
    metadata: { warning: 'keep this original warning', truncated: true, actualInput: { original: 'retained' } } };
  const invoke = vi.fn(async () => result);
  const cell = await runScriptCell({ limits: { ...limits, maxTransferBytes: 2048 }, toolNames: ['host_large'], invoke,
    onReceipt: async () => { durable = true; }, code: `
      const result = await tools.host_large({});
      let encoded = '', offset, pages = 0;
      do { const page = await read_result(result.result_ref.callId, offset); encoded += page.text; pages++; offset = page.nextOffset; } while (offset !== undefined);
      const original = JSON.parse(encoded);
      return { status: result.status, isError: result.isError, warning: original.metadata.warning, truncated: original.metadata.truncated, length: original.content.length, pages };
    ` });
  expect(durable).toBe(true);
  expect(cell.status, cell.error).toBe('completed');
  expect(cell.value).toMatchObject({ status: 'settled', isError: true, warning: 'keep this original warning', truncated: true, length: result.content.length });
  expect((cell.value as { pages: number }).pages).toBeGreaterThan(1);
  expect(cell.receipts[0]?.result).toEqual(result);
  expect(invoke).toHaveBeenCalledOnce();
  const next = await runScriptCell({ limits, toolNames: [], invoke,
    code: 'return await read_result(1);' });
  expect(next.status).toBe('failed');
  expect(next.error).toContain('from this cell');
  expect(invoke).toHaveBeenCalledOnce();
});

it('rejects non-DTO host results without losing the original receipt', async () => {
  const result = { content: 'ok', metadata: { lookup: new Map([['x', 42]]) } };
  const execution = await runScriptCell({ limits, toolNames: ['read'], invoke: async () => result,
    code: 'return await tools.read({});' });
  expect(execution.status).toBe('failed');
  expect(execution.error).toContain('JSON');
  expect(execution.receipts[0]?.result).toBe(result);
});

it('loads its worker through the project tsx source entry without inherited loader helpers', async () => {
  const code = `import {runScriptCell} from ${JSON.stringify(new URL('./cell.ts', import.meta.url).href)};
    const result = await runScriptCell({code:'return 42;',toolNames:[],limits:${JSON.stringify(limits)},invoke:async()=>({content:'ok'})});
    process.stdout.write(JSON.stringify(result));`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', code], { windowsHide: true, timeout: 10_000 });
  expect(JSON.parse(stdout)).toMatchObject({ status: 'completed', value: 42, receipts: [] });
});

it('does not mistake unawaited tools or invalid JSON arguments for a successful cell', async () => {
  const result = await runScriptCell({ limits, toolNames: ['read'], invoke: async () => ({ content: 'ok' }),
    code: 'tools.read({}); return "already done";' });
  expect(result.status).toBe('failed');
  expect(result.error).toContain('unawaited');
  const invoke = vi.fn();
  const invalid = await runScriptCell({ limits, toolNames: ['read'], invoke,
    code: 'return await tools.read(["invalid"]);' });
  expect(invalid.hadToolErrors).toBe(true);
  expect(invoke).not.toHaveBeenCalled();
});

it('explains outer async helper lifetime without losing effects or replaying them', async () => {
  const invoke = vi.fn(async () => ({ content: 'effect recorded' }));
  const input = { limits, toolNames: ['append_record'], invoke };
  const result = await runScriptCell({ ...input,
    code: "async function record(){return await tools.append_record({value:'sample'});} record();" });
  expect(result.status).toBe('failed');
  expect(invoke.mock.calls.length).toBeLessThanOrEqual(1);
  expect(result.receipts).toHaveLength(invoke.mock.calls.length);
  expect([...result.receipts, ...result.pendingCalls ?? []]).toEqual([
    expect.objectContaining({ id: 1, name: 'append_record', input: { value: 'sample' } }),
  ]);
  for (const receipt of result.receipts) expect(receipt.result).toEqual({ content: 'effect recorded' });
  for (const pending of result.pendingCalls ?? []) expect(pending.status).toBe('unknown');
  const calls = invoke.mock.calls.length;
  const next = await runScriptCell({ ...input, code: 'return "Inspect prior evidence before any new effect";' });
  expect(next.status).toBe('completed');
  expect(invoke).toHaveBeenCalledTimes(calls);
  expect(result.error).toContain('effects must be reconciled from receipts');
  expect(result.error).toMatch(/await or return.*async helper calls.*cell body/i);
});

it.each(['return record();', 'return await record();', 'const value=await record(); return value;'])(
  'adopts async helper work before the body finishes (%s)', async completion => {
    const invoke = vi.fn(async () => ({ content: 'recorded sample' }));
    const result = await runScriptCell({ limits, toolNames: ['append_record'], invoke,
      code: `async function record(){return (await tools.append_record({value:'sample'})).content;} ${completion}` });
    expect(result.status, result.error).toBe('completed');
    expect(result.value).toBe('recorded sample');
    expect(result.hadToolErrors).toBe(false);
    expect(result.pendingCalls).toBeUndefined();
    expect(invoke).toHaveBeenCalledOnce();
    expect(result.receipts).toEqual([{ id: 1, name: 'append_record', input: { value: 'sample' },
      result: { content: 'recorded sample' } }]);
  });

it('rejects invalid limits and oversized source before creating a worker', async () => {
  const input = { code: 'return 42;', toolNames: [], invoke: vi.fn(), limits };
  await expect(runScriptCell({ ...input, limits: { ...limits, maxCalls: 0 } })).rejects.toThrow('positive safe integers');
  await expect(runScriptCell({ ...input, limits: { ...limits, maxTransferBytes: 1 } })).rejects.toThrow('source exceeds');
});

it('exposes Host bindings as a deep-frozen read-only global the guest cannot replace', async () => {
  const bindings = { since: '2026-12-01', accounts: [{ id: 'a1', tags: ['x'] }], nested: { limit: 3 } };
  const result = await runScriptCell({ limits, toolNames: [], invoke: vi.fn(), bindings, code: `
    bindings.since = 'changed'; bindings.accounts[0].id = 'changed'; bindings.nested.limit = 9;
    globalThis.bindings = 'replaced'; delete globalThis.bindings;
    let strictFailure = false;
    try { (() => { 'use strict'; bindings.nested.limit = 10; })(); } catch (error) { strictFailure = error instanceof TypeError; }
    return { bindings, frozen: [Object.isFrozen(bindings), Object.isFrozen(bindings.accounts[0].tags), Object.isFrozen(bindings.nested)],
      strictFailure };
  ` });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ bindings, frozen: [true, true, true], strictFailure: true });
});

it('leaves bindings undefined when the Host passes none', async () => {
  const result = await runScriptCell({ limits, toolNames: [], invoke: vi.fn(), code: 'return typeof bindings;' });
  expect(result).toMatchObject({ status: 'completed', value: 'undefined' });
});

it.each([
  ['an array', [1]],
  ['a function value', { run: () => 1 }],
  ['a Date', { at: new Date(0) }],
  ['a non-finite number', { ratio: Number.NaN }],
  ['an undefined value', { missing: undefined }],
])('rejects bindings that are not a JSON object DTO: %s', async (_label, bindings) => {
  await expect(runScriptCell({ code: 'return 1;', toolNames: [], invoke: vi.fn(), limits,
    bindings: bindings as unknown as Record<string, never> })).rejects.toThrow('Script bindings');
});

it('counts bindings against the transfer limit together with the source', async () => {
  const code = 'return bindings.text.length;';
  const fits = { text: 'x'.repeat(1_000) };
  const transfer = Buffer.byteLength(code) + Buffer.byteLength(JSON.stringify(fits));
  await expect(runScriptCell({ code, toolNames: [], invoke: vi.fn(), bindings: fits,
    limits: { ...limits, maxTransferBytes: transfer } })).resolves.toMatchObject({ status: 'completed', value: 1_000 });
  await expect(runScriptCell({ code, toolNames: [], invoke: vi.fn(), bindings: fits,
    limits: { ...limits, maxTransferBytes: transfer - 1 } })).rejects.toThrow('source and bindings exceed');
});

it('resolves package, root, SDK chunk and executable sidecars according to their distribution layout', () => {
  const root = path.resolve('fixture-dist');
  const resolve = (relative: string) => fileURLToPath(resolveScriptWorkerUrl(pathToFileURL(path.join(root, relative)).href));
  vi.stubEnv('KODAX_BUNDLED', 'false');
  try {
    expect(resolve('agent-runtime/script/cell.js')).toBe(path.join(root, 'agent-runtime/script/worker.js'));
    expect(resolve('script-cell.mjs')).toBe(path.join(root, 'script-worker.cjs'));
    expect(resolve('chunks/sdk-chunk.js')).toBe(path.join(root, 'script-worker.cjs'));
    vi.stubEnv('KODAX_BUNDLED', 'true');
    expect(resolve('embedded-entry.js')).toBe(path.join(path.dirname(process.execPath), 'script-worker.cjs'));
  } finally { vi.unstubAllEnvs(); }
});

it('exposes non-enumerable text() and json() helpers on leaf results without altering JSON shape', async () => {
  const invoke = vi.fn(async (name: string) => {
    if (name === 'read_like') return { content: '   1\t{"a":1}\n[footer]', data: { kind: 'text' as const, text: '{"a":1}', normalized: true as const, offset: 1, line_offset: 0, lineCount: 1, complete: true } };
    if (name === 'fetch_like') return { content: 'Retrieval result\n\nContent:\n{"b":2}\nFooter', sourceContent: '{"b":2}' };
    if (name === 'glob_like') return { content: 'a.ts\nb.ts', data: { kind: 'json' as const, value: { files: ['a.ts', 'b.ts'] } } };
    if (name === 'host_like') return { content: '{"c":3}' };
    if (name === 'blocks_like') return { content: [{ type: 'text' as const, text: 'line1' }, { type: 'text' as const, text: 'line2' }] };
    if (name === 'err_like') return { content: '[Tool Error] rate limited', isError: true };
    return { content: 'x'.repeat(200_000) };
  });
  const result = await runScriptCell({
    limits,
    toolNames: ['read_like', 'fetch_like', 'glob_like', 'host_like', 'blocks_like', 'err_like', 'big_like'],
    invoke,
    code: `
      const rRead = await tools.read_like({});
      const rFetch = await tools.fetch_like({});
      const rGlob = await tools.glob_like({});
      const rHost = await tools.host_like({});
      const rBlocks = await tools.blocks_like({});
      const rErr = await tools.err_like({});
      const rBig = await tools.big_like({});
      let errJsonMsg = ''; try { rErr.json(); } catch (e) { errJsonMsg = e.message; }
      let bigErrMsg = ''; try { rBig.text(); } catch (e) { bigErrMsg = e.message; }
      store('savedLeaf', rHost);
      return {
        readText: rRead.text(), readJson: rRead.json(),
        fetchText: rFetch.text(), fetchJson: await rFetch.json(),
        globJson: rGlob.json(), hostJson: rHost.json(),
        blocksText: rBlocks.text(), errText: rErr.text(),
        errJsonMsg, bigErrMsg,
        hostKeys: Object.keys(rHost),
        storedHost: load('savedLeaf'),
      };
    `,
  });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({
    readText: '{"a":1}', readJson: { a: 1 },
    fetchText: '{"b":2}', fetchJson: { b: 2 },
    globJson: { files: ['a.ts', 'b.ts'] }, hostJson: { c: 3 },
    blocksText: 'line1\nline2', errText: '[Tool Error] rate limited',
    errJsonMsg: '[Tool Error] rate limited',
    bigErrMsg: expect.stringMatching(/await read_result\(\d+, 0\)/),
    hostKeys: ['content'],
    storedHost: { content: '{"c":3}' },
  });
});

it('omits undefined object properties in store() like JSON.stringify while rejecting non-JSON values', async () => {
  const result = await runScriptCell({
    limits, toolNames: [], invoke: vi.fn(),
    code: `
      store('rows', [{ id: 't1', status: undefined, nested: { ok: true, drop: undefined } }]);
      let arrayUndef = false; try { store('bad1', [1, undefined]); } catch { arrayUndef = true; }
      let nanErr = false; try { store('bad2', { n: NaN }); } catch { nanErr = true; }
      return { rows: load('rows'), arrayUndef, nanErr };
    `,
  });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ rows: [{ id: 't1', nested: { ok: true } }], arrayUndef: true, nanErr: true });
});

it('pauses the guest deadline during admitted host calls and completes non-trivial JS post-processing after wall-clock timeout', async () => {
  const invoke = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 850));
    return { content: '21' };
  });
  const result = await runScriptCell({
    limits: { ...limits, timeoutMs: 400 },
    toolNames: ['slow'],
    invoke,
    code: `
      const res = await tools.slow({});
      let sum = 0;
      for (let i = 0; i < 100_000; i++) sum += i % 7;
      return { value: Number(res.content) * 2, sum };
    `,
  });
  expect(result.status, result.error).toBe('completed');
  expect(result.value).toEqual({ value: 42, sum: 299_995 });
});

it('overlaps concurrent admitted pauses cleanly without leaking refcount on pre-admission rejections', async () => {
  let active = 0;
  let maxActive = 0;
  const invoke = vi.fn(async (name: string, _input, _signal, _id, admit) => {
    if (name === 'denied') throw new Error('blocked before admit');
    await admit(true);
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise(resolve => setTimeout(resolve, name === 'slow_a' ? 600 : 850));
      return { content: name };
    } finally {
      active--;
    }
  });
  const ok = await runScriptCell({
    limits: { ...limits, timeoutMs: 400 },
    toolNames: ['denied', 'slow_a', 'slow_b'],
    concurrentPreparation: true,
    invoke,
    code: `
      const denied = await tools.denied({});
      const [a, b] = await Promise.all([tools.slow_a({}), tools.slow_b({})]);
      let checksum = 0;
      for (let i = 0; i < 50_000; i++) checksum += i % 5;
      return { deniedError: denied.isError, values: [a.content, b.content], checksum };
    `,
  });
  expect(ok.status, ok.error).toBe('completed');
  expect(maxActive).toBe(2);
  expect(ok.value).toEqual({ deniedError: true, values: ['slow_a', 'slow_b'], checksum: 100_000 });

  // After a rejected pre-admission call and an admitted call both settle, the guest deadline must still fire.
  const hung = await runScriptCell({
    limits: { ...limits, timeoutMs: 400 },
    toolNames: ['denied', 'slow_a'],
    concurrentPreparation: true,
    invoke: async (name, _input, _signal, _id, admit) => {
      if (name === 'denied') throw new Error('blocked before admit');
      await admit(true);
      await new Promise(resolve => setTimeout(resolve, 500));
      return { content: 'ok' };
    },
    code: `await tools.denied({}); await tools.slow_a({}); while (true) {}`,
  });
  expect(['timed_out', 'failed']).toContain(hung.status);
});

it('interrupts a guest infinite loop even while an admitted slow host call is in flight and aborts that call', async () => {
  let aborted = false;
  let cleanedUp = false;
  let markStarted: (() => void) | undefined;
  const slowStarted = new Promise<void>(resolve => { markStarted = resolve; });
  const invoke = vi.fn(async (name: string, _input: Record<string, unknown>, signal: AbortSignal, _id: number, admit: (parallel: boolean) => Promise<void>) => {
    await admit(true);
    if (name === 'sync') {
      await slowStarted;
      return { content: 'started' };
    }
    markStarted?.();
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 5_000);
      signal.addEventListener('abort', () => {
        aborted = true;
        clearTimeout(timer);
        setTimeout(() => { cleanedUp = true; resolve(); }, 20);
      }, { once: true });
    });
    return { content: '[Tool Error] cancelled', isError: true };
  });
  const startedAt = performance.now();
  const result = await runScriptCell({
    limits: { ...limits, timeoutMs: 400 },
    toolNames: ['slow', 'sync'],
    concurrentPreparation: true,
    invoke,
    code: 'const pending = tools.slow({}); await tools.sync({}); while (true) {}',
  });
  const elapsedMs = performance.now() - startedAt;
  expect(['failed', 'timed_out']).toContain(result.status);
  expect(elapsedMs).toBeLessThan(4_500);
  expect(aborted).toBe(true);
  expect(cleanedUp).toBe(true);
});

it('aborts an admitted slow host call immediately on external AbortSignal even after guest timeoutMs has elapsed', async () => {
  const abort = new AbortController();
  let aborted = false;
  let cleanedUp = false;
  const invoke = vi.fn(async (_name, _input, signal: AbortSignal) => {
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 5_000);
      signal.addEventListener('abort', () => {
        aborted = true;
        clearTimeout(timer);
        setTimeout(() => { cleanedUp = true; resolve(); }, 20);
      }, { once: true });
    });
    return { content: '[Tool Error] cancelled', isError: true };
  });
  const cancelTimer = setTimeout(() => abort.abort('run.stop'), 600);
  try {
    const result = await runScriptCell({
      limits: { ...limits, timeoutMs: 400 },
      toolNames: ['slow'],
      signal: abort.signal,
      invoke,
      code: 'return (await tools.slow({})).content;',
    });
    expect(result.status).toBe('cancelled');
    expect(aborted).toBe(true);
    expect(cleanedUp).toBe(true);
  } finally {
    clearTimeout(cancelTimer);
  }
});

it('explains unavailable or non-scriptCallable tools on tools[name]() while preserving Object.keys, in, prototype, and thenable safety', async () => {
  const invoke = vi.fn(async (name: string) => ({ content: name }));
  const failed = await runScriptCell({
    limits,
    toolNames: ['read'],
    invoke,
    code: 'return await tools["manage_duty"]({ id: 1 });',
  });
  expect(failed.status).toBe('failed');
  expect(invoke).not.toHaveBeenCalled();
  const parsedError = JSON.parse(failed.error!.slice('Error: '.length));
  expect(parsedError).toMatchObject({ name: 'TypeError' });
  expect(parsedError.message).toContain('manage_duty');
  expect(parsedError.message).toContain('not callable inside script_exec');

  // Reflection, `in`, prototype, frozen, thenable safety, and real tools named `then`/`toJSON` remain intact.
  const introspection = await runScriptCell({
    limits,
    toolNames: ['read'],
    invoke,
    code: `
      const resolved = await Promise.resolve(tools);
      return {
        keys: Object.keys(tools),
        hasMissing: 'manage_duty' in tools,
        hasRead: 'read' in tools,
        thenType: typeof tools.then,
        toJsonType: typeof tools.toJSON,
        toStringType: typeof tools.toString,
        sameRef: resolved === tools,
      };
    `,
  });
  expect(introspection.status, introspection.error).toBe('completed');
  expect(introspection.value).toEqual({
    keys: ['read'],
    hasMissing: false,
    hasRead: true,
    thenType: 'undefined',
    toJsonType: 'undefined',
    toStringType: 'undefined',
    sameRef: true,
  });
});

it('bounds cancellation even when an admitted leaf ignores abort', async () => {
  const controller = new AbortController();
  let release!: () => void;
  const late = new Promise<{ content: string }>(resolve => { release = () => resolve({ content: 'late' }); });
  const result = await runScriptCell({ limits, toolNames: ['read'], code: 'await read({});', signal: controller.signal,
    invoke: async () => { controller.abort(); setTimeout(release, 1200); return late; } });
  expect(result.status).toBe('cancelled');
  expect(result.pendingCalls).toHaveLength(1);
  release();
  expect(result.receipts).toHaveLength(0);
});

it('reuses a warm ScriptWorkerSlot across cells while preserving strict per-cell VM isolation and fail-closed teardown', async () => {
  const slot = createScriptWorkerSlot();
  const acquiredWorkers = new Set<object>();
  const instrumentedSlot = {
    acquire() {
      const lease = slot.acquire();
      acquiredWorkers.add(lease.worker);
      return lease;
    },
    release: (worker: Parameters<typeof slot.release>[0], reusable: boolean) => slot.release(worker, reusable),
    close: () => slot.close(),
  };

  try {
    const storedValues = new Map<string, string>();
    // Cell 1: mutates globalThis and Object.prototype, uses store().
    const c1 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      storedValues,
      onStore: (k, v) => { if (v === undefined) storedValues.delete(k); else storedValues.set(k, v); },
      bindings: { secret: 'cell1-only' },
      code: `globalThis.__leaked = 123; Object.prototype.__polluted = true; store('k', { n: 1 }); return (await tools.ping({})).content;`,
      invoke: async () => ({ content: 'pong1' }),
    });
    expect(c1.status, c1.error).toBe('completed');
    expect(c1.value).toBe('pong1');

    // Cell 2: reuses the SAME worker thread, but sees a completely fresh QuickJS runtime/context.
    const c2 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['other'],
      storedValues,
      code: `return {
        leaked: typeof globalThis.__leaked,
        polluted: ({}).__polluted ?? null,
        bindings: typeof globalThis.bindings,
        hasPing: 'ping' in tools,
        loaded: load('k'),
        other: (await tools.other({})).content,
      };`,
      invoke: async () => ({ content: 'ok2' }),
    });
    expect(c2.status, c2.error).toBe('completed');
    expect(c2.value).toEqual({
      leaked: 'undefined',
      polluted: null,
      bindings: 'undefined',
      hasPing: false,
      loaded: { n: 1 },
      other: 'ok2',
    });
    expect(acquiredWorkers.size).toBe(1);

    // Cell 3: infinite loop times out -> Worker must be hard-terminated and NOT reused.
    const c3 = await runScriptCell({
      limits: { ...limits, timeoutMs: 200 },
      workerSlot: instrumentedSlot,
      toolNames: [],
      code: 'while (true) {}',
      invoke: vi.fn(),
    });
    expect(c3.status).toBe('timed_out');

    // Cell 4: acquires a brand-new Worker after timeout and succeeds cleanly.
    const c4 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      code: 'return (await tools.ping({})).content;',
      invoke: async () => ({ content: 'fresh-after-timeout' }),
    });
    expect(c4.status, c4.error).toBe('completed');
    expect(c4.value).toBe('fresh-after-timeout');
    expect(acquiredWorkers.size).toBe(2);
  } finally {
    await slot.close();
  }
});

it('reuses a warm ScriptWorkerSlot across synchronous pure-compute, store/load, and async tool cells', async () => {
  const slot = createScriptWorkerSlot();
  const acquiredWorkers = new Set<object>();
  const instrumentedSlot = {
    acquire() {
      const lease = slot.acquire();
      acquiredWorkers.add(lease.worker);
      return lease;
    },
    release: (worker: Parameters<typeof slot.release>[0], reusable: boolean) => slot.release(worker, reusable),
    close: () => slot.close(),
  };
  try {
    const storedValues = new Map<string, string>();
    const onStore = (k: string, v: string | undefined) => {
      if (v === undefined) storedValues.delete(k);
      else storedValues.set(k, v);
    };
    const c1 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      storedValues,
      onStore,
      code: 'return 1;',
      invoke: async () => ({ content: 'unused' }),
    });
    expect(c1.status, c1.error).toBe('completed');
    expect(c1.value).toBe(1);

    const c2 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      storedValues,
      onStore,
      code: 'store("sum", 41 + 1); return load("sum");',
      invoke: async () => ({ content: 'unused' }),
    });
    expect(c2.status, c2.error).toBe('completed');
    expect(c2.value).toBe(42);

    const c3 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      storedValues,
      onStore,
      code: 'return `${load("sum")}:${(await tools.ping({})).content}`;',
      invoke: async () => ({ content: 'pong' }),
    });
    expect(c3.status, c3.error).toBe('completed');
    expect(c3.value).toBe('42:pong');

    const c4 = await runScriptCell({
      limits,
      workerSlot: instrumentedSlot,
      toolNames: ['ping'],
      storedValues,
      onStore,
      code: 'return load("sum") * 2;',
      invoke: async () => ({ content: 'unused' }),
    });
    expect(c4.status, c4.error).toBe('completed');
    expect(c4.value).toBe(84);
    expect(acquiredWorkers.size).toBe(1);
  } finally {
    await slot.close();
  }
});

it('achieves <= 50ms P50 warm per-cell overhead across 20 single-leaf and multi-leaf calls', async () => {
  const slot = createScriptWorkerSlot();
  try {
    const invoke = async (_name: string, input: Record<string, unknown>) => {
      const delayMs = Number(input.delayMs ?? 0);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return { content: JSON.stringify({ ok: true, delayMs }) };
    };
    // Warm up slot (cell 0 pays one-time Worker + WASM init).
    const warmup = await runScriptCell({
      limits,
      workerSlot: slot,
      toolNames: ['mock'],
      code: 'return (await tools.mock({ delayMs: 0 })).json().ok;',
      invoke,
    });
    expect(warmup.status, warmup.error).toBe('completed');

    const overheads: number[] = [];
    for (let i = 0; i < 20; i++) {
      let leafMs = 0;
      const timedInvoke = async (name: string, input: Record<string, unknown>) => {
        const tLeaf = performance.now();
        const res = await invoke(name, input);
        leafMs += performance.now() - tLeaf;
        return res;
      };
      const code = i % 2 === 0
        ? 'return (await tools.mock({ delayMs: 0 })).json().ok;'
        : 'const a = await tools.mock({ delayMs: 5 }); const b = await tools.mock({ delayMs: 0 }); return a.json().ok && b.json().ok;';
      const tStart = performance.now();
      const cell = await runScriptCell({ limits, workerSlot: slot, toolNames: ['mock'], code, invoke: timedInvoke });
      const elapsed = performance.now() - tStart;
      expect(cell.status, cell.error).toBe('completed');
      expect(cell.value).toBe(true);
      overheads.push(Math.max(0, elapsed - leafMs));
    }
    overheads.sort((a, b) => a - b);
    const p50 = overheads[Math.floor(overheads.length / 2)]!;
    expect(p50).toBeLessThanOrEqual(50);
  } finally {
    await slot.close();
  }
});
