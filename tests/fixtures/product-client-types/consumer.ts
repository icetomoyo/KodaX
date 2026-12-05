import {
  connectKodaXClient,
  createExecutionProfile,
  ensureKodaXClient,
  type ConnectKodaXClientOptions,
  type EnsureKodaXClientOptions,
  type RuntimeClientInfo,
  type KodaXProductClient,
  type ClientSession,
  type ClientSessionSummary,
  type ClientSessionView,
  type ClientSessionActivity,
  type ClientViewItem,
  type ClientObservation,
  type ClientItemReadOptions,
  type ClientItemContent,
  type ClientRunStatus,
  type ClientRunOutcome,
  type ClientWorkflowStartInput,
  type ClientWorkflowStartResult,
  type KodaXClientWorkflowHostPolicy,
  type ClientStartupProgress,
  type ClientHostStartupPhase,
  type ClientExitRecovery,
  type ClientRunFailureDetail,
} from '@kodax-ai/kodax/client';
// @ts-expect-error Host adaptation is internal, not a product SDK export.
import { toKodaXProductClient } from '@kodax-ai/kodax/client';
// Protocol v2, which the CLI and new clients use. The v1 names above go in T15.
import {
  connectKodaXHost,
  createRequestId,
  ensureKodaXHostClient,
  HostProtocolError,
  type ConnectKodaXHostOptions,
  type EnsureKodaXHostClientOptions,
  type HostConnectionState,
  type HostErrorCode,
  type HostSessionObservation,
  type HostSessionView,
  type HostViewChange,
  type KodaXHostClient,
} from '@kodax-ai/kodax/client';

const localHostOptions: EnsureKodaXHostClientOptions = {
  client: { name: 'consumer', version: '1.0.0', instanceId: 'consumer-instance', instanceSecret: 'consumer-secret' },
  homeDir: 'home', daemonStartupTimeoutMs: 30_000, userInputTimeoutMs: 0, exitWhenIdle: true,
  onStartupProgress(progress) {
    if (progress.stage === 'initializing') {
      const phase: ClientHostStartupPhase = progress.phase;
      void phase;
    }
  },
};
const host: KodaXHostClient<'local'> = await ensureKodaXHostClient(localHostOptions);
const remoteOptions: ConnectKodaXHostOptions = { url: 'https://host.example',
  client: { name: 'consumer', version: '1.0.0', instanceId: 'consumer-instance' }, credential: async () => 'jwt' };
const remoteHost: KodaXHostClient = await connectKodaXHost(remoteOptions);
const stopListening = host.onConnectionChange((state: HostConnectionState) => { void state.state; });
stopListening();
const methods: readonly string[] = host.handshake.methods;
void methods;
const { session: hostSession } = await host.call('session.create', { requestId: createRequestId(), title: 'v2 consumer' });
const settings = await host.call('session.settings.update', { requestId: createRequestId(), sessionId: hostSession.id,
  patch: { workMode: 'coding', toolMode: 'code_mode_only', permissionMode: 'full-access' }, ifRevision: 'revision' });
