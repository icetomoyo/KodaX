import {
  branchSwitchApplies,
  createRuntimeCredentialUnavailableError,
  createRuntimeResyncError,
  normalizeConversationBoundaryMutationError,
  runtimeTurnBoundary,
} from './errors.js';
import type { RuntimeCompactionControl, RuntimeTrustedCompactSessionInput } from './internal-types.js';
import { assertSessionMutationAllowed } from './session-settings.js';
import type { RuntimeCompactSessionResult } from './types.js';
import { appendSessionLineageLabel, boundCompactMemorySeed } from '@kodax-ai/agent';
import { cancelPromptCacheWarming, type KodaXSessionData } from '@kodax-ai/coding';
import {
  createProviderCredentialLeaseScope,
  runWithProviderCredentialLeaseScope,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
} from '@kodax-ai/llm';
import { createHash, randomUUID } from 'node:crypto';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionLineageMutations } from './session-lineage-mutations.js';
import type { createSessionProjection } from './session-projection.js';
import type { createSessionSnapshotLifecycle } from './session-snapshot-lifecycle.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface HistoryMutationsDependencies {
  readonly mutations: ReturnType<typeof createSessionLineageMutations>;
  readonly projection: ReturnType<typeof createSessionProjection>;
  readonly snapshotLifecycle: ReturnType<typeof createSessionSnapshotLifecycle>;
}

export function createSessionHistoryMutations(deps: Pick<RuntimeSessionServiceDeps,
  'activeCompactions' | 'activeRunOwner' | 'admission' | 'bus' | 'compactionControls'
  | 'ensureOpen' | 'executionFacts' | 'hostDefault' | 'manager' | 'persistence' | 'sessionOperations'
  | 'sessionViews' | 'settingsOwner'
>, owners: HistoryMutationsDependencies): Pick<RuntimeSessionOperations,
  'readLineage' | 'labelEntry' | 'appendNotice' | 'confirmIdentityAlias' | 'rewind' | 'setActiveEntry'
  | 'compact'
