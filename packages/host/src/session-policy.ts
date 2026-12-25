/**
 * What the creator of a Session fixed for every Run of it: the middle of the
 * chain Host ⊇ Session ⊇ Run. It binds a Run whoever submits it, and nothing a
 * Run brings can widen it.
 */
import { isDeepStrictEqual } from 'node:util';

import {
  assertKodaXPromptSpec,
  KODAX_MAX_BASH_TIMEOUT_SECONDS,
  resolveToolMode,
  resolveWorkMode,
} from '@kodax-ai/coding';
import type {
  ClientRunOptions,
  ClientSessionLeases,
  ClientSessionPolicy,
  ClientSessionSkillExecutionPolicy,
  KodaXAgentProfile,
  KodaXPromptSpec,
} from '@kodax-ai/coding/client-contract';
import type { KodaXSkillExecutionPolicy } from '@kodax-ai/coding';

import { createExecutionToolPolicy, intersectExecutionToolCeilings } from './execution-profile.js';
import type { RuntimeKodaXOptions } from './embedded-runtime.js';

const PROFILE_FIELDS = ['surface', 'id', 'version', 'name', 'instructions'] as const;
const BUDGET_NUMBER_FIELDS = ['maxIter', 'maxProviderAttempts', 'maxDurationMs', 'maxTokens'] as const;
const BUDGET_FIELDS = [...BUDGET_NUMBER_FIELDS, 'wrapUpOnLastIter'] as const;
const LEASE_FIELDS = ['credential', 'hostTools', 'holder'] as const;
const SKILL_EXECUTION_FIELDS = ['dynamicContext', 'hooks'] as const;
const LONGEST_POLICY_NAME = 256;
const MAX_MCP_SERVERS = 128;
const MAX_SKILLS = 256;
/** As long as a Skill name may be, and as the Host checks it when it loads the Skill. */
const LONGEST_SKILL_NAME = 128;
/** The longest wait a timer of the platform holds. */
const LONGEST_DURATION_MS = 2 ** 31 - 1;

const SESSION_POLICY = 'Session policy';
const RUN_OPTIONS = 'Run options';

function invalid(message: string, what = SESSION_POLICY): Error {
  return Object.assign(new Error(`Invalid ${what}: ${message}`), { code: 'invalid_params' as const });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownFields(value: Record<string, unknown>, known: readonly string[], where: string, what?: string): void {
  const unknown = Object.keys(value).find(key => !known.includes(key));
  if (unknown !== undefined) throw invalid(`${where}${unknown} is not something this Host enforces`, what);
}

function parseTools(value: unknown): readonly string[] {
  if (!Array.isArray(value) || !value.every((name): name is string => typeof name === 'string' && name.trim().length > 0)) {
    throw invalid('tools must be a list of tool names');
  }
  return [...new Set(value)];
}

function parseNameAllowlist(value: unknown, field: string, maxItems: number): readonly string[] {
  if (!Array.isArray(value)) throw invalid(`${field} must be a list of names`);
  if (value.length > maxItems) throw invalid(`${field} must have at most ${maxItems} entries`);
  for (const name of value) {
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > LONGEST_POLICY_NAME) {
      throw invalid(`${field} entries must be non-empty names of at most ${LONGEST_POLICY_NAME} characters`);
    }
  }
  return [...new Set(value)];
}

function parseSkillExecution(value: unknown): ClientSessionSkillExecutionPolicy | undefined {
  if (!isRecord(value)) throw invalid('skillExecution must be an object');
  assertKnownFields(value, SKILL_EXECUTION_FIELDS, 'skillExecution.');
  const execution: { -readonly [Field in typeof SKILL_EXECUTION_FIELDS[number]]?: boolean } = {};
  for (const name of SKILL_EXECUTION_FIELDS) {
    const flag = value[name];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean') throw invalid(`skillExecution.${name} must be a boolean`);
    execution[name] = flag;
  }
  return Object.keys(execution).length > 0 ? execution : undefined;
}