const workModeLocked: boolean = settings.workModeLocked;
void workModeLocked;
const { input } = await host.call('input.submit', { requestId: createRequestId(), sessionId: hostSession.id, text: 'Hello' });
if (input.runId !== undefined) {
  await host.call('run.stop', { requestId: createRequestId(), runId: input.runId });
  const { run: waited } = await host.call('run.wait', { runId: input.runId, timeoutMs: 60_000 });
  const status: 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'unknown' | undefined = waited.outcome?.status;
  void status;
}
const found = await host.call('history.search', { sessionId: hostSession.id, query: 'Hello' });
const page = await host.call('history.read', { sessionId: hostSession.id, limit: 20, around: { itemId: found.items[0]!.itemId } });
const fullText: string = (await host.call('item.read', { sessionId: hostSession.id, itemId: page.items[0]!.id })).text;
void fullText;
const resolved = await host.call('history.resolveTurn', { sessionId: hostSession.id, turn: { kind: 'index', index: 0 } });
if (resolved.turn) {
  await host.call('session.fork', { requestId: createRequestId(), sessionId: hostSession.id, turn: resolved.turn.ref });
  await host.call('session.rewind', { requestId: createRequestId(), sessionId: hostSession.id, turn: resolved.turn.ref });
}
const hostObservation: HostSessionObservation = await host.observeSession(hostSession.id, {
  onView(view: HostSessionView<'local'>, change: HostViewChange) { void [view.items.length, change.reset]; },
});
hostObservation.close();
// @ts-expect-error Commands carry the requestId that makes a resend safe.
await host.call('session.create', { title: 'No request id' });
// @ts-expect-error Only methods of the protocol can be called.
await host.call('session.unknown', {});
try {
  await remoteHost.call('host.stop', { requestId: createRequestId() });
} catch (error) {
  if (error instanceof HostProtocolError) {
    const code: HostErrorCode = error.kodaxCode;
    void code;
  }
}
remoteHost.close();
host.close();
await host.closed;

declare const client: KodaXProductClient;
const clientInfo: RuntimeClientInfo = { name: 'consumer', clientType: 'app' };
const connectOptions: ConnectKodaXClientOptions = { clientInfo };
const authorizedOptions: ConnectKodaXClientOptions = { clientInfo,
  async authorizeExecution(request, services) {
    if (request.kind !== 'provider_probe' && !request.input.sessionId) throw new Error('This execution requires a Session.');
    const lease = await services.credentials.registerScoped({ providers: ['fixture'] }, async request => {
      const purpose: string = request.purpose;
      const sessionId: string = request.sessionId;
      void purpose; void sessionId;
      return undefined;
    });
    return { credential: { leaseId: lease.id, mode: 'scoped', providers: ['fixture'] },
      profile: await services.createExecutionProfile({ toolVisibilityPolicy: tool => tool.sideEffect === 'readonly' }) };
  },
};
void authorizedOptions;
const partnerProfile = createExecutionProfile({
  agentProfile: { id: 'partner', verification: { requiredChecks: ['expert review'] } },
});
void partnerProfile;
async function readAppliedMode(runId: string) {
  const mode: 'agent' | 'coding' | undefined = (await client.runs.read(runId)).workMode;
  const boundary: 'immediate' | 'next_run' | 'extension_reload' | 'restart' | undefined = (await client.config.readEffective()).application?.maxOutputTokens;
  const scope: readonly string[] | undefined = (await client.runs.read(runId)).effectiveConfig?.toolScope;
  return { mode, boundary, scope };
}
void readAppliedMode;
const workflowPolicy: KodaXClientWorkflowHostPolicy = { maxAgents: 16, tokenBudget: 0 };
const workflowOptions: ConnectKodaXClientOptions = {
  authorizeExecution: async () => ({ workflowHostPolicy: workflowPolicy }),
};
void workflowOptions;
// @ts-expect-error Concurrency uses the existing Host config, not another per-input setting.
const extraWorkflowPolicy: KodaXClientWorkflowHostPolicy = { maxConcurrency: 8 };
void extraWorkflowPolicy;
const initialPhase: ClientHostStartupPhase = 'mcp';
const initialProgress: ClientStartupProgress = { stage: 'initializing', phase: initialPhase };
const ensureOptions: EnsureKodaXClientOptions = { clientInfo, daemonStartupTimeoutMs: 30_000,
  userInputTimeoutMs: 0, onStartupProgress(progress) {
    if (progress.stage === 'initializing') {
      const phase: ClientHostStartupPhase = progress.phase;
      void phase;
    }
  } };
void initialProgress;
const skillFailure: ClientRunFailureDetail = { failureKind: 'local_execution', stage: 'skill_load',
  providerErrorCode: 'skill_not_registered', safeMessage: 'Skill registration is missing.', skillName: 'draft-response' };
