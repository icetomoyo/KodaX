import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ClientBackgroundItem } from '../ui/client-plane.js';
import type { SelectOption } from '../ui/utils/ask-user.js';
import { backgroundCommand, confirmBackgroundExit, formatBackgroundItems } from './background-command.js';
import type { CommandCallbacks, CurrentConfig } from './types.js';

const shell: ClientBackgroundItem = { id: 'sh_1', kind: 'shell', label: 'npm run dev', startedAt: 0, outputFile: '/tmp/dev.log' };
const agent: ClientBackgroundItem = { id: '/root/scout', kind: 'agent', label: 'scout', turnId: 't1' };

function run(args: string[], background?: CommandCallbacks['background']) {
  // /bg reads only the background callback; context and config are unused.
  return backgroundCommand.handler(args, {} as never, { background } as CommandCallbacks, {} as CurrentConfig);
}

describe('/bg', () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  afterEach(() => log.mockClear());
  const printed = () => log.mock.calls.map(call => String(call[0])).join('\n');

  it('lists shell commands with their output files and child Agents', () => {
    expect(formatBackgroundItems([shell, agent], 65_000)).toEqual([
      'Background work (2):',
      '  sh_1  shell  1m 5s  npm run dev',
      '    output: /tmp/dev.log',
      '  /root/scout  agent  scout',
      'Stop one with /bg stop <id>, or everything with /bg stop all.',
    ]);
    expect(formatBackgroundItems([])).toEqual(['No background work is running.']);
  });

  it('stops the item it names, or everything', async () => {
    const stop = vi.fn(async () => 2);
    const background = { list: async () => [shell, agent], stop };
    await run(['stop', '/root/scout'], background);
    expect(stop).toHaveBeenLastCalledWith(agent);
    await run(['stop', 'all'], background);
    expect(stop).toHaveBeenLastCalledWith();
    expect(printed()).toContain('Asked 2 background items to stop.');
    await run(['stop', 'sh_gone'], background);
    expect(stop).toHaveBeenCalledTimes(2);
    expect(printed()).toContain('Nothing running has the id sh_gone.');
  });

  it('says so where no Host keeps background work', async () => {
    await run([]);
    expect(printed()).toContain('this session has none');
  });
});

describe('/exit with background work', () => {
  const ask = (answer: string | undefined) => vi.fn(async (_title: string, _options: readonly SelectOption[]) => answer);

  it('exits without asking when nothing runs', async () => {
    const select = ask(undefined);
    await expect(confirmBackgroundExit({ work: [], hostEndsWithClients: false, select, stop: vi.fn() })).resolves.toBe(true);
    expect(select).not.toHaveBeenCalled();
  });

  it('lets the user leave work running in a Host that stays, or stop it first', async () => {
    const stop = vi.fn(async () => 1);
    const keep = ask('keep');
    await expect(confirmBackgroundExit({ work: [shell], hostEndsWithClients: false, select: keep, stop })).resolves.toBe(true);
    expect(keep.mock.calls[0]![0]).toContain('npm run dev');
    expect(keep.mock.calls[0]![1].map(option => option.value)).toEqual(['keep', 'stop', 'cancel']);
    expect(stop).not.toHaveBeenCalled();
    await expect(confirmBackgroundExit({ work: [shell], hostEndsWithClients: false, select: ask('stop'), stop })).resolves.toBe(true);
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('offers no keep where the Host ends with the REPL', async () => {
    const select = ask('stop');
    await expect(confirmBackgroundExit({ work: [agent], hostEndsWithClients: true, select, stop: vi.fn(async () => 1) })).resolves.toBe(true);
    expect(select.mock.calls[0]![1].map(option => option.value)).toEqual(['stop', 'cancel']);
  });

  it('stays when the user cancels or dismisses the question', async () => {
    const stop = vi.fn(async () => 1);
    await expect(confirmBackgroundExit({ work: [shell], hostEndsWithClients: false, select: ask('cancel'), stop })).resolves.toBe(false);
    await expect(confirmBackgroundExit({ work: [shell], hostEndsWithClients: true, select: ask(undefined), stop })).resolves.toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });
});
