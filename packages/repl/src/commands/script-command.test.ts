import { expect, it, vi } from 'vitest';
import { scriptCommand } from './script-command.js';

it('reports the effective script mode when invoked with no arguments', async () => {
  expect(await scriptCommand.handler([], {} as never, {} as never, {} as never)).toMatchObject({
    success: true,
    message: expect.stringContaining('Script mode: on (default)'),
  });
  expect(await scriptCommand.handler([], {} as never, {} as never, {
    hostSettings: { workMode: 'agent', toolMode: 'direct' },
  } as never)).toMatchObject({
    success: true,
    message: expect.stringContaining('Script mode: off (direct)'),
  });
});

it.each([
  ['on', 'script', 'Script mode: on.'],
  ['script', 'script', 'Script mode: on.'],
  ['off', 'direct', 'Script mode: off (direct).'],
  ['direct', 'direct', 'Script mode: off (direct).'],
] as const)('toggles script mode for %s without touching workMode', async (arg, expected, notice) => {
  const setToolMode = vi.fn(async () => {});
  const setWorkMode = vi.fn();
  const result = await scriptCommand.handler([arg], {} as never, { setToolMode, setWorkMode } as never, {} as never);
  expect(result).toMatchObject({ success: true, message: expect.stringContaining(notice) });
  expect(setToolMode).toHaveBeenCalledWith(expected);
  expect(setWorkMode).not.toHaveBeenCalled();
});

it('rejects invalid arguments and surfaces Host errors without mutating state', async () => {
  const setToolMode = vi.fn(async () => { throw new Error('Wait for active Run'); });
  expect(await scriptCommand.handler(['maybe'], {} as never, { setToolMode } as never, {} as never)).toMatchObject({
    success: false,
    message: 'Usage: /script [on|off]',
  });
  expect(await scriptCommand.handler(['on', 'extra'], {} as never, { setToolMode } as never, {} as never)).toMatchObject({
    success: false,
    message: 'Usage: /script [on|off]',
  });
  expect(await scriptCommand.handler(['off'], {} as never, { setToolMode } as never, {} as never)).toMatchObject({
    success: false,
    message: expect.stringContaining('Wait for active Run'),
  });
  expect(await scriptCommand.handler(['off'], {} as never, {} as never, {} as never)).toMatchObject({
    success: false,
    message: 'Session script mode control unavailable.',
  });
});
