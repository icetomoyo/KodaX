import { randomUUID } from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import {
  type AgentSideConnection,
  type Agent,
  type ContentBlock,
  type InitializeRequest,
  type ImageContent,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type McpServer,
  type NewSessionRequest,
  type NewSessionResponse,
  type PermissionOption,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionResponse,
  type SessionNotification,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
  type ToolCallUpdate,
  type ToolKind,
} from '@agentclientprotocol/sdk';

type AcpSdk = typeof import('@agentclientprotocol/sdk');
const cachedAcpSdk: AcpSdk = await import('@agentclientprotocol/sdk');

function acpSdk(): AcpSdk {
  return cachedAcpSdk;
}
import {
  KODAX_DEFAULT_PROVIDER,
  assertKodaXPromptSpec,
  type KodaXContextTokenSnapshot,
  type KodaXOptions,
  type KodaXMcpServerConfig,
  type KodaXReasoningMode,
  type KodaXWireReasoningEffort,
  normalizeReasoningEffortValue,
  parseReasoningEffortEnv,
  resolveRepoIntelligenceRuntimeConfig,
  combineExtensionRuntimes,
  createExtensionRuntime,
  dedupeExtensionPathsByEntrypoint,
  discoverDefaultExtensions,
  excludeExtensionPathsByEntrypoint,
  registerConfiguredMcpCapabilityProvider,
  buildMcpReverseCapabilities,
  shutdownDefaultLspService,
  type CombinedExtensionRuntime,
  type KodaXExtensionRuntime,
} from '@kodax-ai/coding';
import {
  FileSessionStorage,
  prepareRuntimeConfig,
  resolveRuntimeEffortSelection,
  resolveRuntimeModelSelection,
  resolveRuntimeProviderSelection,
  KODAX_CONFIG_FILE,
} from '@kodax-ai/host/headless';
import {
  AcpLogger,
  resolveAcpLogLevel,
  type AcpLogLevel,
} from './acp_logger.js';
import {
  ACP_PERMISSION_MODE_IDS,
  AcpEventEmitter,
  type AcpEventSink,
  type AcpPermissionMode,
  type AcpPermissionModeInput,
} from './acp_events.js';
export {
  ACP_PERMISSION_MODE_IDS,
  type AcpPermissionMode,
  type AcpPermissionModeInput,
} from './acp_events.js';
import {
  type KodaXRuntime,
  type RuntimeEvent,
  type RuntimePermissionGrantSuggestion,
  type RuntimePermissionRequest,
  type RuntimeRunHandle,
} from './sdk-runtime.js';
import { mapLegacyReasoningModeToEffortIntent } from '@kodax-ai/llm';
import { buildModeState, normalizeAcpPermissionMode, readAcpConfig } from './acp-config.js';
import { readAcpHistory } from './acp-history.js';
import { uploadAcpImages } from './acp-images.js';
import { observeAcpClientPrompt } from './acp-client-view.js';
import { toolResultFileChange } from '@kodax-ai/host/internal/client-canonical-tools';
import { HostProtocolError } from '@kodax-ai/host/host-protocol';
import { createRequestId, type HostCallParams, type HostCallResult, type KodaXHostClient } from '@kodax-ai/host/host-client';
import { ensureKodaXHostClient } from '@kodax-ai/host/internal/local-host-client';
import { normalizeSkillDirs } from '@kodax-ai/host/internal/session-writable-roots';
import { awaitHostRun } from './one-shot-task.js';
import { createReplClientPlane } from './repl-host/plane.js';
import type { InkClientPlane } from '@kodax-ai/repl';
import type {
  ClientPermissionDecision,
  ClientSessionSettings,
} from '@kodax-ai/coding/client-contract';

type HostSettingsPatch = HostCallParams<'session.settings.update'>['patch'];
type AcpInstructions = NonNullable<HostCallParams<'session.policy.update'>['policy']['prompt']>;

function sessionInstructions(meta: NewSessionRequest['_meta']): string | undefined {
  const kodax = meta?.kodax;
  if (!kodax || typeof kodax !== 'object' || !('systemPrompt' in kodax)) return undefined;
  const spec = kodax.systemPrompt;
  if (!spec || typeof spec !== 'object' || !('append' in spec)) return undefined;
  if (typeof spec.append !== 'string') {
    throw acpSdk().RequestError.invalidParams({ details: '_meta.kodax.systemPrompt.append must be a string.' });
  }
  return spec.append;
}

function mergeInstructions(previous: AcpInstructions | undefined, cli: string | undefined, session: string | undefined) {
  const context = [...(previous?.context ?? [])];
  let changed = false;
  for (const [key, text] of [['acp-cli-instructions', cli ?? ''], ['acp-session-instructions', session]] as const) {
    if (text === undefined) continue;
    const index = context.findIndex(entry => entry.key === key);
    if (text === '') {
      if (index < 0) continue;
      context.splice(index, 1);
    } else {
      if (context[index]?.text === text && context[index].kind === 'rule') continue;
      const entry = { key, kind: 'rule' as const, text };
      if (index < 0) context.push(entry);
      else context[index] = entry;
    }
    changed = true;
  }
  if (!changed) return previous;
  const prompt = { ...previous, context };
  try {
    assertKodaXPromptSpec(prompt);
  } catch (error) {
    const details = error instanceof Error ? error.message : String(error);
    throw acpSdk().RequestError.invalidParams({ details }, details);
  }
  return prompt;
}

/** The shared Host ACP runs on, and the view plane the REPL reads it through. */
interface AcpHost {
  readonly client: KodaXHostClient<'local'>;
  readonly plane: InkClientPlane;
}

const ACP_TOOL_KIND_MAP: Record<string, ToolKind> = {
  read: 'read',
  write: 'edit',
  edit: 'edit',
  undo: 'edit',
  bash: 'execute',
  grep: 'search',
  glob: 'search',
  think: 'think',
  fetch: 'fetch',
};

export interface KodaXAcpServerOptions {
  /** Provider name forwarded to the coding runtime. */
  provider?: string;
  /** Optional model override forwarded to the coding runtime. */
  model?: string;
  /** Optional default reasoning effort forwarded to the coding runtime. */
  effort?: KodaXWireReasoningEffort;
  /** Optional plan-mode default; ignored when `effort` is provided directly. */
  planModeEffort?: KodaXWireReasoningEffort;
  thinking?: boolean;
  reasoningMode?: KodaXReasoningMode;
  /**
   * Default session working directory. When explicitly set on the server, it
   * becomes the fixed execution cwd for all ACP sessions and overrides any
   * client-provided session cwd.
   */
  cwd?: string;
  permissionMode?: AcpPermissionModeInput;
  /** Standing instructions supplied by the ACP host application. */
  appendSystemPrompt?: string;
  /** Additional skill discovery directories for sessions opened by this server. */
  skillDirs?: readonly string[];
  logLevel?: AcpLogLevel;
  /** Additional sinks that receive structured ACP runtime events. */
  eventSinks?: AcpEventSink[];
  agentName?: string;
  agentVersion?: string;
  /** Base home of the shared Host. */
  homeDir?: string;
  /** Low-level embedding only; requires an explicitly injected Runtime. */
  storage?: FileSessionStorage;
  /** Explicit low-level embedding. The production default connects to the shared Host. */
  runtime?: KodaXRuntime;
}

type AcpPromptExtensionRuntime = KodaXExtensionRuntime | CombinedExtensionRuntime;

interface KodaXAcpSessionState {
  sessionId: string;
  cwd: string;
  permissionMode: AcpPermissionMode;
  activeRunIds: Set<string>;
  /** Connection-local protocol requests; execution remains exclusively in the Host. */
  promptTail?: Promise<void>;
  cancellationGeneration: number;
  stopRequest?: { expectedRunId: string; requestId: string };
  /** The injected Runtime creates its provisional session on the first valid prompt. */
  runtimeSessionReady?: Promise<void>;
  runtimePrompt?: AcpInstructions;
  /** Last observed effective settings and last configuration sent to this ACP client. */
  observedConfig?: string;
  sentConfigOptions?: string;
  contextTokenSnapshot?: KodaXContextTokenSnapshot;
  /** Runtime view used for prompts when client provides per-session MCP servers. */
  extensionRuntime?: AcpPromptExtensionRuntime;
  /** Per-session MCP runtime owned by this session and disposed with it. */
  ownedExtensionRuntime?: KodaXExtensionRuntime;
}

