import { createHash } from 'node:crypto';

import {
  AgentActorController,
  AgentExecutionError,
  emitKodaXDiagnostic,
  getMessageQueue,
  type AgentActorClient,
  type AgentActorOwner,
  type AgentBudgetPort,
  type AgentExecutorPlaneBinding,
  type AgentActorStore,
  type AgentControllerHealth,
  type AgentEvent,
  type AgentExecutionInput,
  type AgentExecutionResult,
  type AgentIterationProgress,
  type AgentMailboxMessage,
  type AgentMetadataValue,
  type AgentSpawnInput,
  type AgentTaskSnapshot,
  type AgentTurn,
  type AgentTurnRef,
  type AgentFollowupResult,
  type AgentTurnExecutor,
} from '@kodax-ai/agent';
import {
  createProviderCredentialLeaseScope,
  currentProviderCredentialLeaseProviders,
  deriveCurrentProviderCredentialLeaseScope,
  normalizeReasoningEffortValue,
  runWithProviderCredentialLeaseScope,
  runWithoutProviderCredentialScope,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestAttribution,
  type KodaXTaskResultMetadata,
  type ProviderCredentialLeaseAccess,
  type ProviderCredentialLeaseScope,
} from '@kodax-ai/llm';

import { executeChildAgents, narrowAllowPrivateNetwork, narrowMaxBashTimeoutSeconds } from '../child-executor.js';
import { loadGenerationCheckpoint, parseGenerationCheckpoint } from '../generation-checkpoint.js';
import type {
  ClientActorMutationOptions,
  CodingActorCredentialAccessFactory,
  CodingActorEnvironment,
  CodingActorEnvironmentFactory,
  KodaXActorSession,
  KodaXChildContextBundle,
  KodaXChildModelHint,
  KodaXManagedWorkBudget,
  KodaXMessage,
  KodaXOptions,
  KodaXToolExecutionContext,
} from '../types.js';
import {
  PATTERN_DISPOSITION_ENVELOPE_SCHEMA,
  parsePatternDispositionEnvelope,
  toAgentMetadataValue,
  type PatternDispositionEnvelope,
} from '../orchestration/pattern-result.js';
import {
  assertPatternEvidenceRefVisible,
  readStoredActorStrategy,
  type StoredActorStrategyMetadata,
} from '../orchestration/pattern-strategy.js';
import { actorQueueId } from './actor-queue.js';

export { actorQueueId } from './actor-queue.js';

const DEFAULT_MAX_CHILD_ITERATIONS = 200;

function readActorGenerationCheckpoint(turn: AgentTurn, actorPath: string) {
  const value = turn.checkpoint;
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !('kind' in value) || value.kind !== 'generation' || value.actorPath !== actorPath || value.actorTurnId !== turn.turnId) return undefined;
  return parseGenerationCheckpoint(value.history);
}

function readCheckpointOwnerRunId(turn: AgentTurn): string | undefined {
  const value = turn.checkpoint;
  return value && typeof value === 'object' && 'ownerRunId' in value && typeof value.ownerRunId === 'string' ? value.ownerRunId : undefined;
}

export interface CodingActorSessionOptions {
  readonly historyStorage?: import('@kodax-ai/agent').KodaXSessionStorage;
  readonly maxConcurrentThreadsPerSession?: number;
  readonly sessionId?: string;
  readonly store?: AgentActorStore;
  readonly executor?: AgentTurnExecutor;
  readonly budget?: AgentBudgetPort;
  readonly owner?: AgentActorOwner;
  readonly isOwnerAlive?: (owner: AgentActorOwner) => boolean | Promise<boolean>;
  readonly onHealthChanged?: (health: AgentControllerHealth) => void;
  readonly onEventCommitted?: (event: AgentEvent) => void | Promise<void>;
  /**
   * Whether the Run that owned a checkpoint can still resume it after a restart.
   * A turn whose owner cannot is interrupted on load instead of waiting for a
   * resume nothing will send.
   */
  readonly canResumeCheckpointOwner?: (ownerRunId: string) => boolean;
  /** A Host keeps child Agents past the Run that spawned them; see KodaXActorHost. */
  readonly childrenOutliveRun?: boolean;
}

export type { CodingActorEnvironment, CodingActorEnvironmentFactory, CodingActorCredentialTarget, CodingActorCredentialAccessFactory } from '../types.js';

type ActorFollowupHostOptions = NonNullable<
  Parameters<AgentActorController['followup']>[4]