function parseBudget(value: unknown, what?: string): NonNullable<ClientSessionPolicy['budget']> | undefined {
  if (!isRecord(value)) throw invalid('budget must be an object', what);
  assertKnownFields(value, BUDGET_FIELDS, 'budget.', what);
  const budget: {
    maxIter?: number;
    maxProviderAttempts?: number;
    maxDurationMs?: number;
    maxTokens?: number;
    wrapUpOnLastIter?: boolean;
  } = {};
  for (const name of BUDGET_NUMBER_FIELDS) {
    const limit = value[name];
    if (limit === undefined) continue;
    if (!Number.isSafeInteger(limit) || Number(limit) < 1) throw invalid(`budget.${name} must be a positive whole number`, what);
    budget[name] = Number(limit);
  }
  if (budget.maxDurationMs !== undefined && budget.maxDurationMs > LONGEST_DURATION_MS) {
    throw invalid(`budget.maxDurationMs must be at most ${LONGEST_DURATION_MS}`, what);
  }
  if (value.wrapUpOnLastIter !== undefined) {
    if (typeof value.wrapUpOnLastIter !== 'boolean') {
      throw invalid('budget.wrapUpOnLastIter must be a boolean', what);
    }
    budget.wrapUpOnLastIter = value.wrapUpOnLastIter;
  }
  return Object.keys(budget).length > 0 ? budget : undefined;
}

function parseAgentProfile(value: unknown): KodaXAgentProfile {
  if (!isRecord(value)) throw invalid('agentProfile must be an object');
  assertKnownFields(value, PROFILE_FIELDS, 'agentProfile.');
  const profile: { -readonly [Field in typeof PROFILE_FIELDS[number]]?: string } = {};
  for (const name of PROFILE_FIELDS) {
    const text = value[name];
    if (text === undefined) continue;
    if (typeof text !== 'string') throw invalid(`agentProfile.${name} must be text`);
    profile[name] = text;
  }
  return profile;
}

/** Only the name is kept: the Skill itself is looked up when a Run starts, in the project of the Session. */
function parseDefaultSkill(value: unknown): NonNullable<ClientSessionPolicy['defaultSkill']> {
  if (!isRecord(value)) throw invalid('defaultSkill must be an object');
  assertKnownFields(value, ['name'], 'defaultSkill.');
  const { name } = value;
  if (typeof name !== 'string' || name.trim().length === 0 || name.length > LONGEST_SKILL_NAME || /[\x00-\x1f]/.test(name)) {
    throw invalid(`defaultSkill.name must be a Skill name of at most ${LONGEST_SKILL_NAME} characters`);
  }
  return { name };
}

/** The Host routes a Run's requests by these; `applySessionPolicy` leaves them alone. Bound to nothing reads as none. */
function parseLeases(value: unknown): ClientSessionLeases | undefined {
  if (!isRecord(value)) throw invalid('leases must be an object');
  assertKnownFields(value, LEASE_FIELDS, 'leases.');
  const leases: { -readonly [Field in typeof LEASE_FIELDS[number]]?: string } = {};
  for (const name of LEASE_FIELDS) {
    const id = value[name];
    if (id === undefined) continue;
    if (typeof id !== 'string' || id.trim().length === 0) throw invalid(`leases.${name} must be an id`);
    leases[name] = id;
  }
  return leases.credential === undefined && leases.hostTools === undefined ? undefined : leases;
}

/** Checks a value at a path such as `verification.criteria.0.id`, throwing when it does not fit. */
type Check = (value: unknown, at: string) => void;

