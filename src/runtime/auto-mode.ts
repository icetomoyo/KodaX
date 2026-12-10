import { readRuntimeConfig } from './config-values.js';
import type { RuntimeAutoModeConfigurationError } from './errors.js';
import type {
  RuntimeAutoModeGuardrailCacheEntry,
  RuntimeOwnedAutoModeGuardrail,
  RuntimePermissionGrantContext,
  RuntimePermissionRegistry,
  RuntimeRunRecord,
  RuntimeSessionSettingsOwner,
} from './internal-types.js';
import { resolveEffectiveRuntimeSessionSettings, runtimeAutoModeClassifierModelError } from './session-settings.js';
import type { RuntimeKodaXOptions, RuntimeRunPhase, RuntimeSessionSettings } from './types.js';
import { type GuardrailContext, type GuardrailVerdict, isPathInsideDirectory, type RunnerToolCall } from '@kodax-ai/agent';
import {
  agentHomeWriteRefusal,
  type AutoModePermissionReview,
  type AutoModePermissionTarget,
  type AutoModeSharedState,
  type AutoModeToolGuardrail,
  canonicalizeAgentHomePolicyPath,
  createAutoModeDenialTracker,
  createCircuitBreaker,
  detectCatastrophicShellCommand,
  isUserOwnedKodaXStatePath,
  type KodaXShellExecutionContract,
  type KodaXShellHostExecutionRequest,
  resolveToolBridgeTarget,
  resolveToolTargetPath,
  runScopedToolForReview,
  sessionReadOnlyRootRefusal,
  shellExecutionContractFingerprint,
} from '@kodax-ai/coding';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import { createHash } from 'node:crypto';
import path from 'node:path';

const MAX_RUNTIME_AUTO_MODE_GUARDRAILS_PER_SESSION = 8;

export function resolveRuntimeExecutionCwd(record: RuntimeRunRecord): string {
  return path.resolve(
    record.start?.options.context?.executionCwd ??
      record.start?.options.context?.gitRoot ??
      process.cwd(),
  );
}

/** The resolved target of a path-taking file tool call, when it names one. */
function runtimeFileToolTarget(
  record: RuntimeRunRecord,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  if (!hostInfrastructure.FILE_MODIFICATION_TOOLS.has(tool) || typeof input.path !== "string") return undefined;
  return resolveToolTargetPath(input.path, { executionCwd: resolveRuntimeExecutionCwd(record) });
}

export const KODAX_STATE_APPROVAL_REASON =
  "This writes KodaX credentials, configuration, Exec Policy or code the Host loads. Only you can approve it, and the approval covers this one call.";

/**
 * How a file tool call meets KodaX's own state: `refusal` when no approval
 * applies (Memory, live Host state), `userOwned` when only the user may
 * approve it (credentials, config, Exec Policy, Host-loaded code).
 */
export function classifyRuntimeKodaXStateWrite(
  record: RuntimeRunRecord,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): { readonly refusal?: string; readonly userOwned: boolean } {
  const target = runtimeFileToolTarget(record, tool, input);
  if (target === undefined) return { userOwned: false };
  const executionCwd = resolveRuntimeExecutionCwd(record);
  const refusal = agentHomeWriteRefusal(target, executionCwd);
  if (refusal !== undefined) return { refusal, userOwned: false };
  const projectRoot = path.resolve(record.start?.options.context?.gitRoot ?? executionCwd);
  return { userOwned: isUserOwnedKodaXStatePath(target, projectRoot) };
}

/** Refusal when a file-mutation tool targets a Session read-only root, or undefined. */
export function runtimeReadOnlyRootRefusal(
  record: RuntimeRunRecord,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  const readOnlyRoots = record.readOnlyRoots;
  if (readOnlyRoots === undefined || readOnlyRoots.length === 0) return undefined;
  const executionCwd = resolveRuntimeExecutionCwd(record);
  const target = runtimeFileToolTarget(record, tool, input)
    ?? (tool === "undo" && typeof input.path === "string"
      ? resolveToolTargetPath(input.path, { executionCwd })
      : undefined);
  if (target === undefined) return undefined;
  return sessionReadOnlyRootRefusal(target, executionCwd, readOnlyRoots);
}

