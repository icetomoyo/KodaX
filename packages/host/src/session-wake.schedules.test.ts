import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from '../../../tests/runtime-fixture.js';

/** Asks for a schedule when told to, and asks again from the turn the schedule starts. */
class ScheduleProvider extends KodaXBaseProvider {
  readonly name = 'session-schedule-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_SESSION_SCHEDULE_TEST_KEY', model: 'session-schedule-test', supportsThinking: false,
  };
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const messages = args[0];
    requests.push(structuredClone(messages));
    const last = messages.at(-1);
    const text = typeof last?.content === 'string' ? last.content : '';
    if (text.startsWith('Remind me') || text.includes('<schedule-fired')) {
      return { thinkingBlocks: [], textBlocks: [], stopReason: 'tool_use', toolBlocks: [{
        type: 'tool_use', id: `schedule-${requests.length}`, name: 'schedule',
        input: { prompt: 'check the deploy', delay_seconds: 120 },
      }] };
    }
    return { thinkingBlocks: [], toolBlocks: [], textBlocks: [{ type: 'text', text: 'ok' }], stopReason: 'end_turn' };
  }
}

let requests: KodaXMessage[][] = [];
let homeDir: string;
let runtime: Awaited<ReturnType<typeof createKodaXRuntime>>;

const start = () => createKodaXRuntime({ homeDir, defaultProvider: 'session-schedule-test' });

beforeEach(async () => {
  homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-session-schedule-'));
  requests = [];
  registerModelProvider('session-schedule-test', () => new ScheduleProvider());
  vi.stubEnv('KODAX_SESSION_SCHEDULE_TEST_KEY', 'test-only');
  runtime = await start();
});

afterEach(async () => {
  await runtime.close();
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}, 30_000);

async function scheduleFile(sessionId: string): Promise<string> {
  const name = `${encodeURIComponent(sessionId)}.json`;
  const found = (await fs.readdir(homeDir, { recursive: true }))
    .find(entry => path.basename(path.dirname(entry)) === 'schedules' && path.basename(entry) === name);
  if (found === undefined) throw new Error('The schedule was not persisted.');
  return path.join(homeDir, found);
}

const toolResults = () => requests.flatMap(frame => frame.flatMap(message => Array.isArray(message.content)
  ? message.content.flatMap(block => block.type === 'tool_result' ? [String(block.content)] : []) : []));

it('keeps a schedule the model made, fires it once after a restart, and refuses a schedule from that turn', async () => {
  const created = await runtime.sessions.create({ title: '', projectPath: homeDir });
  await runtime.sessions.updateSettings(created.id, { permissionMode: 'full-access' });
  const accepted = await runtime.runs.acceptInput({ sessionId: created.id, inputId: 'ask', text: 'Remind me to check the deploy' });
  expect((await runtime.runs.await(accepted.runId!)).phase).toBe('completed');
  const [schedule] = await runtime.sessions.schedules.list(created.id);
  expect(schedule).toEqual({ id: expect.stringMatching(/^sch_/), prompt: 'check the deploy', next: expect.any(Number) });
  expect(toolResults().at(-1)).toMatch(new RegExp(`^Scheduled ${schedule!.id}`));

  // The Host was down when it came due.
  await runtime.close();
  const file = await scheduleFile(created.id);
  const persisted = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
  await fs.writeFile(file, JSON.stringify(persisted.map(value => ({ ...value, next: Date.now() - 60_000 }))));
  runtime = await start();

  // Every later request of the wake's turn carries the same message, so count the
  // requests it opened, not the frames that hold it.
  const woken = () => requests.flatMap(frame => {
    const last = frame.at(-1);
    return last?._source === 'session-wake' ? [String(last.content)] : [];
  });
  await expect.poll(woken, { timeout: 30_000 }).toEqual([expect.stringContaining(`<schedule-fired id="${schedule!.id}"`)]);
  await expect.poll(() => toolResults().at(-1), { timeout: 30_000 }).toMatch(/cannot create schedules/);
  expect(await runtime.sessions.schedules.list(created.id)).toEqual([]);
}, 90_000);

it('lets a client create, list and delete schedules of a Session it can reach', async () => {
  const created = await runtime.sessions.create({ title: '', projectPath: homeDir });
  const schedule = await runtime.sessions.schedules.create({ sessionId: created.id, prompt: 'check CI', cron: '0 9 * * 1-5' });
  expect(schedule).toEqual({ id: expect.stringMatching(/^sch_/), prompt: 'check CI', cron: '0 9 * * 1-5', next: expect.any(Number) });
  expect(await runtime.sessions.schedules.list(created.id)).toEqual([schedule]);
  await expect(runtime.sessions.schedules.create({ sessionId: created.id, prompt: 'x', cron: 'daily' }))
    .rejects.toMatchObject({ code: 'invalid_params', message: expect.stringMatching(/five-field cron/) });
  await expect(runtime.sessions.schedules.create({ sessionId: 'missing', prompt: 'x', delaySeconds: 120 })).rejects.toThrow();
  expect(await runtime.sessions.schedules.delete({ sessionId: created.id, scheduleId: schedule.id })).toEqual({ deleted: true });
  expect(await runtime.sessions.schedules.delete({ sessionId: created.id, scheduleId: schedule.id })).toEqual({ deleted: false });
  expect(await runtime.sessions.schedules.list(created.id)).toEqual([]);
}, 30_000);
