import type { createHostIntegrations } from '../host-integrations.js';
import type { RuntimeInvocationService } from '../runtime-invocations.js';
import { createRuntimeProductCommandService } from '../runtime-product-commands.js';
import type { createRuntimeReviewPreparationService } from '../runtime-review-preparation.js';
import { createRuntimeConflictError } from './errors.js';
import type {
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeRunServiceInternal,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
  RuntimeTrustedWorkflowStartInput,
} from './internal-types.js';
import { runtimeSessionActiveRunOwner } from './run-state.js';
import { assertSessionMutationAllowed } from './session-settings.js';
import type { createRuntimeWorkflowService } from './workflow-service.js';
import { resolveSessionPreparationRoot } from './workspace-sandbox-roots.js';

export function createHostProductCommands({
  integrations, invocations, reviewPreparation, workflows, runService, ensureOpen,
  sessionAdmission, settingsOwner, sessionOperations, runs, persistence, activeCompactions,
}: {
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly invocations: RuntimeInvocationService;
  readonly reviewPreparation: ReturnType<typeof createRuntimeReviewPreparationService>;
  readonly workflows: ReturnType<typeof createRuntimeWorkflowService>;
  readonly runService: RuntimeRunServiceInternal;
  readonly ensureOpen: () => void;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly persistence: RuntimePersistence;
  readonly activeCompactions: Set<string>;
}) {
  return createRuntimeProductCommandService({
    extensionRuntime: integrations.global,
    prepareCommand: invocations.prepareCommand,
    reviewPreparation,
    startReviewWorkflow: async (input, projectRoot, workflow) => {
      const started = await workflows.startAdmitted({ sessionId: input.sessionId, projectRoot,
        source: { kind: 'name', name: workflow.builtinName }, args: workflow.builtinArgs,
        metadata: { source: 'review' },
        productInput: { sessionId: input.sessionId, inputId: input.inputId,
          text: `/review${input.args?.length ? ` ${input.args.join(' ')}` : ''}` },
      } as RuntimeTrustedWorkflowStartInput);
      return started.kind === 'started' ? { kind: 'started', runId: started.runId }
        : { kind: 'completed', success: false, message: started.reason };
    },
    startInvocation: (input, invocation) => runService.startPreparedInvocation(input, invocation),
    startToolInvocation: (input, toolInvocation) => runService.startAdmitted({
      sessionId: input.sessionId, inputId: input.inputId,
      prompt: `/${input.name}${input.args?.length ? ` ${input.args.join(' ')}` : ''}`,
      commandInput: input, options: { toolInvocation }, permissionBroker: 'runtime',
    }),
    startedRun: async (sessionId, inputId) => (await runService.getInput(sessionId, inputId))?.runId,
    acceptedRun: (input) => runService.acceptedRun(input),
    withSession: async (sessionId, read) => {
      ensureOpen();
      const session = await sessionAdmission.loadRequired(sessionId);
      const settings = (await settingsOwner.read(sessionId)).value;
      const projectRoot = resolveSessionPreparationRoot(session, settings);
      return read({ projectRoot, workingDirectory: settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? projectRoot });
    },
    withIdleSession: (sessionId, execute) => sessionOperations.run(sessionId, async () => {
      ensureOpen();
      const session = await sessionAdmission.loadExecutable(sessionId);
      await assertSessionMutationAllowed(sessionId, (id) => runtimeSessionActiveRunOwner(id, runs, persistence));
      if (activeCompactions.has(sessionId)) throw createRuntimeConflictError('Session is compacting.', 0);
      const settings = (await settingsOwner.read(sessionId)).value;
      const projectRoot = resolveSessionPreparationRoot(session, settings);
      return execute({ projectRoot, workingDirectory: settings.executionCwd ?? session.runtimeInfo?.executionCwd ?? projectRoot });
    }),
  });
}
