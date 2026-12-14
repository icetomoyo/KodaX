/** Product SDK entry — @kodax-ai/kodax/client. */
export type {
  ClientExitReceipt, ClientHostStartupPhase, ClientStartupProgress,
  ClientCommandResult, ClientImageAttachmentContent, ClientSessionView, ClientSubmitInput,
  ClientViewItem, ClientWorkflowStartInput,
} from '@kodax-ai/coding/client-contract';
// Used by trusted Main applications to authorize execution and credential requests.
export type { KodaXClientHostAuthorization, RuntimeExecutionAuthorization } from '@kodax-ai/host/internal/client-host-authorization';
export type { RuntimeClientInfo } from '@kodax-ai/host/internal/runtime-client-info';

export { ensureKodaXHostClient, type EnsureKodaXHostClientOptions } from '@kodax-ai/host/internal/local-host-client';
export { spawnKodaXHostClient, type SpawnKodaXHostClientOptions } from '@kodax-ai/host/internal/stdio-host-client';
export { createKodaXHostClient, createRequestId } from '@kodax-ai/host/host-client';
export { connectKodaXHost, type ConnectKodaXHostOptions } from '@kodax-ai/host/internal/host-protocol/remote-host';
export type {
  KodaXHostClient, KodaXHostClientOptions, HostAnswerScope, HostCallableMethod, HostCallParams, HostCallResult,
  HostCallOptions, HostConnectionState, HostSessionObserver, HostSessionObservation, HostSessionView, HostViewChange,
  HostDocumentObserver, HostDocumentView, HostLeaseHandler, HostCredentialRequest, HostToolHandler, HostToolCall,
  HostToolCallContext, HostToolContentBlock, HostToolImageRetention, HostToolResult, HostLeaseCancel, HostLeaseCancelReason,
  HostToolReviewHandler, HostToolReviewRequest,
} from '@kodax-ai/host/host-client';
export { HostProtocolError, type HostErrorCode } from '@kodax-ai/host/host-protocol';

export { readKodaXClientExits } from '@kodax-ai/host/internal/client-exits';