>;
type ActorStartPlan = Parameters<NonNullable<ActorFollowupHostOptions['beforeLaunch']>>[0];
type ActorFollowupTarget = Parameters<NonNullable<ActorFollowupHostOptions['validateTarget']>>[0];
/** One Runtime-owned Actor tree for one KodaX session. */
export type CodingActorSession = KodaXActorSession;
export const CodingActorSession: new (options?: CodingActorSessionOptions) => CodingActorSession = class CodingActorSession {
  private readonly controller: AgentActorController;
  private readonly turnExecutors = new Map<string, AgentTurnExecutor>();
  private readonly turnCredentialAccess = new Map<string, ProviderCredentialLeaseAccess>();
  private readonly turnEnvironments = new Map<string, CodingActorEnvironmentFactory>();
  private readonly environmentsByActor = new Map<string, CodingActorEnvironment>();
  private readonly clientTurnOwners = new Map<string, string>();
  private readonly executingTurns = new Map<string, { readonly actorPath: string; readonly principalId?: string; readonly settled: Promise<unknown> }>();
  private environment?: CodingActorEnvironment;
  private activeBudget?: AgentBudgetPort;
  readonly childrenOutliveRun: boolean;

  constructor(private readonly sessionOptions: CodingActorSessionOptions = {}) {
    this.activeBudget = sessionOptions.budget;
    this.childrenOutliveRun = sessionOptions.childrenOutliveRun === true;
    const executor: AgentTurnExecutor = {
      execute: (input) => {
        const dispatch = (): Promise<AgentExecutionResult> => {
        const executeTurn = async (): Promise<AgentExecutionResult> => {
          const factory = this.turnEnvironments.get(input.turn.turnId);
          this.turnEnvironments.delete(input.turn.turnId);
          const executionKey = metadataString(input.turn.metadata?.executionKey);
          const registered = executionKey ? this.turnExecutors.get(executionKey) : undefined;
          if (registered && factory === undefined) return registered.execute(input);
          if (input.actor.kind === 'external' && sessionOptions.executor) {
            return sessionOptions.executor.execute(input);
          }
          let inherited: CodingActorEnvironment | undefined;
          for (let parent = input.actor.parentPath; parent; parent = parent.slice(0, parent.lastIndexOf('/'))) {
            inherited = this.environmentsByActor.get(parent);
            if (inherited) break;
          }
          const environment = factory === undefined ? inherited ?? this.environment : await factory(input);
          if (!environment) throw new Error('Actor session is not attached to an active KodaX run.');
          if (factory !== undefined) this.environmentsByActor.set(input.actor.path, environment);
          try {
            if (input.turn.checkpoint && environment.options.context?.runtimeRunId) {
              await this.resumeGenerationChildren(environment.options.context.runtimeRunId, input.actor.path);
            }
            const execution =
            { ...input, signal: environment.signal ? AbortSignal.any([input.signal, environment.signal]) : input.signal,
              actor: environment.tools === undefined ? input.actor : { ...input.actor, capabilities: {
                ...input.actor.capabilities, tools: environment.tools.filter(tool => input.actor.capabilities.tools.includes('*')
                  || input.actor.capabilities.tools.includes(tool)),
              } } };
            const operation = async () => executionKey
              ? registered ? registered.execute(execution)
                : (await import('../workflows/agent-adapter.js')).resumeWorkflowGenerationTurn(execution,
                  { ...environment.parentCtx, actorHost: this, actorControl: this.controller.bind(input.actor.parentPath ?? '/root') }, environment.options)
              : executeCodingActorTurn(execution, environment.parentCtx, environment.options, this.controller.bind(input.actor.path));
            // The turn owns its Provider requests. Inheriting the spawning Run's would end
            // a child that outlives that Run when the user stops it.
            const owned = () => runWithProviderRequestAbortSignal(execution.signal, operation);
            const result = await (factory !== undefined && environment.run ? environment.run(owned) : owned());
            if (factory !== undefined) environment.release?.(result);
            return result;
          } catch (error: unknown) { if (factory !== undefined) environment.release?.(undefined, error); throw error; }
        };
        const explicitAccess = this.turnCredentialAccess.get(input.turn.turnId);
        this.turnCredentialAccess.delete(input.turn.turnId);
        if (input.actor.kind === 'external') {
          if (explicitAccess !== undefined) {
            throw new Error(
              'External Agent turns cannot bind Runtime Provider credentials; use credentialRef.',
            );
          }
          return runWithoutProviderCredentialScope(executeTurn);
        }
        if (explicitAccess !== undefined) {
          assertCredentialProvidersAllowed(input, explicitAccess.allowedProviders);
          return runActorTurnInCredentialScope(
            createProviderCredentialLeaseScope(explicitAccess),
            input.signal,
            executeTurn,
          );
        }
        const parentProviders = currentProviderCredentialLeaseProviders();
        if (parentProviders === undefined) return executeTurn();
        const actorProviders = input.actor.capabilities.providers;
        const allowedProviders = parentProviders.filter((provider) => (
          actorProviders.includes('*') || actorProviders.includes(provider)
        ));
        const credentialScope = deriveCurrentProviderCredentialLeaseScope(allowedProviders, {
          kind: 'actor_turn',
          actorPath: input.actor.path,
          turnId: input.turn.turnId,
        });
        if (credentialScope === undefined) return executeTurn();
        return runActorTurnInCredentialScope(credentialScope, input.signal, executeTurn);
        };
        const pending = runWithProviderRequestAttribution({ kind: 'actor_turn', actorPath: input.actor.path, turnId: input.turn.turnId }, dispatch);
        this.executingTurns.set(input.turn.turnId, { actorPath: input.actor.path,
          principalId: this.clientTurnOwners.get(input.turn.turnId) ?? this.turnOwner(input.actor.path), settled: pending });
        void pending.then(() => this.executingTurns.delete(input.turn.turnId), () => this.executingTurns.delete(input.turn.turnId));
        return pending;
      },
    };
    this.controller = new AgentActorController({
      validateCheckpoint: async (actor, turn) => {
        const checkpoint = readActorGenerationCheckpoint(turn, actor.path);
        if (!checkpoint || !sessionOptions.historyStorage) return false;
        const owner = readCheckpointOwnerRunId(turn);
        if (sessionOptions.canResumeCheckpointOwner && (owner === undefined || !sessionOptions.canResumeCheckpointOwner(owner))) return false;
        const saved = await loadGenerationCheckpoint(sessionOptions.historyStorage, checkpoint);
        return saved.scope === 'managed-task-worker';
      },
      maxConcurrentThreadsPerSession: sessionOptions.maxConcurrentThreadsPerSession,
      store: sessionOptions.store,
      owner: sessionOptions.owner,
      isOwnerAlive: sessionOptions.isOwnerAlive,
      executor,
      budget: {
        admit: (input) => this.activeBudget?.admit(input) ?? Promise.resolve({ admitted: true }),
        refund: (turnId) => this.activeBudget?.refund?.(turnId) ?? Promise.resolve(),
        snapshot: () => this.activeBudget?.snapshot?.(),
      },
      warn: (message) => emitKodaXDiagnostic({
        source: 'coding:actors',
        level: 'warn',
        message,
      }),
      onBackgroundError: (error) => emitKodaXDiagnostic({
        source: 'coding:actors',
        level: 'error',
        message: error instanceof Error ? error.message : String(error),
      }),
      onHealthChanged: sessionOptions.onHealthChanged,
      onEventCommitted: sessionOptions.onEventCommitted,
      onMessageCommitted: (message) => publishRootMailboxMessage(
        this.controller,
        message,
        sessionOptions.sessionId,
      ),
    });
  }

  async initialize(): Promise<void> {
    await this.controller.initialize();
  }

  attach(
    parentCtx: KodaXToolExecutionContext,
    options: KodaXOptions,
    callerPath = '/root',
  ): AgentActorClient {
    this.environment = { parentCtx, options };
    this.activeBudget = options.context?.managedWorkBudget
      ? managedWorkBudgetPort(options.context.managedWorkBudget)
      : this.sessionOptions.budget;
    return this.controller.bind(callerPath);
  }

  rootControl(): AgentActorClient {
    return this.controller.bind('/root');
  }

  /** Resume a verified, dormant Actor turn inside the Run that owns its checkpoint. */
  async resumeCheckpointTurn(actorPath: string, turnId: string): Promise<AgentTurnRef> {
    const pending = this.controller.get('/root', actorPath).turns.find(turn => turn.turnId === turnId);
    const executionKey = metadataString(pending?.metadata?.executionKey);
    const checkpoint = pending?.checkpoint;
    if (executionKey && !this.turnExecutors.has(executionKey)
      && (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint) || !('workflow' in checkpoint)
        || !checkpoint.workflow || typeof checkpoint.workflow !== 'object' || Array.isArray(checkpoint.workflow)
        || !('customExecutor' in checkpoint.workflow) || checkpoint.workflow.customExecutor !== false)) throw new Error('Actor recovery requires its original executor binding.');
    await this.controller.resumeCheckpointTurn(actorPath, turnId);
    return { actorPath, turnId, state: 'running' };
  }

  async resumeGenerationChildren(runId: string, parentPath = '/root'): Promise<void> {
    for (const actor of this.rootControl().list().actors) {
      if (actor.parentPath !== parentPath) continue;
      if (actor.kind === 'workflow') {
        await this.resumeGenerationChildren(runId, actor.path);
        continue;
      }
      if (!actor.currentTurnId) continue;
      const turn = this.rootControl().get(actor.path).turns.find(value => value.turnId === actor.currentTurnId);
      if (turn && readCheckpointOwnerRunId(turn) === runId) {
        await this.resumeCheckpointTurn(actor.path, actor.currentTurnId);
      }
    }
  }

  spawnRoot(
    input: AgentSpawnInput,
    options?: ClientActorMutationOptions,
    credentialAccess?: CodingActorCredentialAccessFactory,
    environment?: CodingActorEnvironmentFactory,
  ): Promise<AgentTurnRef> {
    let credentialTurnId: string | undefined;
    const admission = this.controller.spawn('/root', input, {
      ...options,
      ...(credentialAccess === undefined && options?.executionPrincipalId === undefined && environment === undefined
        ? {}
        : {
            beforeLaunch: (plan) => {
              if (credentialAccess !== undefined && plan.actor.kind === 'external') throw externalCredentialBindingError();
              credentialTurnId = plan.turn.turnId;
              if (options?.executionPrincipalId !== undefined) this.clientTurnOwners.set(plan.turn.turnId, options.executionPrincipalId);
              if (environment !== undefined) this.turnEnvironments.set(plan.turn.turnId, environment);
              if (credentialAccess !== undefined) this.turnCredentialAccess.set(plan.turn.turnId, credentialAccess({
                actorPath: plan.actor.path,
                turnId: plan.turn.turnId,
                providers: plan.actor.capabilities.providers,
              }));
              plan.abortController.signal.addEventListener(
                'abort',
                () => this.turnCredentialAccess.delete(plan.turn.turnId),
                { once: true },
              );
            },
          }),
    });
    return admission.catch((error: unknown) => {
      if (credentialTurnId !== undefined) this.turnCredentialAccess.delete(credentialTurnId);
      if (credentialTurnId !== undefined) this.turnEnvironments.delete(credentialTurnId);
      if (credentialTurnId !== undefined) this.clientTurnOwners.delete(credentialTurnId);
      throw error;
    });
  }

  followupRoot(
    actorPath: string,
    objective: string,
    options?: ClientActorMutationOptions,
    credentialAccess?: CodingActorCredentialAccessFactory,
    environment?: CodingActorEnvironmentFactory,
  ): Promise<AgentFollowupResult> {
    let credentialTurnId: string | undefined;
    const strict = credentialAccess !== undefined && options?.credentialLent !== true;
    const validateTarget = credentialAccess === undefined
      ? undefined
      : (actor: ActorFollowupTarget) => {
          if (actor.kind === 'external') throw externalCredentialBindingError();
          if (strict && actor.currentTurnId !== undefined) throw currentTurnCredentialBindingError(actor.path);
        };
    const beforeLaunch = credentialAccess === undefined && options?.executionPrincipalId === undefined && environment === undefined
      ? undefined
      : (plan: ActorStartPlan) => {
          credentialTurnId = plan.turn.turnId;
          if (options?.executionPrincipalId !== undefined) this.clientTurnOwners.set(plan.turn.turnId, options.executionPrincipalId);
          if (environment !== undefined) this.turnEnvironments.set(plan.turn.turnId, environment);
          if (credentialAccess !== undefined) this.turnCredentialAccess.set(plan.turn.turnId, credentialAccess({
            actorPath: plan.actor.path,
            turnId: plan.turn.turnId,
            providers: plan.actor.capabilities.providers,
          }));
          plan.abortController.signal.addEventListener(
            'abort',
            () => this.turnCredentialAccess.delete(plan.turn.turnId),
            { once: true },
          );
        };
    const admission = this.controller.followup('/root', actorPath, objective, undefined, {
      ...options,
      ...(strict ? { requireNewTurn: true } : {}),
      ...(validateTarget === undefined ? {} : { validateTarget }),
      ...(beforeLaunch === undefined ? {} : { beforeLaunch }),
    });
    return admission.catch((error: unknown) => {
      if (credentialTurnId !== undefined) this.turnCredentialAccess.delete(credentialTurnId);
      if (credentialTurnId !== undefined) this.turnEnvironments.delete(credentialTurnId);
      if (credentialTurnId !== undefined) this.clientTurnOwners.delete(credentialTurnId);
      throw error;
    });
  }

  health(): AgentControllerHealth {
    return this.controller.healthSnapshot();
  }

  private turnOwner(actorPath: string): string | undefined {
    const actors = new Map(this.rootControl().list().actors.map(actor => [actor.path, actor]));
    for (let current = actors.get(actorPath); current; current = current.parentPath ? actors.get(current.parentPath) : undefined) {
      const id = current.currentTurnId ?? current.turnIds.at(-1);
      const owner = id === undefined ? undefined : this.clientTurnOwners.get(id);
      if (owner !== undefined) return owner;
    }
    return undefined;
  }

  independentTurnIds(): ReadonlySet<string> {
    return new Set(this.rootControl().list().actors.flatMap(actor => actor.currentTurnId
      && (this.executingTurns.get(actor.currentTurnId)?.principalId ?? this.turnOwner(actor.path)) !== undefined ? [actor.currentTurnId] : []));
  }

  async quiesceClient(principalId: string): Promise<{ readonly turns: readonly Pick<AgentTurnRef, 'actorPath' | 'turnId'>[]; readonly unsettledTurnIds: readonly string[] }> {
    const tree = this.rootControl().list();
    const own = new Map(tree.actors.flatMap(actor => actor.currentTurnId
      && (this.executingTurns.get(actor.currentTurnId)?.principalId ?? this.turnOwner(actor.path)) === principalId
      ? [[actor.currentTurnId, { actorPath: actor.path, turnId: actor.currentTurnId }] as const] : []));
    for (const [turnId, execution] of this.executingTurns) {
      if (execution.principalId === principalId) own.set(turnId, { actorPath: execution.actorPath, turnId });
    }
    if (own.size === 0) return { turns: [], unsettledTurnIds: [] };
    const preserved = new Set(tree.actors.flatMap(actor => actor.currentTurnId && !own.has(actor.currentTurnId) ? [actor.currentTurnId] : []));
    await this.controller.quiesce('client exit requested', preserved);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled([...own.keys()].flatMap(id => this.executingTurns.get(id)?.settled ?? [])),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 1_000); })]);
    } finally { if (timer) clearTimeout(timer); }
    return { turns: [...own.values()], unsettledTurnIds: [...own.keys()].filter(id => this.executingTurns.has(id)) };
  }

  ownerId(): string | undefined {
    return this.sessionOptions.owner?.ownerId;
  }

  ownsDurableFence(): boolean {
    return this.controller.ownsDurableFence();
  }

  createWorkflowOwner(parentPath: string, runId: string): Promise<AgentActorClient> {
    return this.controller.createProtocolOwner(parentPath, runId);
  }

  workflowOwnerSignal(ownerPath: string): AbortSignal {
    return this.controller.protocolOwnerSignal(ownerPath);
  }

  /** Actor interruption is durable intent; resource cleanup waits for the
   * actual executor promises. Only this Workflow's descendants participate. */
  async waitForWorkflowExecutors(runId: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const owner = `/root/workflow:${runId}/`;
    let abort: (() => void) | undefined;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason ?? new Error('Workflow resource settlement aborted.'));
      signal.addEventListener('abort', abort, { once: true });
    });
    try {
      for (;;) {
        signal.throwIfAborted();
        const pending = [...this.executingTurns.values()].filter(turn => turn.actorPath.startsWith(owner));
        if (pending.length === 0) return;
        await Promise.race([Promise.allSettled(pending.map(turn => turn.settled)), cancelled]);
      }
    } finally { if (abort) signal.removeEventListener('abort', abort); }
  }

  settleWorkflowOwner(
    ownerPath: string,
    state: 'completed' | 'failed' | 'interrupted',
    result: AgentExecutionResult & { readonly error?: string },
  ): Promise<void> {
    return this.controller.settleProtocolOwner(ownerPath, state, result);
  }

  bindActor(actorPath: string): AgentActorClient {
    return this.controller.bind(actorPath);
  }

  closeActor(targetPath: string, reason?: string): Promise<void> {
    return this.controller.close('/root', targetPath, reason);
  }

  registerTurnExecutor(key: string, executor: AgentTurnExecutor): () => void {
    if (this.turnExecutors.has(key)) throw new Error(`Actor turn executor is already registered: ${key}`);
    this.turnExecutors.set(key, executor);
    return () => {
      if (this.turnExecutors.get(key) === executor) this.turnExecutors.delete(key);
    };
  }

  async waitForAgentCapacity(signal?: AbortSignal): Promise<boolean> {
    const root = this.controller.bind('/root');
    let cursor = root.eventSnapshot().at(-1)?.sequence ?? 0;
    for (;;) {
      if (signal?.aborted) return false;
      const tree = root.list();
      if (tree.maxConcurrentThreads <= 1) return false;
      if (tree.activeNonRootTurns < tree.maxConcurrentThreads - 1) return true;
      const event = await root.wait(cursor, 250);
      if (event) cursor = event.sequence;
    }
  }

  async close(reason = 'runtime closed'): Promise<void> {
    await this.controller.shutdown(reason);
    this.turnExecutors.clear();
    this.turnCredentialAccess.clear();
    this.turnEnvironments.clear();
    this.environmentsByActor.clear();
    this.clientTurnOwners.clear();
    this.environment = undefined;
  }

  quiesceTurn(turnId: string, reason?: string): Promise<void> {
    return this.controller.quiesce(reason, undefined, turnId);
  }

  quiesce(
    reason = 'runtime quiesced',
    preservedTurnIds?: ReadonlySet<string>,
  ): Promise<void> {
    return this.controller.quiesce(reason, preservedTurnIds);
  }

  disposeAfterStoreRemoval(reason = 'session removed'): void {
    this.controller.disposeAfterStoreRemoval(reason);
    this.turnExecutors.clear();
    this.turnCredentialAccess.clear();
    this.turnEnvironments.clear();
    this.environmentsByActor.clear();
    this.clientTurnOwners.clear();
    this.environment = undefined;
  }
};