const text = (max: number): Check => (value, at) => {
  if (typeof value !== 'string' || value.length > max) throw invalid(`${at} must be text of at most ${max} characters`);
};
const finite: Check = (value, at) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid(`${at} must be a number`);
};
const oneOf = (values: readonly string[]): Check => (value, at) => {
  if (typeof value !== 'string' || !values.includes(value)) throw invalid(`${at} must be one of ${values.join(', ')}`);
};
const list = (item: Check, max = 64): Check => (value, at) => {
  if (!Array.isArray(value) || value.length > max) throw invalid(`${at} must be a list of at most ${max} entries`);
  value.forEach((entry, index) => item(entry, `${at}.${index}`));
};
const textRecord = (maxKey: number, item: Check): Check => (value, at) => {
  if (!isRecord(value)) throw invalid(`${at} must be an object`);
  for (const [key, entry] of Object.entries(value)) {
    if (key.length > maxKey) throw invalid(`${at} has a name longer than ${maxKey} characters`);
    item(entry, `${at}.${key}`);
  }
};
/** An object with only these fields; a field outside `optional` must be present. */
const fields = (shape: Record<string, Check>, optional: readonly string[] = Object.keys(shape)): Check => (value, at) => {
  if (!isRecord(value)) throw invalid(`${at} must be an object`);
  assertKnownFields(value, Object.keys(shape), `${at}.`);
  for (const [name, check] of Object.entries(shape)) {
    if (value[name] !== undefined) check(value[name], `${at}.${name}`);
    else if (!optional.includes(name)) throw invalid(`${at}.${name} is required`);
  }
};

const VERIFICATION_TEXT = text(4000);
const VERIFICATION_LIST = list(VERIFICATION_TEXT);
/**
 * The protocol's TaskVerification, written without zod so CLI startup does not load it.
 * A test keeps the two in step.
 */
const VERIFICATION = fields({
  summary: VERIFICATION_TEXT,
  instructions: VERIFICATION_LIST,
  requiredEvidence: VERIFICATION_LIST,
  requiredChecks: VERIFICATION_LIST,
  capabilityHints: list(fields(
    { kind: oneOf(['skill', 'tool', 'command', 'workflow']), name: text(256), details: VERIFICATION_TEXT },
    ['details'],
  )),
  rubricFamily: oneOf(['code-review', 'frontend', 'product-completeness', 'functionality', 'code-quality', 'partner-research']),
  criteria: list(fields({
    id: text(128), label: text(256), description: VERIFICATION_TEXT,
    threshold: finite, weight: finite, requiredEvidence: VERIFICATION_LIST,
  }, ['requiredEvidence'])),
  runtime: fields({
    startupCommand: VERIFICATION_TEXT, cwd: text(4096), env: textRecord(256, VERIFICATION_TEXT),
    readySignal: VERIFICATION_TEXT, baseUrl: text(4096), uiFlows: VERIFICATION_LIST,
    apiChecks: VERIFICATION_LIST, dbChecks: VERIFICATION_LIST, fixtures: VERIFICATION_LIST,
  }),
});

/** Checked here too, because a v1 client and a stored Session reach the Host without the protocol schema. */
function parseVerification(value: unknown): NonNullable<ClientSessionPolicy['verification']> {
  VERIFICATION(value, 'verification');
  return structuredClone(value) as NonNullable<ClientSessionPolicy['verification']>;
}

function parseMaxBashTimeoutSeconds(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isSafeInteger(value)
    || value < 1
    || value > KODAX_MAX_BASH_TIMEOUT_SECONDS
  ) {
    throw invalid(`maxBashTimeoutSeconds must be a whole number between 1 and ${KODAX_MAX_BASH_TIMEOUT_SECONDS}`);
  }
  return value;
}

/**
 * Reads the policy a client sent or a Session stored. A field this Host does
 * not enforce is refused, so no limit is accepted and then ignored. A policy
 * that fixes nothing reads as none.
 */
