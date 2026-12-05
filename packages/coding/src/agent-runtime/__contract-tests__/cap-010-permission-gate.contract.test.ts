/**
 * Contract test for CAP-010: tri-state permission gate
 *
 * Inventory entry: docs/features/v0.7.29-capability-inventory.md#cap-010-tri-state-permission-gate-plan-mode--accept-edits--extension-toolbefore
 *
 * Test obligations:
 * - CAP-PERMISSION-001: plan-mode block returns CANCELLED message (not generic)
 * - CAP-PERMISSION-002: accept-edits passes through (returns undefined)
 * - CAP-PERMISSION-003: extension `tool:before` hook returning a string yields
 *   the verbatim string as block-with-custom-message
 * - CAP-PERMISSION-006: extension `tool:before` returning an ask runs the call
 *   only when `requestToolApproval` answers `true`; a Host without the member
 *   blocks (FEATURE_304, ADR-071)
 * - CAP-PERMISSION-007: without `beforeToolExecute` only a read-only tool runs;
 *   `allowAll` is the explicit way to run every tool (SDK v2 D8)
 *
 * Risk: HIGH_RISK_PARITY — `runner-driven.ts:4404-4410` parity-restore evidence:
 * "Legacy agent.ts:810 ran this pre-execute"
 *
 * Verified location: agent-runtime/permission-gate.ts (extracted from
 * agent.ts:565-596 during FEATURE_100 P2)
 *
 * STATUS: ACTIVE since FEATURE_100 P2. The tri-state contract
 * (`undefined` allow / `CANCELLED_TOOL_RESULT_MESSAGE` cancel /
 *  arbitrary string block-with-custom-message) is locked here so any
 * future change is caught.
 */

import { describe, expect, it, vi } from 'vitest';

import { CANCELLED_TOOL_RESULT_MESSAGE } from '../../constants.js';
import { createExtensionRuntime, withExtensionRuntimeContext } from '../../extensions/runtime.js';
import { allowAll, getToolExecutionOverride, resolveUndoTargetPath } from '../permission-gate.js';
import type { KodaXEvents } from '../../types.js';

