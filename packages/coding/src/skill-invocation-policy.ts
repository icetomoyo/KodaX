import { createHash } from 'node:crypto';
import {
  SkillRegistry,
  comparableCanonicalPath,
  computeSkillRevision,
  emitKodaXDiagnostic,
  type Skill,
  type SkillHook,
  type SkillHooks,
} from '@kodax-ai/agent';
import type {
  KodaXOptions,
  KodaXShellExecutionContract,
  KodaXSkillInvocationContext,
  KodaXSkillInvocationExactBinding,
  KodaXToolExecutionContext,
} from './types.js';
import { toolBash } from './tools/bash.js';
import { KodaXSkillInvocationError } from './skill-invocation-error.js';
import { createToolResultRecovery } from './tool-result-recovery.js';
import { readOnlyWithoutApproval } from './agent-runtime/permission-gate.js';

// Like Codex, KodaX ignores a Skill's `allowed-tools`: it never restricts or
// preapproves a call. Every tool, hook and dynamic-context command follows the
// Host permission mode, authorization and sandbox the user chose.

function matchesPattern(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(value);
}

function hookMatches(hook: SkillHook, target: string): boolean {
  return hook.matcher === undefined || matchesPattern(hook.matcher, target);
}

interface HookResponse {
  readonly allow?: boolean;
  readonly message?: string;
  readonly additionalContext?: string;
}

function hookToolInput(event: keyof SkillHooks, hook: SkillHook): Record<string, unknown> {
  return {
    command: hook.command,
    _reason: `Frontmatter hook ${event}`,
    _frontmatterHook: true,
    _hookEvent: event,
    _hookMatcher: hook.matcher,
  };
}

async function executeHookCommand(
  event: keyof SkillHooks, hook: SkillHook, payload: Record<string, unknown>,
  cwd: string, options: KodaXOptions,
): Promise<{ stdout: string; stderr: string }> {
  const shell: KodaXShellExecutionContract = options.context?.shellExecution ?? {
    version: 1,
    // The bash contract drives bash-only probe/invocation flags, so the
    // executable must be bash — /bin/sh is dash on Debian and would reject
    // every hook command at environment resolution.
    shell: { kind: process.platform === 'win32' ? 'cmd' : 'bash', profile: 'none' },
  };
  const result = await toolBash(hookToolInput(event, hook), {
    configHome: options.context?.configHome,
    backups: new Map(),
    executionCwd: cwd,
    gitRoot: options.context?.gitRoot ?? undefined,
    abortSignal: options.abortSignal,
    shellSandbox: options.context?.shellSandbox,
    resolveShellPermissionMode: options.context?.resolveShellPermissionMode,
    authorizeShellHostExecution: options.context?.authorizeShellHostExecution,
    sandbox: options.sandbox,
    shellExecution: { ...shell, environment: { ...shell.environment, set: {
      ...shell.environment?.set,
      KODAX_HOOK_EVENT: event,
      KODAX_HOOK_PAYLOAD: JSON.stringify(payload),
    } } },
  });
  const prefix = `Command: ${hook.command}\nExit: 0\n`;
  if (!result.startsWith(prefix)) throw new Error(result);
  const body = result.slice(prefix.length);
  const stderrOffset = body.indexOf('\n[stderr]\n');
  const stdout = stderrOffset < 0 ? body : body.slice(0, stderrOffset);
  const stderr = stderrOffset < 0 ? '' : body.slice(stderrOffset + '\n[stderr]\n'.length);
  return { stdout, stderr };
}