type AcpPromptRequestWithEffort = PromptRequest & {
  effort?: unknown;
};

type AcpPromptEffortOverride =
  | { readonly kind: 'absent' }
  | { readonly kind: 'value'; readonly value?: KodaXWireReasoningEffort };

function normalizeOptionalEffort(
  value: unknown,
  label: string,
): KodaXWireReasoningEffort | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`${label} must be a string.`);
  }
  const normalized = normalizeReasoningEffortValue(value);
  return normalized === 'auto' ? undefined : normalized;
}

function buildAcpSessionTitle(prompt: string): string {
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  return singleLine.length <= 80 ? singleLine : `${singleLine.slice(0, 77)}...`;
}

function resolvePromptEffortOverride(params: PromptRequest): AcpPromptEffortOverride {
  const rawEffort = (params as AcpPromptRequestWithEffort).effort;
  if (rawEffort === undefined) {
    return { kind: 'absent' };
  }
  try {
    return {
      kind: 'value',
      value: normalizeOptionalEffort(rawEffort, 'Prompt effort'),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw acpSdk().RequestError.invalidParams({ effort: rawEffort }, message);
  }
}

/** The Host runs in a separate process, so its stdio children need the session cwd. */
function convertAcpMcpServers(servers: McpServer[], hostCwd?: string) {
  const result: Record<string, KodaXMcpServerConfig & Record<string, unknown>> = Object.create(null);
  for (const server of servers) {
    if ('command' in server) {
      result[server.name] = {
        type: 'stdio', command: server.command, args: server.args ?? [],
        ...(hostCwd ? { cwd: hostCwd } : {}),
        env: server.env?.length ? Object.fromEntries(server.env.map(({ name, value }) => [name, value])) : undefined,
      };
    } else {
      result[server.name] = {
        type: hostCwd && server.type === 'http' ? 'streamable-http' : server.type,
        url: server.url,
        headers: server.headers?.length ? Object.fromEntries(server.headers.map(({ name, value }) => [name, value])) : undefined,
      };
    }
  }
  return result;
}

function dedupeExtensionPaths(paths: string[]): string[] {
  const result: string[] = [];
  for (const value of paths) {
    const normalized = value.trim();
    if (normalized && !result.includes(normalized)) {
      result.push(normalized);
    }
  }
  return result;
}

function normalizeConfiguredExtensionPaths(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return dedupeExtensionPaths(
    value
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => path.isAbsolute(entry) ? entry : path.resolve(path.dirname(KODAX_CONFIG_FILE), entry)),
  );
}

async function discoverAcpDefaultExtensions(logger: Pick<AcpLogger, 'error'>): Promise<string[]> {
  try {
    return await discoverDefaultExtensions();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('ACP extension discovery failed: ' + message);
    return [];
  }
}

async function loadAcpExtensionGroups(
  runtime: KodaXExtensionRuntime,
  discoveredExtensions: string[],
  configuredExtensions: string[],
): Promise<void> {
  const configured = await dedupeExtensionPathsByEntrypoint(configuredExtensions);
  const discoveredOnly = await excludeExtensionPathsByEntrypoint(
    await dedupeExtensionPathsByEntrypoint(discoveredExtensions),
    configured,
  );
  await runtime.loadExtensions(discoveredOnly, { continueOnError: true, loadSource: 'discovery' });
  await runtime.loadExtensions(configured, { continueOnError: true, loadSource: 'config' });
}

interface AcpRuntimePermissionBridge {
  setRunId(runId: string): void;
  close(): Promise<void>;
}

interface AcpPermissionDecision {
  readonly allowed: boolean;
  readonly override?: string;
  readonly remember?: boolean;
}

/**
 * FEATURE_298 T19 — translates an ACP dialog outcome into the product-face
 * permission decision. `allow_always`/`allow_session` must carry the pending
 * request's own suggestionId; without a matching suggestion the only legal
 * upgrade-free answer is `allow_once`.
 */
export function toClientPermissionDecision(
  decision: AcpPermissionDecision,
  request: Pick<RuntimePermissionRequest, 'grantSuggestions'>,
): ClientPermissionDecision {
  if (!decision.allowed) {
    return {
      type: 'reject',
      reason: decision.override ?? 'Operation cancelled by user.',
    };
  }
  if (!decision.remember) {
    return { type: 'allow_once' };
  }
  const suggestion = request.grantSuggestions?.find(
    (candidate) => candidate.kind === 'persistent',
  ) ?? request.grantSuggestions?.find(
    (candidate) => candidate.kind === 'session',
  );
  if (suggestion === undefined) {
    return { type: 'allow_once' };
  }
  return suggestion.kind === 'persistent'
    ? { type: 'allow_always', suggestionId: suggestion.id }
    : { type: 'allow_session', suggestionId: suggestion.id };
}

/**
 * FEATURE_298 T19 — resolves when the Host settles this permission request
 * through any path other than this bridge: another client answered, the
 * request was dismissed, or its phase timeout fired. Keeps `prompt()` from
 * waiting on an ACP dialog that has already gone stale.
 */
function watchRuntimePermissionSettlement(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
): { settled: Promise<boolean>; close(): void } {
  let closeSubscription: (() => void) | undefined;
  const settled = new Promise<boolean>((resolve) => {
    const subscription = runtime.events.subscribe(
      { sessionId: request.sessionId, runId: request.runId, type: 'permission.resolved' },
      (event) => {
        const payload = event.payload as { requestId?: string } | undefined;
        if (payload?.requestId !== request.id) return;
        resolve(true);
      },
    );
    closeSubscription = () => subscription.close();
  });
  return { settled, close: () => closeSubscription?.() };
}

function parseSessionMode(mode: string | undefined): AcpPermissionMode {
  if (mode === 'auto-in-project') {
    return 'auto';
  }
  if (mode && ACP_PERMISSION_MODE_IDS.includes(mode as AcpPermissionMode)) {
    return mode as AcpPermissionMode;
  }

  throw acpSdk().RequestError.invalidParams(
    { modeId: mode },
    'Invalid session mode. Expected one of: plan, accept-edits, auto, full-access.',
  );
}

function parsePermissionInputPreview(value: string | undefined): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { _inputPreview: value };
  } catch {
    return { _inputPreview: value };
  }
}

function parsePermissionGrantSuggestions(
  value: unknown,
): RuntimePermissionGrantSuggestion[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      typeof (entry as { id?: unknown }).id !== 'string' ||
      ((entry as { kind?: unknown }).kind !== 'session' &&
        (entry as { kind?: unknown }).kind !== 'persistent') ||
      typeof (entry as { label?: unknown }).label !== 'string'
    ) {
      return [];
    }
    const suggestion = entry as RuntimePermissionGrantSuggestion;
    return [suggestion];
  });
}

function runtimePermissionRequestFromEvent(
  event: RuntimeEvent,
): RuntimePermissionRequest | undefined {
  if (event.type !== 'permission.requested') return undefined;
  const payload = event.payload;
  if (
    payload === null ||
    typeof payload !== 'object' ||
    typeof (payload as { id?: unknown }).id !== 'string' ||
    typeof (payload as { sessionId?: unknown }).sessionId !== 'string' ||
    typeof (payload as { runId?: unknown }).runId !== 'string' ||
    typeof (payload as { toolName?: unknown }).toolName !== 'string' ||
    typeof (payload as { createdAt?: unknown }).createdAt !== 'string'
  ) {
    return undefined;
  }
  const input = payload as Record<string, unknown>;
  const grantSuggestions = parsePermissionGrantSuggestions(input.grantSuggestions);
  return {
    id: input.id as string,
    sessionId: input.sessionId as string,
    runId: input.runId as string,
    toolName: input.toolName as string,
    createdAt: input.createdAt as string,
    ...(typeof input.turnId === 'string' ? { turnId: input.turnId } : {}),
    ...(typeof input.toolCallId === 'string' ? { toolCallId: input.toolCallId } : {}),
    ...(typeof input.reason === 'string' ? { reason: input.reason } : {}),
    ...(input.risk === 'low' || input.risk === 'medium' || input.risk === 'high'
      ? { risk: input.risk }
      : {}),
    ...(typeof input.inputPreview === 'string' ? { inputPreview: input.inputPreview } : {}),
    ...(typeof input.executionCwd === 'string' ? { executionCwd: input.executionCwd } : {}),
    ...(grantSuggestions.length > 0 ? { grantSuggestions } : {}),
    ...(typeof input.expiresAt === 'string' ? { expiresAt: input.expiresAt } : {}),
  };
}

