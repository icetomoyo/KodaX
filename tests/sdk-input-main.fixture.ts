/** A separate trusted Main whose process is killed by the public SDK recovery test. */
import { connectHostRpc } from '../src/host-protocol/client.js';
import { createKodaXHostClient, createRequestId, type HostCallParams } from '../src/host-protocol/host-client.js';
import { runtimeDaemonEndpointFromState } from '../src/runtime-daemon/lifecycle.js';
import { readRuntimeDaemonToken, resolveRuntimeDaemonPaths } from '../src/runtime-daemon/state.js';
import { dialRuntimeDaemonHostRpc } from '../src/runtime-daemon/transport.js';

const homeDir = process.argv[2]!;
const endpoint = process.argv[3]!;
const token = readRuntimeDaemonToken(resolveRuntimeDaemonPaths(homeDir));
if (token === undefined) throw new Error('The fixture Host published no token.');
// The test's owner instance: after this process dies, the Host knows the owner's next connection as the same Main.
const client = await createKodaXHostClient<'local'>({
  open: () => connectHostRpc(dialRuntimeDaemonHostRpc(runtimeDaemonEndpointFromState({ endpoint })), {
    client: { name: 'Input owner', version: '1.0.0', instanceId: 'input-owner', instanceSecret: 'owner'.repeat(16) },
    auth: { scheme: 'ipc', token },
  }),
});
client.answerLeaseRequests(async () => 'fixture-only');
const { lease } = await client.call('lease.register', { requestId: createRequestId(), kind: 'credential', providers: ['input-fixture'] });
process.on('message', async (message: { input: Omit<HostCallParams<'input.submit'>, 'leases'> }) => {
  try {
    const { input } = await client.call('input.submit', { ...message.input, leases: { credential: lease.id } });
    process.send?.({ result: input });
  } catch (error: unknown) { process.send?.({ error: error instanceof Error ? error.message : String(error) }); }
});
process.send?.({ ready: true, pid: process.pid });
