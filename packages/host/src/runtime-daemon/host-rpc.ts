/**
 * Serves the v2 protocol on the local IPC endpoint, memory, stdio, and network listeners.
 */
import { isDeepStrictEqual } from 'node:util';

import {
  boundCompactMemorySeed, emitKodaXDiagnostic, externalAgentControl, type AgentActor, type AgentMailboxMessage, type AgentProgressItem, type AgentTurn,
  type AgentPreflightResult, type DispatchableAgentDescriptor, type DispatchableAgentListing,
} from '@kodax-ai/agent';

import type { HostCloseReason } from '../host-protocol/close.js';
import type { HostIncident } from '../host-protocol/codec.js';
import {
  HOST_TOOL_IMAGE_TYPES, HostProtocolError, hostRpcNotification, MAX_HOST_TOOL_IMAGE_BLOCKS, MAX_HOST_TOOL_IMAGE_BYTES, newHostIncident,
  requireEphemeralMedia, requireHostToolBlocks, requireHostToolSerialScope, requireProviderAttemptsBudget,
} from '../host-protocol/codec.js';
import { requireLeaseAnswer } from '../host-protocol/lease-answer.js';
import type { HostLeaseCancel, HostLeaseRequest } from '../host-protocol/lease.js';
import type { HostInitializeParams, HostLimits, HostMethodName, HostParams } from '../host-protocol/methods.js';
import type {
  ClientCommandResult, ClientExecutionFactsPage, ClientExitReceipt, ClientHistoryTurnResolution, ClientHistoryTurnSelector,
  ClientHistoryTurnTarget, ClientInputAcceptance, ClientInteractionResult, ClientItemContent, ClientItemReadOptions,
  ClientLineageEntry, ClientLineageSummary, ClientProviderRequestFact, ClientSessionGoal, ClientStatisticsService,
  ClientInteractionResponse, ClientSessionPolicy, ClientSubmitInput, ClientToolExecutionFact,
} from '@kodax-ai/coding/client-contract';

import type { McpServerStatus, McpServerToolList } from '@kodax-ai/coding';
import type {
  RuntimeCommandInfo, RuntimeConfigReloadResult, RuntimeEffectiveConfigSnapshot, RuntimeExtensionListResult, RuntimeStatusSnapshot,
  RuntimeConversationHistoryEntryChunk, RuntimeConversationHistorySlice, RuntimeRunAnswer, RuntimeRunStatus,
  RuntimeSession, RuntimeSessionPromotionResult, RuntimeSessionSettings, RuntimeSessionStatus, RuntimeSessionSummary, RuntimeTranscriptSearchResult,
  RuntimeMcpValidateResult, RuntimeVersionedValue,
  KodaXRuntime, RuntimeRunPhase, RuntimeAppendNoticeInput, RuntimeConversationHistoryPageInput, RuntimeForkSessionInput,
  RuntimeCreateSessionInput, RuntimeRecoverSessionInput, RuntimeRewindSessionInput, RuntimeSessionFilter, RuntimeSessionSettingsPatch, RuntimeSetActiveEntryInput,
  RuntimeTranscriptSearchInput, RuntimeRunResult,
} from '../runtime/types.js';
import type {
  RuntimeCredentialLease, RuntimeHostToolInvocationStatus, RuntimeHostToolLease, RuntimeHostToolResult,
} from '../client-host-authorization.js';
import type { HostDeviceRegistry } from '../host-server/devices.js';
import { extractEphemeralBlobSha256, type HostBlobStore } from './host-blobs.js';
import type { HostProviderKeys } from './host-provider-keys.js';
import { contextWaiting } from '../run-waiting.js';
import {
  createHostDocumentStreams,
  type HostDocumentChangeHint,
  type HostDocumentDirtyHints,
  type HostDocumentStreams,
} from './host-document.js';
import { compareSessionRecency } from '../session/session-recency.js';
import { createHostActorViewStreams, type HostActorViewStreams } from './host-actor-view.js';
import { createNote, forgetNote, getNote, listNotes, updateNote, type HostNoteStores } from './host-notes.js';
import { boundViewItem, type ItemBoundedSessionView } from '../session-view.js';
import { runtimeAuthorizationSubject, runtimeRoleHasPlane, type RuntimeConnectionRole } from './access.js';
import {
  createHostViewStreams, parseAttachmentBlobId, toInteraction, toRunWaiting, toSessionResource, toViewItem, toWorkflow, utcMilliseconds,
  type HostViewStreams, type ObserveView, type SessionWorkflowFeed,
} from './host-view.js';
import type { RuntimeDaemonReverseBridge } from './reverse-bridge.js';
import {
  bindSessionLeases, compactSession, createHostConnection, followupActor, probeReasoningEfforts, recoverRun, resumeRun, runProductExecution,
  sameSecret, sessionAgentContext, spawnActor, startRun, startWorkflow, stopHost, verifyProvider,
  type RuntimeDaemonConnectionState, type RuntimeDaemonManagedLifecycle, type RuntimeDaemonRunResultStore, type RuntimeHostConnectionOptions,
} from './host-operations.js';
import { isSideId } from '../side-chat.js';
import { runtimeConfigRevision } from '../runtime-config-revision.js';
import { capturedSessionDefaults, resolveEffectiveRuntimeSessionSettings } from '../runtime/session-settings.js';
import { agentRegistrationAdmin } from './agent-registration-admin.js';
import { isDrainingSensitiveHostOperation, raceCancellation, runHostCall } from './connection-steps.js';
import { hostErrorFromEngine } from './host-errors.js';
import { reportHostSecurityEvent, type HostSecurityActor } from './security-log.js';
import type { RuntimeDaemonLogEntry } from './state.js';
import type { RuntimeDaemonFramePeer } from './transport.js';
import type { HostWorkspace } from './workspace.js';
import { listWorkspace, readWorkspaceFile, workspaceGitDiff } from './workspace-files.js';
import { redactUserMcpConfig, userSettingsRefusal, type HostUserLock } from './user-settings.js';

type DeviceMethod = 'device.pair' | 'device.list' | 'device.revoke';
type ForwardedMethod = Exclude<HostMethodName, 'initialize' | 'ping' | 'request.cancel' | 'auth.renew' | DeviceMethod>;

/** What the owner manages of the paired devices. */
export type HostDeviceAdmin = Pick<HostDeviceRegistry, 'pair' | 'list' | 'revoke'>;

/** The paired devices belong to the network listener, not to v1, so the peer serves them itself. */
const DEVICE_HANDLERS: { readonly [Method in DeviceMethod]: (params: HostParams<Method>, devices: HostDeviceAdmin) => unknown } = {
  'device.pair': ({ requestId, name }, devices) => devices.pair({ requestId, name }),
  'device.list': (_params, devices) => ({ items: devices.list() }),
  'device.revoke': ({ deviceId }, devices) => {
    devices.revoke(deviceId);
    return {};
  },
};

/** What a handler knows about the connection it serves. */
interface HostCaller {
  readonly revision: number;
  /** Who the connection acts for. A `requestId` means one intent of this subject. */
  readonly subject: string;
  /** Whether the connection is on the Host's own machine, so it may name Host paths. */
  readonly local: boolean;
  /** Whether the connection is an application's backend and not a person at a client. */
  readonly service: boolean;
  /** Whom the Host's security events name for this connection. */
  readonly actor: HostSecurityActor;
  readonly workspace?: HostWorkspace;
  readonly blobs?: HostBlobStore;
  /** The note stores the Host's Runs in a project read. */
  readonly notes?: (projectRoot: string) => Promise<HostNoteStores>;
  /** The provider keys the Host keeps. Without it the Host keeps none. */
  readonly providerKeys?: HostProviderKeys;
  readonly views: HostViewStreams;
  /** The connection's subscriptions to the Host document. */
  readonly documents: HostDocumentStreams;
  /** The connection's subscriptions to child actor conversation views. */
  readonly actors: HostActorViewStreams;
  /** Aborted when the client cancels this call or the connection ends. */
  readonly signal: AbortSignal;
  /**
   * Calls the Host's engine as this connection's call: as its requester, held
   * open while it changes state so a stopping Host waits for it, and refused
   * once the Host drains. A read fails with `cancelled` when the client gives
   * it up, or once `sooner` aborts. Engine failures arrive as v2 errors. The
   * effect also gets the connection's client, for the calls that act as it.
   */
  readonly engine: <T>(
    method: string,
    effect: (host: HostEngine, connection: RuntimeDaemonConnectionState) => Promise<T> | T,
    sooner?: AbortSignal,
  ) => Promise<T>;
  /** Runs once the answer to this call is on the wire. */
  readonly afterAnswer: (run: () => void) => void;
}

/** A failure the engine names by a daemon code, mapped to v2 as any engine failure is. */
function engineFailure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

function statistics(runtime: KodaXRuntime): ClientStatisticsService {
  if (!runtime.statistics) throw engineFailure('client_upgrade_required', 'Execution facts are unavailable.');
  return runtime.statistics;
}

function keptProviderKeys(caller: HostCaller): HostProviderKeys {
  if (caller.providerKeys === undefined) throw new HostProtocolError('invalid_state', 'This Host keeps no provider keys.');
  return caller.providerKeys;
}

/** Answers with what the engine returned. The connection cuts it to the v2 contract, so a handler only reshapes. */
type HostHandler<Method extends ForwardedMethod> = (
  params: HostParams<Method>,
  caller: HostCaller,
) => Promise<unknown>;

/**
 * How the Host serves each v2 method. The mapped type makes a new
 * method a compile error until it is served. The connection itself answers
 * `initialize`, `ping` and `request.cancel`; the peer answers `auth.renew` from
 * the credential it admitted.
 */
