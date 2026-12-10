import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { readProcessStartIdentity } from '@kodax-ai/agent';
import * as agent from '@kodax-ai/agent';
import type { ClientExitReceipt } from '@kodax-ai/coding/client-contract';
import { readKodaXClientExits } from './sdk-client.js';
import { runtimeClientPrincipal } from '@kodax-ai/host/internal/runtime-daemon/client-lifecycle';
import { resolveRuntimeDaemonPaths, tryAcquireRuntimeDaemonLock, writeRuntimeDaemonShutdownOutcome } from '@kodax-ai/host/internal/runtime-daemon/state';
import * as sandboxRuntime from '@kodax-ai/host/internal/sandbox-runtime';

const directories: string[] = [];
const clientInfo = { name: 'Space', instanceId: 'space-recovery', instanceSecret: 'fixture-secret-for-exit-recovery-32' };
const deadPid = 2_147_483_647;

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true, maxRetries: 5 })));
});

it.skipIf(process.platform !== 'win32')('permits guarded recovery after a verified reboot without changing unknown historical execution results', async () => {
  const { homeDir, receipt, file } = await fixture();
  vi.spyOn(sandboxRuntime, 'readWindowsSandboxBootIdentity').mockReturnValue('windows-boot-639293550000000000');
  const interrupted = { ...receipt, host: { ...receipt.host, owner: {
    ...receipt.host.owner, windowsBootIdentity: 'windows-boot-639292550000000000',
  } } };
  const original = JSON.stringify(interrupted);
  await writeFile(file, original);
  for (let restart = 0; restart < 3; restart += 1) {
    expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
      cleanup: receipt.cleanup, host: { state: 'unknown' },
      recovery: { state: 'ready', reason: 'host_generation_terminated', nextAction: 'start_or_connect' },
    });
    expect(await readFile(file, 'utf8')).toBe(original);
  }
});

it.skipIf(process.platform !== 'win32')('keeps a client cleanup failure as evidence when a reboot proves the old processes ended (Issue 424)', async () => {
  const { homeDir, receipt, file } = await fixture();
  vi.spyOn(sandboxRuntime, 'readWindowsSandboxBootIdentity').mockReturnValue('windows-boot-639293550000000000');
  await writeFile(file, JSON.stringify({ ...receipt, cleanup: { ...receipt.cleanup, state: 'failed' },
    host: { ...receipt.host, owner: { ...receipt.host.owner, windowsBootIdentity: 'windows-boot-639292550000000000' } } }));
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    cleanup: { state: 'failed' }, recovery: { state: 'ready', reason: 'host_generation_terminated', nextAction: 'start_or_connect' },
  });
});

it('lets Space start after the customer exit whose queued input could not be withdrawn (Issue 424)', async () => {
  // Customer receipt from 2026-11-19 (macOS, legacy "coder" slot): the client cleanup
  // failed, then the Host stopped normally once its Run finished.
  const { homeDir, paths, receipt, file } = await fixture('coder');
  // A Windows verifier requires Job containment evidence, which a macOS owner never has.
  const owner = process.platform === 'win32' ? receipt.host.owner
    : { runtimeId: receipt.runtimeId, pid: deadPid, kind: 'daemon' as const, processStartIdentity: 'darwin:Mon Nov 16 11:47:08 2026' };
  const customer: ClientExitReceipt = { ...receipt, requestedAt: '2026-11-19T08:54:09.487Z', updatedAt: '2026-11-19T09:32:20.941Z',
    cleanup: { state: 'failed', runIds: [], operationIds: [], actorTurns: [], withdrawnInputs: [],
      issues: ['Input is bound to its target Run and cannot be withdrawn from the queue.'] },
    host: { requested: true, state: 'pending', cleanup: 'succeeded', owner } };
  const original = JSON.stringify(customer);
  await writeFile(file, original);
  writeRuntimeDaemonShutdownOutcome(paths, { version: 1, runtimeId: customer.runtimeId, pid: deadPid,
    status: 'succeeded', completedAt: '2026-11-19T09:32:20.945Z' });
  for (let restart = 0; restart < 3; restart += 1) {
    expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
      cleanup: customer.cleanup, host: { state: 'succeeded' },
      recovery: { state: 'ready', reason: 'host_shutdown_verified', nextAction: 'start_or_connect' },
    });
    expect(await readFile(file, 'utf8')).toBe(original);
  }
});

