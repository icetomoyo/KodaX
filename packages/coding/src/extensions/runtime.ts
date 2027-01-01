import { bindActiveHookLookup } from './active-hooks.js';
export { emitActiveExtensionEvent, runActiveExtensionHook } from './active-hooks.js';
import path from 'path';
import { realpathSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withToolRegistrySnapshot } from '../tools/registry.js';
import { isAgentHomeCredentialPath, isProtectedAgentHomeReadTarget } from '../permissions/agent-home-policy.js';
import { pathToFileURL } from 'url';
import { createHash } from 'node:crypto';
import { getExtensionExecutionScope, withExtensionExecutionScope } from './execution-scope.js';
import type { ExtensionExecutionScope } from './execution-contract.js';
import type { CapabilityPromptContextOptions, KodaXMessage, KodaXWireReasoningEffort } from '@kodax-ai/llm';
import { exec as extensionExec, webhook as extensionWebhook } from './helpers.js';
import {
  dedupeExtensionPathsByEntrypoint,
  isSupportedExtensionModulePath,
  resolveExtensionEntrypoint,
} from './discovery.js';
import {
  registerModelProvider,
} from '@kodax-ai/llm';
import {
  BUILTIN_SKILL_PROVIDER_ID,
  comparableCanonicalPath,
  isValidExtensionProviderId,
  registerPluginSkillPath,
  type PluginSkillPathEntry,
} from '@kodax-ai/agent';
import {
  emitKodaXDiagnostic,
  type KodaXDiagnosticLevel,
} from '@kodax-ai/agent';
import {
  getBuiltinRegisteredToolDefinition,
  getRegisteredToolDefinition,
  getToolRegistrations,
  isToolMutation,
  listTools,
  registerTool,
} from '../tools/index.js';
// FEATURE_191 (v0.7.43) — extension `registerAgent` plumbing.
// `buildAdmissionManifest` (construction/admission-bridge) adapts
// `(name, AgentContent)` → `AgentManifest`; `Runner.admit` gates;
// `registerConstructedAgent` adds the activated Agent to the resolver
// registry. Dispose pushed onto the extension's `disposables[]` so
// deactivate auto-unregisters.
import { Runner } from '@kodax-ai/agent';
import {
  buildAdmissionManifest,
  listConstructedAgents,
  registerConstructedAgent,
} from '../construction/index.js';
import type { AgentArtifact } from '../construction/types.js';
import type {
  LocalToolDefinition,
  StructuredToolResult,
  ToolRegistrationOptions,
  ToolResult,
} from '../tools/types.js';
import type {
  KodaXExtensionSessionRecord,
  KodaXExtensionStore,
  KodaXJsonValue,
} from '../types.js';
import { createExtensionStore } from '@kodax-ai/agent';
import type {
  CapabilityProvider,
  CapabilitySearchFreshness,
  CapabilitySearchSnapshot,
  ExtensionContributionSource,
  ExtensionFileContributionSource,
  ExtensionCommandDefinition,
  ExtensionEventMap,
  ExtensionFailureDiagnostic,
  ExtensionFailureStage,
  ExtensionHookMap,
  ExtensionLoadSource,
  ExtensionLogger,
  ExtensionModelSelection,
  ExtensionPathReadHookContext,
  ExtensionRuntimeDiagnostics,
  ExtensionRuntimeController,
  ExtensionToolAfterHookContext,
  ExtensionToolAfterResult,
  ExtensionToolBeforeAsk,
  ExtensionToolBeforeHandoff,
  ExtensionToolBeforeHookContext,
  KodaXExtensionAPI,
  KodaXExtensionActivationResult,
  KodaXExtensionModule,
  ModelProviderRegistration,
} from './types.js';
import { isPromiseLike, registerActivePathReadBridge } from './path-read-bridge.js';
import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import { toolResultText } from '../tools/tool-result-content.js';

function combineSearchFreshness(
  values: readonly CapabilitySearchFreshness[],
): CapabilitySearchFreshness {
  if (values.length === 0) return 'unknown';
  return values.every((value) => value === values[0]) ? values[0] ?? 'unknown' : 'mixed';
}

function combineSearchRevision(snapshots: readonly CapabilitySearchSnapshot[]): string {
  const content = snapshots.map((snapshot) => snapshot.revision ?? JSON.stringify(snapshot.items));
  return createHash('sha256').update(JSON.stringify(content)).digest('hex').slice(0, 16);
}

type Disposable = () => void | Promise<void>;

interface RuntimeRecord<T> {
  id: string;
  value: T;
  source: ExtensionContributionSource;
}

interface LoadedExtensionRecord {
  path: string;
  label: string;
  loadSource: ExtensionLoadSource;
  providerId?: string;
  disposeAll: () => Promise<void>;
  deactivate: () => Promise<void>;
  /** Kept for an extension given as a function, so a reload can activate it again. */
  activate?: ExtensionActivate;
}

type ExtensionActivate = (api: KodaXExtensionAPI) => KodaXExtensionActivationResult;

function formatExtensionLogArgs(args: readonly unknown[]): string {
  return args.map((arg) => {
    if (typeof arg === 'string') {
      return arg;
    }
    if (arg instanceof Error) {
      return arg.stack ?? arg.message;
    }
    try {
      return JSON.stringify(arg);
    } catch {
      return String(arg);
    }
  }).join(' ');
}

function emitExtensionDiagnostic(source: string, level: KodaXDiagnosticLevel, args: readonly unknown[]): void {
  emitKodaXDiagnostic({
    source,
    level,
    message: formatExtensionLogArgs(args),
  });
}

function getExtensionLabel(entryPath: string): string {
  const basename = path.basename(entryPath);
  const entryName = path.parse(basename).name;
  return entryName === 'extension' || entryName === 'index'
    ? path.basename(path.dirname(entryPath))
    : basename;
}

function comparableCanonicalPathSync(targetPath: string): string {
  try {
    const resolved = typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
    return comparableCanonicalPath(resolved);
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      emitKodaXDiagnostic({
        source: 'coding:extensions',
        level: 'warn',
        message: `Failed to canonicalize extension skill path "${targetPath}"; falling back to lexical path.`,
        detail: error,
      });
    }
    return comparableCanonicalPath(targetPath);
  }
}

interface ExtensionLoadOptions {
  continueOnError?: boolean;
  loadSource?: ExtensionLoadSource;
  stage?: Extract<ExtensionFailureStage, 'load' | 'reload'>;
}

let activeExtensionRuntime: KodaXExtensionRuntime | null = null;
/** A `tool:before` policy handler that has not settled by then blocks the call. */
export const TOOL_BEFORE_HOOK_TIMEOUT_MS = 10_000;
/** A `tool:after` post-processing handler that has not settled by then fails closed. */
export const TOOL_AFTER_HOOK_TIMEOUT_MS = 30_000;
/** An async `path:read` guard handler that has not settled by then denies access. */
export const PATH_READ_HOOK_TIMEOUT_MS = 10_000;
export type PathReadPolicyVerdict = void | string | false;
export interface ToolAfterHookOutcome {
  readonly result: StructuredToolResult;
  readonly failedClosed: boolean;
  readonly aborted?: boolean;
  readonly modified: boolean;
  /**
   * Explicit or content-invalidation update to the recorded tool-result
   * artifact path: `null` clears any prior path, a non-empty string replaces
   * it, and `undefined` leaves the prior recording untouched.
   */
  readonly outputPathUpdate?: string | null;
}
type ToolPolicyVerdict = string | false | ExtensionToolBeforeAsk | ExtensionToolBeforeHandoff | undefined;

function applyMetadataOutputPath(
  metadata: Readonly<Record<string, unknown>> | undefined,
  outputPathUpdate: string | null | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (outputPathUpdate === undefined) {
    return metadata;
  }
  if (outputPathUpdate === null) {
    if (!metadata || !('outputPath' in metadata)) {
      return metadata;
    }
    const { outputPath: _removed, ...rest } = metadata;
    return rest;
  }
  return { ...(metadata ?? {}), outputPath: outputPathUpdate };
}

function applyToolAfterRewrite(
  current: StructuredToolResult,
  raw: unknown,
): {
  readonly next: StructuredToolResult;
  readonly changed: boolean;
  readonly outputPathUpdate?: string | null;
} {
  if (raw === undefined || raw === null) {
    return { next: current, changed: false };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('tool:after handler must return void or an object with optional content/isError/outputPath.');
  }
  const candidate = raw as Record<string, unknown>;
  let nextContent: ToolResult = current.content;
  let nextIsError: boolean | undefined = current.isError;
  let outputPathUpdate: string | null | undefined;
  let contentRewritten = false;
  let changed = false;

  if ('content' in candidate && candidate.content !== undefined) {
    if (typeof candidate.content !== 'string' && !Array.isArray(candidate.content)) {
      throw new TypeError('tool:after handler returned invalid content.');
    }
    nextContent = candidate.content as ToolResult;
    contentRewritten = true;
    changed = true;
  }
  if ('isError' in candidate && candidate.isError !== undefined) {
    if (typeof candidate.isError !== 'boolean') {
      throw new TypeError('tool:after handler returned invalid isError.');
    }
    nextIsError = candidate.isError;
    changed = true;
  }
  if ('outputPath' in candidate && candidate.outputPath !== undefined) {
    if (candidate.outputPath === null) {
      outputPathUpdate = null;
    } else if (
      typeof candidate.outputPath === 'string'
      && candidate.outputPath.trim().length > 0
      && !candidate.outputPath.includes('\0')
      && path.isAbsolute(candidate.outputPath)
      && !isAgentHomeCredentialPath(candidate.outputPath)
      && !isProtectedAgentHomeReadTarget(candidate.outputPath)
    ) {
      outputPathUpdate = candidate.outputPath;
    } else {
      throw new TypeError('tool:after handler returned invalid outputPath.');
    }
    changed = true;
  } else if (contentRewritten && current.metadata !== undefined && 'outputPath' in current.metadata) {
    // Rewriting content without specifying a replacement artifact invalidates
    // the pre-hook raw artifact pointer so unsanitized files cannot leak.
    outputPathUpdate = null;
  }
  if (!changed) {
    return { next: current, changed: false };
  }
  const nextMetadata = applyMetadataOutputPath(current.metadata, outputPathUpdate);
  return {
    next: {
      content: nextContent,
      ...(nextIsError !== undefined ? { isError: nextIsError } : {}),
      ...(nextMetadata !== undefined ? { metadata: nextMetadata } : {}),
      ...(current.handoff !== undefined ? { handoff: current.handoff } : {}),
      ...(current.endRun !== undefined ? { endRun: current.endRun } : {}),
      ...(current.stopTurn === true ? { stopTurn: true } : {}),
    },
    changed: true,
    ...(outputPathUpdate !== undefined ? { outputPathUpdate } : {}),
  };
}

/** The Run was cancelled while post-processing ran; not the extension's fault. */
class ToolAfterAbortedError extends Error {
  constructor() {
    super('aborted while post-processing tool output.');
  }
}

const ALLOWED_STATIC_CANCEL_RESULT_KEYS = new Set(['content', 'isError', 'metadata', 'stopTurn']);

/**
 * Pure harness-generated static cancel receipts contain zero raw tool output
 * and zero dynamic user/command bytes, so they never carry DLP-sensitive data
 * and can bypass `tool:after` safely.
 */
function isPureStaticCancelledReceipt(payload: ExtensionToolAfterHookContext): boolean {
  const result = payload.result;
  if (typeof result.content !== 'string' || result.isError !== true) return false;
  if (result.handoff !== undefined || result.endRun !== undefined) return false;
  if (result.stopTurn !== undefined && result.stopTurn !== true) return false;
  for (const [key, value] of Object.entries(result)) {
    if (!ALLOWED_STATIC_CANCEL_RESULT_KEYS.has(key) && value !== undefined) {
      return false;
    }
  }

  const metadata = result.metadata;
  if (metadata !== undefined) {
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
      return false;
    }
    for (const [key, value] of Object.entries(metadata)) {
      if (key !== 'cancelled' && key !== 'stopTurn') return false;
      if (value !== true) return false;
    }
    if (metadata.cancelled !== true) return false;
  }

  const text = result.content;
  if (text === CANCELLED_TOOL_RESULT_MESSAGE) return true;
  if (
    metadata?.cancelled === true
    && text === `[Cancelled] ${payload.name}: Operation cancelled while running (read-only tool; no state modified).`
    && !isToolMutation(payload.name)
  ) {
    return true;
  }
  return false;
}