const HOST_HANDLERS: { readonly [Method in ForwardedMethod]: HostHandler<Method> } = {
  'lease.register': async (params, { engine, revision }) => {
    if (params.kind === 'host_tool' && params.tools.some((tool) => tool.serialScope !== undefined)) {
      requireHostToolSerialScope(revision);
    }
    return {
      lease: params.kind === 'credential'
        ? await engine('credential.register', (_host, { reverseBridge }) => registerCredential(params, reverseBridge))
        : await engine('host_tool.register', (_host, { reverseBridge }) => registerHostTools(params, reverseBridge)),
    };
  },
  'lease.resume': async ({ kind, leaseId }, { engine }) => {
    const lease = kind === 'credential'
      ? await engine('credential.get', (_host, { reverseBridge }) => mapDefined(heldLease(reverseBridge, leaseId), toLease))
      // Asking for a tool lease also sends the calls that waited for the client, which is what a client that asks is back for.
      : await engine('host_tool.get', (_host, { reverseBridge }) => mapDefined(reverseBridge.getHostTools(leaseId), toToolLease));
    if (lease === undefined) throw leaseNotFound();
    return { lease };
  },
  'lease.revoke': async ({ kind, leaseId }, { engine }) => {
    await (kind === 'credential'
      ? engine('credential.revoke', (_host, { reverseBridge }) => reverseBridge.revokeCredential(leaseId))
      : engine('host_tool.revoke', (_host, { reverseBridge }) => reverseBridge.revokeHostTools(leaseId)));
    return {};
  },
  'lease.complete': async (params, caller) => {
    const { engine } = caller;
    requireLeaseAnswer(params);
    const ok = params.kind === 'credential'
      ? await engine('credential.supply', (_host, { reverseBridge }) => reverseBridge.supplyCredential(
        defined({ requestId: params.callId, credential: params.credential, error: params.error })))
      : params.kind === 'host_tool'
        ? await engine('host_tool.complete', (_host, { reverseBridge }) => completeHostTool(params, caller, reverseBridge))
        // A review answer is a tool lease answer on the same plane; it has no v1 method of its own.
        : await engine('host_tool.complete', (_host, { reverseBridge }) => reverseBridge.completeHostToolReview(
          defined({ callId: params.callId, facts: params.facts, error: params.error })));
    return { status: ok ? 'accepted' : 'already_settled' };
  },
  'lease.call.get': async ({ callId }, { engine }) => {
    const call = await engine('host_tool.invocation.get', (_host, { reverseBridge }) => reverseBridge.getHostToolInvocation(callId));
    if (call === undefined) {
      throw new HostProtocolError('not_found', 'This client instance has no such tool call.', { reason: 'call_not_found' });
    }
    return { call: {
      callId: call.invocationId, leaseId: call.leaseId, tool: call.toolName, sessionId: call.sessionId, runId: call.runId,
      state: CALL_STATES[call.state], updatedAt: utcMilliseconds(call.updatedAt),
    } };
  },

  'provider.list': async (_params, { engine }) => (
    { items: await engine('provider.list', ({ runtime }) => runtime.catalog.providers()) }
  ),
  'provider.reasoning.efforts': async ({ provider, model }, { engine }) => (
    { items: await engine('provider.reasoning.efforts', ({ runtime }) => runtime.catalog.reasoningEfforts({ provider, model })) }
  ),
  'command.list': async ({ project, projectRoot }, caller) => {
    const root = await catalogProject(caller, project, projectRoot);
    const commands = await caller.engine('command.list', ({ runtime }) => runtime.catalog.commands(root));
    return { items: commands.filter(runsThroughHost) };
  },
  'command.readPrompt': async ({ sessionId, name, args }, { engine }) => ({
    prompt: await engine('invocations.readCommandPrompt', ({ runtime }) => runtime.invocations.readCommandPrompt(
      { sessionId, name, ...(args !== undefined ? { args } : {}) })) ?? undefined,
  }),
  'skill.list': async ({ sessionId, project, projectRoot }, caller) => {
    const root = await skillCatalogProjectRoot(caller, sessionId, project, projectRoot);
    const skills = await caller.engine('skill.list', ({ runtime }) => runtime.catalog.skills(defined({ sessionId, projectRoot: root })));
    return { items: skills.map(toHostSkill) };
  },
  'skill.get': async ({ sessionId, name, project, projectRoot }, caller) => {
    const root = await skillCatalogProjectRoot(caller, sessionId, project, projectRoot);
    const skill = await caller.engine('skill.describe', ({ runtime }) => runtime.catalog.describeSkill(
      defined({ name, sessionId, projectRoot: root })));
    return { skill: skill ? toHostSkill(skill) : undefined };
  },
  'skill.resolve': async ({ target, sessionId, project, projectRoot }, caller) => {
    const root = await skillCatalogProjectRoot(caller, sessionId, project, projectRoot);
    return caller.engine('skill.resolve', ({ runtime }, { principalId, subject }) => {
      if (!runtime.catalog.resolveSkill) {
        throw engineFailure('method_not_found', 'Skill resolution is unavailable.');
      }
      return runtime.catalog.resolveSkill(defined({
        target,
        sessionId,
        projectRoot: root,
        requester: defined({ principalId, subject }),
      }));
    });
  },
  'tool.list': async ({ sessionId }, { engine }) => ({
    items: await engine('tool.catalog', ({ runtime }) => {
      if (!runtime.catalog.executionTools) throw engineFailure('method_not_found', 'Host tool catalog is unavailable.');
      return runtime.catalog.executionTools(sessionId);
    }),
  }),
  'agent.list': async (_params, { engine }) => ({ items: await engine('agent.list', ({ runtime }) => runtime.catalog.agents()) }),

  'session.list': async ({ project, projectRoot, limit = 50, _meta, ...filter }, caller) => {
    const directory = await namedProject(caller, project, projectRoot);
    // One more than asked for tells whether another page follows.
    const found = await caller.engine('session.list', ({ runtime }) => runtime.sessions.list(
      defined({ ...filter, projectRoot: directory, limit: limit + 1 }),
    ));
    const page = found.slice(0, limit);
    return {
      items: await Promise.all(page.map(session => toSession(session, caller))),
      nextCursor: found.length > limit ? page.at(-1)?.cursor : undefined,
    };
  },
  'session.get': async ({ sessionId }, caller) => {
    const [session, status] = await Promise.all([
      loadSession(caller, sessionId),
      caller.engine('session.status', ({ runtime }) => runtime.sessions.status(sessionId)),
    ]);
    return { session: await toSession(session, caller), phase: status.phase, runId: status.runId };
  },
  'session.create': async ({ requestId, project, projectRoot, policy, _meta, ...facts }, caller) => {
    if (policy?.budget?.maxProviderAttempts !== undefined) {
      requireProviderAttemptsBudget(caller.revision);
    }
    const projectPath = await namedProject(caller, project, projectRoot) ?? await defaultProject(caller);
    // Nobody is assumed to be watching a Session a backend creates, so its Runs do not wait for a person unless it says so.
    const wanted = caller.service ? { interactions: 'reject', ...policy } : policy;
    const session = await caller.engine('session.create', ({ runtime }, { reverseBridge, leaseHolder }) => runtime.sessions.create(defined({
      ...facts, projectPath, requestId: `${caller.subject}:${requestId}`,
      policy: wanted === undefined ? undefined : bindSessionLeases(wanted, reverseBridge, leaseHolder),
    }) as RuntimeCreateSessionInput));
    return { session: await toSession(session, caller) };
  },
  'session.mcpServers.update': async ({ sessionId, mcpServers }, { engine }) =>
    engine('session.mcpServers.update', ({ runtime }) => runtime.sessions.updateMcpServers(sessionId, mcpServers)),
  'session.policy.get': async ({ sessionId }, caller) => ({ policy: toPolicy((await loadSession(caller, sessionId)).policy) }),
  'session.policy.update': async ({ sessionId, policy, ifPrompt }, caller) => {
    if (policy.budget?.maxProviderAttempts !== undefined) {
      requireProviderAttemptsBudget(caller.revision);
    }
    const wanted = caller.service && ifPrompt === undefined ? { interactions: 'reject', ...policy } : policy;
    const session = await caller.engine('session.policy.update', async ({ runtime }, { reverseBridge, leaseHolder }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.updatePolicy({ sessionId, ifPrompt,
        policy: (ifPrompt === undefined ? bindSessionLeases(wanted, reverseBridge, leaseHolder) : wanted) as ClientSessionPolicy });
    });
    return { policy: toPolicy(session.policy) };
  },
  'session.archive': async ({ sessionId }, { engine }) => {
    await engine('session.archive', ({ runtime }) => runtime.sessions.archive(sessionId));
    return {};
  },
  'session.unarchive': async ({ sessionId }, { engine }) => {
    await engine('session.unarchive', ({ runtime }) => runtime.sessions.unarchive(sessionId));
    return {};
  },
  'session.rename': async ({ sessionId, title }, caller) => {
    // v1 has no rename; it runs as the Session write it is closest to, so a draining Host waits for it.
    const session = await caller.engine('session.archive', async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.rename(defined({ sessionId, title }));
    });
    return { session: await toSession(session, caller) };
  },
  'session.delete': async ({ sessionId }, { engine }) => {
    try {
      await engine('session.delete', ({ runtime }) => runtime.sessions.delete(sessionId));
    } catch (error: unknown) {
      // A repeat of a delete that worked finds nothing left, which is what it asked for.
      if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'not_found') throw error;
    }
    return {};
  },
  // The requestId is not prefixed with the caller: a Session is promoted once, and whoever reaches it may read the result.
  'session.promote': async ({ requestId, sessionId, ifRevision, tag }, caller) => {
    const { session } = await caller.engine('session.promote', ({ runtime }) => runtime.sessions.promote({
      sessionId, requestId, expectedRevision: ifRevision, tag,
    }));
    return { session: await toSession(session, caller) };
  },
  'session.promotion.get': async ({ sessionId, promotionId }, caller) => {
    const promoted = await caller.engine('session.promotion.read', ({ runtime }) => runtime.sessions.readPromotion(sessionId, promotionId));
    if (promoted === null) {
      throw new HostProtocolError('not_found', 'That request did not promote the Session.', { reason: 'promotion_not_found' });
    }
    return { session: await toSession(promoted.session, caller) };
  },
  'session.compact': async ({ requestId, sessionId, instructions, leases }, caller) => {
    const credential = await credentialBinding(caller, leases);
    const result = await caller.engine('session.compact', async (host, connection) => {
      await admittedSide(host.runtime, sessionId);
      return compactSession(host, connection, defined({
        sessionId, customInstructions: instructions, requestId: `${caller.subject}:${requestId}`, credential,
      })).catch((error: unknown) => {
        // On a lent key the engine rethrows so lease failures keep their codes. A
        // refusal with no code is a failed summary, as it is on the Host's own key.
        if (hostErrorFromEngine(error).kodaxCode !== 'internal') throw error;
        return { compacted: false, failed: true, reason: error instanceof Error ? error.message : String(error) };
      });
    });
    if (result.failed === true) {
      throw new HostProtocolError('unavailable', result.reason ?? 'The conversation could not be summarised.', {
        reason: 'compaction_failed',
      });
    }
    const rawMemorySeed = 'memorySeed' in result ? result.memorySeed : undefined;
    return rawMemorySeed !== undefined
      ? { ...result, memorySeed: boundCompactMemorySeed(rawMemorySeed) }
      : result;
  },

  'session.lineage.get': async ({ sessionId, limit = 200, cursor }, { engine }) => {
    const tree = await readLineage(engine, sessionId);
    const entries = tree?.entries ?? [];
    const start = cursor === undefined ? 0 : entries.findIndex(entry => entry.id === cursor) + 1;
    if (cursor !== undefined && start === 0) {
      throw new HostProtocolError('resync_required', 'The entry this page follows is gone. Read the tree again from the start.', {
        reason: 'cursor_gone',
      });
    }
    const page = entries.slice(start, start + limit);
    return defined({
      items: page.map(toTreeEntry),
      nextCursor: start + limit < entries.length ? page.at(-1)?.id : undefined,
      activeEntryId: tree?.activeEntryId ?? undefined,
    });
  },
  'session.lineage.label': async ({ sessionId, entry, label }, { engine }) => {
    const before = await readLineage(engine, sessionId);
    const recorded = before === null ? undefined : newestLabelRecord(before.entries, entry);
    // Sent again after it worked: the entry already carries what was asked, so nothing more is recorded.
    if (recorded !== undefined && recorded.label === label?.trim()) return { entry: toTreeEntry(recorded) };
    const tree = await engine('session.lineage.label', async ({ runtime }) => {
      await admitted(runtime, sessionId);
      return runtime.sessions.labelEntry({ sessionId, selector: entry, ...(label !== undefined ? { label } : {}) });
    });
    // The engine answers with the whole tree. The entry that records the label is its newest.
    return { entry: toTreeEntry(tree.entries.at(-1)!) };
  },
  'session.branch.select': async ({ sessionId, entry, summarize, ifActiveEntryId }, caller) => ({
    // The engine refuses an entry it does not have rather than answering null.
    session: await toSession(await caller.engine('session.activeEntry.set', async ({ runtime }) => await runtime.sessions.setActiveEntry(defined({
      sessionId, entryId: entry, summarizeCurrentBranch: summarize, expectedHead: ifActiveEntryId,
    })) as RuntimeSession), caller),
  }),
  'session.notice.append': async ({ requestId, sessionId, text, source }, caller) => {
    const notice = await caller.engine('session.notice.append', ({ runtime }) => runtime.sessions.appendNotice(defined({
      sessionId, content: text, source, requestId: `${caller.subject}:${requestId}`,
    })));
    // The engine answers `null` when the notice did not reach the Session's file.
    if (notice === null) {
      throw new HostProtocolError('unavailable', 'The notice could not be saved.', { reason: 'notice_not_saved' });
    }
    return { itemId: notice.entryId };
  },

  'session.fork': async ({ requestId, sessionId, turn, before, entry, title }, caller) => {
    const fork = await caller.engine('session.fork', async ({ runtime }) => {
      await admitted(runtime, sessionId);
      return runtime.sessions.fork(defined({
        sessionId, before, title, selector: entry, requestId: `${caller.subject}:${requestId}`,
        turn: turn === undefined ? undefined : turnTarget(sessionId, turn),
      }));
    });
    // The engine answers `null` when the turn is no longer where the conversation says it ends.
    if (fork === null) throw turnGone();
    return { session: await toSession(fork, caller) };
  },
  'session.recover': async ({ requestId, sessionId, title, reason }, caller) => ({
    session: await toSession(await caller.engine('session.recover', async ({ runtime }) => {
      await admitted(runtime, sessionId);
      return runtime.sessions.recover(defined({
        sessionId, title, reason, requestId: `${caller.subject}:${requestId}`,
      }));
    }), caller),
  }),
  'session.rewind': async ({ sessionId, turn, entry, ifActiveEntryId }, caller) => {
    // A rewind without a place to go back to would go back further each time it is sent again, so v2 has none.
    if ((turn === undefined) === (entry === undefined)) {
      throw new HostProtocolError('invalid_params', 'Send the turn or the entry to go back to, and only one of them.');
    }
    if ((entry === undefined) !== (ifActiveEntryId === undefined)) {
      throw new HostProtocolError('invalid_params', 'An entry is sent with ifActiveEntryId, and a turn without it.');
    }
    const target = turn === undefined ? undefined : turnTarget(sessionId, turn);
    const tree = await readLineage(caller.engine, sessionId);
    // The conversation already ends there: this is a repeat, or there was nothing to take back.
    if (tree?.activeEntryId != null && tree.activeEntryId === (target?.historyBoundary.entryId ?? entry)) {
      return { session: await toSession(await loadSession(caller, sessionId), caller) };
    }
    const session = await caller.engine('session.rewind', ({ runtime }) => runtime.sessions.rewind(defined({
      sessionId, turn: target, selector: entry, expectedHead: ifActiveEntryId,
    })));
    if (session === null) {
      if (target !== undefined) throw turnGone();
      throw new HostProtocolError('conflict', 'No entry of the tree matches.', { reason: 'entry_not_found' });
    }
    return { session: await toSession(session, caller) };
  },
  'session.side.open': async ({ sessionId }, caller) => ({
    // The engine keeps one side chat for each branch and each requester, so it needs no `requestId` to answer a repeat.
    session: await toSession(await caller.engine('session.side.open', async ({ runtime }) => {
      await admitted(runtime, sessionId);
      return runtime.sessions.openSide(sessionId);
    }), caller),
  }),

  'stats.get': async ({ sessionId }, { engine }) => {
    const { contexts, ...stats } = await engine('session.facts.read', ({ runtime }) => statistics(runtime).read(sessionId));
    return {
      stats: {
        ...stats,
        contexts: contexts.map(({ createdAt, ...context }) => ({ ...context, createdAt: utcMilliseconds(createdAt) })),
      },
    };
  },
  'stats.requests': async ({ sessionId, limit, cursor }, { engine }) => {
    const page = await engine('session.facts.requests', ({ runtime }) => statistics(runtime).readRequests(sessionId, { cursor, limit }));
    return { ...page, items: page.items.map(toRequestStats) };
  },
  'stats.tools': async ({ sessionId, limit, cursor }, { engine }) => {
    const page = await engine('session.facts.tools', ({ runtime }) => statistics(runtime).readTools(sessionId, { cursor, limit }));
    return { ...page, items: page.items.map(({ updatedAt, ...tool }) => ({ ...tool, updatedAt: utcMilliseconds(updatedAt) })) };
  },

  'actor.tree': async ({ sessionId }, { engine }) => {
    const { actors, rootPath: _root, admissionRevision: _admission, ...tree } = await sessionAgents(engine, 'agents.tree', sessionId,
      agents => agents.tree(sessionId));
    return {
      ...tree,
      items: actors.map(({ latestTurn, ...actor }) => ({
        ...toActor(actor),
        latestTurn: latestTurn && { ...latestTurn, recentActivity: latestTurn.recentActivity.map(toProgress) },
      })),
    };
  },
  'actor.get': async ({ sessionId, actorPath }, { engine }) => {
    const { actor, turns, mailbox } = await sessionAgents(engine, 'agents.detail', sessionId, agents => agents.detail(sessionId, actorPath));
    return { actor: toActor(actor), turns: turns.map(toTurn), mailbox: mailbox.map(toMessage) };
  },
  'actor.output': async ({ sessionId, actorPath, turnId }, { engine }) => {
    const output = await sessionAgents(engine, 'agents.output', sessionId, agents => agents.output(sessionId, actorPath, turnId));
    return { ...output, progress: output.progress.map(toProgress) };
  },
  'actor.wait': async ({ sessionId, afterSequence, timeoutMs = RUN_WAIT_MS }, { engine, signal }) => {
    const event = await sessionAgents(engine, 'agents.wait', sessionId, agents => agents.wait(sessionId, afterSequence, timeoutMs, { signal }));
    // The engine answers empty when the wait is given up, the same as when nothing happened.
    if (signal.aborted) throw new HostProtocolError('cancelled', 'The request was cancelled.');
    if (!event) return {};
    return { event: { ...event, createdAt: utcMilliseconds(event.createdAt), progress: event.progress && toProgress(event.progress) } };
  },
  'actor.send': async ({ requestId, sessionId, actorPath, text, classification }, { engine, subject }) => {
    // The actor keeps the request's name with the message, so a repeat finds the delivery it made.
    await sessionAgents(engine, 'agents.send', sessionId, agents => agents.send(sessionId, actorPath, text, classification, `${subject}:${requestId}`));
    return {};
  },
  'actor.agents': async ({ sessionId, readOnly = true }, { engine }) => {
    const listings = await engine('agents.listDispatchable', async ({ runtime }) => {
      // Loading the Session refuses one the caller may not reach.
      await runtime.sessions.load(sessionId);
      return runtime.agents.listDispatchable({ readOnly, ...sessionAgentContext(runtime, sessionId) } as
        Parameters<KodaXRuntime['agents']['listDispatchable']>[0], { includeUnavailable: true });
    });
    return { items: listings.filter(({ descriptor }) => descriptor.origin === 'external').map(toExternalAgent) };
  },
  'actor.spawn': async (params, caller) => {
    if (params.agent !== undefined) return spawnExternalActor({ ...params, agent: params.agent }, caller);
    const { requestId, sessionId, taskName, objective, forkTurns, capabilities, leases } = params;
    // The turn keeps the request's name, so a repeat finds the child the first one started.
    const { actorPath, turnId } = await startActor(caller, defined({
      sessionId, input: defined({ taskName, objective, forkTurns, capabilities }),
      requestId: `${caller.subject}:${requestId}`, authorization: await leaseAuthorization(caller, leases),
    }));
    return { actorPath, turnId };
  },
  'actor.followup': async ({ requestId, sessionId, actorPath, objective, ifRevision, leases }, caller) => {
    const followup = defined({
      sessionId, actorPath, objective, expectedRevision: ifRevision,
      requestId: `${caller.subject}:${requestId}`, authorization: await leaseAuthorization(caller, leases),
    });
    const { delivery, turn } = await productExecution(caller, 'agents.followup', followup, async (host, connection) => {
      await admittedSide(host.runtime, sessionId);
      return followupActor(host, connection, followup);
    });
    return { delivery, turnId: turn.turnId };
  },
  'actor.interrupt': async ({ sessionId, actorPath, turnId, reason }, { engine }) => {
    // Naming the turn makes a repeat harmless: once that turn ended, the actor is left as it is.
    await sessionAgents(engine, 'agents.interrupt', sessionId, agents => agents.interrupt(sessionId, actorPath, reason, turnId));
    return {};
  },

  'workflow.list': async ({ sessionId, activeOnly, limit = 50, cursor }, { engine }) => {
    const workflows = [...await sessionWorkflows(engine, 'workflow.list', sessionId, flows => flows.list(defined({ sessionId, activeOnly })))]
      .sort((left, right) => right.startedAt - left.startedAt);
    const from = cursor === undefined ? 0 : workflows.findIndex(workflow => workflow.runId === cursor) + 1;
    if (cursor !== undefined && from === 0) {
      throw new HostProtocolError('resync_required', 'cursor names no workflow of this Session.', { reason: 'cursor_expired' });
    }
    const page = workflows.slice(from, from + limit);
    return { items: page.map(toWorkflow), nextCursor: from + limit < workflows.length ? page.at(-1)?.runId : undefined };
  },
  'workflow.get': async ({ sessionId, workflowId }, { engine }) => ({ workflow: await sessionWorkflow(engine, sessionId, workflowId) }),
  'workflow.start': async ({ requestId, sessionId, name, request, script, args, provider, model, leases }, caller) => {
    const source = workflowSource(name, request, script);
    const session = await loadSession(caller, sessionId);
    const projectRoot = session.workspaceRoot ?? session.gitRoot;
    if (projectRoot === undefined) {
      throw new HostProtocolError('invalid_state', 'The Session works in no project, so a workflow has nowhere to run.', {
        reason: 'session_without_project',
      });
    }
    // The request names the start as an input of the Session, so a repeat finds the Run the first one began.
    const start = defined({
      sessionId, inputId: requestId, projectRoot, source, args, provider, model, settingsDefaults: 'product',
      authorization: await leaseAuthorization(caller, leases),
    });
    const started = await productExecution(caller, 'workflow.start', start, (host, connection) => startWorkflow(host.runtime, connection, start));
    if (started.kind === 'declined') {
      throw new HostProtocolError('invalid_params', started.reason, { reason: 'workflow_declined' });
    }
    return { workflowId: started.runId, runId: started.runId };
  },
  'workflow.pause': async ({ sessionId, workflowId }, { engine }) => {
    await sessionWorkflow(engine, sessionId, workflowId);
    if (!await engine('workflow.pause', ({ runtime }) => runtime.workflows.pause(workflowId))) {
      await settledAs(engine, sessionId, workflowId, 'paused');
    }
    return {};
  },
  'workflow.resume': async ({ sessionId, workflowId }, { engine }) => {
    await sessionWorkflow(engine, sessionId, workflowId);
    if (!await engine('workflow.resume', ({ runtime }) => runtime.workflows.resume(workflowId))) {
      await settledAs(engine, sessionId, workflowId, 'running');
    }
    return {};
  },
  'workflow.stop': async ({ sessionId, workflowId }, { engine }) => {
    await sessionWorkflow(engine, sessionId, workflowId);
    // The engine answers false for a workflow that ended or was already asked to stop: either way there is nothing more to do.
    await engine('workflow.stop', ({ runtime }) => runtime.workflows.stop(workflowId, { sessionId }));
    return {};
  },

  'session.goal.get': async ({ sessionId }, { engine }) => toGoalAnswer(await readGoal(engine, sessionId)),
  'session.goal.create': async ({ sessionId, objective, tokenBudget }, { engine }) => holdsAlready(
    goalChange(engine, 'session.goal.create', sessionId, sessions => sessions.createGoal({
      sessionId, objective, ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    })).then(toGoalAnswer), engine, sessionId,
    goal => goal !== null && goal.status !== 'complete'
      && goal.objective === objective.trim() && goal.tokenBudget === (tokenBudget ?? null),
  ),
  'session.goal.update': async ({ sessionId, goalId, objective, tokenBudget }, { engine }) => holdsAlready(
    goalChange(engine, 'session.goal.update', sessionId, sessions => sessions.updateGoal({
      sessionId,
      ...(goalId !== undefined ? { goalId } : {}),
      ...(objective !== undefined ? { objective } : {}),
      ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    })).then(toGoalAnswer), engine, sessionId,
    goal => goal !== null && goal.status !== 'complete'
      && (goalId === undefined || goal.id === goalId)
      && (objective === undefined || goal.objective === objective.trim())
      && (tokenBudget === undefined || goal.tokenBudget === tokenBudget)
      && !(goal.status === 'budget_limited' && tokenBudget !== undefined)
      && !(tokenBudget !== undefined && tokenBudget !== null && tokenBudget <= goal.tokensUsed),
  ),
  'session.goal.pause': async ({ sessionId }, { engine }) => holdsAlready(
    goalChange(engine, 'session.goal.pause', sessionId, sessions => sessions.pauseGoal(sessionId)).then(toGoalAnswer),
    engine, sessionId, goal => goal?.status === 'paused',
  ),
  'session.goal.resume': async ({ sessionId, tokenBudget }, { engine }) => holdsAlready(
    goalChange(engine, 'session.goal.resume', sessionId, sessions => sessions.resumeGoal(sessionId,
      tokenBudget !== undefined ? { tokenBudget } : undefined)).then(toGoalAnswer),
    engine, sessionId, goal => goal?.status === 'active' && (tokenBudget === undefined || goal.tokenBudget === tokenBudget),
  ),
  'session.goal.clear': async ({ sessionId }, { engine }) => holdsAlready(
    goalChange(engine, 'session.goal.clear', sessionId, sessions => sessions.clearGoal(sessionId)).then(() => ({})),
    engine, sessionId, goal => goal === null,
  ),
  'session.goal.charge': async ({ sessionId, tokens }, { engine }) =>
    goalChange(engine, 'session.goal.charge', sessionId, sessions => sessions.chargeGoal({ sessionId, tokens })).then(() => ({})),

  'session.settings.get': async ({ sessionId }, { engine }) => toSettingsState(await readSettings(engine, sessionId)),
  'session.settings.update': async ({ sessionId, patch, ifRevision }, { engine }) => {
    const change = patch as RuntimeSessionSettingsPatch;
    if (ifRevision !== undefined) {
      return toSettingsState(await engine('session.settings.updateVersioned', ({ runtime }) => runtime.sessions.updateSettingsVersioned(
        sessionId, change, { expectedRevision: revisionNumber(ifRevision) },
      )));
    }
    await engine('session.settings.update', ({ runtime }) => runtime.sessions.updateSettings(sessionId, change));
    return toSettingsState(await readSettings(engine, sessionId));
  },

  'view.subscribe': async ({ subscriptionId, target }, caller) => {
    // An id names one subscription, of whichever document was subscribed under it last.
    let subscription;
    if (target.kind === 'host') {
      await caller.views.unsubscribe(subscriptionId);
      caller.actors.unsubscribe(subscriptionId);
      subscription = await caller.documents.subscribe(subscriptionId, createHostDocumentReader(caller));
    } else if (target.kind === 'actor') {
      caller.documents.unsubscribe(subscriptionId);
      await caller.views.unsubscribe(subscriptionId);
      const { sessionId, actorPath } = target;
      subscription = await caller.actors.subscribe(subscriptionId, actorPath, {
        read: () => sessionAgents(caller.engine, 'agents.detail', sessionId, agents => agents.detail(sessionId, actorPath)),
        waitEvent: (afterSequence, timeoutMs, signal) => sessionAgents(
          caller.engine,
          'agents.wait',
          sessionId,
          agents => agents.wait(sessionId, afterSequence, timeoutMs, { signal }),
        ),
      });
    } else {
      caller.documents.unsubscribe(subscriptionId);
      caller.actors.unsubscribe(subscriptionId);
      subscription = await caller.views.subscribe(subscriptionId, target.sessionId, workflowFeed(caller, target.sessionId), viewObserver(caller));
    }
    caller.afterAnswer(subscription.answered);
    return subscription.answer;
  },
  'view.unsubscribe': async ({ subscriptionId }, caller) => {
    caller.documents.unsubscribe(subscriptionId);
    caller.actors.unsubscribe(subscriptionId);
    await caller.views.unsubscribe(subscriptionId);
    return {};
  },
  'item.read': async ({ sessionId, itemId, part = 'text', cursor }, { engine }) => {
    const from = cursor === undefined ? undefined : readItemCursor(cursor);
    const content = await engine('session.view.item', ({ runtime }) => runtime.sessions.readViewItem(sessionId, itemId, defined({
      part: part === 'output' ? 'original' as const : part, offset: from?.offset,
    })));
    if (content === null) {
      throw new HostProtocolError('not_found', 'The Session has no such item.', { reason: 'item_not_found' });
    }
    const revision = content.textRevision ?? 0;
    if (from !== undefined && from.revision !== revision) {
      throw new HostProtocolError('resync_required', 'The item was rewritten; read it again from the start.', {
        reason: 'item_changed',
      });
    }
    return {
      text: content.text,
      total: content.totalLength,
      nextCursor: content.nextOffset !== undefined ? `${content.nextOffset}.${revision}` : undefined,
    };
  },

  'history.read': async ({ sessionId, limit, cursor, around }, caller) => {
    const { engine, signal } = caller;
    const { projectConversationHistoryPage, readHistoryPageWithBoundaryRetry } = await import('../client-history.js');
    const saved = await readHistoryPageWithBoundaryRetry(
      () => engine('session.conversation.page', ({ runtime }) => runtime.sessions.conversationPage(defined({
        sessionId, limit, cursor, around: around === undefined ? undefined : { searchItemId: around.itemId },
      }), { signal })),
      { cursor, around },
      error => error instanceof HostProtocolError && error.kodaxCode === 'resync_required',
    );
    if (saved === null) {
      throw new HostProtocolError('not_found', 'The Session has no saved conversation.', { reason: 'history_not_found' });
    }
    // Long items are cut the way a view cuts them, so one item reads the same in both.
    const page = await projectConversationHistoryPage(
      sessionId, saved,
      chunk => engine('session.conversation.entryChunk', ({ runtime }) => runtime.sessions.conversationEntryChunk(chunk, { signal })),
      emitKodaXDiagnostic, boundViewItem,
    );
    const workspaceRoot = await caller.workspace?.root();
    // A message keeps the id the view shows it under, however the conversation is saved later.
    const { stableHistoryItemIds } = await import('../session-view.js');
    const ids = stableHistoryItemIds(sessionId, page.items);
    const located = page.locatedBoundaryId === undefined ? -1
      : page.items.findIndex(item => item.historyBoundary?.entryId === page.locatedBoundaryId);
    return {
      items: page.items.map((item, index) => toViewItem({ ...item, id: ids[index]! }, undefined, undefined, workspaceRoot)),
      status: page.status,
      issues: page.issues,
      nextCursor: page.nextCursor,
      newerCursor: page.newerCursor,
      locatedItemId: located < 0 ? undefined : ids[located],
    };
  },
  'history.resolveTurn': async ({ sessionId, turn = { kind: 'latest' } }, { engine, signal }) => {
    const selector = turn.kind === 'item' ? await itemTurnSelector(sessionId, turn.itemId) : turn;
    const found = await engine('session.history.resolveTurn', ({ runtime }) => runtime.sessions.resolveHistoryTurn(
      sessionId, selector, { signal },
    ));
    if (found.status !== 'ready') return { unavailable: found.reason };
    return {
      turn: { ref: turnRef(found), index: found.turnIndex, excerpt: found.excerpt, hasLaterTurn: found.hasLaterTurn },
    };
  },
  'history.search': async ({ sessionId, query, limit, role }, { engine, signal }) => {
    // The engine searches only what was summarised away unless it is told otherwise.
    const found = await engine('session.transcript.search', ({ runtime }) => runtime.sessions.transcriptSearch(defined({
      sessionId, query, limit, role, scope: 'all' as const,
    }), { signal }));
    if (found === null) {
      throw new HostProtocolError('resync_required', 'The conversation changed during the search; search again.', {
        reason: 'search_boundary_lost',
      });
    }
    const { transcriptEntryItemId } = await import('../client-history.js');
    return {
      items: found.hits.map(hit => ({
        itemId: transcriptEntryItemId(sessionId, found.revision, hit.entryIndex),
        role: hit.role === 'user' ? 'user' : 'assistant',
        at: utcMilliseconds(hit.timestamp),
        snippet: hit.snippet,
      })),
    };
  },

  'input.submit': async ({
    requestId, sessionId, text, delivery, targetRunId, localAttachments, attachments, budget, prompt, leases, skill,
  }, caller) => {
    if ((delivery === 'steer' || delivery === 'redirect') && targetRunId === undefined) {
      throw new HostProtocolError('invalid_params', 'A steer or redirect input names the Run it acts on.', {
        reason: 'target_run_required',
      });
    }
    if (skill !== undefined && caller.revision < 9) {
      throw new HostProtocolError('invalid_params', 'Exact skill submission requires protocol revision 9.', {
        reason: 'exact_skill_unsupported',
      });
    }
    if (prompt?.ephemeral !== undefined && caller.revision < 10) {
      throw new HostProtocolError('invalid_params', 'Per-run prompt.ephemeral requires protocol revision 10.', {
        reason: 'ephemeral_context_unsupported',
      });
    }
    const hasPromptEphemeralImages = prompt?.ephemeral?.some((entry) => (entry.images?.length ?? 0) > 0) === true;
    if (hasPromptEphemeralImages) {
      requireEphemeralMedia(caller.revision);
    }
    if (budget?.maxProviderAttempts !== undefined) {
      requireProviderAttemptsBudget(caller.revision);
    }
    if (skill !== undefined && delivery !== undefined && delivery !== 'immediate') {
      throw new HostProtocolError('invalid_params', 'Skill submissions only support immediate delivery.', {
        reason: 'skill_delivery_not_allowed',
      });
    }
    const normalizedPrompt = prompt === undefined
      ? undefined
      : !hasPromptEphemeralImages
        ? prompt as NonNullable<ClientSubmitInput['runOptions']>['prompt']
        : {
            ...prompt,
            ephemeral: prompt.ephemeral!.map((entry) => ({
              key: entry.key,
              ...(entry.text !== undefined ? { text: entry.text } : {}),
              ...(entry.images !== undefined
                ? {
                    images: entry.images.map((image) => {
                      const sha256 = extractEphemeralBlobSha256(image.blobId);
                      if (sha256 === undefined) {
                        throw new HostProtocolError(
                          'invalid_params',
                          'Ephemeral prompt images require blobs created with blob.begin({ ephemeral: true }).',
                          { reason: 'ephemeral_blob_mismatch' },
                        );
                      }
                      return {
                        path: `ephemeral-blob:${image.blobId}`,
                        mediaType: 'image/png' as const,
                        sha256,
                        ...(image.name !== undefined ? { name: image.name } : {}),
                      };
                    }),
                  }
                : {}),
            })),
          };
    const runOptions = budget === undefined && normalizedPrompt === undefined ? undefined : defined({ budget, prompt: normalizedPrompt });
    if (runOptions !== undefined && delivery === 'steer') {
      throw new HostProtocolError('invalid_params', 'A steer input joins a Run that is already working, so it takes no budget or prompt.', {
        reason: 'run_options_not_allowed',
      });
    }
    const uploaded = attachments === undefined ? []
      : await Promise.all(attachments.map(attachment => uploadedImage(requireBlobs(caller), sessionId, attachment)));
    const inputArtifacts = [...localAttachments ?? [], ...uploaded];
    const authorization = await leaseAuthorization(caller, leases);
    const resolveEphemeralBlob = hasPromptEphemeralImages
      ? (blobId: string) => requireBlobs(caller).file(sessionId, blobId)
      : undefined;
    // The input's id is the requestId: the engine starts one Run per input id and refuses another intent under it.
    const accepted = await productExecution(caller, 'input.submit', defined({ sessionId, authorization }), async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.runs.acceptInput(defined({
        sessionId, inputId: requestId, text: text ?? '', delivery, targetRunId, runOptions, skill,
        resolveEphemeralBlob,
        // An attachment keeps the name the client gave it, which the engine's type leaves out.
        inputArtifacts: inputArtifacts.length > 0 ? inputArtifacts as ClientSubmitInput['inputArtifacts'] : undefined,
      }));
    });
    return { input: toInput(accepted) };
  },
  'input.get': async ({ sessionId, inputId }, { engine }) => {
    const accepted = await engine('input.read', async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.runs.getInput(sessionId, inputId);
    });
    if (accepted === null) {
      throw new HostProtocolError('not_found', 'The Session accepted no such input.', { reason: 'input_not_found' });
    }
    return { input: toInput(accepted) };
  },
  'input.withdraw': async ({ sessionId, inputId }, caller) => {
    const { inputArtifacts, ...input } = await productExecution(caller, 'input.withdraw', { sessionId }, async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.runs.withdrawInput(sessionId, inputId);
    });
    // Attachments are Host paths, uploaded images among them; a client elsewhere gets none.
    return { input: { ...input, id: input.inputId, localAttachments: caller.local ? inputArtifacts : undefined } };
  },

  'blob.begin': async ({ sessionId, mediaType, byteLength, sha256, ephemeral }, caller) => {
    if (ephemeral === true) requireEphemeralMedia(caller.revision);
    const blobs = requireBlobs(caller);
    if (await loadSession(caller, sessionId) === null) {
      throw new HostProtocolError('not_found', 'The Host has no such Session.', { reason: 'session_not_found' });
    }
    return blobs.begin(sessionId, defined({ mediaType, byteLength, sha256, ephemeral }));
  },
  'blob.write': async ({ sessionId, blobId, offset, data }, caller) =>
    requireBlobs(caller).write(sessionId, blobId, offset, Buffer.from(data, 'base64')),
  'blob.commit': async ({ sessionId, blobId }, caller) => ({ blob: await requireBlobs(caller).commit(sessionId, blobId) }),
  'blob.read': async ({ sessionId, blobId, cursor }, caller) => {
    const from = cursor === undefined ? undefined : readBlobCursor(cursor);
    const offset = from?.offset ?? 0;
    const attachment = parseAttachmentBlobId(blobId);
    const chunk = attachment === undefined
      ? await readUploadedBlob(requireBlobs(caller), sessionId, blobId, offset)
      : await readAttachment(caller.engine, sessionId, attachment, offset);
    if (from !== undefined && from.sha256 !== chunk.sha256) {
      throw new HostProtocolError('resync_required', 'The blob changed; read it again from the start.', { reason: 'blob_changed' });
    }
    const next = offset + chunk.length;
    return {
      data: chunk.data, mediaType: chunk.mediaType, byteLength: chunk.byteLength, sha256: chunk.sha256,
      nextCursor: next < chunk.byteLength ? `${next}.${chunk.sha256}` : undefined,
    };
  },

  'workspace.list': async ({ path: at = '.', limit, cursor }, caller) => (
    listWorkspace(await requireWorkspace(caller).root(), at, { limit, cursor })
  ),
  'workspace.read': async ({ path: at, cursor }, caller) => readWorkspaceFile(await requireWorkspace(caller).root(), at, cursor),
  'workspace.gitDiff': async ({ path: at = '.', staged = false }, caller) => (
    workspaceGitDiff(await requireWorkspace(caller).root(), at, staged)
  ),

  'run.get': async ({ runId }, { engine }) => ({ run: toRun(await readRun(engine, runId)) }),
  'run.list': async ({ sessionId, limit = 50, cursor }, { engine }) => {
    const runs = [...await engine('run.list', ({ runtime }) => runtime.runs.list({ sessionId }))].sort(newestRunFirst);
    const from = cursor === undefined ? 0 : runs.findIndex(run => run.runId === cursor) + 1;
    if (cursor !== undefined && from === 0) {
      throw new HostProtocolError('resync_required', 'cursor names no Run of this Session.', { reason: 'cursor_expired' });
    }
    const page = runs.slice(from, from + limit);
    // A page stays small: a Run's answer is read from the Run itself.
    const items = page.map(status => toRun(status.answer === undefined ? status : { ...status, answer: listedAnswer(status.answer) }));
    return { items, nextCursor: from + limit < runs.length ? page.at(-1)?.runId : undefined };
  },
  'run.wait': async ({ runId, timeoutMs = RUN_WAIT_MS }, caller) => {
    const waited = AbortSignal.timeout(timeoutMs);
    const stopWaiting = AbortSignal.any([caller.signal, waited]);
    try {
      await caller.engine('run.await', ({ runtime }, { runResults }) => awaitRun(runtime, runResults, runId), stopWaiting);
    } catch (error: unknown) {
      if (!waited.aborted || caller.signal.aborted) throw error;
    }
    // The engine also answers at once for a Run this Host cannot follow. Reading the Run
    // decides, so a Run that ended while the wait was being given up is still answered.
    let run = toRun(await readRun(caller.engine, runId));
    if (run.outcome !== undefined) return { run };
    // Keep the promise that a wait lasts until its limit, or a client asking again would spin.
    if (!stopWaiting.aborted) {
      await new Promise(resolve => stopWaiting.addEventListener('abort', resolve, { once: true }));
      if (!caller.signal.aborted) {
        run = toRun(await readRun(caller.engine, runId));
        if (run.outcome !== undefined) return { run };
      }
    }
    if (caller.signal.aborted) throw new HostProtocolError('cancelled', 'The request was cancelled.');
    if (run.waiting !== undefined) {
      throw new HostProtocolError('timeout', 'The Run is waiting and has not ended yet.', { reason: 'run_waiting' });
    }
    throw new HostProtocolError('timeout', 'The Run has not ended yet.', { reason: 'run_in_progress' });
  },
  'run.stop': async ({ runId }, { engine }) => {
    await engine('run.abort', ({ runtime }) => runtime.runs.abort(runId));
    return {};
  },
  'run.startTool': async ({ requestId, sessionId, tool, input, text, leases }, caller) => {
    // As for an input, the requestId is the input's id: the engine starts one Run per id and refuses another intent under it.
    const params = defined({
      sessionId, inputId: requestId, prompt: text, options: { toolInvocation: { name: tool, input } },
      authorization: await leaseAuthorization(caller, leases),
    });
    const { runId } = await productExecution(caller, 'run.start', params, async (host, connection) => {
      await admittedSide(host.runtime, sessionId);
      return startRun(host, connection, params);
    });
    return { run: toRun(await readRun(caller.engine, runId)) };
  },
  'command.execute': async ({ requestId, sessionId, name, args, leases }, caller) => {
    const authorization = await leaseAuthorization(caller, leases);
    // As for an input, the requestId is the input's id: the engine answers a command sent again with what it did the first time.
    return toCommandAnswer(caller.engine, await productExecution(caller, 'invocations.executeCommand', defined({ sessionId, authorization }),
      async ({ runtime }) => {
        await admittedSide(runtime, sessionId);
        return runtime.invocations.executeCommand(defined({ sessionId, inputId: requestId, name, args }));
      }));
  },
  // As for a command, the requestId is the input's id: a review sent again is answered with the Run it started.
  'review.start': async ({ requestId, sessionId, args, leases }, caller) => {
    const authorization = await leaseAuthorization(caller, leases);
    return toCommandAnswer(caller.engine, await productExecution(caller, 'invocations.startReview', defined({ sessionId, authorization }),
      async ({ runtime }) => {
        await admittedSide(runtime, sessionId);
        return runtime.invocations.startReview(defined({ sessionId, inputId: requestId, args }));
      }));
  },
  'agent.reviewLean': async ({ requestId, sessionId, leases }, caller) => {
    const authorization = await leaseAuthorization(caller, leases);
    return toCommandAnswer(caller.engine, await productExecution(caller, 'invocations.startAgentsLean', defined({ sessionId, authorization }),
      async ({ runtime }) => {
        await admittedSide(runtime, sessionId);
        return runtime.invocations.startAgentsLean({ sessionId, inputId: requestId });
      }));
  },
  'run.pause': async ({ requestId, runId, reason }, caller) => {
    const status = await caller.engine('run.abort', ({ runtime }) => {
      if (!runtime.runs.pause) throw engineFailure('method_not_found', 'Run pause is unavailable.');
      return runtime.runs.pause(defined({ runId, requestId: `${caller.subject}:${requestId}`, reason }));
    });
    return { run: toRun(status) };
  },
  'run.resume': async ({ requestId, runId, note, attachments, localAttachments, leases }, caller) => {
    const read = (): Promise<RuntimeRunStatus> => readRun(caller.engine, runId);
    const status = await read();
    const uploaded = attachments === undefined
      ? []
      : await Promise.all(attachments.map(attachment => uploadedImage(requireBlobs(caller), status.sessionId, attachment)));
    const inputArtifacts = [...localAttachments ?? [], ...uploaded];
    const chosen = await caller.engine('session.settings.get', async ({ runtime }) => {
      await admittedSide(runtime, status.sessionId);
      return runtime.sessions.getSettings(status.sessionId);
    });
    const params = defined({
      runId,
      requestId: `${caller.subject}:${requestId}`,
      note,
      inputArtifacts: inputArtifacts.length > 0 ? inputArtifacts : undefined,
      options: defined({ provider: chosen.provider, model: chosen.model, reasoningMode: chosen.reasoningMode }),
      authorization: await leaseAuthorization(caller, leases),
    });
    await productExecution(caller, 'run.recover', params, (host, connection) => resumeRun(host, connection, params));
    return { run: toRun(await read()) };
  },
  'run.recover': async ({ runId, leases }, caller) => {
    const read = (): Promise<RuntimeRunStatus> => readRun(caller.engine, runId);
    const status = await read();
    if (waitsToGoOn(status)) {
      // A Run that stopped for want of room goes on with what the Session runs on now.
      const chosen = await caller.engine('session.settings.get', async ({ runtime }) => {
        await admittedSide(runtime, status.sessionId);
        return runtime.sessions.getSettings(status.sessionId);
      });
      try {
        const params = defined({
          runId, options: defined({ provider: chosen.provider, model: chosen.model, reasoningMode: chosen.reasoningMode }),
          authorization: await leaseAuthorization(caller, leases),
        });
        await productExecution(caller, 'run.recover', params, (host, connection) => recoverRun(host, connection, params));
      } catch (error: unknown) {
        // Refused because another client of the same person continued it first: that is what was asked for.
        const overtaken = error instanceof HostProtocolError && error.kodaxCode === 'conflict' && !waitsToGoOn(await read());
        if (!overtaken) throw error;
      }
    }
    return { run: toRun(await read()) };
  },
  'session.cancel': async ({ requestId, sessionId, ifRunId }, { engine, subject }) => {
    await engine('session.cancel', async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.cancel({ sessionId, expectedRunId: ifRunId, requestId: `${subject}:${requestId}` });
    });
    return {};
  },
  // Admitted as a Stop is: same plane, same callers.
  'session.background.stop': async ({ sessionId, shellId }, { engine }) => engine('session.cancel', async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    return runtime.sessions.stopBackground(defined({ sessionId, shellId }));
  }),
  // A schedule starts turns of the Session later, so it is admitted as an input is, and those turns act for its creator.
  'schedule.create': async ({ sessionId, prompt, cron, delaySeconds }, { engine }) => ({
    schedule: await engine('input.submit', async ({ runtime }, { principalId, subject }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.schedules.create(defined({
        sessionId, prompt, cron, delaySeconds, requester: defined({ principalId, subject }),
      }));
    }),
  }),
  'schedule.list': async ({ sessionId }, { engine }) => ({
    items: await engine('input.read', async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.schedules.list(sessionId);
    }),
  }),
  'schedule.delete': async ({ sessionId, scheduleId }, { engine }) => engine('session.cancel', async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    return runtime.sessions.schedules.delete({ sessionId, scheduleId });
  }),

  'interaction.list': async ({ sessionId }, caller) => {
    const workspaceRoot = await caller.workspace?.root();
    const items = await caller.engine('interaction.list', async ({ runtime }) => {
      if (sessionId !== undefined) await admitted(runtime, sessionId);
      return runtime.interactions.list(defined({ sessionId }));
    });
    return { items: items.map(interaction => toInteraction(interaction, workspaceRoot)) };
  },
  'interaction.respond': async ({ requestId, interactionId, response, leases }, caller) => {
    const { engine, actor } = caller;
    if (response.kind === 'handoff' || response.kind === 'dismiss') {
      const asked = await engine('interaction.list', async ({ runtime }) =>
        (await runtime.interactions.list()).find(item => item.requestId === interactionId));
      if (asked?.kind === 'handoff') {
        const uploaded = response.kind === 'handoff' && response.attachments !== undefined
          ? await Promise.all(response.attachments.map(attachment => uploadedImage(requireBlobs(caller), asked.sessionId, attachment)))
          : [];
        const inputArtifacts = response.kind === 'handoff'
          ? [...response.localAttachments ?? [], ...uploaded]
          : [];
        const answer = (response.kind === 'dismiss'
          ? defined({ kind: 'cancel' as const, reason: response.reason })
          : defined({
              kind: 'handoff' as const,
              status: response.status,
              note: response.note,
              inputArtifacts: inputArtifacts.length > 0 ? inputArtifacts : undefined,
            })) as ClientInteractionResponse;
        const chosen = await engine('session.settings.get', async ({ runtime }) => {
          await admittedSide(runtime, asked.sessionId);
          return runtime.sessions.getSettings(asked.sessionId);
        });
        const params = defined({
          runId: asked.runId,
          options: defined({ provider: chosen.provider, model: chosen.model, reasoningMode: chosen.reasoningMode }),
          authorization: await leaseAuthorization(caller, leases),
        });
        const { status } = await productExecution(caller, 'run.recover', params, ({ runtime }) =>
          respond(runtime, actor, interactionId, answer, requestId));
        return { status };
      }
    }
    const answer = (response.kind === 'dismiss' ? { ...response, kind: 'cancel' } : response) as ClientInteractionResponse;
    const { status } = await engine('interaction.respond', ({ runtime }) => respond(runtime, actor, interactionId, answer, requestId));
    return { status };
  },
  'permission.grant.list': async (_params, { engine }) => {
    const { revision, value } = await engine('permission.grants.list', ({ runtime }) => runtime.permissions.listGrants());
    return {
      revision: String(revision),
      items: value.map(grant => ({
        id: grant.id,
        sessionId: grant.scope.sessionId,
        toolName: grant.scope.toolName,
        label: grant.label,
        persistence: grant.persistence,
        createdAt: utcMilliseconds(grant.createdAt),
      })),
    };
  },
  'permission.grant.revoke': async ({ grantId, ifRevision }, { engine }) => {
    await engine('permission.grants.revoke', ({ runtime }) => runtime.permissions.revokeGrant(
      grantId, ifRevision === undefined ? undefined : revisionNumber(ifRevision),
    ));
    return {};
  },
  'host.get': async (_params, { engine }) => {
    const [identity, status, integrations] = await Promise.all([
      engine('runtime.identity', ({ runtime }) => runtime.identity),
      engine('daemon.status', async host => await (host.status ? host.status() : host.runtime.status.snapshot()) as RuntimeStatusSnapshot),
      engine('daemon.integrations.get', ({ management }) => management?.integrations()),
    ]);
    const unfinished = status.runs.filter(run => runOutcome(run) === undefined);
    const queued = unfinished.filter(run => run.phase === 'queued').length;
    return {
      host: { ...identity, id: identity.runtimeId, startedAt: utcMilliseconds(identity.startedAt) },
      counts: {
        sessions: status.sessions.length,
        runs: status.runs.length,
        activeRuns: unfinished.length - queued,
        queuedRuns: queued,
        workflows: status.workflows.length,
      },
      integrations: integrations && {
        state: integrations.state,
        domains: integrations.domains.map(({ lastReloadAt, diagnostic, ...domain }) => ({
          ...domain,
          lastReloadAt: utcMilliseconds(lastReloadAt),
          diagnostic: diagnostic && { code: diagnostic.code, message: diagnostic.message, at: utcMilliseconds(diagnostic.time) },
        })),
      },
    };
  },
  'host.preflight': async (_params, { engine }) => {
    const { owner, preflight } = await engine('daemon.management.get', ({ management }) => managed(management).inspect());
    return {
      canStop: preflight.canStop,
      // The engine names active child Agent turns twice; the older name is left out.
      blockers: preflight.blockers.filter(blocker => blocker !== 'active_agent_tasks'),
      clients: (preflight.clients ?? []).map(({ name, title, version, clientType, connectedAt }) => ({
        name, title, version, type: clientType, connectedAt: utcMilliseconds(connectedAt),
      })),
      activeRunIds: preflight.activeRuns.map(run => run.runId),
      queuedRunIds: preflight.queuedRuns.map(run => run.runId),
      activeWorkflowIds: preflight.activeWorkflows.map(workflow => workflow.runId),
      activeAgentTurns: preflight.activeAgentTurns,
      pendingInteractions: preflight.pendingPermissions.length + preflight.pendingUserInputs.length,
      pendingBackgroundWork: preflight.pendingBackgroundWork,
      owner: { pid: owner.pid, createdAt: utcMilliseconds(owner.createdAt), processStartIdentity: owner.processStartIdentity },
    };
  },
  'host.stop': async (_params, { engine }) => {
    await engine('daemon.stop', host => stopHost(host));
    return {};
  },
  'host.logs': async (_params, { engine }) => {
    const { logFile, entries } = await engine('daemon.logs', async ({ logs }) => (logs ? await logs() : { entries: [] }) as {
      readonly logFile?: string; readonly entries: readonly RuntimeDaemonLogEntry[];
    });
    return { logFile, entries: entries.map(({ time, ...entry }) => ({ ...entry, at: utcMilliseconds(time) })) };
  },
  'client.exit.request': async ({ requestId, shutdownHost }, { engine }) => ({
    exit: toClientExit(await engine('client.exit.request', (host, { principalId }) => (
      exits(host).request(principalId, defined({ requestId, shutdownHost }))
    ))),
  }),
  'client.exit.get': async ({ exitId }, { engine }) => {
    const receipt = await engine('client.exit.read', (host, { principalId }) => exits(host).read(principalId, exitId));
    if (receipt === null) {
      throw new HostProtocolError('not_found', 'This client asked for no such exit.', { reason: 'exit_not_found' });
    }
    return { exit: toClientExit(receipt) };
  },
  'client.exit.list': async (_params, { engine }) => ({
    items: (await engine('client.exit.pending', (host, { principalId }) => exits(host).pending(principalId))).map(toClientExit),
  }),
  'session.diagnostics': async ({ sessionId, runId }, { engine }) => ({
    diagnostics: await engine('session.diagnostics', async ({ runtime }) => {
      await admittedSide(runtime, sessionId);
      return runtime.sessions.diagnostics(defined({ sessionId, runId }));
    }),
  }),
  'repo.intelligence.inspect': async ({ sessionId }, { engine }) => engine('repo.intelligence.inspect', async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    if (!runtime.catalog.inspectRepoIntelligence) throw engineFailure('method_not_found', 'Host repository diagnostics are unavailable.');
    return runtime.catalog.inspectRepoIntelligence(sessionId);
  }),
  'repo.intelligence.prewarm': async ({ sessionId }, { engine }) => engine('repo.intelligence.prewarm', async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    if (!runtime.catalog.prewarmRepoIntelligence) throw engineFailure('method_not_found', 'Host repository prewarm is unavailable.');
    return runtime.catalog.prewarmRepoIntelligence(sessionId);
  }),

  'config.get': async (_params, caller) => {
    const [config, effective] = await Promise.all([
      caller.engine('config.read', ({ runtime }) => runtime.config.read()),
      caller.engine('config.effective', ({ runtime }) => runtime.config.readEffective()),
    ]);
    return {
      ...savedFor(caller, toSavedConfig(config)),
      effective: {
        persisted: effective.persistedConfig.state,
        entries: effective.entries,
        credentials: effective.credentials,
        application: effective.application,
      },
    };
  },
  // Setting the same fields again changes nothing more, so a repeated update is safe without remembering it.
  'config.update': async ({ patch, ifRevision }, caller) => savedFor(caller, toSavedConfig(await caller.engine('config.patch',
    ({ runtime }) => runtime.config.patch(patch, ifRevision === undefined ? undefined : { expectedRevision: ifRevision })))),
  'config.reload': async (_params, caller) =>
    savedFor(caller, toSavedConfig((await caller.engine('config.reload', ({ runtime }) => runtime.config.reload())).config)),
  'provider.custom.list': async (_params, { engine }) => ({ items: await engine('provider.custom.list', ({ runtime }) => runtime.catalog.customProviders()) }),
  'provider.custom.upsert': async ({ provider }, { engine }) => ({
    provider: await engine('provider.custom.upsert', ({ runtime }) => runtime.catalog.upsertCustomProvider(
      // The engine checks the fields, as it does for any caller.
      provider as unknown as Parameters<KodaXRuntime['catalog']['upsertCustomProvider']>[0])),
  }),
  'provider.custom.remove': async ({ name }, { engine }) => {
    await engine('provider.custom.remove', ({ runtime }) => runtime.catalog.deleteCustomProvider(name));
    return {};
  },
  'provider.reasoning.probe': async ({ provider, model, efforts, leases }, caller) => {
    const credential = await credentialBinding(caller, leases);
    return { items: await caller.engine('provider.reasoning.probe', ({ runtime }, { reverseBridge }) =>
      probeReasoningEfforts(runtime, reverseBridge, defined({ provider, model, efforts, credential }))) };
  },
  'provider.verify': async ({ provider, draft, model, apiKey, leases }, caller) => {
    const credential = await credentialBinding(caller, leases);
    return caller.engine('provider.reasoning.probe', (_host, { reverseBridge }) =>
      verifyProvider(reverseBridge, defined({ provider, draft, model, apiKey, credential, signal: caller.signal })));
  },
  'provider.key.get': async ({ provider }, caller) => keptProviderKeys(caller).get(provider),
  'provider.key.set': async ({ provider, key, ifRevision }, caller) => keptProviderKeys(caller).set(provider, key, ifRevision),
  'provider.key.remove': async ({ provider, ifRevision }, caller) => keptProviderKeys(caller).remove(provider, ifRevision),
  'provider.reasoning.forget': async ({ provider, model }, { engine }) => {
    await engine('provider.capabilities.forget', ({ runtime }) => runtime.catalog.forgetCapabilities({ provider, model }));
    return {};
  },

  'mcp.server.list': async (_params, caller) => ({
    items: (await caller.engine('mcp.server.status', ({ runtime }) => runtime.mcp.status())).map(status => toMcpServer(status, caller)),
  }),
  'mcp.server.get': async ({ name }, caller) => {
    const config = await caller.engine('mcp.server.get', ({ runtime }) => runtime.mcp.getServer(name));
    if (config === undefined || config === null) {
      throw new HostProtocolError('not_found', 'The Host has no MCP server of that name.', { reason: 'mcp_server_not_found' });
    }
    return { config: mcpConfigFor(caller, { ...config }) };
  },
  'mcp.server.validate': async ({ name, config }, { engine }) => engine('mcp.server.validate', ({ runtime }) => runtime.mcp.validateServer(name, config)),
  'mcp.server.upsert': async ({ name, config }, caller) => {
    // The engine checks the fields, as it does for any caller.
    const saved = await caller.engine('mcp.server.upsert',
      ({ runtime }) => runtime.mcp.upsertServer(name, config as Parameters<KodaXRuntime['mcp']['upsertServer']>[1]));
    return { config: mcpConfigFor(caller, { ...saved }) };
  },
  'mcp.server.remove': async ({ name }, { engine }) => {
    await engine('mcp.server.remove', ({ runtime }) => runtime.mcp.deleteServer(name));
    return {};
  },
  'mcp.server.reload': async (_params, caller) => ({
    items: (await caller.engine('mcp.server.reload', ({ runtime }) => runtime.mcp.reloadServers())).servers.map(status => toMcpServer(status, caller)),
  }),
  'mcp.tool.list': async ({ server }, { engine }) => ({ items: await mcpServerTools(engine, server, false) }),
  'mcp.tool.refresh': async ({ server }, { engine }) => ({ items: await mcpServerTools(engine, server, true) }),

  'extension.list': async (_params, { engine }) => toExtensions(await engine('extension.list', ({ runtime }) => runtime.catalog.extensions())),
  // The reload answers with diagnostics only, so the list is read after it.
  'extension.reload': async (_params, { engine }) => {
    await engine('extension.reload', ({ runtime }) => runtime.catalog.reloadExtensions());
    return toExtensions(await engine('extension.list', ({ runtime }) => runtime.catalog.extensions()));
  },
  'agent.registration.list': async (_params, { engine }) => ({
    items: await engine('agentRegistrations.list', host => agentRegistrationAdmin(host).list()),
  }),
  'agent.registration.upsert': async ({ registration, ifRevision, ifOwner }, { engine }) => ({
    registration: await engine('agentRegistrations.upsert', host => agentRegistrationAdmin(host).upsert(
      // The engine checks the fields, as it does for any caller.
      registration as unknown as Parameters<KodaXRuntime['admin']['agentRegistrations']['upsert']>[0],
      { expectedConfigurationRevision: ifRevision, expectedManagementOwner: ifOwner },
    )),
  }),
  'agent.registration.setEnabled': async ({ agentId, enabled, claimOwner, ifRevision, ifOwner }, { engine }) => {
    const registration = await engine('agentRegistrations.setEnabled', host => agentRegistrationAdmin(host).setEnabled(agentId, enabled, {
      expectedConfigurationRevision: ifRevision, expectedManagementOwner: ifOwner, ...(claimOwner !== undefined ? { claimOwner } : {}),
    }));
    if (registration !== undefined) return { registration };
    // The engine answers nothing both when the Agent is gone and when a condition failed; only the second is a conflict.
    if (await registeredAgent(engine, agentId)) throw registrationConflict();
    throw new HostProtocolError('not_found', 'The Host has no external Agent of that id.', { reason: 'agent_not_found' });
  },
  'agent.registration.remove': async ({ agentId, ifRevision, ifOwner }, { engine }) => {
    const removed = await engine('agentRegistrations.remove', host => agentRegistrationAdmin(host).remove(agentId, {
      expectedConfigurationRevision: ifRevision, expectedManagementOwner: ifOwner,
    }));
    // The engine answers `false` both when the Agent is gone and when a condition failed; only the second is a refusal.
    if (!removed && (ifRevision !== undefined || ifOwner !== undefined) && await registeredAgent(engine, agentId)) {
      throw registrationConflict();
    }
    return {};
  },

  'memory.list': async ({ project, projectRoot }, caller) => listNotes(await notesOf(caller, project, projectRoot)),
  'memory.get': async ({ project, projectRoot, scope, id }, caller) => (
    getNote(await notesOf(caller, project, projectRoot), scope, id)
  ),
  'memory.create': async ({ project, projectRoot, scope, id, type, description, body, why, check }, caller) => caller.engine('memory.create', async () =>
    createNote(await notesOf(caller, project, projectRoot), scope, id, { type, description, body, why, check })
  ),
  // Whoever edits a note through a client is the person, so the note becomes theirs.
  'memory.update': async ({ project, projectRoot, scope, id, ifRevision, type, description, body, why, check }, caller) => caller.engine('memory.update', async () =>
    updateNote(await notesOf(caller, project, projectRoot), scope, id, { type, description, body, why, check, source: 'user' }, ifRevision)
  ),
  'memory.approve': async ({ project, projectRoot, scope, id, ifRevision }, caller) => caller.engine('memory.approve', async () =>
    updateNote(await notesOf(caller, project, projectRoot), scope, id, { status: 'active', source: 'user' }, ifRevision)
  ),
  'memory.forget': async ({ project, projectRoot, scope, id, ifRevision }, caller) => caller.engine('memory.forget', async () =>
    forgetNote(await notesOf(caller, project, projectRoot), scope, id, ifRevision)
  ),
};

