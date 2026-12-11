import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TransformStream } from 'node:stream/web';
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk';
import type { KodaXHostClient } from '@kodax-ai/host/host-client';
import { Command } from 'commander';
import { afterEach, expect, it, vi } from 'vitest';
import { disposeReplHosts, replHost } from './repl-v2-host.js';
import { KodaXAcpServer, type KodaXAcpServerOptions } from '../src/acp_server.js';
import { configureKodaXAcpCommand } from '../src/cli/acp.js';

const launcher = vi.hoisted(() => ({ ensure: vi.fn<() => Promise<KodaXHostClient<'local'>>>() }));
vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: launcher.ensure }));
const servers: KodaXAcpServer[] = [];
const clients: ClientSideConnection[] = [];
vi.mock('../src/cli-lazy-components.js', () => ({
  loadAcpServer: async () => ({
    runAcpServer: async (options: KodaXAcpServerOptions) => {
      const server = new KodaXAcpServer(options);
      servers.push(server);
      const requests = new TransformStream<Uint8Array, Uint8Array>();
      const responses = new TransformStream<Uint8Array, Uint8Array>();
      server.attach(requests.readable, responses.writable);
      const client = new ClientSideConnection(() => ({
        sessionUpdate: async () => {}, requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
      }), ndJsonStream(requests.writable, responses.readable));
      await client.initialize({ protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      clients.push(client);
    },
  }),
}));

afterEach(async () => {
  for (const server of servers.splice(0)) await server.dispose();
  clients.length = 0;
  launcher.ensure.mockReset();
  await disposeReplHosts();
});

async function serve(...args: string[]) {
  const program = new Command().exitOverride().configureOutput({ writeErr: () => {} });
  configureKodaXAcpCommand(program, 'test');
  await program.parseAsync(['acp', 'serve', ...args], { from: 'user' });
  return clients.at(-1)!;
}

it('keeps repeated CLI skill directories private to each session on a shared Host', async () => {
  const { homeDir, client } = await replHost('answer');
  vi.stubEnv('KODAX_ACP_LOG', 'off');
  launcher.ensure.mockResolvedValue(client);
  const roots: string[] = [];
  for (const name of ['editor-alpha', 'editor-beta', 'editor-gamma']) {
    const root = path.join(homeDir, name);
    const dir = path.join(root, name);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Private editor skill\n---\nUse this method.`);
    roots.push(root);
  }
  const file = path.join(homeDir, 'editor.txt');
  await writeFile(file, 'Editor standing instructions');
  const first = await serve('--skill-dir', roots[0]!, '--skill-dir', roots[1]!, '--append-system-prompt-file', file);
  const second = await serve('--skill-dir', roots[2]!);
  await writeFile(file, 'Changed after startup');
  const [a, b] = await Promise.all([first, second].map(acp => acp.newSession({ cwd: homeDir, mcpServers: [] })));
  const names = async (sessionId?: string) => (await client.call('skill.list', { sessionId })).items
    .map(item => item.name).filter(name => name.startsWith('editor-')).sort();
  expect(await names(a.sessionId)).toEqual(['editor-alpha', 'editor-beta']);
  expect(await names(b.sessionId)).toEqual(['editor-gamma']);
  expect(await names()).toEqual([]);
  for (const { sessionId } of [a, b]) {
    expect((await client.call('session.settings.get', { sessionId })).settings.writableRoots ?? []).toEqual([]);
  }
  expect((await client.call('session.policy.get', { sessionId: a.sessionId })).policy.prompt?.context)
    .toEqual([{ key: 'acp-cli-instructions', kind: 'rule', text: 'Editor standing instructions' }]);
});

it('rejects invalid instruction files and discovery roots before opening a Host connection', async () => {
  const { homeDir } = await replHost('answer');
  const file = path.join(homeDir, 'instructions');
  await expect(serve('--append-system-prompt-file', file)).rejects.toThrow(/ENOENT/);
  for (const [input, expected] of [
    ['x'.repeat(32_001), /32000/], ['== Managed Run Context ==', /marker/],
  ] as const) {
    await writeFile(file, input);
    await expect(serve('--append-system-prompt-file', file)).rejects.toThrow(expected);
  }
  for (const invalid of ['relative', file, path.parse(homeDir).root]) {
    await expect(serve('--skill-dir', invalid)).rejects.toThrow(/skillDirs/);
  }
  expect(launcher.ensure).not.toHaveBeenCalled();
});
