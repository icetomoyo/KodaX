/**
 * Settings: what a person chose for one Session, such as which model answers
 * and what it may do without asking. A setting that is absent follows the
 * Host's default. A change reaches the Session's Runs that are already going.
 *
 * `session.settings.get` answers with the Session's own choices. The Session
 * view shows what is in effect: those choices, and the Host's default wherever
 * the Session made none.
 *
 * Only the owner on the Host's own machine may choose the shell a Session's
 * commands run in, and only it is sent that choice back: it names a program on
 * the Host and can run setup code there. The same holds for the directories
 * outside the project a Session may write to: they are paths on the Host.
 */
import { z } from 'zod/v4';
import type { KodaXToolMode, KodaXWorkMode } from '@kodax-ai/coding';

import { hostCommandParams, hostParams, hostResult, type HostMethodRegistry } from './schema.js';
import { SessionRef } from './session.js';

const PermissionMode = z.enum(['plan', 'accept-edits', 'auto', 'full-access']);
const WorkMode = z.enum(['agent', 'coding']);
const ToolMode = z.enum(['direct', 'script']);
// The wire schema stays a zod enum this layer owns, but it must still name exactly the
// product's modes; a mismatch here would accept or refuse a mode the Runtime disagrees with.
type SameMembers<A extends string, B extends string> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const _workModeMembers: SameMembers<z.infer<typeof WorkMode>, KodaXWorkMode> = true;
const _toolModeMembers: SameMembers<z.infer<typeof ToolMode>, KodaXToolMode> = true;
void _workModeMembers; void _toolModeMembers;
const RepoIntelligenceMode = z.enum(['auto', 'off', 'light', 'full']);

export const Settings = z.object({
  provider: z.string(),
  model: z.string(),
  /** How hard the model thinks. Which names a model accepts is up to its provider. */
  effort: z.string(),
  /** The effort while `permissionMode` is `plan`, unless `effort` is set. */
  planModeEffort: z.string(),
  /**
   * How much tools may do before a person is asked, from the most careful to the least.
   * `plan` changes nothing in the project. In `auto` the Host judges each call.
   */
  permissionMode: PermissionMode,
  /** The kind of work the Session does. It cannot change once the Session has history. */
  workMode: WorkMode,
  /**
   * How that work reaches the tools: `script` (default) composes leaf tools inside
   * `script_exec` cells while keeping `bash` native; `direct` offers them to the
   * model one call at a time. It may change whenever the Session is idle.
   */
  toolMode: ToolMode,
  /** The model that judges tool calls in `auto`. */
  autoModeClassifierModel: z.string(),
  /** How full the context gets, in percent, before the Host summarises the older part. */
  compactionTriggerPercent: z.number(),
  /** The same threshold in tokens. Zero turns it off. */
  compactionTriggerTokens: z.number(),
  /** The most turns one Run takes before the Host stops it. */
  maxIter: z.number(),
  /** How much of the repository the Host indexes for the model. */
  repoIntelligenceMode: RepoIntelligenceMode,
  repoIntelligenceTrace: z.boolean(),
  /** Whether the model thinks while it summarises, and how hard. */
  compactionReasoning: z.union([z.boolean(), z.object({ effort: z.string() })]),
}).partial();

/**
 * The shell a Session's commands run in, as the SDK's shell-execution contract:
 * `version` 1, `shell` (`kind`, which is `pwsh`, `powershell`, `cmd`, `bash` or
 * `zsh`, then `executable`, `args` and `profile`), and optionally `environment`,
 * `cache` and `probeTimeoutMs`. The Host checks the rest.
 */
const ShellExecution = z.record(z.string(), z.unknown());

/**
 * Directories outside the project the Session writes to as if they were in it:
 * Accept Edits writes there without asking, and the shell sandbox may write
 * there. Each is an existing absolute directory on the Host that is not the
 * filesystem root and does not hold the user home or a KodaX home. Inside a
 * KodaX home only a directory the agent already writes without asking
 * qualifies, such as `wikis/<id>`; memory, credentials, configuration, Host
 * extensions and internal state do not. At most 16. A Run reads them when it
 * starts and leaves out any that no longer qualify.
 */
const WritableRoots = z.array(z.string().min(1).max(4096)).max(16);