function runActorTurnInCredentialScope(
  scope: ProviderCredentialLeaseScope,
  signal: AbortSignal,
  execute: () => Promise<AgentExecutionResult>,
): Promise<AgentExecutionResult> {
  const closeOnAbort = (): void => scope.close('Agent turn cancelled');
  if (signal.aborted) closeOnAbort();
  else signal.addEventListener('abort', closeOnAbort, { once: true });
  return runWithProviderCredentialLeaseScope(scope, async () => {
    try {
      return await execute();
    } finally {
      signal.removeEventListener('abort', closeOnAbort);
      scope.close('Agent turn settled');
    }
  });
}

function externalCredentialBindingError(): Error {
  return Object.assign(
    new Error('External Agent turns cannot bind Runtime Provider credentials; use credentialRef.'),
    { code: 'invalid_params' as const },
  );
}

function currentTurnCredentialBindingError(actorPath: string): Error {
  return Object.assign(
    new Error(`${actorPath} already has a credential-bound turn; follow-up credentials cannot replace it.`),
    { code: 'invalid_params' as const },
  );
}

function assertCredentialProvidersAllowed(
  input: AgentExecutionInput,
  providers: readonly string[],
): void {
  if (input.actor.capabilities.providers.includes('*')) return;
  const unauthorized = providers.find(
    (provider) => !input.actor.capabilities.providers.includes(provider),
  );
  if (unauthorized !== undefined) {
    throw new Error(
      `Actor ${input.actor.path} is not authorized to use provider ${unauthorized}.`,
    );
  }
}

