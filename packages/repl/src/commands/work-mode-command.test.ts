import { expect, it, vi } from 'vitest';
import { workModeCommand } from './work-mode-command.js';

it.each(['agent', 'coding', 'script'] as const)('applies %s through the Session owner only', async mode => {
  const setWorkMode = vi.fn(async () => undefined);
  const setAgentMode = vi.fn();
  const setPermissionMode = vi.fn();
  const config = { agentMode: 'ama', workMode: 'coding' };
  expect(await workModeCommand.handler([mode], {} as never, { setWorkMode, setAgentMode, setPermissionMode } as never, config as never)).toMatchObject({ success: true });
  expect(setWorkMode).toHaveBeenCalledExactlyOnceWith(mode);
  expect(setAgentMode).not.toHaveBeenCalled();
  expect(setPermissionMode).not.toHaveBeenCalled();
  expect(config).toEqual({ agentMode: 'ama', workMode: 'coding' });
});

// FEATURE_330 C5: the retired name is an entry alias, so what the Session runs as is reported as the pair.
it('reports the retired script selection as the surface and the tool mode it means', async () => {
  const applied = await workModeCommand.handler(['script'], {} as never,
    { setWorkMode: async () => undefined } as never, { agentMode: 'ama' } as never);
  expect(applied).toMatchObject({ success: true, message: expect.stringContaining('coding (tool mode: code_mode_only)') });
  const readback = await workModeCommand.handler([], {} as never, {} as never,
    { hostSettings: { workMode: 'coding', toolMode: 'code_mode_only' } } as never);
  expect(readback).toMatchObject({ message: expect.stringContaining('Work mode: coding (tool mode: code_mode_only)') });
  const plain = await workModeCommand.handler([], {} as never, {} as never,
    { hostSettings: { workMode: 'agent', toolMode: 'direct' } } as never);
  expect(plain).toMatchObject({ message: expect.stringContaining('Work mode: agent\n') });
});

it('reports a busy owner refusal without claiming a mode change', async () => {
  const result = await workModeCommand.handler(['script'], {} as never,
    { setWorkMode: async () => { throw new Error('Run active'); } } as never, {} as never);
  expect(result).toMatchObject({ success: false, message: expect.stringContaining('Run active') });
});
