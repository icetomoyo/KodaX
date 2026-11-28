import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';

import type { RuntimeSubscription } from '../sdk-runtime.js';
import type {
  RuntimeDaemonClientTransport,
  RuntimeDaemonDisconnectCode,
  RuntimeDaemonTransportLifecycleState,
} from './client.js';
import {
  createRuntimeDaemonErrorResponse,
  createRuntimeDaemonNotification,
  createRuntimeDaemonRequest,
  isRuntimeDaemonErrorResponse,
  isRuntimeDaemonRequest,
  isRuntimeDaemonNotification,
  isRuntimeDaemonSuccessResponse,
  parseRuntimeDaemonFrame,
  type RuntimeDaemonFrame,
  type RuntimeDaemonNotification,
  type RuntimeDaemonErrorCode,
} from './protocol.js';
import type { RuntimeDaemonDispatcher } from './server.js';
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
  readonly createDispatcher: (
    notify: (notification: RuntimeDaemonNotification) => void,
    disconnect: () => void,
  ) => RuntimeDaemonDispatcher;
}

export interface RuntimeDaemonSocketServer {
  readonly endpoint: RuntimeDaemonEndpoint;
  connectionCount(): number;
  unref(): void;
  close(): Promise<void>;
}

export interface RuntimeDaemonSocketClientTransportOptions {
  readonly connectTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly maxFrameBytes?: number;
}

export const RUNTIME_DAEMON_MAX_FRAME_BYTES = 8 * 1024 * 1024;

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

/** Pending RPC failure enriched with the same facts published by the lifecycle stream. */
export class RuntimeDaemonDisconnectError extends Error {
  constructor(
    message: string,
    readonly code: RuntimeDaemonDisconnectCode,
    readonly connectionId: string,
    readonly reconnectable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'RuntimeDaemonDisconnectError';
  }
}

