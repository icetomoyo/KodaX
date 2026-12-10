import { createRuntimeConflictError, normalizeError } from './errors.js';
import type { RuntimeRunServiceInternal, RuntimeTrustedStartRunInput } from './internal-types.js';
import {
  applyAuthoritativeRunStatus,
  assertRuntimeOwnsRun,
  isTerminalRunPhase,
  projectIndependentActorTerminal,
  resultFromStatus,
  statusFromRecord,
} from './run-state.js';
import type { RuntimeRunHandle } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { resolveSkillModelOverride } from '@kodax-ai/coding';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunSchedules } from './run-schedules.js';
import type { createRunSuspension } from './run-suspension.js';
import type { createRunStop } from './run-stop.js';
import type { createRunSettlement } from './run-settlement.js';
import type { createRunActorFinalization } from './run-actor-finalization.js';
import type { createRunAdmission } from './run-admission.js';
import type { createRunRecordOwnership } from './run-record-ownership.js';

interface RecoveryCommandsDependencies {
  readonly scheduling: ReturnType<typeof createRunSchedules>;
  readonly suspension: ReturnType<typeof createRunSuspension>;
  readonly stop: ReturnType<typeof createRunStop>;
  readonly settlement: ReturnType<typeof createRunSettlement>;
  readonly actors: ReturnType<typeof createRunActorFinalization>;
  readonly admission: ReturnType<typeof createRunAdmission>;
  readonly ownership: ReturnType<typeof createRunRecordOwnership>;
}

export function createRunRecoveryCommands(deps: Pick<RuntimeRunServiceDeps,
  'bus' | 'defaultProvider' | 'ensureOpen' | 'persistence' | 'runOwner' | 'sessionAdmission'
  | 'sessionOperations' | 'settingsOwner'
>, owners: RecoveryCommandsDependencies): Pick<RuntimeRunServiceInternal,
  'schedules' | 'handoffs' | 'stopAtTimeLimit' | 'settleIndependentActor' | 'start' | 'recover'
  | 'pause' | 'resume' | 'startAdmitted' | 'startPreparedInvocation'
