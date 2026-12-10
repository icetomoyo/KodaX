/**
 * Command system type definitions.
 */

import type {
  KodaXSessionLineage,
  WorkflowProcessSource,
} from '@kodax-ai/agent';
import type {
  AgentsFile,
  KodaXAgentMode,
  KodaXRepoIntelligenceMode,
  KodaXOptions,
  KodaXResult,
  KodaXReasoningMode,
  KodaXSkillInvocationContext,
} from '@kodax-ai/coding';
import type {
  ClientCapabilityProbeResult, ClientCommandInfo, ClientCommandResult, ClientCommandService,
  ClientConfig, ClientEffectiveExecutionConfig, ClientLineageSummary, ClientLoadedExtension,
  ClientMcpServerStatus, ClientMcpTool, ClientModelCatalog, ClientModelSelection, ClientProviderInfo,
  ClientReviewInput, ClientReviewService, ClientSession, ClientSessionFilter, ClientSessionSettings, ClientSessionSummary,
} from '@kodax-ai/coding/client-contract';
import type * as readline from 'readline';
import type { InteractiveContext } from '../interactive/context.js';
import type { PermissionMode } from '../permission/types.js';
import type { UIContext } from '../ui/context.js';

export type CommandSource = 'builtin' | 'extension' | 'skill' | 'prompt';

export type CommandPriority = 'critical' | 'high' | 'medium' | 'low';

export interface CommandHook {
  matcher?: string;
  command: string;
}

export interface CommandHooks {
  SessionStart?: CommandHook[];
  UserPromptSubmit?: CommandHook[];
  PreToolUse?: CommandHook[];
  PostToolUse?: CommandHook[];
  Stop?: CommandHook[];
  SubagentStop?: CommandHook[];
  Notification?: CommandHook[];
}

export interface CommandExecutionMetadata {
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
  hooks?: CommandHooks;
  frontmatter?: Record<string, unknown>;
}

export interface CurrentConfig {
  /** Present on Host-bound displays; omitted values remain unknown rather than local defaults. */
  hostSettings?: ClientSessionSettings;
  provider: string;
  model?: string;
  effort?: string;
  effortOverride?: boolean;
  planModeEffort?: string;
  thinking: boolean;
  reasoningMode: KodaXReasoningMode;
  agentMode: KodaXAgentMode;
  /** The Session's work surface, plus `script`: the retired name the entry layer sends as coding with its script-only tool mode. */
  workMode?: ClientSessionSettings['workMode'] | 'script';
  /** What the Host last reported (or user selected via /script) for tool orchestration. */
  toolMode?: ClientSessionSettings['toolMode'];
  permissionMode: PermissionMode;
  repoIntelligenceMode?: KodaXRepoIntelligenceMode;
  repoIntelligenceTrace?: boolean;
  /** FEATURE_102 Phase 3 — cross-provider child fallback chain. */
  fallbackProviders?: string[];
}

export type RuntimeSurfaceMode = 'embedded' | 'daemon';

export interface RuntimeSurfaceStatus {
  readonly mode: RuntimeSurfaceMode;
  readonly runtimeId: string;
  readonly profile: string;
  readonly startedAt?: string;
  readonly endpoint?: string;
  readonly health?: string;
  readonly sessions?: number;
  readonly runs?: number;
  readonly activeRuns?: number;
  readonly queuedRuns?: number;
  readonly pendingPermissions?: number;
  readonly workflows?: number;
  /** Host problems the user should act on, such as A2A serving that could not start. */
  readonly notices?: readonly string[];
}

export type SessionLoadStatus = 'loaded' | 'missing' | 'blocked';
export type SessionBranchSwitchStatus = 'switched' | 'missing' | 'blocked';
export type SessionForkStatus = 'forked' | 'failed' | 'blocked';
export type SessionRewindStatus = 'rewound' | 'failed' | 'blocked';
export type SessionRecoverStatus = 'recovered' | 'empty' | 'failed' | 'blocked';

/**
 * FEATURE_298 T34 — goal persistence is Host-owned: the command plane
 * sends the session id and objective; lineage mutation and journal
 * writes happen inside the Host. Unbound REPLs keep the local
 * appendGoalEntry + saveSession path (standalone capability).
 */
export interface SessionGoalBinding {
  read(sessionId: string): Promise<import('@kodax-ai/agent').KodaXGoalState | null>;
  create(input: {
    readonly sessionId: string;
    readonly objective: string;
    readonly tokenBudget?: number;
  }): Promise<import('@kodax-ai/agent').KodaXGoalState>;
  pause(sessionId: string): Promise<import('@kodax-ai/agent').KodaXGoalState>;
  resume(sessionId: string): Promise<import('@kodax-ai/agent').KodaXGoalState>;
  clear(sessionId: string): Promise<void>;
}