function toExtensions({ active, extensions, diagnostics }: RuntimeExtensionListResult): Readonly<Record<string, unknown>> {
  return { active, extensions, failures: diagnostics?.failures ?? [] };
}

function toMcpServer(
  { serverId, resolvedTransport, dirty, config, ...status }: McpServerStatus, caller: HostCaller,
): Readonly<Record<string, unknown>> {
  return { ...status, config: mcpConfigFor(caller, config as unknown as Readonly<Record<string, unknown>>), name: serverId,
    transport: resolvedTransport, stale: dirty };
}

/** A person at a network client sees which env and header names a server sets; the values may be the platform's secrets. */
function mcpConfigFor(caller: HostCaller, config: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return caller.local ? config : redactUserMcpConfig(config);
}

/** Reads each server on its own, so one that cannot be reached does not hide the tools of the rest. */
async function mcpServerTools(engine: HostCaller['engine'], server: string | undefined, forceRefresh: boolean): Promise<readonly unknown[]> {
  const names = Object.keys(await engine('mcp.server.list', ({ runtime }) => runtime.mcp.listServers()));
  if (server !== undefined && !names.includes(server)) {
    throw new HostProtocolError('not_found', 'The Host has no MCP server of that name.', { reason: 'mcp_server_not_found' });
  }
  return Promise.all((server === undefined ? names : [server]).map(async (name) => {
    try {
      const [list] = await engine('mcp.tool.list', ({ runtime }) => runtime.mcp.listTools({ server: name, forceRefresh }));
      return defined({ server: name, tools: list?.tools ?? [], cachedAt: list?.cachedAt });
    } catch (error) {
      if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'internal') throw error;
      return { server: name, error: error.message };
    }
  }));
}

