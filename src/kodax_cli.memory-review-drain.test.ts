import { expect, it } from 'vitest';

import { createKodaXProgram } from './cli/program.js';

it('omits the retired memory review command from the CLI', () => {
  expect(createKodaXProgram({ version: 'test' }).commands.map(command => command.name())).not.toContain('memory');
});