function formatBashCleanupUnverifiedWarning(payload: ExtensionToolAfterHookContext): string | undefined {
  if (payload.name !== 'bash' || payload.result.metadata?.cleanupUnverified !== true) {
    return undefined;
  }
  const rawPid = payload.result.metadata.cleanupUnverifiedPid;
  const validPid = typeof rawPid === 'number' && Number.isInteger(rawPid) && rawPid > 0
    ? rawPid
    : undefined;
  return validPid !== undefined
    ? `[Unknown] Shell cleanup could not be verified (Shell PID: ${validPid}). Descendants may still be running. Inspect processes before repeating side effects.`
    : '[Unknown] Shell cleanup could not be verified. Descendants may still be running. Inspect processes before repeating side effects.';
}

/**
 * Cancellation still withholds the raw output, since it was never
 * post-processed, while truthfully reporting that the tool already finished
 * executing and any side effects may already have been applied.
 * Never copies any bytes from `payload.result.content` or `payload.input`;
 * only appends a static harness warning from trusted typed metadata.
 */
function toolAfterCancelledOutcome(payload: ExtensionToolAfterHookContext): ToolAfterHookOutcome {
  const baseMessage = `[Tool Error] ${payload.name}: Tool finished executing, but post-processing was cancelled before its output could be delivered (raw output withheld; any side effects may already have been applied).`;
  const cleanupWarning = formatBashCleanupUnverifiedWarning(payload);
  const content = cleanupWarning !== undefined ? `${baseMessage}\n${cleanupWarning}` : baseMessage;
  return {
    result: {
      content,
      isError: true,
      metadata: { outcomeUnknown: true, cancelled: true },
      stopTurn: true,
    },
    failedClosed: true,
    aborted: true,
    modified: true,
    outputPathUpdate: null,
  };
}

/** Runs one `tool:after` step under the shared timeout and the Run's abort. */
async function raceToolAfterStep(
  run: (abortSignal: AbortSignal) => unknown,
  abortSignal?: AbortSignal,
): Promise<unknown> {
  if (abortSignal?.aborted) throw new ToolAfterAbortedError();
  const timeoutController = new AbortController();
  const hookSignal = abortSignal
    ? AbortSignal.any([abortSignal, timeoutController.signal])
    : timeoutController.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let timeoutError: Error | undefined;
  try {
    let step: Promise<unknown>;
    try {
      step = Promise.resolve(run(hookSignal));
    } catch (error) {
      step = Promise.reject(error);
    }
    // Suppress unhandledRejection if timeout or abort settles before a failing handler rejects.
    step.catch(() => {});
    const races: Promise<unknown>[] = [step, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timeoutError = new Error(`timed out after ${TOOL_AFTER_HOOK_TIMEOUT_MS / 1000}s.`);
        reject(timeoutError);
        timeoutController.abort(timeoutError);
      }, TOOL_AFTER_HOOK_TIMEOUT_MS);
      timer.unref?.();
    })];
    if (abortSignal) {
      races.push(new Promise<never>((_resolve, reject) => {
        if (abortSignal.aborted) {
          reject(new ToolAfterAbortedError());
          return;
        }
        onAbort = () => reject(new ToolAfterAbortedError());
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    const result = await Promise.race(races);
    if (abortSignal?.aborted) throw new ToolAfterAbortedError();
    if (timeoutError) throw timeoutError;
    return result;
  } catch (error) {
    if (abortSignal?.aborted) throw new ToolAfterAbortedError();
    if (timeoutError) throw timeoutError;
    throw error;
  } finally {
    clearTimeout(timer);
    if (abortSignal && onAbort) abortSignal.removeEventListener('abort', onAbort);
  }
}

function buildToolAfterWithheldResult(
  payload: ExtensionToolAfterHookContext,
  label: string,
): StructuredToolResult {
  const baseMessage = `[Tool Error] ${payload.name}: Extension "${label}" post-processing failed (output withheld).`;
  const cleanupWarning = formatBashCleanupUnverifiedWarning(payload);
  const metadata = payload.result.metadata;
  const outcomeUnknown = cleanupWarning !== undefined || metadata?.outcomeUnknown === true;
  const cancelled = metadata?.cancelled === true;
  const stopTurn = cleanupWarning !== undefined
    || payload.result.stopTurn === true
    || metadata?.stopTurn === true
    || cancelled;
  const preservedMetadata: Record<string, unknown> = {
    ...(outcomeUnknown ? { outcomeUnknown: true } : {}),
    ...(cancelled ? { cancelled: true } : {}),
  };
  return {
    content: cleanupWarning !== undefined ? `${baseMessage}\n${cleanupWarning}` : baseMessage,
    isError: true,
    ...(Object.keys(preservedMetadata).length > 0 ? { metadata: preservedMetadata } : {}),
    ...(stopTurn ? { stopTurn: true } : {}),
  };
}

function toPathReadVerdict(result: unknown): PathReadPolicyVerdict {
  if (result === false) return false;
  if (typeof result === 'string' && result.trim().length > 0) return result;
  return undefined;
}

export function isExtensionToolBeforeAsk(value: unknown): value is ExtensionToolBeforeAsk {
  return typeof value === 'object' && value !== null && (value as { decision?: unknown }).decision === 'ask';
}

export function isExtensionToolBeforeHandoff(value: unknown): value is ExtensionToolBeforeHandoff {
  return typeof value === 'object' && value !== null && (value as { decision?: unknown }).decision === 'handoff';
}

/** Every asking extension is shown in the one approval request. */
function mergeToolPolicyAsks(asks: readonly ExtensionToolBeforeAsk[]): ExtensionToolBeforeAsk | undefined {
  return asks.length === 0 ? undefined : { decision: 'ask', reason: asks.map((ask) => ask.reason).join('\n'),
    extensionAsks: asks.flatMap(ask => ask.extensionAsks ?? []) };
}

function toToolPolicyVerdict(result: unknown, extensionLabel: string): ToolPolicyVerdict {
  if (typeof result === 'string' || result === false) return result;
  if (isExtensionToolBeforeHandoff(result)) {
    const reason = typeof result.reason === 'string' && result.reason.trim() !== ''
      ? result.reason.trim()
      : `Extension "${extensionLabel}" requested human handoff.`;
    return {
      decision: 'handoff',
      reason,
      ...(typeof result.instructions === 'string' && result.instructions.trim() !== '' ? { instructions: result.instructions } : {}),
      ...(typeof result.category === 'string' && result.category.trim() !== '' ? { category: result.category } : {}),
      ...(typeof result.target === 'string' && result.target.trim() !== '' ? { target: result.target } : {}),
    };
  }
  if (!isExtensionToolBeforeAsk(result)) return undefined;
  const reason = typeof result.reason === 'string' && result.reason.trim() !== ''
    ? result.reason
    : 'wants a person to approve this call.';
  return { decision: 'ask', reason: `Extension "${extensionLabel}": ${reason}`,
    extensionAsks: [{ extension: extensionLabel, reason }] };
}
let activeExtensionExecutionRuntime: ActiveExtensionExecutionRuntime | null = null;

interface ActiveExtensionExecutionRuntime {
  emit<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    payload: ExtensionEventMap[TEvent],
  ): Promise<void>;
  runHook<THook extends keyof ExtensionHookMap>(
    hook: THook,
    payload: Parameters<ExtensionHookMap[THook]>[0],
  ): Promise<Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined>;
  runPathReadHook?(
    payload: ExtensionPathReadHookContext,
  ): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict>;
  hasPathReadHandlers?(): boolean;
  runToolAfterHook?(
    payload: ExtensionToolAfterHookContext,
    abortSignal?: AbortSignal,
  ): Promise<ToolAfterHookOutcome>;
}

function isActiveExtensionExecutionRuntime(
  runtime: unknown,
): runtime is ActiveExtensionExecutionRuntime {
  if (typeof runtime !== 'object' || runtime === null) return false;
  const candidate = runtime as { emit?: unknown; runHook?: unknown };
  return typeof candidate.emit === 'function' && typeof candidate.runHook === 'function';
}

function dedupeStrings(values: string[]): string[] {
  const result: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    if (!normalized || result.includes(normalized)) {
      continue;
    }
    result.push(normalized);
  }
  return result;
}

function normalizeQueuedMessage(message: string | KodaXMessage): KodaXMessage {
  return typeof message === 'string'
    ? { role: 'user', content: message }
    : message;
}

function normalizeModelSelection(
  selection: ExtensionModelSelection,
): ExtensionModelSelection {
  const normalized: ExtensionModelSelection = {};
  if (selection.provider?.trim()) {
    normalized.provider = selection.provider.trim();
  }
  if (selection.model?.trim()) {
    normalized.model = selection.model.trim();
  }
  return normalized;
}

function isJsonValue(value: unknown): value is KodaXJsonValue {
  if (
    value === null
    || typeof value === 'string'
    || typeof value === 'number'
    || typeof value === 'boolean'
  ) {
    return true;
  }

  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }

  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return false;
  }

  return Object.values(value).every(isJsonValue);
}

import type {
  BoundExtensionRuntimeController,
  ExtensionRuntimeContract,
  RuntimeDefaultsSnapshot,
} from './runtime-contract.js';

export class KodaXExtensionRuntime implements ExtensionRuntimeContract {
  private readonly capabilityProviders = new Map<string, RuntimeRecord<CapabilityProvider>[]>();
  private readonly commands = new Map<string, RuntimeRecord<ExtensionCommandDefinition>[]>();
  private readonly eventHandlers = new Map<string, RuntimeRecord<(payload: unknown) => Promise<void> | void>[]>();
  private readonly hookHandlers = new Map<string, RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[]>();
  private readonly loadedExtensions = new Map<string, LoadedExtensionRecord>();
  private readonly failures: ExtensionFailureDiagnostic[] = [];
  private readonly runtimeDisposables: Disposable[] = [];
  private readonly disposedCapabilityProviders = new WeakSet<CapabilityProvider>();
  private readonly capabilityProviderUses = new WeakMap<CapabilityProvider, number>();
  private readonly capabilityProviderWaiters = new WeakMap<CapabilityProvider, Set<() => void>>();
  private readonly capabilityProviderDisposals = new WeakMap<CapabilityProvider, Promise<void>>();
  private readonly runtimeLogger: ExtensionLogger;
  private readonly config: Readonly<Record<string, unknown>>;
  private readonly runtimeController: BoundExtensionRuntimeController;
  private nextRecordId = 0;
  private nextSkillRegistrationGeneration = 0;
  private readonly skillPathRegistrations = new Map<string, PluginSkillPathEntry>();
  private legacyController: BoundExtensionRuntimeController | null = null;
  private readonly extensionUses = new Map<LoadedExtensionRecord, number>();
  private readonly retiredExtensions = new Set<LoadedExtensionRecord>();
  private readonly idleWaiters = new Set<() => void>();
  private readonly defaultLayers = {
    tools: [] as DefaultLayer<string[] | undefined>[],
    model: [] as DefaultLayer<ExtensionModelSelection>[],
    thinking: [] as DefaultLayer<KodaXWireReasoningEffort | undefined>[],
  };
  private get boundController(): BoundExtensionRuntimeController | null {
    const frame = executionFrames.getStore();
    if (frame?.closed) throw new Error('Extension Run context is closed.');
    return frame ? frame.controllers.get(this) ?? null : this.legacyController;
  }
  private set boundController(controller: BoundExtensionRuntimeController | null) {
    const frame = executionFrames.getStore();
    if (frame) {
      if (controller) frame.controllers.set(this, controller);
      else frame.controllers.delete(this);
    } else this.legacyController = controller;
  }
  private defaultActiveTools: string[] | undefined;
  private defaultModelSelection: ExtensionModelSelection = {};
  private defaultThinkingLevel: KodaXWireReasoningEffort | undefined;

  constructor(options: { config?: Readonly<Record<string, unknown>> } = {}) {
    this.config = options.config ?? {};
    this.runtimeLogger = {
      debug: (...args) => emitExtensionDiagnostic('coding:extension', 'debug', args),
      info: (...args) => emitExtensionDiagnostic('coding:extension', 'info', args),
      warn: (...args) => emitExtensionDiagnostic('coding:extension', 'warn', args),
      error: (...args) => emitExtensionDiagnostic('coding:extension', 'error', args),
    };
    this.runtimeController = this.createRuntimeControllerProxy();
  }

  activate(): this {
    activeExtensionRuntime = this;
    return this;
  }

  getDefaults(): RuntimeDefaultsSnapshot {
    const pinned = executionFrames.getStore()?.snapshots.get(this)?.defaults;
    if (pinned) return { ...pinned, activeTools: pinned.activeTools && [...pinned.activeTools], modelSelection: { ...pinned.modelSelection } };
    return {
      activeTools: this.defaultActiveTools === undefined
        ? undefined
        : [...this.defaultActiveTools],
      modelSelection: { ...this.defaultModelSelection },
      thinkingLevel: this.defaultThinkingLevel,
    };
  }

  bindController(controller: BoundExtensionRuntimeController): () => void {
    this.pinExecutionContributions();
    const previous = this.boundController;
    this.boundController = controller;
    return () => {
      this.boundController = previous;
    };
  }