/** The saved configuration a client reads, with the revision it may name in `ifRevision`. */
function toSavedConfig(config: unknown): { readonly config: unknown; readonly revision: string } {
  return { config, revision: runtimeConfigRevision(config) };
}

/**
 * The legacy `mcpServers` of config.json, hidden from a network person as
 * `mcp.server.get` hides them. The revision stays the one of what the Host
 * keeps, so `ifRevision` still matches.
 */
function savedFor(caller: HostCaller, saved: ReturnType<typeof toSavedConfig>): ReturnType<typeof toSavedConfig> {
  const { config } = saved;
  if (caller.local || config === null || typeof config !== 'object') return saved;
  const servers = (config as { readonly mcpServers?: unknown }).mcpServers;
  if (servers === null || typeof servers !== 'object') return saved;
  return { ...saved, config: { ...config, mcpServers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name,
    server !== null && typeof server === 'object' ? redactUserMcpConfig(server as Record<string, unknown>) : server])) } };
}

/** A command's answer as v2 names it: the Run it started, or what the Host did itself. */
async function toCommandAnswer(engine: HostCaller['engine'], answer: ClientCommandResult): Promise<Readonly<Record<string, unknown>>> {
  if (answer.kind === 'completed') return defined({ success: answer.success, message: answer.message });
  return defined({ run: toRun(await readRun(engine, answer.runId)), message: answer.message });
}