function acpToolKind(toolName: string): ToolKind {
  return ACP_TOOL_KIND_MAP[toolName] ?? 'other';
}

/**
 * The file a tool changed, or would change, as the Host worked it out. Locations
 * come only from there: a path read off a tool's input or a shell command would
 * be a guess, and a wrong one sends the client's editor to the wrong file.
 */
function acpLocations(change: { readonly path: string } | undefined): Array<{ path: string }> | undefined {
  return change === undefined ? undefined : [{ path: change.path }];
}

function describeAcpTool(name: string, input: string) {
  return { rawInput: parsePermissionInputPreview(input), kind: acpToolKind(name) };
}

function extractPromptText(blocks: ContentBlock[]): string {
  const parts: string[] = [];

  for (const block of blocks) {
    const anyBlock = block as Record<string, unknown>;
    const type = typeof anyBlock.type === 'string' ? anyBlock.type : '';

    if (type === 'text' && typeof anyBlock.text === 'string') {
      parts.push(anyBlock.text);
      continue;
    }

    if (type === 'resource_link' && typeof anyBlock.uri === 'string') {
      parts.push(`[Resource] ${anyBlock.uri}`);
      continue;
    }

    if (type === 'resource' && anyBlock.resource && typeof anyBlock.resource === 'object') {
      const resource = anyBlock.resource as Record<string, unknown>;
      if (typeof resource.text === 'string') {
        parts.push(resource.text);
        continue;
      }
      if (typeof resource.uri === 'string') {
        parts.push(`[Resource] ${resource.uri}`);
      }
    }
  }

  return parts.join('\n\n').trim();
}

function isToolResultFailure(content: string): boolean {
  return /^\[(?:Tool Error|Cancelled|Blocked|Error)\]/.test(content);
}

function acpRequestError(error: unknown, sessionId?: string) {
  const { RequestError } = acpSdk();
  if (error instanceof RequestError) return error;
  if (error instanceof HostProtocolError) {
    const data = { code: error.kodaxCode, details: error.message, retryAfterMs: error.retryAfterMs };
    if (error.kodaxCode === 'unauthorized') return RequestError.authRequired(data);
    if (error.kodaxCode === 'not_found') return RequestError.resourceNotFound(sessionId);
    if (error.kodaxCode === 'invalid_params') return RequestError.invalidParams(data);
    return RequestError.internalError(data);
  }
  return RequestError.internalError({ details: error instanceof Error ? error.message : String(error) });
}

function acpRequest<T>(operation: Promise<T>, sessionId?: string): Promise<T> {
  return operation.catch((error: unknown) => { throw acpRequestError(error, sessionId); });
}

type HostRunOutcome = NonNullable<HostCallResult<'run.get', 'local'>['run']['outcome']>;

function acpRunFailure(failure: NonNullable<HostRunOutcome['failure']>) {
  const { detail, safeMessage, code, stage, kind, httpStatus, retryAfterMs, providerRequestId } = failure;
  const data = { details: detail ?? safeMessage, code, stage, kind, httpStatus, retryAfterMs, providerRequestId };
  const { RequestError } = acpSdk();
  if (code === 'credential_unavailable' || (code === 'authentication_failed' && httpStatus !== 403)) {
    return RequestError.authRequired(data);
  }
  if (code === 'request_build_failed') return RequestError.invalidParams(data);
  return RequestError.internalError(data);
}

function acpStopReason(outcome: Pick<HostRunOutcome, 'code' | 'message' | 'limitReached' | 'failure'> & { status: string }) {
  if (outcome.code === 'token_limit') return 'max_tokens';
  if (outcome.status === 'completed') return outcome.limitReached ? 'max_turn_requests' : 'end_turn';
  if (outcome.status === 'cancelled' || (outcome.status === 'interrupted' && outcome.code === 'interrupted')) return 'cancelled';
  if (outcome.failure) throw acpRunFailure(outcome.failure);
  throw acpSdk().RequestError.internalError({ code: outcome.code, details: outcome.message ?? `Run ended with ${outcome.code}.` });
}

function toAcpUsage(snapshot: KodaXContextTokenSnapshot | undefined): PromptResponse['usage'] | undefined {
  const usage = snapshot?.usage;
  if (!usage) {
    return undefined;
  }

  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    ...(usage.cachedReadTokens !== undefined ? { cachedReadTokens: usage.cachedReadTokens } : {}),
    ...(usage.cachedWriteTokens !== undefined ? { cachedWriteTokens: usage.cachedWriteTokens } : {}),
    ...(usage.thoughtTokens !== undefined ? { thoughtTokens: usage.thoughtTokens } : {}),
  };
}

export class KodaXAcpServer implements Agent {
  private readonly provider: string;
  private readonly model?: string;
  private readonly effort?: KodaXWireReasoningEffort;
  private readonly planModeEffort?: KodaXWireReasoningEffort;
  private readonly thinking: boolean;
  private readonly reasoningMode: KodaXReasoningMode;
  private readonly repoIntelligence: ReturnType<typeof resolveRepoIntelligenceRuntimeConfig>;
  private readonly defaultPermissionMode: AcpPermissionMode;
  private readonly defaultCwd: string;
  private readonly hasFixedCwd: boolean;
  private readonly agentName: string;
  private readonly agentVersion: string;
  private readonly storage?: FileSessionStorage;
  private readonly runtimeReady?: Promise<KodaXRuntime>;
  /** The default: the shared Host over the v2 protocol. */
  private readonly hostReady?: Promise<AcpHost>;
  private readonly initialHostSettings: HostSettingsPatch;
  private readonly appendSystemPrompt?: string;
  private readonly logger: AcpLogger;
  private readonly events: AcpEventEmitter;
  private readonly configuredExtensions: string[];
  private readonly discoveredExtensions: Promise<string[]>;

  private connection: AgentSideConnection | null = null;
  private readonly sessions = new Map<string, KodaXAcpSessionState>();
  private extensionRuntime?: KodaXExtensionRuntime;
  private extensionRuntimeReady?: Promise<void>;
  private disposePromise?: Promise<void>;

