import { createRuntimeConflictError } from './errors.js';
import type {
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeTrustedStartRunInput,
  RuntimeTrustedWorkflowStartInput,
  WorkflowHostLimits,
} from './internal-types.js';
import type {
  RuntimeEventType,
  RuntimeRunHandle,
  RuntimeSessionService,
  RuntimeWorkflowFilter,
  RuntimeWorkflowService,
  RuntimeWorkflowStartInput,
  RuntimeWorkflowStartResult,
  RuntimeWorkflowStartSource,
} from './types.js';
import { isRecord } from './validation.js';
import type { WorkflowModule, WorkflowProcessEvent, WorkflowProcessSnapshot } from '@kodax-ai/agent';
import {
  discoverSavedWorkflows,
  getBuiltinWorkflow,
  getDefaultWorkflowRunManager,
  type KodaXOptions,
  type KodaXResult,
  loadSavedWorkflow,
  protectWorkflowProject,
  startManagedWorkflow,
} from '@kodax-ai/coding';
import { getRunScopedConfig, runWithScopedConfig } from '@kodax-ai/llm';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

export function createHostWorkflows(deps: {
  readonly configHome: string;
  readonly sessionService: RuntimeSessionService;
  readonly runService: RuntimeRunServiceInternal;
  readonly runs: Map<string, RuntimeRunRecord>;
}): ReturnType<typeof createRuntimeWorkflowService> {
  const { configHome, runs } = deps;
  return createRuntimeWorkflowService({
    configHome,
    async startRun(input, workflow, admitted) {
      const sessionId = input.sessionId ?? (await deps.sessionService.create({ projectPath: input.projectRoot, temporary: true })).id;
      const { providerCredential, providerCredentialProvider, providerCredentialAccess, origin, trustedRunId } = input as RuntimeTrustedWorkflowStartInput;
      const productInput = (input as RuntimeTrustedWorkflowStartInput).productInput
        ?? (input.inputId === undefined ? undefined : { sessionId, inputId: input.inputId, text: workflowStartText(input.source) });
      // An input the Session accepted before is answered with its Run, so this start began nothing.
      const repeated = productInput !== undefined && await deps.runService.getInput(sessionId, productInput.inputId) !== null;
      const trusted: RuntimeTrustedStartRunInput = {
        ...(providerCredential !== undefined ? { providerCredential } : {}),
        ...(providerCredentialProvider !== undefined ? { providerCredentialProvider } : {}),
        ...(providerCredentialAccess !== undefined ? { providerCredentialAccess } : {}),
        ...(origin !== undefined ? { origin } : {}),
        ...(trustedRunId !== undefined ? { trustedRunId } : {}),
        sessionId,
        productSession: input.settingsDefaults === 'product',
        input: { type: 'text', text: productInput?.text ?? workflowStartText(input.source) },
        ...(productInput !== undefined ? { productInput } : {}),
        mode: 'managed_task',
        workflow,
        options: {
          ...(input.provider !== undefined ? { provider: input.provider } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          context: { gitRoot: input.projectRoot },
        },
      };
      try {
        const run = await (admitted ? deps.runService.startAdmitted(trusted) : deps.runService.start(trusted));
        return repeated ? { ...run, repeated } : run;
      } catch (error) {
        if (input.sessionId === undefined) {
          try { await deps.sessionService.delete(sessionId); }
          catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Workflow startup and temporary Session cleanup failed.'); }
        }
        throw error;
      }
    },
    async stopRun(runId) {
      if (!runs.has(runId)) return false;
      return (await deps.runService.abort(runId)).accepted;
    },
  });
}

/** The lower of each limit the Run brings and the Host config sets. A tokenBudget of 0 sets none. */
export function withConfiguredWorkflowLimits(
  policy: WorkflowHostLimits | undefined,
  configured: unknown,
): WorkflowHostLimits | undefined {
  if (!isRecord(configured)) return policy;
  const limit = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
  const lower = (own: number | undefined, config: unknown): number | undefined => {
    const host = limit(config);
    return host === undefined ? own : Math.min(host, limit(own) ?? host);
  };
  const maxAgents = lower(policy?.maxAgents, configured.maxAgents);
  const tokenBudget = lower(policy?.tokenBudget, configured.tokenBudget);
  if (maxAgents === policy?.maxAgents && tokenBudget === policy?.tokenBudget) return policy;
  return {
    ...policy,
    ...(maxAgents === undefined ? {} : { maxAgents }),
    ...(tokenBudget === undefined ? {} : { tokenBudget }),
  };
}

export function workflowRunsProjectKey(root: string): string {
  // Port of the REPL's deriveProjectKeyFromRoot (the runtime must not depend
  // on the UI package): canonical case-folded root -> slug + short hash, so
  // Host-owned run dirs match the /workflow convention once the UI rewires
  // onto this service.
  const folded = path.resolve(root).replace(/\\/g, "/").toLowerCase();
  const slug = folded.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const readable = slug.length > 42 ? slug.slice(slug.length - 42) : slug;
  const hash = createHash("sha256").update(folded).digest("hex").slice(0, 10);
  return readable ? `${readable}-${hash}` : hash;
}

export function createRuntimeWorkflowService(deps: {
  readonly configHome: string;
  /** `repeated` when the Session had accepted the start's input before, so no Run began. */
  readonly startRun: (input: RuntimeWorkflowStartInput, workflow: NonNullable<RuntimeTrustedStartRunInput['workflow']>, admitted?: boolean) =>
    Promise<RuntimeRunHandle & { readonly repeated?: boolean }>;
  readonly stopRun: (runId: string) => Promise<boolean>;
}): RuntimeWorkflowService & { startAdmitted(input: RuntimeWorkflowStartInput): Promise<RuntimeWorkflowStartResult> } {
  const manager = getDefaultWorkflowRunManager();
  // The manager serves every runtime of the process, and two Hosts can hold Sessions of the same id: a Session's
  // workflows are those whose files this Host keeps.
  const hostRuns = path.join(deps.configHome, 'workflow-runs');
  const matches = (filter: RuntimeWorkflowFilter, process: WorkflowProcessSnapshot): boolean =>
    workflowMatches(filter, process) && (filter.sessionId === undefined || isWithin(hostRuns, manager.get(process.runId)?.runDir));
  // A start sent again while the first is still starting gets the first's answer.
  const starting = new Map<string, Promise<RuntimeWorkflowStartResult>>();
  const start = async (input: RuntimeWorkflowStartInput, admitted = false): Promise<RuntimeWorkflowStartResult> => {
    if (input.inputId === undefined) return startOnce(input, admitted);
    if (input.sessionId === undefined) throw new Error('A workflow start names its input only within a Session.');
    const key = JSON.stringify([input.sessionId, input.inputId]);
    const first = starting.get(key);
    if (first !== undefined) return first;
    const started = startOnce(input, admitted).finally(() => starting.delete(key));
    starting.set(key, started);
    return started;
  };
  const startOnce = async (input: RuntimeWorkflowStartInput, admitted: boolean): Promise<RuntimeWorkflowStartResult> => {
    // FEATURE_298 T22 — trusted Host-side resolution: names resolve against
    // built-ins/saved dirs here; inline/request sources are validated by
    // startManagedWorkflow exactly like the run_workflow tool path.
    let source:
      | { kind: "inline"; manifest: unknown; source: string }
      | { kind: "request"; request: string }
      | { kind: "saved"; module: WorkflowModule };
    if (input.source.kind === "name") {
      const name = input.source.name;
      const builtin = getBuiltinWorkflow(name);
      if (builtin !== undefined) {
        source = { kind: "saved", module: builtin };
      } else {
        const saved = (
          await discoverSavedWorkflows({
            project: path.join(input.projectRoot, ".kodax", "workflows"),
            personal: path.join(deps.configHome, "workflows"),
          })
        ).find((ref) => ref.name === name);
        if (saved === undefined) {
          return {
            kind: "declined",
            reason: `Workflow not found: ${input.source.name}`,
          };
        }
        source = { kind: "saved", module: await loadSavedWorkflow(saved.path) };
      }
    } else {
      source = input.source;
    }
    let onStarted!: (result: RuntimeWorkflowStartResult) => void;
    const startup = new Promise<RuntimeWorkflowStartResult>((resolve) => { onStarted = resolve; });
    const run = await deps.startRun(input, {
      onStarted,
      source,
      args: input.args ?? {},
      runsBaseDir: path.join(deps.configHome,
        "workflow-runs",
        workflowRunsProjectKey(input.projectRoot),
      ),
      ...(input.metadata !== undefined ? { processMetadata: input.metadata } : {}),
    }, admitted);
    if (run.repeated === true) return { kind: 'started', runId: run.runId };
    return Promise.race([startup, run.result.then((result): RuntimeWorkflowStartResult => {
      if (result.error) throw result.error;
      return { kind: 'declined', reason: result.terminal?.message ?? `Workflow did not start (${result.phase}).` };
    })]);
  };
  return {
    start: (input) => start(input),
    startAdmitted: (input) => start(input, true),
    async list(filter) {
      const described = manager.list()
        .filter((run) => !filter?.runId || run.runId === filter.runId)
        .map((run) => {
          const process = manager.getWorkflowProcessSnapshot(run.runId);
          if (process === undefined) throw new Error(`Workflow process is unavailable: ${run.runId}`);
          return { run, process };
        })
        .filter(({ process }) => matches(filter ?? {}, process));
      const selected = filter?.limit === undefined
        ? described
        : described.slice(0, filter.limit);
      return selected.map(({ run, process }) => ({ ...run, updatedAt: process.updatedAt,
        ...(process.displayName !== undefined ? { displayName: process.displayName } : {}) }));
    },

    async get(runId) {
      return manager.getWorkflowProcessSnapshot(runId);
    },

    subscribe(filter, listener) {
      const unsubscribe = manager.subscribeWorkflowProcess((event) => {
        if (filter.runId && event.snapshot.runId !== filter.runId) return;
        if (!matches(filter, event.snapshot)) return;
        listener(event);
      });
      return { close: unsubscribe };
    },

    async pause(runId) {
      return manager.pause(runId);
    },

    async resume(runId) {
      return manager.resume(runId);
    },

    async stop(runId, options) {
      if (options !== undefined && manager.getWorkflowProcessSnapshot(runId)?.hostMetadata?.ownerSessionId !== options.sessionId) {
        throw createRuntimeConflictError('Workflow does not belong to the requested Session.', 0);
      }
      const accepted = await deps.stopRun(runId);
      return manager.stop(runId) || accepted;
    },
  };
}

/** What a workflow start says in its Session's conversation. */
function workflowStartText(source: RuntimeWorkflowStartSource): string {
  return `Start workflow ${source.kind === 'name' ? source.name : 'from reviewed source'}.`;
}

/** Whether a workflow passes the filter's Session and activity conditions. */
function workflowMatches(filter: RuntimeWorkflowFilter, process: WorkflowProcessSnapshot): boolean {
  if (filter.activeOnly === true && isFinalWorkflowStatus(process.status)) return false;
  return filter.sessionId === undefined || process.hostMetadata?.ownerSessionId === filter.sessionId;
}

function isWithin(directory: string, file: string | undefined): boolean {
  if (!file) return false;
  const relative = path.relative(directory, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export async function executeRuntimeWorkflow(
  workflow: NonNullable<RuntimeTrustedStartRunInput['workflow']>,
  options: KodaXOptions,
  runId: string,
  sessionId: string,
  signal: AbortSignal,
): Promise<KodaXResult> {
  const started = await runWithScopedConfig({ ...getRunScopedConfig(),
    ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
    sessionId,
  }, () => startManagedWorkflow({ ...workflow, options, runId, signal,
    processMetadata: { ...workflow.processMetadata, hostMetadata: { ...workflow.processMetadata?.hostMetadata,
      ownerSessionId: sessionId, ownerRunId: runId } } }));
  workflow.onStarted?.(started.kind === 'started' ? { kind: 'started', runId } : started);
  if (started.kind === 'declined') throw new Error(started.reason);
  const outcome = await started.managed.done;
  if (outcome.kind === 'failed' && !signal.aborted) throw outcome.error;
  return {
    success: outcome.kind === 'completed',
    lastText: started.managed.getSnapshot?.()?.resultText ?? '',
    messages: [],
    sessionId,
    ...(signal.aborted ? { interrupted: true } : {}),
  };
}

/** Resolve aliases once at project/Run admission, never on each tool call. */
export async function protectRuntimeWorkflowProject(projectRoot: string | undefined): Promise<void> {
  if (projectRoot === undefined) return;
  let canonical: string;
  try { canonical = await fs.promises.realpath(projectRoot); }
  catch (error: unknown) {
    if (!isRecord(error) || !['ENOENT', 'ENOTDIR'].includes(String(error.code))) throw error;
    // Ordinary not-yet-created project roots retain their existing behavior;
    // known Workflow paths must still pass the protection helper's owner check.
    await protectWorkflowProject(projectRoot);
    return;
  }
  await protectWorkflowProject(canonical);
}

export function workflowEventType(event: WorkflowProcessEvent): RuntimeEventType {
  if (event.type === "workflow_started") return "workflow.started";
  if (event.type === "workflow_finished") return "workflow.finished";
  return "workflow.updated";
}

function isFinalWorkflowStatus(
  status: WorkflowProcessSnapshot["status"],
): boolean {
  return (
    status === "completed" || status === "failed" || status === "cancelled"
  );
}
