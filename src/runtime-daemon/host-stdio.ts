import { Writable, type Readable } from 'node:stream';

import { emitKodaXDiagnostic } from '@kodax-ai/agent';

import type { HostRpcDial } from '../host-protocol/client.js';
import { HostProtocolError, hostRpcFailure } from '../host-protocol/codec.js';
import type { RuntimeHostCore, RuntimeHostListener } from './host-core.js';
import { createRuntimeDaemonLineParser, RUNTIME_DAEMON_MAX_OUTBOUND_BYTES } from './transport.js';

export interface HostStdioConnection {
  readonly listener: RuntimeHostListener;
  /** Settles once the link is over and what the Host sent has been flushed. */
  readonly ended: Promise<void>;
}

/**
 * Serves one v2 connection over a stream pair, one JSON frame per line: the
 * stdio binding. Only the process that started this one holds the other ends,
 * so the connection is the owner without a credential. The binding has no
 * close codes; the end of the output is the end of the link.
 */
export function attachHostStdio(core: RuntimeHostCore, input: Readable, output: Writable): HostStdioConnection {
  let ended = false;
  let resolveEnded: () => void = () => undefined;
  const endedPromise = new Promise<void>((resolve) => { resolveEnded = resolve; });
  // Past a patched `write`, such as one that sends stray console output elsewhere.
  const write = (text: string): void => { Writable.prototype.write.call(output, text, 'utf8', undefined); };

  const finish = (): void => {
    if (ended) return;
    ended = true;
    input.off('data', onData).off('end', onEnd).off('error', finish);
    output.off('drain', onDrain).off('error', finish);
    peer.close();
    output.end(() => resolveEnded());
  };
  const refuse = (error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    write(`${JSON.stringify(hostRpcFailure(null, new HostProtocolError('limit_exceeded', message, { reason: 'invalid_frame' })))}\n`);
    finish();
  };
  const parser = createRuntimeDaemonLineParser(line => peer.receive(line));
  const onData = (chunk: Buffer | string): void => {
    try { parser.push(chunk); } catch (error: unknown) { refuse(error); }
  };
  const onEnd = (): void => {
    try { parser.flush(); } catch (error: unknown) { refuse(error); return; }
    finish();
  };
  const onDrain = (): void => { peer.drained?.(); };

  const peer = core.attach({
    transportProvesOwner: true,
    send: (frame) => {
      if (ended) return;
      write(`${frame}\n`);
      if (output.writableLength > RUNTIME_DAEMON_MAX_OUTBOUND_BYTES) {
        emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn',
          message: 'Runtime daemon closed a connection whose client stopped reading.', detail: { queuedBytes: output.writableLength } });
        finish();
      }
    },
    disconnect: finish,
    congested: () => output.writableNeedDrain,
  });
  input.on('data', onData).on('end', onEnd).on('error', finish);
  output.on('drain', onDrain).on('error', finish);
  return {
    listener: {
      drain: () => { if (!ended) peer.draining(); },
      close: async () => {
        finish();
        await endedPromise;
      },
    },
    ended: endedPromise,
  };
}

/**
 * Opens the link to a Host serving the stdio binding: `fromHost` is its
 * output, `toHost` its input. The link ends when the output ends or `gone`
 * settles, such as when the Host's process exits.
 */
export function dialHostStdio(fromHost: Readable, toHost: Writable, gone?: Promise<unknown>): HostRpcDial {
  return async (events) => {
    let open = true;
    const parser = createRuntimeDaemonLineParser(events.frame);
    const end = (): void => {
      if (!open) return;
      open = false;
      fromHost.off('data', onData).off('end', end).off('close', end).off('error', end);
      toHost.off('error', end);
      events.end();
    };
    const onData = (chunk: Buffer | string): void => {
      try {
        parser.push(chunk);
      } catch (error: unknown) {
        emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn',
          message: 'Host protocol link closed: the Host sent a frame this client cannot accept.',
          detail: { error: error instanceof Error ? error.message : String(error) } });
        end();
        toHost.end();
      }
    };
    fromHost.on('data', onData).on('end', end).on('close', end).on('error', end);
    toHost.on('error', end);
    void gone?.then(end, end);
    return {
      send(frame) {
        if (open && !toHost.writableEnded) toHost.write(`${frame}\n`);
      },
      close() {
        end();
        if (!toHost.writableEnded) toHost.end();
      },
    };
  };
}
