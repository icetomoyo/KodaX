/**
 * What every client call to the Host passes through, whichever protocol carried
 * it: the call runs as its requester, a draining Host refuses new mutations, a
 * client that asked to exit starts no new work, and a connected client counts
 * toward the Host's lifetime. The v2 peer and the v1 dispatcher both call
 * these, so the rules live in one place while v1 remains (FEATURE_314 T06).
 */
import { sideRequester } from '../side-chat.js';
import type { RuntimeDaemonClientSnapshot } from '../sdk-runtime.js';
import type { RuntimeClientLifecycleController } from './client-lifecycle.js';
import type { RuntimeDaemonManagementController } from './management.js';
import { isRuntimeDaemonDrainingSensitiveMethod, type RuntimeDaemonMethod } from './protocol.js';

/** Whom a call acts for, and the Host-wide services that see it. */
export interface HostCallContext {
  /** The client instance, which owns the work it starts. */
  readonly principalId: string;
  /** Whom the connection speaks for; undefined when it speaks for nobody. */
  readonly subject: string | undefined;
  readonly management?: Pick<RuntimeDaemonManagementController, 'runMutation'>;
  readonly clientLifecycle?: Pick<RuntimeClientLifecycleController, 'admit'>;
}

/** The methods that start work owned by the calling client. A client that asked to exit may start none of them. */
const CLIENT_WORK = new Set<RuntimeDaemonMethod>([
  'input.submit', 'run.start', 'run.recover', 'run.input.submit', 'workflow.start', 'agents.spawn', 'agents.followup',
  'session.compact', 'invocations.executeCommand', 'invocations.startReview', 'invocations.startAgentsLean',
  'credential.register', 'host_tool.register',
]);

/**
 * Runs one client call. A mutation is held open so a stopping Host waits for it
 * and a draining one refuses it; stopping is the one mutation that cannot be
 * held, since it waits for the others.
 */
export function runHostCall<T>(context: HostCallContext, method: RuntimeDaemonMethod, effect: () => Promise<T>): Promise<T> {
  const { management, clientLifecycle, principalId, subject } = context;
  const held = management !== undefined && isRuntimeDaemonDrainingSensitiveMethod(method)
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