/** Why a bash call can do damage nobody can undo, or undefined. */
export function runtimeCatastrophicShellCommand(
  record: RuntimeRunRecord,
  tool: string,
  input: Readonly<Record<string, unknown>>,
): string | undefined {
  if (tool !== "bash" || typeof input.command !== "string") return undefined;
  const executionCwd = resolveRuntimeExecutionCwd(record);
  const projectRoot = path.resolve(record.start?.options.context?.gitRoot ?? executionCwd);
  return detectCatastrophicShellCommand(input.command, projectRoot, executionCwd);
}

export function runtimeShellPermissionIdentity(
  record: RuntimeRunRecord,
):
  | Pick<RuntimePermissionGrantContext, "shell" | "shellContractFingerprint">
  | undefined {
  const contract = record.start?.options.context?.shellExecution;
  if (contract === undefined) return undefined;
  const kind = contract.shell.kind;
  return {
    shell:
      kind === "bash" || kind === "zsh"
        ? "posix"
        : kind === "cmd"
          ? "cmd"
          : "powershell",
    shellContractFingerprint: shellExecutionContractFingerprint(contract),
  };
}

function serializeRuntimeToolInput(
  value: unknown,
  ancestors = new Set<object>(),
): string {
  if (value === null) return "null";
  if (typeof value === "string") return `string:${value.length}:${value}`;
  if (typeof value === "boolean")
    return value ? "boolean:true" : "boolean:false";
  if (typeof value === "undefined") return "undefined";
  if (typeof value === "bigint") return `bigint:${value.toString()};`;
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "number:NaN";
    if (Object.is(value, -0)) return "number:-0";
    return `number:${String(value)};`;
  }
  if (typeof value !== "object")
    throw new Error("Tool input must contain data values only.");
  if (ancestors.has(value)) throw new Error("Tool input must not be circular.");
  const prototype = Object.getPrototypeOf(value);
  if (
    !Array.isArray(value) &&
    prototype !== Object.prototype &&
    prototype !== null
  ) {
    throw new Error("Tool input must be a plain object.");
  }
  ancestors.add(value);
  try {
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.some((key) => typeof key === "symbol")) {
      throw new Error("Tool input must not contain symbol properties.");
    }
    if (Array.isArray(value)) {
      const indexes = ownKeys
        .filter(
          (key): key is string => key !== "length" && typeof key === "string",
        )
        .map((key) => {
          const index = Number(key);
          if (
            !Number.isInteger(index) ||
            index < 0 ||
            index >= value.length ||
            String(index) !== key
          ) {
            throw new Error(
              "Tool input arrays must not contain named properties.",
            );
          }
          return { index, key };
        })
        .sort((left, right) => left.index - right.index);
      return `array:${value.length}:[${indexes
        .map(
          ({ key }) =>
            `${key}:${serializeRuntimeDataProperty(value, key, ancestors)}`,
        )
        .join("")}]`;
    }
    const keys = ownKeys
      .filter((key): key is string => typeof key === "string")
      .sort();
    return `object:{${keys
      .map(
        (key) =>
          `${serializeRuntimeToolInput(key, ancestors)}${serializeRuntimeDataProperty(
            value,
            key,
            ancestors,
          )}`,
      )
      .join("")}}`;
  } finally {
    ancestors.delete(value);
  }
}

function serializeRuntimeDataProperty(
  owner: object,
  key: string,
  ancestors: Set<object>,
): string {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
    throw new Error("Tool input must contain enumerable data properties only.");
  }
  return serializeRuntimeToolInput(descriptor.value, ancestors);
}

export function runtimeAutoModeDecisionKey(call: RunnerToolCall): string | undefined {
  try {
    const input = serializeRuntimeToolInput(call.input);
    return createHash("sha256")
      .update(`${call.id}\0${call.name}\0${input}`)
      .digest("hex");
  } catch {
    return undefined;
  }
}