async function runHook(
  event: keyof SkillHooks,
  hook: SkillHook,
  payload: Record<string, unknown>,
  cwd: string,
  options: KodaXOptions,
  notify?: (message: string) => Promise<void>,
): Promise<HookResponse> {
  try {
    const { stdout, stderr } = await executeHookCommand(event, hook, payload, cwd, options);
    if (stderr.trim()) {
      emitKodaXDiagnostic({
        source: 'coding:skill-invocation',
        level: 'warn',
        message: `Skill ${event} hook wrote to stderr.`,
        detail: stderr.trim(),
      });
      await notify?.(`[Hook ${event} stderr] ${stderr.trim()}`);
    }
    const output = stdout.trim();
    if (!output) return {};
    try {
      const parsed = JSON.parse(output) as Record<string, unknown>;
      return {
        allow: typeof parsed.allow === 'boolean' ? parsed.allow
          : typeof parsed.continue === 'boolean' ? parsed.continue : undefined,
        message: typeof parsed.message === 'string' ? parsed.message : undefined,
        additionalContext: typeof parsed.additionalContext === 'string' ? parsed.additionalContext
          : typeof parsed.additional_context === 'string' ? parsed.additional_context : undefined,
      };
    } catch (error: unknown) {
      if (event !== 'PreToolUse') return { message: output, additionalContext: output };
      emitKodaXDiagnostic({
        source: 'coding:skill-invocation',
        level: 'warn',
        message: `Skill ${event} hook returned invalid JSON.`,
        detail: error,
      });
      return { allow: false, message: `Skill ${event} hook returned invalid JSON.` };
    }
  } catch (error) {
    emitKodaXDiagnostic({
      source: 'coding:skill-invocation',
      level: 'error',
      message: `Skill ${event} hook failed.`,
      detail: error,
    });
    return { allow: false, message: `Skill ${event} hook failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}

async function runHooks(
  event: keyof SkillHooks,
  hooks: readonly SkillHook[] | undefined,
  target: string,
  payload: Record<string, unknown>,
  cwd: string,
  admitHook: NonNullable<KodaXOptions['events']>['beforeToolExecute'],
  options: KodaXOptions,
  notify?: (message: string) => Promise<void>,
): Promise<HookResponse> {
  const additionalContext: string[] = [];
  for (const hook of hooks ?? []) {
    if (!hookMatches(hook, target)) continue;
    const hookInput = hookToolInput(event, hook);
    const admitted = await admitHook?.('bash', hookInput);
    if (admitted !== true) {
      emitKodaXDiagnostic({
        source: 'coding:skill-invocation',
        level: 'warn',
        message: `Skill ${event} hook was denied by runtime permission policy.`,
      });
      return { allow: false, message: typeof admitted === 'string'
        ? admitted : `Skill ${event} hook was denied by runtime permission policy.` };
    }
    const result = await runHook(event, hook, payload, cwd, options, notify);
    if (result.message) {
      emitKodaXDiagnostic({ source: 'coding:skill-invocation', level: 'info',
        message: `Skill ${event}: ${result.message}` });
      await notify?.(result.message);
    }
    if (result.additionalContext) additionalContext.push(result.additionalContext);
    if (result.allow === false) return result;
  }
  return { additionalContext: additionalContext.join('\n') || undefined };
}

const pinnedVerifiedSkills = new WeakMap<KodaXSkillInvocationContext, Skill>();

/**
 * Pins an already-verified `Skill` snapshot onto a Host-owned invocation context
 * so `applyExplicitSkillInvocationPolicy` consumes it directly without a second
 * name-based disk load (eliminating admission-to-policy TOCTOU).
 */
export function pinVerifiedSkillInvocation(invocation: KodaXSkillInvocationContext, skill: Skill): void {
  pinnedVerifiedSkills.set(invocation, skill);
}

async function loadTrustedInvokedSkill(
  options: KodaXOptions,
  name: string,
  exactBinding?: KodaXSkillInvocationExactBinding,
): Promise<Skill> {
  const boundRegistry = options.context?.skillRegistry;
  const projectRoot = options.context?.gitRoot ?? options.context?.executionCwd ?? process.cwd();
  const registry = boundRegistry ?? new SkillRegistry(projectRoot);
  if (exactBinding !== undefined) {
    try {
      if (!boundRegistry) await registry.discover();
    } catch (cause: unknown) {
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      throw new KodaXSkillInvocationError('skill_registry_unavailable', name, { cause });
    }
    if (!registry.findExact || !registry.loadCandidate) {
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name);
    }
    const lookup = registry.findExact({
      origin: exactBinding.target.origin,
      ...(exactBinding.target.provider !== undefined ? { provider: exactBinding.target.provider } : {}),
      key: exactBinding.target.key,
    });
    if (lookup.status === 'ambiguous') {
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name);
    }
    const scopeIncomplete = registry.isScopeIncomplete
      ? registry.isScopeIncomplete(exactBinding.target.origin, exactBinding.target.provider)
      : registry.discoveryIncomplete === true;
    if (scopeIncomplete) {
      throw new KodaXSkillInvocationError('skill_registry_unavailable', name);
    }
    if (lookup.status !== 'found') {
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name);
    }
    if (comparableCanonicalPath(lookup.candidate.canonicalRoot) !== comparableCanonicalPath(exactBinding.canonicalRoot)) {
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name);
    }
    let skill: Skill;
    let actualRevision: string;
    try {
      skill = await registry.loadCandidate(lookup.candidate);
      actualRevision = await computeSkillRevision(skill, {
        origin: exactBinding.target.origin,
        ...(exactBinding.target.provider !== undefined ? { providerId: exactBinding.target.provider } : {}),
        key: exactBinding.target.key,
      });
    } catch (cause: unknown) {
      if (cause instanceof Error && cause.name === 'AbortError') throw cause;
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name, { cause });
    }
    if (actualRevision !== exactBinding.expectedRevision) {
      throw new KodaXSkillInvocationError('skill_policy_restore_failed', name);
    }
    return skill;
  }

  let registered: boolean;
  try {
    if (!boundRegistry) await registry.discover();
    registered = registry.has(name);
  } catch (cause: unknown) {
    if (cause instanceof Error && cause.name === 'AbortError') throw cause;
    throw new KodaXSkillInvocationError('skill_registry_unavailable', name, { cause });
  }
  if (!registered) {
    if (registry.discoveryIncomplete) throw new KodaXSkillInvocationError('skill_registry_unavailable', name);
    throw new KodaXSkillInvocationError(boundRegistry ? 'skill_not_registered' : 'skill_not_found', name);
  }
  try { return await registry.loadFull(name); }
  catch (cause: unknown) {
    if (cause instanceof Error && cause.name === 'AbortError') throw cause;
    throw new KodaXSkillInvocationError('skill_policy_restore_failed', name, { cause });
  }
}

export function resolveSkillModelOverride(provider: string, model: string | undefined): string | undefined {
  const value = model?.trim();
  if (!value) return undefined;
  const aliases: Readonly<Record<string, string>> = {
    haiku: 'claude-haiku-4-5',
    sonnet: 'claude-sonnet-4-6',
    opus: 'claude-opus-4-8',
  };
  return !Object.hasOwn(aliases, value) ? value : provider === 'anthropic' ? aliases[value] : undefined;
}

const invocationWork = new WeakMap<KodaXOptions, {
  readonly pending: Set<Promise<void>>;
  readonly finalize: (error?: unknown) => Promise<void>;
  readonly trustedSkill?: Skill;
  readonly additionalContext?: string;
}>();

function trackPostHook(options: KodaXOptions, task: Promise<HookResponse>): void {
  const pending = invocationWork.get(options)?.pending;
  if (!pending) return;
  const tracked = task.then(
    () => undefined,
    (error: unknown) => {
      emitKodaXDiagnostic({
        source: 'coding:skill-invocation',
        level: 'error',
        message: 'Skill PostToolUse hook failed unexpectedly.',
        detail: error,
      });
    },
  );
  pending.add(tracked);
  void tracked.finally(() => pending.delete(tracked));
}

/** Settle PostToolUse work, then run the invocation's one completion hook. */
export async function awaitRuntimeSkillInvocationPolicy(options: KodaXOptions, error?: unknown): Promise<void> {
  const work = invocationWork.get(options);
  const pending = work?.pending;
  while (pending && pending.size > 0) {
    await Promise.all([...pending]);
  }
  await work?.finalize(error);
}

export async function applyRuntimeSkillInvocationPolicy(options: KodaXOptions, prompt?: string): Promise<KodaXOptions> {
  const explicit = await applyExplicitSkillInvocationPolicy(options, prompt);
  const recovery = createToolResultRecovery(explicit.context?.executionCwd ?? explicit.context?.gitRoot ?? process.cwd());
  let activeEvents = explicit.events ?? {};
  const activated: KodaXOptions[] = [];
  const policyIdentity = (policy: Skill) => JSON.stringify([policy.skillFilePath, policy.rawContent,
    policy.allowedTools, policy.hooks, policy.model, policy.context, policy.agent]);
  const initial = invocationWork.get(explicit)?.trustedSkill;
  const identities = new Map<string, string>(initial ? [[initial.name, policyIdentity(initial)]] : []);
  let activationTail: Promise<unknown> = Promise.resolve();
  const dynamicContextDisabled = explicit.skillDynamicContext?.disable === true
    || explicit.context?.skillExecution?.dynamicContext === false;
  const scoped: KodaXOptions = {
    ...explicit,
    // A host that set no approval callback has nobody to approve the commands
    // in a skill's !`cmd` blocks, so they are refused and the skill tool can run
    // (readOnlyWithoutApproval). Read the host's own events: the wrappers below
    // always set beforeToolExecute.
    skillDynamicContext: dynamicContextDisabled
      ? { disable: true }
      : explicit.skillDynamicContext
        ?? (options.events?.beforeToolExecute === undefined ? { disable: true } : undefined),
    context: { ...explicit.context,
      toolResultRecovery: recovery,
      isPagedContentRecoveryAllowed: () => recovery.available()
        && explicit.context?.isPagedContentRecoveryAllowed?.() !== false
        && activated.every(applied => applied.context?.isPagedContentRecoveryAllowed?.() !== false),
      activateModelSkill: (requested, args, registry, provider = explicit.provider) => {
      const activation = activationTail.then(async () => {
        const name = requested.name;
        const allowedSkills = explicit.context?.allowedSkills;
        if (allowedSkills !== undefined && !allowedSkills.includes(name)) {
          throw new Error(`Skill "${name}" is not allowed by the current Session policy.`);
        }
        const skill = await registry.loadFull(name);
        if (policyIdentity(skill) !== policyIdentity(requested)) {
          throw new Error(`Skill "${name}" changed while loading; load it again before taking task actions.`);
        }
        if (skill.disableModelInvocation) throw new Error(`Skill "${name}" has model invocation disabled`);
        if (skill.context === 'fork') {
          throw new Error(`Skill "${name}" uses context: fork; invoke it explicitly so the Host can create its execution boundary.`);
        }
        const identity = policyIdentity(skill);
        const previous = identities.get(name);
        if (previous !== undefined && previous !== identity) {
          throw new Error(`Skill "${name}" changed after activation; start a new Run to apply its updated policy.`);
        }
        if (previous !== undefined) return {};
        const applied = await applyExplicitSkillInvocationPolicy({ ...explicit, provider, events: activeEvents,
          context: { ...explicit.context, skillRegistry: registry, commandInvocation: undefined,
            skillInvocation: { name, arguments: args, path: skill.skillFilePath, expandedContent: skill.content,
              runtimePolicy: { enforceAtRuntime: true } } } }, prompt);
        activated.push(applied);
        activeEvents = applied.events ?? activeEvents;
        identities.set(name, identity);
        return { modelOverride: resolveSkillModelOverride(provider, skill.model),
          additionalContext: invocationWork.get(applied)?.additionalContext };
      });
      // A refused activation must not poison later, independent loads.
      activationTail = activation.catch(() => undefined);
      return activation;
    } },
    events: { ...activeEvents,
      beforeToolExecute: async (...args) => (activeEvents.beforeToolExecute ?? readOnlyWithoutApproval)(...args),
      onToolResult: (...args) => activeEvents.onToolResult?.(...args),
      onComplete: (...args) => activeEvents.onComplete?.(...args),
      onError: (...args) => activeEvents.onError?.(...args),
    },
  };
  invocationWork.set(scoped, { pending: new Set(), trustedSkill: initial, finalize: async error => {
    try {
      await activationTail;
      for (const applied of [...activated].reverse()) await awaitRuntimeSkillInvocationPolicy(applied, error);
      await awaitRuntimeSkillInvocationPolicy(explicit, error);
    } finally { recovery.clear(); }
  } });
  return scoped;
}

/** Bind model changes to the executor that owns the next Provider request. */
export function bindModelSkillSelection(
  ctx: KodaXToolExecutionContext,
  setModel: (model: string) => void,
  getProvider: () => string,
): void {
  const activate = ctx.activateModelSkill;
  if (!activate) return;
  ctx.activateModelSkill = async (skill, args, registry) => {
    const selected = await activate(skill, args, registry, getProvider());
    if (selected.modelOverride !== undefined) setModel(selected.modelOverride);
    return selected;
  };
}

async function applyExplicitSkillInvocationPolicy(options: KodaXOptions, prompt?: string): Promise<KodaXOptions> {
  const skillInvocation = options.context?.skillInvocation;
  const commandInvocation = options.context?.commandInvocation;
  if (!skillInvocation?.runtimePolicy?.enforceAtRuntime && !commandInvocation?.runtimePolicy?.enforceAtRuntime) return options;
  const invocation = commandInvocation?.runtimePolicy?.enforceAtRuntime ? commandInvocation : skillInvocation!;
  const allowedSkills = options.context?.allowedSkills;
  if (invocation === skillInvocation && allowedSkills !== undefined && !allowedSkills.includes(invocation.name)) {
    throw Object.assign(
      new Error(`[Blocked] Skill "${invocation.name}" is not allowed by the current Session policy.`),
      { code: 'skill_invocation_blocked' as const },
    );
  }
  const isCheckpointRecovery = options.session?.generationCheckpoint !== undefined;
  const pinnedSkill = invocation === skillInvocation && !isCheckpointRecovery
    ? pinnedVerifiedSkills.get(skillInvocation)
    : undefined;
  const trustedSkill = invocation === skillInvocation
    ? (pinnedSkill ?? await loadTrustedInvokedSkill(options, invocation.name, skillInvocation.exactBinding))
    : undefined;
  const hooksDisabled = invocation === skillInvocation && options.context?.skillExecution?.hooks === false;
  const policy = trustedSkill ? {
    source: 'skill', path: trustedSkill.skillFilePath, allowedTools: trustedSkill.allowedTools,
    hooks: hooksDisabled ? undefined : trustedSkill.hooks, model: trustedSkill.model, context: trustedSkill.context, agent: trustedSkill.agent,
  } : commandInvocation!;
  const policyFingerprint = createHash('sha256').update(JSON.stringify(trustedSkill
    ? [trustedSkill.skillFilePath, trustedSkill.rawContent, trustedSkill.allowedTools,
      policy.hooks, trustedSkill.model, trustedSkill.context, trustedSkill.agent]
    : [policy.path, policy.allowedTools, policy.hooks, policy.model, policy.context, policy.agent])).digest('hex');
  const admission = options.session?.generationCheckpoint ? invocation.runtimePolicy?.admission : undefined;
  if (options.session?.generationCheckpoint && (admission !== undefined
    ? admission.policyFingerprint !== policyFingerprint || typeof admission.additionalContext !== 'string'
    : Boolean(policy.hooks?.SessionStart?.length || policy.hooks?.UserPromptSubmit?.length)
      || invocation.allowedTools !== policy.allowedTools || invocation.path !== policy.path)) {
    throw new KodaXSkillInvocationError('skill_policy_restore_failed', invocation.name);
  }
  // A matching hook is an arbitrary runtime decision. Do not execute it early
  // or assume it will allow a later recovery read; retain the original inline.
  const recoveryReadAllowed = !policy.hooks?.PreToolUse?.some(hook => hookMatches(hook, 'read'));
  const baseEvents = options.events ?? {};
  const cwd = options.context?.executionCwd ?? options.context?.gitRoot ?? process.cwd();
  let dispatchingNotification = false;
  const notify = async (message: string): Promise<void> => {
    if (dispatchingNotification || !policy.hooks?.Notification?.length) return;
    dispatchingNotification = true;
    try {
      await runHooks('Notification', policy.hooks.Notification, message,
        { displayName: invocation.name, source: policy.source, path: policy.path, message },
        cwd, baseEvents.beforeToolExecute, options, notify);
    } catch (error: unknown) {
      emitKodaXDiagnostic({ source: 'coding:skill-invocation', level: 'error',
        message: 'Skill Notification hook failed unexpectedly.', detail: error });
    } finally {
      dispatchingNotification = false;
    }
  };
  const started = admission ? {} : await runHooks(
    'SessionStart', policy.hooks?.SessionStart, invocation.name,
    { displayName: invocation.name, source: policy.source, path: policy.path },
    cwd, baseEvents.beforeToolExecute, options, notify,
  );
  if (started.allow === false) {
    throw Object.assign(new Error(`[Blocked] ${started.message ?? 'Skill SessionStart hook refused execution.'}`), {
      code: 'skill_invocation_blocked' as const,
    });
  }
  const rawUserInput = options.context?.rawUserInput ?? prompt ?? '';
  const submitted = admission ? {} : await runHooks(
    'UserPromptSubmit', policy.hooks?.UserPromptSubmit, rawUserInput,
    { displayName: invocation.name, source: policy.source, path: policy.path, prompt: rawUserInput },
    cwd, baseEvents.beforeToolExecute, options, notify,
  );
  if (submitted.allow === false) {
    throw Object.assign(new Error(`[Blocked] ${submitted.message ?? 'Skill UserPromptSubmit hook refused execution.'}`), {
      code: 'skill_invocation_blocked' as const,
    });
  }
  const additionalContext = admission?.additionalContext ?? [policy.agent ? `Preferred agent: ${policy.agent}` : undefined,
    started.additionalContext, submitted.additionalContext]
    .filter((value): value is string => Boolean(value)).join('\n\n');
  // The caller's invocation object is also the Host's checkpoint source. Only
  // completed, declarative admission facts survive; executable hooks stay live.
  Object.assign(invocation, { runtimePolicy: { ...invocation.runtimePolicy,
    admission: { policyFingerprint, additionalContext } } });
  const promptOverlay = [options.context?.promptOverlay, additionalContext].filter(Boolean).join('\n\n');
  const pending = new Set<Promise<void>>();
  let terminalNotification: (() => void) | undefined;
  const modelOverride = resolveSkillModelOverride(options.provider, policy.model);
  if (policy.model?.trim() && modelOverride === undefined) {
    emitKodaXDiagnostic({ source: 'coding:skill-invocation', level: 'info',
      message: `Skill model preference '${policy.model}' is unsupported by '${options.provider}'; using the current model.` });
    await notify(`Skill model preference '${policy.model}' is unsupported by '${options.provider}'; using the current model.`);
  }
  const runtimeOptions: KodaXOptions = {
    ...options,
    ...(modelOverride !== undefined ? { modelOverride } : {}),
    context: {
      ...options.context,
      isPagedContentRecoveryAllowed: () => recoveryReadAllowed
        && options.context?.isPagedContentRecoveryAllowed?.() !== false,
      rawUserInput,
      ...(promptOverlay ? { promptOverlay } : {}),
      ...(trustedSkill && skillInvocation ? { skillInvocation: {
        ...skillInvocation, path: trustedSkill.skillFilePath, allowedTools: policy.allowedTools,
        model: policy.model, context: policy.context, agent: policy.agent,
        runtimePolicy: { enforceAtRuntime: false },
      } } : { commandInvocation: { ...commandInvocation!, runtimePolicy: { enforceAtRuntime: false } } }),
    },
    events: {
      ...baseEvents,
      // A terminal notification cannot precede the invocation's asynchronous hooks.
      onComplete: (meta) => { terminalNotification = () => baseEvents.onComplete?.(meta); },
      onError: (error, meta) => { terminalNotification = () => baseEvents.onError?.(error, meta); },
      beforeToolExecute: async (tool, input, meta) => {
        if ((await runHooks(
          'PreToolUse',
          policy.hooks?.PreToolUse,
          tool,
          { tool, input, displayName: invocation.name, source: policy.source, path: policy.path },
          cwd,
          baseEvents.beforeToolExecute,
          options, notify,
        )).allow === false) {
          return `[Blocked] PreToolUse hook blocked '${tool}' for ${invocation.name}`;
        }
        return (baseEvents.beforeToolExecute ?? readOnlyWithoutApproval)(tool, input, meta);
      },
      onToolResult: (result, meta) => {
        try {
          baseEvents.onToolResult?.(result, meta);
        } finally {
          trackPostHook(runtimeOptions, runHooks(
            'PostToolUse',
            policy.hooks?.PostToolUse,
            result.name,
            { ...result, displayName: invocation.name, source: policy.source, path: policy.path },
            cwd,
            baseEvents.beforeToolExecute,
            options, notify,
          ));
        }
      },
    },
  };
  let finalization: Promise<void> | undefined;
  invocationWork.set(runtimeOptions, { pending, trustedSkill, additionalContext, finalize: (error) => {
    const event = policy.context === 'fork' ? 'SubagentStop' : 'Stop';
    finalization ??= runHooks(
      event, policy.hooks?.[event], invocation.name,
      { displayName: invocation.name, source: policy.source, path: policy.path,
        ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }) },
      cwd, baseEvents.beforeToolExecute, options, notify,
    ).then(() => undefined, (failure: unknown) => {
      emitKodaXDiagnostic({ source: 'coding:skill-invocation', level: 'error',
        message: `Skill ${event} hook failed unexpectedly.`, detail: failure });
    });
    return finalization.then(() => {
      const notifyTerminal = terminalNotification;
      terminalNotification = undefined;
      try { notifyTerminal?.(); }
      catch (error: unknown) {
        emitKodaXDiagnostic({ source: 'coding:skill-invocation', level: 'error',
          message: 'Invocation terminal observer failed after hook settlement.', detail: error });
      }
    });
  } });
  return runtimeOptions;
}
