import { expect, it, vi } from 'vitest';
import { launchLocalHost, type LaunchedLocalHost } from './host-launcher.js';
import type { HostRpcClient } from './host-protocol/client.js';
import { ensureKodaXHostClient } from './local-host-client.js';

vi.mock('./host-launcher.js', () => ({ launchLocalHost: vi.fn() }));

/** A link the test can drop, so the client opens the next one through the launcher. */
function fakeLink(hostId: string): { launched: LaunchedLocalHost; drop: () => void } {
  let drop!: () => void;
  const closed = new Promise<void>((resolve) => { drop = resolve; });
  const rpc = {
    handshake: { host: { id: hostId } },
    request: async () => ({}),
    onNotification: () => () => undefined,
    closed,
    ended: undefined,
    close: () => drop(),
  } as unknown as HostRpcClient;
  return { launched: { rpc, profile: 'default' }, drop };
}

it.each([0, 300_000])('forwards the ordinary-question deadline (%s) to a Host the SDK client starts', async userInputTimeoutMs => {
  vi.mocked(launchLocalHost).mockReset().mockResolvedValue(fakeLink('host').launched);
  const client = await ensureKodaXHostClient({ client: { name: 'test', version: '1.0.0' }, userInputTimeoutMs });
  try {
    expect(launchLocalHost).toHaveBeenCalledWith(expect.objectContaining({ userInputTimeoutMs }));
  } finally { client.close(); }
});

it.each([false, true])('keeps the authenticated identity across Host connections (supplied=%s)', async supplied => {
  const first = fakeLink('host');
  vi.mocked(launchLocalHost).mockReset()
    .mockResolvedValueOnce(first.launched)
    .mockImplementation(async () => fakeLink('host').launched);
  const identity = { name: 'test', version: '1.0.0', instanceId: 'stable-client', instanceSecret: 'fixture-only-secret-'.repeat(3) };
  const client = await ensureKodaXHostClient({ client: supplied ? identity : { name: 'test', version: '1.0.0' } });
  try {
    first.drop();
    await vi.waitFor(() => expect(launchLocalHost).toHaveBeenCalledTimes(2));
    const [initial, replacement] = vi.mocked(launchLocalHost).mock.calls.map(call => call[0].client);
    expect(replacement).toEqual(initial);
    expect(initial!.instanceSecret!.length).toBeGreaterThanOrEqual(32);
    if (supplied) expect(initial).toEqual(identity);
    const other = await ensureKodaXHostClient({ client: { name: 'test', version: '1.0.0' } });
    try { expect(vi.mocked(launchLocalHost).mock.calls[2]![0].client.instanceId).not.toBe(initial!.instanceId); }
    finally { other.close(); }
  } finally { client.close(); }
});
