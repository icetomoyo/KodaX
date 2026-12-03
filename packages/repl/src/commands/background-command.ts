/**
 * /bg — the Session's background work: shell commands started in the
 * background and child Agents still at work. A Stop of the turn leaves them
 * running; this lists them and stops one or all.
 */

import chalk from 'chalk';

import type { ClientBackgroundItem } from '../ui/client-plane.js';
import type { SelectOption } from '../ui/utils/ask-user.js';
import type { Command } from './types.js';

function elapsed(startedAt: number | undefined, now: number): string {
  if (startedAt === undefined) return '';
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

/** The lines `/bg` prints for the running items. */
export function formatBackgroundItems(items: readonly ClientBackgroundItem[], now = Date.now()): string[] {
  if (items.length === 0) return ['No background work is running.'];
  return [
    `Background work (${items.length}):`,
    ...items.flatMap(item => [
      `  ${item.id}  ${item.kind}${item.startedAt === undefined ? '' : `  ${elapsed(item.startedAt, now)}`}  ${item.label}`,
      ...(item.outputFile === undefined ? [] : [`    output: ${item.outputFile}`]),
    ]),
    'Stop one with /bg stop <id>, or everything with /bg stop all.',
  ];
}

/**
 * Before /exit: what becomes of the Session's background work. A Host that
 * stays can keep it running; one that ends with the REPL takes it along.
 * Resolves true when the REPL may exit.
 */
export async function confirmBackgroundExit(input: {
  readonly work: readonly ClientBackgroundItem[];
  readonly hostEndsWithClients: boolean;
  readonly select: (title: string, options: readonly SelectOption[]) => Promise<string | undefined>;
  readonly stop: () => Promise<unknown>;
}): Promise<boolean> {
  if (input.work.length === 0) return true;
  const options: SelectOption[] = [
    ...(input.hostEndsWithClients ? [] : [{ label: 'Keep it running in the Host and exit', value: 'keep' }]),
    { label: 'Stop it and exit', value: 'stop' },
    { label: 'Do not exit', value: 'cancel' },
  ];
  const listed = formatBackgroundItems(input.work).slice(0, -1).join('\n');
  const answer = await input.select(`${listed}\nWhat should happen to it?`, options);
  if (answer === 'stop') await input.stop();
  return answer === 'stop' || answer === 'keep';
}

function printHelp(): void {
  console.log(chalk.bold('\n/bg - Background work of this Session\n'));
  console.log(chalk.cyan('  /bg') + '              List background commands and child Agents still at work');
  console.log(chalk.cyan('  /bg stop <id>') + '    Stop one of them');
  console.log(chalk.cyan('  /bg stop all') + '     Stop all of them');
  console.log();
  console.log(chalk.dim('  Stopping the turn (Esc) leaves background work running; its results arrive later.'));
}

export const backgroundCommand: Command = {
  name: 'bg',
  aliases: ['background'],
  category: 'Tasks',
  description: 'List or stop background commands and child Agents',
  usage: '/bg [stop <id>|all]',
  argumentHint: '[stop <id>|all]',
  detailedHelp: printHelp,
  handler: async (args, _context, callbacks) => {
    const background = callbacks.background;
    if (background === undefined) {
      console.log(chalk.yellow('\nBackground work is kept by a Host; this session has none.'));
      return;
    }
    const [action, target] = args;
    if (action === undefined || action === 'list') {
      console.log(`\n${formatBackgroundItems(await background.list()).join('\n')}`);
      return;
    }
    if (action !== 'stop' || target === undefined) {
      printHelp();
      return;
    }
    if (target === 'all') {
      const stopped = await background.stop();
      console.log(chalk.green(`\nAsked ${stopped} background ${stopped === 1 ? 'item' : 'items'} to stop.`));
      return;
    }
    const item = (await background.list()).find(candidate => candidate.id === target);
    if (item === undefined) {
      console.log(chalk.yellow(`\nNothing running has the id ${target}. /bg lists what runs.`));
      return;
    }
    await background.stop(item);
    console.log(chalk.green(`\nStopping ${item.id}.`));
  },
};