export type SessionTurnResolution =
  | { readonly status: 'ready'; readonly ref: string; readonly index: number; readonly excerpt: string; readonly hasLaterTurn: boolean }
  | { readonly status: 'unavailable'; readonly reason: string };

/**
 * FEATURE_298 T34 — session-command mutations are Host-owned: the surface
 * sends ids/selectors only and reads the resulting Host projections;
 * unbound REPLs keep the direct SessionStorage paths (standalone).
 */
export interface SessionCommandBinding {
  list?(filter?: ClientSessionFilter): Promise<readonly ClientSessionSummary[]>;
  read?(sessionId: string): Promise<ClientSession>;
  getSettings?(sessionId: string): Promise<ClientSessionSettings>;
  readLineage?(sessionId: string): Promise<ClientLineageSummary | null>;
  delete(sessionId: string): Promise<void>;
  deleteAll(input: { readonly gitRoot?: string }): Promise<void>;
  /** Returns false when no lineage entry matches the selector. */
  setActiveEntry(input: {
    readonly sessionId: string;
    readonly selector: string;
    readonly summarizeCurrentBranch?: boolean;
  }): Promise<boolean>;
  /** Returns false when no lineage entry matches the selector. */
  setLabel(input: {
    readonly sessionId: string;
    readonly selector: string;
    readonly label?: string;
  }): Promise<boolean>;
  /** Names the turn a transcript row belongs to, for fork and rewind on a selected row. */
  resolveTurn?(input: {
    readonly sessionId: string;
    readonly itemId: string;
  }): Promise<SessionTurnResolution>;
  /** Returns the new session id, or undefined when the fork failed. */
  fork(input: {
    readonly sessionId: string;
    readonly selector?: string;
    /** A ref from resolveTurn: keeps the conversation up to the end of that turn. */
    readonly turn?: string;
  }): Promise<string | undefined>;
  /** Returns false when the rewind failed. A stale `turn` throws `resync_required`. */
  rewind(input: {
    readonly sessionId: string;
    readonly selector?: string;
    readonly expectedHead?: string | null;
    /** A ref from resolveTurn: goes back to the end of that turn. */
    readonly turn?: string;
  }): Promise<boolean>;
  /** Recovers into a fresh Host-derived seed session; returns its id. */
  recover(input: {
    readonly sessionId: string;
    readonly reason?: string;
  }): Promise<string | undefined>;
  /** Creates a draft Session the Host names; returns its id. */
  create(input: {
    readonly title: string;
    readonly gitRoot?: string;
    readonly projectPath?: string;
    readonly surface: string;
  }): Promise<string>;
}

/**
 * FEATURE_298 T34 — manual compaction is a Host session command: the Host
 * replays its journal through the compaction domain and persists the
 * result; the REPL only refreshes its display context. A compaction that
 * fails rejects; `compacted: false` means there was nothing to compact.
 */
export interface SessionCompactBinding {
  compact(input: {
    readonly sessionId: string;
    readonly customInstructions?: string;
  }): Promise<{
    readonly compacted: boolean;
    readonly tokensBefore: number;
    readonly tokensAfter: number;
  }>;
}

/**
 * What the Host reports about its extensions: the modules it loaded and the
 * failures they met. The commands and tools they add are listed with the
 * Host's other commands and tools.
 */
export interface HostExtensionsReport {
  readonly active: boolean;
  readonly extensions: readonly ClientLoadedExtension[];
  readonly failures: readonly { readonly stage: string; readonly target: string; readonly message: string }[];
}

interface CommandCatalog {
  providers(): Promise<readonly ClientProviderInfo[]>;
  models(filter?: { readonly provider?: string }): Promise<readonly ClientModelCatalog[]>;
  reasoningEfforts(input: ClientModelSelection): Promise<readonly string[]>;
}

