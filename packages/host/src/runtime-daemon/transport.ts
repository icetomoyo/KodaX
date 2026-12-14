import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';

import type { HostRpcDial } from '../host-protocol/client.js';
import { HostProtocolError, hostRpcFailure } from '../host-protocol/codec.js';
import type { RuntimeDaemonErrorCode } from './host-errors.js';
import { normalizeRuntimeDaemonProfile } from './state.js';

export interface RuntimeDaemonEndpoint {
  readonly kind: 'pipe' | 'unix';
  readonly path: string;
}

export interface RuntimeDaemonFrameParser {
  push(chunk: Buffer | string): void;
  flush(): void;
}

export interface RuntimeDaemonFrameParserOptions {
  readonly maxFrameBytes?: number;
}

export interface RuntimeDaemonSocketServerOptions {
  readonly endpoint: RuntimeDaemonEndpoint;
  readonly maxFrameBytes?: number;
  /** Bytes one connection may have queued for a client that is not reading. */
  readonly maxOutboundBytes?: number;
  /** Serves connections that speak the v2 Host protocol. */
  readonly createHostRpcPeer: (
    send: (frame: string) => void,
    disconnect: () => void,
    /** Whether the client is behind on reading what was already sent. */
    congested: () => boolean,
  ) => RuntimeDaemonFramePeer;
}

/** One end of a connection, fed whole frames as text. */
export interface RuntimeDaemonFramePeer {
  receive(frame: string): void;
  /** The client caught up on reading after the connection was congested. */
  drained?(): void;
  close(): void;
}

export interface RuntimeDaemonSocketServer {
  readonly endpoint: RuntimeDaemonEndpoint;
  connectionCount(): number;
  unref(): void;
  close(): Promise<void>;
}

export const RUNTIME_DAEMON_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const RUNTIME_DAEMON_STARTUP_TIMEOUT_MS = 60_000;
/**
 * A client that stops reading must not grow the Host without bound. Past this
 * many queued bytes the Host closes the connection; the client reconnects and
 * resyncs. The room is several maximum-size frames, so a client that reads
 * never reaches it.
 */
export const RUNTIME_DAEMON_MAX_OUTBOUND_BYTES = 8 * RUNTIME_DAEMON_MAX_FRAME_BYTES;

export class RuntimeDaemonTransportError extends Error {
  constructor(
    message: string,
    readonly code: RuntimeDaemonErrorCode,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RuntimeDaemonTransportError';
  }
}

export function isRuntimeDaemonTransportError(
  error: unknown,
): error is RuntimeDaemonTransportError {
  return error instanceof RuntimeDaemonTransportError;
}

export function defaultRuntimeDaemonEndpoint(
  profile = 'default',
  homeDir?: string,
): RuntimeDaemonEndpoint {
  const normalized = normalizeRuntimeDaemonProfile(profile);
  const scopedProfile = homeDir === undefined
    ? normalized
    : `${normalized}-${shortPathHash(path.resolve(homeDir))}`;
  if (process.platform === 'win32') {
    return {
      kind: 'pipe',
      path: `\\\\.\\pipe\\kodax-runtime-${scopedProfile}`,
    };
  }
  return {
    kind: 'unix',
    path: path.join(
      os.tmpdir(),
      `kodax-runtime-${process.getuid?.() ?? 'user'}-${scopedProfile}.sock`,
    ),
  };
}

function shortPathHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** Splits a byte stream into newline-delimited frames. */
export function createRuntimeDaemonLineParser(
  onLine: (line: string) => void,
  options: RuntimeDaemonFrameParserOptions = {},
): RuntimeDaemonFrameParser {
  let buffer = '';
  let bufferBytes = 0;
  let decoder = new StringDecoder('utf8');
  const maxFrameBytes = options.maxFrameBytes ?? RUNTIME_DAEMON_MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
    throw new Error('Runtime daemon maxFrameBytes must be a positive safe integer.');
  }
  const consumeLine = (line: string): void => {
    assertFrameSize(line, maxFrameBytes);
    if (!line.trim()) return;
    onLine(line);
  };
  const append = (text: string): void => {
    buffer += text;
    bufferBytes += Buffer.byteLength(text, 'utf8');
  };
  return {
    push(chunk) {
      if (typeof chunk === 'string') {
        append(decoder.end());
        decoder = new StringDecoder('utf8');
        append(chunk);
      } else {
        append(decoder.write(chunk));
      }
      while (true) {
        const newline = buffer.indexOf('\n');
        if (newline < 0) break;
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        const consumed = buffer.slice(0, newline + 1);
        buffer = buffer.slice(newline + 1);
        bufferBytes -= Buffer.byteLength(consumed, 'utf8');
        consumeLine(line);
      }
      assertFrameByteSize(bufferBytes, maxFrameBytes);
    },
    flush() {
      append(decoder.end());
      decoder = new StringDecoder('utf8');
      const tail = buffer.trim();
      buffer = '';
      bufferBytes = 0;
      if (tail.length > 0) consumeLine(tail);
    },
  };
}

