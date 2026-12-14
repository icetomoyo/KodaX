import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { onTestFinished, expect, it } from 'vitest';

import { HostProtocolError, hostRpcRequest, hostRpcSuccess } from '../host-protocol/codec.js';
import { bridgeHostStdio } from './host-stdio-bridge.js';
import { createRuntimeDaemonLineParser, defaultRuntimeDaemonEndpoint } from './transport.js';

const token = 'local-credential';
const hostId = 'chosen';
const params = {
  protocol: 'kodax/2', revision: 1, lifecycle: 'persistent', purpose: 'startup',
  client: { name: 'desktop', version: '1', instanceId: 'app', instanceSecret: 'secret' },
  _meta: { feature: 'kept' },
};
const init = hostRpcRequest(0, 'initialize', params);
const ready = hostRpcSuccess(0, { host: { id: hostId } });

function streams() {
  const input = new PassThrough();
  const output = new PassThrough();
  const stderr = new PassThrough();
  const signal = new AbortController();
  const lines: string[] = [];
  output.on('data', chunk => lines.push(chunk.toString().trimEnd()));
  onTestFinished(() => signal.abort());
  return { input, output, stderr, signal: signal.signal, lines, abort: () => signal.abort() };
}

async function listen(onFrame: (line: string, socket: Socket) => void) {
  const endpoint = defaultRuntimeDaemonEndpoint(randomUUID());
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket);
    const parser = createRuntimeDaemonLineParser(line => onFrame(line, socket));
    socket.on('data', chunk => parser.push(chunk));
    socket.on('close', () => sockets.delete(socket));
  });
  server.listen(endpoint.path);
  await once(server, 'listening');
  onTestFinished(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  return { token, hostId, endpoint };
}

