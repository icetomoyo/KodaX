import { expect, it, vi } from 'vitest';
import { resolveWorkMode } from './index.js';
import type { KodaXContextOptions } from './types.js';

it.each(['agent', 'coding', 'script'] as const)('resolves %s without changing Coder defaults or specialist children', workMode => {
  expect(resolveWorkMode({})).toBe('coding');
  expect(resolveWorkMode({ workMode })).toBe(workMode);
  const declarations: KodaXContextOptions[] = [
    { agentProfile: { id: 'partner' } },
    { toolVisibilityPolicy: () => true },
    { systemPromptOverride: 'Host instructions' },
  ];
  for (const context of declarations) {
    expect(resolveWorkMode({ workMode, context })).toBe('coding');
    expect(resolveWorkMode({ workMode, context: { ...context, workModePolicy: 'intersect' } })).toBe(workMode);
    expect(resolveWorkMode({ workMode, context: {
      ...context, workModePolicy: 'intersect', currentAgentId: '/root/expert',
    } })).toBe('coding');
  }
});

it('rejects unknown composition policies instead of silently retaining Coding', () => {
  expect(() => resolveWorkMode({ workMode: 'agent', context: {
    workModePolicy: 'replace' as 'intersect',
  } })).toThrow('Unsupported work mode policy');
});

it('names a script executor that cannot run so the Host can answer unavailable', async () => {
  vi.doMock('./agent-runtime/script/cell.js', () => ({
    runScriptCell: async () => ({ status: 'failed', error: 'script-worker.cjs is missing' }),
  }));
  const { assertWorkModeAvailable } = await import('./work-mode.js');
  await expect(assertWorkModeAvailable({ workMode: 'script' })).rejects.toMatchObject({
    code: 'script_executor_unavailable', message: expect.stringContaining('script-worker.cjs is missing'),
  });
  vi.doUnmock('./agent-runtime/script/cell.js');
});

it('probes the script executor without a work mode so explicit Script calls fail closed', async () => {
  vi.doMock('./agent-runtime/script/cell.js', () => ({
    runScriptCell: async () => ({ status: 'failed', error: 'quickjs wasm is missing' }),
  }));
  const { assertScriptExecutorAvailable } = await import('./work-mode.js');
  await expect(assertScriptExecutorAvailable()).rejects.toMatchObject({
    code: 'script_executor_unavailable', message: expect.stringContaining('quickjs wasm is missing'),
  });
  vi.doUnmock('./agent-runtime/script/cell.js');
  await expect(assertScriptExecutorAvailable()).resolves.toBeUndefined();
});