interface RuntimeDaemonConnectOptions {
  readonly connectTimeoutMs?: number;
  readonly signal?: AbortSignal;
}

/** Connect to local IPC without sending frames or installing a protocol parser. */
export async function connectRuntimeDaemonSocket(
  endpoint: RuntimeDaemonEndpoint,
  options: RuntimeDaemonConnectOptions = {},
): Promise<net.Socket> {
  const socket = net.createConnection(endpoint.path);
  await waitForConnect(socket, options.connectTimeoutMs, options.signal);
  return socket;
}

/** Opens the link a v2 client speaks over the local endpoint. */
export function dialRuntimeDaemonHostRpc(
  endpoint: RuntimeDaemonEndpoint,
  options: RuntimeDaemonConnectOptions = {},
): HostRpcDial {
  return async (events) => {
    const socket = await connectRuntimeDaemonSocket(endpoint, options);
    const parser = createRuntimeDaemonLineParser(events.frame);
    const drop = (message: string, error: Error): void => {
      emitKodaXDiagnostic({
        source: 'runtime.daemon.transport',
        level: 'warn',
        message,
        detail: { error: error.message },
      });
      socket.destroy();
    };
    socket.on('data', (chunk) => {
      try {
        parser.push(chunk);
      } catch (error: unknown) {
        drop('Host protocol link closed: the Host sent a frame this client cannot accept.', normalizeTransportError(error));
      }
    });
    socket.on('error', error => drop('Host protocol link failed.', error));
    socket.on('close', () => events.end());
    return {
      send(frame) {
        if (!socket.destroyed) socket.write(`${frame}\n`);
      },
      close: () => socket.destroy(),
    };
  };
}

export async function createRuntimeDaemonSocketServer(
  options: RuntimeDaemonSocketServerOptions,
): Promise<RuntimeDaemonSocketServer> {
  const maxOutboundBytes = options.maxOutboundBytes ?? RUNTIME_DAEMON_MAX_OUTBOUND_BYTES;
  if (!Number.isSafeInteger(maxOutboundBytes)
    || maxOutboundBytes < (options.maxFrameBytes ?? RUNTIME_DAEMON_MAX_FRAME_BYTES)) {
    throw new Error('Runtime daemon maxOutboundBytes must hold at least one maximum-size frame.');
  }
  await prepareUnixSocketEndpoint(options.endpoint);

  const server = net.createServer();
  const sockets = new Set<net.Socket>();
  const peers = new Set<RuntimeDaemonFramePeer>();
  let closed = false;

  server.on('connection', (socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let rejectedFrame = false;
    let backpressured = false;

    const disconnectSlowClient = (): void => {
      const detail = { code: 'overloaded', queuedBytes: socket.writableLength, maxOutboundBytes };
      emitKodaXDiagnostic({
        source: 'runtime.daemon.transport',
        level: 'warn',
        message: 'Runtime daemon closed a connection whose client stopped reading.',
        detail,
      });
      socket.destroy(new RuntimeDaemonTransportError(
        'Runtime daemon outbound queue is full; reconnect and resync.',
        'overloaded',
        detail,
      ));
    };
    const writeFrame = (encoded: string): void => {
      if (socket.destroyed) return;
      if (!socket.write(`${encoded}\n`)) backpressured = true;
      if (socket.writableLength > maxOutboundBytes) disconnectSlowClient();
    };
    socket.on('drain', () => {
      backpressured = false;
      peer.drained?.();
    });

    // A v2 peer hangs up right after its last answer, so that answer is flushed first.
    const peer = options.createHostRpcPeer(
      writeFrame,
      () => { void endSocketAfterFlush(socket); },
      () => backpressured,
    );
    peers.add(peer);

    const parser = createRuntimeDaemonLineParser((line) => {
      peer.receive(line);
    }, { maxFrameBytes: options.maxFrameBytes });

    const rejectInvalidFrame = (error: unknown): void => {
      if (rejectedFrame) return;
      rejectedFrame = true;
      const normalized = normalizeTransportError(error);
      writeFrame(JSON.stringify(hostRpcFailure(
        null,
        new HostProtocolError('limit_exceeded', normalized.message, { reason: 'invalid_frame' }),
      )));
      socket.end();
    };
    socket.on('data', (chunk) => {
      if (rejectedFrame || closed) return;
      try {
        parser.push(chunk);
      } catch (error: unknown) {
        rejectInvalidFrame(error);
      }
    });
    socket.on('end', () => {
      try {
        parser.flush();
      } catch (error: unknown) {
        rejectInvalidFrame(error);
      }
    });
    socket.on('close', () => {
      sockets.delete(socket);
      peers.delete(peer);
      peer.close();
    });
    socket.on('error', () => {
      socket.destroy();
    });
  });

  await waitForListen(server, options.endpoint.path);
  if (options.endpoint.kind === 'unix') {
    try {
      await fs.chmod(options.endpoint.path, 0o600);
    } catch (error: unknown) {
      await closeNetServer(server);
      throw error;
    }
  }

  return {
    endpoint: options.endpoint,
    connectionCount() {
      return sockets.size;
    },
    unref() {
      server.unref();
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const peer of peers) {
        peer.close();
      }
      peers.clear();
      // end() flushes what is already queued, so a client reads its last
      // responses and notifications before the disconnect.
      await Promise.all([...sockets].map(socket => endSocketAfterFlush(socket)));
      sockets.clear();
      await closeNetServer(server);
    },
  };
}