/**
 * Starts Product work as this client through the engine, as a v1 client's
 * request would: refused once the client asked to exit, with the leases it
 * names or its Session binds checked, and the effect run in that execution.
 */
function productExecution<T>(
  caller: HostCaller, method: string, params: Readonly<Record<string, unknown>>,
  effect: (host: HostEngine, connection: RuntimeDaemonConnectionState) => Promise<T>,
): Promise<T> {
  return caller.engine(method, (host, connection) => runProductExecution(host, connection, method, params, () => effect(host, connection)));
}

function readRun(engine: HostCaller['engine'], runId: string): Promise<RuntimeRunStatus> {
  return engine('run.get', ({ runtime }) => runtime.runs.get(runId));
}

/** Waits for a Run to end. A Run this connection started ends as the Host told it, which a Run of a side chat needs. */
async function awaitRun(runtime: KodaXRuntime, runResults: RuntimeDaemonRunResultStore, runId: string): Promise<RuntimeRunResult> {
  const result = runResults.get(runId);
  if (result === undefined) return runtime.runs.await(runId);
  const settled = await result;
  // How a side chat's Run ended is only for whoever opened the chat.
  if (isSideId(settled.sessionId)) await runtime.sessions.load(settled.sessionId);
  return settled;
}

/**
 * Answers an interaction. An answered approval is a security event: who
 * decided, on which tool, and how. A question decides nothing, so it is not looked up.
 */
async function respond(
  runtime: KodaXRuntime, actor: HostSecurityActor, interactionId: string, response: ClientInteractionResponse, answerId: string,
): Promise<ClientInteractionResult> {
  const asked = response.kind.startsWith('question') ? undefined
    : (await runtime.interactions.list()).find(item => item.requestId === interactionId);
  try {
    const result = await runtime.interactions.respond(interactionId, response, answerId);
    if (result.accepted && asked?.kind === 'permission') {
      reportHostSecurityEvent({
        event: 'permission_decided', actor, sessionId: asked.sessionId, runId: asked.runId, tool: asked.options.toolName,
        // Cancelling or skipping an approval refuses the operation.
        decision: response.kind === 'permission' ? response.decision.type : 'reject',
      });
    }
    return result;
  } catch (error: unknown) {
    // The engine names a malformed or mismatched answer by its own code; to a client it is a bad param.
    const code = (error as { readonly code?: unknown } | null)?.code;
    if (code === 'invalid_input') throw engineFailure('invalid_params', error instanceof Error ? error.message : String(error));
    throw error;
  }
}

/** A Host without daemon management watches no integrations, so it has none to report. */
/** The launcher's management of the Host; a Host nothing manages has none to give. */
function managed(management: HostEngine['management']): NonNullable<HostEngine['management']> {
  if (!management) throw engineFailure('client_upgrade_required', 'Runtime daemon management is unavailable.');
  return management;
}

/** The exits clients ask of the Host; a Host nothing manages keeps none. */
function exits({ clientLifecycle }: HostEngine): NonNullable<HostEngine['clientLifecycle']> {
  if (!clientLifecycle) throw engineFailure('client_upgrade_required', 'Client exit control is unavailable.');
  return clientLifecycle;
}

/**
 * A client's exit as v2 names it. The Host process the receipt names stays
 * out: once that process is gone, the SDK reads the receipt from the Host's
 * files, not over the protocol.
 */
function toClientExit(
  { requestId, requestedAt, updatedAt, recovery, host: { owner: _owner, ...host }, ...receipt }: ClientExitReceipt,
): Readonly<Record<string, unknown>> {
  return {
    ...receipt,
    id: requestId,
    requestedAt: utcMilliseconds(requestedAt),
    updatedAt: utcMilliseconds(updatedAt),
    host,
    recovery: recovery && { ...recovery, checkedAt: utcMilliseconds(recovery.checkedAt) },
  };
}

type VersionedSettings = RuntimeVersionedValue<RuntimeSessionSettings> & { readonly workModeLocked?: boolean };

/**
 * How v1 is told which item names a turn. An id says where its item was shown:
 * a history page puts the revision it was read at in the id, and a view puts
 * the identity of the input or of the answer there. v1 checks either against
 * what it saved, so a made-up id names nothing.
 */
async function itemTurnSelector(sessionId: string, itemId: string): Promise<ClientHistoryTurnSelector> {
  const { parseHistoryEntryItemId } = await import('../client-history.js');
  const paged = parseHistoryEntryItemId(sessionId, itemId, 'history') ?? parseHistoryEntryItemId(sessionId, itemId, 'transcript');
  if (paged !== undefined) return { kind: 'item', itemId, source: 'history', revision: paged.revision };
  const input = `${sessionId}:input:`;
  if (itemId.startsWith(input)) return { kind: 'item', itemId, source: 'view', inputId: itemId.slice(input.length) };
  const output = `${sessionId}:output:`;
  const outputId = itemId.startsWith(output) ? itemId.slice(output.length).split(':', 1)[0] : undefined;
  return { kind: 'item', itemId, source: 'view', ...(outputId ? { outputId } : {}) };
}

/** A turn as v1 names it, packed into the one string a v2 client hands back. */
function turnRef({ historyBoundary, startBoundary, expectedHead }: ClientHistoryTurnTarget): string {
  return Buffer.from(JSON.stringify([
    historyBoundary.sourceRevision, startBoundary.entryId, historyBoundary.entryId, expectedHead,
  ])).toString('base64url');
}

function turnTarget(sessionId: string, ref: string): ClientHistoryTurnTarget {
  let packed: unknown;
  try {
    packed = JSON.parse(Buffer.from(ref, 'base64url').toString('utf8'));
  } catch {
    packed = undefined;
  }
  const [sourceRevision, startEntryId, entryId, expectedHead] = Array.isArray(packed) ? packed as readonly unknown[] : [];
  if (typeof sourceRevision !== 'string' || typeof startEntryId !== 'string' || typeof entryId !== 'string'
    || (expectedHead !== null && typeof expectedHead !== 'string')) {
    throw new HostProtocolError('invalid_params', 'This is not a turn that history.resolveTurn named.', {
      reason: 'turn_ref_invalid',
    });
  }
  return {
    sessionId,
    historyBoundary: { kind: 'turn_end', entryId, sourceRevision },
    startBoundary: { entryId: startEntryId, sourceRevision },
    expectedHead,
  };
}

function turnGone(): HostProtocolError {
  return new HostProtocolError('resync_required', 'The conversation changed since this turn was named. Name the turn again.', {
    reason: 'turn_gone',
  });
}

/** A provider request as v2 names it. `requestId` is kept for the intent of a command, so the request's own id is `id`. */
function toRequestStats(
  { requestId, logicalRequestId, previousRequestId, startedAt, endedAt, usage, partialUsage, ...request }: ClientProviderRequestFact,
): Readonly<Record<string, unknown>> {
  return {
    ...request,
    id: requestId,
    logicalId: logicalRequestId,
    previousId: previousRequestId,
    startedAt: utcMilliseconds(startedAt),
    endedAt: utcMilliseconds(endedAt),
    usage: toUsageStats(usage),
    partialUsage: toUsageStats(partialUsage),
  };
}

/** Token counts under the names a Session view gives them. */
function toUsageStats(usage: ClientProviderRequestFact['usage']): Readonly<Record<string, unknown>> | undefined {
  if (usage === undefined) return undefined;
  const { cachedReadTokens, cachedWriteTokens, ...counted } = usage;
  return { ...counted, cacheReadTokens: cachedReadTokens, cacheWriteTokens: cachedWriteTokens };
}

function toActor({ createdAt, updatedAt, ...actor }: AgentActor): Readonly<Record<string, unknown>> {
  return { ...actor, createdAt: utcMilliseconds(createdAt), updatedAt: utcMilliseconds(updatedAt) };
}

function toProgress({ createdAt, ...progress }: AgentProgressItem): Readonly<Record<string, unknown>> {
  return { ...progress, createdAt: utcMilliseconds(createdAt) };
}

/** The executor's checkpoint stays on the Host; the result schema leaves it out. */
/** `requestId` names a client's intent and is not sent back. */
function toTurn({ createdAt, startedAt, completedAt, progress, requestId: _request, ...turn }: AgentTurn): Readonly<Record<string, unknown>> {
  return {
    ...turn,
    createdAt: utcMilliseconds(createdAt),
    startedAt: utcMilliseconds(startedAt),
    completedAt: utcMilliseconds(completedAt),
    progress: progress?.map(toProgress),
  };
}

function toExternalAgent({ descriptor, dispatchability }: DispatchableAgentListing): Readonly<Record<string, unknown>> {
  return {
    id: descriptor.agentId,
    name: descriptor.displayName,
    description: descriptor.description,
    protocol: descriptor.protocol,
    configurationRevision: descriptor.configurationRevision,
    control: externalAgentControl(descriptor.capabilities),
    effects: descriptor.effects,
    dispatch: { status: dispatchability.status, reasons: dispatchability.reasons, retryAfterMs: dispatchability.retryAfterMs },
  };
}

type ExternalSpawnParams = HostParams<'actor.spawn'> & { readonly agent: NonNullable<HostParams<'actor.spawn'>['agent']> };

/**
 * Starts a child on an external Agent, checked the way `startTask` checks it.
 * The turn pins the revision the check saw, so a change the owner makes
 * before the task starts fails the task instead of running the new setup.
 */
async function spawnExternalActor(
  { requestId, sessionId, taskName, objective, forkTurns, capabilities, leases, agent }: ExternalSpawnParams,
  caller: HostCaller,
): Promise<{ readonly actorPath: string; readonly turnId: string }> {
  if (forkTurns !== undefined || capabilities !== undefined || leases !== undefined) {
    throw new HostProtocolError('invalid_params',
      'An external Agent takes the objective alone and runs on its own credentials; send no forkTurns, capabilities or leases with agent.',
      { reason: 'agent_params' });
  }
  const { engine } = caller;
  const readOnly = agent.readOnly ?? true;
  const request = `${caller.subject}:${requestId}`;
  const checked = await engine('agents.preflight', async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    return runtime.agents.preflight(defined({
      agentId: agent.id, query: { readOnly, ...sessionAgentContext(runtime, sessionId) }, expectedConfigurationRevision: agent.ifRevision,
    }) as Parameters<KodaXRuntime['agents']['preflight']>[0]);
  });
  const descriptor = checked.descriptor?.origin === 'external' ? checked.descriptor : undefined;
  if (descriptor === undefined || !checked.ok) {
    // A repeat of a spawn that started may now find the Agent busy or changed; it gets the child it started.
    const repeated = await repeatedSpawn(engine, sessionId, taskName, request);
    if (repeated !== undefined) return repeated;
    throw externalAgentRefusal(agent, descriptor, checked);
  }
  const { actorPath, turnId } = await startActor(caller, {
    sessionId,
    requestId: request,
    input: {
      kind: 'external',
      taskName,
      objective,
      capabilities: { filesystem: 'read', canAskUser: false, control: externalAgentControl(descriptor.capabilities) },
      metadata: {
        agentId: descriptor.agentId,
        readOnly,
        protocol: descriptor.protocol,
        expectedConfigurationRevision: descriptor.configurationRevision,
      },
    },
  });
  return { actorPath, turnId };
}

/** Starts a child as the client, checked as a Product execution of its Session. */
function startActor(caller: HostCaller, spawn: Readonly<Record<string, unknown>> & { readonly sessionId: string }) {
  return productExecution(caller, 'agents.spawn', spawn, async (host, connection) => {
    await admittedSide(host.runtime, spawn.sessionId);
    return spawnActor(host, connection, { ...spawn });
  });
}

/** Asks the engine about a Session's Agents, refusing a side chat the caller did not open. */
function sessionAgents<T>(
  engine: HostCaller['engine'], method: string, sessionId: string, ask: (agents: KodaXRuntime['agents']) => Promise<T>,
): Promise<T> {
  return engine(method, async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    return ask(runtime.agents);
  });
}

/** Asks the engine about a Session's workflows, refusing a side chat the caller did not open. */
function sessionWorkflows<T>(
  engine: HostCaller['engine'], method: string, sessionId: string, ask: (workflows: KodaXRuntime['workflows']) => Promise<T>,
): Promise<T> {
  return engine(method, async ({ runtime }) => {
    await admittedSide(runtime, sessionId);
    return ask(runtime.workflows);
  });
}