  constructor(options: KodaXAcpServerOptions = {}) {
    const environmentProvider = process.env.KODAX_PROVIDER;
    const environmentEffort = process.env.KODAX_EFFORT;
    const config = prepareRuntimeConfig();
    const configWithExtensions = config as typeof config & { extensions?: unknown };
    this.provider = resolveRuntimeProviderSelection({
      explicitProvider: options.provider,
      environmentProvider,
      configuredProvider: config.provider,
      defaultProvider: KODAX_DEFAULT_PROVIDER,
    });
    this.model = resolveRuntimeModelSelection({
      explicitProvider: options.provider,
      environmentProvider,
      explicitModel: options.model,
      configuredProvider: config.provider,
      configuredModel: config.model,
    });
    const hasExplicitEffort = options.effort !== undefined
      || parseReasoningEffortEnv(environmentEffort).kind === 'value';
    this.effort = normalizeOptionalEffort(resolveRuntimeEffortSelection({
      explicitEffort: options.effort,
      environmentEffort,
      configuredEffort: config.effort,
    }), 'Configured effort');
    this.planModeEffort = hasExplicitEffort
      ? undefined
      : normalizeOptionalEffort(
          options.planModeEffort ?? config.planModeEffort,
          'Configured plan-mode effort',
        );
    this.thinking = options.thinking ?? config.thinking ?? false;
    this.reasoningMode = options.reasoningMode ?? config.reasoningMode ?? 'auto';
    this.repoIntelligence = resolveRepoIntelligenceRuntimeConfig();
    this.defaultPermissionMode = normalizeAcpPermissionMode(
      options.permissionMode ?? config.permissionMode,
      'accept-edits',
    );
    this.appendSystemPrompt = options.appendSystemPrompt;
    mergeInstructions(undefined, this.appendSystemPrompt, undefined);
    this.initialHostSettings = {
      ...(options.skillDirs ? { skillDirs: normalizeSkillDirs(options.skillDirs) } : {}),
      ...(options.provider !== undefined || environmentProvider?.trim() ? { provider: this.provider } : {}),
      ...(options.model !== undefined ? { model: options.model } : {}),
      // The Host keeps effort alone; the legacy flags become the effort they meant.
      ...(hasExplicitEffort ? { effort: this.effort ?? null }
        : options.reasoningMode !== undefined ? { effort: mapLegacyReasoningModeToEffortIntent(options.reasoningMode) }
          : options.thinking !== undefined ? { effort: options.thinking ? 'auto' : 'none' } : {}),
      ...(options.planModeEffort !== undefined ? { planModeEffort: options.planModeEffort } : {}),
      ...(options.permissionMode !== undefined ? { permissionMode: this.defaultPermissionMode } : {}),
      ...(process.env.KODAX_REPO_INTELLIGENCE !== undefined ? { repoIntelligenceMode: this.repoIntelligence.mode } : {}),
      ...(process.env.KODAX_REPO_INTELLIGENCE_TRACE !== undefined ? { repoIntelligenceTrace: this.repoIntelligence.trace } : {}),
    };
    const defaultCwd = path.resolve(options.cwd ?? process.cwd());
    const configuredExtensions = normalizeConfiguredExtensionPaths(configWithExtensions.extensions);
    const logger = new AcpLogger({
      level: resolveAcpLogLevel(options.logLevel ?? process.env.KODAX_ACP_LOG, 'info'),
    });
    const discoveredExtensionsPromise = options.runtime ? discoverAcpDefaultExtensions(logger) : Promise.resolve([]);

    this.defaultCwd = defaultCwd;
    this.hasFixedCwd = options.cwd !== undefined;
    this.agentName = options.agentName ?? 'kodax-acp-server';
    this.agentVersion = options.agentVersion ?? '0.0.0';
    if (options.storage && !options.runtime) throw new Error('ACP custom storage requires an explicitly injected Runtime.');
    this.storage = options.runtime ? options.storage ?? new FileSessionStorage() : undefined;
    this.logger = logger;
    this.runtimeReady = options.runtime ? Promise.resolve(options.runtime) : undefined;
    this.hostReady = this.runtimeReady ? undefined
      : ensureKodaXHostClient({ homeDir: options.homeDir, client: { name: this.agentName, version: this.agentVersion } })
        // ACP carries no provider keys of its own; the Host's settings decide.
        .then(client => ({ client, plane: createReplClientPlane(client, async () => undefined) }));
    this.configuredExtensions = configuredExtensions;
    this.discoveredExtensions = discoveredExtensionsPromise;
    this.events = new AcpEventEmitter({
      sinks: [
        ...(options.eventSinks ?? []),
        logger,
      ],
    });

    // Initialize extension runtime (non-blocking). Default/config extensions
    // share the same runtime as configured MCP so tool/capability surfaces stay
    // consistent across CLI, ACP, and desktop-style hosts.
    const mcpServers = config.mcpServers;
    const hasMcp = mcpServers && Object.values(mcpServers).some(
      (s) => (s.connect ?? 'lazy') !== 'disabled',
    );
    this.extensionRuntimeReady = (async () => {
      if (!options.runtime) return;
      const discoveredExtensions = await discoveredExtensionsPromise;
      const hasExtensions = discoveredExtensions.length > 0 || configuredExtensions.length > 0;
      if (!hasMcp && !hasExtensions) {
        return;
      }

      const rt = createExtensionRuntime({ config });
      if (hasMcp) {
        await registerConfiguredMcpCapabilityProvider(rt, mcpServers, {
          reverse: buildMcpReverseCapabilities({ cwd: defaultCwd }),
        });
      }
      await loadAcpExtensionGroups(rt, discoveredExtensions, configuredExtensions);
      rt.activate();
      this.extensionRuntime = rt;
    })().catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('ACP extension initialization failed: ' + message);
    });
  }

  attach(
    input: ReadableStream<Uint8Array>,
    output: WritableStream<Uint8Array>,
  ): AgentSideConnection {
    const { AgentSideConnection, ndJsonStream } = acpSdk();
    const stream = ndJsonStream(output, input);
    const connection = new AgentSideConnection(() => this, stream);
    this.connection = connection;
    const attachedThinking = this.effort === 'none' ? false : this.thinking;
    const attachedReasoningMode = this.effort === 'none' ? 'off' : this.reasoningMode;
    this.events.emit({
      type: 'server_attached',
      agent: this.agentName,
      version: this.agentVersion,
      provider: this.provider,
      model: this.model ?? '(default)',
      cwd: this.defaultCwd,
      permissionMode: this.defaultPermissionMode,
      reasoningMode: attachedReasoningMode,
      thinking: attachedThinking,
      fixedCwd: this.hasFixedCwd,
    });
    connection.signal.addEventListener('abort', () => {
      const activeSessions = this.sessions.size;
      this.events.emit({
        type: 'connection_closed',
        activeSessions,
      });
      void this.dispose();
    });
    return connection;
  }

  async waitForClose(): Promise<void> {
    await this.connection?.closed;
  }

  async dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise;
    }

    this.disposePromise = (async () => {
      for (const session of this.sessions.values()) {
        session.cancellationGeneration++;
        await this.abortSessionRuns(session);
      }

      const runtimes = new Set<KodaXExtensionRuntime>();
      for (const session of this.sessions.values()) {
        if (session.ownedExtensionRuntime) {
          runtimes.add(session.ownedExtensionRuntime);
          session.ownedExtensionRuntime = undefined;
        }
        session.extensionRuntime = undefined;
      }
      this.sessions.clear();
      this.connection = null;

      const ready = this.extensionRuntimeReady;
      this.extensionRuntimeReady = undefined;
      await ready?.catch(() => undefined);

      if (this.extensionRuntime) {
        runtimes.add(this.extensionRuntime);
        this.extensionRuntime = undefined;
      }

      await Promise.all([...runtimes].map((runtime) => runtime.dispose()));
      if (this.hostReady) await (await this.hostReady).client.close();
      if (this.runtimeReady) await shutdownDefaultLspService();
    })();

    return this.disposePromise;
  }

  async initialize(_params: InitializeRequest): Promise<InitializeResponse> {
    this.events.emit({
      type: 'initialize_completed',
      protocolVersion: acpSdk().PROTOCOL_VERSION,
    });
    return {
      protocolVersion: acpSdk().PROTOCOL_VERSION,
      agentInfo: {
        name: this.agentName,
        version: this.agentVersion,
      },
      agentCapabilities: {
        _meta: { kodax: { systemPrompt: { append: true } } },
        promptCapabilities: {
          embeddedContext: true,
          image: !!this.hostReady,
          audio: false,
        },
        ...(this.hostReady
          ? { loadSession: true, mcpCapabilities: { http: true, sse: true }, sessionCapabilities: { resume: {}, list: {} } }
          : { sessionCapabilities: {} }),
      },
    };
  }

  private sessionCwd(cwd: string): string {
    const requested = this.hasFixedCwd ? this.defaultCwd : cwd ?? this.defaultCwd;
    if (!path.isAbsolute(requested)) {
      throw acpSdk().RequestError.invalidParams({ cwd: requested }, 'Session cwd must be an absolute path.');
    }
    return path.resolve(requested);
  }

  async newSession(params: NewSessionRequest): Promise<NewSessionResponse> {
    const requestedCwd = this.sessionCwd(params.cwd);
    const clientMcpServers = params.mcpServers ?? [];
    const prompt = mergeInstructions(undefined, this.appendSystemPrompt, sessionInstructions(params._meta));
    const sessionId = this.hostReady
      ? await acpRequest(this.createHostDraft(requestedCwd, clientMcpServers, prompt))
      : randomUUID();
    const session: KodaXAcpSessionState = {
      sessionId,
      cwd: requestedCwd,
      permissionMode: this.defaultPermissionMode,
      activeRunIds: new Set(),
      cancellationGeneration: 0,
      runtimePrompt: this.runtimeReady ? prompt : undefined,
    };

    // If the client provides per-session MCP servers, keep that MCP runtime
    // session-owned and compose it with the already-activated global runtime.
    // Global extensions are not loaded again, so sidecar-style extensions stay
    // single-instance in the ACP process.
    if (this.runtimeReady && clientMcpServers.length > 0) {
      const converted = convertAcpMcpServers(clientMcpServers);
      const rt = createExtensionRuntime({});
      await registerConfiguredMcpCapabilityProvider(rt, converted, {
        reverse: buildMcpReverseCapabilities({ cwd: session.cwd }),
      }).catch((error) => {
        const msg = error instanceof Error ? error.message : String(error);
        this.logger.error('ACP per-session MCP init failed for ' + sessionId + ': ' + msg);
      });
      await this.extensionRuntimeReady;
      session.ownedExtensionRuntime = rt;
      session.extensionRuntime = this.extensionRuntime
        ? combineExtensionRuntimes(rt, this.extensionRuntime)
        : rt;
    }

    const configuration = await acpRequest(this.sessionConfiguration(session), sessionId);
    this.sessions.set(sessionId, session);
    this.events.emit({
      type: 'session_created',
      sessionId,
      cwd: session.cwd,
      permissionMode: session.permissionMode,
      mcpServers: clientMcpServers.length,
    });

    return { sessionId, ...configuration };
  }

  async unstable_listSessions({ cwd, cursor }: ListSessionsRequest): Promise<ListSessionsResponse> {
    if (!this.hostReady) throw acpSdk().RequestError.methodNotFound('session/list');
    if (cwd != null && !path.isAbsolute(cwd)) {
      throw acpSdk().RequestError.invalidParams({ details: 'Session list cwd must be an absolute path.' });
    }
    const { client } = await acpRequest(this.hostReady);
    const { items, nextCursor } = await acpRequest(client.call('session.list', {
      projectRoot: cwd ?? undefined, cursor: cursor ?? undefined,
    }));
    return { nextCursor, sessions: items.map(item => {
      const updated = item.lastMessageAt ?? item.createdAt;
      return { sessionId: item.id, cwd: path.resolve(item.executionCwd ?? item.workspaceRoot ?? item.gitRoot ?? this.defaultCwd),
        title: item.title, updatedAt: updated === undefined ? undefined : new Date(updated).toISOString() };
    }) };
  }

  async loadSession(params: LoadSessionRequest): Promise<LoadSessionResponse> {
    return acpRequest(this.reopenSession(params, true), params.sessionId);
  }

  async unstable_resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
    return acpRequest(this.reopenSession(params, false), params.sessionId);
  }

  private async reopenSession(params: ResumeSessionRequest, replay: boolean): Promise<LoadSessionResponse> {
    if (!this.hostReady) throw acpSdk().RequestError.methodNotFound(replay ? 'session/load' : 'session/resume');
    const { client } = await this.hostReady;
    const { sessionId } = params;
    const requested = this.sessionCwd(params.cwd);
    const { session: saved } = await client.call('session.get', { sessionId });
    const cwd = saved.executionCwd ?? saved.workspaceRoot ?? requested;
    const { policy } = await client.call('session.policy.get', { sessionId });
    const prompt = mergeInstructions(policy.prompt, this.appendSystemPrompt, sessionInstructions(params._meta));
    if (params.mcpServers !== undefined) {
      await client.call('session.mcpServers.update', { requestId: createRequestId(), sessionId,
        mcpServers: convertAcpMcpServers(params.mcpServers, cwd) });
    }
    if (prompt !== policy.prompt) {
      await client.call('session.policy.update', { requestId: createRequestId(), sessionId, policy: { ...policy, prompt } });
    }
    if (this.initialHostSettings.skillDirs) {
      await this.updateSessionSettings(sessionId, { skillDirs: this.initialHostSettings.skillDirs });
    }
    if (replay) {
      const updates = await readAcpHistory(client, sessionId, describeAcpTool);
      for (const update of updates) {
        if (!this.connection || this.connection.signal.aborted) throw new Error('ACP connection closed during history replay.');
        await this.connection.sessionUpdate({ sessionId, update });
      }
    }
    const session = this.sessions.get(sessionId) ?? { sessionId, cwd, activeRunIds: new Set<string>(),
      cancellationGeneration: 0, permissionMode: this.defaultPermissionMode };
    const configuration = await this.sessionConfiguration(session);
    this.sessions.set(sessionId, session);
    return configuration;
  }

  private async sessionConfiguration(session: KodaXAcpSessionState): Promise<LoadSessionResponse> {
    if (!this.hostReady) return { modes: buildModeState(session.permissionMode) };
    const { client } = await this.hostReady;
    const { sessionId } = session;
    const [{ state }, { items: skills }] = await Promise.all([
      readAcpConfig(client, sessionId, this.defaultPermissionMode), client.call('skill.list', { sessionId }),
    ]);
    await this.sendSessionUpdate({ sessionId, update: { sessionUpdate: 'available_commands_update', availableCommands: [
      { name: 'compact', description: 'Summarize the session context.', input: { hint: 'Optional focus instructions for compaction' } },
      ...skills.filter(skill => skill.userInvocable !== false).map(skill => ({
        name: `skill:${skill.name}`, description: skill.description, _meta: { kind: 'skill', scope: skill.source, path: skill.path },
        ...(skill.argumentHint ? { input: { hint: skill.argumentHint } } : {}),
      })),
    ] } });
    session.permissionMode = state.modes.currentModeId;
    session.sentConfigOptions = JSON.stringify(state.configOptions);
    session.observedConfig = undefined;
    return state;
  }

  async setSessionConfigOption(params: SetSessionConfigOptionRequest): Promise<SetSessionConfigOptionResponse> {
    return acpRequest(this.changeConfigOption(params), params.sessionId);
  }

  async unstable_setSessionModel(params: SetSessionModelRequest): Promise<SetSessionModelResponse> {
    if (!this.hostReady) throw acpSdk().RequestError.methodNotFound('session/set_model');
    await this.setSessionConfigOption({ sessionId: params.sessionId, configId: 'model', value: params.modelId });
    return {};
  }

  private async changeConfigOption({ sessionId, configId, value }: SetSessionConfigOptionRequest) {
    if (!this.hostReady) throw acpSdk().RequestError.methodNotFound('session/set_config_option');
    const session = this.requireSession(sessionId);
    const { client } = await this.hostReady;
    const { state, settings, revision } = await readAcpConfig(client, sessionId, this.defaultPermissionMode);
    const option = state.configOptions.find(item => item.id === configId);
    if (!option?.options.some(choice => 'value' in choice && choice.value === value)) {
      throw acpSdk().RequestError.invalidParams({ details: `Unknown session configuration option or value: ${configId}=${value}` });
    }

    let patch: HostSettingsPatch;
    if (configId === 'model') {
      const slash = value.indexOf('/');
      const provider = value.slice(0, slash);
      const model = value.slice(slash + 1);
      const { items } = await client.call('provider.reasoning.efforts', { provider, model });
      const effort = settings.effort === 'none' ? 'off' : settings.effort;
      patch = { provider, model, ...(effort && !items.includes(effort) ? { effort: null } : {}) };
    } else if (configId === 'thought_level') {
      patch = { effort: value === 'auto' ? null : value === 'off' ? 'none' : value };
    } else {
      patch = { permissionMode: parseSessionMode(value) };
    }
    await client.call('session.settings.update', { sessionId, requestId: createRequestId(), ifRevision: revision, patch });
    const { state: updated } = await readAcpConfig(client, sessionId, this.defaultPermissionMode);
    await this.publishMode(session, updated.modes.currentModeId);
    await this.sendSessionUpdate({ sessionId, update: { sessionUpdate: 'config_option_update', configOptions: updated.configOptions } });
    session.sentConfigOptions = JSON.stringify(updated.configOptions);
    session.observedConfig = undefined;
    return { configOptions: updated.configOptions };
  }

  async authenticate(): Promise<void> {
    return undefined;
  }

  async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
    const session = this.requireSession(params.sessionId);
    const nextMode = parseSessionMode(params.modeId);
    if (this.hostReady) {
      await this.setSessionConfigOption({ sessionId: params.sessionId, configId: 'mode', value: nextMode });
      return {};
    }
    const previousMode = session.permissionMode;
    if (session.runtimeSessionReady) {
      await session.runtimeSessionReady;
      await acpRequest(this.updateSessionSettings(session.sessionId, { permissionMode: nextMode }), session.sessionId);
    }
    session.permissionMode = nextMode;
    this.events.emit({
      type: 'session_mode_changed',
      sessionId: session.sessionId,
      from: previousMode,
      to: nextMode,
    });
    await this.sendSessionUpdate({
      sessionId: session.sessionId,
      update: {
        sessionUpdate: 'current_mode_update',
        currentModeId: nextMode,
      },
    });
    return {};
  }

  async prompt(params: PromptRequest): Promise<PromptResponse> {
    const session = this.requireSession(params.sessionId);
    const images = this.hostReady ? params.prompt.filter(block => block.type === 'image') : [];
    const promptText = extractPromptText(params.prompt) || (images.length ? '[Attached image]' : '');
    const compact = this.hostReady && params.prompt.every(block => block.type === 'text')
      ? /^\/compact(?:\s+([\s\S]+))?$/.exec(promptText) : null;
    const promptEffortOverride = resolvePromptEffortOverride(params);
    if (!promptText) {
      throw acpSdk().RequestError.invalidParams(
        { prompt: params.prompt },
        'Prompt must include at least one text or resource block with content.',
      );
    }
    const promptQueuedAt = Date.now();
    const cancellationGeneration = session.cancellationGeneration;

    const task = async (): Promise<PromptResponse> => {
      const promptStartedAt = Date.now();
      this.events.emit({
        type: 'prompt_started',
        sessionId: session.sessionId,
        messageId: params.messageId ?? null,
        chars: promptText.length,
        cwd: session.cwd,
        queueDelayMs: promptStartedAt - promptQueuedAt,
      });
      this.events.emit({
        type: 'prompt_preview',
        sessionId: session.sessionId,
        prompt: promptText,
      });

      let handle: RuntimeRunHandle | undefined;
      let permissionBridge: AcpRuntimePermissionBridge | undefined;
      try {
        if (compact && this.hostReady) {
          const { compacted, tokensBefore, tokensAfter } = await (await this.hostReady).client.call('session.compact', {
            requestId: params.messageId ?? createRequestId(), sessionId: session.sessionId, instructions: compact[1],
          });
          const status = compacted ? 'Compacted context' : 'No compaction needed';
          await this.sendTextChunk(session.sessionId, `${status} (${tokensBefore} → ${tokensAfter} tokens).`);
          this.events.emit({ type: 'prompt_finished', sessionId: session.sessionId, stopReason: 'end_turn',
            interrupted: false, durationMs: Date.now() - promptStartedAt });
          return { stopReason: 'end_turn', userMessageId: params.messageId ?? undefined };
        }
        // Ensure MCP is initialized before the first prompt.
        if (this.extensionRuntimeReady) {
          await this.extensionRuntimeReady;
        }
        if (!this.runtimeReady) return await this.promptThroughHost(session, params, promptText, images, promptEffortOverride, promptStartedAt, cancellationGeneration);
        await this.ensureRuntimeSession(session, promptText);
        const runtime = await this.runtimeReady;
        permissionBridge = this.createRuntimePermissionBridge(runtime, session);
        handle = await runtime.runs.start({
          sessionId: session.sessionId,
          prompt: promptText,
          permissionBroker: 'client',
          options: this.buildKodaXOptions(session, promptEffortOverride),
        });
        permissionBridge?.setRunId(handle.runId);
        session.activeRunIds.add(handle.runId);
        const { result, phase, terminal, error, failureDetail } = await handle.result;
        if (phase === 'failed' && error?.name === 'AbortError' && (!failureDetail || failureDetail.failureKind === 'provider_aborted')) throw error;
        if (error && !terminal && !failureDetail) throw error;
        if (phase === 'completed' && !result) throw new Error(`Runtime run ${handle.runId} ended without a coding result.`);
        const stopReason = acpStopReason({
          status: phase,
          code: terminal?.code ?? (result?.tokenLimitReached ? 'token_limit' : phase),
          message: terminal?.message ?? error?.message,
          limitReached: result?.limitReached,
          failure: failureDetail && { code: failureDetail.providerErrorCode, safeMessage: failureDetail.safeMessage,
            detail: failureDetail.detail, stage: failureDetail.stage, kind: failureDetail.failureKind,
            httpStatus: failureDetail.httpStatus, retryAfterMs: failureDetail.retryAfterMs, providerRequestId: failureDetail.requestId },
        });
        if (result) session.contextTokenSnapshot = result.contextTokenSnapshot;
        const usage = toAcpUsage(result?.contextTokenSnapshot);
        const timing = { sessionId: session.sessionId, durationMs: Date.now() - promptStartedAt };
        this.events.emit(!result && stopReason === 'cancelled' ? { type: 'prompt_cancelled', ...timing } : {
          type: 'prompt_finished', stopReason, interrupted: stopReason === 'cancelled' || stopReason === 'max_tokens', ...timing,
        });

        return {
          stopReason,
          userMessageId: params.messageId ?? undefined,
          ...(usage ? { usage } : {}),
        };
      } catch (error) {
        if (this.runtimeReady && error instanceof Error && error.name === 'AbortError') {
          this.events.emit({
            type: 'prompt_cancelled',
            sessionId: session.sessionId,
            durationMs: Date.now() - promptStartedAt,
          });
          return {
            stopReason: 'cancelled',
            userMessageId: params.messageId ?? undefined,
          };
        }

        const message = error instanceof Error ? error.message : String(error);
        this.events.emit({
          type: 'prompt_failed',
          sessionId: session.sessionId,
          durationMs: Date.now() - promptStartedAt,
          error: message,
        });
        throw acpRequestError(error, session.sessionId);
      } finally {
        if (handle) {
          session.activeRunIds.delete(handle.runId);
        }
        await permissionBridge?.close();
      }
    };

    // A native compaction must see the current Host occupancy, including an active ACP prompt.
    if (this.runtimeReady || compact) return task();
    const response = (session.promptTail ?? Promise.resolve()).then(() =>
      cancellationGeneration === session.cancellationGeneration ? task() : {
        stopReason: 'cancelled' as const, userMessageId: params.messageId ?? undefined,
      });
    // The caller receives rejection; the protocol chain must still admit later requests.
    session.promptTail = response.then(() => undefined, () => undefined);
    return response;
  }

  private async promptThroughHost(
    session: KodaXAcpSessionState,
    params: PromptRequest,
    text: string,
    images: ImageContent[],
    effortOverride: AcpPromptEffortOverride,
    startedAt: number,
    cancellationGeneration: number,
  ): Promise<PromptResponse> {
    const cancelledResponse: PromptResponse = { stopReason: 'cancelled', userMessageId: params.messageId ?? undefined };
    if (session.cancellationGeneration !== cancellationGeneration) return cancelledResponse;
    const { client, plane } = await this.hostReady!;
    if (session.cancellationGeneration !== cancellationGeneration) return cancelledResponse;
    if (effortOverride.kind === 'value') {
      await this.updateSessionSettings(session.sessionId, { effort: effortOverride.value ?? null });
    }
    if (session.cancellationGeneration !== cancellationGeneration) return cancelledResponse;
    const attachments = images.length ? await uploadAcpImages(client, session.sessionId, images) : undefined;
    if (session.cancellationGeneration !== cancellationGeneration) return cancelledResponse;
    const projection = await observeAcpClientPrompt(plane, session.sessionId,
      notification => this.sendSessionUpdate(notification),
      async request => toClientPermissionDecision(await this.requestPermissionFromClient(session,
        request.options.toolName, request.options.plan === undefined
          ? parsePermissionInputPreview(request.options.inputPreview) : { plan: request.options.plan }, request.options.toolCallId,
        request.options.diff), request.options),
      describeAcpTool, settings => this.applyHostSettings(session, settings));
    let runId: string | undefined;
    let runEnded = false;
    try {
      if (session.cancellationGeneration !== cancellationGeneration) return cancelledResponse;
      const { input } = await client.call('input.submit', { requestId: params.messageId ?? randomUUID(),
        sessionId: session.sessionId, text, delivery: 'immediate', attachments });
      runId = input.runId;
      if (!runId) throw new Error(`ACP input was ${input.state} without an executable Run.`);
      session.activeRunIds.add(runId);
      if (session.cancellationGeneration !== cancellationGeneration) await client.call('run.stop', { requestId: createRequestId(), runId });
      const run = await Promise.race([awaitHostRun(client, runId), projection.failed.then(error => { throw error; })]);
      runEnded = true;
      await projection.flush();
      const stopReason = acpStopReason(run.outcome!);
      const interrupted = stopReason === 'cancelled' || stopReason === 'max_tokens';
      this.events.emit({ type: 'prompt_finished', sessionId: session.sessionId,
        stopReason, interrupted, durationMs: Date.now() - startedAt });
      // The Run's own total; the Host does not hand its context snapshot to clients.
      const usage = run.outcome?.usage;
      return { stopReason, userMessageId: params.messageId ?? undefined, ...(usage ? { usage } : {}) };
    } catch (error) {
      if (runId && !runEnded) {
        try { await client.call('run.stop', { requestId: createRequestId(), runId }); }
        catch (stopError) { this.logger.error(`ACP could not stop Run ${runId} after failed delivery: ${String(stopError)}`); }
      }
      throw error;
    } finally {
      projection.close();
      if (runId) session.activeRunIds.delete(runId);
    }
  }

  private async ensureRuntimeSession(session: KodaXAcpSessionState, prompt: string): Promise<void> {
    session.runtimeSessionReady ??= (async () => {
      const runtime = await this.runtimeReady!;
      await runtime.sessions.create({ sessionId: session.sessionId, title: buildAcpSessionTitle(prompt),
        projectPath: session.cwd, gitRoot: session.cwd, surface: 'acp',
        ...(session.runtimePrompt ? { policy: { prompt: session.runtimePrompt } } : {}) });
      await runtime.sessions.updateSettings(session.sessionId, { permissionMode: session.permissionMode,
        ...(this.initialHostSettings.skillDirs ? { skillDirs: this.initialHostSettings.skillDirs } : {}) });
    })();
    try {
      await session.runtimeSessionReady;
    } catch (error) {
      session.runtimeSessionReady = undefined;
      throw error;
    }
  }

  private async createHostDraft(cwd: string, mcpServers: McpServer[], prompt?: AcpInstructions): Promise<string> {
    const { client } = await this.hostReady!;
    const { session } = await client.call('session.create', { requestId: createRequestId(),
      projectRoot: cwd, surface: 'acp', draft: true,
      ...(prompt ? { policy: { prompt } } : {}),
      ...(mcpServers.length ? { mcpServers: convertAcpMcpServers(mcpServers, cwd) } : {}) });
    if (Object.keys(this.initialHostSettings).length) await this.updateSessionSettings(session.id, this.initialHostSettings);
    return session.id;
  }

  /** `id` is the Host's id for the session; an embedded Runtime takes only the mode. */
  private async updateSessionSettings(id: string, patch: HostSettingsPatch): Promise<void> {
    if (this.runtimeReady) {
      const permissionMode = patch.permissionMode;
      if (permissionMode) await (await this.runtimeReady).sessions.updateSettings(id, { permissionMode });
      return;
    }
    await (await this.hostReady!).client.call('session.settings.update', { requestId: createRequestId(), sessionId: id, patch });
  }

  async cancel(params: { sessionId: string }): Promise<void> {
    const session = this.sessions.get(params.sessionId);
    this.events.emit({
      type: 'cancel_requested',
      sessionId: params.sessionId,
      active: (session?.activeRunIds.size ?? 0) > 0,
    });
    if (session) {
      session.cancellationGeneration++;
      await this.abortSessionRuns(session);
    }
  }

  private async abortSessionRuns(session: KodaXAcpSessionState): Promise<void> {
    if (session.activeRunIds.size === 0) return;

    const expectedRunId = session.activeRunIds.values().next().value;
    if (expectedRunId === undefined) return;
    if (session.stopRequest?.expectedRunId !== expectedRunId) {
      session.stopRequest = { expectedRunId, requestId: randomUUID() };
    }
    if (this.runtimeReady) {
      await (await this.runtimeReady).sessions.cancel({ sessionId: session.sessionId, ...session.stopRequest });
      return;
    }
    await (await this.hostReady!).client.call('session.cancel', { requestId: session.stopRequest.requestId,
      sessionId: session.sessionId, ifRunId: expectedRunId });
  }

  private requireSession(sessionId: string): KodaXAcpSessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw acpSdk().RequestError.resourceNotFound(sessionId);
    }
    return session;
  }

  private resolveSessionEffort(
    session: KodaXAcpSessionState,
    effortOverride: AcpPromptEffortOverride = { kind: 'absent' },
  ) {
    return effortOverride.kind === 'value'
      ? effortOverride.value
      : session.permissionMode === 'plan' && this.planModeEffort !== undefined
        ? this.planModeEffort
        : this.effort;
  }

  private async applyHostSettings(session: KodaXAcpSessionState, settings: ClientSessionSettings): Promise<void> {
    const observed = JSON.stringify([settings.permissionMode, settings.provider, settings.model, settings.effort]);
    if (observed === session.observedConfig) return;
    const { state } = await readAcpConfig((await this.hostReady!).client, session.sessionId, this.defaultPermissionMode);
    await this.publishMode(session, state.modes.currentModeId);
    const options = JSON.stringify(state.configOptions);
    if (options !== session.sentConfigOptions) {
      await this.sendSessionUpdate({ sessionId: session.sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions: state.configOptions } });
      session.sentConfigOptions = options;
    }
    session.observedConfig = observed;
  }

  private async publishMode(session: KodaXAcpSessionState, mode: AcpPermissionMode): Promise<void> {
    if (mode === session.permissionMode) return;
    const previousMode = session.permissionMode;
    session.permissionMode = mode;
    this.events.emit({ type: 'session_mode_changed', sessionId: session.sessionId, from: previousMode, to: mode });
    await this.sendSessionUpdate({ sessionId: session.sessionId,
      update: { sessionUpdate: 'current_mode_update', currentModeId: mode } });
  }

  private buildKodaXOptions(
    session: KodaXAcpSessionState,
    effortOverride: AcpPromptEffortOverride = { kind: 'absent' },
  ): KodaXOptions {
    const effort = this.resolveSessionEffort(session, effortOverride);
    return {
      provider: this.provider,
      model: this.model,
      effort,
      thinking: effort === 'none' ? false : this.thinking,
      reasoningMode: effort === 'none' ? 'off' : this.reasoningMode,
      // Per-session runtime (from client MCP servers) takes precedence over global.
      extensionRuntime: session.extensionRuntime ?? this.extensionRuntime,
      session: {
        id: session.sessionId,
        storage: this.storage,
      },
      context: {
        gitRoot: session.cwd,
        executionCwd: session.cwd,
        contextTokenSnapshot: session.contextTokenSnapshot,
      },
      events: {
        onTextDelta: (text) => {
          this.dispatchNotification(
            'assistant text chunk',
            session.sessionId,
            this.sendTextChunk(session.sessionId, text),
          );
        },
        onThinkingDelta: (text) => {
          this.dispatchNotification(
            'thinking chunk',
            session.sessionId,
            this.sendSessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'agent_thought_chunk',
                content: { type: 'text', text },
              },
            }),
          );
        },
        onToolUseStart: (tool) => {
          this.dispatchNotification(
            'tool call start',
            session.sessionId,
            this.sendSessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: tool.id,
                title: tool.name,
                kind: acpToolKind(tool.name),
                rawInput: tool.input,
                status: 'pending',
              },
            }),
          );
        },
        onToolResult: (result) => {
          this.dispatchNotification(
            'tool call update',
            session.sessionId,
            this.sendSessionUpdate({
              sessionId: session.sessionId,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: result.id,
                title: result.name,
                status: isToolResultFailure(result.content) ? 'failed' : 'completed',
                rawOutput: result.content,
                locations: acpLocations(toolResultFileChange(result.toolResult)),
              },
            }),
          );
        },
        onRepoIntelligenceTrace: (event) => {
          this.events.emit({
            type: 'repo_intelligence_trace',
            sessionId: session.sessionId,
            stage: event.stage,
            summary: event.summary,
            mode: event.capability?.mode,
            engine: event.capability?.engine,
            status: event.capability?.status,
            cacheHit: event.trace?.cacheHit,
            capsuleEstimatedTokens: event.trace?.capsuleEstimatedTokens,
          });
        },
        onError: (error) => this.logger.error(`ACP Runtime error for ${session.sessionId}: ${error.message}`),
      },
    };
  }

  /**
   * Adapts Host permission escalations onto the ACP permission dialog.
   * Boundary: ACP 0.15 has no elicitation reverse request, so non-permission
   * interactions raised during an ACP run (MCP form/url elicitation,
   * user-input questions) stay Host-side pending interactions — answerable by
   * any other client of this Host — and settle via the interaction phase
   * timeout in a pure ACP-only connection rather than an ACP dialog.
   */
  private createRuntimePermissionBridge(
    runtime: KodaXRuntime,
    session: KodaXAcpSessionState,
  ): AcpRuntimePermissionBridge {
    const buffered: RuntimePermissionRequest[] = [];
    let activeRunId: string | undefined;
    let chain = Promise.resolve();
    const enqueue = (request: RuntimePermissionRequest): void => {
      chain = chain
        .then(() => this.respondToRuntimePermission(session, request))
        .catch((error: unknown) => {
          this.logger.error(
            `ACP Runtime permission bridge failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        });
    };
    const subscription = runtime.events.subscribe(
      { sessionId: session.sessionId, type: 'permission.requested' },
      (event) => {
        const request = runtimePermissionRequestFromEvent(event);
        if (!request) return;
        if (activeRunId === undefined) {
          buffered.push(request);
        } else if (request.runId === activeRunId) {
          enqueue(request);
        }
      },
    );
    return {
      setRunId(runId) {
        activeRunId = runId;
        for (const request of buffered.splice(0)) {
          if (request.runId === runId) enqueue(request);
        }
      },
      async close() {
        subscription.close();
        await chain;
      },
    };
  }

  private async respondToRuntimePermission(
    session: KodaXAcpSessionState,
    request: RuntimePermissionRequest,
  ): Promise<void> {
    this.events.emit({
      type: 'tool_permission_evaluated',
      sessionId: session.sessionId,
      tool: request.toolName,
      toolId: request.toolCallId ?? null,
      permissionMode: session.permissionMode,
    });
    // FEATURE_298 T19 — permission answers travel the product Interaction
    // face; the pending request and its grant suggestions are the same
    // objects the face serves to every other client of this Host. The ACP
    // dialog races the Host settlement so a stale dialog never keeps a
    // finished run's prompt response pending.
    if (!this.runtimeReady) throw new Error('Runtime permission callbacks require explicit ACP embedding.');
    const runtime = await this.runtimeReady;
    const settlement = watchRuntimePermissionSettlement(runtime, request);
    let dialogDecision: AcpPermissionDecision;
    try {
      const winner = await Promise.race([
        this.requestPermissionFromClient(
          session,
          request.toolName,
          request.plan === undefined ? parsePermissionInputPreview(request.inputPreview) : { plan: request.plan },
          request.toolCallId,
          request.diff,
        ),
        settlement.settled.then(() => null),
      ]);
      if (winner === null) {
        this.logger.error(
          `ACP permission request for ${request.toolName} was settled host-side before the ACP client answered; the run's own settlement governs.`,
        );
        return;
      }
      dialogDecision = winner;
    } finally {
      settlement.close();
    }
    const result = await runtime.interactions.respond(request.id, {
      kind: 'permission',
      decision: toClientPermissionDecision(dialogDecision, request),
    });
    if (!result.accepted) {
      // Another window answered first or the request expired; the run's own
      // settlement governs — nothing further for this bridge to do.
      this.logger.error(
        `ACP permission answer for ${request.toolName} was not accepted (${result.status}).`,
      );
    }
  }

  private async requestPermissionFromClient(
    session: KodaXAcpSessionState,
    toolName: string,
    input: Record<string, unknown>,
    toolId?: string,
    change?: { readonly path: string },
  ): Promise<AcpPermissionDecision> {
    if (!this.connection) {
      this.events.emit({
        type: 'tool_permission_resolved',
        sessionId: session.sessionId,
        tool: toolName,
        toolId: toolId ?? null,
        outcome: 'request_failed_disconnected',
      });
      return {
        allowed: false,
        override: '[Cancelled] ACP client is disconnected, so the permission request could not be completed.',
      };
    }

    const permissionOptions: PermissionOption[] = [
      {
        optionId: 'allow_once',
        kind: 'allow_once',
        name: 'Allow once',
      },
      {
        optionId: 'allow_always',
        kind: 'allow_always',
        name: 'Always allow',
      },
      {
        optionId: 'reject_once',
        kind: 'reject_once',
        name: 'Reject',
      },
    ];

    const toolCall: ToolCallUpdate = {
      toolCallId: toolId ?? randomUUID(),
      title: toolName,
      kind: acpToolKind(toolName),
      rawInput: input,
      ...(toolName === 'exit_plan_mode' && typeof input.plan === 'string'
        ? { content: [{ type: 'content' as const, content: { type: 'text' as const, text: input.plan } }] } : {}),
      locations: acpLocations(change),
      status: 'pending',
    };

    let response: RequestPermissionResponse;
    this.events.emit({
      type: 'permission_requested',
      sessionId: session.sessionId,
      tool: toolName,
      toolId: toolCall.toolCallId,
    });
    try {
      response = await this.connection.requestPermission({
        sessionId: session.sessionId,
        toolCall,
        options: permissionOptions,
      });
    } catch (error) {
      this.events.emit({
        type: 'tool_permission_resolved',
        sessionId: session.sessionId,
        tool: toolName,
        toolId: toolCall.toolCallId,
        outcome: 'request_failed_incomplete',
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        allowed: false,
        override: '[Cancelled] ACP client did not complete the permission request. Operation failed closed.',
      };
    }

    if (response.outcome.outcome !== 'selected') {
      this.events.emit({
        type: 'tool_permission_resolved',
        sessionId: session.sessionId,
        tool: toolName,
        toolId: toolCall.toolCallId,
        outcome: 'request_dismissed',
      });
      return {
        allowed: false,
        override: '[Cancelled] Operation cancelled by user',
      };
    }

    if (response.outcome.optionId === 'reject_once') {
      this.events.emit({
        type: 'tool_permission_resolved',
        sessionId: session.sessionId,
        tool: toolName,
        toolId: toolCall.toolCallId,
        outcome: 'request_rejected',
      });
      return {
        allowed: false,
        override: '[Cancelled] Operation cancelled by user',
      };
    }

    this.events.emit({
      type: 'tool_permission_resolved',
      sessionId: session.sessionId,
      tool: toolName,
      toolId: toolCall.toolCallId,
      outcome: 'request_granted',
      remember: response.outcome.optionId === 'allow_always',
    });
    return {
      allowed: true,
      ...(response.outcome.optionId === 'allow_always' ? { remember: true } : {}),
    };
  }

  /**
   * FEATURE_298 T19 — ACP `agent_message_chunk` is an append-only stream: the
   * protocol has no way to express output replacement, so revised or re-sent
   * assistant text arrives as additional chunks within the connection. A new
   * connection starts from persisted session state, not a replay — transient
   * chunks, thought deltas, and tool-status updates observed by an earlier
   * client are not recreated by a later snapshot.
   */
  private async sendTextChunk(sessionId: string, text: string): Promise<void> {
    await this.sendSessionUpdate({
      sessionId,
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      },
    });
  }

  private async sendSessionUpdate(notification: SessionNotification): Promise<void> {
    if (!this.connection || this.connection.signal.aborted) {
      return;
    }
    await this.connection.sessionUpdate(notification);
  }

  private dispatchNotification(label: string, sessionId: string, operation: Promise<void>): void {
    void operation.catch((error) => {
      if (!this.connection || this.connection.signal.aborted) {
        return;
      }

      const message = error instanceof Error ? error.message : String(error);
      this.events.emit({
        type: 'notification_failed',
        sessionId,
        label,
        error: message,
      });
    });
  }
}

export async function runAcpServer(options: KodaXAcpServerOptions = {}): Promise<void> {
  const server = new KodaXAcpServer(options);
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  server.attach(input, output);
  try {
    await server.waitForClose();
  } finally {
    await server.dispose();
  }
}