export function isRuntimeAutoModeGuardrail(
  guardrail: NonNullable<RuntimeKodaXOptions["guardrails"]>[number],
): guardrail is RuntimeOwnedAutoModeGuardrail {
  return (
    guardrail.kind === "tool" &&
    guardrail.name === "auto-mode" &&
    "consumeAllowedCall" in guardrail &&
    typeof guardrail.consumeAllowedCall === "function" &&
    "reviewHostCall" in guardrail &&
    typeof guardrail.reviewHostCall === "function"
  );
}

export function getRuntimeAutoModeGuardrail(
  record: RuntimeRunRecord,
): RuntimeOwnedAutoModeGuardrail | undefined {
  if (hostInfrastructure.normalizePermissionMode(record.permissionMode) !== "auto") {
    return undefined;
  }
  return record.start?.options.guardrails?.find(isRuntimeAutoModeGuardrail);
}

export function workspaceSandboxCanContainReview(
  review: AutoModePermissionReview,
  executionCwd: string,
  writableRoots: readonly string[],
  readOnlyRoots: readonly string[] = [],
): boolean {
  // The sandbox grants the Session's writable roots and masks its read-only
  // roots with OS denyWrite (and non-writable allowRead for external roots).
  // Keeping mutations that target read-only roots inside the sandbox lets the
  // OS kernel mechanically block them instead of escalating to unsandboxed
  // host execution.
  const spellings = (candidate: string, baseDir?: string): readonly string[] => {
    const lexical = baseDir === undefined ? path.resolve(candidate) : path.resolve(baseDir, candidate);
    const canonical = canonicalizeAgentHomePolicyPath(candidate, baseDir);
    return canonical === undefined || canonical === lexical ? [lexical] : [lexical, canonical];
  };
  const rootSpellings = [...writableRoots, ...readOnlyRoots].flatMap(root => spellings(root));
  const contained = (target: AutoModePermissionTarget): boolean => {
    if (target.boundary === "workspace" || target.boundary === "system-temp") {
      return true;
    }
    if (target.boundary !== "outside-workspace" && target.boundary !== "agent-home") {
      return false;
    }
    const targetSpellings = spellings(target.path, executionCwd);
    return targetSpellings.some(candidate =>
      rootSpellings.some(root => isPathInsideDirectory(candidate, root)),
    );
  };
  return review.operations.every((operation) => {
    if (operation.options?.whatIf === true) return true;
    if (operation.kind === "execute" || operation.kind === "unknown") return true;
    if ("target" in operation) {
      return operation.kind === "read" || contained(operation.target);
    }
    if (operation.kind === "copy") return contained(operation.destination);
    return "source" in operation
      && contained(operation.source)
      && contained(operation.destination);
  });
}

function createRuntimeOwnedAutoModeGuardrail(
  guardrail: AutoModeToolGuardrail,
): RuntimeOwnedAutoModeGuardrail {
  const allowedCalls = new Set<string>();
  const pendingHostReviews = new Map<
    string,
    { readonly call: RunnerToolCall; readonly context: GuardrailContext }
  >();
  return {
    ...guardrail,
    beforeTool: async (
      call: RunnerToolCall,
      ctx: GuardrailContext,
    ): Promise<GuardrailVerdict> => {
      if (!guardrail.beforeTool) {
        return {
          action: "block",
          reason: "Runtime auto-mode guardrail has no beforeTool hook.",
        };
      }
      if (call.name === "bash") {
        const key = runtimeAutoModeDecisionKey(call);
        if (key === undefined) {
          return {
            action: "block",
            reason: "Runtime could not bind this Bash call to an exact sandbox attempt.",
          };
        }
        allowedCalls.add(key);
        pendingHostReviews.set(key, { call, context: ctx });
        while (pendingHostReviews.size > 64) {
          const oldest = pendingHostReviews.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          pendingHostReviews.delete(oldest);
        }
        return { action: "allow" };
      }
      const verdict = await guardrail.beforeTool(call, ctx);
      if (verdict.action === "allow") {
        const bridgeTarget = resolveToolBridgeTarget(call);
        const authorizedCall = bridgeTarget?.ok ? bridgeTarget.call : call;
        const key = runtimeAutoModeDecisionKey(authorizedCall);
        if (key !== undefined) allowedCalls.add(key);
      }
      return verdict;
    },
    consumeAllowedCall(call) {
      const key = runtimeAutoModeDecisionKey(call);
      if (key === undefined || !allowedCalls.has(key)) return false;
      allowedCalls.delete(key);
      return true;
    },
    async reviewHostCall(call) {
      const key = runtimeAutoModeDecisionKey(call);
      const pending = key === undefined ? undefined : pendingHostReviews.get(key);
      if (key !== undefined) pendingHostReviews.delete(key);
      if (pending === undefined || !guardrail.beforeTool) {
        return {
          action: "block",
          reason: "Auto[LLM] host review did not match the exact sandboxed call. Use a safer route.",
        };
      }
      return typeof guardrail.reviewHostBoundary === "function"
        ? guardrail.reviewHostBoundary(pending.call, pending.context)
        : guardrail.beforeTool(pending.call, pending.context);
    },
    clearAllowedCalls() {
      allowedCalls.clear();
      pendingHostReviews.clear();
    },
  };
}

