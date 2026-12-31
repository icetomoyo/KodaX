/**
 * FEATURE_093 (v0.7.24): minimal contract interfaces for the coding extension
 * runtime. Extracted so `@kodax-ai/coding/src/types.ts` can reference the
 * extension runtime at the type level without importing `./extensions/runtime.js`,
 * which in turn imports from `types.ts` — a cycle that lasted since v0.7.20.
 *
 * Scope: the capability methods that tool execution consumes, plus optional
 * session lifecycle hooks that the coding run loop uses when the runtime
 * supports them.
 *
 * File must have NO imports from `../types.js` (that is the cycle we are
 * breaking). Shared capability/session value types come from `@kodax-ai/agent`.
 */

import type {
  CapabilityKind,
  CapabilityProvider,
  CapabilityExecuteOptions,
  CapabilityReadOptions,
  CapabilityResult,
  CapabilitySearchSnapshot,
  KodaXExtensionSessionRecord,
  KodaXJsonValue,
  PluginSkillPathEntry,
} from '@kodax-ai/agent';
import type {
  CapabilityPromptContextOptions,
  KodaXMessage,
  KodaXWireReasoningEffort,
} from '@kodax-ai/llm';

export interface ExtensionRuntimeModelSelection {
  provider?: string;
  model?: string;
}

export interface RuntimeDefaultsSnapshot {
  activeTools?: string[];
  modelSelection: ExtensionRuntimeModelSelection;
  thinkingLevel?: KodaXWireReasoningEffort;
}

export interface BoundExtensionRuntimeController {
  queueUserMessage(message: string | KodaXMessage): void;
  getSessionState<T = KodaXJsonValue>(extensionId: string, key: string): T | undefined;
  setSessionState(extensionId: string, key: string, value: KodaXJsonValue | undefined): void;
  getSessionStateSnapshot(extensionId: string): Record<string, KodaXJsonValue>;
  appendSessionRecord(
    extensionId: string,
    type: string,
    data?: KodaXJsonValue,
    options?: { dedupeKey?: string },
  ): KodaXExtensionSessionRecord;
  listSessionRecords(extensionId: string, type?: string): KodaXExtensionSessionRecord[];
  clearSessionRecords(extensionId: string, type?: string): number;
  getActiveTools(): string[];
  setActiveTools(toolNames: string[]): void;
  getModelSelection(): ExtensionRuntimeModelSelection;
  setModelSelection(next: ExtensionRuntimeModelSelection): void;
  getThinkingLevel(): KodaXWireReasoningEffort | undefined;
  setThinkingLevel(level: KodaXWireReasoningEffort): void;
}

export interface CapabilityRuntimeContract {
  /** Optional inventory; absence means search support is unknown, not empty. */
  listCapabilityProviders?(): readonly Pick<CapabilityProvider, 'id' | 'search'>[];
  hasCapabilityProvider?(providerId: string): boolean;
  searchCapabilities(
    providerId: string,
    query: string,
    options?: { kind?: CapabilityKind; limit?: number; server?: string },
  ): Promise<unknown[]>;

  searchCapabilitySnapshot?(
    providerId: string,
    query: string,
    options?: { kind?: CapabilityKind; server?: string },
  ): Promise<CapabilitySearchSnapshot>;

  describeCapability(providerId: string, capabilityId: string): Promise<unknown>;

  executeCapability(
    providerId: string,
    capabilityId: string,
    input: Record<string, unknown>,
    /** `toolCallId` names the model's call; `actorPath`/`actorTurnId` identify child Actor calls. */
    options?: CapabilityExecuteOptions & {
      readonly toolCallId?: string;
      readonly actorPath?: string;
      readonly actorTurnId?: string;
    },
  ): Promise<CapabilityResult & RunScopedToolControl>;

  readCapability(
    providerId: string,
    capabilityId: string,
    options?: Record<string, unknown>,
    controls?: CapabilityReadOptions,
  ): Promise<CapabilityResult>;