export function parseSessionPolicy(value: unknown): ClientSessionPolicy | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('must be an object');
  assertKnownFields(
    value,
    ['tools', 'mcpServers', 'skills', 'skillExecution', 'allowBackgroundShell', 'allowPrivateNetwork', 'maxBashTimeoutSeconds', 'budget', 'agentProfile', 'prompt', 'interactions', 'leases', 'defaultSkill', 'verification'],
    '',
  );
  const budget = value.budget === undefined ? undefined : parseBudget(value.budget);
  const skillExecution = value.skillExecution === undefined ? undefined : parseSkillExecution(value.skillExecution);
  const { allowBackgroundShell, allowPrivateNetwork } = value;
  if (allowBackgroundShell !== undefined && typeof allowBackgroundShell !== 'boolean') {
    throw invalid('allowBackgroundShell must be a boolean');
  }
  if (allowPrivateNetwork !== undefined && typeof allowPrivateNetwork !== 'boolean') {
    throw invalid('allowPrivateNetwork must be a boolean');
  }
  const maxBashTimeoutSeconds = value.maxBashTimeoutSeconds === undefined
    ? undefined
    : parseMaxBashTimeoutSeconds(value.maxBashTimeoutSeconds);
  if (value.prompt !== undefined) assertKodaXPromptSpec(value.prompt, { allowEphemeral: false });
  const leases = value.leases === undefined ? undefined : parseLeases(value.leases);
  const { interactions } = value;
  if (interactions !== undefined && interactions !== 'wait' && interactions !== 'reject') {
    throw invalid('interactions must be wait or reject');
  }
  const policy: ClientSessionPolicy = {
    ...(value.tools === undefined ? {} : { tools: parseTools(value.tools) }),
    ...(value.mcpServers === undefined ? {} : { mcpServers: parseNameAllowlist(value.mcpServers, 'mcpServers', MAX_MCP_SERVERS) }),
    ...(value.skills === undefined ? {} : { skills: parseNameAllowlist(value.skills, 'skills', MAX_SKILLS) }),
    ...(skillExecution === undefined ? {} : { skillExecution }),
    ...(allowBackgroundShell === undefined ? {} : { allowBackgroundShell }),
    ...(allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork }),
    ...(maxBashTimeoutSeconds === undefined ? {} : { maxBashTimeoutSeconds }),
    ...(budget === undefined ? {} : { budget }),
    ...(value.agentProfile === undefined ? {} : { agentProfile: parseAgentProfile(value.agentProfile) }),
    ...(value.prompt === undefined ? {} : { prompt: structuredClone(value.prompt) }),
    ...(interactions === undefined ? {} : { interactions }),
    ...(leases === undefined ? {} : { leases }),
    ...(value.defaultSkill === undefined ? {} : { defaultSkill: parseDefaultSkill(value.defaultSkill) }),
    ...(value.verification === undefined ? {} : { verification: parseVerification(value.verification) }),
  };
  return Object.keys(policy).length > 0 ? policy : undefined;
}

/**
 * Reads what a submitter asks for one Run: limits of its own and application
 * prompt entries. It has the shape of the same two fields of a Session policy
 * and is applied the same way, before the policy of the Session.
 */
export function parseRunOptions(value: unknown): ClientRunOptions | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw invalid('must be an object', RUN_OPTIONS);
  assertKnownFields(value, ['budget', 'prompt'], '', RUN_OPTIONS);
  const budget = value.budget === undefined ? undefined : parseBudget(value.budget, RUN_OPTIONS);
  if (value.prompt !== undefined) assertKodaXPromptSpec(value.prompt);
  const options: ClientRunOptions = {
    ...(budget === undefined ? {} : { budget }),
    ...(value.prompt === undefined ? {} : { prompt: structuredClone(value.prompt) }),
  };
  return Object.keys(options).length > 0 ? options : undefined;
}

/**
 * The entries of the Session come first, then what the Run adds. A Run that is
 * continued already carries the entries of the Session, so those are not added
 * twice. A Run that gives another entry under a key of the Session is refused.
 */
