import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { actorQueueId, getMessageQueue, type KodaXTaskResultMetadata } from '@kodax-ai/agent';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXMessage, type KodaXStreamResult } from '@kodax-ai/llm';
import { FileSessionStorage } from '@kodax-ai/repl';
import type { ClientItemContent, ClientSessionView, ClientViewItem } from '@kodax-ai/coding/client-contract';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";
import type { KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

/** The engine as the Host runs it; reopening it is a Host restart. */
async function openRuntime(homeDir: string) {
  const runtime = await createKodaXRuntime({ homeDir, defaultProvider: 'task-report-fixture' });
  return { runtime, close: () => runtime.close() };
}

/** A v2 owner client of an in-process Host over the same data root. */
async function openV2Host(homeDir: string) {
  const host = await createKodaXHost({ home: path.join(homeDir, '.kodax'), defaultProvider: 'task-report-fixture' });
  try {
    const client = await host.connect({ client: { name: 'task-report-test', version: '1.0.0' } });
    return { client, close: async () => { client.close(); await host.close(); } };
  } catch (error: unknown) { await host.close(); throw error; }
}

/** Every page of one v2 item's text. */
async function readV2Item(client: KodaXHostClient<'local'>, sessionId: string, itemId: string): Promise<string> {
  let body = '';
  let cursor: string | undefined;
  do {
    const page = await client.call('item.read', { sessionId, itemId, ...(cursor === undefined ? {} : { cursor }) });
    body += page.text;
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return body;
}

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const reports = (items: readonly ClientViewItem[]) => items.filter(item => item.taskResult);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
async function readBody(read: (offset: number) => Promise<ClientItemContent | null>): Promise<string> {
  let body = '', offset = 0;
  for (;;) {
    const chunk = await read(offset);
    expect(chunk).not.toBeNull();
    body += chunk!.text;
    if (chunk!.nextOffset === undefined) return body;
    offset = chunk!.nextOffset;
  }
}

it.each([1, 3])('preserves %s queued task reports over live Product IPC, history and Host restart', async count => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-client-task-results-'));
  vi.stubEnv('KODAX_TASK_REPORT_KEY', 'fixture-only');
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  const requests: KodaXMessage[][] = [];
  class Provider extends KodaXBaseProvider {
    readonly name = 'task-report-fixture';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_TASK_REPORT_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
      requests.push(structuredClone(messages));
      if (requests.length > 8) throw new Error('Offline report fixture exceeded its request bound.');
      return { textBlocks: [{ type: 'text', text: 'Root task completed; child outcomes retained.' }],
        thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('task-report-fixture', () => new Provider());
  let engine: Awaited<ReturnType<typeof openRuntime>> | undefined;
  let v2: Awaited<ReturnType<typeof openV2Host>> | undefined;
  try {
    engine = await openRuntime(root);
    let runtime = engine.runtime;
    const session = await runtime.sessions.create({ projectPath: root });
    await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', permissionMode: 'full-access' });
    const delivered: KodaXTaskResultMetadata[] = (['completed', 'failed', 'cancelled'] as const).slice(0, count).map((status, index) => ({
      type: 'task_result', source: index === 0 ? 'workflow' : 'child_task', runId: index === 0 ? 'workflow-1' : undefined,
      taskId: `child-${index}`, title: `/root/worker-${index}`, status,
      summary: '\n# Report\n```xml\n<node value="&amp; literal"/>\n```\n' + (index === 0 ? '图文🙂'.repeat(40_000) : 'Same body'),
    }));
    const views: ClientSessionView[] = [];
    let rootRunId: string | undefined;
    const observation = await runtime.sessions.observeView(session.id, view => views.push(view));
    try {
      for (const result of delivered) getMessageQueue().enqueue({ priority: 'background', mode: 'task-notification',
        agentId: actorQueueId(session.id, '/root'), taskResult: result,
        content: `<agent-completed turn_id="${result.taskId}" state="${result.status}">\n${xml(result.summary!)}\n</agent-completed>` });
      const accepted = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'root-query', text: 'Read the delivered reports and finish.' });
      rootRunId = accepted.runId;
      const outcome = await runtime.runs.await(accepted.runId!);
      expect(outcome).toMatchObject({ phase: 'completed' });
      expect(outcome.failureDetail).toBeUndefined();
      await expect.poll(() => reports(views.at(-1)?.items ?? []).length, { timeout: 15_000 }).toBe(count);
      expect(requests.some(messages => messages.some(message => message._taskResult || message._taskResults))).toBe(true);
    } finally { observation.close(); }
    const live = reports(views.at(-1)!.items);
    expect(live.map(item => item.taskResult?.status)).toEqual(delivered.map(result => result.status));
    expect(live.map(item => item.taskResult?.source)).toEqual(delivered.map(result => result.source));
    const identities = live.map(item => item.id);
    const verify = async () => {
      const current: ClientSessionView[] = [];
      const subscription = await runtime.sessions.observeView(session.id, view => current.push(view));
      try {
        await expect.poll(() => reports(current.at(-1)?.items ?? []).length, { timeout: 15_000 }).toBe(count);
        expect(reports(current.at(-1)!.items).map(item => item.id)).toEqual(identities);
        const rootState = await runtime.runs.get(rootRunId!);
        expect(rootState).toMatchObject({ phase: 'completed' });
        expect(rootState?.failureDetail).toBeUndefined();
        const history = await runtime.sessions.readHistory(session.id, { limit: 50 });
        const historical = reports(history.items);
        expect(historical.map(item => item.taskResult)).toEqual(live.map(item => item.taskResult));
        for (const [index, item] of historical.entries()) {
          const body = await readBody(offset => runtime.sessions.readHistoryEntry(session.id, item.id, { offset }));
          expect(hash(body)).toBe(hash(delivered[index]!.summary!));
          const visible = await readBody(offset => runtime.sessions.readViewItem(session.id, identities[index]!, { offset }));
          expect(hash(visible)).toBe(hash(body));
        }
      } finally { subscription.close(); }
    };
    await verify();
    await engine.close();
    engine = await openRuntime(root);
    runtime = engine.runtime;
    await verify();
    await engine.close();
    engine = undefined;

    // A v2 client tells each report and its status apart in the view and in history.
    v2 = await openV2Host(root);
    const expected = delivered.map(result => ({
      source: result.source, status: result.status, taskId: result.taskId, title: result.title,
      ...(result.runId === undefined ? {} : { runId: result.runId }),
    }));
    const v2Views: (readonly { readonly id: string; readonly task?: unknown }[])[] = [];
    const v2Observation = await v2.client.observeSession(session.id, { onView: view => { v2Views.push(view.items); } });
    try {
      await expect.poll(() => (v2Views.at(-1) ?? []).filter(item => item.task).length, { timeout: 15_000 }).toBe(count);
    } finally { v2Observation.close(); }
    const v2Live = v2Views.at(-1)!.filter(item => item.task);
    expect(v2Live.map(item => item.task)).toEqual(expected);
    const v2History = (await v2.client.call('history.read', { sessionId: session.id, limit: 50 })).items.filter(item => item.task);
    expect(v2History.map(item => item.task)).toEqual(expected);
    for (const [index, item] of v2Live.entries()) {
      expect(hash(await readV2Item(v2.client, session.id, item.id))).toBe(hash(delivered[index]!.summary!));
    }
  } finally {
    await engine?.close();
    await v2?.close();
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);

it('restores explicitly sourced legacy reports without inferring status from prose', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-client-legacy-report-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, '.kodax/sessions'), configHome: path.join(root, '.kodax'), cwd: root });
  await storage.save('legacy-report', { title: 'Legacy', gitRoot: root, scope: 'user', messages: [
    { role: 'user', _source: 'task-completed', _synthetic: true,
      content: '<task-completed task_id="old">failed: quoted &amp;amp; text</task-completed>' },
  ] });
  let engine: Awaited<ReturnType<typeof openRuntime>> | undefined;
  let v2: Awaited<ReturnType<typeof openV2Host>> | undefined;
  try {
    engine = await openRuntime(root);
    const page = await engine.runtime.sessions.readHistory('legacy-report');
    expect(reports(page.items)).toHaveLength(1);
    expect(reports(page.items)[0]).toMatchObject({ type: 'event', text: 'failed: quoted &amp; text',
      taskResult: { taskId: 'old', status: 'unknown', reportFormat: 'markdown' } });
    await engine.close();
    engine = undefined;

    v2 = await openV2Host(root);
    const reported = (await v2.client.call('history.read', { sessionId: 'legacy-report' })).items.filter(item => item.task);
    expect(reported).toEqual([expect.objectContaining({ type: 'event', text: 'failed: quoted &amp; text',
      task: expect.objectContaining({ taskId: 'old', status: 'unknown' }) })]);
  } finally {
    await engine?.close();
    await v2?.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