export function createLocalCodingActorControl(
  parentCtx: KodaXToolExecutionContext,
  options: KodaXOptions,
): AgentActorClient {
  const session = new CodingActorSession({
    maxConcurrentThreadsPerSession: options.maxConcurrentThreadsPerSession,
    sessionId: parentCtx.sessionId,
  });
  return session.attach(parentCtx, options);
}

/** Runtime adapter for detached external Actor turns. The executor plane stays internal. */
export function createExternalActorTurnExecutor(
  binding: AgentExecutorPlaneBinding,
): AgentTurnExecutor {
  return {
    execute(input) {
      if (input.actor.kind !== 'external') {
        throw new Error('Detached Runtime Actor execution only supports external actors.');
      }
      return executeExternalActorTurn(input, binding);
    },
  };
}

function publishRootMailboxMessage(
  controller: AgentActorController,
  message: AgentMailboxMessage,
  sessionId: string | undefined,
): void {
  if (message.recipientPath !== '/root') return;
  if (message.kind !== 'completion' || !message.turnId) {
    getMessageQueue().enqueue({
      priority: message.kind === 'followup' ? 'user' : 'background',
      mode: 'agent-message',
      agentId: actorQueueId(sessionId, '/root'),
      content: renderMailboxMessage(message),
    });
    return;
  }
  const output = controller.output('/root', message.senderPath, message.turnId);
  const queue = getMessageQueue();
  const queueAgentId = actorQueueId(sessionId, '/root');
  if (queue.has({
    agentId: queueAgentId,
    maxPriority: 'background',
    mode: 'task-notification',
    predicate: (queued) => queued.taskResult?.source === 'child_task'
      && queued.taskResult.taskId === message.turnId,
  })) return;
  const status = output.state === 'completed'
    ? 'completed'
    : output.state === 'failed'
      ? 'failed'
      : 'cancelled';
  const summary = [
    output.terminationReason ? output.error : undefined,
    output.output ?? output.error ?? status,
  ].filter(Boolean).join('\n');
  queue.enqueue({
    priority: 'background',
    mode: 'task-notification',
    agentId: queueAgentId,
    content: `<agent-completed id="${escapeXml(message.messageId)}" path="${escapeXml(message.senderPath)}" turn_id="${escapeXml(message.turnId)}" state="${status}">\n${escapeXml(summary)}\n</agent-completed>`,
    taskResult: {
      type: 'task_result',
      source: 'child_task',
      taskId: message.turnId,
      status,
      summary,
      title: message.senderPath,
      ...(output.artifacts.length > 0 ? { artifactRefs: [...output.artifacts] } : {}),
    },
  });
}