function externalAgentRefusal(
  agent: ExternalSpawnParams['agent'],
  descriptor: DispatchableAgentDescriptor | undefined,
  { dispatchability, reasons }: AgentPreflightResult,
): HostProtocolError {
  if (descriptor === undefined) {
    return new HostProtocolError('not_found', `No external Agent is registered as ${agent.id}.`, { reason: 'agent_not_found' });
  }
  if (agent.ifRevision !== undefined && descriptor.configurationRevision !== agent.ifRevision) {
    return new HostProtocolError('conflict', 'The Agent changed since that revision. Read actor.agents again.', {
      reason: 'revision_mismatch',
    });
  }
  const why = `The Agent cannot take work now: ${reasons.join('; ')}.`;
  // A busy Agent takes work again once one of its tasks ends, so asking again later can succeed.
  if (dispatchability.status === 'busy') {
    return new HostProtocolError('unavailable', why, { reason: 'agent_busy', retryAfterMs: dispatchability.retryAfterMs });
  }
  return dispatchability.retryAfterMs === undefined
    ? new HostProtocolError('invalid_state', why, { reason: 'agent_unavailable' })
    : new HostProtocolError('unavailable', why, { reason: 'agent_unavailable', retryAfterMs: dispatchability.retryAfterMs });
}

/** The child an earlier spawn under this request started, if it did. */
async function repeatedSpawn(
  engine: HostCaller['engine'], sessionId: string, taskName: string, request: string,
): Promise<{ readonly actorPath: string; readonly turnId: string } | undefined> {
  const { rootPath, actors } = await sessionAgents(engine, 'agents.tree', sessionId, agents => agents.tree(sessionId));
  const actorPath = `${rootPath}/${taskName}`;
  if (!actors.some(actor => actor.path === actorPath)) return undefined;
  const first = (await sessionAgents(engine, 'agents.detail', sessionId, agents => agents.detail(sessionId, actorPath))).turns[0];
  return first?.requestId === request ? { actorPath, turnId: first.turnId } : undefined;
}

/** `requestId` names a client's intent and is not sent back. */
function toMessage({ content, createdAt, requestId: _request, ...message }: AgentMailboxMessage): Readonly<Record<string, unknown>> {
  return { ...message, text: content, createdAt: utcMilliseconds(createdAt) };
}

/** A workflow of the Session, read in full. Another Session's workflow is not found, as if it did not exist. */
async function sessionWorkflow(
  engine: HostCaller['engine'], sessionId: string, workflowId: string,
): Promise<Readonly<Record<string, unknown>>> {
  const { summary, process } = await sessionWorkflows(engine, 'workflow.get', sessionId, async (workflows) => {
    const [found] = await workflows.list({ runId: workflowId, sessionId });
    return { summary: found, process: found && await workflows.get(workflowId) };
  });
  if (!summary || !process) {
    throw new HostProtocolError('not_found', 'The Session has no such workflow.', { reason: 'workflow_not_found' });
  }
  const { ownerRunId } = process.hostMetadata ?? {};
  return {
    ...toWorkflow(summary),
    updatedAt: utcMilliseconds(process.updatedAt),
    runId: ownerRunId || undefined,
    runDir: summary.runDir || undefined,
    goal: process.goal,
    source: process.source,
    savedWorkflowName: process.savedWorkflowName,
    resumedFromId: process.resumedFromRunId,
    activePhaseId: process.activePhaseId,
    phaseCount: process.phaseCount,
    items: process.items.map(({ startedAt, endedAt, ...item }) => ({
      ...item, startedAt: utcMilliseconds(startedAt), endedAt: utcMilliseconds(endedAt),
    })),
    counts: process.counts,
    progress: process.progress,
    tokens: process.tokens,
    latestMessage: process.latestMessage,
    result: summary.resultText ?? process.resultSummary,
    artifacts: process.artifacts,
  };
}

/** A pause or resume the engine refused is done all the same when the workflow is already as asked; otherwise it cannot be. */
async function settledAs(
  engine: HostCaller['engine'], sessionId: string, workflowId: string, wanted: 'paused' | 'running',
): Promise<void> {
  const { status, stop } = await sessionWorkflow(engine, sessionId, workflowId);
  if (status === wanted && stop === undefined) return;
  const ended = status !== 'running' && status !== 'paused';
  throw new HostProtocolError('invalid_state', ended ? 'The workflow has ended.' : 'The workflow is stopping.', {
    reason: ended ? 'workflow_ended' : 'workflow_stopping',
  });
}

/** The one source a start names, as v1 takes it. */
function workflowSource(
  name: string | undefined,
  request: string | undefined,
  script: { readonly manifest: Readonly<Record<string, unknown>>; readonly source: string } | undefined,
): Readonly<Record<string, unknown>> {
  const sources = [
    name === undefined ? undefined : { kind: 'name', name },
    request === undefined ? undefined : { kind: 'request', request },
    script === undefined ? undefined : { kind: 'inline', ...script },
  ].filter(source => source !== undefined);
  if (sources.length !== 1) {
    throw new HostProtocolError('invalid_params', 'A start names its workflow one way: by name, by request or by script.', {
      reason: 'workflow_source_required',
    });
  }
  return sources[0]!;
}

/**
 * The newest label record of the entry `selector` names, by its id or by its
 * current label, as the lineage resolves it. Undefined when it has none.
 */
function newestLabelRecord(entries: readonly ClientLineageEntry[], selector: string): ClientLineageEntry | undefined {
  const name = selector.trim();
  const records = entries.filter(entry => entry.type === 'label' && entry.targetId !== undefined);
  const current = new Map<string, string | undefined>();
  for (const record of records) current.set(record.targetId!, record.label);
  const targetId = entries.some(entry => entry.id === name && entry.type !== 'label')
    ? name
    : [...current].find(([, label]) => label === name)?.[0];
  return targetId === undefined ? undefined : records.filter(record => record.targetId === targetId).at(-1);
}

function toTreeEntry({ parentId, timestamp, ...entry }: ClientLineageEntry): Readonly<Record<string, unknown>> {
  return defined({ ...entry, parentId: parentId ?? undefined, createdAt: utcMilliseconds(timestamp) });
}

function toGoalAnswer(state: unknown): Readonly<Record<string, unknown>> {
  if (state === null) return {};
  const { tokenBudget, lastBlockerKind, ...goal } = state as ClientSessionGoal;
  return { goal: defined({ ...goal, tokenBudget: tokenBudget ?? undefined, blocker: lastBlockerKind ?? undefined }) };
}

/**
 * v1 refuses a goal command that would change nothing. A command sent again
 * after it worked finds what it asked for in place, so it is answered with the
 * goal as it stands.
 */
async function holdsAlready(
  answer: Promise<Readonly<Record<string, unknown>>>,
  engine: HostCaller['engine'],
  sessionId: string,
  holds: (goal: ClientSessionGoal | null) => boolean,
): Promise<Readonly<Record<string, unknown>>> {
  try {
    return await answer;
  } catch (error: unknown) {
    if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'conflict') throw error;
    const goal = await readGoal(engine, sessionId);
    if (!holds(goal)) throw error;
    return toGoalAnswer(goal);
  }
}

/** Loads the Session, which refuses one the caller may not reach. */
async function admitted(runtime: KodaXRuntime, sessionId: string): Promise<void> {
  await runtime.sessions.load(sessionId);
}

/**
 * Refuses a side chat the caller did not open. For an engine call that does not
 * admit the Session itself; any other Session it answers for as before.
 */
async function admittedSide(runtime: KodaXRuntime, sessionId: string): Promise<void> {
  if (isSideId(sessionId)) await admitted(runtime, sessionId);
}

function loadSession({ engine, signal }: HostCaller, sessionId: string): Promise<RuntimeSession> {
  return engine('session.load', ({ runtime }) => runtime.sessions.load(sessionId, { signal }));
}

function readLineage(engine: HostCaller['engine'], sessionId: string): Promise<ClientLineageSummary | null> {
  return engine('session.lineage.get', async ({ runtime }) => {
    await admitted(runtime, sessionId);
    return runtime.sessions.readLineage(sessionId);
  });
}

function readGoal(engine: HostCaller['engine'], sessionId: string): Promise<ClientSessionGoal | null> {
  return engine('session.goal.get', async ({ runtime }) => {
    await admitted(runtime, sessionId);
    return runtime.sessions.readGoal(sessionId);
  });
}

/** A change to the Session's goal, made once the Session is known to be reachable. */
function goalChange<T>(
  engine: HostCaller['engine'],
  method: 'session.goal.create' | 'session.goal.update' | 'session.goal.pause' | 'session.goal.resume' | 'session.goal.clear' | 'session.goal.charge',
  sessionId: string,
  change: (sessions: KodaXRuntime['sessions']) => Promise<T>,
): Promise<T> {
  return engine(method, async ({ runtime }) => {
    await admitted(runtime, sessionId);
    return change(runtime.sessions);
  });
}

function readSettings(engine: HostCaller['engine'], sessionId: string): Promise<VersionedSettings> {
  return engine('session.settings.getVersioned', ({ runtime }) => runtime.sessions.getSettingsVersioned(sessionId));
}

/** Observes a Session's view through the engine, as the caller. */
function viewObserver({ engine, signal }: HostCaller): ObserveView {
  return (sessionId, listener) => engine('session.view.observe', async ({ runtime }) => {
    const observation = await runtime.sessions.observeView(sessionId, view => listener.view(view as ItemBoundedSessionView), {
      onStatus: listener.status, bounds: 'item',
    });
    // The client gave the subscription up while the engine answered, so nobody else will close it.
    if (signal.aborted) observation.close();
    return observation;
  });
}

/** A Session's workflows through the engine, as the caller reads them. */
function workflowFeed({ engine }: HostCaller, sessionId: string): SessionWorkflowFeed {
  return {
    list: () => engine('workflow.list', ({ runtime }) => runtime.workflows.list({ sessionId })),
    follow: (changed, failed) => engine('workflow.subscribe', async ({ runtime }) => {
      // Told on a later turn, so whoever follows holds the subscription to close by then.
      const subscription = runtime.workflows.subscribe({ sessionId }, () => changed(), error => queueMicrotask(() => failed(error)));
      try {
        await subscription.ready;
      } catch (error: unknown) {
        subscription.close();
        throw error;
      }
      return subscription;
    }),
  };
}

async function registeredAgent(engine: HostCaller['engine'], agentId: string): Promise<boolean> {
  const listed = await engine('agentRegistrations.list', host => agentRegistrationAdmin(host).list());
  return listed.some(item => item.agentId === agentId);
}

function registrationConflict(): HostProtocolError {
  return new HostProtocolError('conflict', 'The external Agent no longer meets the conditions.', {
    reason: 'external_agent_registration_conflict',
  });
}

function toSettingsState({ revision, value, workModeLocked }: VersionedSettings): Readonly<Record<string, unknown>> {
  // The settings owner attaches the captured defaults to this version on both reads and writes.
  const { provider, model, permissionMode, effort, planModeEffort } = resolveEffectiveRuntimeSessionSettings(undefined, value, true);
  const effective = { provider, model, permissionMode, effort, planModeEffort,
    baseEffort: value.effort ?? capturedSessionDefaults(value)?.effort };
  return { settings: value, effective, revision: String(revision), workModeLocked: workModeLocked === true };
}

/** The v1 revision an `ifRevision` names. One the Host never gave out names no state, so it is stale. */
function revisionNumber(ifRevision: string): number {
  if (/^(0|[1-9][0-9]{0,14})$/.test(ifRevision)) return Number(ifRevision);
  throw new HostProtocolError('conflict', 'ifRevision names no revision the Host gave out.', { reason: 'revision_mismatch' });
}

/** How long `run.wait` waits when the client names no limit. */
const RUN_WAIT_MS = 30_000;

function toInput(accepted: ClientInputAcceptance): Readonly<Record<string, unknown>> {
  return { ...accepted, id: accepted.inputId };
}

/** The Session's own order where it has one; Runs from before it had one fall back to when they started. */
function newestRunFirst(left: RuntimeRunStatus, right: RuntimeRunStatus): number {
  return (right.sessionOrder ?? 0) - (left.sessionOrder ?? 0) || right.startedAt.localeCompare(left.startedAt);
}

const ENDED_RUN_PHASES: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'interrupted']);

/** Whether the Run stopped at a context-capacity boundary it can be continued from and nobody asked it to stop. */
function waitsToGoOn(status: RuntimeRunStatus): boolean {
  return (
    status.phase === 'recovering'
    && status.stop === undefined
    && (status.contextRecovery?.suspensionKind === undefined || status.contextRecovery.suspensionKind === 'context')
  );
}

/** A v1 Run in v2 terms: one outcome instead of a phase, a terminal fact, an error and a failure detail to combine. */
function toRun(status: RuntimeRunStatus): { readonly outcome?: unknown; readonly [field: string]: unknown } {
  return {
    id: status.runId,
    sessionId: status.sessionId,
    phase: status.phase,
    inputId: status.productInput?.inputId,
    provider: status.provider,
    model: status.model,
    startedAt: utcMilliseconds(status.startedAt),
    endedAt: utcMilliseconds(status.endedAt),
    stop: status.stop === undefined ? undefined : {
      requestedAt: utcMilliseconds(status.stop.requestedAt),
      confirmed: status.stop.state === 'confirmed',
    },
    ...settledOrWaiting(status),
  };
}

/** A Run has an outcome once it ended; until then, it may say what it waits for. */
function settledOrWaiting(status: RuntimeRunStatus): Readonly<Record<string, unknown>> {
  const outcome = runOutcome(status);
  if (outcome !== undefined) return { outcome };
  return { waiting: status.stop === undefined ? toRunWaiting(contextWaiting(status.contextRecovery)) : undefined };
}

function runOutcome(status: RuntimeRunStatus): Readonly<Record<string, unknown>> | undefined {
  const { terminal, failureDetail, lifecycleError } = status;
  if (terminal === undefined && !ENDED_RUN_PHASES.has(status.phase)) {
    // The Host lost track of the Run: whether it ended, and what it changed, is not known.
    return status.phase !== 'unknown' ? undefined : {
      status: 'unknown',
      effects: 'unknown',
      code: lifecycleError?.code ?? 'outcome_unknown',
      message: lifecycleError?.message ?? status.error,
    };
  }
  const ended = terminal?.kind ?? status.phase;
  return {
    status: ended,
    // A Run that ended before the Host recorded terminal facts says nothing about its effects.
    effects: terminal?.effectOutcome ?? 'unknown',
    code: terminal?.code ?? ended,
    message: terminal?.message ?? status.error,
    ...answerFacts(status.answer),
    failure: ended !== 'failed' || failureDetail === undefined ? undefined : {
      kind: failureDetail.failureKind,
      stage: failureDetail.stage,
      code: failureDetail.providerErrorCode,
      safeMessage: failureDetail.safeMessage,
      detail: failureDetail.detail,
      skillName: failureDetail.skillName,
      retryAfterMs: failureDetail.retryAfterMs,
      historyRejected: failureDetail.historyRejected,
      providerRequestId: failureDetail.requestId,
      httpStatus: failureDetail.httpStatus,
    },
  };
}

/** What a Run answered and used, in v2 terms. */
function answerFacts(answer: RuntimeRunAnswer | undefined): Readonly<Record<string, unknown>> {
  if (answer === undefined) return {};
  return {
    finalText: answer.finalText,
    finalTextTruncated: answer.finalTextTruncated,
    signal: answer.signal?.toLowerCase(),
    signalReason: answer.signalReason,
    limitReached: answer.limitReached,
    usage: answer.usage,
  };
}

function listedAnswer(answer: RuntimeRunAnswer): RuntimeRunAnswer {
  const { finalText: _text, finalTextTruncated: _truncated, ...rest } = answer;
  return rest;
}

/** A chunk of a blob as `blob.read` answers it, with how many bytes it holds. */
interface BlobChunk {
  readonly data: string;
  readonly length: number;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly sha256: string;
}

function requireBlobs(caller: HostCaller): HostBlobStore {
  if (caller.blobs === undefined) {
    throw new HostProtocolError('invalid_state', 'This Host keeps no blobs.', { reason: 'blobs_unavailable' });
  }
  return caller.blobs;
}

async function readUploadedBlob(blobs: HostBlobStore, sessionId: string, blobId: string, offset: number): Promise<BlobChunk> {
  const { data, ref } = await blobs.read(sessionId, blobId, offset);
  return { data: data.toString('base64'), length: data.length, mediaType: ref.mediaType, byteLength: ref.byteLength, sha256: ref.sha256 };
}

/** Reads an item's attachment the way v1 does, in its 512 KiB chunks. */
async function readAttachment(
  engine: HostCaller['engine'],
  sessionId: string,
  attachment: { readonly itemId: string; readonly index: number },
  offset: number,
): Promise<BlobChunk> {
  const content = await engine('session.view.item', ({ runtime }) => runtime.sessions.readViewItem(sessionId, attachment.itemId, {
    part: 'attachment', attachmentIndex: attachment.index, attachmentOffset: offset,
  }));
  if (content?.image === undefined) throw new HostProtocolError('not_found', 'The Session holds no such blob.', { reason: 'blob_not_found' });
  const { image } = content;
  return {
    data: image.dataBase64, length: Buffer.byteLength(image.dataBase64, 'base64'),
    mediaType: image.mediaType, byteLength: image.totalLength, sha256: image.sha256,
  };
}

/** An uploaded image as v1 takes an input artifact. Only images go to a model as they are. */
async function uploadedImage(
  blobs: HostBlobStore,
  sessionId: string,
  attachment: { readonly blobId: string; readonly name?: string },
): Promise<Readonly<Record<string, unknown>>> {
  const { path, mediaType, ephemeral } = await blobs.file(sessionId, attachment.blobId);
  if (ephemeral) {
    throw new HostProtocolError('invalid_params', 'Ephemeral blobs can only be attached via prompt.ephemeral.', {
      reason: 'ephemeral_blob_mismatch',
    });
  }
  if (!mediaType.startsWith('image/')) {
    throw new HostProtocolError('invalid_params', `The blob ${attachment.blobId} is ${mediaType}; an input takes images only.`, {
      reason: 'attachment_not_image',
    });
  }
  return defined({ kind: 'image', path, mediaType, name: attachment.name });
}

