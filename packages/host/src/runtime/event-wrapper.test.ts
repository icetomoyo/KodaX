import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createExecutionFactsStore } from '../execution-facts.js';
import { wrapKodaXEvents, type RuntimeEventOptions } from './event-wrapper.js';
import type { RuntimePersistence, RuntimeRunRecord } from './internal-types.js';
import { markRunTerminal } from './run-state.js';

describe('wrapKodaXEvents executionFacts honesty (H05 / HC-02)', () => {
  const dirs: string[] = [];

  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop()!;
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });

  async function createHarness() {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kodax-event-wrapper-'));
    dirs.push(dir);
    const owner = {
      ownerId: 'owner-live',
      runtimeId: 'runtime-live',
      pid: process.pid,
      startedAt: new Date().toISOString(),
    };
    const executionFacts = createExecutionFactsStore(dir, owner);
    executionFacts.created('session-1');

    const abortController = new AbortController();
    const record = {
      runId: 'run-1',
      sessionId: 'session-1',
      turnId: 'turn-1',
      phase: 'running',
      startedAt: new Date().toISOString(),
      sessionOrder: 1,
      mode: 'managed_task',
      permissionMode: 'full-access',
      abortController,
      interruptInputs: [],
    } as unknown as RuntimeRunRecord;

    const options: RuntimeEventOptions = {
      executionFacts,
      onPlanApproved: async () => true,
      display: {},
      bus: {
        emit: vi.fn(),
        subscribe: vi.fn(() => () => undefined),
      } as unknown as RuntimeEventOptions['bus'],
      permissions: {
        list: () => [],
        find: () => undefined,
        trackAndWait: vi.fn(),
      } as unknown as RuntimeEventOptions['permissions'],
      userInputs: {
        list: () => [],
        find: () => undefined,
        trackAndWait: vi.fn(),
      } as unknown as RuntimeEventOptions['userInputs'],
      enableSharedInteractions: false,
      record,
      onTurnStarted: vi.fn(),
      onPhase: vi.fn(),
      onContextRecoveryChanged: vi.fn(),
      onEffectiveConfigChanged: vi.fn(),
      onStage: vi.fn(),
      onMidTurnUserMessages: vi.fn(),
    };

    const { events } = wrapKodaXEvents(options);
    return { events, executionFacts, abortController, record };
  }

  it('never stamps state completed in onToolExecutionEnd when the run is aborted before onToolResult', async () => {
    const { events, executionFacts, abortController } = await createHarness();
    events.onToolUseStart?.({ id: 'call_1', name: 'bash', input: { command: 'sleep 60' } });
    events.onToolExecutionStart?.({ id: 'call_1', name: 'bash' });
    abortController.abort(new Error('user aborted'));
    events.onToolExecutionEnd?.({ id: 'call_1', name: 'bash' });

    const tools = (await executionFacts.service.readTools('session-1')).items;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolId: 'call_1',
      name: 'bash',
      state: 'unknown',
    });
    expect(tools[0]?.state).not.toBe('completed');
    expect(tools[0]?.result).toBeUndefined();
  });

  it('allows a subsequent cooperative cancelled onToolResult to finalize cleanly instead of downgrading to not_executed', async () => {
    const { events, executionFacts, abortController } = await createHarness();
    events.onToolUseStart?.({ id: 'call_2', name: 'bash', input: { command: 'echo partial' } });
    events.onToolExecutionStart?.({ id: 'call_2', name: 'bash' });
    abortController.abort(new Error('user aborted'));
    events.onToolExecutionEnd?.({ id: 'call_2', name: 'bash' });
    events.onToolResult?.({
      id: 'call_2',
      name: 'bash',
      content: 'partial\n[Cancelled] Operation cancelled by user',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_2',
        content: 'partial\n[Cancelled] Operation cancelled by user',
        is_error: true,
        metadata: { cancelled: true },
      },
    });

    const tools = (await executionFacts.service.readTools('session-1')).items;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolId: 'call_2',
      state: 'completed',
      result: 'cancelled',
    });
  });

  it('records state unknown (without result) when onToolResult reports outcomeUnknown even if cancelled is also true', async () => {
    const { events, executionFacts, abortController } = await createHarness();
    events.onToolUseStart?.({ id: 'call_3', name: 'bash', input: { command: 'deploy.sh' } });
    events.onToolExecutionStart?.({ id: 'call_3', name: 'bash' });
    abortController.abort(new Error('user aborted'));
    events.onToolExecutionEnd?.({ id: 'call_3', name: 'bash' });
    events.onToolResult?.({
      id: 'call_3',
      name: 'bash',
      content: '[Unknown] Process cleanup failed',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_3',
        content: '[Unknown] Process cleanup failed',
        is_error: true,
        metadata: { outcomeUnknown: true, cancelled: true },
      },
    });

    const tools = (await executionFacts.service.readTools('session-1')).items;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolId: 'call_3',
      state: 'unknown',
    });
    expect(tools[0]?.result).toBeUndefined();
  });

  it('does not overwrite an outcomeUnknown state when onToolResult arrives before onToolExecutionEnd', async () => {
    const { events, executionFacts } = await createHarness();
    events.onToolUseStart?.({ id: 'call_4', name: 'mcp_call', input: {} });
    events.onToolExecutionStart?.({ id: 'call_4', name: 'mcp_call' });
    events.onToolResult?.({
      id: 'call_4',
      name: 'mcp_call',
      content: '[Tool Error] Remote outcome is unknown',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_4',
        content: '[Tool Error] Remote outcome is unknown',
        is_error: true,
        metadata: { outcomeUnknown: true },
      },
    });
    events.onToolExecutionEnd?.({ id: 'call_4', name: 'mcp_call' });

    const tools = (await executionFacts.service.readTools('session-1')).items;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolId: 'call_4',
      state: 'unknown',
    });
    expect(tools[0]?.result).toBeUndefined();
  });

  it('still records not_executed when onToolResult fires without onToolExecutionStart', async () => {
    const { events, executionFacts } = await createHarness();
    events.onToolUseStart?.({ id: 'call_5', name: 'bash', input: { command: 'rm -rf /' } });
    events.onToolResult?.({
      id: 'call_5',
      name: 'bash',
      content: '[Cancelled] Operation cancelled by user',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_5',
        content: '[Cancelled] Operation cancelled by user',
        is_error: true,
        metadata: { cancelled: true },
      },
    });

    const tools = (await executionFacts.service.readTools('session-1')).items;
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({
      toolId: 'call_5',
      state: 'not_executed',
      result: 'cancelled',
    });
  });

  it('forces terminal.effectOutcome to unknown on non-completed runs after any outcomeUnknown tool', async () => {
    const { events, record } = await createHarness();
    events.onToolUseStart?.({ id: 'call_unknown', name: 'bash', input: { command: 'deploy.sh' } });
    events.onToolExecutionStart?.({ id: 'call_unknown', name: 'bash' });
    events.onToolResult?.({
      id: 'call_unknown',
      name: 'bash',
      content: '[Tool Error] Side effect outcome is unknown.',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_unknown',
        content: '[Tool Error] Side effect outcome is unknown.',
        is_error: true,
        metadata: { outcomeUnknown: true },
      },
    });
    expect(record.hasUnknownToolOutcome).toBe(true);

    const bus = { emit: vi.fn(), subscribe: vi.fn(() => () => undefined) } as unknown as RuntimeEventOptions['bus'];
    const persistence = {
      saveRunStatus: vi.fn((status) => status),
    } as unknown as RuntimePersistence;

    markRunTerminal(bus, persistence, record, 'failed', {
      code: 'run_failed',
      effectOutcome: 'known',
      message: 'Upstream 400 after unknown tool',
    });

    expect(record.terminal).toMatchObject({
      kind: 'failed',
      code: 'run_failed',
      effectOutcome: 'unknown',
    });
  });

  it('marks hasUnknownToolOutcome when an aborted tool ends without onToolResult and keeps completed runs unaffected', async () => {
    const { events, abortController, record } = await createHarness();
    events.onToolUseStart?.({ id: 'call_unsettled', name: 'bash', input: { command: 'sleep 10' } });
    events.onToolExecutionStart?.({ id: 'call_unsettled', name: 'bash' });
    abortController.abort(new Error('stop'));
    events.onToolExecutionEnd?.({ id: 'call_unsettled', name: 'bash' });
    expect(record.hasUnknownToolOutcome).toBe(true);

    const bus = { emit: vi.fn(), subscribe: vi.fn(() => () => undefined) } as unknown as RuntimeEventOptions['bus'];
    const persistence = {
      saveRunStatus: vi.fn((status) => status),
    } as unknown as RuntimePersistence;

    markRunTerminal(bus, persistence, record, 'completed', {
      code: 'completed',
      effectOutcome: 'known',
    });
    expect(record.terminal?.effectOutcome).toBe('known');
  });

  it('clears transient unsettled aborted flag when clean cancelled onToolResult arrives after onToolExecutionEnd, while keeping genuinely unsettled or confirmed unknown tools latched', async () => {
    const { events, abortController, record } = await createHarness();
    events.onToolUseStart?.({ id: 'call_clean_1', name: 'read', input: { path: 'a.txt' } });
    events.onToolUseStart?.({ id: 'call_clean_2', name: 'read', input: { path: 'b.txt' } });
    events.onToolExecutionStart?.({ id: 'call_clean_1', name: 'read' });
    events.onToolExecutionStart?.({ id: 'call_clean_2', name: 'read' });
    abortController.abort(new Error('user cancel'));

    // Runner finally fires onToolExecutionEnd BEFORE onToolResult for both calls.
    events.onToolExecutionEnd?.({ id: 'call_clean_1', name: 'read' });
    events.onToolExecutionEnd?.({ id: 'call_clean_2', name: 'read' });
    expect(record.hasUnknownToolOutcome).toBe(true);

    // Settling only the first call cleanly keeps hasUnknownToolOutcome true while the second is still unsettled.
    events.onToolResult?.({
      id: 'call_clean_1',
      name: 'read',
      content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_clean_1',
        content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
        is_error: true,
        metadata: { cancelled: true },
      },
    });
    expect(record.hasUnknownToolOutcome).toBe(true);

    // Once the second call also settles cleanly, hasUnknownToolOutcome clears back to false.
    events.onToolResult?.({
      id: 'call_clean_2',
      name: 'read',
      content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_clean_2',
        content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
        is_error: true,
        metadata: { cancelled: true },
      },
    });
    expect(record.hasUnknownToolOutcome).toBe(false);

    const bus = { emit: vi.fn(), subscribe: vi.fn(() => () => undefined) } as unknown as RuntimeEventOptions['bus'];
    const persistence = {
      saveRunStatus: vi.fn((status) => status),
    } as unknown as RuntimePersistence;

    markRunTerminal(bus, persistence, record, 'cancelled', {
      code: 'cancelled',
      effectOutcome: 'known',
      message: 'clean cancel',
    });
    expect(record.terminal?.effectOutcome).toBe('known');
  });

  it('keeps hasUnknownToolOutcome latched when a confirmed outcomeUnknown tool is followed by a clean cancelled tool', async () => {
    const { events, abortController, record } = await createHarness();
    events.onToolUseStart?.({ id: 'call_unk', name: 'bash', input: { command: 'deploy.sh' } });
    events.onToolUseStart?.({ id: 'call_clean', name: 'read', input: { path: 'a.txt' } });
    events.onToolExecutionStart?.({ id: 'call_unk', name: 'bash' });
    events.onToolExecutionStart?.({ id: 'call_clean', name: 'read' });
    abortController.abort(new Error('user cancel'));

    events.onToolExecutionEnd?.({ id: 'call_unk', name: 'bash' });
    events.onToolExecutionEnd?.({ id: 'call_clean', name: 'read' });
    events.onToolResult?.({
      id: 'call_unk',
      name: 'bash',
      content: '[Unknown] Shell cleanup unverified',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_unk',
        content: '[Unknown] Shell cleanup unverified',
        is_error: true,
        metadata: { cancelled: true, outcomeUnknown: true },
      },
    });
    events.onToolResult?.({
      id: 'call_clean',
      name: 'read',
      content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
      toolResult: {
        type: 'tool_result',
        tool_use_id: 'call_clean',
        content: '[Cancelled] read: Operation cancelled while running (read-only tool; no state modified).',
        is_error: true,
        metadata: { cancelled: true },
      },
    });

    expect(record.hasUnknownToolOutcome).toBe(true);
  });
});
