/**
 * Read-only catalogs: what a client offers a person to pick from. Values that
 * are only shown, such as `source`, are open strings, so a newer Host adding
 * one does not break an older client.
 */
import { z } from 'zod/v4';

import { hostList, hostParams, hostResult, type HostMethodRegistry } from './schema.js';
import { PROJECT_CHOICE_RESTRICTED, ProjectChoice, SessionRef } from './session.js';

const Provider = z.object({
  name: z.string(),
  /** The model this provider uses when none is chosen. */
  model: z.string(),
  models: z.array(z.string()),
  /** Whether the Host holds what it needs to call this provider. */
  configured: z.boolean(),
  source: z.string(),
  /** Wire protocol family this provider speaks, such as `anthropic` or `openai`. */
  protocol: z.string().optional(),
  reasoningCapability: z.string(),
  capabilityProfile: z.object({
    transport: z.string(),
    conversationSemantics: z.string(),
    mcpSupport: z.string(),
    contextFidelity: z.string().optional(),
    toolCallingFidelity: z.string().optional(),
    sessionSupport: z.string().optional(),
    longRunningSupport: z.string().optional(),
    multimodalSupport: z.string().optional(),
    evidenceSupport: z.string().optional(),
  }),
});

/** The owner on the Host's own machine also sees default connection metadata. */
const LocalProvider = Provider.extend({
  baseUrl: z.string().optional(),
  apiKeyEnv: z.string().optional(),
});

const Command = z.object({
  name: z.string(),
  aliases: z.array(z.string()).optional(),
  description: z.string(),
  source: z.string(),
  location: z.string().optional(),
  usage: z.string().optional(),
  argumentHint: z.string().optional(),
  userInvocable: z.boolean().optional(),
  disableModelInvocation: z.boolean().optional(),
  allowedTools: z.string().optional(),
  context: z.string().optional(),
  agent: z.string().optional(),
  model: z.string().optional(),
});

const Skill = z.object({
  name: z.string(),
  description: z.string(),
  source: z.string(),
  argumentHint: z.string().optional(),
  /** Whether clients should offer this Skill in their command menus. */
  userInvocable: z.boolean().optional(),
  /** True when the Skill is hidden from the model and only a person can start it. */
  disableModelInvocation: z.boolean(),
});

/** A file a Skill brings along, by its path inside the Skill's directory. */
const SkillFile = z.object({ name: z.string(), relativePath: z.string() });

/** A Skill with its instructions as they are written: nothing in them has been filled in or run. */
const skillText = <File extends z.ZodType>(file: File) => Skill.extend({
  content: z.string(),
  scripts: z.array(file).optional(),
  references: z.array(file).optional(),
  assets: z.array(file).optional(),
  templates: z.array(file).optional(),
  resources: z.array(file).optional(),
});

const BUILTIN_SKILL_PROVIDER = 'kodax.builtin';
const SKILL_PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SKILL_KEY_PATTERN = /^[^\s\x00-\x1f\x7f-\x9f]+$/;

/** Channel-stratified Skill origin for exact resolution (`kodax/2` revision 9). */
export const SkillOrigin = z.enum(['builtin', 'extension', 'user', 'project', 'session']);

const SkillTargetShape = {
  kind: z.literal('skill'),
  origin: SkillOrigin,
  /**
   * `builtin`: optional, normalized to `'kodax.builtin'`.
   * `extension`: required non-reserved provider id.
   * `user` | `project` | `session`: forbidden.
   */
  provider: z.string().regex(SKILL_PROVIDER_PATTERN).optional(),
  /** Stable Skill key (SKILL.md canonical name, 1..128 non-whitespace non-control chars). */
  key: z.string().min(1).max(128).regex(SKILL_KEY_PATTERN),
};

/** Exact Skill target with strict origin/provider validation. */
export const SkillTarget = z.strictObject(SkillTargetShape).superRefine((target, ctx) => {
  if (target.origin === 'builtin') {
    if (target.provider !== undefined && target.provider !== BUILTIN_SKILL_PROVIDER) {
      ctx.addIssue({
        code: 'custom',
        path: ['provider'],
        message: `builtin skill targets must omit provider or set it to "${BUILTIN_SKILL_PROVIDER}".`,
      });
    }
    return;
  }
  if (target.origin === 'extension') {
    if (target.provider === undefined || target.provider === BUILTIN_SKILL_PROVIDER) {
      ctx.addIssue({
        code: 'custom',
        path: ['provider'],
        message: `extension skill targets require a non-reserved provider (not "${BUILTIN_SKILL_PROVIDER}").`,
      });
    }
    return;
  }
  if (target.provider !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['provider'],
      message: `${target.origin} skill targets must not specify provider.`,
    });
  }
});

const ResolvedSkillTarget = z.object(SkillTargetShape);

const SkillProvenance = z.object({
  origin: SkillOrigin,
  provider: z.string().optional(),
  /** `'verified'` = Host-confirmed builtin or loaded extension origin (not a publisher signature). */
  verification: z.enum(['verified', 'local_unverified']),
  /** Safe display label for extension origin (filename/dir name only, never a Host path). */
  label: z.string().optional(),
});

