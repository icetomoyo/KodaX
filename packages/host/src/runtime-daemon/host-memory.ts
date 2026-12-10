import { emitKodaXDiagnostic } from '@kodax-ai/agent';

import type { HostRpcDial, HostRpcLinkEvents } from '../host-protocol/client.js';
import { HOST_CLOSE_CODES } from '../host-protocol/close.js';
import { HostProtocolError, hostRpcFailure } from '../host-protocol/codec.js';
import type { RuntimeHostCore, RuntimeHostListener, RuntimeHostPeer } from './host-core.js';
import { RUNTIME_DAEMON_MAX_FRAME_BYTES, RUNTIME_DAEMON_MAX_OUTBOUND_BYTES } from './transport.js';

export interface HostMemoryTransport {
  /** Opens a link to the Host. Refused for good once the Host is closing. */
  readonly dial: HostRpcDial;
  readonly listener: RuntimeHostListener;
}

interface MemoryLink {
  readonly peer: RuntimeHostPeer;
  /** Ends the link after what the Host already sent, with the close the client is told. */
  end(close?: { readonly code: number; readonly reason: string }): void;
}

/**
 * Connections from the Host's own process. They carry the same text frames as
 * IPC, under the same frame limit, and only the Host's creator can open them,
 * so each one is the owner without a credential.
 */
export function createHostMemoryTransport(core: RuntimeHostCore): HostMemoryTransport {
  const links = new Set<MemoryLink>();
  let refusing = false;
  const dial: HostRpcDial = async (events) => {
    if (refusing) {
      // An in-process Host does not come back after it closes, so the client stops instead of retrying.
      throw new HostProtocolError('unavailable', 'This Host has closed.', { reason: 'host_closed', retryable: false });
    }
    const link = openMemoryLink(core, events, () => links.delete(link));
    links.add(link);
    return {
      send: frame => { link.deliver(frame); },
      // The client is gone, so nothing still queued for it is delivered.
      close: () => link.abort(),
    };
  };
  return {
    dial,
    listener: {
      drain() {
        refusing = true;
        for (const link of links) link.peer.draining();
      },
      async close() {
        refusing = true;
        for (const link of [...links]) link.end();
      },
    },
  };
}

function openMemoryLink(
  core: RuntimeHostCore,
  events: HostRpcLinkEvents,
  forget: () => void,
): MemoryLink & { deliver(frame: string): void; abort(): void } {
  let ended = false;
  let outbound: string[] = [];
  let queuedBytes = 0;
  let congested = false;
  let flushing: ReturnType<typeof setImmediate> | undefined;
  let closeAfterFlush: { readonly code: number; readonly reason: string } | null | undefined;

  const finish = (close: { readonly code: number; readonly reason: string } | null): void => {
    ended = true;
    outbound = [];
    queuedBytes = 0;
    forget();
    peer.close();
    events.end(close ?? undefined);
  };
  const flush = (): void => {
    flushing = undefined;
    const frames = outbound;
    outbound = [];
    queuedBytes = 0;
    for (const frame of frames) {
      if (ended) return;
      events.frame(frame);
    }
    if (ended) return;
    if (closeAfterFlush !== undefined) {
      finish(closeAfterFlush);
      return;
    }
    if (congested) {
      congested = false;
      peer.drained?.();
    }
  };
  const schedule = (): void => {
    flushing ??= setImmediate(flush);
  };
  const toClient = (frame: string): void => {
    if (ended || closeAfterFlush !== undefined) return;
    const bytes = Buffer.byteLength(frame, 'utf8');
    if (bytes > RUNTIME_DAEMON_MAX_FRAME_BYTES) {
      // The IPC client drops such a link too; the frame limit is the same on every transport.
      emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn',
        message: 'Host protocol link closed: the Host sent a frame larger than the frame limit.', detail: { bytes } });
      end(null);
      return;
    }
    outbound.push(frame);
    queuedBytes += bytes;
    if (queuedBytes > RUNTIME_DAEMON_MAX_FRAME_BYTES) congested = true;
    if (queuedBytes > RUNTIME_DAEMON_MAX_OUTBOUND_BYTES) {
      emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn',
        message: 'Runtime daemon closed a connection whose client stopped reading.', detail: { queuedBytes } });
      outbound = [];
      queuedBytes = 0;
      end({ code: HOST_CLOSE_CODES.overloaded, reason: 'overloaded' });
      return;
    }
    schedule();
  };
  const end = (close?: { readonly code: number; readonly reason: string } | null): void => {
    if (ended || closeAfterFlush !== undefined) return;
    closeAfterFlush = close ?? null;
    schedule();
  };
  const peer = core.attach({
    transportProvesOwner: true,
    send: toClient,
    // Like a socket, the link ends after the last answer the Host sent.
    disconnect: reason => end({ code: HOST_CLOSE_CODES[reason], reason }),
    congested: () => congested,
  });
  return {
    peer,
    end,
    abort() {
      if (ended) return;
      if (flushing !== undefined) clearImmediate(flushing);
      flushing = undefined;
      finish(null);
    },
    deliver(frame) {
      if (ended || closeAfterFlush !== undefined) return;
      if (Buffer.byteLength(frame, 'utf8') > RUNTIME_DAEMON_MAX_FRAME_BYTES) {
        toClient(JSON.stringify(hostRpcFailure(null, new HostProtocolError('limit_exceeded',
          `Host protocol frame exceeds ${RUNTIME_DAEMON_MAX_FRAME_BYTES} bytes.`, { reason: 'invalid_frame' }))));
        end(null);
        return;
      }
      // Delivered on a later turn, as a socket would, so neither side runs inside the other's call.
      setImmediate(() => {
        if (!ended) peer.receive(frame);
      });
    },
  };
}
