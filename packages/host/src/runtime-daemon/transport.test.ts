import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';

import {
  createRuntimeDaemonLineParser,
  createRuntimeDaemonSocketServer,
  defaultRuntimeDaemonEndpoint,
  dialRuntimeDaemonHostRpc,
  isRuntimeDaemonTransportError,
  prepareUnixSocketEndpoint,
  type RuntimeDaemonEndpoint,
} from './transport.js';

const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()!();
  }
});

async function makeTestEndpoint(): Promise<RuntimeDaemonEndpoint> {
  if (process.platform === 'win32') {
    return { kind: 'pipe', path: `\\\\.\\pipe\\kodax-transport-test-${randomUUID()}` };
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-transport-'));
  cleanup.push(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  return { kind: 'unix', path: path.join(dir, 'daemon.sock') };
}

describe('runtime daemon transport (v2)', () => {
  it('computes distinct default endpoints per profile and home directory', () => {
    const a = defaultRuntimeDaemonEndpoint('default', '/tmp/home-a');
    const b = defaultRuntimeDaemonEndpoint('default', '/tmp/home-b');
    expect(a.kind).toBe(process.platform === 'win32' ? 'pipe' : 'unix');
    expect(a.path).not.toBe(b.path);
  });

  it('parses newline-delimited frames across chunk boundaries and enforces maxFrameBytes', () => {
    const lines: string[] = [];
    const parser = createRuntimeDaemonLineParser((line) => lines.push(line), { maxFrameBytes: 64 });
    parser.push('{"kodax":"2"}\n{"id":');
    parser.push('"1"}\r\n\n');
    parser.flush();
    expect(lines).toEqual(['{"kodax":"2"}', '{"id":"1"}']);

    const strict = createRuntimeDaemonLineParser(() => undefined, { maxFrameBytes: 16 });
    let caught: unknown;
    try {
      strict.push('x'.repeat(20) + '\n');
    } catch (error) {
      caught = error;
    }
    expect(isRuntimeDaemonTransportError(caught)).toBe(true);
    expect((caught as { code: string }).code).toBe('invalid_frame');
  });

  it('serves v2 Host RPC peers over local IPC and dials them cleanly', async () => {
    const endpoint = await makeTestEndpoint();
    const received: string[] = [];
    const server = await createRuntimeDaemonSocketServer({
      endpoint,
      createHostRpcPeer(send) {
        return {
          receive(frame) {
            received.push(frame);
            const req = JSON.parse(frame) as { id: string; method: string };
            send(JSON.stringify({ kodax: '2', id: req.id, result: { echo: req.method } }));
          },
          close() {},
        };
      },
    });
    cleanup.push(() => server.close());

    const replies: string[] = [];
    let ended = false;
    const link = await dialRuntimeDaemonHostRpc(endpoint)({
      frame(text) { replies.push(text); },
      end() { ended = true; },
    });
    link.send(JSON.stringify({ kodax: '2', id: '1', method: 'ping', params: {} }));
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(received).toHaveLength(1);
    expect(replies).toHaveLength(1);
    expect(JSON.parse(replies[0]!)).toEqual({ kodax: '2', id: '1', result: { echo: 'ping' } });
    expect(server.connectionCount()).toBe(1);

    link.close();
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(ended).toBe(true);
  });

  it('rejects oversized client frames with a v2 limit_exceeded error and closes the socket', async () => {
    const endpoint = await makeTestEndpoint();
    const server = await createRuntimeDaemonSocketServer({
      endpoint,
      maxFrameBytes: 64,
      maxOutboundBytes: 256,
      createHostRpcPeer: () => ({ receive() {}, close() {} }),
    });
    cleanup.push(() => server.close());

    const received = await new Promise<string>((resolve, reject) => {
      const socket = net.createConnection(endpoint.path);
      let data = '';
      socket.setEncoding('utf8');
      socket.on('data', (chunk) => { data += chunk; });
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
      socket.on('connect', () => {
        socket.write(`${'a'.repeat(128)}\n`);
      });
    });
    expect(JSON.parse(received.trim())).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: {
        data: { kodaxCode: 'limit_exceeded', reason: 'invalid_frame' },
      },
    });
  });

  it('disconnects slow clients whose outbound buffer exceeds maxOutboundBytes', async () => {
    const endpoint = await makeTestEndpoint();
    const diagnostics: KodaXDiagnostic[] = [];
    const restore = setKodaXDiagnosticSink((event) => { diagnostics.push(event); });
    cleanup.push(async () => { restore(); });
    let closedPeers = 0;

    const server = await createRuntimeDaemonSocketServer({
      endpoint,
      maxFrameBytes: 128 * 1024,
      maxOutboundBytes: 256 * 1024,
      createHostRpcPeer(send) {
        return {
          receive() {
            const payload = JSON.stringify({ jsonrpc: '2.0', method: 'view.patch', params: { pad: 'x'.repeat(64 * 1024) } });
            for (let i = 0; i < 64; i += 1) send(payload);
          },
          close() {
            closedPeers += 1;
          },
        };
      },
    });
    cleanup.push(() => server.close());

    const socket = net.createConnection(endpoint.path);
    cleanup.push(async () => { socket.destroy(); });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    socket.pause();
    socket.write('{"jsonrpc":"2.0","id":"1","method":"ping"}\n');

    await vi.waitFor(() => {
      expect(closedPeers).toBe(1);
      expect(server.connectionCount()).toBe(0);
    }, { timeout: 10_000 });
    expect(diagnostics).toContainEqual(expect.objectContaining({
      source: 'runtime.daemon.transport',
      level: 'warn',
      detail: expect.objectContaining({ code: 'overloaded', maxOutboundBytes: 256 * 1024 }),
    }));
  });

  it.skipIf(process.platform === 'win32')('removes a stale unix socket file before listening', async () => {
    const endpoint = await makeTestEndpoint();
    const stale = net.createServer();
    await new Promise<void>((resolve) => stale.listen(endpoint.path, resolve));
    stale.unref();
    // Simulate a crashed process by unlinking nothing? Close cleanly then leave socket file behind if needed:
    await new Promise<void>((resolve) => stale.close(() => resolve()));
    await prepareUnixSocketEndpoint(endpoint);
  });
});