export interface CommandCallbacks {
  config?: {
    read(): Promise<ClientConfig>;
    readEffective(): Promise<ClientEffectiveExecutionConfig>;
    patch(patch: { [K in keyof ClientConfig]?: ClientConfig[K] | null }): Promise<ClientConfig>;
    reload(): Promise<{ readonly ok: true; readonly config: ClientConfig }>;
  };
  catalog?: CommandCatalog;
  commandClient?: ClientCommandService;
  listHostCommands?: (workspaceRoot: string) => Promise<readonly ClientCommandInfo[]>;
  inspectExtensions?: () => Promise<HostExtensionsReport>;
  mcp?: {
    status(): Promise<readonly ClientMcpServerStatus[]>;
    listTools(filter?: { readonly server?: string; readonly forceRefresh?: boolean }): Promise<readonly {
      readonly serverId: string; readonly tools: readonly ClientMcpTool[]; readonly cachedAt?: string;
    }[]>;
  };
  /** Host-owned reasoning-effort probing; unbound keeps the local provider path. */
  providerCapabilities?: Pick<CommandCatalog, 'reasoningEfforts'> & {
    probeReasoningEfforts(input: ClientModelSelection & { readonly efforts: readonly string[] }): Promise<readonly ClientCapabilityProbeResult[]>;
    forgetCapabilities(input?: { readonly provider?: string; readonly model?: string }): Promise<void>;
  };
  startReview?: ClientReviewService['start'];
  reviewAgentsLean?: (input: Omit<ClientReviewInput, 'args'>) => Promise<ClientCommandResult>;
  exit: () => void | Promise<void>;
  /**
   * False when exiting should wait one more request: the user was just told
   * that exiting stops the background work still running on a Host that ends
   * with its clients.
   */
  confirmExit?: () => Promise<boolean>;
  /** Compaction supplies authoritative lineage; ordinary saves may omit it. */
  saveSession: (compactionLineage?: KodaXSessionLineage) => Promise<void>;
  /** FEATURE_298 T34 — Host-owned goal plane; unbound keeps the local lineage path. */
  readonly goal?: SessionGoalBinding;
  /**
   * FEATURE_298 T34 — after a bound session mutation, re-read the lineage
   * the Host just wrote so local display and the embedded goal runtime
   * stay coherent without a second writer.
   */
  readonly refreshSessionLineage?: () => Promise<KodaXSessionLineage | undefined>;
  /** FEATURE_298 T34 — Host-owned manual compaction; unbound compacts locally. */
  readonly compactSession?: SessionCompactBinding;
  /** Starts an empty session where the current one works, or in `workspace` when given. */
  startNewSession?: (workspace?: string) => void | Promise<void>;
  loadSession: (id: string) => Promise<SessionLoadStatus>;
  listSessions: () => Promise<void | CommandResultData>;
  /** Clear presentation only. Commands own changes to messages/token state. */
  clearHistory: () => void;
  printHistory: () => void | CommandResultData | Promise<void | CommandResultData>;
  switchProvider?: (provider: string, model?: string) => void | Promise<void>;
  setEffort?: (effort?: string) => void | Promise<void>;
  setReasoningMode?: (mode: KodaXReasoningMode) => void | Promise<void>;
  setAgentMode?: (mode: KodaXAgentMode) => void | Promise<void>;
  setWorkMode?: (mode: NonNullable<ClientSessionSettings['workMode']> | 'script') => void | Promise<void>;
  setToolMode?: (mode: NonNullable<ClientSessionSettings['toolMode']>) => void | Promise<void>;
  setPermissionMode?: (mode: PermissionMode) => void | Promise<void>;
  setRepoIntelligenceRuntime?: (update: {
    mode?: KodaXRepoIntelligenceMode;
    trace?: boolean;
  }) => void | Promise<void>;
  deleteSession?: (id: string) => Promise<void>;
  deleteAllSessions?: () => Promise<void>;
  createKodaXOptions?: () => KodaXOptions;
  executeToolInvocation?: (invocation: { name: string; input: Record<string, unknown> }, prompt: string) => Promise<KodaXResult>;
  /** Opens a path in the host's external editor/file browser. */
  openExternalPath?: (targetPath: string) => Promise<void>;
  reloadAgentsFiles?: () => Promise<AgentsFile[]>;
  confirm?: (message: string) => Promise<boolean>;
  readline?: readline.Interface;
  onWorkflowBuilderEvent?: (event: {
    readonly stage: string;
    readonly message: string;
  }) => void;
  onWorkflowRunMessage?: (event: {
    readonly type: 'info' | 'success' | 'error' | 'event' | 'assistant';
    readonly text: string;
    readonly final?: boolean;
  }) => void;
  onWorkflowRunUpdate?: (event: {
    readonly runId: string;
    readonly workflow: string;
    readonly status: 'running' | 'completed' | 'failed' | 'stopped';
    readonly phase?: string;
    readonly phaseIndex?: number;
    readonly phaseTotal?: number;
    readonly startedAt?: number;
    readonly elapsedMs?: number;
    readonly activeAgents: readonly string[];
    readonly totalSpawned: number;
    readonly plannedAgents?: number;
    readonly agentCap?: number;
    readonly tokenBudgetSpent?: number;
    readonly tokenBudgetTotal?: number;
    readonly completedAgents: number;
    readonly failedAgents: number;
    readonly stoppedAgents: number;
    readonly message?: string;
    readonly locale?: 'en' | 'zh';
  }) => void;
  startCompacting?: () => void;
  stopCompacting?: () => void;
  /**
   * Fired by `/compact` after a successful manual compaction so the UI
   * layer can update its live token count (mirrors the agent-runtime
   * `onCompactStats` for auto-compaction). Without this, the status bar
   * keeps showing the pre-compact `liveTokenCount` because that field
   * outranks `context.contextTokenSnapshot` in the cascade.
   */
  onCompactStats?: (info: { tokensBefore: number; tokensAfter: number }) => void;
  printSessionTree?: () => Promise<void>;
  switchSessionBranch?: (selector: string) => Promise<SessionBranchSwitchStatus>;
  labelSessionBranch?: (selector: string, label?: string) => Promise<boolean>;
  forkSession?: (selector?: string) => Promise<SessionForkStatus>;
  renameSession?: (title?: string) => Promise<{
    readonly title: string;
    readonly titleSource?: 'first_input' | 'generated' | 'custom';
  }>;
  recoverSession?: (prompt?: string) => Promise<SessionRecoverStatus>;
  rewindSession?: (selector?: string) => Promise<SessionRewindStatus>;
  getCostReport?: () => string | null;
  getRuntimeStatus?: () => Promise<RuntimeSurfaceStatus | undefined>;
  getSessionStatus?: () => Promise<{ messageCount?: number; tokens?: number }>;
  /** The newest assistant reply in full, from the Host; a bound client keeps no transcript of its own. */
  readLastAssistantReply?: () => Promise<string | undefined>;
  /** Canonical host parser used by `/setup` for the root-owned A2A schema. */
  validateSetupA2AConfig?: (value: unknown) => unknown;
  /** Root-owned sandbox activation because ASRT is distributed by the host package. */
  prepareSetupSandbox?: () => Promise<{
    readonly status: 'ready' | 'cancelled' | 'unavailable';
    readonly lines: readonly string[];
  }>;
  /** Explicit read-only `/sandbox` probe. Ordinary startup never calls it. */
  inspectSandbox?: () => Promise<{
    readonly ready: boolean;
    readonly platform: string;
    readonly version: string;
    readonly backend: string;
    readonly diagnostics: readonly string[];
    readonly guidance: readonly string[];
  }>;
  /**
   * FEATURE_298 T22 — Host-owned workflow control plane. When present,
   * run/control operations (list/get/pause/resume/stop/start) route to the
   * Host manager so every client of the same Host sees the same work.
   */
  workflows?: WorkflowHostControl;
  /** The Session's background work on the Host: listed, and stopped one item at a time or all at once. */
  background?: {
    list(): Promise<readonly import('../ui/client-plane.js').ClientBackgroundItem[]>;
    stop(item?: import('../ui/client-plane.js').ClientBackgroundItem): Promise<number>;
  };
  ui: UIContext;
}

