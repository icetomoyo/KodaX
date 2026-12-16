import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { basename, dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import type { RunnerToolResult, RunnerWrapUpSignal } from '@kodax-ai/agent';
import type { KodaXJsonValue, ToolResultData, ToolResultProjection } from '../../types.js';
import { createScriptControlBudget } from './control.js';

export interface ScriptCellLimits {
  readonly timeoutMs: number;
  readonly memoryBytes: number;
  readonly maxCalls: number;
  readonly maxTransferBytes: number;
}
export interface ScriptToolResult extends RunnerToolResult {
  readonly sourceContent?: ToolResultProjection['sourceContent'];
  readonly data?: ToolResultData;
  /** The leaf itself asked for a person; with `endRun`, it closes the cell to later calls. */
  readonly handoffRequested?: true;
}
export interface ScriptReceipt {
  readonly id: number;
  readonly name: string;
  readonly input: Record<string, unknown>;
  readonly result: ScriptToolResult;
}
export interface ScriptCellResult {
  readonly cellId?: string;
  readonly status: 'completed' | 'failed' | 'cancelled' | 'timed_out';
  readonly value?: unknown;
  readonly error?: string;
  readonly receipts: readonly ScriptReceipt[];
  readonly hadToolErrors: boolean;
  readonly outputs?: readonly string[];
  readonly pendingCalls?: readonly (Omit<ScriptReceipt, 'result'> & { readonly status: 'pending' | 'unknown' })[];
  /** A leaf asked to end the Run; the call that reports this cell settled carries it. */
  readonly endRun?: { readonly reason?: string };
  /** A leaf/observer triggered a circuit-breaker wrap-up turn; closes the cell to later calls. */
  readonly wrapUpRun?: RunnerWrapUpSignal;
}
/** Ephemeral Run-owned data; never serialized as a recovery checkpoint. */
export interface ScriptCellScope {
  readonly cellId?: string;
  /** The leaves the issuing request already described. Omitted means the live inventory. */
  readonly callableToolNames?: readonly string[];
  readonly storedValues: Map<string, string>;
  readonly onReceipt?: (receipt: ScriptReceipt) => void;
  readonly onCall?: (call: Omit<ScriptReceipt, 'result'>) => void;
  readonly onOutput?: (text: string) => void;
  readonly onYield?: () => void;
}
/** Host-only read-only inputs, deep-frozen as `globalThis.bindings`; never part of a model schema. */
export type ScriptBindings = Readonly<Record<string, KodaXJsonValue>>;
export interface ScriptCellInput {
  readonly code: string;
  readonly bindings?: ScriptBindings;
  readonly toolNames: readonly string[];
  readonly limits: ScriptCellLimits;
  readonly signal?: AbortSignal;
  /**
   * Host-owned checked dispatcher. Must settle only after the leaf and its cancellation cleanup settle.
   * `awaitPerson` runs a wait for a person's permission decision with the cell deadline paused.
   */
  readonly invoke: (name: string, input: Record<string, unknown>, signal: AbortSignal, id: number,
    admit: (parallel: boolean, canonical?: Omit<ScriptReceipt, 'result'>) => Promise<void>,
    prepare: (canonical: Omit<ScriptReceipt, 'result'>) => Promise<void>,
    awaitPerson: <T>(wait: () => Promise<T>) => Promise<T>) => Promise<ScriptToolResult>;
  /** The checked dispatcher must await admit after canonical argument preparation and before execution. */
  readonly concurrentPreparation?: boolean;
  readonly storedValues?: ReadonlyMap<string, string>;
  readonly onStore?: (key: string, value: string | undefined) => void;
  readonly onOutput?: (text: string) => Promise<void>;
  readonly onYield?: () => void | Promise<void>;
  /** Required host boundaries, awaited before effects and before the guest can continue. */
  readonly onCall?: (call: Omit<ScriptReceipt, 'result'>) => Promise<void>;
  readonly onPrepared?: (call: Omit<ScriptReceipt, 'result'>) => Promise<void>;
  readonly onReceipt?: (receipt: ScriptReceipt) => Promise<void>;
}

export function validateScriptCell(code: string, limits: ScriptCellLimits, bindings?: unknown): void {
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Script limits must be positive safe integers.');
  }
  if (Buffer.byteLength(code) > limits.maxTransferBytes) throw new Error('Script source exceeds the transfer limit.');
  if (bindings === undefined) return;
  // Bindings enter the VM with the source, so both share one transfer budget.
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) throw new Error('Script bindings must be a JSON object.');
  const encoded = encodeJsonDto(bindings, 'Script bindings must be acyclic JSON values.');
  if (Buffer.byteLength(code) + Buffer.byteLength(encoded) > limits.maxTransferBytes) {
    throw new Error('Script source and bindings exceed the transfer limit.');
  }
}