void skillFailure;
// @ts-expect-error Initialization phases use the shared finite Host contract.
const invalidProgress: ClientStartupProgress = { stage: 'initializing', phase: 'unknown' };
void invalidProgress;
await connectKodaXClient(connectOptions);
await ensureKodaXClient(ensureOptions);
const sessions: readonly ClientSessionSummary[] = await client.sessions.list();
const exit = await client.lifecycle.requestExit({ requestId: 'quit', shutdownHost: true });
const recoveryState: ClientExitRecovery['state'] | undefined = exit.recovery?.state;
const recoveryAction: ClientExitRecovery['nextAction'] | undefined = exit.recovery?.nextAction;
const historicalCleanup: 'pending' | 'succeeded' | 'unknown' | 'failed' = exit.cleanup.state;
void [recoveryState, recoveryAction, historicalCleanup];
const pending = await client.lifecycle.listPendingExits();
const statistics = await client.statistics.read('session-id');
const physicalRequests: number = statistics.physicalRequestCount;
const requestFacts = await client.statistics.readRequests('session-id', { limit: 20 });
const toolFacts = await client.statistics.readTools('session-id');
void [exit, pending, physicalRequests, requestFacts, toolFacts];
const session: ClientSession = await client.sessions.read('session-id');
const history = await client.sessions.readHistory(session.id);
const sourceRevision: string = history.sourceRevision;
void sourceRevision;
const boundary = history.items[0]?.historyBoundary;
if (boundary) {
  await client.sessions.forkSession(session.id, { historyBoundary: boundary, before: true });
  // @ts-expect-error A message boundary cannot stand in for a complete turn.
  await client.sessions.forkSession(session.id, { historyBoundary: boundary });
  // @ts-expect-error Rewind needs a resolved turn boundary.
  await client.sessions.rewindSession(session.id, { historyBoundary: boundary, expectedHead: null });
}
// @ts-expect-error Position and cursor belong to mutually exclusive read modes.
await client.sessions.readHistory(session.id, { cursor: 'opaque', around: { searchItemId: 'hit' } });
const turn = await client.sessions.resolveHistoryTurn(session.id, { kind: 'latest' }, { signal: new AbortController().signal });
if (turn.status === 'ready') {
  await client.sessions.forkSession(session.id, { turn });
  await client.sessions.forkSession(session.id, { turn, before: true });
  await client.sessions.rewindSession(session.id, { turn });
}
await ensureKodaXClient({ requirements: { productHistoryTurnResolution: 2, productHistoryLocation: 2 } });
const historySupport: boolean = client.capabilities.supports('productHistoryTurnResolution', 2);
const sdkHistoryVersion: 2 = client.capabilities.sdk.productHistoryTurnResolution;
void [historySupport, sdkHistoryVersion];
const renderItem = (item: ClientViewItem): string => item.text;
const renderActivity = (activity: ClientSessionActivity | undefined): number => activity?.parentContextTokens ?? 0;
const observation: ClientObservation = await client.sessions.observe(session.id, (view: ClientSessionView) => {
  view.items.map(renderItem);
  renderActivity(view.activity);
});
observation.close();
const readOptions: ClientItemReadOptions = { offset: 0, part: 'text' };
const content: ClientItemContent | null = await client.sessions.readItem(session.id, 'item', readOptions);
const run: ClientRunStatus = await client.runs.read('run');
const outcome: ClientRunOutcome = await client.runs.await(run.runId);
declare const workflowInput: ClientWorkflowStartInput;
const workflow: ClientWorkflowStartResult = await client.workflows.start(workflowInput);

// @ts-expect-error Session facts are read-only.
session.title = 'Changed by UI';
// @ts-expect-error Observed lists are read-only.
sessions.push(sessions[0]);
// @ts-expect-error Product connect does not own Host startup policy.
await connectKodaXClient({ autoStart: true });
// @ts-expect-error Product clients cannot install arbitrary tool executors.
client.hostTools.register({ execute: () => 'unsafe' });

await client.disconnect();

await client.agents.wait(session.id, undefined, 100, { signal: new AbortController().signal });