function assertFrameSize(frame: string, maxFrameBytes: number): void {
  assertFrameByteSize(Buffer.byteLength(frame, 'utf8'), maxFrameBytes);
}

function assertFrameByteSize(actualBytes: number, maxFrameBytes: number): void {
  if (actualBytes <= maxFrameBytes) return;
  throw new RuntimeDaemonTransportError(
    `Runtime daemon frame exceeds the ${maxFrameBytes}-byte limit.`,
    'invalid_frame',
    { actualBytes, maxFrameBytes },
  );
}

function waitForConnect(socket: net.Socket, timeoutMs = 2_000, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(Object.assign(new Error('Timed out connecting to runtime daemon.'), {
        code: 'ETIMEDOUT' as const,
      }));
    }, timeoutMs);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      signal?.removeEventListener('abort', onAbort);
    };
    const onConnect = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      cleanup();
      socket.destroy();
      reject(signal?.reason);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function waitForListen(server: net.Server, endpointPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = (): void => {
      server.off('listening', onListening);
      server.off('error', onError);
    };
    const onListening = (): void => {
      cleanup();
      resolve();
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    server.once('listening', onListening);
    server.once('error', onError);
    server.listen(endpointPath);
  });
}

/** Removes a socket file a stopped process left behind. A socket something still answers on is an error. */
export async function prepareUnixSocketEndpoint(endpoint: RuntimeDaemonEndpoint): Promise<void> {
  if (endpoint.kind !== 'unix') return;
  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.stat(endpoint.path);
  } catch (error: unknown) {
    if (isNodeFileError(error) && error.code === 'ENOENT') return;
    throw error;
  }
  if (!stat.isSocket()) {
    throw new Error(`Runtime daemon Unix endpoint exists and is not a socket: ${endpoint.path}`);
  }
  if (await unixSocketAcceptsConnections(endpoint.path)) {
    throw new Error(`Runtime daemon Unix endpoint is already accepting connections: ${endpoint.path}`);
  }
  try {
    await fs.unlink(endpoint.path);
  } catch (error: unknown) {
    if (!isNodeFileError(error) || error.code !== 'ENOENT') throw error;
  }
}

function unixSocketAcceptsConnections(socketPath: string): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error(`Timed out probing runtime daemon Unix endpoint: ${socketPath}`));
    }, 250);
    timer.unref?.();
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
    };
    const onConnect = (): void => {
      cleanup();
      socket.end();
      socket.destroy();
      resolve(true);
    };
    const onError = (error: Error): void => {
      cleanup();
      socket.destroy();
      if (isNodeFileError(error) && (error.code === 'ECONNREFUSED' || error.code === 'ENOENT')) {
        resolve(false);
        return;
      }
      reject(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  });
}

/** How long a closing server waits for one client to read what is already queued for it. */
export const RUNTIME_DAEMON_CLOSE_FLUSH_MS = 2_000;

/** Ends a connection once its queued frames are flushed, or at the bound for a client that stopped reading. */
function endSocketAfterFlush(socket: net.Socket): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed) {
      resolve();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), RUNTIME_DAEMON_CLOSE_FLUSH_MS);
    socket.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.end(() => socket.destroy());
  });
}

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function normalizeTransportError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isNodeFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
