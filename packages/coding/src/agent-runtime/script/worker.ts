import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import {
  newQuickJSWASMModuleFromVariant,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten-core';
import variantImport from '@jitl/quickjs-singlefile-cjs-release-sync';
import { createScriptControlBudget } from './control.js';

export interface ScriptWorkerCellPayload {
  readonly code: string;
  readonly toolNames: string[];
  readonly storedValues?: [string, string][];
  readonly bindings?: string;
  readonly memoryBytes: number;
  readonly timeoutMs: number;
  readonly maxTransferBytes: number;
  readonly maxCalls: number;
}

interface HostToolResultMessage {
  readonly kind?: 'tool_result';
  readonly runSeq?: number;
  readonly id: number;
  readonly result: string;
}

interface HostRunCellMessage {
  readonly kind: 'run_cell';
  readonly runSeq: number;
  readonly data: ScriptWorkerCellPayload;
}

interface ActiveCellHandle {
  readonly runSeq: number;
  readonly onToolResult: (id: number, result: string) => void;
}

function isMemoryError(error: string): boolean {
  return /out of memory/i.test(error);
}

function startCellExecution(
  module: QuickJSWASMModule,
  port: MessagePort,
  data: ScriptWorkerCellPayload,
  runSeq: number | undefined,
  reusable: boolean,
  onDone: (clean: boolean) => void,
): ActiveCellHandle | undefined {
  const post = (message: Record<string, unknown>): void => {
    port.postMessage(runSeq === undefined ? message : { ...message, runSeq });
  };
  const runtime = module.newRuntime();
  runtime.setMemoryLimit(data.memoryBytes);
  runtime.setMaxStackSize(Math.min(data.memoryBytes / 4, 512 * 1024));
  let guestElapsedMs = 0;
  let guestSliceStart: number | undefined;
  function runGuest<T>(fn: () => T): T {
    const nested = guestSliceStart !== undefined;
    if (!nested) guestSliceStart = performance.now();
    try { return fn(); }
    finally {
      if (!nested && guestSliceStart !== undefined) {
        guestElapsedMs += performance.now() - guestSliceStart;
        guestSliceStart = undefined;
      }
    }
  }
  runtime.setInterruptHandler(() => guestSliceStart !== undefined
    && guestElapsedMs + (performance.now() - guestSliceStart) >= data.timeoutMs);
  const vm = runtime.newContext();
  const stored = new Map(data.storedValues ?? []);
  const chargeControl = createScriptControlBudget(data);
  let yielded = false;
  const pending = new Map<number, QuickJSDeferredPromise>();
  let sequence = 0;
  let readSequence = 0;
  let closed = false;
  let evaluation: QuickJSHandle | undefined;

  function finish(value: { kind: 'done'; value: unknown } | { kind: 'failed'; error: string }): void {
    if (closed) return;
    closed = true;
    let clean = value.kind === 'done' || !isMemoryError(value.error);
    try {
      for (const promise of pending.values()) promise.dispose();
      pending.clear();
      evaluation?.dispose();
      evaluation = undefined;
      vm.dispose();
      runtime.dispose();
    } catch {
      clean = false;
    }
    post(reusable ? { ...value, clean } : value);
    onDone(clean);
    if (!reusable || !clean) {
      port.close();
    }
  }

  function describeGuestError(handle: QuickJSHandle): string | undefined {
    const value: unknown = vm.dump(handle);
    handle.dispose();
    const original = JSON.stringify(value);
    if (!value || typeof value !== 'object' || !('name' in value) || value.name !== 'ReferenceError'
      || !('message' in value) || typeof value.message !== 'string') return original;
    const missing = /^'(require|process|Buffer|module|exports|__dirname|__filename)' is not defined$/.exec(value.message)?.[1];
    if (!missing || data.toolNames.includes(missing)) return original;
    const diagnostic = '\nScript environment: QuickJS, not Node.js. Node modules and host globals are unavailable; use the disclosed tools[name](input) for host I/O. Before retrying, inspect calls and pendingCalls; earlier tool effects are not rolled back.';
    // Keep the original error ahead of optional context, within the existing transfer budget.
    return Buffer.byteLength(`Error: ${original}${diagnostic}`) <= data.maxTransferBytes ? original + diagnostic : original;
  }

  function drain(): void {
    if (closed || !evaluation) return;
    try {
      const jobs = runtime.executePendingJobs();
      if (jobs.error) throw new Error(describeGuestError(jobs.error));
      const state = vm.getPromiseState(evaluation);
      if (state.type === 'pending') return;
      if (state.type === 'rejected') {
        throw new Error(describeGuestError(state.error));
      }
      const text = vm.getString(state.value); state.value.dispose();
      if (pending.size) throw new Error('Script returned with unawaited tool calls. Await or return async helper calls before the cell body finishes; effects must be reconciled from receipts.');
      if (Buffer.byteLength(text) > data.maxTransferBytes) throw new Error('Script output exceeds the transfer limit.');
      finish({ kind: 'done', value: (JSON.parse(text) as { value?: unknown }).value });
    } catch (error) { finish({ kind: 'failed', error: String(error).slice(0, data.maxTransferBytes) }); }
  }

  const handle: ActiveCellHandle = {
    runSeq: runSeq ?? 0,
    onToolResult(id: number, result: string): void {
      const promise = pending.get(id);
      if (closed || !promise) return;
      pending.delete(id);
      try {
        runGuest(() => {
          const value = vm.unwrapResult(vm.evalCode(`JSON.parse(${JSON.stringify(result)})`));
          promise.resolve(value); value.dispose(); promise.dispose(); drain();
        });
      } catch (error) { promise.dispose(); finish({ kind: 'failed', error: String(error) }); }
    },
  };

  try {
    const store = vm.newFunction('__store', (key, value) => {
      const name = vm.getString(key);
      const encoded = vm.getString(value);
      const next = new Map(stored);
      if (encoded) next.set(name, encoded); else next.delete(name);
      const bytes = [...next].reduce((sum, [entry, text]) => sum + Buffer.byteLength(entry) + Buffer.byteLength(text), 0);
      if (next.size > 128 || bytes > data.maxTransferBytes) throw new Error('Script Run store exceeds 128 entries or the transfer-byte limit.');
      chargeControl(Buffer.byteLength(name) + Buffer.byteLength(encoded));
      if (encoded) stored.set(name, encoded); else stored.delete(name);
      post({ kind: 'store', name, value: encoded || undefined });
    });
    vm.setProp(vm.global, '__store', store); store.dispose();
    const load = vm.newFunction('__load', key => vm.newString(stored.get(vm.getString(key)) ?? ''));
    vm.setProp(vm.global, '__load', load); load.dispose();
    const emit = vm.newFunction('__emit', text => {
      const value = vm.getString(text);
      chargeControl(Buffer.byteLength(value));
      post({ kind: 'output', value });
    });
    vm.setProp(vm.global, '__emit', emit); emit.dispose();
    const yieldControl = vm.newFunction('yield_control', () => {
      if (yielded) return;
      chargeControl(0); yielded = true; post({ kind: 'yield' });
    });
    vm.setProp(vm.global, 'yield_control', yieldControl); yieldControl.dispose();
    const readResult = vm.newFunction('read_result', (id, offset) => {
      if (id === undefined) throw new Error('read_result requires a result reference call ID.');
      const callId = vm.getNumber(id);
      const position = offset === undefined || vm.typeof(offset) === 'undefined' ? 0 : vm.getNumber(offset);
      if (!Number.isSafeInteger(callId) || callId < 1 || !Number.isSafeInteger(position) || position < 0) throw new Error('read_result requires a positive call ID and non-negative integer offset.');
      chargeControl(Buffer.byteLength(String(callId)) + Buffer.byteLength(String(position)));
      const promise = vm.newPromise();
      const requestId = --readSequence;
      pending.set(requestId, promise);
      post({ kind: 'result_read', id: requestId, callId, offset: position });
      return promise.handle;
    });
    vm.setProp(vm.global, 'read_result', readResult); readResult.dispose();
    vm.unwrapResult(vm.evalCode(`
      globalThis.store = (key, value) => {
        if (typeof key !== 'string') throw new TypeError('Store key must be a string');
        if (value === undefined) { __store(key, ''); return; }
        const seen = new Set();
        const check = value => {
          if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
          if (typeof value !== 'object' || seen.has(value) || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) || Object.getOwnPropertySymbols(value).length) throw new TypeError('Store accepts acyclic JSON values only');
          seen.add(value);
          if (Array.isArray(value)) { for (const child of value) check(child); }
          else { for (const child of Object.values(value)) if (child !== undefined) check(child); }
          seen.delete(value);
        };
        check(value); __store(key, JSON.stringify(value));
      };
      globalThis.load = key => { const value = __load(String(key)); return value ? JSON.parse(value) : undefined; };
      globalThis.text = value => __emit(typeof value === 'string' ? value : JSON.stringify(value) ?? String(value));
    `)).dispose();
    // Before tool aliases, so a tool named `bindings` stays reachable only through tools.
    if (data.bindings !== undefined) vm.unwrapResult(vm.evalCode(`(() => {
      const freeze = value => { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; };
      Object.defineProperty(globalThis, 'bindings', { value: freeze(JSON.parse(${JSON.stringify(data.bindings)})), enumerable: true });
    })();`)).dispose();
    const call = vm.newFunction('__hostCall', (name, input) => {
      if (++sequence > data.maxCalls) throw new Error(`Script tool-call limit (${data.maxCalls}) exceeded. Calls before the limit kept their effects; continue the remaining calls in a new cell.`);
      const nameText = vm.getString(name);
      const inputText = vm.getString(input);
      if (Buffer.byteLength(nameText) + Buffer.byteLength(inputText) > data.maxTransferBytes) throw new Error('Script tool input exceeds the transfer limit.');
      const promise = vm.newPromise();
      pending.set(sequence, promise);
      post({ kind: 'call', id: sequence, name: nameText, input: inputText });
      return promise.handle;
    });
    vm.setProp(vm.global, '__hostCall', call); call.dispose();
    vm.unwrapResult(vm.evalCode(`(() => {
      const blocksText = value => typeof value === 'string' ? value
        : Array.isArray(value) ? value.filter(block => block && block.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\\n') : '';
      const leafText = function () {
        if (this.result_ref) throw new Error('Result exceeded transfer limit; use await read_result(' + JSON.stringify(this.result_ref.callId) + ', 0).');
        if (this.data && this.data.kind === 'text' && typeof this.data.text === 'string') return this.data.text;
        if (this.sourceContent !== undefined) return blocksText(this.sourceContent);
        return blocksText(this.content);
      };
      const leafJson = function () {
        if (this.result_ref) throw new Error('Result exceeded transfer limit; use await read_result(' + JSON.stringify(this.result_ref.callId) + ', 0).');
        if (this.isError) throw new Error(this.text() || 'Tool call failed');
        if (this.data && this.data.kind === 'json') return this.data.value;
        return JSON.parse(this.text());
      };
      const decorateLeaf = value => value && typeof value === 'object'
        ? Object.defineProperties(value, { text: { value: leafText, configurable: true }, json: { value: leafJson, configurable: true } })
        : value;
      const rawTools = Object.freeze(Object.setPrototypeOf(Object.fromEntries(${JSON.stringify(data.toolNames)}.map(name => [name, input => __hostCall(name, JSON.stringify(input ?? {})).then(decorateLeaf)])), null));
      globalThis.tools = new Proxy(rawTools, {
        get(target, prop) {
          if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
          if (typeof prop !== 'string' || prop === 'then' || prop === 'toJSON' || (prop in Object.prototype)) return undefined;
          return () => {
            throw new TypeError('Tool ' + JSON.stringify(prop) + ' is not callable inside script_exec. Invoke it directly or via tool_call outside the script, or inspect Object.keys(tools) for callable cell tools.');
          };
        },
      });
      for (const name of Object.keys(tools)) {
        if (name in globalThis || !/^[$_\\p{ID_Start}][$\\u200c\\u200d\\p{ID_Continue}]*$/u.test(name)) continue;
        try { new Function('"use strict"; return async function (' + name + ') {};'); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; continue; }
        globalThis[name] = tools[name];
      }
    })();`)).dispose();

    // Notify host that worker bootstrap & QuickJS context setup finished before guest execution starts.
    post({ kind: 'ready' });
    runGuest(() => {
      evaluation = vm.unwrapResult(vm.evalCode(`(async () => JSON.stringify({value: await (async () => {\n${data.code}\n})()}))()`));
      drain();
    });
  } catch (error) { finish({ kind: 'failed', error: String(error) }); }

  // If guest code completed synchronously (no pending host calls), do not hand
  // back a dead handle that would block the next reused cell on this worker.
  return closed ? undefined : handle;
}

/** Trusted Worker entry. Guest source is only evaluated by QuickJS, never by Node. */
export async function scriptWorkerMain(): Promise<void> {
  const port = parentPort!;
  const initData = workerData as ({ readonly reusable?: boolean } & Partial<ScriptWorkerCellPayload>);
  // The library's PromisedDefault contract handles both Node CJS wrapping and bundled imports.
  const module = await newQuickJSWASMModuleFromVariant(Promise.resolve(variantImport));

  if (initData.reusable === true) {
    let active: ActiveCellHandle | undefined;
    port.on('message', (message: HostRunCellMessage | HostToolResultMessage) => {
      if (message.kind === 'run_cell') {
        if (active) {
          port.postMessage({ kind: 'failed', runSeq: message.runSeq, error: 'Script worker received overlapping cell.', clean: false });
          port.close();
          return;
        }
        active = startCellExecution(module, port, message.data, message.runSeq, true, () => {
          active = undefined;
        });
        return;
      }
      if (active && (message.runSeq === undefined || message.runSeq === active.runSeq)) {
        active.onToolResult(message.id, message.result);
      }
    });
    return;
  }

  let active: ActiveCellHandle | undefined;
  port.on('message', (message: HostToolResultMessage) => {
    active?.onToolResult(message.id, message.result);
  });
  active = startCellExecution(module, port, initData as ScriptWorkerCellPayload, undefined, false, () => {
    active = undefined;
  });
}
