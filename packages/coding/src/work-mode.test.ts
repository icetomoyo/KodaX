import { expect, it, vi } from 'vitest';
import { migrateLegacyWorkMode, resolveToolMode, resolveWorkMode } from './index.js';
import type { KodaXContextOptions, KodaXToolMode } from './types.js';

const toolModes = ['direct', 'script'] as const;

it.each(['agent', 'coding'] as const)('resolves %s without changing Coder defaults or specialist children', workMode => {
  expect(resolveWorkMode({})).toBe('coding');
  expect(resolveWorkMode({ workMode })).toBe(workMode);
  expect(resolveWorkMode({ workMode, context: { currentAgentId: '/root/child' } })).toBe(workMode);
  const declarations: KodaXContextOptions[] = [
    { agentProfile: { id: 'partner' } },
    { toolVisibilityPolicy: () => true },
    { systemPromptOverride: 'Host instructions' },
  ];
  for (const context of declarations) {
    expect(resolveWorkMode({ workMode, context })).toBe('coding');
    expect(resolveWorkMode({ workMode, context: { ...context, currentAgentId: '/root/expert' } })).toBe('coding');
    expect(resolveWorkMode({ workMode, context: { ...context, workModePolicy: 'intersect' } })).toBe(workMode);
    expect(resolveWorkMode({ workMode, context: {
      ...context, workModePolicy: 'intersect', currentAgentId: '/root/child',
    } })).toBe(workMode);
  }
});

it.each(toolModes)('resolves %s on either work surface and withdraws it from a surface that owns its tools', toolMode => {
  expect(resolveToolMode({})).toBe('script');
  for (const workMode of ['agent', 'coding'] as const) {
    expect(resolveToolMode({ workMode, toolMode })).toBe(toolMode);
    // The orthogonal pair: selecting a tool mode never moves the work surface.
    expect(resolveWorkMode({ workMode, toolMode })).toBe(workMode);
  }
  const declarations: KodaXContextOptions[] = [
    { agentProfile: { id: 'partner' } },
    { toolVisibilityPolicy: () => true },
    { systemPromptOverride: 'Host instructions' },
  ];
  for (const context of declarations) {
    expect(resolveToolMode({ toolMode, context })).toBe('direct');
    expect(resolveToolMode({ toolMode, context: { ...context, workModePolicy: 'intersect' } })).toBe(toolMode);
    expect(resolveToolMode({ toolMode, context: {
      ...context, workModePolicy: 'intersect', currentAgentId: '/root/expert',
    } })).toBe('direct');
  }
  // A child Agent runs its own leaf loop and has no Script entry to fall back to.
  expect(resolveToolMode({ toolMode, context: { currentAgentId: '/root/expert' } })).toBe('direct');
});

it('refuses the retired script work mode and retired/unknown tool modes instead of guessing one', () => {
  expect(() => resolveWorkMode({ workMode: 'script' as 'coding' })).toThrow('Supported modes: agent, coding.');
  expect(() => resolveToolMode({ workMode: 'script' as 'coding' })).toThrow('Supported modes: agent, coding.');
  expect(() => resolveToolMode({ toolMode: 'code_mode' as KodaXToolMode }))
    .toThrow('Supported modes: direct, script.');
  expect(() => resolveToolMode({ toolMode: 'code_mode_only' as KodaXToolMode }))
    .toThrow('Supported modes: direct, script.');
});

it('rejects unknown composition policies instead of silently retaining Coding', () => {
  expect(() => resolveWorkMode({ workMode: 'agent', context: {
    workModePolicy: 'replace' as 'intersect',
  } })).toThrow('Unsupported work mode policy');
  expect(() => resolveToolMode({ toolMode: 'script', context: {
    workModePolicy: 'replace' as 'intersect',
  } })).toThrow('Unsupported work mode policy');
});

it('migrates retired work/tool mode names to the orthogonal direct/script pair', () => {
  expect(migrateLegacyWorkMode('script')).toEqual({ workMode: 'coding', toolMode: 'script' });
  expect(migrateLegacyWorkMode('script', 'direct')).toEqual({ workMode: 'coding', toolMode: 'script' });
  expect(migrateLegacyWorkMode('agent')).toEqual({ workMode: 'agent' });
  expect(migrateLegacyWorkMode('coding', 'code_mode')).toEqual({ workMode: 'coding', toolMode: 'script' });
  expect(migrateLegacyWorkMode(undefined, 'code_mode_only')).toEqual({ toolMode: 'script' });
  expect(migrateLegacyWorkMode(undefined, 'script')).toEqual({ toolMode: 'script' });
  expect(migrateLegacyWorkMode(undefined, 'direct')).toEqual({ toolMode: 'direct' });
  expect(migrateLegacyWorkMode(undefined, undefined)).toEqual({});
  expect(migrateLegacyWorkMode('nonsense', 'nonsense')).toEqual({});
});

it('names a script executor that cannot run so the Host can answer unavailable', async () => {
  vi.doMock('./agent-runtime/script/cell.js', () => ({
    runScriptCell: async () => ({ status: 'failed', error: 'script-worker.cjs is missing' }),
  }));
  const { assertWorkModeAvailable } = await import('./work-mode.js');
  await expect(assertWorkModeAvailable({ toolMode: 'script' })).rejects.toMatchObject({
    code: 'script_executor_unavailable', message: expect.stringContaining('script-worker.cjs is missing'),
  });
  // Direct calls never reach the executor, so an unavailable Worker does not block them.
  await expect(assertWorkModeAvailable({ workMode: 'agent', toolMode: 'direct' })).resolves.toBeUndefined();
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

it('re-probes until the executor works, then stops paying for the proof', async () => {
  let probes = 0;
  let broken = true;
  vi.doMock('./agent-runtime/script/cell.js', () => ({
    runScriptCell: async () => {
      probes += 1;
      return broken ? { status: 'failed', error: 'quickjs wasm is missing' } : { status: 'completed', value: true };
    },
  }));
  const { assertScriptExecutorAvailable, assertWorkModeAvailable } = await import('./work-mode.js');
  await expect(assertScriptExecutorAvailable()).rejects.toMatchObject({ code: 'script_executor_unavailable' });
  await expect(assertScriptExecutorAvailable()).rejects.toMatchObject({ code: 'script_executor_unavailable' });
  expect(probes).toBe(2);
  broken = false;
  await expect(assertScriptExecutorAvailable()).resolves.toBeUndefined();
  await expect(assertScriptExecutorAvailable()).resolves.toBeUndefined();
  await expect(assertWorkModeAvailable({ toolMode: 'script' })).resolves.toBeUndefined();
  expect(probes).toBe(3);
  vi.doUnmock('./agent-runtime/script/cell.js');
});

it('keeps the leaf Agent entry on direct calls when script tool mode is explicitly requested', async () => {
  const { runLeafAgent } = await import('./agent.js');
  await expect(runLeafAgent({ provider: 'fixture', toolMode: 'script' }, 'work'))
    .rejects.toThrow('Script requires the managed Run entry');
});