it('injects IPC credentials only until the matching success and flushes host.draining before FIN', async () => {
  const io = streams();
  const received: string[] = [];
  const draining = '{ "jsonrpc":"2.0", "method":"host.draining" }';
  const target = await listen((line, socket) => {
    received.push(line);
    if (received.length === 1) socket.write(JSON.stringify(ready) + '\n');
    else socket.end(draining);
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  io.input.write(JSON.stringify(init) + '\n');
  await expect.poll(() => io.lines.length).toBe(1);
  const raw = ' ' + JSON.stringify(init);
  io.input.write(raw + '\n');
  expect(await done).toBe(0);
  expect(JSON.parse(received[0]!)).toEqual({ ...init, params: { ...params, auth: { scheme: 'ipc', token } } });
  expect(received[1]).toBe(raw);
  expect(io.lines).toEqual([JSON.stringify(ready), draining]);
  expect(io.stderr.read()).toBeNull();
});

it.each([0, null])('rejects client-supplied auth for initialize (request id %s)', async id => {
  const io = streams();
  const received: string[] = [];
  const target = await listen((line, socket) => {
    received.push(line);
    socket.end();
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const auth = id === null ? { scheme: 'ipc', token: 'injected' } : null;
  io.input.write(JSON.stringify({ ...init, id: id ?? undefined, params: { ...params, auth } }) + '\n');
  expect(await done).toBe(1);
  expect(received).toEqual([]);
  expect(JSON.parse(io.lines[0]!)).toMatchObject({
    id, error: { data: { kodaxCode: 'unauthorized', reason: 'unsupported_auth_scheme' } },
  });
});

it('forwards malformed and early frames unchanged, and only authenticates a retry after a rejected initialize', async () => {
  const io = streams();
  const received: string[] = [];
  const target = await listen((line, socket) => {
    received.push(line);
    if (received.length === 3) {
      socket.write('{"jsonrpc":"2.0","id":3,"result":{}}\n');
      socket.write('{"jsonrpc":"2.0","id":0,"error":{"code":-32602,"message":"invalid params"}}\n');
      socket.write(JSON.stringify(ready) + '\n'); // stale success
    }
    if (received.length === 4) socket.end();
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const raw = ' { "jsonrpc":"2.0", "method":"ping", "id":3 }';
  io.input.write(JSON.stringify(init) + '\n{\n' + raw + '\n');
  await expect.poll(() => io.lines.length).toBe(3);
  io.input.write(JSON.stringify({ ...init, id: 'retry' }) + '\n');
  expect(await done).toBe(0);
  expect(received.slice(1, 3)).toEqual(['{', raw]);
  expect(JSON.parse(received[3]!)).toMatchObject({ id: 'retry', params: { auth: { scheme: 'ipc', token } } });
});

it.each(['retry', 0])('enters transparent forwarding after pipelined initialize retry %s succeeds', async retryId => {
  const io = streams();
  const received: string[] = [];
  const rejected = '{"jsonrpc":"2.0","id":0,"error":{"code":-32602,"message":"invalid params"}}';
  const accepted = JSON.stringify(hostRpcSuccess(retryId, { host: { id: hostId } }));
  const target = await listen((line, socket) => {
    received.push(line);
    if (received.length === 3) socket.write(rejected + '\n' + accepted + '\n');
    if (received.length === 4) socket.end();
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const ping = ' { "jsonrpc":"2.0", "method":"ping", "id":3 }';
  io.input.write(JSON.stringify(hostRpcRequest(0, 'initialize', {})) + '\n' + ping + '\n'
    + JSON.stringify({ ...init, id: retryId }) + '\n');
  await expect.poll(() => io.lines).toEqual([rejected, accepted]);
  const raw = ' ' + JSON.stringify(init);
  io.input.write(raw + '\n');
  expect(await done).toBe(0);
  expect(received[1]).toBe(ping);
  expect(JSON.parse(received[2]!)).toMatchObject({ id: retryId, params: { auth: { token } } });
  expect(received[3]).toBe(raw);
});

it('releases only the oldest initialize size when a reused id is rejected', async () => {
  const io = streams();
  let received = 0;
  const rejected = '{"jsonrpc":"2.0","id":0,"error":{"code":-32602,"message":"invalid params"}}';
  const target = await listen((_line, socket) => {
    if (++received === 2) socket.write(rejected + '\n');
    if (received === 4) socket.end();
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const frame = (mib: number) =>
    JSON.stringify(hostRpcRequest(0, 'initialize', { _meta: 'x'.repeat(mib * 1024 * 1024) })) + '\n';
  io.input.write(frame(5) + frame(1));
  await expect.poll(() => io.lines).toEqual([rejected]);
  // The 1 MiB frame is still pending. Another 4 MiB fits, but a further 3 MiB plus headers does not.
  io.input.write(frame(4));
  await expect.poll(() => received).toBe(3);
  io.input.write(frame(3));
  expect(await done).toBe(1);
  expect(received).toBe(3);
  expect(JSON.parse(io.lines[1]!)).toMatchObject({ id: null, error: { data: { kodaxCode: 'limit_exceeded' } } });
});

it('bounds outstanding initialize frames to 8 MiB even when they reuse an id', async () => {
  const io = streams();
  let received = 0;
  const target = await listen((_line, socket) => {
    if (++received === 2) socket.end();
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const frame = JSON.stringify(hostRpcRequest(0, 'initialize', { _meta: 'x'.repeat(4 * 1024 * 1024) })) + '\n';
  io.input.write(frame);
  await expect.poll(() => received).toBe(1);
  io.input.write(frame);
  expect(await done).toBe(1);
  expect(received).toBe(1);
  expect(JSON.parse(io.lines[0]!)).toMatchObject({
    id: null, error: { data: { kodaxCode: 'limit_exceeded', reason: 'invalid_frame' } },
  });
});

it.each(['home_private', 'host_too_old', 'host_busy', 'startup_timeout'])(
  'bounds startup input and reports %s on the buffered initialize without echoing launch errors',
  async reason => {
    const io = streams();
    const retryable = reason === 'host_busy' || reason === 'startup_timeout';
    const done = bridgeHostStdio({
      ...io,
      ensureEndpoint: async () => { throw new HostProtocolError('unavailable', token, { reason, retryable }); },
    });
    io.input.write('{\n' + JSON.stringify(init) + '\n');
    expect(io.input.isPaused()).toBe(true);
    expect(await done).toBe(1);
    expect(io.lines).toHaveLength(1);
    expect(JSON.parse(io.lines[0]!)).toMatchObject({
      id: 0, error: { data: { kodaxCode: 'unavailable', reason, retryable } },
    });
    const diagnostic = io.stderr.read().toString();
    expect(diagnostic).toContain('[Error]');
    expect(diagnostic).toContain(reason);
    expect(io.lines.join('') + diagnostic).not.toContain(token);
  },
);

it.each(['unauthorized', 'wrong host'])('re-resolves once on %s before output and replays only initialize', async failure => {
  const io = streams();
  const old: string[] = [];
  const current: string[] = [];
  const first = await listen((line, socket) => {
    old.push(line);
    if (old.length === 2) socket.end((failure === 'unauthorized'
      ? '{"jsonrpc":"2.0","id":0,"error":{"code":-32001,"message":"unauthorized","data":{"kodaxCode":"unauthorized"}}}'
      : JSON.stringify(hostRpcSuccess(0, { host: { id: 'moved' } }))) + '\n');
  });
  const second = await listen((line, socket) => {
    current.push(line);
    socket.end(JSON.stringify(ready) + '\n');
  });
  const budgets: number[] = [];
  const done = bridgeHostStdio({
    ...io, startupTimeoutMs: 3000,
    ensureEndpoint: async ({ startupTimeoutMs }) => {
      budgets.push(startupTimeoutMs);
      return budgets.length === 1 ? first : { ...second, token: 'rotated' };
    },
  });
  io.input.write(JSON.stringify(init) + '\n' + JSON.stringify(hostRpcRequest(3, 'session.create')) + '\n');
  expect(await done).toBe(0);
  expect(budgets).toHaveLength(2);
  expect(budgets[1]).toBeLessThanOrEqual(budgets[0]!);
  expect(old).toHaveLength(2);
  expect(current).toHaveLength(1);
  expect(JSON.parse(current[0]!)).toMatchObject({ id: 0, params: { auth: { token: 'rotated' } } });
  expect(io.lines).toEqual([JSON.stringify(ready)]);
});

it('recovers from a removed IPC endpoint but never retries a second rotation', async () => {
  const io = streams();
  const target = await listen((_line, socket) => {
    socket.end(JSON.stringify(hostRpcSuccess(0, { host: { id: 'also moved' } })) + '\n');
  });
  let attempts = 0;
  const done = bridgeHostStdio({
    ...io,
    ensureEndpoint: async () => ++attempts === 1
      ? { ...target, endpoint: defaultRuntimeDaemonEndpoint(randomUUID()) } : target,
  });
  io.input.write(JSON.stringify(init) + '\n');
  expect(await done).toBe(1);
  expect(attempts).toBe(2);
  expect(JSON.parse(io.lines[0]!)).toMatchObject({ id: 0, error: { data: { reason: 'host_unhealthy' } } });
});

it('never retries after visible output or echoes the IPC credential from a handshake error', async () => {
  const io = streams();
  const target = await listen((_line, socket) => {
    socket.end(JSON.stringify(hostRpcSuccess(9, {})) + '\n' +
      JSON.stringify({ jsonrpc: '2.0', id: 0, error: {
        code: -32001, message: 'Invalid ' + token, data: { kodaxCode: 'unauthorized' },
      } }) + '\n');
  });
  let attempts = 0;
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => { attempts++; return target; } });
  io.input.write(JSON.stringify(init) + '\n');
  expect(await done).toBe(1);
  expect(attempts).toBe(1);
  expect(io.lines[0]).toBe(JSON.stringify(hostRpcSuccess(9, {})));
  expect(JSON.parse(io.lines[1]!)).toMatchObject({ id: 0, error: { data: { kodaxCode: 'unauthorized' } } });
  expect(io.lines.join('') + String(io.stderr.read())).not.toContain(token);
});

it('fails closed if a peer reflects the authenticated initialize', async () => {
  const io = streams();
  const target = await listen((line, socket) => socket.end(line + '\n'));
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  io.input.write(JSON.stringify(init) + '\n');
  expect(await done).toBe(1);
  expect(io.lines.join('') + String(io.stderr.read())).not.toContain(token);
});

it.each(['stdin', 'host', 'injected'])('rejects %s frames beyond 8 MiB with the stdio error envelope', async side => {
  const io = streams();
  const oversized = 'é'.repeat(4 * 1024 * 1024) + 'x';
  const target = await listen((_line, socket) => { if (side === 'host') socket.end(oversized + '\n'); });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  const frame = (meta: string): string => JSON.stringify({ ...init, params: { ...params, _meta: meta } });
  const maxInit = side === 'injected' ? frame('x'.repeat(8 * 1024 * 1024 - frame('').length)) : '';
  io.input.write((side === 'host' ? JSON.stringify(init) : side === 'stdin' ? oversized : maxInit) + '\n');
  expect(await done).toBe(1);
  expect(JSON.parse(io.lines[0]!)).toMatchObject({
    id: null, error: { data: { kodaxCode: 'limit_exceeded', reason: 'invalid_frame' } },
  });
});

it('flushes an unterminated stdin frame and half closes, leaving the Host running', async () => {
  const io = streams();
  const received: string[] = [];
  const target = await listen((line, socket) => {
    received.push(line);
    socket.on('end', () => socket.end());
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  io.input.end(JSON.stringify(init));
  expect(await done).toBe(0);
  expect(received).toHaveLength(1);
  expect(JSON.parse(received[0]!).method).toBe('initialize');
  expect(io.lines).toEqual([]);
});

it('aborts startup and waits for candidate cleanup before exiting', async () => {
  const io = streams();
  let cleaned = false;
  const done = bridgeHostStdio({
    ...io,
    ensureEndpoint: async ({ signal }) => {
      await once(signal, 'abort');
      await new Promise(resolve => setImmediate(resolve));
      cleaned = true;
      throw signal.reason;
    },
  });
  io.abort();
  expect(await done).toBe(0);
  expect(cleaned).toBe(true);
  expect(io.lines).toEqual([]);
  expect(io.stderr.read()).toBeNull();
});

it('stops reading a busy pipe in either direction and resumes after drain', async () => {
  const io = streams();
  let peer!: Socket;
  let received = 0;
  const target = await listen((_line, socket) => {
    if (++received === 1) {
      peer = socket;
      peer.pause();
      peer.write(JSON.stringify(ready) + '\n');
    }
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  io.input.write(JSON.stringify(init) + '\n');
  await expect.poll(() => io.lines.length).toBe(1);
  const chunk = 'x'.repeat(1024 * 1024) + '\n';
  let sent = 0;
  while (!io.input.isPaused() && sent < 8) {
    io.input.write(chunk);
    sent++;
  }
  expect(io.input.isPaused()).toBe(true);
  peer.resume();
  await expect.poll(() => received).toBe(1 + sent);
  expect(io.input.isPaused()).toBe(false);
  io.output.pause();
  peer.write(chunk.repeat(4));
  await expect.poll(() => io.output.writableNeedDrain).toBe(true);
  expect(io.output.writableLength).toBe(chunk.length);
  io.output.resume();
  await expect.poll(() => io.lines.length).toBe(5);
  io.abort();
  expect(await done).toBe(0);
});

it.each(['input', 'output'] as const)('closes on a broken %s without reporting the raw error', async side => {
  const io = streams();
  let closed = false;
  const target = await listen((_line, socket) => {
    socket.on('close', () => { closed = true; });
    socket.write(JSON.stringify(ready) + '\n');
  });
  const done = bridgeHostStdio({ ...io, ensureEndpoint: async () => target });
  io.input.write(JSON.stringify(init) + '\n');
  await expect.poll(() => io.lines.length).toBe(1);
  io[side].destroy(new Error(token));
  expect(await done).toBe(1);
  await expect.poll(() => closed).toBe(true);
  const diagnostic = io.stderr.read().toString();
  expect(diagnostic).toContain('[Error]');
  expect(diagnostic).not.toContain(token);
});

it('cancels startup if stdin closes without a request', async () => {
  const io = streams();
  let aborted = false;
  const done = bridgeHostStdio({
    ...io,
    ensureEndpoint: async ({ signal }) => {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      await new Promise(resolve => setImmediate(resolve));
      throw new HostProtocolError('unavailable', 'startup is still pending');
    },
  });
  io.input.end();
  expect(await done).toBe(0);
  expect(aborted).toBe(true);
  expect(io.stderr.read()).toBeNull();
});

it('does not dial an endpoint resolved after the startup budget expired', async () => {
  const io = streams();
  const target = await listen((_line, socket) => socket.end());
  const done = bridgeHostStdio({
    ...io, startupTimeoutMs: 1,
    ensureEndpoint: async () => {
      await new Promise(resolve => setTimeout(resolve, 10));
      return target;
    },
  });
  io.input.write(JSON.stringify(init) + '\n');
  expect(await done).toBe(1);
  expect(JSON.parse(io.lines[0]!)).toMatchObject({
    id: 0, error: { data: { kodaxCode: 'unavailable', reason: 'startup_timeout', retryable: true } },
  });
});
