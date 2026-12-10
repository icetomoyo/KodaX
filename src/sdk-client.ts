/** Product SDK entry — @kodax-ai/kodax/client. */
import type { ClientExitReceipt } from '@kodax-ai/coding/client-contract';
import path from 'node:path';
import { KODAX_DIR } from '@kodax-ai/repl';
import { listRuntimeDaemonSlots, resolveRuntimeDaemonPathsFromConfigHome } from './runtime-daemon/state.js';
import { runtimeClientPrincipal, readExitReceipts, verifyExitReceipt } from './runtime-daemon/client-lifecycle.js';
import type { RuntimeClientInfo } from './runtime-client-info.js';

export type * from '@kodax-ai/coding/client-contract';
export { createExecutionProfile } from './execution-profile.js';
export type {
  KodaXClientHostAuthorization, KodaXClientHostServices, KodaXClientExecutionRequest, RuntimeExecutionAuthorization, KodaXClientWorkflowHostPolicy,
  RuntimeExecutionProfile, RuntimeExecutionProfileSource, RuntimeDefaultSkill,
  RuntimeBusinessBinding, RuntimeExecutionBindingSnapshot, RuntimeExecutionBindingRequest,
  RuntimeExecutionBindingResolver, RuntimeExecutionBindingService,
} from './client-host-authorization.js';
export type { RuntimeClientInfo } from './runtime-client-info.js';

export { ensureKodaXHostClient, type EnsureKodaXHostClientOptions } from './local-host-client.js';
export { spawnKodaXHostClient, type SpawnKodaXHostClientOptions } from './stdio-host-client.js';
export { createKodaXHostClient, createRequestId } from './host-protocol/host-client.js';
export { connectKodaXHost, type ConnectKodaXHostOptions } from './host-protocol/remote-host.js';
export type {
  KodaXHostClient, KodaXHostClientOptions, HostAnswerScope, HostCallableMethod, HostCallParams, HostCallResult,
  HostCallOptions, HostConnectionState, HostSessionObserver, HostSessionObservation, HostSessionView, HostViewChange,
  HostDocumentObserver, HostDocumentView, HostLeaseHandler, HostCredentialRequest, HostToolHandler, HostToolCall,
  HostToolCallContext, HostToolResult, HostLeaseCancel, HostLeaseCancelReason,
  HostToolReviewHandler, HostToolReviewRequest,
} from './host-protocol/host-client.js';
export { HostProtocolError, type HostErrorCode } from './host-protocol/codec.js';

/** Offline recovery query. Does not connect, start a Host, replay work, or clean Space resources. */
export async function readKodaXClientExits(options: {
  readonly homeDir?: string; readonly clientInfo: RuntimeClientInfo;
}): Promise<readonly ClientExitReceipt[]> {
  const { instanceId, instanceSecret } = options.clientInfo;
  if (!instanceId || !/^[A-Za-z0-9_.:-]{4,160}$/.test(instanceId) || !instanceSecret
    || instanceSecret.length < 32 || instanceSecret.length > 512) throw new Error('Exit recovery requires the original stable client identity and secret.');
  const configHome = options.homeDir === undefined ? KODAX_DIR : path.resolve(options.homeDir, '.kodax');
  const principal = runtimeClientPrincipal(instanceId, instanceSecret);
  const verified: ClientExitReceipt[] = [];
  for (const slot of listRuntimeDaemonSlots(configHome)) {
    const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, slot);
    for (const receipt of readExitReceipts(paths, principal)) verified.push(await verifyExitReceipt(paths, receipt));
  }
  return verified;
}