> {
  const {
    activeCompactions,
    activeRunOwner,
    admission,
    bus,
    compactionControls,
    ensureOpen,
    executionFacts,
    hostDefault,
    manager,
    persistence,
    sessionOperations,
    sessionViews,
    settingsOwner,
  } = deps;
  const { mutateActiveSession, sessionCommandError, toClientLineageSummary } = owners.mutations;
  const { sessionMutationOwner, toRuntimeSession } = owners.projection;
  const { invalidateMaterializedSessionCapture } = owners.snapshotLifecycle;
  return {

    async readLineage(sessionId) {
      ensureOpen();
      await sessionViews.flush(sessionId);
      const data = await admission.loadRequired(sessionId);
      if (data.lineage === undefined) return null;
      return toClientLineageSummary(data.lineage);
    },

    async labelEntry(input) {
      const summary = await mutateActiveSession(input.sessionId, async (data) => {
        await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        if (data.lineage === undefined) {
          throw sessionCommandError("conflict", "Session lineage is unavailable for label commands.");
        }
        // The domain treats an empty label as "remove"; on the client surface
        // removal must be explicit (omit the field) so typos cannot unlabel.
        if (input.label !== undefined && input.label.trim() === "") {
          throw sessionCommandError(
            "invalid_params",
            "Label must be a non-empty string; omit it to remove the target's label.",
          );
        }
        const next = appendSessionLineageLabel(
          data.lineage,
          input.selector,
          input.label,
        );
        if (next === null) {
          throw sessionCommandError("conflict", `No lineage entry matches '${input.selector}'.`, "entry_not_found");
        }
        data.lineage = next;
        await manager.storage.save(input.sessionId, data);
        return toClientLineageSummary(next);
      });
      return summary;
    },

    async appendNotice(input) {
      return mutateActiveSession(input.sessionId, async () => {
        await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        const entry = await manager.appendClientNotice(input.sessionId, {
          content: input.content,
          ...(input.source !== undefined ? { source: input.source } : {}),
          ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
        });
        if (entry) {
          bus.emit(
            "session.notice.appended",
            {
              sessionId: input.sessionId,
              entry,
            },
            { sessionId: input.sessionId, runId: input.sessionId },
          );
        }
        return entry;
      });
    },

    async confirmIdentityAlias(input) {
      const confirmation = structuredClone(input);
      return mutateActiveSession(confirmation.sessionId, async (_data, ownerId) => {
        await assertSessionMutationAllowed(confirmation.sessionId, activeRunOwner);
        const { delivery } = confirmation;
        // The durable event journal was retired (T26); the persisted Run
        // status projection is the delivery receipt. A delivered interrupt
        // names its canonical conversation entry and survives restart, so
        // confirmation is still bound to an exact durable receipt. The
        // caller-attested eventId is provenance only, not verification.
        const runStatus = persistence.loadRunStatus(delivery.runId);
        const receipts = runStatus?.status.interruptInputs?.filter(
          (candidate) => candidate.inputId === delivery.inputId,
        ) ?? [];
        const receipt = receipts.length === 1 ? receipts[0] : undefined;
        if (runStatus?.status.sessionId !== confirmation.sessionId
          || receipt === undefined
          || receipt.state !== "delivered"
          || receipt.afterRunId !== delivery.runId
          || receipt.entryId !== confirmation.sourceEntryId) {
          throw Object.assign(new Error("Identity confirmation requires its exact persisted interrupt delivery receipt"), {
            code: "conflict" as const,
          });
        }
        return manager.storage.confirmIdentityAlias(confirmation.sessionId, {
          sourceEntryId: confirmation.sourceEntryId,
          targetEntryId: confirmation.targetEntryId,
          expectedSourceRevision: confirmation.expectedSourceRevision,
          confirmationReference: confirmation.confirmationReference,
          deliveryWitness: {
            runId: delivery.runId,
            inputId: delivery.inputId,
            eventId: delivery.eventId,
            receiptDigest: `sha256:${createHash("sha256").update(JSON.stringify({
              runId: delivery.runId,
              sessionId: confirmation.sessionId,
              inputId: receipt.inputId,
              entryId: receipt.entryId,
              state: receipt.state,
              deliveredAt: receipt.deliveredAt ?? null,
            })).digest("hex")}` ,
          },
        }, ownerId);
      });
    },

    async rewind(input) {
      cancelPromptCacheWarming(input.sessionId);
      if (input.turn) {
        if (input.historyBoundary !== undefined || input.selector !== undefined
          || (input.expectedHead !== undefined && input.expectedHead !== input.turn.expectedHead)) throw Object.assign(new Error('Turn changed.'), { code: 'invalid_params' });
        input = { ...input, historyBoundary: runtimeTurnBoundary(input.sessionId, input.turn), expectedHead: input.turn.expectedHead };
      }
      return mutateActiveSession(input.sessionId, async (current) => {
        await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        await sessionViews.flush(input.sessionId);
        if (input.expectedHead !== undefined && input.expectedHead !== (current.lineage?.activeEntryId ?? null)) {
          throw createRuntimeResyncError('Session head changed; select again.', 'head_changed');
        }
        if (input.selector !== undefined && input.historyBoundary !== undefined) {
          throw new Error("rewind accepts either selector or historyBoundary, not both");
        }
        let data: KodaXSessionData | null;
        try {
          data = input.historyBoundary === undefined
            ? await manager.rewindSession(input.sessionId, {
                ...(input.selector !== undefined ? { selector: input.selector } : {}),
              })
            : await manager.storage.rewind(
                input.sessionId,
                input.historyBoundary.entryId,
                {
                  historyBoundary: {
                    sourceRevision: input.historyBoundary.sourceRevision,
                    startEntryId: input.historyBoundary.startEntryId,
                    kind: input.historyBoundary.kind,
                  },
                },
              );
        } catch (error: unknown) {
          throw normalizeConversationBoundaryMutationError(error);
        }
        if (!data) return null;
        const session = toRuntimeSession(input.sessionId, data);
        bus.emit(
          "session.rewound",
          {
            sessionId: input.sessionId,
            selector: input.selector,
            session,
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        return session;
      });
    },

    async setActiveEntry(input) {
      cancelPromptCacheWarming(input.sessionId);
      return mutateActiveSession(input.sessionId, async (current) => {
        await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        await sessionViews.flush(input.sessionId);
        if (current.lineage !== undefined && !branchSwitchApplies(current.lineage, input)) {
          throw createRuntimeResyncError('Session head changed; select again.', 'head_changed');
        }
        const data = await manager.setActiveEntry(
          input.sessionId,
          input.entryId,
          input.summarizeCurrentBranch === true
            ? { summarizeCurrentBranch: true }
            : undefined,
        );
        if (!data) {
          throw sessionCommandError("conflict", `No lineage entry matches '${input.entryId}'.`, "entry_not_found");
        }
        const session = toRuntimeSession(input.sessionId, data);
        bus.emit(
          "session.active_entry.updated",
          {
            sessionId: input.sessionId,
            entryId: input.entryId,
            session,
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        return session;
      });
    },

    async compact(input) {
      const { requestId } = input;
      if (requestId !== undefined) {
        if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 512) {
          throw sessionCommandError("invalid_params", "requestId must be 1-512 characters.");
        }
        // The same request is still at work: wait for it, then answer with what it did.
        const sameRequest = compactionControls.get(input.sessionId);
        if (sameRequest?.requestId === requestId) await sameRequest.settled;
      }
      // FEATURE_298 T31 — admission registers occupancy under the
      // per-Session gate and releases it; the compaction model call runs
      // outside the gate so same-Session commands observe the busy conflict
      // instead of queueing behind the Provider call. The occupancy set also
      // keeps other actors from mutating the Session mid-compaction.
      const admissionResult = await sessionOperations.run(input.sessionId, async () => {
        ensureOpen();
        const data = await admission.loadExecutable(input.sessionId);
        // Answered before the busy check: a request that already compacted asks for nothing more.
        const made = requestId === undefined ? undefined : data.lineage?.entries.find(
          (entry) => entry.type === "compaction" && entry.requestId === requestId,
        );
        if (made?.type === "compaction") {
          const done: RuntimeCompactSessionResult = {
            compacted: true, tokensBefore: made.tokensBefore ?? 0, tokensAfter: made.tokensAfter ?? 0,
            messages: data.messages, session: toRuntimeSession(input.sessionId, data),
            ...(made.memorySeed !== undefined ? { memorySeed: boundCompactMemorySeed(made.memorySeed) } : {}),
          };
          return { done };
        }
        await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
        const trustedInput = input as RuntimeTrustedCompactSessionInput;
        const settings = (await settingsOwner.read(input.sessionId)).value;
        // A Session that chose no provider and never ran is summarised by the one its Runs would use.
        const sessionProvider = settings.provider ?? data.runtimeInfo?.provider ?? hostDefault.provider;
        const compactProvider = input.provider ?? sessionProvider ?? "anthropic";
        const compactModel = input.model ?? (compactProvider === sessionProvider
          ? settings.model ?? (compactProvider === data.runtimeInfo?.provider
            ? data.runtimeInfo.model
            : compactProvider === hostDefault.provider ? hostDefault.model : undefined) : undefined);
        if (
          trustedInput.providerCredentialAccess !== undefined
          && !trustedInput.providerCredentialAccess.allowedProviders.includes(compactProvider)
        ) {
          throw createRuntimeCredentialUnavailableError(
            `Credential lease does not allow the compaction Provider ${compactProvider}.`,
          );
        }
        const providerCredentialScope = trustedInput.providerCredentialAccess === undefined
          ? undefined
          : createProviderCredentialLeaseScope(trustedInput.providerCredentialAccess);
        const beforeRevision =
          data.lineage?.entries.filter(
            (entry) => entry.type === "compaction",
          ).length ?? 0;
        activeCompactions.add(input.sessionId);
        let resolve!: () => void;
        const control: RuntimeCompactionControl = { principalId: trustedInput.origin?.principalId,
          operationId: trustedInput.operationId ?? `compact_${randomUUID()}`, controller: new AbortController(),
          settled: new Promise<void>(done => { resolve = done; }), resolve: () => resolve(),
          ...(requestId !== undefined ? { requestId } : {}) };
        compactionControls.set(input.sessionId, control);
        return { compactProvider, compactModel, settings, providerCredentialScope, beforeRevision, control };
      });
      if (admissionResult.done !== undefined) return admissionResult.done;
      const startedAt = Date.now();
      let finalRevision = admissionResult.beforeRevision;
      try {
        bus.emit(
          "context.compaction.started",
          {
            meta: {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: admissionResult.beforeRevision,
            },
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
        const { settings, compactModel } = admissionResult;
        const compactOperation = () => runWithProviderRequestObserver(fact => executionFacts.provider(input.sessionId,
          { kind: 'operation', operation: 'session.compact', operationId: admissionResult.control.operationId }, fact),
          () => runWithProviderRequestAbortSignal(admissionResult.control.controller.signal, () => manager.compactSession(input.sessionId, {
          abortSignal: admissionResult.control.controller.signal,
          provider: admissionResult.compactProvider,
          ...(admissionResult.providerCredentialScope === undefined
            ? {}
            : { propagateErrors: true }),
          ...(compactModel !== undefined ? { model: compactModel } : {}),
          ...(settings.compactionReasoning !== undefined
            ? { reasoning: settings.compactionReasoning } : {}),
          ...(input.customInstructions !== undefined
            ? { customInstructions: input.customInstructions }
            : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          ...(input.contextWindow !== undefined
            ? { contextWindow: input.contextWindow }
            : {}),
          ...((input.triggerPercent ?? settings.compactionTriggerPercent) !== undefined
            ? {
                triggerPercent:
                  input.triggerPercent ?? settings.compactionTriggerPercent,
              }
            : {}),
          ...((input.triggerTokens ?? settings.compactionTriggerTokens) !== undefined
            ? {
                triggerTokens:
                  input.triggerTokens ?? settings.compactionTriggerTokens,
              }
            : {}),
        })));
        const result = admissionResult.providerCredentialScope === undefined
          ? await compactOperation()
          : await runWithProviderCredentialLeaseScope(
              admissionResult.providerCredentialScope,
              compactOperation,
            );
        const loaded = await manager.loadSession(input.sessionId);
        const session = loaded
          ? toRuntimeSession(input.sessionId, loaded)
          : undefined;
        finalRevision =
          loaded?.lineage?.entries.filter(
            (entry) => entry.type === "compaction",
          ).length ?? admissionResult.beforeRevision;
        const boundedSeed = result.memorySeed !== undefined
          ? boundCompactMemorySeed(result.memorySeed)
          : undefined;
        bus.emit(
            "context.compaction.finished",
            {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: finalRevision,
              source: "manual",
              tokensBefore: result.tokensBefore,
              tokensAfter: result.tokensAfter,
              committed: result.compacted,
              elapsedMs: Date.now() - startedAt,
              beforeRevision: admissionResult.beforeRevision,
              afterRevision: finalRevision,
              ...(result.report ?? {}),
              ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
              ...(result.reason !== undefined ? { reason: result.reason } : {}),
            },
            { sessionId: input.sessionId, runId: input.sessionId },
          );
          if (result.compacted) {
            bus.emit(
              "session.compacted",
              {
                sessionId: input.sessionId,
                result: {
                  compacted: result.compacted,
                  tokensBefore: result.tokensBefore,
                  tokensAfter: result.tokensAfter,
                  ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
                },
                ...(session !== undefined ? { session } : {}),
              },
              { sessionId: input.sessionId, runId: input.sessionId },
            );
          }
          return {
            ...result,
            ...(boundedSeed !== undefined ? { memorySeed: boundedSeed } : {}),
            ...(session !== undefined ? { session } : {}),
          };
      } finally {
        admissionResult.providerCredentialScope?.close("manual compaction settled");
        cancelPromptCacheWarming(input.sessionId);
        activeCompactions.delete(input.sessionId);
        compactionControls.delete(input.sessionId);
        admissionResult.control.resolve();
        invalidateMaterializedSessionCapture(input.sessionId);
        bus.emit(
          "context.compaction.ended",
          {
            meta: {
              contextId: input.sessionId,
              contextKind: "root",
              contextRevision: finalRevision,
            },
          },
          { sessionId: input.sessionId, runId: input.sessionId },
        );
      }
    },
  };
}