export function createRuntimeSessionAutoModeGuardrail(input: {
  readonly runId: string;
  readonly sessionId: string;
  readonly provider: string;
  readonly model?: string;
  readonly autoReviewPolicy?: string;
  readonly administratorPolicy?: string;
  readonly modelGuidance?: string;
  readonly options: RuntimeKodaXOptions;
  readonly permissions: RuntimePermissionRegistry;
  readonly cache: Map<string, Map<string, RuntimeAutoModeGuardrailCacheEntry>>;
  readonly states: Map<string, AutoModeSharedState>;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly configHome: string;
  readonly getRecord: () => RuntimeRunRecord | undefined;
  readonly onPhase: (
    record: RuntimeRunRecord,
    phase: RuntimeRunPhase,
  ) => void;
}): RuntimeOwnedAutoModeGuardrail {
  const allowedCalls = new Set<string>();
  const pendingHostReviews = new Map<
    string,
    { readonly call: RunnerToolCall; readonly context: GuardrailContext }
  >();
  let currentGuardrail: RuntimeOwnedAutoModeGuardrail | undefined;
  let configurationError: RuntimeAutoModeConfigurationError | undefined;
  const resolveGuardrail = async (
    permissionMode?: KodaXShellHostExecutionRequest["permissionMode"],
  ): Promise<
    RuntimeOwnedAutoModeGuardrail | undefined
  > => {
    const record = input.getRecord();
    const settings = resolveEffectiveRuntimeSessionSettings(
      readRuntimeConfig(path.join(input.configHome, 'config.json')),
      (await input.settingsOwner.read(input.sessionId)).value,
      record?.productSession === true,
    );
    if (record) {
      record.permissionMode = settings.permissionMode;
      record.autoModeClassifierModel = settings.autoModeClassifierModel;
    }
    const reviewSettings = permissionMode === undefined
      ? settings
      : { ...settings, permissionMode };
    configurationError = runtimeAutoModeClassifierModelError(
      reviewSettings,
      record?.model ?? input.model,
    );
    if (configurationError) {
      currentGuardrail = undefined;
      return undefined;
    }
    const guardrail = await createRuntimeAutoModeGuardrail({
      ...input,
      settings: reviewSettings,
    });
    currentGuardrail = guardrail;
    return guardrail;
  };
  return {
    kind: "tool",
    name: "auto-mode",
    async prepare() {
      // Reviewer configuration is intentionally lazy. A sandbox-completing
      // Bash call must not require a classifier model or provider.
    },
    async beforeTool(call, ctx) {
      if (call.name === "bash") {
        const liveMode = hostInfrastructure.normalizePermissionMode(
          input.settingsOwner.peek(input.sessionId)?.value.permissionMode
            ?? input.getRecord()?.permissionMode,
        );
        if (liveMode !== "auto") return { action: "allow" };
        const key = runtimeAutoModeDecisionKey(call);
        if (key === undefined) {
          return {
            action: "block",
            reason: "Runtime could not bind this Bash call to an exact sandbox attempt.",
          };
        }
        allowedCalls.add(key);
        pendingHostReviews.set(key, { call, context: ctx });
        while (pendingHostReviews.size > 64) {
          const oldest = pendingHostReviews.keys().next().value as string | undefined;
          if (oldest === undefined) break;
          pendingHostReviews.delete(oldest);
        }
        return { action: "allow" };
      }
      const record = input.getRecord();
      if (record !== undefined) {
        const bridgeTarget = resolveToolBridgeTarget(call);
        const concreteCall = bridgeTarget?.ok ? bridgeTarget.call : call;
        const kodaxState = classifyRuntimeKodaXStateWrite(record, concreteCall.name, concreteCall.input);
        if (kodaxState.refusal !== undefined) return { action: "block", reason: kodaxState.refusal };
        const readOnlyRefusal = runtimeReadOnlyRootRefusal(record, concreteCall.name, concreteCall.input);
        if (readOnlyRefusal !== undefined) return { action: "block", reason: readOnlyRefusal };
        // Admission asks the user for this call, so the reviewer never sees it.
        if (kodaxState.userOwned) return { action: "allow" };
      }
      const guardrail = await resolveGuardrail();
      if (!guardrail?.beforeTool) {
        if (configurationError) {
          return { action: "block", reason: configurationError.message };
        }
        return { action: "allow" };
      }
      currentGuardrail = guardrail;
      const verdict = await guardrail.beforeTool(call, ctx);
      if (verdict.action === "allow") {
        const bridgeTarget = resolveToolBridgeTarget(call);
        const authorizedCall = bridgeTarget?.ok ? bridgeTarget.call : call;
        guardrail.consumeAllowedCall(authorizedCall);
        const key = runtimeAutoModeDecisionKey(authorizedCall);
        if (key !== undefined) allowedCalls.add(key);
      }
      return verdict;
    },
    consumeAllowedCall(call) {
      const key = runtimeAutoModeDecisionKey(call);
      if (key === undefined || !allowedCalls.has(key)) return false;
      allowedCalls.delete(key);
      return true;
    },
    async reviewHostCall(call, permissionMode) {
      const key = runtimeAutoModeDecisionKey(call);
      const pending = key === undefined ? undefined : pendingHostReviews.get(key);
      if (key !== undefined) pendingHostReviews.delete(key);
      if (pending === undefined) {
        return {
          action: "block",
          reason: "Auto[LLM] host review did not match the exact sandboxed call. Use a safer route.",
        };
      }
      // Host-boundary review is a fresh authorization decision. Resolve from
      // live Session settings even when an earlier tool initialized a cached
      // reviewer with a now-stale classifier override.
      const guardrail = await resolveGuardrail(permissionMode);
      if (guardrail === undefined) {
        return {
          action: "block",
          reason: configurationError?.message
            ?? "Auto[LLM] reviewer is unavailable. Use a safer route or configure a reviewer model.",
        };
      }
      const admitted = await guardrail.beforeTool?.(pending.call, pending.context);
      if (admitted !== undefined && admitted.action !== "allow") return admitted;
      guardrail.consumeAllowedCall(pending.call);
      return guardrail.reviewHostCall(call);
    },
    clearAllowedCalls() {
      allowedCalls.clear();
      pendingHostReviews.clear();
      currentGuardrail?.clearAllowedCalls();
    },
  };
}

