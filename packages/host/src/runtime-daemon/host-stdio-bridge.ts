import type { Socket } from 'node:net';
import { type Readable, Writable } from 'node:stream';

import type { LocalHostEndpoint } from '../host-launcher.js';
import { HostProtocolError, hostRpcFailure, parseHostRpcFrame, type HostRpcRequest } from '../host-protocol/codec.js';
import {
  connectRuntimeDaemonSocket,
  createRuntimeDaemonLineParser,
  isRuntimeDaemonTransportError,
  RUNTIME_DAEMON_CLOSE_FLUSH_MS,
  RUNTIME_DAEMON_MAX_FRAME_BYTES,
  RUNTIME_DAEMON_STARTUP_TIMEOUT_MS,
} from './transport.js';

interface HostStdioBridgeOptions {
  readonly input: Readable;
  readonly output: Writable;
  readonly stderr: Writable;
  readonly signal?: AbortSignal;
  readonly startupTimeoutMs?: number;
  readonly ensureEndpoint: (budget: { signal: AbortSignal; startupTimeoutMs: number }) =>
    Promise<Pick<LocalHostEndpoint, 'endpoint' | 'hostId' | 'token'>>;
}

/** One stdio client owns one IPC connection. Only initialize needs translation. */
export function bridgeHostStdio(options: HostStdioBridgeOptions): Promise<0 | 1> {
  const { input, output } = options;
  const deadline = Date.now() + (options.startupTimeoutMs ?? RUNTIME_DAEMON_STARTUP_TIMEOUT_MS);
  let mayRetry = true;
  const controller = new AbortController();
  let state: 'starting' | 'handshaking' | 'passthrough' | 'closed' = 'starting';
  let socket: Socket | undefined;
  let token: string | undefined;
  const buffered: string[] = [];
  let startupBufferedBytes = 0;
  // Keep one size per request. A client may pipeline a corrected initialize with the same id.
  const pending = new Map<HostRpcRequest['id'], number[]>();
  let pendingInitializeBytes = 0;

  let opening: Promise<void> | undefined;
  let flush: NodeJS.Timeout | undefined;
  return new Promise(resolve => {
    function clearPending(): void {
      pending.clear();
      pendingInitializeBytes = 0;
    }

    function finish(code: 0 | 1): void {
      if (state === 'closed') return;
      state = 'closed';
      token = undefined;
      buffered.length = 0;
      startupBufferedBytes = 0;
      clearPending();
      options.signal?.removeEventListener('abort', onAbort);
      controller.abort();
      clearTimeout(flush);
      input.pause().off('data', onInput).off('end', onEnd).off('error', linkFailed);
      output.off('drain', onDrain);
      socket?.destroy();
      // Aborting the launcher returns after it has reaped any uncommitted candidate.
      const settled = (): void => {
        output.off('error', linkFailed);
        resolve(opening ? opening.then(() => code) : code);
      };
      if (output.destroyed) return settled();
      const timeout = setTimeout(settled, RUNTIME_DAEMON_CLOSE_FLUSH_MS);
      output.end(() => {
        clearTimeout(timeout);
        settled();
      });
    }

    function linkFailed(): void {
      if (state === 'closed') return;
      options.stderr.write('[Error] The local Host bridge connection failed.\n');
      finish(1);
    }

    function onAbort(): void {
      finish(0);
    }

    function send(line: string): void {
      if (mayRetry) buffered.length = 0;
      mayRetry = false;
      // CLI redirects stray stdout writes to stderr.
      if (!Writable.prototype.write.call(output, line + '\n', 'utf8', undefined)) socket?.pause();
    }

    function onDrain(): void {
      socket?.resume();
    }

    function refuse(id: HostRpcRequest['id'] | null, error: HostProtocolError): void {
      if (state === 'closed') return;
      send(JSON.stringify(hostRpcFailure(id, error)));
      finish(1);
    }

    function invalidFrame(): void {
      refuse(null, new HostProtocolError('limit_exceeded', 'Frame exceeds the 8 MiB limit.', { reason: 'invalid_frame' }));
    }

    function handshakeRequest(line: string): string | void {
      const frame = parseHostRpcFrame(line);
      if ((frame.kind !== 'request' && frame.kind !== 'notification') || frame.message.method !== 'initialize') return line;
      if (frame.message.params && Object.hasOwn(frame.message.params, 'auth')) {
        const id = frame.kind === 'request' ? frame.message.id : null;
        return refuse(id, new HostProtocolError('unauthorized', 'Stdio cannot supply credentials.', {
          reason: 'unsupported_auth_scheme',
        }));
      }
      if (frame.kind !== 'request') return line;
      const size = Buffer.byteLength(line);
      const sizes = pending.get(frame.message.id);
      if (sizes) sizes.push(size);
      else pending.set(frame.message.id, [size]);
      if (!socket) return line;
      pendingInitializeBytes += size;
      if (pendingInitializeBytes > RUNTIME_DAEMON_MAX_FRAME_BYTES) return invalidFrame();
      // Replay only unauthenticated initialize frames, in their original order.
      if (mayRetry) buffered.push(line);
      const authenticated = JSON.stringify({ ...frame.message, params: { ...frame.message.params, auth: { scheme: 'ipc', token } } });
      if (Buffer.byteLength(authenticated) > RUNTIME_DAEMON_MAX_FRAME_BYTES) return invalidFrame();
      return authenticated;
    }

    function forward(raw: string): void {
      if (state === 'closed') return;
      const line = state === 'passthrough' ? raw : handshakeRequest(raw);
      if (line === undefined) return;
      if (!socket) {
        // Pause as soon as we have an initialize. The current chunk can contain more lines.
        startupBufferedBytes += Buffer.byteLength(line);
        if (startupBufferedBytes > RUNTIME_DAEMON_MAX_FRAME_BYTES) {
          return refuse(null, new HostProtocolError('limit_exceeded', 'Startup input is full.', { reason: 'invalid_frame' }));
        }
        buffered.push(line);
        if (pending.size || startupBufferedBytes >= input.readableHighWaterMark) input.pause();
        return;
      }
      if (!socket.write(line + '\n')) input.pause();
    }

    const upstream = createRuntimeDaemonLineParser(forward);
    const onInput = (chunk: Buffer | string): void => consume(upstream, chunk);

    function consume(parser: typeof upstream, chunk?: Buffer | string): void {
      try {
        if (chunk === undefined) parser.flush();
        else parser.push(chunk);
      } catch (error: unknown) {
        if (isRuntimeDaemonTransportError(error)) invalidFrame();
        else linkFailed();
      }
    }

    function endInput(): void {
      if (!socket || state === 'closed') return;
      socket.end();
      flush = setTimeout(() => finish(0), RUNTIME_DAEMON_CLOSE_FLUSH_MS);
    }

    function onEnd(): void {
      consume(upstream);
      if (state === 'starting' && !buffered.length) finish(0);
      else endInput();
    }

    // Before the first visible reply, the endpoint may have rotated. Only
    // replay unauthenticated initializes, never an operation whose outcome is unknown.
    function retry(): boolean {
      if (!mayRetry || Date.now() >= deadline || state === 'closed') return false;
      mayRetry = false;
      clearTimeout(flush);
      input.pause();
      socket?.destroy();
      if (socket) {
        // After a dial, only pending initializes remain buffered for replay.
        startupBufferedBytes = pendingInitializeBytes;
        pendingInitializeBytes = 0;
      }
      socket = token = undefined;
      state = 'starting';
      opening = open().catch(launchFailed);
      return true;
    }

    function handshakeReply(line: string, hostId: string): void {
      const frame = parseHostRpcFrame(line);
      if (frame.kind === 'failure' && frame.message.id !== null && pending.has(frame.message.id)
          && frame.message.error.data?.kodaxCode === 'unauthorized') {
        if (!retry()) launchFailed(new HostProtocolError('unauthorized', 'IPC authentication failed.', {
          reason: 'invalid_token',
        }), frame.message.id);
        return;
      }
      if (token !== undefined && line.includes(token)) return launchFailed(new Error('Invalid handshake response.'));
      if (frame.kind !== 'failure' && frame.kind !== 'success') return send(line);
      const id = frame.message.id;
      if (id === null) return send(line);
      const sizes = pending.get(id);
      if (!sizes) return send(line);
      if (frame.kind === 'failure') {
        pendingInitializeBytes -= sizes.shift()!;
        if (!sizes.length) pending.delete(id);
        return send(line);
      }
      const host = frame.message.result.host;
      if (!host || typeof host !== 'object' || !('id' in host) || host.id !== hostId) {
        if (!retry()) launchFailed(new HostProtocolError('unavailable', 'Host changed.', { reason: 'host_unhealthy' }), id);
        return;
      }
      token = undefined;
      clearPending();
      state = 'passthrough';
      send(line);
    }

    function attach(link: Socket, hostId: string): void {
      socket = link;
      state = 'handshaking';
      const downstream = createRuntimeDaemonLineParser(line => {
        if (socket !== link || state === 'closed') return;
        if (state === 'handshaking') return handshakeReply(line, hostId);
        send(line);
      });
      link.on('error', () => { if (socket === link) linkFailed(); });
      link.on('close', () => { if (socket === link) linkFailed(); });
      link.on('drain', () => {
        if (socket === link && state !== 'closed') input.resume();
      });
      link.on('data', chunk => consume(downstream, chunk));
      link.on('end', () => {
        consume(downstream);
        if (socket === link) finish(0);
      });
      startupBufferedBytes = 0;
      clearPending();
      for (const line of buffered.splice(0)) forward(line);
      if (input.readableEnded) endInput();
      else if (!link.destroyed && !link.writableNeedDrain) input.resume();
    }

    function remaining(): number {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new HostProtocolError('unavailable', 'Host startup timed out.', { reason: 'startup_timeout' });
      return ms;
    }

    async function open(): Promise<void> {
      const signal = controller.signal;
      const target = await options.ensureEndpoint({ signal, startupTimeoutMs: remaining() });
      signal.throwIfAborted();
      token = target.token;
      const link = await connectRuntimeDaemonSocket(target.endpoint, {
        signal, connectTimeoutMs: remaining(),
      });
      if (signal.aborted) link.destroy();
      else attach(link, target.hostId);
    }

    function launchFailed(error: unknown, id = pending.keys().next().value): void {
      if (state === 'closed') return;
      if (error instanceof Error && 'code' in error &&
          (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') && retry()) return;
      // Startup errors may include diagnostics from another process. Only expose structured fields.
      const cause = error instanceof HostProtocolError ? error : undefined;
      const reason = cause?.reason ?? 'connect_failed';
      const message = `Cannot reach the local Host (${reason}).`;
      options.stderr.write(`[Error] ${message}\n`);
      if (id !== undefined) refuse(id, new HostProtocolError(cause?.kodaxCode ?? 'unavailable', message, {
        reason, retryable: cause?.retryable,
      }));
      else finish(1);
    }

    if (options.signal?.aborted) return onAbort();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    output.on('drain', onDrain).on('error', linkFailed);
    input.on('data', onInput).on('end', onEnd).on('error', linkFailed);
    opening = open().catch(launchFailed);
  });
}