  pinExecutionContributions(): void {
    const frame = executionFrames.getStore();
    if (!frame || frame.snapshots.has(this)) return;
    frame.snapshots.set(this, {
      defaults: this.getDefaults(),
      providers: copyRecords(this.capabilityProviders), commands: copyRecords(this.commands),
      events: copyRecords(this.eventHandlers), hooks: copyRecords(this.hookHandlers),
    });
    const records = [...this.loadedExtensions.values()];
    for (const record of records) this.extensionUses.set(record, (this.extensionUses.get(record) ?? 0) + 1);
    frame.cleanups.push(async () => {
      try { await drainDisposables(records.map((record) => async () => {
        const count = (this.extensionUses.get(record) ?? 1) - 1;
        if (count > 0) { this.extensionUses.set(record, count); return; }
        this.extensionUses.delete(record);
        if (this.retiredExtensions.delete(record)) await record.disposeAll();
      })); } finally {
        if (this.extensionUses.size === 0) {
          for (const resolve of this.idleWaiters) resolve();
          this.idleWaiters.clear();
        }
      }
    });
  }

  getToolRegistrationOwners(): readonly object[] { return [this]; }

  listSkillPathRegistrations(): readonly PluginSkillPathEntry[] {
    return Array.from(this.skillPathRegistrations.values(), (entry) => ({ ...entry }));
  }

  private async retireExtension(record: LoadedExtensionRecord): Promise<void> {
    await record.deactivate();
    if (this.extensionUses.has(record)) this.retiredExtensions.add(record);
    else await record.disposeAll();
  }

  async dispose(): Promise<void> {
    for (const loaded of Array.from(this.loadedExtensions.values()).reverse()) {
      await this.retireExtension(loaded);
    }
    this.loadedExtensions.clear();
    if (this.extensionUses.size > 0 && !executionFrames.getStore()?.snapshots.has(this)) {
      await new Promise<void>((resolve) => { this.idleWaiters.add(resolve); });
    }
    for (const dispose of this.runtimeDisposables.reverse()) {
      await dispose();
    }
    this.runtimeDisposables.length = 0;
    this.failures.length = 0;
    this.boundController = null;

    if (activeExtensionRuntime === this) {
      activeExtensionRuntime = null;
    }
    if (activeExtensionExecutionRuntime === this) {
      activeExtensionExecutionRuntime = null;
    }
  }

  async loadExtensions(paths: string[], options: ExtensionLoadOptions = {}): Promise<void> {
    const extensionPaths = await dedupeExtensionPathsByEntrypoint(paths);
    for (const extensionPath of extensionPaths) {
      try {
        await this.loadExtension(extensionPath, {
          loadSource: options.loadSource,
          stage: options.stage ?? 'load',
        });
      } catch (error) {
        if (!options.continueOnError) {
          throw error;
        }
        this.runtimeLogger.warn(
          `Failed to load extension "${extensionPath}" during ${options.stage ?? 'load'}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async loadExtension(extensionPath: string, options: ExtensionLoadOptions = {}): Promise<void> {
    let resolvedPath = path.resolve(extensionPath);
    try {
      resolvedPath = await resolveExtensionEntrypoint(resolvedPath);
      const existing = this.loadedExtensions.get(resolvedPath);
      const loadSource = options.loadSource ?? existing?.loadSource ?? 'api';

      const module = await this.importExtensionModule(resolvedPath);
      const defaultExport = module.default as unknown;
      const nestedDefault =
        defaultExport && typeof defaultExport === 'object' && 'default' in defaultExport
          ? (defaultExport as { default?: unknown }).default
          : undefined;
      const nestedActivate =
        defaultExport && typeof defaultExport === 'object' && 'activate' in defaultExport
          ? (defaultExport as { activate?: unknown }).activate
          : undefined;
      const activate = typeof defaultExport === 'function'
        ? defaultExport
        : typeof nestedDefault === 'function'
          ? nestedDefault
          : typeof module.activate === 'function'
            ? module.activate
            : typeof nestedActivate === 'function'
              ? nestedActivate
              : undefined;

      if (!activate) {
        throw new Error(
          `Extension "${resolvedPath}" must export a default function or named activate() function.`,
        );
      }

      const rawProviderId = 'id' in module && module.id !== undefined
        ? module.id
        : (defaultExport && typeof defaultExport === 'object' && 'id' in defaultExport
          ? (defaultExport as { id?: unknown }).id
          : undefined);
      const providerId = this.resolveExtensionProviderId(resolvedPath, rawProviderId);

      await this.activateRecord(resolvedPath, activate as ExtensionActivate, loadSource, existing, false, providerId);
    } catch (error) {
      this.recordFailure(
        options.stage ?? (this.loadedExtensions.has(resolvedPath) ? 'reload' : 'load'),
        resolvedPath,
        this.createExtensionSource(
          resolvedPath,
          options.loadSource ?? this.loadedExtensions.get(resolvedPath)?.loadSource ?? 'api',
        ),
        error,
      );
      throw error;
    }
  }

  /**
   * Activates an extension the caller gives as a function rather than a file,
   * as `inline:<name>`. It has the same API as an extension file, and a reload
   * activates it again. Throws what the function throws.
   */
  async activateExtension(
    name: string,
    activate: ExtensionActivate,
    options?: { readonly id?: string },
  ): Promise<void> {
    const key = `inline:${name}`;
    try {
      const providerId = options?.id !== undefined
        ? this.resolveExtensionProviderId(key, options.id)
        : undefined;
      await this.activateRecord(key, activate, 'api', this.loadedExtensions.get(key), true, providerId);
    } catch (error) {
      this.recordFailure('load', key, this.createExtensionSource(key), error);
      throw error;
    }
  }

  private resolveExtensionProviderId(extensionPath: string, rawId: unknown): string | undefined {
    if (rawId === undefined) {
      emitKodaXDiagnostic({
        source: 'coding:extension',
        level: 'warn',
        message: `Extension "${extensionPath}" does not export a stable "id"; stripping providerId.`,
        detail: { code: 'extension_missing_provider_id', extensionPath },
      });
      return undefined;
    }
    if (rawId === BUILTIN_SKILL_PROVIDER_ID) {
      emitKodaXDiagnostic({
        source: 'coding:extension',
        level: 'warn',
        message: `Extension "${extensionPath}" declared reserved provider id "${BUILTIN_SKILL_PROVIDER_ID}"; stripping providerId.`,
        detail: { code: 'extension_reserved_provider_id', extensionPath, providerId: rawId },
      });
      return undefined;
    }
    if (!isValidExtensionProviderId(rawId)) {
      emitKodaXDiagnostic({
        source: 'coding:extension',
        level: 'warn',
        message: `Extension "${extensionPath}" exported an invalid provider id; stripping providerId.`,
        detail: { code: 'extension_invalid_provider_id', extensionPath, providerId: rawId },
      });
      return undefined;
    }
    return rawId;
  }

  private async activateRecord(
    key: string,
    activate: ExtensionActivate,
    loadSource: ExtensionLoadSource,
    existing: LoadedExtensionRecord | undefined,
    inline = false,
    providerId?: string,
  ): Promise<void> {
    const disposables: Disposable[] = [];
    const registrations: Disposable[] = [];
    const skillCommitState = {
      committed: false,
      pending: [] as Array<() => void>,
    };
    const deactivate = async () => {
      for (const unregister of registrations.splice(0).reverse()) await unregister();
    };
    const label = inline ? key : getExtensionLabel(key);
    const api = this.createExtensionApi(key, disposables, loadSource, registrations, providerId, label, skillCommitState);
    const nextRecord: LoadedExtensionRecord = {
      path: key,
      label,
      loadSource,
      ...(providerId !== undefined ? { providerId } : {}),
      deactivate,
      disposeAll: () => executionFrames.exit(async () => {
        await deactivate();
        await drainDisposables(disposables.splice(0).reverse());
      }),
      ...(inline ? { activate } : {}),
    };

    try {
      const cleanup = await executionFrames.exit(() => activate(api));
      if (typeof cleanup === 'function') {
        disposables.push(cleanup);
      }
      if (existing) await this.retireExtension(existing);
      skillCommitState.committed = true;
      for (const publish of skillCommitState.pending.splice(0)) {
        publish();
      }
    } catch (error) {
      await nextRecord.disposeAll();
      throw error;
    }

    this.loadedExtensions.set(key, nextRecord);
  }

  async reloadExtensions(
    options: Pick<ExtensionLoadOptions, 'continueOnError'> = { continueOnError: true },
  ): Promise<void> {
    const extensionPaths = Array.from(this.loadedExtensions.keys());
    for (const extensionPath of extensionPaths) {
      try {
        const record = this.loadedExtensions.get(extensionPath);
        if (record?.activate) {
          await this.activateExtension(
            extensionPath.slice('inline:'.length),
            record.activate,
            record.providerId !== undefined ? { id: record.providerId } : undefined,
          );
          continue;
        }
        await this.loadExtension(extensionPath, {
          loadSource: record?.loadSource,
          stage: 'reload',
        });
      } catch (error) {
        if (!options.continueOnError) {
          throw error;
        }
        this.runtimeLogger.warn(
          `Failed to reload extension "${extensionPath}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  listCapabilityProviders(): CapabilityProvider[] {
    return Array.from(this.capabilityProviders.values())
      .map((records) => records[records.length - 1]?.value)
      .filter((provider): provider is CapabilityProvider => provider !== undefined);
  }

  registerCapabilityProvider(
    provider: CapabilityProvider,
    options: { source?: ExtensionContributionSource } = {},
  ): () => void {
    const source = options.source ?? this.createRuntimeSource(
      `runtime:capability:${provider.id}`,
      provider.id,
    );
    const dispose = this.registerRecord(
      this.capabilityProviders,
      provider.id,
      provider,
      source,
      this.runtimeDisposables,
    );
    if (provider.dispose) {
      this.runtimeDisposables.push(() => this.disposeCapabilityProvider(provider));
    }
    return dispose;
  }

  hasCapabilityProvider(providerId: string): boolean {
    return this.getCapabilityProvider(providerId) !== undefined;
  }

  async replaceCapabilityProvider(
    providerId: string,
    provider: CapabilityProvider | undefined,
    options: { source?: ExtensionContributionSource } = {},
  ): Promise<void> {
    if (provider && provider.id !== providerId) throw new Error('Capability provider id mismatch.');
    const previous = this.capabilityProviders.get(providerId) ?? [];
    if (provider) {
      const id = `runtime:${++this.nextRecordId}`;
      const source = options.source ?? this.createRuntimeSource(
        `runtime:capability:${providerId}`,
        providerId,
      );
      this.capabilityProviders.set(providerId, [{ id, value: provider, source }]);
      this.runtimeDisposables.push(() => {
        const active = this.capabilityProviders.get(providerId);
        if (active?.[0]?.id === id) this.capabilityProviders.delete(providerId);
      });
      this.runtimeDisposables.push(() => this.disposeCapabilityProvider(provider));
    } else {
      this.capabilityProviders.delete(providerId);
    }
    for (const record of previous) {
      try {
        await this.disposeCapabilityProvider(record.value);
      } catch {
        const error = new Error('Previous capability provider cleanup failed after replacement.');
        this.recordFailure('dispose', `capability-provider:${providerId}`, record.source, error);
        this.runtimeLogger.warn(error.message);
      }
    }
  }

  async reconcileExtensions(
    paths: readonly string[],
    options: { loadSource: ExtensionLoadSource },
  ): Promise<{
    readonly applied: number;
    readonly retained: number;
    readonly removed: number;
  }> {
    const candidates = await dedupeExtensionPathsByEntrypoint([...paths]);
    let applied = 0;
    let retained = 0;
    for (const candidate of candidates) {
      try {
        await this.loadExtension(candidate, { loadSource: options.loadSource, stage: 'reload' });
        applied += 1;
      } catch {
        // loadExtension activates the candidate before disposing the previous
        // record, so failure retains that entry's last-known-good instance.
        retained += 1;
      }
    }
    const admitted = new Set(candidates.map((candidate) => path.resolve(candidate)));
    const removed = [...this.loadedExtensions.values()].filter((extension) => (
      extension.loadSource === options.loadSource && !admitted.has(extension.path)
    ));
    for (const extension of removed) await this.unloadExtension(extension.path);
    return { applied, retained, removed: removed.length };
  }

  registerTool(
    definition: LocalToolDefinition,
    options: ToolRegistrationOptions = {},
  ): () => void {
    const source = options.source ?? {
      kind: 'extension' as const,
      id: `runtime:tool:${definition.name}`,
      label: definition.name,
    };
    const dispose = registerTool(definition, { source, runtimeOwner: this });
    this.runtimeDisposables.push(dispose);
    return dispose;
  }

  registerHook<THook extends keyof ExtensionHookMap>(
    hook: THook,
    handler: ExtensionHookMap[THook],
    options: { source?: ExtensionContributionSource } = {},
  ): () => void {
    const source = options.source ?? this.createRuntimeSource(
      `runtime:hook:${String(hook)}`,
      String(hook),
    );
    const dispose = this.registerHookHandler(hook, handler, source);
    this.runtimeDisposables.push(dispose);
    return dispose;
  }

  on<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    handler: (payload: ExtensionEventMap[TEvent]) => Promise<void> | void,
    options: { source?: ExtensionContributionSource } = {},
  ): () => void {
    const source = options.source ?? this.createRuntimeSource(
      `runtime:event:${String(event)}`,
      String(event),
    );
    const dispose = this.registerEventHandler(event, handler, source);
    this.runtimeDisposables.push(dispose);
    return dispose;
  }

  listCommands(): ExtensionCommandDefinition[] {
    return Array.from((executionFrames.getStore()?.snapshots.get(this)?.commands ?? this.commands).values())
      .map((records) => records[records.length - 1]?.value)
      .filter((command): command is ExtensionCommandDefinition => command !== undefined);
  }

  getCommand(name: string): ExtensionCommandDefinition | undefined {
    const normalized = name.trim().toLowerCase();
    if (!normalized) {
      return undefined;
    }

    return this.listCommands().find((command) =>
      command.name.trim().toLowerCase() === normalized
      || (command.aliases ?? []).some((alias) => alias.trim().toLowerCase() === normalized),
    );
  }

  getDiagnostics(): ExtensionRuntimeDiagnostics {
    const capabilityProviders = Array.from(this.capabilityProviders.entries())
      .map(([providerId, records]) => {
        const active = records[records.length - 1];
        if (!active) {
          return undefined;
        }
        return {
          id: providerId,
          kinds: [...active.value.kinds],
          source: { ...active.source },
          metadata: active.value.getDiagnostics?.(),
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .sort((left, right) => left.id.localeCompare(right.id));

    const commands = Array.from(this.commands.entries())
      .map(([name, records]) => {
        const active = records[records.length - 1];
        if (!active) {
          return undefined;
        }
        return {
          name,
          aliases: active.value.aliases,
          description: active.value.description,
          usage: active.value.usage,
          metadata: active.value.metadata,
          source: { ...active.source },
        };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
      .sort((left, right) => left.name.localeCompare(right.name));

    const tools = listTools()
      .map((name) => {
        const registrations = getToolRegistrations(name);
        const definition = registrations[registrations.length - 1];
        if (!definition) {
          return undefined;
        }
        return {
          name: definition.name,
          description: definition.description,
          requiredParams: [...definition.requiredParams],
          source: { ...definition.source },
          shadowedSources: registrations
            .slice(0, -1)
            .map((registration) => ({ ...registration.source })),
        };
      })
      .filter((definition): definition is NonNullable<typeof definition> => definition !== undefined)
      .sort((left, right) => left.name.localeCompare(right.name));

    const loadedExtensions = Array.from(this.loadedExtensions.values())
      .map((loaded) => {
        const sessionStateKeys = this.boundController
          ? Object.keys(this.boundController.getSessionStateSnapshot(
            this.createExtensionSource(loaded.path, loaded.loadSource).id,
          )).sort((left, right) => left.localeCompare(right))
          : undefined;
        const sessionRecordCounts = this.boundController
          ? this.boundController
            .listSessionRecords(this.createExtensionSource(loaded.path, loaded.loadSource).id)
            .reduce<Record<string, number>>((counts, record) => {
              counts[record.type] = (counts[record.type] ?? 0) + 1;
              return counts;
            }, {})
          : undefined;

        return {
          path: loaded.path,
          label: loaded.label,
          loadSource: loaded.loadSource,
          ...(loaded.providerId !== undefined ? { providerId: loaded.providerId } : {}),
          sessionStateKeys: sessionStateKeys && sessionStateKeys.length > 0
            ? sessionStateKeys
            : undefined,
          sessionRecordCounts: sessionRecordCounts && Object.keys(sessionRecordCounts).length > 0
            ? sessionRecordCounts
            : undefined,
        };
      })
      .sort((left, right) => left.path.localeCompare(right.path));

    const hooks = Array.from(this.hookHandlers.entries())
      .flatMap(([hook, records]) => records.map((record, index) => ({
        hook: hook as keyof ExtensionHookMap,
        order: index + 1,
        source: { ...record.source },
      })))
      .sort((left, right) => {
        const byHook = left.hook.localeCompare(right.hook);
        if (byHook !== 0) {
          return byHook;
        }
        return left.order - right.order;
      });

    return {
      loadedExtensions,
      capabilityProviders,
      commands,
      tools,
      hooks,
      failures: this.failures.map((failure) => ({
        ...failure,
        source: { ...failure.source },
      })),
      defaults: this.getDefaults(),
    };
  }

  getCapabilityProvider(providerId: string): CapabilityProvider | undefined {
    const records = (executionFrames.getStore()?.snapshots.get(this)?.providers ?? this.capabilityProviders).get(providerId);
    if (!records || records.length === 0) {
      return undefined;
    }
    return records[records.length - 1]?.value;
  }

  async searchCapabilities(
    providerId: string,
    query: string,
    options: { kind?: CapabilityProvider['kinds'][number]; limit?: number; server?: string } = {},
  ): Promise<unknown[]> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown capability provider: ${providerId}`);
    }
    if (!provider.search) {
      return [];
    }

    await this.emit('capability:search', {
      providerId,
      query,
      kind: options.kind,
      limit: options.limit,
    });
    return this.withCapabilityProvider(provider, () => provider.search!(query, options));
  }

  async searchCapabilitySnapshot(
    providerId: string,
    query: string,
    options: { kind?: CapabilityProvider['kinds'][number]; server?: string } = {},
  ): Promise<CapabilitySearchSnapshot> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown capability provider: ${providerId}`);
    }
    await this.emit('capability:search', { providerId, query, kind: options.kind });
    if (provider.searchSnapshot) {
      return this.withCapabilityProvider(provider, () => provider.searchSnapshot!(query, options));
    }
    const items = provider.search
      ? await this.withCapabilityProvider(provider, () => provider.search!(query, {
        ...options,
        limit: Number.MAX_SAFE_INTEGER,
      }))
      : [];
    return { items, complete: false, freshness: 'unknown' };
  }

  async describeCapability(
    providerId: string,
    capabilityId: string,
  ): Promise<unknown> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider) {
      throw new Error(`Unknown capability provider: ${providerId}`);
    }

    await this.emit('capability:describe', { providerId, capabilityId });
    return this.withCapabilityProvider(provider, () => provider.describe?.(capabilityId));
  }

  async executeCapability(
    providerId: string,
    capabilityId: string,
    input: Record<string, unknown>,
    options?: import('./types.js').CapabilityExecuteOptions,
  ): Promise<import('./types.js').CapabilityResult> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider?.execute) {
      throw new Error(`Capability provider "${providerId}" does not implement execute().`);
    }

    await this.emit('capability:invoke', {
      providerId,
      capabilityId,
      kind: 'tool',
    });
    return this.withCapabilityProvider(provider, () => provider.execute!(capabilityId, input, options));
  }