/** Internal VM primitive; the host owns Session persistence and Run activation. */
export async function runScriptCell(input: ScriptCellInput): Promise<ScriptCellResult> {
  validateScriptCell(input.code, input.limits, input.bindings);
  const receipts: ScriptReceipt[] = [];
  const outputs: string[] = [];
  const started: Omit<ScriptReceipt, 'result'>[] = [];
  const largeResults = new Map<number, string>();
  if (input.signal?.aborted) return { status: 'cancelled', receipts, hadToolErrors: false };
  const require = createRequire(import.meta.url);
  const sourceMode = import.meta.url.endsWith('.ts');
  // Load a real module: transpilers may add closure helpers, making function.toString unsafe to relocate.
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    (async () => {
      const entry = workerData.loaderUrl
        ? await (await import(workerData.loaderUrl)).tsImport(workerData.workerUrl, workerData.workerUrl)
        : await import(workerData.workerUrl);
      await entry.scriptWorkerMain();
    })().catch(error => { throw error; });`, {
    eval: true, env: { TSX_DISABLE_CACHE: '1' }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 64 },
    workerData: { ...input.limits, code: input.code, toolNames: input.toolNames, storedValues: [...input.storedValues ?? []],
      bindings: input.bindings === undefined ? undefined : JSON.stringify(input.bindings),
      workerUrl: resolveScriptWorkerUrl().href,
      loaderUrl: sourceMode ? pathToFileURL(require.resolve('tsx/esm/api')).href : undefined },
  });
  const controller = new AbortController();
  const allowed = new Set(input.toolNames);
  let tail = Promise.resolve();
  let admissionTail = Promise.resolve();
  let barrier = Promise.resolve();
  let durabilityTail = Promise.resolve();
  let persistenceFailure: unknown;
  const persist = (write: () => Promise<void> | undefined): Promise<void> => {
    const pending = durabilityTail.then(write).catch(error => { persistenceFailure = error; throw error; });
    durabilityTail = pending;
    return pending;
  };
  let calls = 0;
  const chargeControl = createScriptControlBudget(input.limits);
  let yielded = false;
  let stopped = false;
  let detached = false;
  // Set once a leaf ends, suspends, or requests wrap-up of the Run: admitted calls drain, later ones are refused.
  let runControlled = false;
  let endRun: ScriptCellResult['endRun'];
  let wrapUpRun: ScriptCellResult['wrapUpRun'];
  let deadline!: ReturnType<typeof createCellDeadline>;
  let finish!: (result: Omit<ScriptCellResult, 'receipts' | 'hadToolErrors'>) => void;
  const onAbort = (): void => finish({ status: 'cancelled', error: `Script cancelled (${String(input.signal?.reason ?? 'requested')}); inspect the settled calls before retrying.` });
  const outcome = new Promise<Omit<ScriptCellResult, 'receipts' | 'hadToolErrors'>>(resolve => {
    finish = result => {
      if (stopped) return;
      stopped = true;
      if (result.status !== 'completed') controller.abort();
      resolve(result);
    };
    deadline = createCellDeadline(input.limits.timeoutMs, () => finish({ status: 'timed_out', error: 'Script deadline exceeded; inspect the settled calls before retrying.' }));
    // Pause guest deadline during worker/tsx/QuickJS bootstrap so timeoutMs counts
    // guest execution only (ADR-109); bound bootstrap itself so a hung worker fails closed.
    let bootPaused = true;
    deadline.enterPause();
    const bootTimer = setTimeout(() => {
      if (bootPaused) finish({ status: 'timed_out', error: 'Script deadline exceeded; inspect the settled calls before retrying.' });
    }, Math.max(input.limits.timeoutMs, 15_000));
    const clearBootPause = (): void => {
      if (!bootPaused) return;
      bootPaused = false;
      clearTimeout(bootTimer);
      deadline.leavePause();
    };
    const originalFinish = finish;
    finish = result => {
      clearTimeout(bootTimer);
      originalFinish(result);
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    worker.on('error', error => finish({ status: 'failed', error: error.message }));
    worker.on('exit', code => finish({ status: 'failed', error: `Script worker exited before completion (${code}).` }));
    worker.on('message', (message: { kind: string; id: number; name: string; input: string; value?: unknown; error?: string; callId?: number; offset?: number }) => {
      if (stopped) return;
      if (message.kind === 'ready') {
        clearBootPause();
        return;
      }
      if (message.kind === 'store' || message.kind === 'output' || message.kind === 'yield') {
        if (message.kind === 'yield' && yielded) return;
        try { chargeControl(Buffer.byteLength(message.name ?? '') + Buffer.byteLength(typeof message.value === 'string' ? message.value : '')); }
        catch (error) { finish({ status: 'failed', error: String(error) }); return; }
        if (message.kind === 'yield') yielded = true;
      }
      if (message.kind === 'result_read') {
        try {
          chargeControl(Buffer.byteLength(String(message.callId)) + Buffer.byteLength(String(message.offset)));
          const encoded = largeResults.get(message.callId!);
          if (!Number.isSafeInteger(message.callId) || !encoded || !Number.isSafeInteger(message.offset)
            || message.offset! < 0 || message.offset! > encoded.length) throw new Error('read_result requires a settled large-result reference from this cell and a valid offset.');
          const size = Math.min(16_384, Math.max(1, Math.floor((input.limits.maxTransferBytes - 256) / 6)));
          const text = encoded.slice(message.offset, message.offset! + size);
          const nextOffset = message.offset! + text.length;
          worker.postMessage({ id: message.id, result: JSON.stringify({ text, totalLength: encoded.length, status: 'settled',
            ...(nextOffset < encoded.length ? { nextOffset } : {}) }) });
        } catch (error) { finish({ status: 'failed', error: String(error) }); }
        return;
      }
      if (message.kind === 'store') {
        try { input.onStore?.(message.name, typeof message.value === 'string' ? message.value : undefined); }
        catch (error) { finish({ status: 'failed', error: String(error) }); }
        return;
      }
      if (message.kind === 'output' || message.kind === 'yield') {
        const pending = persist(async () => {
          if (message.kind === 'yield') { await input.onYield?.(); return; }
          const text = String(message.value);
          outputs.push(text);
          await input.onOutput?.(text);
        }).catch(error => finish({ status: 'failed', error: String(error) }));
        tail = Promise.all([tail, pending]).then(() => undefined);
        return;
      }
      if (message.kind === 'done') { finish({ status: 'completed', value: message.value }); return; }
      if (message.kind === 'failed') { finish({ status: 'failed', error: message.error }); return; }
      if (message.kind !== 'call') { finish({ status: 'failed', error: 'Invalid Script worker message.' }); return; }
      if (++calls > input.limits.maxCalls) { finish({ status: 'failed', error: `Script tool-call limit (${input.limits.maxCalls}) exceeded. Calls before the limit kept their effects; continue the remaining calls in a new cell.` }); return; }
      const earlier = tail;
      const earlierAdmission = admissionTail;
      let releaseAdmission!: () => void;
      admissionTail = new Promise<void>(resolve => { releaseAdmission = resolve; });
      let releaseCall!: () => void;
      const completed = new Promise<void>(resolve => { releaseCall = resolve; });
      let admitted = false;
      let paused = false;
      let invokeSettled = false;
      const enterPause = (): void => {
        if (paused || invokeSettled) return;
        paused = true;
        deadline.enterPause();
      };
      const releasePause = (): void => {
        if (!paused) return;
        paused = false;
        deadline.leavePause();
      };
      const prepare = async (canonical: Omit<ScriptReceipt, 'result'>): Promise<void> => {
        const previous = started.find(call => call.id === message.id);
        if (previous && (canonical.name !== previous.name || !isDeepStrictEqual(canonical.input, previous.input))) {
          const snapshot = structuredClone(canonical);
          await persist(() => input.onPrepared?.(snapshot));
          started[started.indexOf(previous)] = snapshot;
        }
      };
      const admit = async (parallel: boolean, canonical?: Omit<ScriptReceipt, 'result'>): Promise<void> => {
        if (admitted) throw new Error('Script call admission may only happen once.');
        admitted = true;
        await earlierAdmission;
        if (canonical) await prepare(canonical);
        const waiting = parallel ? barrier : earlier;
        if (!parallel) barrier = completed;
        releaseAdmission();
        await waiting;
        controller.signal.throwIfAborted();
        // Without concurrent preparation, admission precedes the request check below.
        if (runControlled && input.concurrentPreparation) {
          throw new Error(refusedAfterRunControl(canonical?.name ?? message.name, wrapUpRun?.reason));
        }
        if (input.concurrentPreparation) enterPause();
      };
      const pending = (async () => {
        if (!input.concurrentPreparation) await admit(false);
        if (controller.signal.aborted) return;
        let parameters: Record<string, unknown> = {};
        let result: ScriptToolResult | undefined;
        try {
          if (runControlled) {
            result = {
              content: refusedAfterRunControl(message.name, wrapUpRun?.reason),
              isError: true,
              metadata: {
                refusedAfterRunControl: true,
                ...(wrapUpRun ? { closedForWrapUp: true } : {}),
              },
            };
          } else {
            if (!allowed.has(message.name)) throw new Error(`Tool ${message.name} is outside this Script cell.`);
            if (Buffer.byteLength(message.input) > input.limits.maxTransferBytes) throw new Error('Script tool input exceeds the transfer limit.');
            const parsed: unknown = JSON.parse(message.input);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Tool input must be a JSON object.');
            parameters = parsed as Record<string, unknown>;
          }
        } catch (error) { result = { content: `[Tool Error] ${String(error)}`, isError: true }; }
        if (!result) {
          const requested = { id: message.id, name: message.name, input: structuredClone(parameters) };
          started.push(requested);
          await persist(() => input.onCall?.(requested));
          if (controller.signal.aborted) return;
          try {
            if (!input.concurrentPreparation) enterPause();
            result = await input.invoke(message.name, parameters, controller.signal, message.id, admit, prepare, deadline.awaitPerson);
          } catch (error) {
            const errorText = String(error);
            result = {
              content: runControlled && errorText.includes('admits no further tool calls')
                ? refusedAfterRunControl(message.name, wrapUpRun?.reason)
                : `[Tool Error] ${errorText}`,
              isError: true,
              ...(runControlled
                ? { metadata: { refusedAfterRunControl: true, ...(wrapUpRun ? { closedForWrapUp: true } : {}) } }
                : {}),
            };
          }
          finally { invokeSettled = true; releasePause(); }
        }
        if (detached) return;
        const control = takeRunControl(result);
        result = control.result;
        runControlled ||= control.closesCell;
        endRun ??= control.endRun;
        wrapUpRun ??= control.wrapUpRun;
        receipts.push({ id: message.id, name: message.name, input: parameters, result });
        const encoded = encodeScriptResult(result);
        const receipt = receipts.at(-1)!;
        await persist(() => input.onReceipt?.(receipt));
        if (Buffer.byteLength(encoded) > input.limits.maxTransferBytes) {
          const reference = JSON.stringify({ result_ref: { callId: message.id, totalLength: encoded.length, format: 'json' },
            status: 'settled', isError: result.isError === true, output: 'referenced',
            warnings: 'unclassified; inspect read_result', truncation: 'unknown; inspect original', pendingEffects: 'unknown; inspect original' });
          if (Buffer.byteLength(reference) > input.limits.maxTransferBytes) {
            finish({ status: 'failed', error: 'Large-result reference exceeds the Script transfer limit; full result retained in host receipts.' });
          } else if (!stopped) {
            largeResults.set(message.id, encoded);
            worker.postMessage({ id: message.id, result: reference });
          }
        } else if (!stopped) worker.postMessage({ id: message.id, result: encoded });
      })().catch(error => finish({ status: 'failed', error: String(error) })).finally(async () => {
        // Failed preparation must release its position without admitting effects.
        await earlierAdmission;
        releaseAdmission();
        releaseCall();
      });
      tail = Promise.all([earlier, pending]).then(() => undefined);
    });
  });
  try {
    const result = await outcome;
    await worker.terminate();
    // Allow cooperative cleanup, then retain unresolved effects as unknown.
    // A late completion must not publish receipts after cell.settled.
    if (controller.signal.aborted) {
      let grace: NodeJS.Timeout | undefined;
      try {
        await Promise.race([tail, new Promise<void>(resolve => { grace = setTimeout(resolve, 600); })]);
      } finally { clearTimeout(grace); detached = true; }
    } else await tail;
    receipts.sort((left, right) => left.id - right.id);
    const pendingCalls = started.filter(call => !receipts.some(receipt => receipt.id === call.id)).map(call => ({ ...call, status: 'unknown' as const }));
    return { ...(persistenceFailure === undefined ? result : { status: 'failed' as const, error: String(persistenceFailure) }),
      receipts, hadToolErrors: receipts.some(receipt => receipt.result.isError === true), ...(outputs.length ? { outputs } : {}),
      ...(pendingCalls.length ? { pendingCalls } : {}), ...(endRun ? { endRun } : {}), ...(wrapUpRun ? { wrapUpRun } : {}) };
  } finally {
    deadline.clear(); input.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * The cell deadline bounds guest work, not admitted host tool execution or a
 * person reading a permission prompt: both pause the clock via ref-counted holds.
 */
function createCellDeadline(timeoutMs: number, expire: () => void) {
  // Preserve the one-hour foreground Bash / Host tool allowance, plus guest time.
  const wallClock = setTimeout(expire, 3_600_000 + timeoutMs);
  let remaining = timeoutMs;
  let startedAt = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(expire, remaining);
  let paused = 0;
  let cleared = false;
  function enterPause(): void {
    if (paused++ === 0 && timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, remaining - (performance.now() - startedAt));
    }
  }
  function leavePause(): void {
    if (--paused === 0 && !cleared) {
      startedAt = performance.now();
      timer = setTimeout(expire, remaining);
    }
  }
  return {
    enterPause,
    leavePause,
    async awaitPerson<T>(wait: () => Promise<T>): Promise<T> {
      enterPause();
      try { return await wait(); }
      finally { leavePause(); }
    },
    clear(): void { clearTimeout(wallClock); cleared = true; clearTimeout(timer); timer = undefined; },
  };
}

/**
 * A leaf's Run control applies as for a native call. It leaves the result here,
 * so the guest and the receipts see what a native transcript shows.
 */
function takeRunControl(result: ScriptToolResult): {
  result: ScriptToolResult;
  endRun?: ScriptCellResult['endRun'];
  wrapUpRun?: ScriptCellResult['wrapUpRun'];
  closesCell: boolean;
} {
  if (result.endRun === undefined && result.wrapUpRun === undefined && result.handoffRequested === undefined) {
    return { result, closesCell: false };
  }
  const { endRun, wrapUpRun, handoffRequested: _handoff, ...rest } = result;
  return {
    result: rest,
    ...(endRun ? { endRun } : {}),
    ...(wrapUpRun ? { wrapUpRun } : {}),
    closesCell: true,
  };
}

function refusedAfterRunControl(name: string, wrapUpReason?: string): string {
  if (wrapUpReason) {
    return `Tool ${name} was not run: an earlier call in this cell triggered wrap-up (${wrapUpReason}), so this cell admits no further tool calls.`;
  }
  return `Tool ${name} was not run: an earlier call in this cell ended or suspended the Run, so this cell admits no further tool calls.`;
}

/** Same sidecar layout as existing isolated workers; no ambient module lookup in a bundle. */
export function resolveScriptWorkerUrl(moduleUrl = import.meta.url): URL {
  if (moduleUrl.endsWith('.ts')) return new URL('./worker.ts', moduleUrl);
  if (process.env.KODAX_BUNDLED === 'true') return pathToFileURL(join(dirname(process.execPath), 'script-worker.cjs'));
  const directory = dirname(fileURLToPath(moduleUrl));
  if (basename(directory) === 'script') return new URL('./worker.js', moduleUrl);
  return pathToFileURL(join(basename(directory) === 'chunks' ? dirname(directory) : directory, 'script-worker.cjs'));
}

function encodeScriptResult(result: RunnerToolResult): string {
  return encodeJsonDto(result, 'Script tool results must be acyclic JSON DTOs.');
}

/** Do not let JSON silently erase process-local metadata or turn non-finite numbers into null. */
function encodeJsonDto(dto: unknown, message: string): string {
  const ancestors = new Set<object>();
  function check(value: unknown): void {
    if (value === null || typeof value === 'string' || typeof value === 'boolean'
      || (typeof value === 'number' && Number.isFinite(value))) return;
    if (typeof value !== 'object' || ancestors.has(value)
      || (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      || Object.getOwnPropertySymbols(value).length > 0) throw new Error(message);
    ancestors.add(value);
    for (const child of Object.values(value)) check(child);
    ancestors.delete(value);
  }
  check(dto);
  return JSON.stringify(dto);
}