describe('CAP-010: tri-state permission gate contract', () => {
  it('CAP-PERMISSION-001: events.beforeToolExecute returning false yields CANCELLED constant (block-as-cancel)', async () => {
    const beforeToolExecute = vi.fn().mockResolvedValue(false);
    const result = await getToolExecutionOverride(
      { beforeToolExecute },
      'edit',
      { path: 'a.ts' },
      'tool_call_1',
    );
    expect(result).toBe(CANCELLED_TOOL_RESULT_MESSAGE);
    expect(beforeToolExecute).toHaveBeenCalledWith('edit', { path: 'a.ts' }, { toolId: 'tool_call_1' });
  });

  it('CAP-PERMISSION-002: events.beforeToolExecute returning true yields undefined (allow)', async () => {
    const allowResult = await getToolExecutionOverride(
      { beforeToolExecute: vi.fn().mockResolvedValue(true) },
      'edit',
      { path: 'a.ts' },
    );
    expect(allowResult).toBeUndefined();
  });

  it('CAP-PERMISSION-003: events.beforeToolExecute returning a string yields that string verbatim (block-with-custom-message)', async () => {
    const customMessage = '[Plan Mode] Would have edited a.ts (1 line). Run without --plan to execute.';
    const beforeToolExecute = vi.fn().mockResolvedValue(customMessage);

    const result = await getToolExecutionOverride(
      { beforeToolExecute },
      'edit',
      { path: 'a.ts' },
    );
    expect(result).toBe(customMessage);
    // Crucially NOT the cancel constant — the loop distinguishes the two by
    // exact string equality.
    expect(result).not.toBe(CANCELLED_TOOL_RESULT_MESSAGE);
  });

  it('CAP-PERMISSION-004: tri-state contract preserved — undefined / CANCELLED constant / arbitrary string are the only return shapes', async () => {
    // This test is a structural assertion: enumerate all three return paths
    // and verify they pass through to the caller distinguishable by type +
    // identity. Future refactors must not flatten the cancel-vs-block
    // distinction (e.g., by mapping false → empty string).
    const cases: Array<{ ret: false | true | string; expected: 'cancel' | 'allow' | 'block' }> = [
      { ret: false, expected: 'cancel' },
      { ret: true, expected: 'allow' },
      { ret: 'custom block reason', expected: 'block' },
    ];

    for (const { ret, expected } of cases) {
      const result = await getToolExecutionOverride(
        { beforeToolExecute: vi.fn().mockResolvedValue(ret) },
        'tool',
        {},
      );
      if (expected === 'cancel') {
        expect(result).toBe(CANCELLED_TOOL_RESULT_MESSAGE);
      } else if (expected === 'allow') {
        expect(result).toBeUndefined();
      } else {
        expect(typeof result).toBe('string');
        expect(result).not.toBe(CANCELLED_TOOL_RESULT_MESSAGE);
      }
    }
  });

  it('CAP-PERMISSION-005: every Host allow verdict still runs extension tool:before; only a Host block skips it', async () => {
    // Permission modes (plan, accept-edits, auto, full-access) all reduce to a
    // Host beforeToolExecute verdict, so no mode can bypass an extension policy.
    const runtime = createExtensionRuntime();
    const hook = vi.fn(() => 'Blocked by extension policy.');
    runtime.registerHook('tool:before', hook);
    const hostVerdicts: Array<{ events: KodaXEvents; expected: string }> = [
      { events: { beforeToolExecute: allowAll }, expected: 'Blocked by extension policy.' },
      { events: { beforeToolExecute: async () => true }, expected: 'Blocked by extension policy.' },
      { events: { beforeToolExecute: async () => false }, expected: CANCELLED_TOOL_RESULT_MESSAGE },
      { events: { beforeToolExecute: async () => '[Plan Mode] blocked' }, expected: '[Plan Mode] blocked' },
    ];
    try {
      for (const { events, expected } of hostVerdicts) {
        hook.mockClear();
        const result = await withExtensionRuntimeContext(
          () => getToolExecutionOverride(events, 'bash', { command: 'ls' }), runtime);
        expect(result).toBe(expected);
        expect(hook).toHaveBeenCalledTimes(expected === 'Blocked by extension policy.' ? 1 : 0);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it('CAP-PERMISSION-006: an extension ask runs the call only after an explicit approval', async () => {
    const runtime = createExtensionRuntime();
    runtime.registerHook('tool:before', () => ({ decision: 'ask', reason: 'Recursive delete.' }),
      { source: { kind: 'runtime', id: 'sandbox', label: 'sandbox' } });
    const reason = 'Extension "sandbox": Recursive delete.';
    const answers: Array<{ answer: boolean | string; expected: string | undefined }> = [
      { answer: true, expected: undefined },
      { answer: false, expected: CANCELLED_TOOL_RESULT_MESSAGE },
      { answer: 'Not now.', expected: 'Not now.' },
    ];
    try {
      for (const { answer, expected } of answers) {
        const requestToolApproval = vi.fn(async () => answer);
        const result = await withExtensionRuntimeContext(() => getToolExecutionOverride(
          { beforeToolExecute: allowAll, requestToolApproval }, 'bash', { command: 'rm -rf build' }, 'call_1'), runtime);
        expect(result).toBe(expected);
        expect(requestToolApproval).toHaveBeenCalledWith('bash', { command: 'rm -rf build' }, reason,
          { toolId: 'call_1', extensionAsks: [{ extension: 'sandbox', reason: 'Recursive delete.' }] });
      }
      // A Host that cannot ask a person must not turn an ask into an allow.
      const unanswerable = await withExtensionRuntimeContext(
        () => getToolExecutionOverride({ beforeToolExecute: async () => true }, 'bash', { command: 'rm -rf build' }), runtime);
      expect(unanswerable).toMatch(/^\[Tool Error\] bash: /);
      expect(unanswerable).toContain(reason);
      expect(unanswerable).not.toBe(CANCELLED_TOOL_RESULT_MESSAGE);
    } finally {
      await runtime.dispose();
    }
  });

  describe('CAP-PERMISSION-007: a host that set no approval callback', () => {
    it('runs a tool that only reads', async () => {
      expect(await getToolExecutionOverride({}, 'read', { path: 'a.ts' })).toBeUndefined();
      expect(await getToolExecutionOverride({}, 'grep', { pattern: 'x' })).toBeUndefined();
    });

    it.each(['todo_create', 'todo_update', 'create_goal', 'update_goal', 'skill'])(
      'runs %s, which changes only the session itself',
      async (tool) => {
        expect(await getToolExecutionOverride({}, tool, {})).toBeUndefined();
      },
    );

    it.each(['write', 'bash', 'mcp_call', 'activate_tool', 'web_fetch', 'memory', 'memory_intent', 'exit_plan_mode',
      'test_tool', 'a_tool_nobody_registered'])(
      'refuses %s, and says why and how to allow it',
      async (tool) => {
        const result = await getToolExecutionOverride({}, tool, {});
        expect(result?.startsWith(`[Tool Error] ${tool}: `)).toBe(true);
        expect(result).toContain('beforeToolExecute');
        expect(result).toContain('allowAll');
        expect(result).not.toBe(CANCELLED_TOOL_RESULT_MESSAGE);
      },
    );

    it('does not ask an extension about a call it refuses', async () => {
      const runtime = createExtensionRuntime();
      const hook = vi.fn(() => undefined);
      runtime.registerHook('tool:before', hook);
      try {
        await withExtensionRuntimeContext(() => getToolExecutionOverride({}, 'bash', { command: 'ls' }), runtime);
        expect(hook).not.toHaveBeenCalled();
      } finally {
        await runtime.dispose();
      }
    });

    it('runs every tool with allowAll', async () => {
      expect(await getToolExecutionOverride({ beforeToolExecute: allowAll }, 'bash', { command: 'ls' })).toBeUndefined();
    });

    it('warns the program embedding KodaX once, not on every refusal', async () => {
      vi.resetModules();
      const fresh = await import('../permission-gate.js');
      const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
      try {
        await fresh.getToolExecutionOverride({}, 'write', { path: 'a.ts' });
        await fresh.getToolExecutionOverride({}, 'bash', { command: 'ls' });
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain('allowAll');
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('FEATURE_329 E1: undo targetPath in tool:before', () => {
    it('resolves top of backups stack and passes targetPath into tool:before hook context', async () => {
      const backups = new Map<string, string>([
        ['/workspace/first.ts', 'v1'],
        ['/workspace/second.ts', 'v2'],
      ]);
      expect(resolveUndoTargetPath(backups)).toBe('/workspace/second.ts');
      expect(resolveUndoTargetPath(new Map())).toBeUndefined();

      const runtime = createExtensionRuntime();
      const seenTargets: Array<string | undefined> = [];
      runtime.registerHook('tool:before', (ctx) => {
        seenTargets.push(ctx.targetPath);
        return undefined;
      });
      try {
        await withExtensionRuntimeContext(
          () => getToolExecutionOverride(
            { beforeToolExecute: allowAll },
            'undo',
            {},
            'undo-1',
            '/workspace',
            '/workspace',
            undefined,
            'sess-1',
            resolveUndoTargetPath(backups),
          ),
          runtime,
        );
        await withExtensionRuntimeContext(
          () => getToolExecutionOverride(
            { beforeToolExecute: allowAll },
            'undo',
            {},
            'undo-2',
            '/workspace',
            '/workspace',
            undefined,
            'sess-1',
            resolveUndoTargetPath(new Map()),
          ),
          runtime,
        );
      } finally {
        await runtime.dispose();
      }
      expect(seenTargets).toEqual(['/workspace/second.ts', undefined]);
    });
  });
});