const SkillEligibility = z.object({
  explicit: z.boolean(),
  model: z.boolean(),
});

const ResolvedSkill = z.object({
  target: ResolvedSkillTarget,
  description: z.string(),
  argumentHint: z.string().optional(),
  /** Whether clients should offer this Skill in command menus; not an execution gate. */
  menuVisible: z.boolean(),
  provenance: SkillProvenance,
  revision: z.string(),
  eligibility: SkillEligibility,
});

const SkillResolveState = z.enum([
  'ready',
  'not_found',
  'ambiguous',
  'policy_blocked',
  'unsupported_in_scope',
  'unavailable',
]);

const SkillResolveScope = z.enum(['session', 'project']);

/** A tool the Runs of a Session can be offered. */
const Tool = z.object({
  name: z.string(),
  /** What calling it can change, such as `readonly` or `mutates-fs`. */
  sideEffect: z.string(),
  /** Whether a Run in plan mode may call it. */
  planModeAllowed: z.boolean(),
});

/** An Agent installed on the Host: `session.create` takes its `name` as `agent`. */
const Agent = z.object({
  name: z.string(),
  description: z.string(),
  /** The only tools the Agent uses. Absent when it names none. */
  tools: z.array(z.string()).optional(),
  /** What a Session created as the Agent starts on. Absent leaves what the Host would choose. */
  provider: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
});

/**
 * The project whose own commands and Skills are listed next to the Host-wide
 * ones. When none is named, it is where a Session created without a project
 * works.
 */
const ProjectScope = ProjectChoice;
const PROJECT_SCOPE_RESTRICTED = PROJECT_CHOICE_RESTRICTED;

export const CATALOG_METHODS = {
  /** The providers the Host knows, with their models and whether the Host can call them. */
  'provider.list': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({}),
    result: hostList(Provider),
    localResult: hostList(LocalProvider),
  },
  /** The efforts a Session on this model can be set to. A provider the Host does not know gets the efforts every model takes. */
  'provider.reasoning.efforts': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ provider: z.string().min(1).max(256), model: z.string().min(1).max(256).optional() }),
    result: hostList(z.string()),
  },
  /**
   * The commands `command.execute` runs: prompt commands and extension commands a person may start.
   * The REPL's own commands, such as `/model`, are not among them; the REPL runs them itself.
   */
  'command.list': {
    primitive: 'query',
    plane: 'data',
    params: hostParams(ProjectScope),
    restricted: PROJECT_SCOPE_RESTRICTED,
    result: hostList(Command),
    localResult: hostList(Command.extend({ path: z.string().optional() })),
  },
  /**
   * The text a prompt command sends to the model, with `args` added the way
   * running the command adds them. No `prompt` when the Session has no such
   * command, or the Host carries the command out itself.
   */
  'command.readPrompt': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({
      sessionId: SessionRef,
      name: z.string().min(1).max(256),
      args: z.array(z.string().max(10_000)).max(100).optional(),
    }),
    result: hostResult({ prompt: z.object({ title: z.string(), text: z.string() }).optional() }),
  },
  /** The Skills a Run in the project can use. */
  'skill.list': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ ...ProjectScope, sessionId: SessionRef.optional() }),
    restricted: PROJECT_SCOPE_RESTRICTED,
    result: hostList(Skill),
    localResult: hostList(Skill.extend({ path: z.string() })),
  },
  /** One Skill by its exact name. No `skill` when the project and the Host have none by that name. */
  'skill.get': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ sessionId: SessionRef.optional(), name: z.string().min(1).max(256), ...ProjectScope }),
    restricted: PROJECT_SCOPE_RESTRICTED,
    result: hostResult({ skill: skillText(SkillFile).optional() }),
    localResult: hostResult({
      skill: skillText(SkillFile.extend({ path: z.string() })).extend({ path: z.string(), skillFilePath: z.string() }).optional(),
    }),
  },
  /** Resolves one Skill target without side effects and issues short-lived admission evidence in Session scope when ready. */
  'skill.resolve': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ target: SkillTarget, sessionId: SessionRef.optional(), ...ProjectScope }),
    restricted: PROJECT_SCOPE_RESTRICTED,
    result: hostResult({
      state: SkillResolveState,
      scope: SkillResolveScope,
      resolved: ResolvedSkill.optional(),
      evidence: z.string().optional(),
      expiresAt: z.int().optional(),
    }),
    localResult: hostResult({
      state: SkillResolveState,
      scope: SkillResolveScope,
      resolved: ResolvedSkill.extend({ path: z.string().optional() }).optional(),
      evidence: z.string().optional(),
      expiresAt: z.int().optional(),
    }),
  },
  /** The tools a Run of the Session can use. */
  'tool.list': { primitive: 'query', plane: 'data', params: hostParams({ sessionId: SessionRef }), result: hostList(Tool) },
  /** The Agents a Session can be created as (`session.create` with `agent`). */
  'agent.list': { primitive: 'query', plane: 'data', params: hostParams({}), result: hostList(Agent) },
} as const satisfies HostMethodRegistry;