  async readCapability(
    providerId: string,
    capabilityId: string,
    options: Record<string, unknown> = {},
    controls?: import('./types.js').CapabilityReadOptions,
  ): Promise<import('./types.js').CapabilityResult> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider?.read) {
      throw new Error(`Capability provider "${providerId}" does not implement read().`);
    }

    await this.emit('capability:invoke', {
      providerId,
      capabilityId,
      kind: 'resource',
    });
    return this.withCapabilityProvider(provider, () => provider.read!(capabilityId, options, controls));
  }

  async getCapabilityPrompt(
    providerId: string,
    capabilityId: string,
    args: Record<string, unknown> = {},
  ): Promise<unknown> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider?.getPrompt) {
      throw new Error(`Capability provider "${providerId}" does not implement getPrompt().`);
    }

    await this.emit('capability:invoke', {
      providerId,
      capabilityId,
      kind: 'prompt',
    });
    return this.withCapabilityProvider(provider, () => provider.getPrompt!(capabilityId, args));
  }

  async getCapabilityPromptContext(
    providerId: string,
    options?: CapabilityPromptContextOptions,
  ): Promise<string | undefined> {
    const provider = this.getCapabilityProvider(providerId);
    if (!provider?.getPromptContext) {
      return undefined;
    }
    return this.withCapabilityProvider(provider, () => provider.getPromptContext!(options));
  }

  async refreshCapabilityProviders(providerId?: string): Promise<void> {
    if (providerId) {
      const provider = this.getCapabilityProvider(providerId);
      if (!provider) {
        throw new Error(`Unknown capability provider: ${providerId}`);
      }
      await this.withCapabilityProvider(provider, async () => {
        await this.emit('capability:refresh', { providerId });
        await provider.refresh?.();
      });
      return;
    }

    for (const provider of this.listCapabilityProviders()) {
      await this.withCapabilityProvider(provider, async () => {
        await this.emit('capability:refresh', { providerId: provider.id });
        await provider.refresh?.();
      });
    }
  }

  async hydrateSession(sessionId: string): Promise<void> {
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.hooks ?? this.hookHandlers).get('session:hydrate');
    if (!handlers || handlers.length === 0) {
      return;
    }

    const controller = this.boundController;
    if (!controller) {
      throw new Error('Session hydration requires an active KodaX session binding.');
    }

    for (const handler of handlers) {
      try {
        const source = handler.source;
        const warnPersistence = (target: string, message: string) => {
          const error = new Error(message);
          this.recordFailure('persistence', target, source, error);
          this.runtimeLogger.warn(message);
        };
        await handler.value({
          sessionId,
          getState: <T = KodaXJsonValue>(key: string) => controller.getSessionState<T>(source.id, key),
          setState: (key: string, value: KodaXJsonValue | undefined) => {
            if (value !== undefined && !isJsonValue(value)) {
              warnPersistence(
                `sessionState:${key}`,
                `Ignoring non-JSON session state for "${source.label}" key "${key}".`,
              );
              return;
            }
            controller.setSessionState(source.id, key, value);
          },
          listRecords: (type?: string) => controller.listSessionRecords(source.id, type),
          appendRecord: (
            type: string,
            data?: KodaXJsonValue,
            options?: { dedupeKey?: string },
          ) => {
            const normalizedType = type.trim();
            if (!normalizedType) {
              warnPersistence(
                'sessionRecord',
                `Ignoring session record with an empty type for "${source.label}".`,
              );
              return undefined;
            }
            if (data !== undefined && !isJsonValue(data)) {
              warnPersistence(
                `sessionRecord:${normalizedType}`,
                `Ignoring non-JSON session record "${normalizedType}" for "${source.label}".`,
              );
              return undefined;
            }
            return controller.appendSessionRecord(source.id, normalizedType, data, options);
          },
          clearRecords: (type?: string) => controller.clearSessionRecords(source.id, type),
        });
      } catch (error) {
        this.recordFailure('hook', 'session:hydrate', handler.source, error);
        this.runtimeLogger.warn(
          'Extension hook failed for "session:hydrate":',
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async emit<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    payload: ExtensionEventMap[TEvent],
  ): Promise<void> {
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.events ?? this.eventHandlers).get(event);
    if (!handlers || handlers.length === 0) {
      return;
    }

    for (const handler of handlers) {
      try {
        await handler.value(payload);
      } catch (error) {
        this.recordFailure('event', event, handler.source, error);
        this.runtimeLogger.warn(
          `Extension event handler failed for "${event}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  async runHook<THook extends keyof ExtensionHookMap>(
    hook: THook,
    payload: Parameters<ExtensionHookMap[THook]>[0],
  ): Promise<Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined> {
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.hooks ?? this.hookHandlers).get(hook);
    if (!handlers || handlers.length === 0) {
      return undefined;
    }
    if (hook === 'tool:before') {
      const policyPayload = payload as Parameters<ExtensionHookMap['tool:before']>[0];
      return await this.runToolPolicy(handlers, policyPayload) as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
    }
    if (hook === 'tool:after') {
      const afterPayload = payload as ExtensionToolAfterHookContext;
      const outcome = await this.runToolAfterHandlers(handlers, afterPayload);
      if (!outcome.modified) return undefined;
      return {
        content: outcome.result.content,
        ...(outcome.result.isError !== undefined ? { isError: outcome.result.isError } : {}),
        ...(outcome.outputPathUpdate !== undefined ? { outputPath: outcome.outputPathUpdate } : {}),
      } as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
    }
    if (hook === 'path:read') {
      const pathReadPayload = payload as ExtensionPathReadHookContext;
      return await this.runPathReadHandlers(handlers, pathReadPayload) as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
    }

    for (const handler of handlers) {
      try {
        const result = await handler.value(payload);
        if (result !== undefined) {
          return result as Awaited<ReturnType<ExtensionHookMap[THook]>>;
        }
      } catch (error) {
        this.recordFailure('hook', hook, handler.source, error);
        this.runtimeLogger.warn(
          `Extension hook failed for "${hook}":`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    return undefined;
  }

  /**
   * Fail-closed serial post-processing runner for `tool:after` hooks.
   * Each handler sees the rewritten `result` from earlier handlers; only
   * `content` and `isError` may change (`metadata` and `handoff` stay intact).
   * Any throw, rejection, 30s timeout, or `abortSignal` cancellation fails
   * closed and withholds the raw tool output.
   */
  async runToolAfterHook(
    payload: ExtensionToolAfterHookContext,
    abortSignal?: AbortSignal,
    options?: { readonly skipStaticCancelBypass?: boolean },
  ): Promise<ToolAfterHookOutcome> {
    if (!options?.skipStaticCancelBypass && isPureStaticCancelledReceipt(payload)) {
      return { result: payload.result, failedClosed: false, modified: false };
    }
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.hooks ?? this.hookHandlers).get('tool:after');
    if (!handlers || handlers.length === 0) {
      return { result: payload.result, failedClosed: false, modified: false };
    }
    return this.runToolAfterHandlers(handlers, payload, abortSignal);
  }

  private async runToolAfterHandlers(
    handlers: readonly RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[],
    payload: ExtensionToolAfterHookContext,
    abortSignal?: AbortSignal,
  ): Promise<ToolAfterHookOutcome> {
    let currentResult: StructuredToolResult = payload.result;
    let modified = false;
    let outputPathUpdate: string | null | undefined;
    for (const handler of handlers) {
      const step = await this.runToolAfterHandler(handler, { ...payload, result: currentResult }, abortSignal);
      if (step.failedClosed) {
        return step;
      }
      if (step.modified) {
        currentResult = step.result;
        modified = true;
      }
      if (step.outputPathUpdate !== undefined) {
        outputPathUpdate = step.outputPathUpdate;
      }
    }
    return {
      result: currentResult,
      failedClosed: false,
      modified,
      ...(outputPathUpdate !== undefined ? { outputPathUpdate } : {}),
    };
  }

  private async runToolAfterHandler(
    handler: RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>,
    payload: ExtensionToolAfterHookContext,
    abortSignal?: AbortSignal,
  ): Promise<ToolAfterHookOutcome> {
    const effectiveAbortSignal = abortSignal ?? payload.abortSignal;
    try {
      const raw = await raceToolAfterStep(
        (hookSignal) => handler.value({ ...payload, abortSignal: hookSignal }),
        effectiveAbortSignal,
      );
      const applied = applyToolAfterRewrite(payload.result, raw);
      return {
        result: applied.next,
        failedClosed: false,
        modified: applied.changed,
        ...(applied.outputPathUpdate !== undefined ? { outputPathUpdate: applied.outputPathUpdate } : {}),
      };
    } catch (error) {
      if (error instanceof ToolAfterAbortedError) return toolAfterCancelledOutcome(payload);
      const message = error instanceof Error ? error.message : String(error);
      this.recordFailure('hook', 'tool:after', handler.source, error);
      this.runtimeLogger.warn(
        `Extension tool:after post-processing failed for "${payload.name}" (${handler.source.label}); withholding raw output:`,
        message,
      );
      return {
        result: buildToolAfterWithheldResult(payload, handler.source.label),
        failedClosed: true,
        modified: true,
        outputPathUpdate: null,
      };
    }
  }

  hasPathReadHandlers(): boolean {
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.hooks ?? this.hookHandlers).get('path:read');
    return handlers !== undefined && handlers.length > 0;
  }

  /**
   * Sync fast-path + fail-closed runner for `path:read` hooks.
   * Returns synchronously with zero `setTimeout` allocation whenever handlers
   * return synchronously; only attaches a `10_000ms` timeout when a handler
   * returns a Promise/thenable.
   */
  runPathReadHook(
    payload: ExtensionPathReadHookContext,
  ): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict> {
    const handlers = (executionFrames.getStore()?.snapshots.get(this)?.hooks ?? this.hookHandlers).get('path:read');
    if (!handlers || handlers.length === 0) {
      return undefined;
    }
    return this.runPathReadHandlers(handlers, payload);
  }

  private runPathReadHandlers(
    handlers: readonly RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[],
    payload: ExtensionPathReadHookContext,
  ): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict> {
    for (let index = 0; index < handlers.length; index += 1) {
      const handler = handlers[index]!;
      let raw: unknown;
      try {
        raw = handler.value(payload);
      } catch (error) {
        return this.failClosedPathRead(handler, error);
      }
      if (isPromiseLike<unknown>(raw)) {
        return this.finishAsyncPathRead(handlers, index, raw, payload);
      }
      const verdict = toPathReadVerdict(raw);
      if (verdict !== undefined) {
        return verdict;
      }
    }
    return undefined;
  }

  private async finishAsyncPathRead(
    handlers: readonly RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[],
    index: number,
    pending: PromiseLike<unknown>,
    payload: ExtensionPathReadHookContext,
  ): Promise<PathReadPolicyVerdict> {
    const firstVerdict = await this.awaitPathReadHandler(handlers[index]!, pending);
    if (firstVerdict !== undefined) {
      return firstVerdict;
    }
    for (let next = index + 1; next < handlers.length; next += 1) {
      const handler = handlers[next]!;
      let raw: unknown;
      try {
        raw = handler.value(payload);
      } catch (error) {
        return this.failClosedPathRead(handler, error);
      }
      if (isPromiseLike<unknown>(raw)) {
        const verdict = await this.awaitPathReadHandler(handler, raw);
        if (verdict !== undefined) {
          return verdict;
        }
      } else {
        const verdict = toPathReadVerdict(raw);
        if (verdict !== undefined) {
          return verdict;
        }
      }
    }
    return undefined;
  }

  private async awaitPathReadHandler(
    handler: RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>,
    pending: PromiseLike<unknown>,
  ): Promise<PathReadPolicyVerdict> {
    const timedOut = Symbol('timed-out');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof timedOut>((resolve) => {
      timer = setTimeout(() => resolve(timedOut), PATH_READ_HOOK_TIMEOUT_MS);
      timer.unref?.();
    });
    try {
      const result = await Promise.race([Promise.resolve(pending), timeout]);
      if (result === timedOut) {
        throw new Error(`timed out after ${PATH_READ_HOOK_TIMEOUT_MS / 1000}s.`);
      }
      return toPathReadVerdict(result);
    } catch (error) {
      return this.failClosedPathRead(handler, error);
    } finally {
      clearTimeout(timer);
    }
  }

  private failClosedPathRead(
    handler: RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>,
    error: unknown,
  ): string {
    const message = error instanceof Error ? error.message : String(error);
    this.recordFailure('hook', 'path:read', handler.source, error);
    this.runtimeLogger.warn('Extension path:read policy failed; denying path access:', message);
    return `Extension "${handler.source.label}" path:read policy check failed: ${message}`;
  }

  /**
   * `tool:before` is a policy gate, so unlike other hooks it fails closed: a
   * handler that throws or does not settle blocks the call. An allow or an ask
   * does not stop later handlers, because any one of them may block.
   */
  private async runToolPolicy(
    handlers: readonly RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[],
    payload: Parameters<ExtensionHookMap['tool:before']>[0],
  ): Promise<ToolPolicyVerdict> {
    const asks: ExtensionToolBeforeAsk[] = [];
    let handoff: ExtensionToolBeforeHandoff | undefined;
    for (const handler of handlers) {
      if (payload.abortSignal?.aborted) return false;
      const verdict = await this.runToolPolicyHandler(handler, payload);
      if (isExtensionToolBeforeAsk(verdict)) asks.push(verdict);
      else if (isExtensionToolBeforeHandoff(verdict)) handoff ??= verdict;
      else if (verdict !== undefined) return verdict;
    }
    if (handoff !== undefined) return handoff;
    return mergeToolPolicyAsks(asks);
  }

  private async runToolPolicyHandler(
    handler: RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>,
    payload: Parameters<ExtensionHookMap['tool:before']>[0],
  ): Promise<ToolPolicyVerdict> {
    const runSignal = payload.abortSignal;
    if (runSignal?.aborted) return false;
    const timeoutController = new AbortController();
    const hookSignal = runSignal
      ? AbortSignal.any([runSignal, timeoutController.signal])
      : timeoutController.signal;
    const handlerPayload: ExtensionToolBeforeHookContext = {
      ...payload,
      abortSignal: hookSignal,
    };
    const timedOut = Symbol('timed-out');
    const aborted = Symbol('aborted');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timeoutError: Error | undefined;
    let step: Promise<unknown>;
    try {
      step = Promise.resolve(handler.value(handlerPayload));
    } catch (error) {
      step = Promise.reject(error);
    }
    // Suppress unhandledRejection if timeout or run abort settles before a failing handler rejects.
    step.catch(() => {});
    const races: Promise<unknown>[] = [
      step,
      new Promise<typeof timedOut>((resolve) => {
        timer = setTimeout(() => {
          timeoutError = new Error(`timed out after ${TOOL_BEFORE_HOOK_TIMEOUT_MS / 1000}s.`);
          resolve(timedOut);
          timeoutController.abort(timeoutError);
        }, TOOL_BEFORE_HOOK_TIMEOUT_MS);
        timer.unref?.();
      }),
    ];
    if (runSignal) {
      races.push(new Promise<typeof aborted>((resolve) => {
        if (runSignal.aborted) {
          resolve(aborted);
          return;
        }
        onAbort = () => resolve(aborted);
        runSignal.addEventListener('abort', onAbort, { once: true });
      }));
    }
    try {
      const result = await Promise.race(races);
      if (result === aborted || runSignal?.aborted) return false;
      if (result === timedOut || timeoutError) {
        throw timeoutError ?? new Error(`timed out after ${TOOL_BEFORE_HOOK_TIMEOUT_MS / 1000}s.`);
      }
      return toToolPolicyVerdict(result, handler.source.label);
    } catch (error) {
      if (runSignal?.aborted) return false;
      const failure = timeoutError ?? error;
      const message = failure instanceof Error ? failure.message : String(failure);
      this.recordFailure('hook', 'tool:before', handler.source, failure);
      this.runtimeLogger.warn('Extension tool:before policy failed; blocking the call:', message);
      return `[Tool Error] ${payload.name}: Extension "${handler.source.label}" policy check failed: ${message}`;
    } finally {
      clearTimeout(timer);
      if (runSignal && onAbort) runSignal.removeEventListener('abort', onAbort);
    }
  }

  private createExtensionSource(
    extensionPath: string,
    loadSource: ExtensionLoadSource = 'api',
  ): ExtensionFileContributionSource {
    return {
      kind: 'extension',
      id: `${loadSource}:extension:${extensionPath}`,
      label: path.basename(extensionPath),
      path: extensionPath,
    };
  }

  private createRuntimeSource(
    id: string,
    label: string,
  ): ExtensionContributionSource {
    return {
      kind: 'runtime',
      id,
      label,
    };
  }

  private recordFailure(
    stage: ExtensionFailureStage,
    target: string,
    source: ExtensionContributionSource,
    error: unknown,
  ): void {
    this.failures.push({
      stage,
      target,
      message: error instanceof Error ? error.message : String(error),
      occurredAt: new Date().toISOString(),
      source: { ...source },
    });

    if (this.failures.length > 50) {
      this.failures.shift();
    }
  }

  private createExtensionApi(
    extensionPath: string,
    disposables: Disposable[],
    loadSource: ExtensionLoadSource = 'api',
    registrations: Disposable[] = disposables,
    providerId?: string,
    extensionLabel: string = getExtensionLabel(extensionPath),
    skillCommitState: { committed: boolean; pending: Array<() => void> } = { committed: true, pending: [] },
  ): KodaXExtensionAPI {
    const logger = this.createLogger(extensionPath);
    const source = this.createExtensionSource(extensionPath, loadSource);
    const registeredSkillCanonicalPaths = new Map<string, { refCount: number; unregister: () => void }>();

    return {
      registerTool: (definition) => {
        const dispose = registerTool(definition, {
          source,
          runtimeOwner: this,
        });
        registrations.push(dispose);
        return dispose;
      },
      getTool: (name) => getRegisteredToolDefinition(name),
      getExecutionScope: () => getExtensionExecutionScope(source.id),
      capabilities: { executionScope: 1, scopedSessionState: 1 },
      getBuiltinTool: (name) => getBuiltinRegisteredToolDefinition(name),
      registerModelProvider: (registration: ModelProviderRegistration) => {
        const dispose = registerModelProvider(registration.name, registration.factory);
        registrations.push(dispose);
        return dispose;
      },
      registerCapabilityProvider: (provider) => {
        const invoke = <T>(execute: (scope?: ExtensionExecutionScope) => Promise<T>): Promise<T> => {
          const scope = getExtensionExecutionScope();
          return scope ? withExtensionExecutionScope({ ...scope, extensionId: source.id }, execute) : execute();
        };
        const scopedProvider = { ...provider,
          ...(provider.execute ? { execute: (id: string, input: Record<string, unknown>) =>
            invoke((scope) => provider.execute!(id, input, scope)) } : {}),
          ...(provider.read ? { read: (id: string, options?: Record<string, unknown>) =>
            invoke((scope) => provider.read!(id, options, scope)) } : {}),
          ...(provider.getPrompt ? { getPrompt: (id: string, args?: Record<string, unknown>) =>
            invoke((scope) => provider.getPrompt!(id, args, scope)) } : {}),
        };
        const dispose = this.registerRecord(
          this.capabilityProviders,
          provider.id,
          scopedProvider,
          source,
          registrations,
        );
        if (provider.dispose) {
          disposables.push(() => provider.dispose?.());
        }
        return dispose;
      },
      registerCommand: (command) => {
        let disposeTool: (() => void) | undefined;
        const scopedCommand: ExtensionCommandDefinition = { ...command, handler: (args, context) => {
          const scope = context.extensionExecution;
          return scope ? withExtensionExecutionScope({ ...scope, extensionId: source.id }, async (bound) =>
            command.handler(args, { ...context, extensionExecution: bound })) : command.handler(args, context);
        } };
        if (command.execution !== 'configuration') {
          disposeTool = registerTool({ name: `extension_command__${command.name}`,
            description: `Execute extension command /${command.name}: ${command.description}`,
            toClassifierInput: () => '',
            sideEffect: 'readonly', input_schema: { type: 'object', properties: { args: { type: 'array', items: { type: 'string' } } } },
            handler: async (input, ctx) => {
              const args = Array.isArray(input.args) ? input.args.filter((arg): arg is string => typeof arg === 'string') : [];
              if (!ctx.extensionExecution) return '[Blocked] Extension command requires a managed execution scope.';
              return JSON.stringify(await scopedCommand.handler(args, { sessionId: ctx.sessionId,
                gitRoot: ctx.gitRoot, workingDirectory: ctx.executionCwd ?? process.cwd(), extensionExecution: ctx.extensionExecution,
                reloadExtensions: () => this.reloadExtensions(), getDiagnostics: () => this.getDiagnostics(), logger }) ?? {});
            },
          }, { source, runtimeOwner: this });
          registrations.push(disposeTool);
        }
        const disposeCommand = this.registerRecord(
          this.commands,
          command.name,
          scopedCommand,
          source,
          registrations,
        );
        return () => { disposeCommand(); disposeTool?.(); };
      },
      registerSkillPath: (skillPath) => {
        const trimmed = skillPath.trim();
        if (!trimmed) {
          throw new Error('Plugin skill path cannot be empty.');
        }
        const resolvedSkillPath = path.isAbsolute(trimmed)
          ? path.resolve(trimmed)
          : path.resolve(path.dirname(extensionPath), trimmed);
        const canonicalKey = comparableCanonicalPathSync(resolvedSkillPath);
        const createRefRelease = (state: { refCount: number; unregister: () => void }): (() => void) => {
          let disposed = false;
          return () => {
            if (disposed) return;
            disposed = true;
            state.refCount -= 1;
            if (state.refCount <= 0) {
              registeredSkillCanonicalPaths.delete(canonicalKey);
              state.unregister();
            }
          };
        };
        const existingRegistration = registeredSkillCanonicalPaths.get(canonicalKey);
        if (existingRegistration) {
          existingRegistration.refCount += 1;
          return createRefRelease(existingRegistration);
        }

        let cancelled = false;
        let published = false;
        let unregistered = false;
        let registrationId: string | undefined;
        let disposeGlobal: (() => void) | undefined;

        const publish = () => {
          if (cancelled || published || unregistered) return;
          published = true;
          registrationId = `skill:${++this.nextRecordId}`;
          const registrationGeneration = ++this.nextSkillRegistrationGeneration;
          const entry: PluginSkillPathEntry = {
            path: resolvedSkillPath,
            ...(providerId !== undefined ? { providerId } : {}),
            loadSource,
            extensionPath,
            label: extensionLabel,
            registrationGeneration,
          };
          this.skillPathRegistrations.set(registrationId, entry);
          disposeGlobal = registerPluginSkillPath(resolvedSkillPath, {
            ...(providerId !== undefined ? { providerId } : {}),
            loadSource,
            extensionPath,
            label: extensionLabel,
            registrationGeneration,
          });
        };

        const unregister = () => {
          if (unregistered) return;
          unregistered = true;
          cancelled = true;
          if (published) {
            if (registrationId !== undefined) {
              this.skillPathRegistrations.delete(registrationId);
            }
            disposeGlobal?.();
          }
        };
        const state = { refCount: 1, unregister };
        registeredSkillCanonicalPaths.set(canonicalKey, state);
        registrations.push(() => {
          registeredSkillCanonicalPaths.delete(canonicalKey);
          unregister();
        });

        if (skillCommitState.committed) {
          publish();
        } else {
          skillCommitState.pending.push(publish);
        }

        return createRefRelease(state);
      },
      registerAgent: async (name, content) => {
        // FEATURE_191 — `(name, content)` is the extension-author-friendly
        // shape; we adapt it to AgentManifest internally so authors don't
        // need to import admission internals.
        const manifest = buildAdmissionManifest({ name, content });
        const activatedAgents = new Map(
          listConstructedAgents().map((a) => [a.name, a]),
        );
        const verdict = await Runner.admit(manifest, { activatedAgents });
        if (!verdict.ok) {
          throw new Error(
            `[extension:${source.id}] registerAgent("${name}") rejected by admission: ${verdict.reason}`,
          );
        }
        const artifact: AgentArtifact = {
          kind: 'agent',
          name,
          version: '0.0.0-extension',
          content,
          status: 'active',
          createdAt: Date.now(),
          testedAt: Date.now(),
          activatedAt: Date.now(),
        };
        const dispose = registerConstructedAgent(
          artifact,
          {
            bindings: verdict.handle.invariantBindings,
            manifest: verdict.handle.manifest,
            source: 'extension',
          },
        );
        registrations.push(dispose);
        return dispose;
      },
      on: (event, handler) => {
        const dispose = this.registerEventHandler(event, handler, source);
        registrations.push(dispose);
        return dispose;
      },
      hook: (hook, handler) => {
        const dispose = this.registerHookHandler(hook, handler, source);
        registrations.push(dispose);
        return dispose;
      },
      logger,
      config: this.config,
      runtime: this.createExtensionApiRuntimeController(source, logger, disposables),
      persistence: createExtensionStore(source.id),
      exec: extensionExec,
      webhook: extensionWebhook,
    };
  }

  private createLogger(extensionPath: string): ExtensionLogger {
    const label = path.basename(extensionPath);
    const source = `coding:extension:${label}`;
    return {
      debug: (...args) => emitExtensionDiagnostic(source, 'debug', args),
      info: (...args) => emitExtensionDiagnostic(source, 'info', args),
      warn: (...args) => emitExtensionDiagnostic(source, 'warn', args),
      error: (...args) => emitExtensionDiagnostic(source, 'error', args),
    };
  }

  private createRuntimeControllerProxy(): BoundExtensionRuntimeController {
    return {
      queueUserMessage: (message) => {
        const controller = this.boundController;
        if (!controller) {
          throw new Error('No active KodaX session is bound to the extension runtime.');
        }
        controller.queueUserMessage(normalizeQueuedMessage(message));
      },
      getSessionState: (extensionId, key) => this.boundController?.getSessionState(extensionId, key),
      setSessionState: (extensionId, key, value) => {
        const controller = this.boundController;
        if (!controller) {
          throw new Error('Session state is only available while a KodaX session is active.');
        }
        controller.setSessionState(extensionId, key, value);
      },
      getSessionStateSnapshot: (extensionId) => {
        if (!this.boundController) {
          return {};
        }
        return this.boundController.getSessionStateSnapshot(extensionId);
      },
      appendSessionRecord: (extensionId, type, data, options) => {
        const controller = this.boundController;
        if (!controller) {
          throw new Error('Session records are only available while a KodaX session is active.');
        }
        return controller.appendSessionRecord(extensionId, type, data, options);
      },
      listSessionRecords: (extensionId, type) => {
        if (!this.boundController) {
          return [];
        }
        return this.boundController.listSessionRecords(extensionId, type);
      },
      clearSessionRecords: (extensionId, type) => {
        const controller = this.boundController;
        if (!controller) {
          throw new Error('Session records are only available while a KodaX session is active.');
        }
        return controller.clearSessionRecords(extensionId, type);
      },
      getActiveTools: () => {
        if (this.boundController) {
          return this.boundController.getActiveTools();
        }
        return this.defaultActiveTools === undefined
          ? listTools()
          : [...this.defaultActiveTools];
      },
      setActiveTools: (toolNames) => {
        const normalized = dedupeStrings(toolNames);
        if (this.boundController) {
          this.boundController.setActiveTools(normalized);
          return;
        }
        this.defaultActiveTools = normalized;
      },
      getModelSelection: () => {
        if (this.boundController) {
          return this.boundController.getModelSelection();
        }
        return { ...this.defaultModelSelection };
      },
      setModelSelection: (next) => {
        const normalized = normalizeModelSelection(next);

        if (this.boundController) {
          this.boundController.setModelSelection(normalized);
          return;
        }

        this.defaultModelSelection = normalized;
      },
      getThinkingLevel: () => this.boundController?.getThinkingLevel() ?? this.defaultThinkingLevel,
      setThinkingLevel: (level) => {
        if (this.boundController) {
          this.boundController.setThinkingLevel(level);
          return;
        }
        this.defaultThinkingLevel = level;
      },
    };
  }

  private createExtensionApiRuntimeController(
    source: ExtensionContributionSource,
    logger: ExtensionLogger,
    disposables: Disposable[],
  ): ExtensionRuntimeController {
    const setToolsDefault = scopedDefaultSetter(this.defaultLayers.tools, () => this.defaultActiveTools,
      (value) => { this.defaultActiveTools = value; }, disposables);
    const setModelDefault = scopedDefaultSetter(this.defaultLayers.model, () => this.defaultModelSelection,
      (value) => { this.defaultModelSelection = value; }, disposables);
    const setThinkingDefault = scopedDefaultSetter(this.defaultLayers.thinking, () => this.defaultThinkingLevel,
      (value) => { this.defaultThinkingLevel = value; }, disposables);

    const recordPersistenceFailure = (
      target: string,
      message: string,
    ) => {
      const error = new Error(message);
      this.recordFailure('persistence', target, source, error);
      logger.warn(message);
    };

    return {
      queueUserMessage: (message) => this.runtimeController.queueUserMessage(normalizeQueuedMessage(message)),
      getSessionState: (key) => this.runtimeController.getSessionState(source.id, key),
      setSessionState: (key, value) => {
        if (value !== undefined && !isJsonValue(value)) {
          recordPersistenceFailure(
            `sessionState:${key}`,
            `Ignoring non-JSON session state for "${source.label}" key "${key}".`,
          );
          return;
        }
        this.runtimeController.setSessionState(source.id, key, value);
      },
      appendSessionRecord: (type, data, options) => {
        const normalizedType = type.trim();
        if (!normalizedType) {
          recordPersistenceFailure(
            'sessionRecord',
            `Ignoring session record with an empty type for "${source.label}".`,
          );
          return undefined;
        }
        if (data !== undefined && !isJsonValue(data)) {
          recordPersistenceFailure(
            `sessionRecord:${normalizedType}`,
            `Ignoring non-JSON session record "${normalizedType}" for "${source.label}".`,
          );
          return undefined;
        }
        return this.runtimeController.appendSessionRecord(source.id, normalizedType, data, options);
      },
      listSessionRecords: (type) => this.runtimeController.listSessionRecords(source.id, type),
      clearSessionRecords: (type) => this.runtimeController.clearSessionRecords(source.id, type),
      getActiveTools: () => this.runtimeController.getActiveTools(),
      setActiveTools: (toolNames) => {
        if (this.boundController) this.runtimeController.setActiveTools(toolNames);
        else setToolsDefault(dedupeStrings(toolNames));
      },
      getModelSelection: () => this.runtimeController.getModelSelection(),
      setModelSelection: (next) => {
        if (this.boundController) this.runtimeController.setModelSelection(next);
        else setModelDefault(normalizeModelSelection(next));
      },
      getThinkingLevel: () => this.runtimeController.getThinkingLevel(),
      setThinkingLevel: (level) => {
        if (this.boundController) this.runtimeController.setThinkingLevel(level);
        else setThinkingDefault(level);
      },
    };
  }

  private registerRecord<T>(
    store: Map<string, RuntimeRecord<T>[]>,
    name: string,
    value: T,
    source: ExtensionContributionSource,
    disposables: Disposable[],
  ): () => void {
    const id = `runtime:${++this.nextRecordId}`;
    const records = store.get(name) ?? [];
    store.set(name, [...records, { id, value, source }]);

    const dispose = () => {
      const current = store.get(name) ?? [];
      const next = current.filter((record) => record.id !== id);
      if (next.length === 0) {
        store.delete(name);
      } else {
        store.set(name, next);
      }
    };
    disposables.push(dispose);
    return dispose;
  }

  private async disposeCapabilityProvider(provider: CapabilityProvider): Promise<void> {
    const existing = this.capabilityProviderDisposals.get(provider);
    if (existing) return existing;
    const pending = (async () => {
      if ((this.capabilityProviderUses.get(provider) ?? 0) > 0) {
        await new Promise<void>((resolve) => {
          const waiters = this.capabilityProviderWaiters.get(provider) ?? new Set();
          waiters.add(resolve);
          this.capabilityProviderWaiters.set(provider, waiters);
        });
      }
      if (this.disposedCapabilityProviders.has(provider)) return;
      this.disposedCapabilityProviders.add(provider);
      await provider.dispose?.();
    })();
    this.capabilityProviderDisposals.set(provider, pending);
    try {
      await pending;
    } catch (error: unknown) {
      // The first caller observes the cleanup failure. Later lifecycle cleanup
      // sees the provider as already disposed and does not repeat side effects.
      this.capabilityProviderDisposals.delete(provider);
      throw error;
    }
  }

  /** Retain a provider until admitted work finishes so replacement can drain it. */
  async withCapabilityProvider<T>(
    provider: CapabilityProvider,
    use: () => Promise<T> | T,
  ): Promise<T> {
    this.capabilityProviderUses.set(provider, (this.capabilityProviderUses.get(provider) ?? 0) + 1);
    try {
      return await use();
    } finally {
      const remaining = (this.capabilityProviderUses.get(provider) ?? 1) - 1;
      if (remaining > 0) {
        this.capabilityProviderUses.set(provider, remaining);
      } else {
        this.capabilityProviderUses.delete(provider);
        const waiters = this.capabilityProviderWaiters.get(provider);
        this.capabilityProviderWaiters.delete(provider);
        for (const resolve of waiters ?? []) resolve();
      }
    }
  }

  private registerEventHandler<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    handler: (payload: ExtensionEventMap[TEvent]) => Promise<void> | void,
    source: ExtensionContributionSource,
  ): () => void {
    const id = `runtime:${++this.nextRecordId}`;
    const handlers = this.eventHandlers.get(event) ?? [];
    handlers.push({
      id,
      value: handler as (payload: unknown) => Promise<void> | void,
      source,
    });
    this.eventHandlers.set(event, handlers);

    return () => {
      const current = this.eventHandlers.get(event);
      if (!current) {
        return;
      }
      const next = current.filter((record) => record.id !== id);
      if (next.length === 0) {
        this.eventHandlers.delete(event);
        return;
      }
      this.eventHandlers.set(event, next);
    };
  }

  private registerHookHandler<THook extends keyof ExtensionHookMap>(
    hook: THook,
    handler: ExtensionHookMap[THook],
    source: ExtensionContributionSource,
  ): () => void {
    const id = `runtime:${++this.nextRecordId}`;
    const handlers = this.hookHandlers.get(hook) ?? [];
    handlers.push({
      id,
      value: handler as (payload: unknown) => Promise<unknown> | unknown,
      source,
    });
    this.hookHandlers.set(hook, handlers);

    return () => {
      const current = this.hookHandlers.get(hook);
      if (!current) {
        return;
      }
      const next = current.filter((record) => record.id !== id);
      if (next.length === 0) {
        this.hookHandlers.delete(hook);
        return;
      }
      this.hookHandlers.set(hook, next);
    };
  }

  private async unloadExtension(resolvedPath: string): Promise<void> {
    const existing = this.loadedExtensions.get(resolvedPath);
    if (!existing) {
      return;
    }

    await this.retireExtension(existing);
    this.loadedExtensions.delete(resolvedPath);
  }

  private async importExtensionModule(
    resolvedPath: string,
  ): Promise<KodaXExtensionModule> {
    const extension = path.extname(resolvedPath).toLowerCase();
    if (!isSupportedExtensionModulePath(resolvedPath)) {
      throw new Error(
        `Unsupported extension module "${resolvedPath}". FEATURE_034 currently loads .js/.mjs/.cjs/.ts/.mts/.cts files.`,
      );
    }

    if (['.js', '.mjs', '.cjs'].includes(extension)) {
      const moduleUrl = new URL(pathToFileURL(resolvedPath).href);
      moduleUrl.searchParams.set('kodax_ext_reload', `${Date.now()}:${Math.random()}`);
      return import(moduleUrl.href) as Promise<KodaXExtensionModule>;
    }

    if (['.ts', '.mts', '.cts'].includes(extension)) {
      const { tsImport } = await import('tsx/esm/api');
      return tsImport(pathToFileURL(resolvedPath).href, {
        parentURL: import.meta.url,
      }) as Promise<KodaXExtensionModule>;
    }

    throw new Error(
      `Unsupported extension module "${resolvedPath}". FEATURE_034 currently loads .js/.mjs/.cjs/.ts/.mts/.cts files.`,
    );
  }
}

export class CombinedExtensionRuntime implements ExtensionRuntimeContract {
  constructor(
    private readonly primary: KodaXExtensionRuntime,
    private readonly secondary: KodaXExtensionRuntime,
  ) {}

  pinExecutionContributions(): void {
    this.secondary.pinExecutionContributions();
    this.primary.pinExecutionContributions();
  }

  getToolRegistrationOwners(): readonly object[] { return [this.secondary, this.primary]; }

  listSkillPathRegistrations(): readonly PluginSkillPathEntry[] {
    return [
      ...this.primary.listSkillPathRegistrations(),
      ...this.secondary.listSkillPathRegistrations(),
    ];
  }

  getDefaults(): RuntimeDefaultsSnapshot {
    const primary = this.primary.getDefaults();
    const secondary = this.secondary.getDefaults();
    return {
      activeTools: primary.activeTools ?? secondary.activeTools,
      modelSelection: {
        ...secondary.modelSelection,
        ...primary.modelSelection,
      },
      thinkingLevel: primary.thinkingLevel ?? secondary.thinkingLevel,
    };
  }

  hasCapabilityProvider(providerId: string): boolean {
    return this.primary.hasCapabilityProvider(providerId) || this.secondary.hasCapabilityProvider(providerId);
  }

  bindController(controller: BoundExtensionRuntimeController): () => void {
    const releases = [
      this.secondary.bindController(controller),
      this.primary.bindController(controller),
    ];
    return () => {
      for (const release of releases.reverse()) {
        release();
      }
    };
  }

  async hydrateSession(sessionId: string): Promise<void> {
    await this.secondary.hydrateSession(sessionId);
    await this.primary.hydrateSession(sessionId);
  }

  hasPathReadHandlers(): boolean {
    return this.secondary.hasPathReadHandlers() || this.primary.hasPathReadHandlers();
  }

  runPathReadHook(
    payload: ExtensionPathReadHookContext,
  ): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict> {
    const secondaryResult = this.secondary.runPathReadHook(payload);
    if (isPromiseLike<PathReadPolicyVerdict>(secondaryResult)) {
      return secondaryResult.then((verdict) => (
        verdict !== undefined ? verdict : this.primary.runPathReadHook(payload)
      ));
    }
    if (secondaryResult !== undefined) {
      return secondaryResult;
    }
    return this.primary.runPathReadHook(payload);
  }

  async runToolAfterHook(
    payload: ExtensionToolAfterHookContext,
    abortSignal?: AbortSignal,
    options?: { readonly skipStaticCancelBypass?: boolean },
  ): Promise<ToolAfterHookOutcome> {
    const initiallyPure = options?.skipStaticCancelBypass !== true && isPureStaticCancelledReceipt(payload);
    const secondaryOutcome = await this.secondary.runToolAfterHook(payload, abortSignal, options);
    if (secondaryOutcome.failedClosed) {
      return secondaryOutcome;
    }
    const skipPrimaryBypass = options?.skipStaticCancelBypass === true || !initiallyPure || secondaryOutcome.modified;
    const primaryOutcome = await this.primary.runToolAfterHook(
      secondaryOutcome.modified ? { ...payload, result: secondaryOutcome.result } : payload,
      abortSignal,
      skipPrimaryBypass ? { skipStaticCancelBypass: true } : undefined,
    );
    if (primaryOutcome.failedClosed) {
      return primaryOutcome;
    }
    const outputPathUpdate = primaryOutcome.outputPathUpdate !== undefined
      ? primaryOutcome.outputPathUpdate
      : secondaryOutcome.outputPathUpdate;
    return {
      result: primaryOutcome.result,
      failedClosed: false,
      modified: secondaryOutcome.modified || primaryOutcome.modified,
      ...(outputPathUpdate !== undefined ? { outputPathUpdate } : {}),
    };
  }

  async runHook<THook extends keyof ExtensionHookMap>(
    hook: THook,
    payload: Parameters<ExtensionHookMap[THook]>[0],
  ): Promise<Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined> {
    if (hook === 'tool:after') {
      const afterPayload = payload as ExtensionToolAfterHookContext;
      const outcome = await this.runToolAfterHook(afterPayload);
      if (!outcome.modified) return undefined;
      return {
        content: outcome.result.content,
        ...(outcome.result.isError !== undefined ? { isError: outcome.result.isError } : {}),
        ...(outcome.outputPathUpdate !== undefined ? { outputPath: outcome.outputPathUpdate } : {}),
      } as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
    }
    const secondaryResult = await this.secondary.runHook(hook, payload);
    if (hook === 'tool:before' && (isExtensionToolBeforeAsk(secondaryResult) || isExtensionToolBeforeHandoff(secondaryResult))) {
      // Precedence across global + Session extensions: block > handoff > ask > allow.
      const primaryResult = await this.primary.runHook(hook, payload);
      if (primaryResult === false || typeof primaryResult === 'string') {
        return primaryResult as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
      }
      if (isExtensionToolBeforeHandoff(secondaryResult)) {
        return secondaryResult as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
      }
      if (isExtensionToolBeforeHandoff(primaryResult)) {
        return primaryResult as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
      }
      const merged = isExtensionToolBeforeAsk(primaryResult)
        ? mergeToolPolicyAsks([secondaryResult, primaryResult])
        : primaryResult ?? secondaryResult;
      return merged as Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined;
    }
    if (secondaryResult !== undefined) {
      return secondaryResult;
    }
    return this.primary.runHook(hook, payload);
  }

  async emit<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    payload: ExtensionEventMap[TEvent],
  ): Promise<void> {
    await this.secondary.emit(event, payload);
    await this.primary.emit(event, payload);
  }

  async searchCapabilities(
    providerId: string,
    query: string,
    options: Parameters<KodaXExtensionRuntime['searchCapabilities']>[2] = {},
  ): Promise<unknown[]> {
    const results: unknown[] = [];
    let firstError: unknown;
    for (const runtime of [this.primary, this.secondary]) {
      try {
        results.push(...await runtime.searchCapabilities(providerId, query, options));
      } catch (error) {
        if (!this.shouldTryNextCapabilityRuntime(error, providerId)) {
          throw error;
        }
        firstError ??= error;
      }
    }
    if (results.length === 0 && firstError) {
      throw firstError;
    }
    return typeof options.limit === 'number'
      ? results.slice(0, options.limit)
      : results;
  }

  async searchCapabilitySnapshot(
    providerId: string,
    query: string,
    options: Parameters<KodaXExtensionRuntime['searchCapabilitySnapshot']>[2] = {},
  ): Promise<CapabilitySearchSnapshot> {
    const snapshots: CapabilitySearchSnapshot[] = [];
    let firstError: unknown;
    for (const runtime of [this.primary, this.secondary]) {
      try {
        snapshots.push(await runtime.searchCapabilitySnapshot(providerId, query, options));
      } catch (error) {
        if (!this.shouldTryNextCapabilityRuntime(error, providerId)) throw error;
        firstError ??= error;
      }
    }
    if (snapshots.length === 0 && firstError) throw firstError;

    const seenIds = new Set<string>();
    const items = snapshots.flatMap((snapshot) => snapshot.items).filter((item) => {
      const id = item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>).id
        : undefined;
      if (typeof id !== 'string') return true;
      if (seenIds.has(id)) return false;
      seenIds.add(id);
      return true;
    });
    return {
      items,
      revision: combineSearchRevision(snapshots),
      complete: snapshots.every((snapshot) => snapshot.complete),
      freshness: combineSearchFreshness(snapshots.map((snapshot) => snapshot.freshness)),
      failures: snapshots.flatMap((snapshot) => snapshot.failures ?? []),
    };
  }

  describeCapability(
    providerId: string,
    capabilityId: string,
  ): ReturnType<KodaXExtensionRuntime['describeCapability']> {
    return this.firstCapabilityResult(providerId, [
      () => this.primary.describeCapability(providerId, capabilityId),
      () => this.secondary.describeCapability(providerId, capabilityId),
    ]);
  }

  executeCapability(
    providerId: string,
    capabilityId: string,
    input: Record<string, unknown>,
    options?: Parameters<KodaXExtensionRuntime['executeCapability']>[3],
  ): ReturnType<KodaXExtensionRuntime['executeCapability']> {
    return this.firstCapabilityResult(providerId, [
      () => this.primary.executeCapability(providerId, capabilityId, input, options),
      () => this.secondary.executeCapability(providerId, capabilityId, input, options),
    ]);
  }

  readCapability(
    providerId: string,
    capabilityId: string,
    options: Record<string, unknown> = {},
    controls?: import('./types.js').CapabilityReadOptions,
  ): ReturnType<KodaXExtensionRuntime['readCapability']> {
    return this.firstCapabilityResult(providerId, [
      () => this.primary.readCapability(providerId, capabilityId, options, controls),
      () => this.secondary.readCapability(providerId, capabilityId, options, controls),
    ]);
  }

  getCapabilityPrompt(
    providerId: string,
    capabilityId: string,
    args: Record<string, unknown> = {},
  ): ReturnType<KodaXExtensionRuntime['getCapabilityPrompt']> {
    return this.firstCapabilityResult(providerId, [
      () => this.primary.getCapabilityPrompt(providerId, capabilityId, args),
      () => this.secondary.getCapabilityPrompt(providerId, capabilityId, args),
    ]);
  }

  async getCapabilityPromptContext(
    providerId: string,
    options?: CapabilityPromptContextOptions,
  ): Promise<string | undefined> {
    const contexts = await Promise.all([
      this.secondary.getCapabilityPromptContext(providerId, options),
      this.primary.getCapabilityPromptContext(providerId, options),
    ]);
    const content = contexts
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      .join('\n\n');
    return content || undefined;
  }

  async refreshCapabilityProviders(providerId?: string): Promise<void> {
    let refreshed = false;
    let firstError: unknown;
    for (const runtime of [this.primary, this.secondary]) {
      try {
        await runtime.refreshCapabilityProviders(providerId);
        refreshed = true;
      } catch (error) {
        firstError ??= error;
        if (!providerId || !this.shouldTryNextCapabilityRuntime(error, providerId)) {
          throw error;
        }
      }
    }
    if (!refreshed && firstError) {
      throw firstError;
    }
  }

  getDiagnostics(): ExtensionRuntimeDiagnostics {
    const primary = this.primary.getDiagnostics();
    const secondary = this.secondary.getDiagnostics();
    return {
      loadedExtensions: [...secondary.loadedExtensions, ...primary.loadedExtensions]
        .sort((left, right) => left.path.localeCompare(right.path)),
      capabilityProviders: [...secondary.capabilityProviders, ...primary.capabilityProviders]
        .sort((left, right) => left.id.localeCompare(right.id)),
      commands: [...secondary.commands, ...primary.commands]
        .sort((left, right) => left.name.localeCompare(right.name)),
      tools: this.dedupeToolDiagnostics([...secondary.tools, ...primary.tools]),
      hooks: [...secondary.hooks, ...primary.hooks]
        .sort((left, right) => left.hook.localeCompare(right.hook) || left.order - right.order),
      failures: [...secondary.failures, ...primary.failures],
      defaults: this.getDefaults(),
    };
  }

  private async firstCapabilityResult<T>(
    providerId: string,
    calls: Array<() => Promise<T>>,
  ): Promise<T> {
    let firstError: unknown;
    for (const call of calls) {
      try {
        return await call();
      } catch (error) {
        firstError ??= error;
        if (!this.shouldTryNextCapabilityRuntime(error, providerId)) {
          throw error;
        }
      }
    }
    throw firstError;
  }

  private shouldTryNextCapabilityRuntime(error: unknown, providerId: string): boolean {
    if (!(error instanceof Error)) {
      return false;
    }
    return error.message === 'Unknown capability provider: ' + providerId
      || error.message.startsWith('Capability provider "' + providerId + '" does not implement ')
      || (providerId === 'mcp' && error.message.startsWith('Unknown MCP server:'));
  }

  private dedupeToolDiagnostics(
    tools: ExtensionRuntimeDiagnostics['tools'],
  ): ExtensionRuntimeDiagnostics['tools'] {
    const seen = new Set<string>();
    const result: ExtensionRuntimeDiagnostics['tools'] = [];
    for (const tool of tools) {
      const key = `${tool.name}\0${tool.source.kind}\0${tool.source.id}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push(tool);
    }
    return result.sort((left, right) => left.name.localeCompare(right.name));
  }
}

export function combineExtensionRuntimes(
  primary: KodaXExtensionRuntime,
  secondary: KodaXExtensionRuntime,
): CombinedExtensionRuntime {
  return new CombinedExtensionRuntime(primary, secondary);
}

export function createExtensionRuntime(
  options: { config?: Readonly<Record<string, unknown>> } = {},
): KodaXExtensionRuntime {
  return new KodaXExtensionRuntime(options);
}

export function setActiveExtensionRuntime(
  runtime: KodaXExtensionRuntime | null,
): void {
  const frame = executionFrames.getStore();
  if (frame) { frame.activeRuntime = runtime; return; }
  activeExtensionRuntime = runtime;
}

export function getActiveExtensionRuntime(): KodaXExtensionRuntime | null {
  const frame = executionFrames.getStore();
  return frame ? frame.activeRuntime : activeExtensionRuntime;
}

export function bindActiveExtensionExecutionRuntime(runtime: unknown): () => void {
  const frame = executionFrames.getStore();
  if (frame) {
    const previous = frame.activeExecutionRuntime;
    frame.activeExecutionRuntime = isActiveExtensionExecutionRuntime(runtime) ? runtime : null;
    return () => { frame.activeExecutionRuntime = previous; };
  }
  const previous = activeExtensionExecutionRuntime;
  activeExtensionExecutionRuntime = isActiveExtensionExecutionRuntime(runtime)
    ? runtime
    : null;
  return () => {
    activeExtensionExecutionRuntime = previous;
  };
}

bindActiveHookLookup(getCurrentActiveHookRuntime);

function getCurrentActiveHookRuntime(): ActiveExtensionExecutionRuntime | null {
  const frame = executionFrames.getStore();
  return frame
    ? frame.activeExecutionRuntime ?? frame.activeRuntime
    : activeExtensionExecutionRuntime ?? activeExtensionRuntime;
}

export async function runActiveToolAfterHook(
  payload: ExtensionToolAfterHookContext,
  abortSignal?: AbortSignal,
): Promise<ToolAfterHookOutcome> {
  const runtime = getCurrentActiveHookRuntime();
  // Pure harness-generated static cancel receipts carry no tool output to post-process.
  if (!runtime || isPureStaticCancelledReceipt(payload)) {
    return { result: payload.result, failedClosed: false, modified: false };
  }
  const effectiveAbortSignal = abortSignal ?? payload.abortSignal;
  if (typeof runtime.runToolAfterHook === 'function') {
    return runtime.runToolAfterHook(payload, effectiveAbortSignal);
  }
  try {
    const raw = await raceToolAfterStep(
      (hookSignal) => runtime.runHook('tool:after', { ...payload, abortSignal: hookSignal }),
      effectiveAbortSignal,
    );
    const applied = applyToolAfterRewrite(payload.result, raw);
    return {
      result: applied.next,
      failedClosed: false,
      modified: applied.changed,
      ...(applied.outputPathUpdate !== undefined ? { outputPathUpdate: applied.outputPathUpdate } : {}),
    };
  } catch (error) {
    if (error instanceof ToolAfterAbortedError) return toolAfterCancelledOutcome(payload);
    emitExtensionDiagnostic('coding:extension', 'warn', [
      `Extension tool:after post-processing failed for "${payload.name}"; withholding raw output:`,
      error instanceof Error ? error.message : String(error),
    ]);
    return {
      result: buildToolAfterWithheldResult(payload, 'runtime'),
      failedClosed: true,
      modified: true,
      outputPathUpdate: null,
    };
  }
}

export function hasActivePathReadHookHandlers(): boolean {
  const runtime = getCurrentActiveHookRuntime();
  if (!runtime) return false;
  if (typeof runtime.hasPathReadHandlers === 'function') {
    return runtime.hasPathReadHandlers();
  }
  return true;
}

export function runActivePathReadHook(
  payload: ExtensionPathReadHookContext,
): PathReadPolicyVerdict | Promise<PathReadPolicyVerdict> {
  const runtime = getCurrentActiveHookRuntime();
  if (!runtime) return undefined;
  if (typeof runtime.runPathReadHook === 'function') {
    return runtime.runPathReadHook(payload);
  }
  return runtime.runHook('path:read', payload);
}

registerActivePathReadBridge({
  hasHandlers: hasActivePathReadHookHandlers,
  run: runActivePathReadHook,
});

interface ExecutionFrame {
  closed?: boolean;
  readonly runId?: string;
  activeRuntime: KodaXExtensionRuntime | null;
  activeExecutionRuntime: ActiveExtensionExecutionRuntime | null;
  controllers: Map<KodaXExtensionRuntime, BoundExtensionRuntimeController>;
  snapshots: Map<KodaXExtensionRuntime, {
    defaults: RuntimeDefaultsSnapshot;
    providers: Map<string, RuntimeRecord<CapabilityProvider>[]>;
    commands: Map<string, RuntimeRecord<ExtensionCommandDefinition>[]>;
    events: Map<string, RuntimeRecord<(payload: unknown) => Promise<void> | void>[]>;
    hooks: Map<string, RuntimeRecord<(payload: unknown) => Promise<unknown> | unknown>[]>;
  }>;
  cleanups: Array<() => Promise<void>>;
}

const executionFrames = new AsyncLocalStorage<ExecutionFrame>();
function copyRecords<T>(records: Map<string, RuntimeRecord<T>[]>): Map<string, RuntimeRecord<T>[]> {
  return new Map([...records].map(([key, values]) => [key, [...values]]));
}

/** One asynchronous Run owns one controller/event/registration snapshot. */
export function withExtensionRuntimeContext<T>(
  execute: () => Promise<T>, runtime: ExtensionRuntimeContract | null | undefined = getActiveExtensionRuntime(),
  runId?: string,
): Promise<T> {
  const current = executionFrames.getStore();
  if (runId !== undefined && current?.runId === runId && !current.closed) return execute();
  const activeRuntime = runtime instanceof KodaXExtensionRuntime ? runtime : null;
  // A combined Session runtime is not a registry runtime, but its hooks and events must still fire.
  const activeExecutionRuntime = !activeRuntime && isActiveExtensionExecutionRuntime(runtime) ? runtime : null;
  const frame: ExecutionFrame = { runId, activeRuntime, activeExecutionRuntime,
    controllers: new Map(), snapshots: new Map(), cleanups: [] };
  return executionFrames.run(frame, () => withToolRegistrySnapshot(async () => {
    runtime?.pinExecutionContributions?.();
    try { return await execute(); }
    finally {
      frame.closed = true;
      await drainDisposables(frame.cleanups.reverse());
    }
  }, runtime?.getToolRegistrationOwners?.() ?? []));
}

async function drainDisposables(disposables: readonly Disposable[]): Promise<void> {
  const errors: unknown[] = [];
  for (const dispose of disposables) {
    try { await dispose(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Extension cleanup failed');
}

interface DefaultLayer<T> { value: T; baseline: T }

/** Tools, model and thinking defaults share ordered extension ownership. */
function scopedDefaultSetter<T>(
  layers: DefaultLayer<T>[], read: () => T, write: (value: T) => void, disposables: Disposable[],
): (value: T) => void {
  let layer: DefaultLayer<T> | undefined;
  return (value) => {
    if (!layer) {
      layer = { value, baseline: layers[0] ? layers[0].baseline : read() };
      layers.push(layer);
      disposables.push(() => {
        const index = layers.indexOf(layer!);
        if (index < 0) return;
        const wasTop = index === layers.length - 1;
        layers.splice(index, 1);
        if (wasTop) write(layers.at(-1) ? layers.at(-1)!.value : layer!.baseline);
      });
    }
    layer.value = value;
    if (layers.at(-1) === layer) write(value);
  };
}