export interface CommandResultData {
  startedRunId?: string;
  success?: boolean;
  message?: string;
  data?: unknown;
  skillContent?: string;
  invocation?: CommandInvocationRequest;
  workflow?: CommandWorkflowInvocationRequest;
}

export function clientCommandResult(
  result: ClientCommandResult,
): CommandResultData {
  const message = result.message !== undefined ? { message: result.message } : {};
  return result.kind === 'started'
    ? { startedRunId: result.runId, ...message }
    : { success: result.success, ...message };
}

export interface CommandInvocationRequest extends CommandExecutionMetadata {
  prompt: string;
  source: 'skill' | 'prompt' | 'extension';
  displayName: string;
  path?: string;
  skillInvocation?: KodaXSkillInvocationContext;
  /** Trusted host marker set only by an explicit Workflow command. */
  workflowIntent?: 'explicit';
}

export interface CommandWorkflowInvocationRequest {
  request: string;
  source: 'command' | 'natural-language';
  displayName: string;
  processSource?: WorkflowProcessSource;
  builtin?: {
    name: string;
    args: unknown;
  };
}

export type CommandResult = boolean | CommandResultData;

export type CommandHandler = (
  args: string[],
  context: InteractiveContext,
  callbacks: CommandCallbacks,
  currentConfig: CurrentConfig
) => Promise<CommandResult | void>;

