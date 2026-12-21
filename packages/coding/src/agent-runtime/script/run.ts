import { lstat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { persistToolOutput, resolveToolOutputDir } from '../../tools/truncate.js';
import { createHash, randomUUID } from 'node:crypto';
import { collectGuardrails, createAgent } from '@kodax-ai/agent';
import type { KodaXJsonValue, KodaXOptions, KodaXResult } from '../../types.js';
import { withHostInvocation, type HostInvocation } from '../host-invocation.js';
import { createExtensionRuntimeSessionController } from '../middleware/extension-queue.js';
import { snapshotRuntimeSessionState, type RuntimeSessionState } from '../runtime-session-state.js';
import { createScriptPilot } from './pilot.js';
import {
  acquireSessionScriptWorkerSlot,
  validateScriptCell,
  type ScriptBindings,
  type ScriptCellLimits,
  type ScriptCellResult,
  type ScriptCellScope,
} from './cell.js';

// The whole string must be the data URL; text that only starts like one is content.
// Line breaks are allowed, for MIME-folded base64 and a trailing newline.
const INLINE_BASE64 = /^data:([^;,]*)(?:;[^;,]*)*;base64,([A-Za-z0-9+/_=\r\n-]*)$/i;

/**
 * A call record keeps a hash in place of an inline base64 data URL. Nothing reads the bytes back:
 * the tool already received them, and recovery never replays a call (Issue 454).
 */
function omitInlineBase64(_key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const match = INLINE_BASE64.exec(value);
  if (!match) return value;
  const bytes = Buffer.from(match[2]!, 'base64');
  return `[omitted ${match[1] || 'data'};base64: ${bytes.length} bytes, sha256 ${createHash('sha256').update(bytes).digest('hex')}]`;
}

async function toCallRecord(call: { id: number; name: string; result?: { isError?: boolean; content: unknown } },
  ctx: HostInvocation['ctx']): Promise<KodaXJsonValue> {
  const encoded = JSON.stringify(call, omitInlineBase64);
  if (Buffer.byteLength(encoded) <= 24 * 1024) return JSON.parse(encoded) as KodaXJsonValue;
  const outputPath = await persistToolOutput('script-receipt', encoded, ctx);
  const content = typeof call.result?.content === 'string' ? call.result.content : encoded;
  const preview = content.length <= 2048 ? content : content.slice(0, 1536) + '…' + content.slice(-512);
  return { id: call.id, name: call.name.slice(0, 256), outputPath, bytes: Buffer.byteLength(encoded),
    sha256: createHash('sha256').update(encoded).digest('hex'),
    ...(call.result ? { result: { content: preview, isError: call.result.isError === true, truncated: true } } : { preview }) };
}

/** Internal explicit Run entry. No registry registration, public mode, or model request.
 * Storage is mandatory: an interrupted cell is evidence to inspect, never a replay queue.
 */
export function runScriptInvocation(
  original: KodaXOptions, code: string, limits: ScriptCellLimits,
  prompt = 'Execute the explicitly requested Script cell.',
): Promise<KodaXResult & { scriptCell: ScriptCellResult }> {
  if (!original.session?.storage || original.session.persistedByHost === true) {
    return Promise.reject(new Error('Script Run requires writable canonical Session storage.'));
  }
  return withHostInvocation(original, prompt, host => withScriptCells(host, limits, async runCell => {
    const scriptCell = await runCell(code);
    return { sessionId: host.sessionId, messages: host.messages, scriptCell, lastText: JSON.stringify(scriptCell),
      success: scriptCell.status === 'completed' && !scriptCell.hadToolErrors,
      interrupted: scriptCell.status === 'cancelled',
      runtimeSessionSnapshot: snapshotRuntimeSessionState(host.state, { includeUnchanged: false }) };
  }));
}

/** Internal borrowed-parent scope. Cells share host state, never VM globals or a new Run.
 * The parent must await this scope before releasing its own execution/controller bindings.
 */
export async function withScriptCells<T>(
  host: HostInvocation, limits: ScriptCellLimits,
  execute: (runCell: (code: string, bindings?: ScriptBindings) => Promise<ScriptCellResult>) => Promise<T>,
  scope: ScriptCellScope = { storedValues: new Map() },
): Promise<T> {
  const { options, runId, ctx, state, messages, save } = host;
  if (!options.session?.storage || (options.session.persistedByHost === true && !options.session.storage.appendSessionRecords)) {
    throw new Error('Script Run requires writable canonical Session storage.');
  }
  validateScriptCell('', limits);
  const disposal = new AbortController();
  const signal = AbortSignal.any([disposal.signal, ...[options.abortSignal, ctx.abortSignal]
    .filter((candidate): candidate is AbortSignal => candidate !== undefined)]);
  // Leaf calls count against this scope's own call limit. The Run's work budget counts model turns.
  const budget = { totalBudget: limits.maxCalls, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const records = createExtensionRuntimeSessionController(state);
  let closed = false;
  let busy = false;
  let pending: Promise<ScriptCellResult> | undefined;
  const runCell = (code: string, bindings?: ScriptBindings): Promise<ScriptCellResult> => {
    try {
      if (closed) throw new Error('Script parent scope is closed.');
      signal.throwIfAborted();
      if (busy) throw new Error('Script parent already has an active cell; await it before starting another.');
      validateScriptCell(code, limits, bindings);
    } catch (error) { return Promise.reject(error); }
    busy = true;
    pending = executeCell(code, bindings);
    // Observe the same promise returned to the caller, even if it abandons the cell.
    // Its error still propagates through that promise and the scope's final drain.
    void pending.then(() => { busy = false; }, () => { busy = false; });
    return pending;
  };
  async function executeCell(code: string, bindings?: ScriptBindings): Promise<ScriptCellResult> {
    const cellId = scope.cellId ?? randomUUID();
    let persistedRecordCount = state.extensionRecords.length;
    let cellYielded = false;
    const canAppendScriptRecord = (type: string, isNormalSettled = false): boolean => {
      if (options.session?.persistedByHost === true) return true;
      if (options.session?.persistedByHost !== false || !options.session.storage?.appendSessionRecords || state.extensionStateDirty) {
        return false;
      }
      if (type.startsWith('call.')) return true;
      if (type === 'cell.started' || type === 'cell.output' || type === 'cell.yielded') {
        return scope.preCellCanonicalSnapshot === true;
      }
      if (type === 'cell.settled') {
        return scope.postCellCanonicalSnapshot === true && isNormalSettled && !cellYielded && scope.deferredObservation !== true;
      }
      return false;
    };
    const persist = async (type: string, data: KodaXJsonValue, isNormalSettled = false): Promise<void> => {
      const record = records.appendSessionRecord('kodax.script', type, { runId, cellId, data });
      try {
        // Runtime-owned Sessions already bracket synchronous cells with durable
        // canonical snapshots (onMessageCommitted / runToolInvocation save).
        // Append pure script records in place to avoid redundant full rewrites;
        // abnormal, yielded, dirty, draft, or standalone cells keep full save().
        if (canAppendScriptRecord(type, isNormalSettled)) {
          const pendingRecords = state.extensionRecords.slice(persistedRecordCount);
          const toAppend = pendingRecords.length > 0 ? pendingRecords : [record];
          const found = await options.session!.storage!.appendSessionRecords!(host.sessionId, toAppend);
          if (!found) throw new Error('Script owner Session no longer exists.');
          persistedRecordCount = state.extensionRecords.length;
        } else {
          await save();
          persistedRecordCount = state.extensionRecords.length;
        }
      }
      catch (error) { closed = true; throw error; }
    };
    await persist('cell.started', { code, ...(bindings ? { bindings } : {}) });
    const pilot = createScriptPilot({ ctx: { ...ctx, visualSource: { imageOrdinal: 0, runId, cellId, inputId: options.session?.inputId } },
      events: options.events ?? {}, runtimeSessionState: state,
      // Borrowed Runner cells retain tracking, but the parent owns review policy.
      mutationScopeReflection: host.agent === undefined,
      // A cell calls exactly the leaves its request described; a tool activated afterwards
      // stays natively callable, because the model was never given its cell binding.
      get activeToolNames() {
        const described = scope.callableToolNames;
        return described ? state.activeTools.filter(name => described.includes(name)) : state.activeTools;
      },
      abortSignal: signal, toolObserver: host.toolObserver, toolGuardrails: collectGuardrails(options.guardrails).tool,
      guardrailContext: { agent: host.agent ?? createAgent({ name: 'Host Script invocation', instructions: 'Execute the explicitly requested Script cell.' }),
        messages, abortSignal: signal, permissionIntent: options.context?.permissionIntent },
    }, budget);
    const workerSlot = scope.workerSlot ?? acquireSessionScriptWorkerSlot(host.sessionId);
    const scriptCell = await pilot.run(code, limits, {
      bindings, storedValues: scope.storedValues, workerSlot,
      onStore: (key, value) => { if (value === undefined) scope.storedValues.delete(key); else scope.storedValues.set(key, value); },
      onOutput: async text => { await persist('cell.output', { text }); scope.onOutput?.(text); },
      onYield: async () => { cellYielded = true; await persist('cell.yielded', {}); scope.onYield?.(); },
      onCall: async call => { await persist('call.started', await toCallRecord(call, ctx)); scope.onCall?.(call); },
      onPrepared: async call => { await persist('call.prepared', await toCallRecord(call, ctx)); scope.onCall?.(call); },
      // cell validates JSON DTOs before this boundary; records keep canonical calls except inline base64 bytes.
      onReceipt: async receipt => {
        await persist('call.settled', await toCallRecord(receipt, ctx));
        scope.onReceipt?.(receipt);
      },
    });
    await persist('cell.settled', { status: scriptCell.status, hadToolErrors: scriptCell.hadToolErrors,
      ...(scriptCell.error ? { error: scriptCell.error } : {}),
      ...(scriptCell.value !== undefined ? { value: scriptCell.value as KodaXJsonValue } : {}), spentBudget: budget.spentBudget },
    scriptCell.status === 'completed');
    return { ...scriptCell, cellId };
  }
  let parentFailed = false;
  let parentError: unknown;
  try { return await execute(runCell); }
  catch (error) { parentFailed = true; parentError = error; throw error; }
  finally {
    closed = true;
    disposal.abort();
    try { await pending; }
    catch (error) {
      if (parentFailed && error !== parentError) throw new AggregateError([parentError, error], 'Script parent and cell teardown both failed.');
      throw error;
    }
  }
}

/** Reads canonical Session evidence; no second store and no replay of unfinished calls. */
export function createScriptReceiptReader(
  state: Pick<RuntimeSessionState, 'extensionRecords'>,
  ctx: Pick<HostInvocation['ctx'], 'configHome' | 'sessionId' | 'contextIdentitySessionId'>,
) {
  const directory = path.resolve(resolveToolOutputDir(ctx.configHome, ctx.contextIdentitySessionId ?? ctx.sessionId));
  let cached: { record: KodaXJsonValue; text: string } | undefined;
  async function decode(record: KodaXJsonValue): Promise<string> {
    if (!record || typeof record !== 'object' || Array.isArray(record) || typeof record.outputPath !== 'string'
      || typeof record.sha256 !== 'string') return JSON.stringify(record);
    if (cached?.record === record) return cached.text;
    const file = path.resolve(record.outputPath);
    if (path.dirname(file) !== directory || !/-script-receipt-[a-z0-9]+\.txt$/.test(path.basename(file))) {
      throw new Error('Invalid Script receipt location.');
    }
    const info = await lstat(file);
    if (!info.isFile() || info.size !== record.bytes) throw new Error('Missing or invalid Script receipt.');
    const text = await readFile(file, 'utf8');
    if (createHash('sha256').update(text).digest('hex') !== record.sha256) throw new Error('Script receipt changed.');
    cached = { record, text };
    return text;
  }
  let key: string | undefined;
  let entry: { started?: KodaXJsonValue; prepared?: KodaXJsonValue; settled?: KodaXJsonValue } = {};
  let indexed = 0;
  return async (cellId: string, callId: number, offset = 0) => {
    if (!Number.isSafeInteger(callId) || callId < 1 || !Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('Script receipt call_id and offset must be non-negative integers; call_id starts at 1.');
    }
    const requestedKey = `${cellId}:${callId}`;
    if (key !== requestedKey) { key = requestedKey; indexed = 0; entry = {}; }
    for (; indexed < state.extensionRecords.length; indexed++) {
      const record = state.extensionRecords[indexed]!;
      if (record.extensionId !== 'kodax.script' || !['call.started', 'call.prepared', 'call.settled'].includes(record.type)) continue;
      const envelope = record.data;
      if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) continue;
      const data = envelope.data;
      if (typeof envelope.cellId !== 'string' || !data || typeof data !== 'object' || Array.isArray(data) || typeof data.id !== 'number') continue;
      if (envelope.cellId !== cellId || data.id !== callId) continue;
      if (record.type === 'call.started') entry.started = data;
      else if (record.type === 'call.prepared') entry.prepared = data;
      else entry.settled = data;
    }
    if (!entry.started && !entry.settled) throw new Error('Script receipt not found in this Session.');
    const selected = entry;
    const text = await decode(entry.settled ?? entry.prepared ?? entry.started!);
    if (offset > text.length) throw new Error('Script receipt offset exceeds its length.');
    const page = text.slice(offset, offset + 16_384);
    const nextOffset = offset + page.length;
    return { cellId, callId, status: selected.settled ? 'settled' : 'unknown', argumentsStage: selected.settled || selected.prepared ? 'canonical' : 'requested',
      offset, totalLength: text.length, text: page,
      ...(nextOffset < text.length ? { nextOffset } : {}) };
  };
}