/**
 * Directories mounted read-only for this Session: text writes (`write`, `edit`,
 * etc.) are refused in every permission mode including Full Access, and the
 * shell sandbox denies writes there in Plan, Accept Edits and Auto. Each is an
 * existing absolute directory on the Host that is not the filesystem root and
 * does not hold the user home or a KodaX home. Inside a KodaX home only an
 * open directory qualifies, such as `wikis/<id>` or `wikis/<id>/raw`; it may
 * live inside the project or a writable root, but may not equal or hold the
 * project root or any writable root. At most 16. A Run reads them when it
 * starts and leaves out any that no longer qualify.
 */
const ReadOnlyRoots = z.array(z.string().min(1).max(4096)).max(16);
const SkillDirs = z.array(z.string().min(1).max(4096)).max(16);

/** What the owner on the Host's own machine is sent: the settings, plus the shell, writable roots and read-only roots it chose. */
const LocalSettings = Settings.extend({
  shellExecution: ShellExecution.optional(),
  skillDirs: SkillDirs.optional(),
  writableRoots: WritableRoots.optional(),
  readOnlyRoots: ReadOnlyRoots.optional(),
});

const Model = z.string().min(1).max(256);
const Effort = z.string().min(1).max(64);

/** Names the settings to change. `null` clears one, so it follows the Host's default again. */
const SettingsPatch = z.strictObject({
  provider: z.string().min(1).max(128).nullable(),
  model: Model.nullable(),
  effort: Effort.nullable(),
  planModeEffort: Effort.nullable(),
  permissionMode: PermissionMode.nullable(),
  workMode: WorkMode.nullable(),
  /** `null` goes back to `script` (the default). The Session's work surface stays as it is. */
  toolMode: ToolMode.nullable(),
  autoModeClassifierModel: Model.nullable(),
  compactionTriggerPercent: z.number().min(0).max(100).nullable(),
  compactionTriggerTokens: z.int().min(0).nullable(),
  maxIter: z.int().min(1).nullable(),
  repoIntelligenceMode: RepoIntelligenceMode.nullable(),
  repoIntelligenceTrace: z.boolean().nullable(),
  compactionReasoning: z.union([z.boolean(), z.strictObject({ effort: Effort })]).nullable(),
  /** The shell the Session's commands run in. Owner only: it names a program on the Host. */
  shellExecution: ShellExecution.nullable(),
  /** Directories outside the project the Session may write to. Owner only: they are paths on the Host. */
  writableRoots: WritableRoots.nullable(),
  /** Additional directories to discover Skills in for this Session. */
  skillDirs: SkillDirs.nullable(),
  /** Directories mounted read-only for this Session. Owner only: they are paths on the Host. */
  readOnlyRoots: ReadOnlyRoots.nullable(),
}).partial();

const SettingsState = {
  settings: Settings,
  /** Changes whenever a setting does. */
  revision: z.string(),
  /** The Session has history, so `workMode` can no longer change. `toolMode` still can. */
  workModeLocked: z.boolean(),
};

const LocalSettingsState = hostResult({
  ...SettingsState,
  settings: LocalSettings,
  /** Session choices after applying its captured defaults, at this same revision. */
  effective: Settings.pick({ provider: true, model: true, permissionMode: true, effort: true, planModeEffort: true }).extend({
    /** The effort outside plan mode, even while a plan-specific choice takes precedence. */
    baseEffort: z.string().optional(),
  }),
});

export const SETTINGS_METHODS = {
  /** The Session's settings and their `revision`. */
  'session.settings.get': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ sessionId: SessionRef }),
    result: hostResult(SettingsState),
    localResult: LocalSettingsState,
  },
  /**
   * Answers with the settings as they are after the change.
   * With `ifRevision`, fails with `conflict` when the settings changed since that revision was read,
   * unless they already hold what the patch asks, as when it is sent again after it applied.
   */
  'session.settings.update': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      patch: SettingsPatch,
      ifRevision: z.string().min(1).max(64).optional(),
    }),
    restricted: { 'patch.shellExecution': 'local', 'patch.writableRoots': 'local', 'patch.readOnlyRoots': 'local', 'patch.skillDirs': 'local' },
    result: hostResult(SettingsState),
    localResult: LocalSettingsState,
  },
} as const satisfies HostMethodRegistry;
