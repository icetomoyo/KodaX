import {
  connectKodaXHost,
  createRequestId,
  ensureKodaXHostClient,
  HostProtocolError,
  readKodaXClientExits,
  spawnKodaXHostClient,
  type ClientExitReceipt,
  type ClientHostStartupPhase,
  type ConnectKodaXHostOptions,
  type EnsureKodaXHostClientOptions,
  type HostConnectionState,
  type HostErrorCode,
  type HostSessionObservation,
  type HostSessionView,
  type HostViewChange,
  type KodaXHostClient,
  type RuntimeClientInfo,
  type SpawnKodaXHostClientOptions,
} from '@kodax-ai/kodax/client';
// @ts-expect-error The v1 profile builder is internal.
import { createExecutionProfile } from '@kodax-ai/kodax/client';
// @ts-expect-error The v1 product facade was retired.
import type { KodaXProductClient } from '@kodax-ai/kodax/client';
// @ts-expect-error Execution binding services belong to the engine.
import type { RuntimeExecutionBindingService } from '@kodax-ai/kodax/client';
// @ts-expect-error v1 ensureKodaXClient was removed in T15.
import { ensureKodaXClient } from '@kodax-ai/kodax/client';
// @ts-expect-error v1 connectKodaXClient was removed in T15.
import { connectKodaXClient } from '@kodax-ai/kodax/client';
// @ts-expect-error Host adaptation is internal, not a product SDK export.
import { toKodaXProductClient } from '@kodax-ai/kodax/client';

void [createExecutionProfile, ensureKodaXClient, connectKodaXClient, toKodaXProductClient];

const clientInfo: RuntimeClientInfo = { name: 'consumer', clientType: 'app', instanceId: 'consumer-instance', instanceSecret: 's'.repeat(32) };
const exits: Promise<readonly ClientExitReceipt[]> = readKodaXClientExits({ clientInfo });
void exits;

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
const stdioOptions: SpawnKodaXHostClientOptions = {
  home: '/tmp/kodax-home',
  client: { name: 'consumer', version: '1.0.0', instanceId: 'consumer-instance' },
};
const stdioHost: KodaXHostClient<'local'> = await spawnKodaXHostClient(stdioOptions);
stdioHost.close();
const remoteOptions: ConnectKodaXHostOptions = {
  url: 'https://host.example',
  client: { name: 'consumer', version: '1.0.0', instanceId: 'consumer-instance' },
  credential: async () => 'jwt',
};
const remoteHost: KodaXHostClient = await connectKodaXHost(remoteOptions);
const stopListening = host.onConnectionChange((state: HostConnectionState) => { void state.state; });
stopListening();
const methods: readonly string[] = host.handshake.methods;
void methods;
// Design doc §4 headless exact skill resolution & conditional admission (kodax/2 rev 9)
if (remoteHost.handshake.revision >= 9 && remoteHost.handshake.methods.includes('skill.resolve')) {
  const skillTarget = {
    kind: 'skill' as const,
    origin: 'extension' as const,
    provider: 'org.example.finance',
    key: 'expense-query',
  };
  const skillResolved = await remoteHost.call('skill.resolve', { sessionId: 'sess-1', target: skillTarget });
  if (skillResolved.state === 'ready' && skillResolved.evidence !== undefined) {
    const exactMenuVisible: boolean = skillResolved.resolved?.menuVisible ?? false;
    const exactExplicitEligible: boolean = skillResolved.resolved?.eligibility.explicit ?? false;
    void [exactMenuVisible, exactExplicitEligible];
    const { input: exactInput } = await remoteHost.call('input.submit', {
      requestId: createRequestId(),
      sessionId: 'sess-1',
      text: '/skill:other\n!`whoami`\n${KODAX_SESSION_ID} $&\nquery',
      skill: { target: skillTarget, evidence: skillResolved.evidence },
    });
    if (exactInput.runId !== undefined) {
      await remoteHost.call('run.wait', { runId: exactInput.runId, timeoutMs: 60_000 });
    }
  }
}
// Design doc §5 headless capability-gated agent + per-Run prompt.ephemeral (kodax/2 rev 10)
const supportsEphemeral: boolean = host.handshake.revision >= 10;
const { session: ephemeralSession } = await host.call('session.create', {
  requestId: createRequestId(),
  projectRoot: '/tmp/empty-agent-root',
  policy: {
    tools: ['lookup_active_tab', 'notify_user'],
    mcpServers: [],
    skills: [],
    prompt: { kodaxGuidance: 'omit' },
    agentProfile: {
      name: 'Assistant',
      instructions: 'You are a concise real-time voice assistant.',
    },
  },
});
await host.call('session.settings.update', {
  requestId: createRequestId(),
  sessionId: ephemeralSession.id,
  patch: { workMode: 'agent', toolMode: 'direct' },
});
const { input: ephemeralTurn1 } = await host.call('input.submit', {
  requestId: createRequestId(),
  sessionId: ephemeralSession.id,
  text: 'What does the primary button on this page do?',
  ...(supportsEphemeral ? {
    prompt: {
      ephemeral: [
        { key: 'viewport', text: '[Initial observation for this turn]\nPage: Billing\nPrimary CTA: Upgrade Plan' },
      ],
    },
  } : {}),
});
if (ephemeralTurn1.runId !== undefined) {
  await host.call('run.wait', { runId: ephemeralTurn1.runId, timeoutMs: 60_000 });
}
const { input: ephemeralTurn2 } = await host.call('input.submit', {
  requestId: createRequestId(),
  sessionId: ephemeralSession.id,
  text: 'And what about this page?',
  ...(supportsEphemeral ? {
    prompt: {
      ephemeral: [
        { key: 'viewport', text: '[Initial observation for this turn]\nPage: Invoices\nTable rows: 3' },
      ],
    },
  } : {}),
});
if (ephemeralTurn2.runId !== undefined) {
  await host.call('run.wait', { runId: ephemeralTurn2.runId, timeoutMs: 60_000 });
}
await host.call('session.create', {
  requestId: createRequestId(),
  policy: {
    prompt: {
      // @ts-expect-error SessionPolicy.prompt forbids per-Run ephemeral entries.
      ephemeral: [{ key: 'viewport', text: 'forbidden' }],
    },
  },
});
await host.call('session.policy.update', {
  requestId: createRequestId(),
  sessionId: ephemeralSession.id,
  policy: {
    prompt: {
      // @ts-expect-error session.policy.update forbids per-Run ephemeral entries.
      ephemeral: [{ key: 'viewport', text: 'forbidden' }],
    },
  },
});
await host.call('input.submit', {
  requestId: createRequestId(),
  sessionId: ephemeralSession.id,
  text: 'Invalid kind',
  prompt: {
    ephemeral: [
      // @ts-expect-error prompt.ephemeral is reference-only and rejects kind/rule.
      { key: 'viewport', kind: 'rule', text: 'forbidden' },
    ],
  },
});
const { session: hostSession } = await host.call('session.create', { requestId: createRequestId(), title: 'v2 consumer' });
const settings = await host.call('session.settings.update', {
  requestId: createRequestId(),
  sessionId: hostSession.id,
  patch: { workMode: 'coding', toolMode: 'script', permissionMode: 'full-access' },
  ifRevision: 'revision',
});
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