async function executeCodingActorTurn(
  input: AgentExecutionInput,
  parentCtx: KodaXToolExecutionContext,
  options: KodaXOptions,
  actorControl: AgentActorClient,
): Promise<AgentExecutionResult> {
  if (input.actor.kind === 'external') {
    const toolId = `external-actor:${input.turn.turnId}`;
    const progressProjector = createDurableProgressProjector(input, 'External Actor');
    const activityMeta = {
      childAgentId: input.actor.path,
      childAgentName: input.actor.taskName,
      toolId,
      liveOnly: true,
    } as const;
    try {
      return await executeExternalActorTurn(input, parentCtx.agentExecutorPlane, (summary) => {
        progressProjector.report(summary);
        parentCtx.reportToolProgress?.(`[agent ${input.actor.path}] ${summary}`);
        parentCtx.parentEvents?.onToolProgress?.({ id: toolId, message: summary }, activityMeta);
      });
    } finally {
      progressProjector.finish();
      parentCtx.parentEvents?.onChildActivityEnd?.(activityMeta);
    }
  }
  const bundle = actorBundle(input);
  // The Run's (or Session policy's) iteration limit may lower a child's ceiling, never raise it.
  const maxIterations = Math.min(options.maxIter ?? DEFAULT_MAX_CHILD_ITERATIONS, DEFAULT_MAX_CHILD_ITERATIONS);
  const parentConfig = parentCtx.parentAgentConfig;
  assertProviderAuthority(
    input,
    bundle.provider ?? parentConfig?.provider ?? options.provider,
  );
  const generationCheckpoint = readActorGenerationCheckpoint(input.turn, input.actor.path);
  if (generationCheckpoint) {
    if (!options.session?.storage) throw new Error('Actor recovery requires its original worker history storage.');
    await loadGenerationCheckpoint(options.session.storage, generationCheckpoint);
    await input.reportCheckpoint?.(undefined);
  }
  const mailbox = generationCheckpoint ? [] : await input.drainMailbox();
  const initialMessages = generationCheckpoint ? [] : [
    ...actorHistoryMessages(input.priorTurns, input.turn.forkTurns),
    ...mailbox.map((message) => mailboxMessageAsPrompt(
      message,
      completionTaskResult(actorControl, message),
    )),
  ];
  const progressProjector = createDurableProgressProjector(input, 'Actor');
  const pumpStop = new AbortController();
  const mailboxPump = pumpMailbox(input, parentCtx.sessionId, actorControl, pumpStop.signal);
  let result: Awaited<ReturnType<typeof executeChildAgents>>;
  try {
    result = await executeChildAgents([bundle], parentCtx, {
      maxParallel: 1,
      maxIterationsPerChild: maxIterations,
      abortSignal: input.signal,
      ...(options.session?.storage !== undefined
        ? { historyStorage: options.session.storage }
        : {}),
      parentOptions: {
        provider: parentConfig?.provider ?? options.provider,
        model: parentConfig?.model ?? options.modelOverride ?? options.model,
        effort: parentConfig?.effort ?? options.effort,
        reasoningMode: parentConfig?.reasoningMode ?? options.reasoningMode,
        thinking: parentConfig?.thinking ?? options.thinking,
        repoIntelligenceMode: parentConfig?.repoIntelligenceMode,
        repoIntelligenceTrace: parentConfig?.repoIntelligenceTrace,
        compaction: parentConfig?.compaction ?? options.compaction,
        contextDiagnostics: parentConfig?.contextDiagnostics
          ?? options.context?.contextDiagnostics,
        disablePromptCache: parentConfig?.disablePromptCache
          ?? options.disablePromptCache,
        shellExecution: parentConfig?.shellExecution
          ?? options.context?.shellExecution,
        allowPrivateNetwork: narrowAllowPrivateNetwork(
          options.context?.allowPrivateNetwork,
          parentCtx.allowPrivateNetwork,
        ),
        maxBashTimeoutSeconds: narrowMaxBashTimeoutSeconds(
          options.context?.maxBashTimeoutSeconds,
          parentCtx.maxBashTimeoutSeconds,
        ),
        sandbox: parentConfig?.sandbox ?? options.sandbox,
        permissionIntent: parentConfig?.permissionIntent
          ?? options.context?.permissionIntent,
        applicationRules: parentConfig?.applicationRules,
        extensionRuntime: parentCtx.extensionRuntime,
        events: parentCtx.parentEvents?.onContextCapacityBlocked ? {
          ...parentCtx.parentEvents,
          onContextCapacityBlocked: async (state, signal, meta) => {
            if (state.checkpoint) await input.reportCheckpoint?.(toAgentMetadataValue({
              kind: 'generation', actorPath: input.actor.path, actorTurnId: input.turn.turnId, history: state.checkpoint,
              ...(options.context?.runtimeRunId ? { ownerRunId: options.context.runtimeRunId } : {}),
            }));
            const selection = await parentCtx.parentEvents!.onContextCapacityBlocked!(state, signal, meta);
            signal?.throwIfAborted();
            await input.reportCheckpoint?.(undefined);
            return selection;
          },
        } : parentCtx.parentEvents,
      },
      parentRole: 'worker',
      parentHarness: 'tool-dispatch',
      planModeBlockCheck: parentCtx.planModeBlockCheck,
      guardrails: parentCtx.guardrails,
      actorControl,
      actorHost: parentCtx.actorHost,
      ...(input.actor.parentPath !== undefined && input.actor.parentPath !== '/root'
        ? { actorParentAgentId: input.actor.parentPath }
        : {}),
      actorTurnId: input.turn.turnId,
      ...(generationCheckpoint ? { generationCheckpoint } : {}),
      initialMessages,
      actorCapabilities: input.actor.capabilities,
      onIteration: (iteration) => progressProjector.report(
        `Iteration ${iteration.current}${iteration.max > 0 ? `/${iteration.max}` : ''}`,
        iteration,
      ),
      onProgress: (message) => {
        progressProjector.report(message);
        parentCtx.reportToolProgress?.(`[agent ${input.actor.path}] ${message}`);
      },
    });
  } finally {
    pumpStop.abort();
    progressProjector.finish();
    await mailboxPump;
  }
  const child = result.results[0];
  if (child?.limitReached) {
    return {
      output: child.summary,
      artifacts: child.artifactPaths ?? [],
      ...(child.structured === undefined ? {} : { structured: toAgentMetadataValue(child.structured) }),
      terminationReason: 'iteration_limit',
      turnMetadata: {
        ...(child.provider === undefined ? {} : { effectiveProvider: child.provider }),
        ...(child.model === undefined ? {} : { effectiveModel: child.model }),
      },
      ...(child.iteration ? { iteration: child.iteration } : child.actualIterations !== undefined
        ? { iteration: { current: child.actualIterations, max: maxIterations } } : {}),
    };
  }
  // An abort the turn did not receive (its own interrupt settles elsewhere) is a failure, not an empty answer.
  if (!child || child.status !== 'completed' || (child.interrupted === true && !input.signal.aborted)) {
    const effectiveProvider = child?.failure?.provider ?? child?.provider;
    const effectiveModel = child?.failure?.model ?? child?.model;
    const turnMetadata: Record<string, AgentMetadataValue> = {
      ...(effectiveProvider === undefined ? {} : { effectiveProvider }),
      ...(effectiveModel === undefined ? {} : { effectiveModel }),
      ...(child?.failure === undefined
        ? {}
        : { executionFailure: toAgentMetadataValue(child.failure) ?? null }),
    };
    const message = child?.failure?.message
      || child?.failure?.safeMessage
      || child?.summary
      || `Agent turn ${input.turn.turnId} failed without output.`;
    throw new AgentExecutionError(message, turnMetadata);
  }
  const strategy = readStoredActorStrategy(input.turn.metadata?.qualityStrategy);
  const validated = strategy === undefined
    ? { structured: toAgentMetadataValue(child.structured), degradedReasons: [] }
    : await validatePatternDispositionResult(
        child.structured,
        strategy,
        parentCtx,
        actorControl,
      );
  if (strategy !== undefined) {
    emitKodaXDiagnostic({
      source: 'coding:actors',
      level: 'debug',
      message: [
        `strategy stage=${strategy.stageId}`,
        `pattern=${strategy.pattern}`,
        `role=${strategy.role}`,
        `turn=${input.turn.turnId}`,
        `status=${validated.degradedReasons.length === 0 ? 'completed' : 'degraded'}`,
      ].join(' '),
    });
  }
  const turnMetadata: Record<string, AgentMetadataValue> = {
    ...(child.provider === undefined ? {} : { effectiveProvider: child.provider }),
    ...(child.model === undefined ? {} : { effectiveModel: child.model }),
    ...(validated.degradedReasons.length === 0
      ? {}
      : { qualityStrategyDegradedReasons: validated.degradedReasons }),
  };
  return {
    output: child.summary,
    ...(child.iteration ? { iteration: child.iteration } : {}),
    ...(child.artifactPaths && child.artifactPaths.length > 0
      ? { artifacts: child.artifactPaths } : {}),
    ...(validated.structured === undefined ? {} : { structured: validated.structured }),
    ...(Object.keys(turnMetadata).length === 0 ? {} : { turnMetadata }),
  };
}

