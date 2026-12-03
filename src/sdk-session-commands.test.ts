/**
 * The REPL's /tree command through the production v2 session binding.
 * The other session commands over v2 are covered in src/repl-host/sessions.test.ts.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { createInteractiveContext, executeCommand, type CommandCallbacks } from '@kodax-ai/repl';
import { disposeReplHosts, replHost } from '../tests/repl-v2-host.js';
import { HostProtocolError } from './host-protocol/codec.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createReplSessionBindings } from './repl-host/sessions.js';

afterEach(disposeReplHosts, 60_000);

async function hostWithTurns(turns: number) {
  const host = await replHost('answer');
  for (let turn = 0; turn < turns; turn += 1) {
    const accepted = await host.plane.submit({ sessionId: host.sessionId, text: `turn ${turn}`, inputId: createRequestId() });
    await host.plane.awaitRun(host.sessionId, accepted.runId!);
  }
  return host;
}

it('shows Host missing and operation failures through the production tree command binding', async () => {
  const host = await hostWithTurns(1);
  const { sessionId, homeDir } = host;
  // Each failure is thrown by the Host's answer to the tree change, as the connection would deliver it.
  let failure: Error | undefined;
  const failing = {
    ...host.client,
    call: (async (method: string, params?: unknown) => {
      if (failure !== undefined && (method === 'session.branch.select' || method === 'session.lineage.label')) throw failure;
      return (host.client.call as (method: string, params?: unknown) => Promise<unknown>)(method, params);
    }) as typeof host.client.call,
  };
  const { sessions: binding } = createReplSessionBindings(failing, async () => undefined);
  const context = await createInteractiveContext({ sessionId, gitRoot: homeDir });
  const config = { provider: 'test', thinking: false, reasoningMode: 'off' as const,
    agentMode: 'ama' as const, permissionMode: 'accept-edits' as const };
  const callbacks: CommandCallbacks = {
    ui: { select: async () => undefined, confirm: async () => false, input: async () => undefined },
    exit: () => {}, saveSession: async () => {}, loadSession: async () => 'missing',
    listSessions: async () => {}, clearHistory: () => {}, printHistory: () => {},
    switchSessionBranch: async selector =>
      await binding.setActiveEntry({ sessionId, selector }) ? 'switched' : 'missing',
    labelSessionBranch: (selector, label) => binding.setLabel({ sessionId, selector, label }),
  };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    // v2 answers an entry nothing matches with conflict/entry_not_found, which the binding reads as "not found".
    for (const args of [['missing-entry'], ['label', 'missing-entry', 'checkpoint']]) {
      log.mockClear();
      await executeCommand({ command: 'tree', args }, context, callbacks, config);
      const output = log.mock.calls.flat().join('\n');
      expect(output).toContain('Tree entry not found: missing-entry');
      expect(output).not.toContain('Command failed');
    }
    // Every other failure, including a conflict for another reason, is the command failing, not a missing entry.
    for (const error of [
      new HostProtocolError('conflict', 'Session is busy with an active Run.', { reason: 'busy' }),
      Object.assign(new Error('Disk write denied.'), { code: 'EACCES' }),
      new Error('Runtime connection was closed.'),
    ]) {
      failure = error;
      for (const args of [['existing-entry'], ['label', 'existing-entry', 'checkpoint']]) {
        log.mockClear();
        expect(await executeCommand({ command: 'tree', args }, context, callbacks, config)).toBe(false);
        const output = log.mock.calls.flat().join('\n');
        expect(output).toContain(`Command failed: ${error.message}`);
        expect(output).not.toContain('Tree entry not found');
      }
    }
  } finally {
    log.mockRestore();
  }
});

it('asks the Host to summarize the branch it leaves and deletes one Session', async () => {
  const { client, sessionId } = await hostWithTurns(2);
  const { sessions } = createReplSessionBindings(client, async () => undefined);
  const before = (await sessions.readLineage!(sessionId))!;
  const branchRoot = before.entries.find(entry => entry.type === 'message')!.id;
  expect(await sessions.setActiveEntry({ sessionId, selector: branchRoot, summarizeCurrentBranch: true })).toBe(true);
  expect((await sessions.readLineage!(sessionId))!.entries.at(-1)?.type).toBe('branch_summary');

  const forked = (await sessions.fork({ sessionId }))!;
  await sessions.delete(forked);
  expect((await sessions.list!({})).map(session => session.id)).toEqual([sessionId]);
});
