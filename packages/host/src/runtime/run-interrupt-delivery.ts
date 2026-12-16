import { assertExecutionWorkMode } from '../execution-profile.js';
import { currentProductExecution, productExecutionRunKey, resolveProductExecution } from '../product-execution-authorization.js';
import { sameRequester } from '../requester-identity.js';
import { persistGenerationRecovery } from './actor-generation.js';
import { createRuntimeConflictError } from './errors.js';
import type { RuntimeInterruptInputRecord, RuntimeRunRecord, RuntimeTrustedSubmitInput } from './internal-types.js';
import { RUNTIME_REDIRECT_STOP_REASON } from './limits.js';
import { normalizeRuntimeRunInput, previewQueuedInput } from './run-input.js';
import { createInputId, isActiveRunPhase, runtimeInterruptInputStatus } from './run-state.js';
import type { RuntimeInput } from './types.js';
import { enqueueWithArtifacts } from '@kodax-ai/agent';
import type { ClientInputAcceptance, ClientSubmitInput } from '@kodax-ai/coding/client-contract';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';
import type { createRunQueue } from './run-queue.js';
import type { createRunProductInput } from './run-product-input.js';
import type { createRunStop } from './run-stop.js';

interface InterruptsDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
  readonly queue: ReturnType<typeof createRunQueue>;
  readonly productInputs: ReturnType<typeof createRunProductInput>;
  readonly stop: ReturnType<typeof createRunStop>;
}