> {
  const { schedules } = owners.scheduling;
  const { completedResumeReceipts, handoffs, prepareSuspensionMessage, recoverGenerationRun } = owners.suspension;
  const { stopAtTimeLimit } = owners.stop;
  const { finishRun, finishRunSettlementFailure, finishUnconfirmedRun } = owners.settlement;
  const { unknownActorSettlementResult } = owners.actors;
  const { start, startRun } = owners.admission;
  const { getRecord } = owners.ownership;
  return {
    schedules,
    handoffs,
    stopAtTimeLimit,
    settleIndependentActor(record, turn) {
      if (!record.ownedByRuntime || !record.independentActorRef || record.generationSuspended || record.terminalEmitted) return;
      if (!turn) {
        if (record.actorSession?.health().state === 'unknown') {
          finishUnconfirmedRun(record, unknownActorSettlementResult(record));
        }
        return;
      }
      record.independentExecutorSettled = true;
      try {
        const expected = deps.persistence.loadRunStatus(record.runId);
        if (!expected || expected.owner?.ownerId !== deps.runOwner.ownerId
          || !isDeepStrictEqual(expected.actor, record.independentActorRef)) {
          throw createRuntimeConflictError('Independent Actor Run owner changed.', expected?.revision ?? 0);
        }
        projectIndependentActorTerminal(deps.bus, deps.persistence, record, turn, expected);
        const authoritative = deps.persistence.loadRunStatus(record.runId);
        if (authoritative && isTerminalRunPhase(authoritative.status.phase)
          && isDeepStrictEqual(authoritative.actor, record.independentActorRef)) {
          applyAuthoritativeRunStatus(record, authoritative.status);
          finishRun(record, resultFromStatus(authoritative.status));
        } else {
          finishRunSettlementFailure(record, new Error('Independent Actor Run terminal was not confirmed.'));
        }
      } catch (error: unknown) {
        try {
          const authoritative = deps.persistence.loadRunStatus(record.runId);
          if (authoritative && isTerminalRunPhase(authoritative.status.phase)
            && isDeepStrictEqual(authoritative.actor, record.independentActorRef)) {
            applyAuthoritativeRunStatus(record, authoritative.status);
          }
        } catch (readbackError: unknown) {
          emitKodaXDiagnostic({ source: 'runtime.actor-settlement', level: 'error',
            message: `Could not read back independent Actor Run ${record.runId}.`, detail: normalizeError(readbackError) });
        }
        finishRunSettlementFailure(record, error);
      }
    },
    start,
    async recover(input) {
      return recoverGenerationRun(input, { expectedSuspensionKind: 'context' });
    },
    async pause(input) {
      deps.ensureOpen();
      const record = getRecord(input.runId);
      return deps.sessionOperations.run(record.sessionId, async () => {
        await deps.sessionAdmission.assertRunAccess(record.sessionId);
        if (isTerminalRunPhase(record.phase) || record.stop !== undefined) {
          throw createRuntimeConflictError('Cannot pause a Run that has already ended or is stopping.', 0);
        }
        if (record.contextRecovery?.suspensionKind === 'handoff' || record.pendingHandoffRequest !== undefined) {
          throw createRuntimeConflictError('Run is waiting for a human handoff response; answer the handoff interaction instead of pausing.', 0);
        }
        if (record.contextRecovery?.suspensionKind === 'paused') {
          return statusFromRecord(record);
        }
        assertRuntimeOwnsRun(record, deps.runOwner);
        if (record.pauseSuspension === undefined) {
          record.pauseSuspension = {
            ...(input.reason !== undefined ? { reason: input.reason } : {}),
            requestedAt: new Date().toISOString(),
            ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
          };
          for (const wake of [...(record.generationWaiters ?? [])]) wake();
        }
        return statusFromRecord(record);
      });
    },
    async resume(input) {
      deps.ensureOpen();
      const receiptKey = input.requestId !== undefined ? JSON.stringify([input.runId, input.requestId]) : undefined;
      const digest = receiptKey !== undefined
        ? createHash('sha256').update(JSON.stringify({ note: input.note ?? null, inputArtifacts: input.inputArtifacts ?? null })).digest('hex')
        : undefined;
      if (receiptKey !== undefined) {
        const prior = completedResumeReceipts.get(receiptKey);
        if (prior !== undefined) {
          if (prior.digest !== digest) {
            throw createRuntimeConflictError('Resume requestId already used with a different payload.', 0);
          }
          return prior.handle;
        }
      }
      const record = getRecord(input.runId);
      const hasNoteOrAttachments = Boolean(input.note?.trim()) || (input.inputArtifacts?.length ?? 0) > 0;
      const messageText = input.note?.trim()
        ? `[Run resumed by human]\n${input.note.trim()}`
        : '[Run resumed by human with updated observation]';
      const inputId = `resume:${input.requestId ?? randomUUID()}`;

      let handle: RuntimeRunHandle;
      if (record.ownedByRuntime && record.resumeContextCapacity !== undefined) {
        handle = await deps.sessionOperations.run(record.sessionId, async () => {
          await deps.sessionAdmission.assertRunAccess(record.sessionId);
          if (isTerminalRunPhase(record.phase) || record.stop !== undefined) {
            throw createRuntimeConflictError('Cannot resume a Run that has already ended or is stopping.', 0);
          }
          if (record.contextRecovery?.suspensionKind !== 'paused') {
            throw createRuntimeConflictError('Run is not paused at a suspension boundary.', 0);
          }
          if (hasNoteOrAttachments) {
            const message = await prepareSuspensionMessage({
              sessionId: record.sessionId,
              runId: record.runId,
              inputId,
              text: messageText,
              inputArtifacts: input.inputArtifacts,
              source: 'run-resume',
            });
            record.pendingSuspensionMessages ??= [];
            record.pendingSuspensionMessages.push(message);
          }
          record.resumeContextCapacity!();
          return {
            runId: record.runId,
            sessionId: record.sessionId,
            get turnId() { return record.turnId; },
            result: record.result,
          };
        });
      } else {
        handle = await recoverGenerationRun(input, {
          expectedSuspensionKind: 'paused',
          ...(hasNoteOrAttachments
            ? {
                prepareMessages: async (sessionId) => [
                  await prepareSuspensionMessage({
                    sessionId,
                    runId: input.runId,
                    inputId,
                    text: messageText,
                    inputArtifacts: input.inputArtifacts,
                    source: 'run-resume',
                  }),
                ],
              }
            : {}),
        });
      }
      if (receiptKey !== undefined && digest !== undefined) {
        completedResumeReceipts.set(receiptKey, { digest, handle });
        if (completedResumeReceipts.size > 256) {
          completedResumeReceipts.delete(completedResumeReceipts.keys().next().value!);
        }
      }
      return handle;
    },
    startAdmitted: (input) => startRun(input, 'runtime.runs.start'),
    // Called only inside the command service's existing Session admission.
    startPreparedInvocation: async (input, invocation) => {
      const settings = (await deps.settingsOwner.read(input.sessionId)).value;
      const provider = settings.provider ?? deps.defaultProvider ?? 'anthropic';
      const model = resolveSkillModelOverride(provider, invocation.model);
      const rawInput = `/${input.name}${input.args?.length ? ` ${input.args.join(' ')}` : ''}`;
      return startRun({
        sessionId: input.sessionId, prompt: rawInput, permissionBroker: 'runtime',
        productInput: { sessionId: input.sessionId, inputId: input.inputId, text: rawInput },
        options: { ...(model !== undefined ? { model } : {}), context: {
          rawUserInput: rawInput, promptOverlay: invocation.prompt,
          commandInvocation: { name: invocation.displayName, source: invocation.source, path: invocation.path,
            allowedTools: invocation.allowedTools, model: invocation.model, hooks: invocation.hooks,
            context: invocation.context, agent: invocation.agent, runtimePolicy: { enforceAtRuntime: true } },
        } },
      } as RuntimeTrustedStartRunInput, 'runtime.runs.start');
    },
  };
}
