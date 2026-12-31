import { isSideId } from '../side-chat.js';
import { normalizeConversationBoundaryMutationError, runtimeTurnBoundary } from './errors.js';
import { assertSessionMutationAllowed } from './session-settings.js';
import { cloneMessage } from './session-summary.js';
import type { RuntimeForkSessionInput, RuntimeRecoverSessionInput, RuntimeSession } from './types.js';
import { createSessionLineage } from '@kodax-ai/agent';
import { buildRecoverySeed } from '@kodax-ai/agent/session-lineage';
import { generateSessionId, type KodaXSessionData, type KodaXSessionRuntimeInfo } from '@kodax-ai/coding';
import type { SessionManager } from '../headless.js';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { SessionCreationRequest } from './session-service-deps.js';
import type { createSessionLineageMutations } from './session-lineage-mutations.js';
import type { createSessionCreation } from './session-creation.js';
import type { createSessionProjection } from './session-projection.js';

interface DerivationDependencies {
  readonly mutations: ReturnType<typeof createSessionLineageMutations>;
  readonly creation: ReturnType<typeof createSessionCreation>;
  readonly projection: ReturnType<typeof createSessionProjection>;
}

export function createSessionDerivation(deps: Pick<RuntimeSessionServiceDeps,
  'admission' | 'bus' | 'manager' | 'sessionOperations' | 'sessionViews'
>, owners: DerivationDependencies) {
  const { admission, bus, manager, sessionOperations, sessionViews } = deps;
  const { finalizeDerivedSession, sessionCommandError } = owners.mutations;
  const { assertNewSessionId } = owners.creation;
  const { sessionMutationOwner, toRuntimeSession } = owners.projection;

  /**
   * A Session made from another runs as its source does. The request that
   * made it is its own: the one that made its source stays with the source.
   */
  function inheritedRuntimeInfo(
    source: KodaXSessionRuntimeInfo | undefined,
    creationRequest: SessionCreationRequest | undefined,
  ): KodaXSessionRuntimeInfo | undefined {
    if (source === undefined && creationRequest === undefined) return undefined;
    const { creationRequest: _sourceRequest, ...inherited } = source ?? {};
    return { ...inherited, ...(creationRequest !== undefined ? { creationRequest } : {}) };
  }

  async function forkSession(
    input: RuntimeForkSessionInput,
    creationRequest?: SessionCreationRequest,
  ): Promise<RuntimeSession | null> {
    if (isSideId(input.sessionId)) throw sessionCommandError("conflict", "A side conversation cannot be forked.");
    if (input.newSessionId !== undefined) assertNewSessionId(input.newSessionId);
    if (input.turn) {
      if (input.historyBoundary !== undefined || input.selector !== undefined) throw Object.assign(new Error('Conflicting turn selectors.'), { code: 'invalid_params' });
      input = { ...input, historyBoundary: runtimeTurnBoundary(input.sessionId, input.turn, input.before) };
    }
    if (input.before === true && input.historyBoundary === undefined) {
      throw Object.assign(new Error('Fork before requires a canonical history boundary.'), { code: 'invalid_params' as const });
    }
    // Derivation reads the source while it is idle; holding the source Session
    // operation gate prevents concurrent input.submit / runs.start from
    // interleaving across async assertSessionMutationAllowed.
    return sessionOperations.run(input.sessionId, async () => {
      if (input.newSessionId !== undefined && (await manager.loadSession(input.newSessionId)) !== null) {
        throw sessionCommandError("conflict", `Session already exists: ${input.newSessionId}`);
      }
      await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
      if (input.selector !== undefined && input.historyBoundary !== undefined) {
        throw new Error("fork accepts either selector or historyBoundary, not both");
      }
      await sessionViews.flush(input.sessionId);
      const source = await admission.loadRequired(input.sessionId);
      let forked: Awaited<ReturnType<SessionManager["forkSession"]>>;
      try {
        forked = input.historyBoundary === undefined
          ? await manager.forkSession(input.sessionId, {
              ...(input.selector !== undefined ? { selector: input.selector } : {}),
              ...(input.newSessionId !== undefined
                ? { sessionId: input.newSessionId }
                : {}),
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(creationRequest !== undefined ? { creationRequest } : {}),
            })
          : await manager.storage.fork(
              input.sessionId,
              input.historyBoundary.entryId,
              {
                ...(input.newSessionId !== undefined
                  ? { sessionId: input.newSessionId }
                  : {}),
                ...(input.title !== undefined ? { title: input.title } : {}),
                historyBoundary: {
                  sourceRevision: input.historyBoundary.sourceRevision,
                  startEntryId: input.historyBoundary.startEntryId,
                  kind: input.historyBoundary.kind,
                },
                ...(input.before === true ? { before: true } : {}),
                ...(creationRequest !== undefined ? { creationRequest } : {}),
              },
            );
      } catch (error: unknown) {
        throw normalizeConversationBoundaryMutationError(error);
      }
      if (!forked && input.historyBoundary !== undefined) return null;
      if (!forked && input.selector !== undefined) {
        throw sessionCommandError(
          "conflict",
          `No lineage entry matches '${input.selector}'.`,
          "entry_not_found",
        );
      }
      if (!forked) {
        const sessionId = input.newSessionId ?? (await generateSessionId());
        const data: KodaXSessionData = {
          ...source,
          title: input.title ?? source.title,
          messages: source.messages.map(cloneMessage),
          runtimeInfo: inheritedRuntimeInfo(source.runtimeInfo, creationRequest),
          actorSnapshot: undefined,
        };
        await manager.storage.save(sessionId, data);
        const session = toRuntimeSession(sessionId, data);
        bus.emit("session.created", session, { sessionId, runId: sessionId });
        await finalizeDerivedSession(sessionId, input.sessionId, "Forked");
        return session;
      }
      const session = toRuntimeSession(forked.sessionId, forked.data);
      bus.emit("session.created", session, {
        sessionId: forked.sessionId,
        runId: forked.sessionId,
      });
      await finalizeDerivedSession(forked.sessionId, input.sessionId, "Forked");
      return session;
    });
  }

  async function recoverSession(
    input: RuntimeRecoverSessionInput,
    made?: { readonly sessionId: string; readonly creationRequest: SessionCreationRequest },
  ): Promise<RuntimeSession> {
    if (isSideId(input.sessionId)) throw sessionCommandError("conflict", "Side conversations resume through openSide.");
    return sessionOperations.run(input.sessionId, async () => {
      await assertSessionMutationAllowed(input.sessionId, sessionMutationOwner);
      await sessionViews.flush(input.sessionId);
      const source = await admission.loadRequired(input.sessionId);
      if (source.messages.length === 0) {
        throw sessionCommandError(
          "conflict",
          "Session has no conversation to recover from.",
        );
      }
      // Deterministic seed (no LLM call): prior summaries plus bounded recent
      // user/assistant/tool facts, as one synthetic system memory.
      const seed = buildRecoverySeed({
        sourceSessionId: input.sessionId,
        messages: source.messages,
        ...(source.lineage !== undefined ? { lineage: source.lineage } : {}),
        ...(source.artifactLedger !== undefined
          ? { artifactLedger: source.artifactLedger }
          : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
      const sessionId = made?.sessionId ?? (await generateSessionId());
      const data: KodaXSessionData = {
        ...source,
        title: input.title ?? seed.title,
        messages: seed.messages,
        lineage: createSessionLineage(seed.messages),
        runtimeInfo: inheritedRuntimeInfo(source.runtimeInfo, made?.creationRequest),
        // The recovered session starts clean: no actor snapshot, UI log, or
        // extension/error state carried over from the source.
        actorSnapshot: undefined,
        uiHistory: undefined,
        extensionState: undefined,
        extensionRecords: undefined,
        errorMetadata: undefined,
      };
      await manager.storage.save(sessionId, data);
      const session = toRuntimeSession(sessionId, data);
      bus.emit("session.created", session, { sessionId, runId: sessionId });
      await finalizeDerivedSession(sessionId, input.sessionId, "Recovered");
      return session;
    });
  }
  return { forkSession, recoverSession };
}