export function createRunInterruptDelivery(deps: Pick<RuntimeRunServiceDeps,
  'artifacts' | 'bus' | 'persistence' | 'runs' | 'sessionAdmission'
>, owners: InterruptsDependencies) {
  const { activeRunBySession, productQueue } = owners.inputState;
  const { publishRunUpdate } = owners.queue;
  const { materializeQueuedVisualInputs, resolveSkillInput, stagePendingVisualInput } = owners.productInputs;

  const submitInterruptInput = (
    input: RuntimeTrustedSubmitInput,
    afterRun: RuntimeRunRecord,
  ) => {
    if (
      afterRun.actorSession === undefined
      && isActiveRunPhase(afterRun.phase)
      && activeRunBySession.get(input.sessionId) === afterRun.runId
    ) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "unsupported_capability",
      } as const);
    }
    if (!afterRun.interruptInputOpen) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "interrupt_window_closed",
      } as const);
    }
    if (
      !isActiveRunPhase(afterRun.phase) ||
      activeRunBySession.get(input.sessionId) !== afterRun.runId
    ) {
      return Promise.resolve({
        accepted: false,
        delivery: input.delivery,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        reason: "stale_run",
      } as const);
    }
    if (input.credential !== undefined || input.hostTools !== undefined) {
      return Promise.reject(new Error(
        "runtime.runs.submitInput interrupt delivery cannot replace active-run credential or host-tool bindings",
      ));
    }
    return (async () => {
      const normalized = normalizeRuntimeRunInput(
        { sessionId: input.sessionId, input: input.input },
        deps.artifacts,
        "runtime.runs.submitInput",
      );
      const persistedInput = structuredClone(input.input);
      const inputId = input.trustedInputId ?? createInputId();
      if (
        afterRun.interruptInputs.some(
          (candidate) => candidate.inputId === inputId,
        )
      ) {
        throw createRuntimeConflictError(
          `Runtime interrupt input already exists: ${inputId}`,
          0,
        );
      }
      input.assertAdmission?.();
      const queueMessageId = enqueueWithArtifacts({
        sessionId: input.sessionId,
        content: normalized.prompt,
        inputId,
        inputArtifacts: normalized.inputArtifacts,
        provider: afterRun.provider,
        ...(afterRun.model !== undefined ? { model: afterRun.model } : {}),
      });
      const queuedAt = new Date().toISOString();
      const interrupt: RuntimeInterruptInputRecord = {
        inputId,
        afterRunId: input.afterRunId,
        delivery: "interrupt",
        state: "queued",
        contentPreview: previewQueuedInput(normalized.prompt),
        queuedAt,
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        input: persistedInput,
        queueMessageId,
      };
      afterRun.interruptInputs.push(interrupt);
      if (afterRun.contextRecovery?.checkpoint) persistGenerationRecovery(afterRun, deps.persistence, productQueue.snapshot(afterRun.sessionId));
      publishRunUpdate(afterRun);
      afterRun.resumeContextCapacity?.();
      deps.bus.emit(
        "run.input.queued",
        {
          input: runtimeInterruptInputStatus(interrupt),
        },
        {
          sessionId: afterRun.sessionId,
          runId: afterRun.runId,
          ...(afterRun.turnId !== undefined
            ? { turnId: afterRun.turnId }
            : {}),
        },
      );
      return {
        accepted: true as const,
        delivery: "interrupt" as const,
        inputId,
        runId: afterRun.runId,
        sessionId: input.sessionId,
        afterRunId: input.afterRunId,
        sessionOrder: afterRun.sessionOrder,
      };
    })();
  };

  const requireActiveTargetRun = (input: ClientSubmitInput): RuntimeRunRecord => {
    const target = input.targetRunId === undefined
      ? undefined
      : deps.runs.get(input.targetRunId);
    if (target === undefined || target.sessionId !== input.sessionId) {
      throw createRuntimeConflictError(
        "Steer or redirect target does not belong to this Session.",
        0,
      );
    }
    if (
      !isActiveRunPhase(target.phase)
      || activeRunBySession.get(input.sessionId) !== target.runId
    ) {
      throw createRuntimeConflictError(
        "Steer or redirect target is no longer the active Run of this Session.",
        0,
      );
    }
    return target;
  };

  const acceptSteerInput = async (
    input: ClientSubmitInput,
  ): Promise<ClientInputAcceptance> => {
    const target = requireActiveTargetRun(input);
    if (
      target.contextRecovery?.suspensionKind === 'paused'
      || target.contextRecovery?.suspensionKind === 'handoff'
      || target.pauseSuspension !== undefined
      || target.pendingHandoffRequest !== undefined
    ) {
      throw createRuntimeConflictError(
        target.contextRecovery?.suspensionKind === 'handoff' || target.pendingHandoffRequest !== undefined
          ? 'Run is waiting for a human handoff response; answer the handoff interaction instead of steering.'
          : 'Run is paused; resume it with run.resume instead of steering.',
        0,
      );
    }
    const declared = currentProductExecution();
    if (!sameRequester(declared, target.origin)) {
      throw createRuntimeConflictError(productExecutionRunKey(declared) !== target.productExecutionKey
        ? 'Steer cannot replace active-run execution authorization.'
        : 'Steer cannot enter another client\'s Run.', 0);
    }
    const execution = await resolveProductExecution(input, declared, target.abortController?.signal);
    execution?.assertAdmission?.();
    assertExecutionWorkMode(execution?.profile?.requiredWorkMode, target.workMode ?? 'coding');
    // Resolving Main authority may outlive the target or its steer window.
    requireActiveTargetRun(input);
    if (productExecutionRunKey(execution) !== target.productExecutionKey) {
      throw createRuntimeConflictError('Steer cannot replace active-run execution authorization.', 0);
    }
    if (!sameRequester(execution, target.origin)) {
      throw createRuntimeConflictError('Steer cannot enter another client\'s Run.', 0);
    }
    if (target.actorSession === undefined) {
      throw createRuntimeConflictError(
        "Steer is not supported by this Run.",
        0,
      );
    }
    if (!target.interruptInputOpen) {
      throw createRuntimeConflictError(
        "Steer window is closed for this Run.",
        0,
      );
    }
    await stagePendingVisualInput(input, target.runId);
    const stable = (await materializeQueuedVisualInputs(input.sessionId, [{ id: input.inputId, agentId: input.sessionId,
      inputId: input.inputId, content: input.text, inputArtifacts: input.inputArtifacts, mode: 'prompt', priority: 'user', enqueuedAt: Date.now() }]))[0]!;
    const result = await submitInterruptInput({
      sessionId: input.sessionId,
      afterRunId: input.targetRunId!,
      delivery: "interrupt",
      input: [
        { type: "text", text: stable.content },
        ...(stable.inputArtifacts ?? []).map((artifact): RuntimeInput => {
          switch (artifact.kind) {
            case 'image': return { ...artifact, type: 'image' };
            case 'file': return { ...artifact, type: 'file' };
            case 'video': return { ...artifact, type: 'video' };
          }
        }),
      ],
      trustedInputId: input.inputId,
    }, target);
    if (!result.accepted) {
      throw createRuntimeConflictError(
        `Steer was not accepted (${result.reason}).`,
        0,
      );
    }
    productQueue.recordAccepted(input, target.runId, "queued");
    // The Run may have delivered or dropped the input while acceptance awaited; its
    // delivery and drop notices found no fact then, so settle the new fact now.
    const interrupt = target.interruptInputs.find(value => value.inputId === input.inputId);
    if (interrupt?.state === "delivered") productQueue.markSubmitted(input.sessionId, input.inputId);
    else if (interrupt?.state === "terminal") productQueue.markDropped(input.sessionId, input.inputId);
    return productQueue.read(input.sessionId, input.inputId)!;
  };

  const acceptRedirectInput = async (
    input: ClientSubmitInput,
  ): Promise<ClientInputAcceptance> => {
    const target = requireActiveTargetRun(input);
    await deps.sessionAdmission.loadExecutable(input.sessionId);
    await stagePendingVisualInput(input);
    // Receive the follow-up first, then cancel the old execution; the
    // redirect Stop reason lets the settled Run continue this queue.
    const explicit = await resolveSkillInput(input.sessionId, input.text);
    const queuedInput = productQueue.enqueue(input, explicit !== undefined, explicit?.skill.name);
    await owners.stop.abortRun(target.runId, RUNTIME_REDIRECT_STOP_REASON);
    return queuedInput;
  };
  return { acceptSteerInput, acceptRedirectInput, submitInterruptInput };
}