function createDurableProgressProjector(
  input: AgentExecutionInput,
  label: string,
): {
  report(summary: string, iteration?: AgentIterationProgress): void;
  finish(): void;
} {
  // Progress is a bounded observation, not a terminal fact. The Actor controller
  // owns tree-wide batching so every executor, including custom ones, shares the
  // same persistence backpressure boundary.
  let finished = false;
  const report = (summary: string, iteration?: AgentIterationProgress): void => {
    void input.reportProgress({ kind: 'status', summary, ...(iteration ? { iteration } : {}) }).catch((error: unknown) => {
      emitKodaXDiagnostic({
        source: 'coding:actors',
        level: 'warn',
        message: `${label} progress projection failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    });
  };
  return {
    report(summary, iteration) {
      if (finished) return;
      report(summary, iteration);
    },
    finish() {
      finished = true;
    },
  };
}

async function validatePatternDispositionResult(
  value: unknown,
  strategy: StoredActorStrategyMetadata,
  targetCtx: KodaXToolExecutionContext,
  supportActorControl: AgentActorClient,
): Promise<{
  readonly structured?: AgentMetadataValue;
  readonly degradedReasons: readonly string[];
}> {
  const envelope = parsePatternDispositionEnvelope(value);
  if (envelope === undefined) {
    return { structured: toAgentMetadataValue(value), degradedReasons: [] };
  }
  const declaredTargets = new Set(strategy.targetEvidenceRefs ?? []);
  const degradedReasons = new Set<string>();
  const outcomes: PatternDispositionEnvelope['outcomes'][number][] = [];
  const supportCtx = {
    ...targetCtx,
    actorControl: supportActorControl,
  };
  for (const outcome of envelope.outcomes) {
    const targetRef = 'evidenceRef' in outcome.target
      ? outcome.target.evidenceRef
      : `agent-turn:${outcome.target.actorPath}#turn=${outcome.target.turnId}`;
    if (!declaredTargets.has(targetRef)) {
      degradedReasons.add('undeclared_disposition_target');
      continue;
    }
    try {
      await assertPatternEvidenceRefVisible(targetRef, targetCtx);
      for (const evidenceRef of outcome.evidenceRefs) {
        await assertPatternEvidenceRefVisible(evidenceRef, supportCtx);
      }
      outcomes.push(outcome);
    } catch {
      degradedReasons.add('invalid_disposition_evidence');
    }
  }
  const sanitized: PatternDispositionEnvelope = {
    schemaVersion: 1,
    outcomes,
    assertedCoverage: degradedReasons.size === 0 ? envelope.assertedCoverage : [],
  };
  return {
    structured: toAgentMetadataValue(sanitized),
    degradedReasons: [...degradedReasons].sort(),
  };
}

async function executeExternalActorTurn(
  input: AgentExecutionInput,
  binding: AgentExecutorPlaneBinding | undefined,
  onProgress?: (summary: string) => void,
): Promise<AgentExecutionResult> {
  const agentId = metadataString(input.turn.metadata?.agentId);
  if (!binding || !agentId) throw new Error('External Agent execution is not bound to this Runtime.');
  if (input.signal.aborted) {
    throw new Error('External Agent execution was interrupted before start.');
  }
  const taskId = externalTaskId(binding.context.actorId, input.turn.turnId);
  let task: AgentTaskSnapshot | undefined;
  let cancellation: Promise<AgentTaskSnapshot> | undefined;
  const requestCancellation = (): Promise<AgentTaskSnapshot> => {
    if (cancellation) return cancellation;
    const attempt = binding.plane.tasks.cancel(
      taskId,
      String(input.signal.reason ?? 'interrupted'),
    );
    cancellation = attempt;
    void attempt.catch(() => {
      if (cancellation === attempt) cancellation = undefined;
    });
    return attempt;
  };
  const cancel = (): void => {
    if (task !== undefined && isExternalTerminal(task.state)) return;
    void requestCancellation()
      .catch((error: unknown) => emitKodaXDiagnostic({
        source: 'coding:actors',
        level: 'warn',
        message: `External Agent cancellation failed: ${error instanceof Error ? error.message : String(error)}`,
      }));
  };
  input.signal.addEventListener('abort', cancel, { once: true });
  if (input.signal.aborted) cancel();
  try {
    try {
      task = await binding.plane.tasks.start({
        taskId,
        agentId,
        objective: input.turn.objective,
        context: {
          ...binding.context,
          parentTaskId: input.actor.parentPath ?? binding.context.parentTaskId,
          ...(metadataString(input.turn.metadata?.workflowRunId)
            ? { workflowId: metadataString(input.turn.metadata?.workflowRunId) }
            : {}),
        },
        readOnly: input.turn.metadata?.readOnly !== false,
        ...(metadataString(input.turn.metadata?.expectedConfigurationRevision)
          ? { expectedConfigurationRevision: metadataString(input.turn.metadata?.expectedConfigurationRevision) }
          : {}),
      }, input.signal);
    } catch (error: unknown) {
      if (input.signal.aborted) {
        try {
          await requestCancellation();
        } catch (cancelError: unknown) {
          emitKodaXDiagnostic({
            source: 'coding:actors',
            level: 'warn',
            message: `External Agent cancellation after an ambiguous start failed: ${
              cancelError instanceof Error ? cancelError.message : String(cancelError)
            }`,
          });
        }
      }
      throw error;
    }
    if (task.state === 'failed' || task.state === 'rejected') {
      throw new Error(
        formatExternalTaskFailure(task, task.error ?? `External Agent entered ${task.state}.`),
      );
    }
    if (input.signal.aborted && isExternalCancellationFailure(task.cancellation)) {
      throw new Error(
        task.cancellationError ?? `External Agent cancellation cannot converge (${task.cancellation}).`,
      );
    }
    let lastProgress = reportExternalProgress(task.progress, undefined, onProgress);
    let cancellationObserved = false;
    while (!isExternalTerminal(task.state)) {
      if (input.signal.aborted && !cancellationObserved) {
        task = await requestCancellation();
        cancellationObserved = true;
        if (
          !isExternalTerminal(task.state)
          && task.cancellation !== 'requested'
          && task.cancellation !== 'confirmed'
        ) {
          throw new Error(
            `External Agent cancellation was not accepted (${task.cancellation}).`,
          );
        }
      }
      if (!input.signal.aborted) {
        for (const message of await input.drainMailbox()) {
          if (input.signal.aborted) break;
          if (message.kind !== 'completion') {
            task = await binding.plane.tasks.sendInput(taskId, { content: message.content });
          }
        }
      }
      if (!isExternalTerminal(task.state)) {
        await sleepExternalPoll(25, input.signal);
        if (input.signal.aborted && !cancellationObserved) {
          continue;
        }
        task = await binding.plane.tasks.get(taskId);
        lastProgress = reportExternalProgress(task.progress, lastProgress, onProgress);
        if (input.signal.aborted && !isExternalTerminal(task.state)) {
          assertExternalCancellationAccepted(task);
        }
      }
    }
    if (task.state === 'canceled' && input.signal.aborted) {
      return externalTaskExecutionResult(task);
    }
    if (task.state !== 'completed') {
      throw new Error(
        formatExternalTaskFailure(
          task,
          task.error ?? task.cancellationError ?? `External Agent ended in ${task.state}.`,
        ),
      );
    }
    return externalTaskExecutionResult(task);
  } finally {
    input.signal.removeEventListener('abort', cancel);
  }
}

const MAX_EXTERNAL_FAILURE_OUTPUT_EXCERPT = 400;

function externalTaskExecutionResult(task: AgentTaskSnapshot): AgentExecutionResult {
  return {
    output: task.output ?? '',
    ...(task.artifacts && task.artifacts.length > 0
      ? {
          artifacts: task.artifacts.map((artifact) => artifact.uri ?? artifact.name),
          artifactDetails: task.artifacts.map((artifact) => ({ ...artifact })),
        }
      : {}),
  };
}

function formatExternalTaskFailure(task: AgentTaskSnapshot, baseMessage: string): string {
  const extras: string[] = [];
  const output = task.output?.trim();
  if (output) {
    const excerpt = output.length > MAX_EXTERNAL_FAILURE_OUTPUT_EXCERPT
      ? `${output.slice(0, MAX_EXTERNAL_FAILURE_OUTPUT_EXCERPT).trimEnd()}...`
      : output;
    extras.push(`Partial output: ${excerpt}`);
  }
  if (task.artifacts && task.artifacts.length > 0) {
    const names = task.artifacts.map((artifact) => artifact.uri ?? artifact.name);
    const shown = names.slice(0, 5).join(', ');
    const more = names.length > 5 ? ` (+${names.length - 5} more)` : '';
    extras.push(`Artifacts: ${shown}${more}`);
  }
  return extras.length > 0 ? `${baseMessage} (${extras.join('; ')})` : baseMessage;
}

function sleepExternalPoll(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isExternalTerminal(state: AgentTaskSnapshot['state']): boolean {
  return state === 'completed'
    || state === 'failed'
    || state === 'canceled'
    || state === 'rejected';
}

function isExternalCancellationFailure(
  cancellation: AgentTaskSnapshot['cancellation'],
): boolean {
  return cancellation === 'unknown'
    || cancellation === 'failed'
    || cancellation === 'unsupported';
}

function assertExternalCancellationAccepted(task: AgentTaskSnapshot): void {
  if (
    isExternalTerminal(task.state)
    || task.cancellation === 'requested'
    || task.cancellation === 'confirmed'
  ) {
    return;
  }
  throw new Error(
    task.cancellationError ?? `External Agent cancellation was not accepted (${task.cancellation}).`,
  );
}

function reportExternalProgress(
  progress: AgentTaskSnapshot['progress'],
  previous: string | undefined,
  onProgress?: (summary: string) => void,
): string | undefined {
  const summary = progress?.message?.trim()
    || (progress?.percent === undefined ? undefined : `${progress.percent}% complete`);
  if (!summary || summary === previous) return previous;
  onProgress?.(summary);
  return summary;
}

function externalTaskId(actorId: string, turnId: string): string {
  const digest = createHash('sha256').update(`${actorId}\0${turnId}`).digest('hex').slice(0, 24);
  return `actor-${digest}`;
}

function actorBundle(input: AgentExecutionInput): KodaXChildContextBundle {
  const metadata = input.turn.metadata ?? {};
  const qualityStrategy = readStoredActorStrategy(metadata.qualityStrategy);
  const needsDispositionEnvelope = qualityStrategy?.role === 'filter'
    || qualityStrategy?.role === 'judge'
    || qualityStrategy?.role === 'challenger';
  return {
    id: input.actor.path,
    fanoutClass: 'evidence-scan',
    objective: input.turn.objective,
    scopeSummary: metadataString(metadata.scope),
    evidenceRefs: [...new Set([
      ...metadataStringArray(metadata.evidenceRefs),
      ...(qualityStrategy?.targetEvidenceRefs ?? []),
    ])],
    constraints: metadataStringArray(metadata.constraints),
    readOnly: input.actor.capabilities.filesystem !== 'write',
    modelHint: modelHint(metadata.modelHint),
    isolation: metadata.isolation === 'worktree' ? 'worktree' : undefined,
    specialistName: specialistName(metadata, input),
    provider: metadataString(metadata.provider),
    model: metadataString(metadata.model),
    effort: effort(metadata.effort),
    ...(needsDispositionEnvelope
      ? {
          outputSchema: PATTERN_DISPOSITION_ENVELOPE_SCHEMA,
          structuredOutputContract: 'pattern-disposition-parse-only' as const,
        }
      : {}),
  };
}

function actorHistoryMessages(
  priorTurns: readonly AgentTurn[],
  forkTurns: AgentTurn['forkTurns'],
): KodaXMessage[] {
  const selected = forkTurns === 'none'
    ? []
    : forkTurns === 'all'
      ? priorTurns
      : priorTurns.slice(-forkTurns);
  return selected.flatMap((turn): KodaXMessage[] => {
    const outcome = turn.output ?? turn.error ?? turn.state;
    return [
      {
        role: 'user',
        content: `<actor-prior-turn id="${escapeXml(turn.turnId)}">\n${escapeXml(turn.objective)}\n</actor-prior-turn>`,
      },
      {
        role: 'assistant',
        content: `<actor-prior-result state="${turn.state}">\n${escapeXml(outcome)}\n</actor-prior-result>`,
      },
    ];
  });
}

function mailboxMessageAsPrompt(
  message: AgentMailboxMessage,
  taskResult?: KodaXTaskResultMetadata,
): KodaXMessage {
  return { role: 'user', content: renderMailboxMessage(message, taskResult) };
}

async function pumpMailbox(
  input: AgentExecutionInput,
  sessionId: string | undefined,
  actorControl: AgentActorClient,
  stopSignal: AbortSignal,
): Promise<void> {
  while (!stopSignal.aborted && !input.signal.aborted) {
    await waitForMailboxPoll(stopSignal);
    if (stopSignal.aborted || input.signal.aborted) return;
    for (const message of await input.drainMailbox()) {
      const taskResult = completionTaskResult(actorControl, message);
      getMessageQueue().enqueue({
        priority: message.kind === 'followup' ? 'user' : 'background',
        mode: message.kind === 'completion' ? 'task-notification' : 'agent-message',
        agentId: actorQueueId(sessionId, input.actor.path),
        content: renderMailboxMessage(message, taskResult),
        ...(taskResult ? { taskResult } : {}),
      });
    }
  }
}

function completionTaskResult(
  actorControl: AgentActorClient,
  message: AgentMailboxMessage,
): KodaXTaskResultMetadata | undefined {
  if (message.kind !== 'completion' || !message.turnId) return undefined;
  const output = actorControl.output(message.senderPath, message.turnId);
  const status = output.state === 'completed'
    ? 'completed'
    : output.state === 'failed'
      ? 'failed'
      : 'cancelled';
  return {
    type: 'task_result',
    source: 'child_task',
    taskId: message.turnId,
    status,
    title: message.senderPath,
    summary: [output.terminationReason ? output.error : undefined, output.output ?? output.error ?? message.content].filter(Boolean).join('\n'),
    ...(output.artifacts.length > 0 ? { artifactRefs: [...output.artifacts] } : {}),
  };
}

async function waitForMailboxPoll(stopSignal: AbortSignal): Promise<void> {
  if (stopSignal.aborted) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      stopSignal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, 25);
    stopSignal.addEventListener('abort', finish, { once: true });
  });
}

function renderMailboxMessage(
  message: AgentMailboxMessage,
  taskResult?: KodaXTaskResultMetadata,
): string {
  if (message.kind === 'completion') {
    const turnId = message.turnId ? ` turn_id="${escapeXml(message.turnId)}"` : '';
    const terminalState = taskResult?.status === 'cancelled' ? 'interrupted' : taskResult?.status;
    const state = terminalState ? ` state="${terminalState}"` : '';
    return `<agent-completed id="${escapeXml(message.messageId)}" path="${escapeXml(message.senderPath)}"${turnId}${state} classification="${message.classification}">\n${escapeXml(taskResult?.summary ?? message.content)}\n</agent-completed>`;
  }
  return `<agent-message id="${escapeXml(message.messageId)}" from="${escapeXml(message.senderPath)}" classification="${message.classification}">\n${escapeXml(message.content)}\n</agent-message>`;
}

function assertProviderAuthority(input: AgentExecutionInput, provider: string | undefined): void {
  if (!provider || input.actor.capabilities.providers.includes('*')) return;
  if (!input.actor.capabilities.providers.includes(provider)) {
    throw new Error(`Actor ${input.actor.path} is not authorized to use provider ${provider}.`);
  }
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// The budget counts model turns, which each child charges as it runs. Starting
// a child Turn costs nothing, but no new Turn starts once the turns are used up.
function managedWorkBudgetPort(
  budget: KodaXManagedWorkBudget,
): AgentBudgetPort {
  return {
    async admit() {
      if (budget.spentBudget < budget.totalBudget) return { admitted: true };
      return {
        admitted: false,
        fact: {
          code: 'agent_budget_exhausted',
          retryable: false,
          reason: `shared root work budget exhausted (${budget.spentBudget}/${budget.totalBudget} model turns)`,
        },
      };
    },
    snapshot: () => ({ ...budget }),
  };
}

function specialistName(
  metadata: Readonly<Record<string, AgentMetadataValue>>,
  input: AgentExecutionInput,
): string | undefined {
  const explicit = metadataString(metadata.specialistName);
  if (explicit) return explicit;
  const agentId = metadataString(metadata.agentId);
  if (!agentId || input.actor.kind === 'native') return undefined;
  throw new Error(`Agent selector ${agentId} was not resolved before execution.`);
}

function modelHint(value: AgentMetadataValue | undefined): KodaXChildModelHint | undefined {
  return value === 'fast' || value === 'balanced' || value === 'deep' ? value : undefined;
}

function effort(value: AgentMetadataValue | undefined): KodaXChildContextBundle['effort'] {
  const text = metadataString(value);
  if (!text) return undefined;
  const normalized = normalizeReasoningEffortValue(text);
  return normalized === 'auto' ? undefined : normalized;
}

function metadataString(value: AgentMetadataValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function metadataStringArray(value: AgentMetadataValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}
