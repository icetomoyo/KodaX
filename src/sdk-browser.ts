/**
 * Browser SDK entry — @kodax-ai/kodax/browser. A v2 client of a Host on the
 * network for a web page, such as one the Host serves from `server.webRoot`.
 * No Node dependency and no schema library at run time: the Host validates
 * every request, so the types here are for the compiler only.
 */
export { connectKodaXHost, type ConnectKodaXHostOptions } from '@kodax-ai/host/internal/host-protocol/remote-host';
export { createRequestId } from '@kodax-ai/host/host-client';
export type {
  KodaXHostClient, HostCallableMethod, HostCallParams, HostCallResult, HostCallOptions,
  HostConnectionState, HostSessionObserver, HostSessionObservation, HostSessionView, HostViewChange, HostDocumentObserver, HostDocumentView,
} from '@kodax-ai/host/host-client';
export { HostProtocolError, type HostErrorCode } from '@kodax-ai/host/host-protocol';