export function isRuntimeDaemonDisconnectError(
  error: unknown,
): error is RuntimeDaemonDisconnectError {
  return error instanceof RuntimeDaemonDisconnectError;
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

export function createRuntimeDaemonFrameParser(
  onFrame: (frame: RuntimeDaemonFrame) => void,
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
    onFrame(parseRuntimeDaemonFrame(line));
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

export async function createRuntimeDaemonSocketClientTransport(
  endpoint: RuntimeDaemonEndpoint,
  options: RuntimeDaemonSocketClientTransportOptions = {},
): Promise<RuntimeDaemonClientTransport> {
  options.signal?.throwIfAborted();
  const socket = net.createConnection(endpoint.path);
  socket.setEncoding('utf8');
  const socketClosed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
  });

  await waitForConnect(socket, options.connectTimeoutMs, options.signal);

  const maxFrameBytes = options.maxFrameBytes ?? RUNTIME_DAEMON_MAX_FRAME_BYTES;
  let closed = false;
  const clientInstanceId = `transport_${randomUUID().replace(/-/g, '')}`;
  const clientInstanceSecret = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '');
  const connectionId = `connection_${randomUUID().replace(/-/g, '')}`;
  const listeners = new Set<(notification: RuntimeDaemonNotification) => void>();
  const lifecycleListeners = new Set<Parameters<NonNullable<
    RuntimeDaemonClientTransport['subscribeLifecycle']
  >>[0]>();
  let lifecycleState: RuntimeDaemonTransportLifecycleState = {
    state: 'connected' as const,
    connectionId,
    reconnectable: false,
  };
  let disconnectError: RuntimeDaemonDisconnectError | undefined;
  const disconnect = (
    code: RuntimeDaemonDisconnectCode,
    reason: string,
    reconnectable: boolean,
    cause?: Error,
  ): RuntimeDaemonDisconnectError => {
    if (disconnectError !== undefined) return disconnectError;
    disconnectError = new RuntimeDaemonDisconnectError(
      reason,
      code,
      connectionId,
      reconnectable,
      cause === undefined ? undefined : { cause },
    );
    lifecycleState = {
      state: 'disconnected',
      connectionId,
      code,
      reason,
      reconnectable,
    };
    for (const listener of lifecycleListeners) {
      try {
        listener(lifecycleState);
      } catch {
        emitKodaXDiagnostic({
          source: 'runtime.daemon.transport',
          level: 'warn',
          message: 'Runtime transport lifecycle listener failed.',
        });
      }
    }
    return disconnectError;
  };
  const pending = new Map<string, {
    readonly resolve: (value: unknown) => void;
    readonly reject: (error: Error) => void;
    readonly cleanup: () => void;
  }>();
  let supportsRequestLifecycle = false;
  const sendRequestLifecycleFrame = (
    method: 'request.cancel' | 'request.ack',
    requestId: string,
  ): void => {
    if (!supportsRequestLifecycle || closed || socket.destroyed) return;
    const prefix = method === 'request.ack' ? 'ack' : 'cancel';
    const controlFrame = createRuntimeDaemonRequest(
      `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      method,
      { requestId },
    );
    socket.write(`${JSON.stringify(controlFrame)}\n`);
  };
  const parser = createRuntimeDaemonFrameParser((frame) => {
    if (isRuntimeDaemonSuccessResponse(frame)) {
      const item = pending.get(frame.id);
      if (item) {
        pending.delete(frame.id);
        item.cleanup();
        if (runtimeDaemonSupportsRequestLifecycle(frame.result)) {
          supportsRequestLifecycle = true;
        }
        sendRequestLifecycleFrame('request.ack', frame.id);
        item.resolve(frame.result);
        return;
      }
      // A result for a request this side no longer tracks means its reader
      // already abandoned it; the hygiene cancel lets the server free the
      // in-flight record and any subscriptions it created. The result itself
      // is dropped — request lifecycle frames are transport control only.
      if (frame.id.startsWith('req_')) {
        sendRequestLifecycleFrame('request.cancel', frame.id);
      }
      return;
    }
    if (isRuntimeDaemonErrorResponse(frame)) {
      if (!frame.id) return;
      const item = pending.get(frame.id);
      if (item) {
        pending.delete(frame.id);
        item.cleanup();
        item.reject(new RuntimeDaemonTransportError(
          frame.error.message,
          frame.error.code,
          frame.error.data,
        ));
      }
      return;
    }
    if (isRuntimeDaemonNotification(frame)) {
      for (const listener of listeners) {
        try {
          listener(frame);
        } catch {
          emitKodaXDiagnostic({
            source: 'runtime.daemon.transport',
            level: 'warn',
            message: 'Runtime transport notification listener failed.',
          });
        }
      }
    }
  }, { maxFrameBytes: options.maxFrameBytes });

  socket.on('data', (chunk) => {
    try {
      parser.push(chunk);
    } catch (error: unknown) {
      closed = true;
      const normalized = normalizeTransportError(error);
      const disconnected = disconnect(
        'invalid_frame',
        normalized.message,
        true,
        normalized,
      );
      rejectPending(pending, disconnected);
      socket.destroy(normalized);
    }
  });
  socket.on('close', () => {
    closed = true;
    const error = disconnect(
      'protocol_closed',
      'Runtime daemon transport closed.',
      true,
    );
    rejectPending(pending, error);
  });
  socket.on('error', (error) => {
    closed = true;
    const disconnected = disconnect('transport_error', error.message, true, error);
    rejectPending(pending, disconnected);
  });

  return {
    request(method, params, control) {
      if (closed) {
        return Promise.reject(disconnectError ?? new RuntimeDaemonDisconnectError(
          'Runtime daemon transport is closed.',
          'protocol_closed',
          connectionId,
          true,
        ));
      }
      const id = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const requestParams = method === 'initialize' || method === 'runtime.initialize'
        ? withClientInstanceIdentity(params, clientInstanceId, clientInstanceSecret)
        : params;
      const frame = createRuntimeDaemonRequest(id, method, requestParams);
      let encoded: string;
      try {
        encoded = JSON.stringify(frame);
        assertFrameSize(encoded, maxFrameBytes);
      } catch (error: unknown) {
        if (isRuntimeDaemonTransportError(error)) return Promise.reject(error);
        return Promise.reject(new RuntimeDaemonTransportError(
          `Runtime daemon request params are not JSON-serializable: ${normalizeTransportError(error).message}`,
          'invalid_params',
        ));
      }
      let abort: (() => void) | undefined;
      let sent = false;
      const cleanup = (): void => {
        if (abort !== undefined) {
          control?.signal?.removeEventListener('abort', abort);
        }
      };
      const result = new Promise<unknown>((resolve, reject) => {
        const item = { resolve, reject, cleanup };
        pending.set(id, item);
        if (control?.signal !== undefined) {
          abort = () => {
            if (pending.get(id) !== item) return;
            pending.delete(id);
            cleanup();
            if (sent && !socket.destroyed) {
              sendRequestLifecycleFrame('request.cancel', id);
            }
            reject(normalizeTransportAbortReason(control.signal?.reason));
          };
          control.signal.addEventListener('abort', abort, { once: true });
          if (control.signal.aborted) abort();
        }
      });
      if (control?.signal?.aborted) return result;
      socket.write(`${encoded}\n`);
      sent = true;
      return result;
    },
    subscribe(listener) {
      listeners.add(listener);
      const subscription: RuntimeSubscription = {
        close() {
          listeners.delete(listener);
        },
      };
      return subscription;
    },
    subscribeLifecycle(listener) {
      lifecycleListeners.add(listener);
      listener(lifecycleState);
      return {
        close() {
          lifecycleListeners.delete(listener);
        },
      };
    },
    async close() {
      let flushError: Error | undefined;
      if (!closed) {
        closed = true;
        const error = disconnect(
          'client_closed',
          'Runtime daemon transport closed by client.',
          false,
        );
        try {
          parser.flush();
        } catch (error: unknown) {
          flushError = normalizeTransportError(error);
        }
        socket.end();
        socket.destroy();
        rejectPending(pending, error);
      }
      await socketClosed;
      lifecycleListeners.clear();
      if (flushError !== undefined) throw flushError;
    },
  };
}

function withClientInstanceIdentity(
  value: unknown,
  instanceId: string,
  instanceSecret: string,
): Record<string, unknown> {
  const params = asRecord(value) ?? {};
  const clientInfo = asRecord(params.clientInfo) ?? { name: 'kodax-transport' };
  return {
    ...params,
    clientInfo: {
      ...clientInfo,
      instanceId: typeof clientInfo.instanceId === 'string'
        ? clientInfo.instanceId
        : instanceId,
      instanceSecret: typeof clientInfo.instanceSecret === 'string'
        ? clientInfo.instanceSecret
        : instanceSecret,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function runtimeDaemonSupportsRequestLifecycle(value: unknown): boolean {
  const initialized = asRecord(value);
  const capabilities = asRecord(initialized?.capabilities);
  const lifecycle = asRecord(capabilities?.runLifecycleControl);
  return lifecycle !== undefined && Number.isSafeInteger(lifecycle.version)
    && Number(lifecycle?.version) >= 1
    && lifecycle.structuredStopReceipt === true
    && lifecycle.protocolCancellation === true
    && lifecycle.responseAcknowledgement === true;
}

export async function createRuntimeDaemonSocketServer(
  options: RuntimeDaemonSocketServerOptions,
): Promise<RuntimeDaemonSocketServer> {
  await prepareUnixSocketEndpoint(options.endpoint);

  const server = net.createServer();
  const sockets = new Set<net.Socket>();
  const dispatchers = new Set<RuntimeDaemonDispatcher>();
  const maxFrameBytes = options.maxFrameBytes ?? RUNTIME_DAEMON_MAX_FRAME_BYTES;
  let closed = false;

  server.on('connection', (socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let rejectedFrame = false;
    let backpressured = false;
    const pendingViews = new Map<string, RuntimeDaemonFrame>();

    const send = (frame: RuntimeDaemonFrame, requestMethod?: string): void => {
      if (socket.destroyed) return;
      // Under backpressure only session.view notifications coalesce (each view is a
      // full replacement); RPC responses and other notifications are never dropped.
      if (backpressured && frame.kind === 'notification' && frame.method === 'session.view') {
        const params = frame.params as { subscriptionId: string };
        pendingViews.set(params.subscriptionId, frame);
        return;
      }
      let encoded: string;
      try {
        encoded = JSON.stringify(frame);
      } catch (error: unknown) {
        const fallback = createRuntimeDaemonErrorResponse({
          code: 'internal_error',
          message: `Runtime daemon response is not JSON-serializable: ${normalizeTransportError(error).message}`,
        }, frame.kind === 'response' || frame.kind === 'error' ? frame.id : undefined);
        encoded = JSON.stringify(fallback);
      }
      const bytes = Buffer.byteLength(encoded, 'utf8');
      // Transport errors such as invalid_frame answer no request and stay as they are.
      if (bytes > maxFrameBytes && (frame.kind === 'notification' || requestMethod !== undefined)) {
        // The client drops its whole connection on an oversized frame, failing every
        // request on it; fail only this frame instead.
        const replacement = replaceOversizedFrame(frame, requestMethod, bytes, maxFrameBytes);
        if (!replacement) return;
        encoded = JSON.stringify(replacement);
      }
      if (!socket.write(`${encoded}\n`)) backpressured = true;
    };
    socket.on('drain', () => {
      backpressured = false;
      for (const [id, view] of pendingViews) {
        pendingViews.delete(id);
        send(view);
        if (backpressured) break;
      }
    });
    const dispatcher = options.createDispatcher(
      (notification) => send(notification),
      () => socket.destroy(),
    );
    dispatchers.add(dispatcher);
    const parser = createRuntimeDaemonFrameParser((frame) => {
      if (isRuntimeDaemonRequest(frame)) {
        void dispatcher.handle(frame).then((response) => send(response, frame.method), (error: unknown) => {
          send(createRuntimeDaemonErrorResponse({
            code: 'internal_error',
            message: normalizeTransportError(error).message,
          }));
        });
        return;
      }
      if (isRuntimeDaemonErrorResponse(frame)) {
        send(frame);
        return;
      }
      send(createRuntimeDaemonErrorResponse({
        code: 'invalid_request',
        message: 'Runtime daemon server expects request frames from clients.',
      }));
    }, { maxFrameBytes: options.maxFrameBytes });

    const rejectInvalidFrame = (error: unknown): void => {
      if (rejectedFrame) return;
      rejectedFrame = true;
      const normalized = normalizeTransportError(error);
      send(createRuntimeDaemonErrorResponse({
        code: 'invalid_frame',
        message: normalized.message,
        ...(isRuntimeDaemonTransportError(normalized) && normalized.data !== undefined
          ? { data: normalized.data }
          : {}),
      }));
      socket.end();
    };
    socket.on('data', (chunk) => {
      if (rejectedFrame) return;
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
      pendingViews.clear();
      sockets.delete(socket);
      dispatchers.delete(dispatcher);
      dispatcher.close();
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
      for (const dispatcher of dispatchers) {
        dispatcher.close();
      }
      dispatchers.clear();
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await closeNetServer(server);
    },
  };
}

/**
 * What to send instead of a frame the client could not read. A response becomes an error for its own
 * request. A dropped notification tells its subscription to read the state again; others are only logged.
 */
function replaceOversizedFrame(
  frame: RuntimeDaemonFrame,
  requestMethod: string | undefined,
  bytes: number,
  limit: number,
): RuntimeDaemonFrame | undefined {
  const method = frame.kind === 'notification' ? frame.method : requestMethod;
  const message = `Runtime daemon ${frame.kind === 'notification' ? 'notification' : 'response'} for ${method} is ${bytes} bytes, over the ${limit}-byte frame limit.`;
  const fields = largestFieldBytes(frame.kind === 'notification' ? frame.params : frame.kind === 'response' ? frame.result : undefined);
  emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn', message, detail: { method, bytes, limit, fields } });
  if (frame.kind === 'response' || frame.kind === 'error') {
    return createRuntimeDaemonErrorResponse({ code: 'response_too_large', message, data: { method, bytes, limit, fields } }, frame.id);
  }
  if (frame.kind !== 'notification') return undefined;
  const subscriptionId = asRecord(frame.params)?.subscriptionId;
  if (typeof subscriptionId !== 'string') return undefined;
  // A view is a full replacement, so the next one restores the subscription.
  if (frame.method === 'session.view') {
    return createRuntimeDaemonNotification('session.view', { subscriptionId, status: { state: 'interrupted' } });
  }
  return createRuntimeDaemonNotification('subscription.error', { subscriptionId, message });
}

/** Byte sizes of the largest fields up to three levels deep, largest first, so a report names what was oversized. */
function largestFieldBytes(value: unknown): Record<string, number> {
  const sizes: [string, number][] = [];
  const visit = (node: unknown, prefix: string, depth: number): void => {
    for (const [key, child] of Object.entries(asRecord(node) ?? {})) {
      const name = prefix + key;
      sizes.push([name, Buffer.byteLength(JSON.stringify(child) ?? '', 'utf8')]);
      if (depth > 1) visit(child, `${name}.`, depth - 1);
    }
  };
  visit(value, '', 3);
  return Object.fromEntries(sizes.sort((a, b) => b[1] - a[1]).slice(0, 8));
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

async function prepareUnixSocketEndpoint(endpoint: RuntimeDaemonEndpoint): Promise<void> {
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

function closeNetServer(server: net.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function rejectPending(
  pending: Map<string, {
    readonly reject: (error: Error) => void;
    readonly cleanup: () => void;
  }>,
  error: Error,
): void {
  for (const item of pending.values()) {
    item.cleanup();
    item.reject(error);
  }
  pending.clear();
}

function normalizeTransportAbortReason(reason: unknown): Error {
  return reason instanceof Error
    ? reason
    : new Error('Runtime daemon request cancelled.');
}

function normalizeTransportError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isNodeFileError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}