it('keeps a client cleanup failure blocked while the original Host still runs (Issue 424)', async () => {
  const { homeDir, file, receipt, paths } = await fixture();
  const owner = { ...receipt.host.owner, pid: process.pid, processStartIdentity: readProcessStartIdentity(process.pid) };
  expect(owner.processStartIdentity).toBeTruthy();
  expect(tryAcquireRuntimeDaemonLock(paths, { ...owner, createdAt: receipt.requestedAt })).toBeTruthy();
  await writeFile(file, JSON.stringify({ ...receipt, cleanup: { ...receipt.cleanup, state: 'failed' }, host: { ...receipt.host, owner } }));
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    cleanup: { state: 'failed' }, recovery: { state: 'blocked', reason: 'cleanup_failed', nextAction: 'inspect_failure' },
  });
});

it.skipIf(process.platform !== 'win32').each([0, 1, undefined])('waits only for live Job processes after a same-boot crash (active processes=%s)', async count => {
  const { homeDir, receipt, file } = await fixture();
  const jobName = 'Global\\KodaXDaemonJob-81a98ee5-755a-47c5-b888-7934356f5912';
  const job = vi.spyOn(agent, 'readWindowsJobActiveProcessCount').mockResolvedValue(count);
  const original = JSON.stringify({ ...receipt, host: { ...receipt.host, owner: {
    ...receipt.host.owner, windowsJobName: jobName,
  } } });
  await writeFile(file, original);
  const [recovered] = await readKodaXClientExits({ homeDir, clientInfo });
  const expected: Record<string, object> = {
    0: { state: 'ready', reason: 'host_generation_terminated', nextAction: 'start_or_connect' },
    1: { state: 'blocked', reason: 'containment_active', nextAction: 'retry_verification' },
    undefined: { state: 'ready', reason: 'outcome_missing', nextAction: 'start_or_connect' },
  };
  expect(recovered).toMatchObject({ cleanup: receipt.cleanup, host: { state: 'unknown' }, recovery: expected[String(count)] });
  expect(job).toHaveBeenCalledExactlyOnceWith(jobName);
  expect(await readFile(file, 'utf8')).toBe(original);
});

it.skipIf(process.platform !== 'win32')('does not reuse a prior empty-Job observation after a retry sees a live process', async () => {
  const { homeDir, receipt, file } = await fixture();
  await writeFile(file, JSON.stringify({ ...receipt, host: { ...receipt.host, owner: {
    ...receipt.host.owner, windowsJobName: 'Global\\KodaXDaemonJob-81a98ee5-755a-47c5-b888-7934356f5912',
  } } }));
  const job = vi.spyOn(agent, 'readWindowsJobActiveProcessCount').mockResolvedValueOnce(0).mockResolvedValueOnce(1);
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]?.recovery?.state).toBe('ready');
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]?.recovery).toMatchObject({ state: 'blocked', nextAction: 'retry_verification' });
  expect(job).toHaveBeenCalledTimes(2);
});

it.skipIf(process.platform !== 'win32')('keeps the caller responsive while several historical exits await Job verification', async () => {
  const { homeDir, receipt, file } = await fixture();
  const pending: Array<(value: number | undefined) => void> = [];
  vi.spyOn(agent, 'readWindowsJobActiveProcessCount').mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const evidence = { ...receipt, host: { ...receipt.host, owner: {
    ...receipt.host.owner, windowsJobName: 'Global\\KodaXDaemonJob-81a98ee5-755a-47c5-b888-7934356f5912',
  } } };
  for (let index = 0; index < 3; index += 1) {
    const value = { ...evidence, requestId: `interrupted-${index}` };
    await writeFile(path.join(path.dirname(file), `slow-${index}.json`), JSON.stringify(value));
  }
  await writeFile(file, JSON.stringify(evidence));
  const read = readKodaXClientExits({ homeDir, clientInfo });
  let readSettled = false;
  void read.then(() => { readSettled = true; });
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  await new Promise<void>(resolve => setTimeout(resolve, 0));
  expect(readSettled).toBe(false);
  for (let index = 0; index < 4; index += 1) {
    await vi.waitFor(() => expect(pending).toHaveLength(index + 1));
    pending[index]!(0);
  }
  expect((await read).map(value => value.recovery?.reason)).toEqual(Array(4).fill('host_generation_terminated'));
});

