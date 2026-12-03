import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ClientBackgroundItem } from '../ui/client-plane.js';
import { backgroundCommand, formatBackgroundItems } from './background-command.js';
import type { CommandCallbacks } from './types.js';

const shell: ClientBackgroundItem = { id: 'sh_1', kind: 'shell', label: 'npm run dev', startedAt: 0, outputFile: '/tmp/dev.log' };
const agent: ClientBackgroundItem = { id: '/root/scout', kind: 'agent', label: 'scout', turnId: 't1' };

function run(args: string[], background?: CommandCallbacks['background']) {
  return backgroundCommand.handler(args, {} as never, { background } as CommandCallbacks);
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