  getCapabilityPrompt(
    providerId: string,
    capabilityId: string,
    args?: Record<string, unknown>,
  ): Promise<unknown>;

  getCapabilityPromptContext(
    providerId: string,
    options?: CapabilityPromptContextOptions,
  ): Promise<string | undefined>;

  /**
   * Run-scoped tools materialized into the model-visible tool table for the
   * current run only (e.g. daemon Host Tools bound by lease). Never entered
   * into the process-global TOOL_REGISTRY; dispatch routes execution through
   * `executeCapability` using each definition's `capabilityId`. Optional —
   * runtimes without a materializable tool source simply omit it.
   */
  listRunTools?(providerId: string): readonly RunScopedToolDefinition[];

  /**
   * What one call of a run-scoped tool that sets `reviewFacts` will act on,
   * for the automatic permission review only (FEATURE_332). Resolve
   * undefined when there is nothing to add; a rejection or a slow answer
   * leaves the review without facts.
   */
  describeRunTool?(
    providerId: string,
    capabilityId: string,
    input: Record<string, unknown>,
    context: { readonly signal: AbortSignal; readonly toolCallId: string },
  ): Promise<string | undefined>;
}

/**
 * A tool materialized into the model-visible tool table for one run only.
 * `sideEffect` mirrors `ToolSideEffect` from tools/types.ts; the union is
 * repeated inline so this contract file keeps its no-`../types.js` import
 * invariant (see header). The two unions meet at structurally-typed
 * boundaries, so drift fails compilation rather than passing silently.
 */
export interface RunScopedToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Capability id that routes execution through the extension runtime. */
  readonly capabilityId: string;
  readonly sideEffect:
    | 'readonly'
    | 'reads-network'
    | 'mutates-fs'
    | 'mutates-shell'
    | 'mutates-network'
    | 'mutates-state';
  readonly planModeAllowed: boolean;
  /** `false` keeps the tool out of Script cells while it stays directly callable. Absent means callable. */
  readonly scriptCallable?: boolean;
  /** The runtime can describe each call's target through `describeRunTool`. */
  readonly reviewFacts?: boolean;
  /** `true` keeps the tool out of the model's tool list until it finds it with tool_search; calls go through tool_call. */
  readonly deferLoading?: boolean;
  /** True when the underlying Host tool declares an outputSchema inspectable via `mcp_describe`. */
  readonly hasOutputSchema?: boolean;
  /** Optional JSON Schema describing `structuredContent` for `script_exec` Leaf<T> signatures; omitted from native direct-mode definitions. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  /** Optional stateful resource isolation key; tools sharing a scope run serially and support scope-level failure halting. */
  readonly serialScope?: string;
  /** Provenance of the run-scoped tool. Defaults from capabilityId ('host:' -> 'host', else 'mcp'). */
  readonly origin?: 'host' | 'mcp';
}

/**
 * Run control a run-scoped tool's result may carry, with the meaning of
 * `StructuredToolResult.endRun`, `.handoff`, and `.haltSerialScope`. The shapes are repeated here
 * for the header's import invariant.
 */
export interface RunScopedToolControl {
  readonly endRun?: { readonly reason?: string };
  readonly haltSerialScope?: boolean;
  readonly handoff?: {
    readonly reason: string;
    readonly instructions?: string;
    readonly category?: string;
    readonly target?: string;
  };
}
export interface ExtensionRuntimeContract extends CapabilityRuntimeContract {
  pinExecutionContributions?(): void;
  getToolRegistrationOwners?(): readonly object[];
  listSkillPathRegistrations?(): readonly PluginSkillPathEntry[];
  getDefaults?(): RuntimeDefaultsSnapshot;
  bindController?(controller: BoundExtensionRuntimeController): (() => void) | void;
  hydrateSession?(sessionId: string): Promise<void>;
}