function joinPrompts(session: KodaXPromptSpec, run: KodaXPromptSpec | undefined): KodaXPromptSpec {
  const fixed = session.context ?? [];
  const added = (run?.context ?? []).filter(entry => !fixed.some(own => isDeepStrictEqual(own, entry)));
  const kodaxGuidance = session.kodaxGuidance ?? run?.kodaxGuidance;
  const ephemeral = run?.ephemeral ?? session.ephemeral;
  const joined: KodaXPromptSpec = structuredClone({
    ...(kodaxGuidance === undefined ? {} : { kodaxGuidance }),
    ...(fixed.length + added.length > 0 ? { context: [...fixed, ...added] } : {}),
    ...(ephemeral !== undefined && ephemeral.length > 0 ? { ephemeral } : {}),
  });
  assertKodaXPromptSpec(joined);
  return joined;
}

function lower(limit: number | undefined, own: number | undefined): number | undefined {
  return limit === undefined ? own : Math.min(limit, own ?? limit);
}

function intersectAllowlists(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): readonly string[] | undefined {
  if (existing === undefined && incoming === undefined) return undefined;
  if (existing === undefined) return [...new Set(incoming!)];
  if (incoming === undefined) return [...new Set(existing)];
  const allowed = new Set(incoming);
  return [...new Set(existing.filter((name) => allowed.has(name)))];
}

function narrowFlag(existing: boolean | undefined, incoming: boolean | undefined): boolean | undefined {
  if (existing === false || incoming === false) return false;
  return existing ?? incoming;
}

function requireFlag(existing: boolean | undefined, incoming: boolean | undefined): boolean | undefined {
  if (existing === true || incoming === true) return true;
  return existing ?? incoming;
}

function narrowSkillExecution(
  existing: KodaXSkillExecutionPolicy | undefined,
  incoming: ClientSessionSkillExecutionPolicy | undefined,
): KodaXSkillExecutionPolicy | undefined {
  if (existing === undefined && incoming === undefined) return undefined;
  const dynamicContext = narrowFlag(existing?.dynamicContext, incoming?.dynamicContext);
  const hooks = narrowFlag(existing?.hooks, incoming?.hooks);
  if (dynamicContext === undefined && hooks === undefined) return undefined;
  return {
    ...(dynamicContext === undefined ? {} : { dynamicContext }),
    ...(hooks === undefined ? {} : { hooks }),
  };
}

/**
 * What a Run that is continued takes from the policy its Session has now: the
 * limits, which can only get lower. It goes on as the persona it started as,
 * with the prompt and the verification contract it started with, so a policy changed meanwhile does not hand
 * half a task to someone else.
 */
export function sessionPolicyLimits(policy: ClientSessionPolicy | undefined): ClientSessionPolicy | undefined {
  if (policy === undefined) return undefined;
  return {
    ...(policy.tools === undefined ? {} : { tools: policy.tools }),
    ...(policy.mcpServers === undefined ? {} : { mcpServers: policy.mcpServers }),
    ...(policy.skills === undefined ? {} : { skills: policy.skills }),
    ...(policy.skillExecution === undefined ? {} : { skillExecution: { ...policy.skillExecution } }),
    ...(policy.allowBackgroundShell === undefined ? {} : { allowBackgroundShell: policy.allowBackgroundShell }),
    ...(policy.allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork: policy.allowPrivateNetwork }),
    ...(policy.maxBashTimeoutSeconds === undefined ? {} : { maxBashTimeoutSeconds: policy.maxBashTimeoutSeconds }),
    ...(policy.budget === undefined ? {} : { budget: policy.budget }),
    ...(policy.interactions === undefined ? {} : { interactions: policy.interactions }),
  };
}

