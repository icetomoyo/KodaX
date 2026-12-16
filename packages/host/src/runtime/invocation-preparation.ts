import { createRuntimeInvocationService, type RuntimeInvocationService } from '../runtime-invocations.js';
import { createRuntimeReviewPreparationService } from '../runtime-review-preparation.js';
import { createAsrtShellSandbox } from '../sandbox-runtime.js';
import { parseSessionPolicy } from '../session-policy.js';
import { usableSessionRoots } from '../session-writable-roots.js';
import { listRuntimeCommands } from './catalog-discovery.js';
import { readRuntimeConfig } from './config-values.js';
import type { RuntimeSessionAdmission, RuntimeSessionOperationGate, RuntimeSessionSettingsOwner } from './internal-types.js';
import { resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import { resolveSessionPreparationRoot, sameHostPath } from './workspace-sandbox-roots.js';
import type { PluginSkillPathEntry } from '@kodax-ai/agent';
import { toolBash } from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

export function prepareHostInvocations({
  ensureOpen, sessionAdmission, settingsOwner, activeCompactions, configHome, sessionOperations, extensionSkillEntries,
}: {
  readonly ensureOpen: () => void;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly activeCompactions: Set<string>;
  readonly configHome: string;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly extensionSkillEntries?: (sessionId?: string) => readonly PluginSkillPathEntry[] | undefined;
}) {
  const reviewPreparation = createRuntimeReviewPreparationService(async (input) => {
      ensureOpen();
      const session = await sessionAdmission.loadExecutable(input.sessionId);
      const workspace = resolveSessionPreparationRoot(session, (await settingsOwner.read(input.sessionId)).value);
      if (!sameHostPath(fs.realpathSync.native(input.projectRoot), fs.realpathSync.native(workspace))) {
        throw Object.assign(new Error('Review project must match the Session workspace.'), { code: 'session_not_admitted' });
      }
      if (activeCompactions.has(input.sessionId)) {
        throw Object.assign(new Error('Session compaction is in progress.'), { code: 'conflict' });
      }
    });
  // Skill preparation uses the admitted Session and the existing shell policy.
  const preparationController = new AbortController();
  const preparations = new Set<Promise<unknown>>();
  const invocationService = createRuntimeInvocationService({
    configHome,
    listCommands: listRuntimeCommands,
    extensionSkillEntries,
    sessionSkillDirs: async sessionId => {
      await sessionAdmission.loadExecutable(sessionId);
      return (await settingsOwner.read(sessionId)).value.skillDirs;
    },
    resolveSkillContext: async (input, preparationOptions) => {
      ensureOpen();
      if (input.sessionId === undefined) return { workingDirectory: input.projectRoot, disableDynamicContext: true };
      const session = await sessionAdmission.loadExecutable(input.sessionId);
      const sessionPolicy = parseSessionPolicy(session.runtimeInfo?.policy);
      if (sessionPolicy?.skills !== undefined && !sessionPolicy.skills.includes(input.name)) {
        throw Object.assign(
          new Error(`Skill "${input.name}" is not allowed by the current Session policy.`),
          { code: 'permission_denied' as const },
        );
      }
      const settings = (await settingsOwner.read(input.sessionId)).value;
      const workspace = resolveSessionPreparationRoot(session, settings);
      if (!sameHostPath(fs.realpathSync.native(workspace), fs.realpathSync.native(input.projectRoot))) {
        throw Object.assign(new Error('Skill project must match the Session workspace.'), { code: 'session_not_admitted' });
      }
      const cwd = settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? workspace;
      if (sessionPolicy?.skillExecution?.dynamicContext === false) {
        return { workingDirectory: cwd, projectRoot: workspace, sessionId: input.sessionId, disableDynamicContext: true };
      }
      const { readOnlyRoots: skillReadOnlyRoots } = usableSessionRoots(settings, workspace);
      const shellSandbox = createAsrtShellSandbox({
        workspaceRoot: workspace,
        readOnlyRoots: skillReadOnlyRoots,
        shouldSandbox: () => true,
      });
      return {
        workingDirectory: cwd, projectRoot: workspace, sessionId: input.sessionId,
        executeDynamicContext: async (command) => {
          preparationOptions?.signal?.throwIfAborted();
          ensureOpen();
          await sessionAdmission.loadExecutable(input.sessionId!);
          const liveSettings = resolveEffectiveRuntimeSessionSettings(readRuntimeConfig(path.join(configHome, 'config.json')),
            (await settingsOwner.read(input.sessionId!)).value);
          const mode = hostInfrastructure.normalizePermissionMode(liveSettings.permissionMode);
          if (mode === 'plan') throw new Error('Dynamic context disabled by host. Skill `!`cmd`` blocks are not allowed in Plan mode.');
          if (!hostInfrastructure.isBashReadCommand(command)) throw new Error('Dynamic context permits only read-only commands.');
          const output = await toolBash({ command, timeout: 10 }, {
            configHome,
            backups: new Map(), executionCwd: cwd, gitRoot: workspace,
            abortSignal: preparationOptions?.signal,
            toolCallId: `skill-context-${randomUUID()}`,
            shellExecution: liveSettings.shellExecution,
            shellSandbox,
            resolveShellPermissionMode: () => mode,
            ...(mode === 'full-access' ? { authorizeShellHostExecution: async () => true as const } : {}),
          });
          const marker = /\nExit: (\d+)\n/.exec(output);
          if (marker === null || marker[1] !== '0') throw new Error(output);
          return output.slice(marker.index + marker[0].length).trimEnd();
        },
      };
    },
    reviewPreparation: {
      ...reviewPreparation,
      prepareReview: (input) => sessionOperations.run(input.sessionId, () => reviewPreparation.prepareReview(input)),
    },
  });
  const invocations: RuntimeInvocationService = {
    ...invocationService,
    prepareSkill(input, requestOptions) {
      ensureOpen();
      const signal = requestOptions?.signal
        ? AbortSignal.any([preparationController.signal, requestOptions.signal])
        : preparationController.signal;
      const pending = invocationService.prepareSkill(input, { signal });
      preparations.add(pending);
      void pending.then(() => preparations.delete(pending), () => preparations.delete(pending));
      return pending;
    },
  };
  return { invocations, reviewPreparation, preparationController, preparations };
}
