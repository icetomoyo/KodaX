/**
 * What every client call to the Host passes through: the call runs as its
 * requester, a draining Host refuses new mutations, a client that asked to
 * exit starts no new work, and a connected client counts toward the Host's
 * lifetime.
 */
import { sideRequester } from '../side-chat.js';
import type { RuntimeDaemonClientSnapshot } from '../sdk-runtime.js';
import type { RuntimeClientLifecycleController } from './client-lifecycle.js';
import type { RuntimeDaemonManagementController } from './management.js';

/** Whom a call acts for, and the Host-wide services that see it. */
export interface HostCallContext {
  /** The client instance, which owns the work it starts. */
  readonly principalId: string;
  /** Whom the connection speaks for; undefined when it speaks for nobody. */
  readonly subject: string | undefined;
  readonly management?: Pick<RuntimeDaemonManagementController, 'runMutation'>;
  readonly clientLifecycle?: Pick<RuntimeClientLifecycleController, 'admit'>;
}

/** Operations that mutate Host or reverse-bridge state and must settle before a draining Host stops. */
const DRAINING_SENSITIVE_OPERATIONS: ReadonlySet<string> = new Set([
  'invocations.executeCommand',
  'invocations.startReview',
  'invocations.startAgentsLean',
  'invocations.prepareSkill',
  'invocations.prepareReview',
  'runtime.shutdown',
  'daemon.stop',
  'memory.remember',
  'memory.forgetRef',
  'memory.approveProposal',
  'memory.rejectProposal',
  'memory.rebuild',
  'memory.ensureOpenTarget',
  'session.goal.create',
  'session.goal.pause',
  'session.goal.resume',
  'session.goal.clear',
  'session.goal.charge',
  'session.create',
  'session.policy.update',
  'session.promote',
  'session.side.open',
  'session.fork',
  'session.recover',
  'session.notice.append',
  'session.rewind',
  'session.identityAlias.confirm',
  'session.active_entry.set',
  'session.activeEntry.set',
  'session.lineage.label',
  'session.compact',
  'session.archive',
  'session.unarchive',
  'session.cancel',
  'session.delete',
  'session.settings.update',
  'session.settings.updateVersioned',
  'input.submit',
  'input.withdraw',
  'run.start',
  'run.recover',
  'run.input.submit',
  'run.abort',
  'run.model.set',
  'run.provider.set',
  'run.reasoning.set',
  'run.setModel',
  'run.setProvider',
  'run.setReasoning',
  'permission.grants.revoke',
  'interaction.respond',
  'workflow.pause',
  'workflow.resume',
  'workflow.stop',
  'workflow.start',
  'config.patch',
  'config.reload',
  'provider.custom.upsert',
  'provider.custom.remove',
  'mcp.server.upsert',
  'mcp.server.delete',
  'mcp.server.remove',
  'mcp.server.reload',
  'extension.reload',
  'artifact.create',
  'artifact.delete',
  'agentRegistrations.upsert',
  'agentRegistrations.setEnabled',
  'agentRegistrations.remove',
  'agents.spawn',
  'agents.send',
  'agents.followup',
  'agents.interrupt',
  'credential.register',
  'credential.revoke',
  'credential.supply',
  'host_tool.register',
  'host_tool.revoke',
  'host_tool.complete',
]);

/** Whether an engine operation mutates Host state and therefore must settle before draining completes. */
export function isDrainingSensitiveHostOperation(method: string): boolean {
  return DRAINING_SENSITIVE_OPERATIONS.has(method);
}

/** The operations that start work owned by the calling client. A client that asked to exit may start none of them. */
const CLIENT_WORK: ReadonlySet<string> = new Set([
  'input.submit', 'run.start', 'run.recover', 'run.input.submit', 'workflow.start', 'agents.spawn', 'agents.followup',
  'session.compact', 'invocations.executeCommand', 'invocations.startReview', 'invocations.startAgentsLean',
  'credential.register', 'host_tool.register',
]);

/**
 * Runs one client call. A mutation is held open so a stopping Host waits for it
 * and a draining one refuses it; stopping is the one mutation that cannot be
 * held, since it waits for the others.
 */
export function runHostCall<T>(context: HostCallContext, method: string, effect: () => Promise<T>): Promise<T> {
  const { management, clientLifecycle, principalId, subject } = context;
  const held = management !== undefined && isDrainingSensitiveHostOperation(method)
    && method !== 'daemon.stop' && method !== 'runtime.shutdown';
  const execute = (): Promise<T> => sideRequester.run({ principalId, subject },
    () => held ? management.runMutation(method, effect) : effect());
  return clientLifecycle !== undefined && CLIENT_WORK.has(method) ? clientLifecycle.admit(principalId, execute) : execute();
}

/**
 * Settles with the call, or rejects as soon as the client gives it up. Only a
 * read is given up this way: a mutation must settle before it is answered.
 */
export function raceCancellation<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  const cancelled = (): unknown => signal.reason ?? Object.assign(new Error('Runtime daemon request cancelled.'), { code: 'read_cancelled' });
  if (signal.aborted) return Promise.reject(cancelled());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(cancelled());
    signal.addEventListener('abort', onAbort, { once: true });
    void operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Counts a client toward the Host's lifetime, so an idle Host does not exit
 * under it. A probe only looks, so it does not count. Returns whether the client counts.
 */
export function attachHostClient(
  management: Pick<RuntimeDaemonManagementController, 'attachClient'> | undefined,
  client: RuntimeDaemonClientSnapshot,
  purpose: 'client' | 'probe' | 'startup',
  lifecycle?: 'persistent',
): boolean {
  if (management === undefined || purpose === 'probe') return false;
  management.attachClient(client, { persistent: lifecycle === 'persistent', startup: purpose === 'startup' });
  return true;
}