/** Binds the options a Run is about to start with to the policy of its Session. */
export function applySessionPolicy(options: RuntimeKodaXOptions, policy: ClientSessionPolicy | undefined): RuntimeKodaXOptions {
  if (policy === undefined) return options;
  const ceiling = policy.tools === undefined ? undefined : { tools: [...policy.tools] };
  const executionToolCeiling = intersectExecutionToolCeilings(options.executionToolCeiling, ceiling);
  const allowedMcpServers = intersectAllowlists(options.context?.allowedMcpServers, policy.mcpServers);
  const allowedSkills = intersectAllowlists(options.context?.allowedSkills, policy.skills);
  const existingSkillExecution: KodaXSkillExecutionPolicy | undefined =
    options.context?.skillExecution !== undefined || options.skillDynamicContext?.disable === true
      ? {
          ...options.context?.skillExecution,
          ...(options.skillDynamicContext?.disable === true ? { dynamicContext: false } : {}),
        }
      : undefined;
  const skillExecution = narrowSkillExecution(existingSkillExecution, policy.skillExecution);
  const allowBackgroundShell = narrowFlag(options.context?.allowBackgroundShell, policy.allowBackgroundShell);
  const allowPrivateNetwork = narrowFlag(options.context?.allowPrivateNetwork, policy.allowPrivateNetwork);
  const maxBashTimeoutSeconds = lower(policy.maxBashTimeoutSeconds, options.context?.maxBashTimeoutSeconds);
  const maxIter = lower(policy.budget?.maxIter, options.maxIter);
  const maxProviderAttempts = lower(policy.budget?.maxProviderAttempts, options.maxProviderAttempts);
  const maxDurationMs = lower(policy.budget?.maxDurationMs, options.maxDurationMs);
  const maxTokens = lower(policy.budget?.maxTokens, options.maxTokens);
  const wrapUpOnLastIter = requireFlag(options.wrapUpOnLastIter, policy.budget?.wrapUpOnLastIter);
  // The engine reads a persona or a tool limit as a request for the coding mode with direct calls.
  // The policy fixes neither, so the Run keeps the modes it had without them.
  const keepsWorkMode = ceiling !== undefined || policy.agentProfile !== undefined;
  return {
    ...options,
    ...(keepsWorkMode ? { workMode: resolveWorkMode(options), toolMode: resolveToolMode(options) } : {}),
    ...(maxIter === undefined ? {} : { maxIter }),
    ...(maxProviderAttempts === undefined ? {} : { maxProviderAttempts }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(wrapUpOnLastIter === undefined ? {} : { wrapUpOnLastIter }),
    ...(policy.interactions === 'reject' ? { interactions: 'reject' as const } : {}),
    ...(executionToolCeiling === undefined ? {} : { executionToolCeiling }),
    ...(skillExecution?.dynamicContext === false ? { skillDynamicContext: { disable: true } } : {}),
    context: {
      ...options.context,
      ...(allowedMcpServers === undefined ? {} : { allowedMcpServers }),
      ...(allowedSkills === undefined ? {} : { allowedSkills }),
      ...(skillExecution === undefined ? {} : { skillExecution }),
      ...(allowBackgroundShell === undefined ? {} : { allowBackgroundShell }),
      ...(allowPrivateNetwork === undefined ? {} : { allowPrivateNetwork }),
      ...(maxBashTimeoutSeconds === undefined ? {} : { maxBashTimeoutSeconds }),
      ...(policy.agentProfile === undefined ? {} : { agentProfile: structuredClone(policy.agentProfile) }),
      ...(policy.prompt === undefined ? {} : { prompt: joinPrompts(policy.prompt, options.context?.prompt) }),
      ...(policy.verification === undefined ? {} : { taskVerification: structuredClone(policy.verification) }),
      ...(keepsWorkMode ? { workModePolicy: 'intersect' as const } : {}),
      ...(ceiling === undefined ? {} : {
        toolVisibilityPolicy: createExecutionToolPolicy(ceiling, options.context?.toolVisibilityPolicy),
      }),
    },
  };
}