/** Where the next chunk of a blob starts, and which bytes the chunks belong to. */
function readBlobCursor(cursor: string): { readonly offset: number; readonly sha256: string } {
  const match = /^(0|[1-9][0-9]{0,14})\.([a-f0-9]{64})$/.exec(cursor);
  if (match === null) throw new HostProtocolError('invalid_params', 'cursor did not come from blob.read.', { reason: 'invalid_cursor' });
  return { offset: Number(match[1]), sha256: match[2]! };
}

/** Where the next page of an item starts, and which writing of its text the pages belong to. */
function readItemCursor(cursor: string): { readonly offset: number; readonly revision: number } {
  const [offset, revision, ...rest] = cursor.split('.')
    .map(part => (/^(0|[1-9][0-9]{0,14})$/.test(part) ? Number(part) : undefined));
  if (offset === undefined || revision === undefined || rest.length > 0) {
    throw new HostProtocolError('invalid_params', 'cursor did not come from item.read.', { reason: 'invalid_cursor' });
  }
  return { offset, revision };
}

/** The Host directory a client named, by either way of naming one. Undefined when it named none. */
async function namedProject(
  caller: HostCaller,
  project: string | undefined,
  projectRoot: string | undefined,
): Promise<string | undefined> {
  if (project !== undefined && projectRoot !== undefined) {
    throw new HostProtocolError('invalid_params', 'Name the project by project or by projectRoot, not both.', {
      reason: 'project_named_twice',
    });
  }
  if (project === undefined) return projectRoot;
  return requireWorkspace(caller).resolve(project);
}

/**
 * The project whose commands and Skills a catalog shows next to the Host-wide
 * ones: the one named, else where a Session created without a project works.
 * A Host with no workspace leaves the choice to v1.
 */
async function catalogProject(
  caller: HostCaller,
  project: string | undefined,
  projectRoot: string | undefined,
): Promise<string | undefined> {
  return await namedProject(caller, project, projectRoot) ?? await caller.workspace?.resolve('.');
}

async function skillCatalogProjectRoot(
  caller: HostCaller,
  sessionId: string | undefined,
  project: string | undefined,
  projectRoot: string | undefined,
): Promise<string | undefined> {
  if (sessionId && !project && !projectRoot) return undefined;
  return catalogProject(caller, project, projectRoot);
}

/** The notes of the project named, else of the one a Session created without a project works in. */
async function notesOf(caller: HostCaller, project: string | undefined, projectRoot: string | undefined): Promise<HostNoteStores> {
  if (caller.notes === undefined) {
    throw new HostProtocolError('invalid_state', 'This Host keeps no notes.', { reason: 'memory_unavailable' });
  }
  const directory = await catalogProject(caller, project, projectRoot);
  if (directory === undefined) {
    throw new HostProtocolError('invalid_params', 'Name the project whose notes these are.', { reason: 'project_required' });
  }
  return caller.notes(directory);
}

/** Where a new Session works when its creator named no project. Undefined leaves the choice to the Host. */
async function defaultProject(caller: HostCaller): Promise<string | undefined> {
  if (caller.workspace === undefined && caller.local) return undefined;
  return requireWorkspace(caller).resolve('.');
}

function requireWorkspace(caller: HostCaller): HostWorkspace {
  if (caller.workspace !== undefined) return caller.workspace;
  throw new HostProtocolError('forbidden', 'This Host has no workspace for projects.', { reason: 'workspace_not_configured' });
}

/** The credential lease an operation uses, as the engine binds it. Fails when this client holds no such lease. */
async function credentialBinding(
  { engine }: HostCaller,
  leases: { readonly credential?: string } | undefined,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const leaseId = leases?.credential;
  return leaseId === undefined ? undefined : engine('credential.get', (_host, { reverseBridge }) => boundCredential(reverseBridge, leaseId));
}

function boundCredential(bridge: RuntimeDaemonReverseBridge, leaseId: string): Readonly<Record<string, unknown>> {
  const held = heldLease(bridge, leaseId);
  if (held === undefined) throw leaseNotFound();
  return { leaseId, mode: 'scoped', providers: held.providers };
}

/** A Session policy as clients read it: which client instance holds its leases is the Host's to know. */
function toPolicy(policy: RuntimeSession['policy']): Readonly<Record<string, unknown>> {
  if (policy?.leases === undefined) return { ...policy };
  const { holder: _holder, ...leases } = policy.leases;
  return { ...policy, leases };
}

/**
 * The leases a Run uses, as an execution authorization names them. Fails when
 * this client holds one of them not. Looking a tool lease up also sends the
 * calls that waited for the client.
 */
async function leaseAuthorization(
  { engine }: HostCaller,
  leases: { readonly credential?: string; readonly hostTools?: string } | undefined,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const { credential: keyLease, hostTools: toolLease } = leases ?? {};
  if (keyLease === undefined && toolLease === undefined) return undefined;
  return engine('credential.get', (_host, { reverseBridge }) => {
    if (toolLease !== undefined && reverseBridge.getHostTools(toolLease) === undefined) throw leaseNotFound();
    return defined({
      credential: keyLease === undefined ? undefined : boundCredential(reverseBridge, keyLease),
      hostTools: toolLease === undefined ? undefined : { leaseId: toolLease },
    });
  });
}

function registerCredential(
  { requestId, providers, expiresAt }: { readonly requestId: string; readonly providers: readonly string[]; readonly expiresAt?: number },
  bridge: RuntimeDaemonReverseBridge,
): Readonly<Record<string, unknown>> {
  const wanted = { leaseId: requestId, providers, brokerVersion: 2 as const, ...(expiresAt !== undefined ? { expiresAt: new Date(expiresAt).toISOString() } : {}) };
  try {
    return toLease(bridge.registerCredential(wanted));
  } catch (error: unknown) {
    if (!isConflict(error)) throw error;
    // Sent again, the lease the first one registered answers. Another intent under the same id does not.
    const held = heldLease(bridge, requestId);
    if (held === undefined || !sameLease(held, wanted)) throw requestIdReused();
    return toLease(held);
  }
}

async function completeHostTool(
  { callId: invocationId, result, error }: Extract<HostParams<'lease.complete'>, { kind: 'host_tool' }>,
  caller: HostCaller,
  bridge: RuntimeDaemonReverseBridge,
): Promise<boolean> {
  const pending = bridge.peekPendingHostTool(invocationId);
  if (!pending) return false;
  if (!result) return bridge.completeHostTool(defined({ invocationId, error }));
  if (result.haltSerialScope !== undefined) {
    requireHostToolSerialScope(caller.revision);
  }
  if (typeof result.content === 'string') {
    return bridge.completeHostTool({ invocationId, result: { ...result, content: result.content } });
  }

  requireHostToolBlocks(caller.revision);
  if (result.content.filter(block => block.type === 'image').length > MAX_HOST_TOOL_IMAGE_BLOCKS) {
    throw new HostProtocolError('invalid_params', `A host tool may return at most ${MAX_HOST_TOOL_IMAGE_BLOCKS} images.`, {
      reason: 'too_many_images',
    });
  }
  // Only metadata belongs under the reverse-call timer. The Run validates and pins the pixels.
  let content: RuntimeHostToolResult['content'];
  try {
    content = await Promise.all(result.content.map(async (block) => {
      if (block.type === 'text') return block;
      const { path, mediaType, byteLength, ephemeral } = await requireBlobs(caller).file(pending.sessionId, block.blobId);
      if (ephemeral) {
        throw new HostProtocolError('invalid_params', 'Ephemeral blobs can only be attached via prompt.ephemeral.', {
          reason: 'ephemeral_blob_mismatch',
        });
      }
      if (!HOST_TOOL_IMAGE_TYPES.some(type => type === mediaType)) {
        throw new HostProtocolError('invalid_params', 'Unsupported host tool image type.', { reason: 'attachment_not_image' });
      }
      if (block.mediaType !== undefined && block.mediaType !== mediaType) {
        throw new HostProtocolError('invalid_params', 'The image type differs from the upload.', { reason: 'attachment_media_type_mismatch' });
      }
      if (byteLength > MAX_HOST_TOOL_IMAGE_BYTES) {
        throw new HostProtocolError('limit_exceeded', `A host tool image may hold at most ${MAX_HOST_TOOL_IMAGE_BYTES} bytes.`, {
          reason: 'blob_too_large',
        });
      }
      return defined({ type: 'image' as const, path, mediaType, retention: block.retention });
    }));
  } catch (error: unknown) {
    // Cancellation, timeout or another answer can win even when the lookup fails.
    if (!bridge.peekPendingHostTool(invocationId)) return false;
    throw error;
  }
  return bridge.completeHostTool({ invocationId, result: { ...result, content }, wireResult: result });
}

function registerHostTools(
  { requestId, tools }: { readonly requestId: string; readonly tools: RuntimeHostToolLease['tools'] },
  bridge: RuntimeDaemonReverseBridge,
): Readonly<Record<string, unknown>> {
  try {
    return toToolLease(bridge.registerHostTools({ leaseId: requestId, tools }));
  } catch (error: unknown) {
    if (!isConflict(error)) throw error;
    // As a resume does, this also sends the calls that waited for the client.
    const held = bridge.getHostTools(requestId);
    if (held === undefined || !isDeepStrictEqual(held.tools, tools)) throw requestIdReused();
    return toToolLease(held);
  }
}

function isConflict(error: unknown): boolean {
  return error instanceof Error && (error as { readonly code?: unknown }).code === 'conflict';
}

function mapDefined<T, R>(value: T | undefined, map: (value: T) => R): R | undefined {
  return value === undefined ? undefined : map(value);
}

function requestIdReused(): HostProtocolError {
  return new HostProtocolError('conflict', 'Another lease is registered under this requestId.', { reason: 'request_id_reused' });
}

function toToolLease({ id, tools }: RuntimeHostToolLease): Readonly<Record<string, unknown>> {
  return { id, kind: 'host_tool', tools };
}

/**
 * Whether `command.execute` runs a command: a prompt or extension command a person may start.
 * The REPL runs its own commands, and a Skill starts through an input that names it.
 */
function runsThroughHost(command: RuntimeCommandInfo): boolean {
  return (command.source === 'prompt' || command.source === 'extension') && command.userInvocable !== false;
}

/** v1 names the states of a tool call by its own steps; v2 by what the client can do about them. */
const CALL_STATES = {
  prepared: 'waiting', dispatched: 'sent', completed: 'completed', unknown: 'unknown', not_dispatched: 'not_sent',
} as const satisfies Record<RuntimeHostToolInvocationStatus['state'], string>;

/** A lease of this client instance that v2 can use. A lease registered over v1 does not count. */
function heldLease(bridge: RuntimeDaemonReverseBridge, leaseId: string): RuntimeCredentialLease | undefined {
  const held = bridge.getCredential(leaseId);
  return held?.brokerVersion === 2 ? held : undefined;
}

function sameLease(held: RuntimeCredentialLease, wanted: { readonly providers: readonly string[]; readonly expiresAt?: string }): boolean {
  return held.expiresAt === wanted.expiresAt
    && held.providers.length === wanted.providers.length
    && held.providers.every((provider, index) => provider === wanted.providers[index]);
}

function toLease({ id, providers, expiresAt }: RuntimeCredentialLease): Readonly<Record<string, unknown>> {
  return defined({ id, kind: 'credential', providers, expiresAt: utcMilliseconds(expiresAt) });
}

function leaseNotFound(): HostProtocolError {
  return new HostProtocolError('not_found', 'This client instance holds no such lease.', { reason: 'lease_not_found' });
}

/**
 * Asks the client for a provider key or a tool call, cut to the contract. A
 * frame that cannot go out throws: the bridge then fails a key request at once
 * instead of at its time limit, and records a tool call's outcome as unknown.
 */
function askClient(request: HostLeaseRequest, send: (frame: string) => void, protocol: HostRpcProtocol): void {
  const params = protocol.LEASE_NOTIFICATIONS['lease.request'].params.parse(request);
  send(JSON.stringify(hostRpcNotification('lease.request', params)));
}

/** Tells the client that a dispatched `host_tool` call ended at the Host. Best-effort, one-way. */
function cancelClientLeaseCall(cancel: HostLeaseCancel, send: (frame: string) => void, protocol: HostRpcProtocol): void {
  const params = protocol.LEASE_NOTIFICATIONS['lease.cancel'].params.parse(cancel);
  send(JSON.stringify(hostRpcNotification('lease.cancel', params)));
}

/** The wire flag describes command menu visibility. The embedded catalog also allows explicit invocation by name. */
function toHostSkill<T extends { userInvocable: boolean; hideFromCommandMenu?: true }>(skill: T) {
  return { ...skill, userInvocable: skill.userInvocable && !skill.hideFromCommandMenu };
}

/** A v1 Session in v2 terms. Host paths stay in; the contract of the caller's role decides whether they are sent. */
async function toSession(session: RuntimeSession, caller: HostCaller): Promise<Readonly<Record<string, unknown>>> {
  return toSessionResource(session,
    session.workspaceRoot !== undefined ? await caller.workspace?.relative(session.workspaceRoot) : undefined);
}