async function fixture(slot?: string) {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-client-exit-recovery-'));
  directories.push(homeDir);
  const paths = resolveRuntimeDaemonPaths(homeDir, slot);
  const receipt: ClientExitReceipt = {
    requestId: 'space-exit', clientId: runtimeClientPrincipal(clientInfo.instanceId, clientInfo.instanceSecret),
    runtimeId: `rt_${randomUUID()}`, accepted: true, requestedAt: '2026-10-26T00:00:00.000Z', updatedAt: '2026-10-26T00:00:00.000Z',
    cleanup: { state: 'unknown', runIds: ['unknown-execution'], actorTurns: [], operationIds: ['unknown-memory'],
      withdrawnInputs: [], issues: ['Client memory work remains unconfirmed.'] },
    host: { requested: true, state: 'accepted', owner: {
      runtimeId: '', pid: deadPid, kind: 'daemon', processStartIdentity: 'retired-host-generation',
      processContainment: 'windows-job', supervisorPid: deadPid - 1, supervisorProcessStartIdentity: 'retired-job-supervisor-generation',
    } },
  };
  const original = { ...receipt, host: { ...receipt.host, owner: { ...receipt.host.owner, runtimeId: receipt.runtimeId } } };
  const digest = (value: string): string => createHash('sha256').update(value).digest('hex');
  const dir = path.join(paths.rootDir, 'client-exits', digest(original.clientId));
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${digest(original.requestId)}.json`);
  await writeFile(file, JSON.stringify(original));
  const outcome = (status: 'succeeded' | 'failed' = 'succeeded') => writeRuntimeDaemonShutdownOutcome(paths, {
    version: 1, runtimeId: original.runtimeId, pid: original.host.owner.pid, status,
    completedAt: '2026-10-26T00:01:00.000Z', ...(status === 'failed' ? { error: 'Managed resource release failed.' } : {}),
  });
  return { homeDir, paths, receipt: original, file, outcome };
}

it('converges across repeated Space restarts without promoting unknown work or rewriting the original receipt', async () => {
  const { homeDir, file, receipt, outcome } = await fixture();
  outcome();
  const original = await readFile(file, 'utf8');
  for (let restart = 0; restart < 4; restart += 1) {
    const [recovered] = await readKodaXClientExits({ homeDir, clientInfo });
    expect(recovered).toMatchObject({ cleanup: receipt.cleanup, host: { state: 'succeeded' },
      recovery: { state: 'ready', reason: 'host_shutdown_verified', nextAction: 'start_or_connect' } });
    expect(await readFile(file, 'utf8')).toBe(original);
  }
});

it('reads exits recorded by a legacy-slot Host that owned Session storage (Issue 407)', async () => {
  const { homeDir, receipt, outcome } = await fixture('coder');
  outcome();
  expect(await readKodaXClientExits({ homeDir, clientInfo })).toMatchObject([{ requestId: receipt.requestId,
    recovery: { state: 'ready', reason: 'host_shutdown_verified' } }]);
});

it('keeps missing shutdown evidence as a reason without blocking, and still accepts a late exact outcome', async () => {
  const { homeDir, receipt, outcome } = await fixture();
  for (let restart = 0; restart < 3; restart += 1) {
    expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({ cleanup: receipt.cleanup,
      host: { state: 'unknown', message: 'outcome_missing' },
      recovery: { state: 'ready', reason: 'outcome_missing', nextAction: 'start_or_connect' } });
  }
  outcome();
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({ cleanup: receipt.cleanup,
    recovery: { state: 'ready', reason: 'host_shutdown_verified' } });
});

it('retains recovery proof referenced by an old unknown exit across the ordinary shutdown retention window', async () => {
  const { homeDir, paths, outcome, receipt } = await fixture();
  outcome();
  for (let restart = 0; restart < 40; restart += 1) writeRuntimeDaemonShutdownOutcome(paths, {
    version: 1, runtimeId: `replacement-${restart}`, pid: 1_000 + restart, status: 'succeeded',
    completedAt: new Date(Date.UTC(2026, 9, 26, 0, 2, restart)).toISOString(),
  });
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({ cleanup: receipt.cleanup, recovery: { state: 'ready' } });
});

it('does not trust an outcome file whose contents identify a different Host', async () => {
  const { homeDir, paths, receipt } = await fixture();
  await writeFile(path.join(paths.rootDir, `shutdown-outcome.${encodeURIComponent(receipt.runtimeId)}.${receipt.host.owner.pid}.json`), JSON.stringify({
    version: 1, runtimeId: 'unrelated-host', pid: receipt.host.owner.pid, status: 'succeeded', completedAt: '2026-10-26T00:01:00.000Z',
  }));
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({ host: { state: 'unknown' },
    recovery: { state: 'ready', reason: 'outcome_missing', nextAction: 'start_or_connect' },
  });
});

it('keeps an actually live containment supervisor blocked despite a successful shutdown record', async () => {
  const { homeDir, file, receipt, outcome } = await fixture();
  const identity = readProcessStartIdentity(process.pid);
  expect(identity).toBeTruthy();
  await writeFile(file, JSON.stringify({ ...receipt, host: { ...receipt.host, owner: { ...receipt.host.owner,
    supervisorPid: process.pid, supervisorProcessStartIdentity: identity } } }));
  outcome();
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    recovery: { state: 'blocked', reason: 'containment_active', nextAction: 'retry_verification' },
  });
});

it.each([true, false])('does not permit restart while the original Host process is alive (owns profile=%s)', async ownsProfile => {
  const { homeDir, file, receipt, paths } = await fixture();
  const identity = readProcessStartIdentity(process.pid);
  expect(identity).toBeTruthy();
  const owner = { ...receipt.host.owner, pid: process.pid, processStartIdentity: identity };
  await writeFile(file, JSON.stringify({ ...receipt, host: { ...receipt.host, owner } }));
  if (ownsProfile) expect(tryAcquireRuntimeDaemonLock(paths, { ...owner, createdAt: receipt.requestedAt })).toBeTruthy();
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({ cleanup: receipt.cleanup,
    recovery: { state: 'blocked', reason: ownsProfile ? 'client_cleanup_unknown' : 'daemon_active',
      nextAction: ownsProfile ? 'retry_exit' : 'retry_verification' } });
});

it('keeps failed managed-resource cleanup as evidence without blocking after the Host process has exited', async () => {
  const { homeDir, outcome } = await fixture();
  outcome('failed');
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    host: { state: 'failed', cleanup: 'failed' },
    recovery: { state: 'ready', reason: 'cleanup_failed', nextAction: 'start_or_connect' },
  });
});

it('does not reuse a live Host with a resource failure merely because this client work settled', async () => {
  const { homeDir, file, receipt, paths } = await fixture();
  const owner = { ...receipt.host.owner, pid: process.pid, processStartIdentity: readProcessStartIdentity(process.pid) };
  expect(owner.processStartIdentity).toBeTruthy();
  expect(tryAcquireRuntimeDaemonLock(paths, { ...owner, createdAt: receipt.requestedAt })).toBeTruthy();
  await writeFile(file, JSON.stringify({ ...receipt, cleanup: { ...receipt.cleanup, state: 'succeeded' },
    host: { ...receipt.host, requested: false, state: 'not_requested', cleanup: 'failed', owner } }));
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    recovery: { state: 'blocked', reason: 'cleanup_failed', nextAction: 'inspect_failure' },
  });
});

it('does not certify a shutdown without process-generation evidence, but does not block on it', async () => {
  const { homeDir, receipt, file, outcome } = await fixture();
  const { processStartIdentity: _identity, ...owner } = receipt.host.owner;
  await writeFile(file, JSON.stringify({ ...receipt, host: { ...receipt.host, owner } }));
  outcome();
  const [recovered] = await readKodaXClientExits({ homeDir, clientInfo });
  expect(recovered).toMatchObject({
    recovery: { state: 'ready', reason: 'owner_identity_unverified', nextAction: 'start_or_connect' },
  });
  expect(recovered?.host.state).not.toBe('succeeded');
});

it('accepts late client cleanup acknowledgement without discarding its earlier execution references', async () => {
  const { homeDir, receipt, file, outcome } = await fixture();
  outcome();
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]?.cleanup.state).toBe('unknown');
  await writeFile(file, JSON.stringify({ ...receipt, cleanup: { ...receipt.cleanup, state: 'succeeded', issues: [] } }));
  expect((await readKodaXClientExits({ homeDir, clientInfo }))[0]).toMatchObject({
    cleanup: { state: 'succeeded', runIds: receipt.cleanup.runIds, operationIds: receipt.cleanup.operationIds }, recovery: { state: 'ready' },
  });
});