function runtimeShellUsesProcessEnvironmentPathAliases(
  contract: KodaXShellExecutionContract | undefined,
): boolean {
  if (contract === undefined) return true;
  if ((contract.shell.profile ?? 'default') !== 'none') return false;
  const environment = contract.environment;
  if (environment?.setup !== undefined || (environment?.denyPatterns?.length ?? 0) > 0) {
    return false;
  }
  return !Object.keys(environment?.set ?? {}).some((name) => (
    ['TEMP', 'TMP', 'TMPDIR'].includes(name.toUpperCase())
  ));
}

async function createRuntimeAutoModeGuardrail(input: {
  readonly runId: string;
  readonly sessionId: string;
  readonly provider: string;
  readonly model?: string;
  readonly autoReviewPolicy?: string;
  readonly administratorPolicy?: string;
  readonly modelGuidance?: string;
  readonly settings: RuntimeSessionSettings;
  readonly options: RuntimeKodaXOptions;
  readonly permissions: RuntimePermissionRegistry;
  readonly cache: Map<string, Map<string, RuntimeAutoModeGuardrailCacheEntry>>;
  readonly states: Map<string, AutoModeSharedState>;
  readonly getRecord: () => RuntimeRunRecord | undefined;
  readonly onPhase: (
    record: RuntimeRunRecord,
    phase: RuntimeRunPhase,
  ) => void;
}): Promise<RuntimeOwnedAutoModeGuardrail | undefined> {
  if (
    hostInfrastructure.normalizePermissionMode(input.settings.permissionMode) !== "auto"
  ) {
    return undefined;
  }
  let sharedState = input.states.get(input.runId);
  if (sharedState === undefined) {
    sharedState = {
      denials: createAutoModeDenialTracker(),
      breaker: createCircuitBreaker(),
    };
    input.states.set(input.runId, sharedState);
  }
  const executionCwd = path.resolve(
    input.options.context?.executionCwd ??
      input.settings.executionCwd ??
      input.options.context?.gitRoot ??
      process.cwd(),
  );
  const projectRoot = path.resolve(
    input.options.context?.gitRoot ?? executionCwd,
  );
  const trustProcessEnvironmentPathExpansion =
    runtimeShellUsesProcessEnvironmentPathAliases(
      input.options.context?.shellExecution,
    );
  const cacheKey = JSON.stringify([
    input.runId,
    process.platform === "win32" ? projectRoot.toLowerCase() : projectRoot,
    process.platform === "win32" ? executionCwd.toLowerCase() : executionCwd,
    input.settings.autoModeClassifierModel ?? null,
    input.administratorPolicy ?? null,
    input.autoReviewPolicy ?? null,
    input.modelGuidance ?? null,
    trustProcessEnvironmentPathExpansion,
  ]);
  const sessionCache = input.cache.get(input.sessionId) ?? new Map();
  input.cache.set(input.sessionId, sessionCache);
  const cached = sessionCache.get(cacheKey);
  if (cached) return cached.guardrail;
  const bootstrap = await hostInfrastructure.bootstrapAutoMode({
    projectRoot,
    executionCwd,
    trustProcessEnvironmentPathExpansion,
    getCurrentProviderName: () => input.getRecord()?.provider ?? input.provider,
    getCurrentModel: () => input.getRecord()?.model ?? input.model,
    getCurrentPermissionMode: () => "auto",
    ...(input.administratorPolicy !== undefined
      ? { administratorPolicy: input.administratorPolicy }
      : {}),
    ...(input.modelGuidance !== undefined
      ? { modelGuidance: input.modelGuidance }
      : {}),
    autoModeSettings: {
      ...(input.settings.autoModeClassifierModel !== undefined
        ? { classifierModel: input.settings.autoModeClassifierModel }
        : {}),
      ...(input.autoReviewPolicy !== undefined
        ? { reviewPolicy: input.autoReviewPolicy }
        : {}),
    },
    sharedState,
    extraCollectors: [hostInfrastructure.replBashPathSignalCollector],
    // Tools lent to this Run carry their declared side effect and, when the lender offers it, the call's target facts.
    lookupRunTool: (toolName) => runScopedToolForReview(input.getRecord()?.start?.options.extensionRuntime, toolName),
  });
  const guardrail = createRuntimeOwnedAutoModeGuardrail(bootstrap.getGuardrail());
  const cacheEntry: RuntimeAutoModeGuardrailCacheEntry = {
    runId: input.runId,
    projectRoot,
    executionCwd,
    ...(input.settings.autoModeClassifierModel !== undefined
      ? { classifierModel: input.settings.autoModeClassifierModel }
      : {}),
    guardrail,
  };
  sessionCache.set(cacheKey, cacheEntry);
  while (sessionCache.size > MAX_RUNTIME_AUTO_MODE_GUARDRAILS_PER_SESSION) {
    const oldestKey = sessionCache.keys().next().value as string | undefined;
    if (oldestKey === undefined || oldestKey === cacheKey) break;
    const oldest = sessionCache.get(oldestKey);
    oldest?.guardrail.clearAllowedCalls();
    sessionCache.delete(oldestKey);
  }
  return guardrail;
}
