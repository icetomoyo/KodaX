import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { listRegisteredCommands } from '@kodax-ai/host/headless';
import { CommandRegistry, registerAllCommands } from './index.js';

it('publishes the same builtin and project command metadata that the terminal registers', () => {
  const root = mkdtempSync(join(tmpdir(), 'kodax-command-inventory-'));
  try {
    const commands = join(root, '.kodax', 'commands');
    mkdirSync(commands, { recursive: true });
    writeFileSync(join(commands, 'custom.md'), '---\naliases: [example]\nagent: reviewer\n---\nreview changes');
    const registry = new CommandRegistry();
    registerAllCommands(registry, root);
    const inventory = listRegisteredCommands(root);
    expect(inventory).toEqual(registry.getAll());
    expect(inventory.find(command => command.name === 'custom')).toMatchObject({ aliases: ['example'], agent: 'reviewer' });
    expect(inventory.find(command => command.name === 'help')).toMatchObject({ aliases: ['h', '?'] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