/** The `/help` sections, in display order. Every user-facing built-in command names one. */
export const HELP_CATEGORIES = [
  'General', 'Session', 'Permission', 'Settings', 'Tasks', 'Skills and Memory', 'Integrations',
] as const;
export type CommandCategory = typeof HELP_CATEGORIES[number];

export interface CommandDefinition {
  name: string;
  aliases?: string[];
  description: string;
  category?: CommandCategory;
  usage?: string;
  detailedHelp?: (args?: readonly string[]) => void;
  handler: CommandHandler;
  source?: CommandSource;
  priority?: CommandPriority;
  location?: 'user' | 'project' | 'path';
  path?: string;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
  hooks?: CommandHooks;
  frontmatter?: Record<string, unknown>;
}

export interface CommandInfo {
  name: string;
  aliases?: string[];
  description: string;
  category?: CommandCategory;
  source: CommandSource;
  usage?: string;
  priority?: CommandPriority;
  location?: 'user' | 'project' | 'path';
  path?: string;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
}

/**
 * Legacy command shape used by the existing REPL command table.
 */
export interface Command {
  name: string;
  aliases?: string[];
  description: string;
  category?: CommandCategory;
  usage?: string;
  handler: CommandHandler;
  detailedHelp?: (args?: readonly string[]) => void;
  source?: CommandSource;
  priority?: CommandPriority;
  location?: 'user' | 'project' | 'path';
  path?: string;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
  allowedTools?: string;
  context?: 'fork';
  agent?: string;
  argumentHint?: string;
  model?: string;
  hooks?: CommandHooks;
  frontmatter?: Record<string, unknown>;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function deriveArgumentHintFromUsage(usage: string | undefined, name: string): string | undefined {
  if (!usage) {
    return undefined;
  }

  const normalizedUsage = usage.trim();
  if (!normalizedUsage.startsWith('/')) {
    return undefined;
  }

  const prefixPattern = new RegExp(`^/${escapeRegExp(name)}(?:\\s+)?`, 'i');
  const derivedHint = normalizedUsage.replace(prefixPattern, '').trim();
  return derivedHint.length > 0 ? derivedHint : undefined;
}

export function toCommandDefinition(
  cmd: Command,
  source: CommandSource = 'builtin'
): CommandDefinition {
  return {
    ...cmd,
    source: cmd.source ?? source,
    userInvocable: cmd.userInvocable ?? true,
    disableModelInvocation: cmd.disableModelInvocation ?? false,
    argumentHint: cmd.argumentHint ?? deriveArgumentHintFromUsage(cmd.usage, cmd.name),
  };
}

export interface WorkflowHostControl {
  start(input: {
    readonly sessionId?: string;
    readonly projectRoot: string;
    readonly source:
      | { readonly kind: 'inline'; readonly manifest: unknown; readonly source: string }
      | { readonly kind: 'request'; readonly request: string }
      | { readonly kind: 'name'; readonly name: string };
    readonly args?: unknown;
    readonly provider?: string;
    readonly model?: string;
    /** FEATURE_298 T22 — serializable run lineage the Host attaches verbatim. */
    readonly metadata?: import('@kodax-ai/coding').WorkflowRunProcessMetadata;
  }): Promise<{ readonly kind: 'declined'; readonly reason: string } | { readonly kind: 'started'; readonly runId: string }>;
  /**
   * `scope.sessionId` names the conversation the workflows belong to. A Host
   * that keeps workflows per conversation needs it; a REPL always sends it.
   */
  list(scope?: WorkflowSessionScope): Promise<readonly import('@kodax-ai/coding').ManagedWorkflowSnapshot[]>;
  get(runId: string, scope?: WorkflowSessionScope): Promise<import('@kodax-ai/agent').WorkflowProcessSnapshot | undefined>;
  /** FEATURE_298 T22 — live process events for a Host-minted run. */
  subscribe(
    filter: { readonly runId?: string; readonly sessionId?: string },
    listener: (event: import('@kodax-ai/agent').WorkflowProcessEvent) => void,
    onError?: (error: unknown) => void,
  ): { readonly ready?: Promise<void>; close(): void };
  pause(runId: string, scope?: WorkflowSessionScope): Promise<boolean>;
  resume(runId: string, scope?: WorkflowSessionScope): Promise<boolean>;
  stop(runId: string, scope?: WorkflowSessionScope): Promise<boolean>;
}

export interface WorkflowSessionScope { readonly sessionId: string }