/** Leaves out what the client did not send, so the engine sees an absent param as absent. */
/** The fields of `T`, with those that may be undefined left out when they are. */
type Defined<T> = { [K in keyof T as undefined extends T[K] ? never : K]: T[K] }
  & { [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined> };

function defined<T extends Readonly<Record<string, unknown>>>(params: T): Defined<T> {
  return Object.fromEntries(Object.entries(params).filter(([, value]) => value !== undefined)) as Defined<T>;
}

/** The Host's engine services and what the Host process adds to them. */
type HostEngine = RuntimeDaemonHostRpcPeerOptions['dispatcher'];

/**
 * Records a service's use of trusted authority by the method and the names of
 * the params it sent, never their values. What the Host does on its behalf,
 * such as the policy it gives every Session of a service or the leases it looks
 * up, is the Host's choice and not recorded. The owner holds every power on its
 * own machine, so recording its use would bury the events that matter.
 */
function reportTrustedUse(actor: HostSecurityActor, method: string, used: readonly string[] | undefined): void {
  if (used !== undefined) reportHostSecurityEvent({ event: 'trusted_use', actor, method, params: used });
}

/** The protocol definitions a v2 peer checks frames against. Load them with {@link loadHostRpcProtocol}. */
export type HostRpcProtocol = typeof import('./host-rpc-protocol.js');

/** Whom a network credential speaks for, once the Host checked it. */
export interface HostCredential {
  readonly role: 'user' | 'service';
  /** The credential's own subject, such as a JWT `sub`. A renewal must name the same one. */
  readonly subject: string;
  /** When the credential ends, in UTC milliseconds. The Host hangs up then unless the client renewed it. */
  readonly expiresAt?: number;
}

export interface RuntimeDaemonHostRpcPeerOptions {
  readonly protocol: HostRpcProtocol;
  /** The Host connection options minus the per-connection disconnect callback. */
  readonly dispatcher: Omit<RuntimeHostConnectionOptions, 'disconnect'>;
  /**
   * Checks the credential of a client that is not on the Host's machine. Throws
   * `HostProtocolError` to refuse. The credential then decides the role, not
   * `dispatcher.role`. Without it the peer accepts the local IPC credential only.
   */
  readonly authenticate?: (auth: HostInitializeParams['auth']) => Promise<HostCredential>;
  /**
   * Only the Host's creator can reach this connection (in memory, or a child's
   * stdio), so it is the owner and carries no credential.
   */
  readonly transportProvesOwner?: boolean;
  readonly limits: HostLimits;
  /** Where clients that are not on the Host's machine may name projects. Without it they can name none. */
  readonly workspace?: HostWorkspace;
  /** The paired devices, while the Host listens on the network. */
  readonly devices?: () => HostDeviceAdmin | undefined;
  /** Where the Host keeps the blobs clients upload. Without it the Host takes none. */
  readonly blobs?: HostBlobStore;
  /** What the platform has locked of a person's settings, read again on each call. Only `user` connections are held by it. */
  readonly userLocks?: () => ReadonlySet<HostUserLock>;
  /** The provider keys the Host keeps. Without it the Host keeps none. */
  readonly providerKeys?: HostProviderKeys;
  readonly send: (frame: string) => void;
  readonly disconnect: (reason: HostCloseReason) => void;
  /** Whether the client is behind on reading what was already sent. */
  readonly congested: () => boolean;
}

/** The longest delay `setTimeout` holds. A credential that lasts longer re-arms its timer. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export function createRuntimeDaemonHostRpcPeer(
  options: RuntimeDaemonHostRpcPeerOptions,
): RuntimeDaemonFramePeer & { admitted(): boolean; draining(): void } {
  /** Whom the connection speaks for, once it is admitted. */
  let speaker: string | undefined;
  const onInternalError = (method: string, error: unknown, { incidentId, rpcId }: HostIncident): void => emitKodaXDiagnostic({
    source: 'runtime.host-protocol',
    level: 'error',
    message: `${method} failed (incident ${incidentId}).`,
    detail: {
      incidentId,
      ...(rpcId !== undefined ? { rpcId } : {}),
      ...(speaker !== undefined ? { subject: speaker } : {}),
      error: error instanceof Error ? (error.stack ?? error.message) : String(error),
    },
  });
  /** The subscriptions of this connection, once it is admitted. */
  let views: HostViewStreams | undefined;
  let hostDocuments: HostDocumentStreams | undefined;
  let actorViews: HostActorViewStreams | undefined;
  const connection = options.protocol.createHostConnection({
    methods: options.protocol.HOST_METHODS,
    send: options.send,
    disconnect: options.disconnect,
    onInternalError,
    admit: async ({ client, auth, purpose, lifecycle, revision }) => {
      const access = await admitCredential(auth);
      let credential = access.credential;
      const { role } = access;
      // Keeping the Host running is a choice about the owner's machine, and a probe never keeps anything.
      if (lifecycle === 'persistent' && (purpose !== undefined || !runtimeRoleHasPlane(role, 'local'))) {
        throw new HostProtocolError('forbidden', 'Only an owner client may keep the Host running.', { reason: 'lifecycle_refused' });
      }
      const subject = runtimeAuthorizationSubject(role, access.tokenSubject);
      if (subject === undefined) {
        throw new HostProtocolError('unauthorized', 'This credential does not name whom the connection speaks for.', {
          reason: 'unsupported_auth_scheme',
        });
      }
      speaker = subject;
      let expiry: ReturnType<typeof setTimeout> | undefined;
      const expireAt = (expiresAt: number | undefined): void => {
        clearTimeout(expiry);
        if (expiresAt === undefined) return;
        expiry = setTimeout(() => {
          if (Date.now() >= expiresAt) options.disconnect('credential');
          else expireAt(expiresAt);
        }, Math.min(Math.max(expiresAt - Date.now(), 0), MAX_TIMER_MS));
      };
      const renew = async (token: string, afterAnswer: (run: () => void) => void): Promise<{ expiresAt?: number }> => {
        if (credential?.expiresAt === undefined || options.authenticate === undefined || auth === undefined) {
          throw new HostProtocolError('invalid_state', "This connection's credential does not expire, so it has nothing to renew.", {
            reason: 'credential_does_not_expire',
          });
        }
        // A token that is not good, or a check the Host cannot make now, leaves the current credential in force.
        const next = await options.authenticate({ scheme: auth.scheme, token });
        if (next.role !== credential.role || next.subject !== credential.subject) {
          reportHostSecurityEvent({ event: 'auth_failed', reason: 'subject_changed' });
          afterAnswer(() => options.disconnect('credential'));
          throw new HostProtocolError('unauthorized', 'A renewal must name the subject and role the connection speaks for.', {
            reason: 'subject_changed',
          });
        }
        credential = next;
        expireAt(next.expiresAt);
        return next.expiresAt !== undefined ? { expiresAt: next.expiresAt } : {};
      };
      const streams = createHostViewStreams({
        contract: runtimeRoleHasPlane(role, 'local')
          ? options.protocol.LocalSessionView
          : options.protocol.SessionView,
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        send: options.send,
        congested: options.congested,
        onInternalError,
      });
      const documents = createHostDocumentStreams({
        contract: runtimeRoleHasPlane(role, 'local')
          ? options.protocol.LocalHostDocument
          : options.protocol.HostDocument,
        send: options.send,
        congested: options.congested,
        follow: changed => followHost(options.dispatcher.runtime, changed),
        onInternalError,
      });
      const actors = createHostActorViewStreams({
        contract: runtimeRoleHasPlane(role, 'local')
          ? options.protocol.LocalActorView
          : options.protocol.ActorView,
        send: options.send,
        congested: options.congested,
        onInternalError,
      });
      const dispatcher = createHostConnection({
        ...options.dispatcher,
        role,
        tokenSubject: access.tokenSubject,
        // Hang up on a connection when a newer one of the same client instance takes over.
        disconnect: () => options.disconnect('replaced'),
        // The Host's calls to this client go out on this connection. A reconnect of the same instance takes its leases over.
        reverseCallSink: (call) => {
          if (call.method === 'lease.request') {
            askClient(call.params, options.send, options.protocol);
            return;
          }
          if (call.method === 'lease.cancel') {
            cancelClientLeaseCall(call.params, options.send, options.protocol);
            return;
          }
        },
      });
      let managed: RuntimeDaemonManagedLifecycle;
      try {
        managed = dispatcher.open({ clientInfo: client, purpose: purpose ?? 'client', persistent: lifecycle === 'persistent' });
      } catch (error: unknown) {
        dispatcher.close();
        throw hostErrorFromEngine(error);
      }
      const { identity, memory } = options.dispatcher.runtime;
      const notes = memory?.notes.bind(memory);
      const caller: Omit<HostCaller, 'afterAnswer' | 'signal' | 'engine'> = {
        revision,
        subject,
        local: runtimeRoleHasPlane(role, 'local'),
        service: role === 'service',
        actor: { role, ...(access.tokenSubject !== undefined ? { subject: access.tokenSubject } : {}), client: client.name },
        ...(options.workspace !== undefined ? { workspace: options.workspace } : {}),
        ...(options.blobs !== undefined ? { blobs: options.blobs } : {}),
        ...(notes !== undefined ? { notes } : {}),
        ...(options.providerKeys !== undefined ? { providerKeys: options.providerKeys } : {}),
        views: streams,
        documents,
        actors,
      };
      views = streams;
      hostDocuments = documents;
      actorViews = actors;
      expireAt(credential?.expiresAt);
      return {
        role,
        subject,
        host: {
          id: identity.runtimeId, version: identity.version, profile: identity.profile,
          ...(identity.build !== undefined ? { build: identity.build } : {}),
        },
        features: [],
        locks: role === 'user' ? [...(options.userLocks?.() ?? [])] : [],
        limits: options.limits,
        ...(credential?.expiresAt !== undefined ? { expiresAt: credential.expiresAt } : {}),
        ...(managed.daemonLifecycle !== undefined ? { lifecycle: managed.daemonLifecycle } : {}),
        ...(managed.daemonRetention !== undefined ? { retention: managed.daemonRetention } : {}),
        call: async (method, params, signal, afterAnswer) => {
          if (role === 'service') reportTrustedUse(caller.actor, method, options.protocol.trustedUse(options.protocol.HOST_METHODS[method as HostMethodName], params));
          if (method === 'auth.renew') return renew(String(params.token), afterAnswer);
          if (Object.hasOwn(DEVICE_HANDLERS, method)) return serveDevices(method as DeviceMethod, params);
          if (role === 'user') {
            const refusal = userSettingsRefusal(method, params, { locks: options.userLocks?.() ?? new Set(), environment: process.env });
            if (refusal !== undefined) throw refusal;
          }
          // The connection passes only methods of the table, with params that passed that method's schema.
          const handlers = HOST_HANDLERS as Readonly<Record<string,
            (params: unknown, caller: HostCaller) => Promise<unknown>>>;
          if (!Object.hasOwn(handlers, method)) throw new Error(`No handler serves the v2 method ${method}.`);
          const engine: HostCaller['engine'] = async (engineMethod, effect, sooner) => {
            try {
              const connection = dispatcher.callContext();
              const call = runHostCall(connection, engineMethod, async () => effect(options.dispatcher, connection));
              return await (isDrainingSensitiveHostOperation(engineMethod) ? call : raceCancellation(call, sooner ?? signal));
            } catch (error: unknown) {
              // A cancelled read rejects with the connection's own reason.
              throw error instanceof HostProtocolError ? error : hostErrorFromEngine(error);
            }
          };
          return handlers[method]!(params, { ...caller, signal, afterAnswer, engine });
        },
        close: () => {
          clearTimeout(expiry);
          streams.close();
          documents.close();
          actors.close();
          dispatcher.close();
        },
      };
    },
  });

  function serveDevices(method: DeviceMethod, params: unknown): unknown {
    const devices = options.devices?.();
    if (devices === undefined) {
      throw new HostProtocolError('invalid_state', 'This Host does not listen on the network, so it has no devices to pair.', {
        reason: 'not_listening',
      });
    }
    const handler = DEVICE_HANDLERS[method] as (params: unknown, devices: HostDeviceAdmin) => unknown;
    return handler(params, devices);
  }

  /** Whom the connection speaks for: its transport, the network credential when there is an authenticator, else the endpoint's role. */
  async function admitCredential(auth: HostInitializeParams['auth']): Promise<{
    readonly role: RuntimeConnectionRole;
    readonly tokenSubject?: string;
    readonly credential?: HostCredential;
  }> {
    const unsupported = (message: string): HostProtocolError =>
      new HostProtocolError('unauthorized', message, { reason: 'unsupported_auth_scheme' });
    if (options.transportProvesOwner === true) {
      // A credential here means the client thinks it dialled some other endpoint; checking it would prove nothing.
      if (auth !== undefined) throw unsupported('This connection is proved by its transport and takes no credential.');
      return { role: 'owner' };
    }
    if (options.authenticate === undefined) {
      if (auth?.scheme !== 'ipc') throw unsupported('This endpoint accepts the local IPC credential only.');
      const { authToken } = options.dispatcher;
      if (authToken !== undefined && !sameSecret(auth.token, authToken)) {
        throw new HostProtocolError('unauthorized', 'The local IPC credential is not this Host\'s.', { reason: 'unauthorized' });
      }
      return { role: options.dispatcher.role, tokenSubject: options.dispatcher.tokenSubject };
    }
    if (auth?.scheme === 'ipc') throw unsupported('A network connection cannot use the local IPC credential.');
    const credential = await options.authenticate(auth);
    // A person's connections all act for the person; the subject still names which login or device it was, for the security log.
    return { role: credential.role, tokenSubject: credential.subject, credential };
  }

  return {
    receive: connection.receive,
    close: connection.close,
    drained: () => {
      views?.drained();
      hostDocuments?.drained();
      actorViews?.drained();
    },
    admitted: () => views !== undefined,
    draining() {
      // A client still in its handshake learns of it from the refusal or the close that follows.
      if (views === undefined) return;
      const params = options.protocol.HOST_NOTIFICATIONS['host.draining'].params.parse({});
      options.send(JSON.stringify(hostRpcNotification('host.draining', params)));
    },
  };
}

/** As many Sessions as the Host document carries; `session.list` reads the rest. */
const HOST_DOCUMENT_SESSIONS = 50;
const UNSETTLED_RUN_PHASES: readonly RuntimeRunPhase[] = [
  'queued', 'running', 'waiting_agent', 'recovering', 'waiting_permission', 'waiting_user_input', 'unknown',
];

interface SharedHostSessionsProjection {
  sessions?: readonly RuntimeSession[];
  version: number;
  fullDirty: boolean;
  readonly dirtySessionIds: Set<string>;
  readonly dirtyLastRunSessionIds: Set<string>;
  inFlight?: Promise<readonly RuntimeSession[]>;
  followers: number;
  stopFollowing?: () => void;
  readonly listeners: Set<(hint?: HostDocumentChangeHint) => void>;
}

const sharedHostSessionsByRuntime = new WeakMap<KodaXRuntime, SharedHostSessionsProjection>();

function getSharedHostSessions(runtime: KodaXRuntime): SharedHostSessionsProjection {
  let shared = sharedHostSessionsByRuntime.get(runtime);
  if (shared === undefined) {
    shared = {
      version: 0,
      fullDirty: true,
      dirtySessionIds: new Set(),
      dirtyLastRunSessionIds: new Set(),
      followers: 0,
      listeners: new Set(),
    };
    sharedHostSessionsByRuntime.set(runtime, shared);
  }
  return shared;
}

function markSharedHostSessionChange(shared: SharedHostSessionsProjection, hint?: HostDocumentChangeHint): void {
  if (hint === undefined) {
    shared.fullDirty = true;
    shared.dirtySessionIds.clear();
    shared.dirtyLastRunSessionIds.clear();
    return;
  }
  if (hint.channel !== 'sessions') return;
  if (hint.sessionId === undefined) {
    shared.fullDirty = true;
    shared.dirtySessionIds.clear();
    shared.dirtyLastRunSessionIds.clear();
    return;
  }
  if (shared.fullDirty) return;
  if (hint.lastRunOnly === true) {
    if (!shared.dirtySessionIds.has(hint.sessionId)) {
      shared.dirtyLastRunSessionIds.add(hint.sessionId);
    }
    return;
  }
  shared.dirtyLastRunSessionIds.delete(hint.sessionId);
  shared.dirtySessionIds.add(hint.sessionId);
}

async function readSharedHostSessions(runtime: KodaXRuntime): Promise<readonly RuntimeSession[]> {
  const shared = getSharedHostSessions(runtime);
  const runRefresh = async (): Promise<readonly RuntimeSession[]> => {
    while (
      shared.sessions === undefined
      || shared.fullDirty
      || shared.dirtySessionIds.size > 0
      || shared.dirtyLastRunSessionIds.size > 0
    ) {
      if (shared.sessions === undefined || shared.fullDirty || runtime.sessions.readSummary === undefined) {
        shared.fullDirty = false;
        shared.dirtySessionIds.clear();
        shared.dirtyLastRunSessionIds.clear();
        const found = await runtime.sessions.list({ limit: HOST_DOCUMENT_SESSIONS });
        shared.sessions = found.slice(0, HOST_DOCUMENT_SESSIONS);
        shared.version += 1;
        continue;
      }
      const next = [...shared.sessions];
      const byId = new Map(next.map((item, index) => [item.id, index] as const));
      const dirtyLastRun = [...shared.dirtyLastRunSessionIds];
      shared.dirtyLastRunSessionIds.clear();
      if (dirtyLastRun.length > 0 && runtime.sessions.attachLastRun !== undefined) {
        for (const sessionId of dirtyLastRun) {
          const index = byId.get(sessionId);
          if (index === undefined) continue;
          next[index] = runtime.sessions.attachLastRun(next[index]!);
        }
      }
      const dirtyIds = [...shared.dirtySessionIds];
      shared.dirtySessionIds.clear();
      let needFullBackfill = false;
      for (const sessionId of dirtyIds) {
        const updated = await runtime.sessions.readSummary(sessionId);
        const existingIndex = byId.get(sessionId);
        if (updated === null) {
          if (existingIndex !== undefined) {
            if (next.length >= HOST_DOCUMENT_SESSIONS) {
              needFullBackfill = true;
              break;
            }
            next.splice(existingIndex, 1);
            byId.clear();
            next.forEach((item, index) => byId.set(item.id, index));
          }
          continue;
        }
        if (existingIndex !== undefined) {
          next[existingIndex] = updated;
        } else {
          next.push(updated);
          byId.set(updated.id, next.length - 1);
        }
      }
      if (needFullBackfill) {
        shared.fullDirty = true;
        continue;
      }
      if (dirtyIds.length > 0) {
        next.sort(compareSessionRecency);
      }
      shared.sessions = next.slice(0, HOST_DOCUMENT_SESSIONS);
      shared.version += 1;
    }
    return shared.sessions;
  };
  if (shared.inFlight !== undefined) {
    await shared.inFlight;
    if (
      shared.sessions !== undefined
      && !shared.fullDirty
      && shared.dirtySessionIds.size === 0
      && shared.dirtyLastRunSessionIds.size === 0
    ) {
      return shared.sessions;
    }
  }
  const current = runRefresh().finally(() => {
    if (shared.inFlight === current) shared.inFlight = undefined;
  });
  shared.inFlight = current;
  return current;
}

/** Creates a channel-selective Host document reader for one subscription. */
function createHostDocumentReader(
  caller: HostCaller,
): (hints?: HostDocumentDirtyHints) => Promise<Readonly<Record<string, unknown>>> {
  let cachedSessions: readonly Readonly<Record<string, unknown>>[] | undefined;
  let cachedSessionsVersion = -1;
  let cachedRuns: readonly Readonly<Record<string, unknown>>[] | undefined;
  let cachedInteractions: readonly Readonly<Record<string, unknown>>[] | undefined;

  return async (hints: HostDocumentDirtyHints = 'all') => {
    const readAll = hints === 'all'
      || cachedSessions === undefined
      || cachedRuns === undefined
      || cachedInteractions === undefined;
    const readSessions = readAll || hints.some((hint) => hint.channel === 'sessions');
    const readRuns = readAll || hints.some((hint) => hint.channel === 'runs');
    const readInteractions = readAll || hints.some((hint) => hint.channel === 'interactions');

    const [sessions, runs, interactions] = await Promise.all([
      readSessions
        ? caller.engine('session.list', async ({ runtime }) => {
            const shared = getSharedHostSessions(runtime);
            const list = await readSharedHostSessions(runtime);
            return { list, version: shared.version };
          }).then(async ({ list, version }) => {
            if (cachedSessions !== undefined && cachedSessionsVersion === version) {
              return cachedSessions;
            }
            const projected = await Promise.all(list.map((session) => toSession(session, caller)));
            cachedSessionsVersion = version;
            return projected;
          })
        : Promise.resolve(cachedSessions!),
      readRuns
        ? caller.engine('run.list', ({ runtime }) => runtime.runs.list({ phase: UNSETTLED_RUN_PHASES }))
            .then((list) => list.map((run) => ({ id: run.runId, sessionId: run.sessionId, phase: run.phase })))
        : Promise.resolve(cachedRuns!),
      readInteractions
        ? (HOST_HANDLERS['interaction.list']({}, caller) as Promise<{ readonly items: readonly Readonly<Record<string, unknown>>[] }>)
            .then((result) => result.items)
        : Promise.resolve(cachedInteractions!),
    ]);
    cachedSessions = sessions;
    cachedRuns = runs;
    cachedInteractions = interactions;
    return {
      items: [],
      sessions,
      runs,
      interactions,
    };
  };
}

/** Calls `changed` when the Session list, Runs or interactions may have changed. */
async function followHost(
  runtime: KodaXRuntime,
  changed: (hint?: HostDocumentChangeHint) => void,
): Promise<() => void> {
  const shared = getSharedHostSessions(runtime);
  if (shared.followers === 0) {
    const sub = runtime.events.onSessionListChanged?.((hint) => {
      markSharedHostSessionChange(shared, hint);
      for (const listener of [...shared.listeners]) listener(hint);
    });
    if (sub === undefined) throw new Error('This runtime does not report changes to its Session list.');
    shared.stopFollowing = () => sub.close();
  }
  shared.followers += 1;
  shared.listeners.add(changed);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    shared.listeners.delete(changed);
    shared.followers = Math.max(0, shared.followers - 1);
    if (shared.followers === 0) {
      const stop = shared.stopFollowing;
      shared.stopFollowing = undefined;
      shared.sessions = undefined;
      shared.fullDirty = true;
      shared.dirtySessionIds.clear();
      shared.dirtyLastRunSessionIds.clear();
      stop?.();
    }
  };
}

