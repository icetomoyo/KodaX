import { describe, expect, it } from 'vitest';
import { filterBashOutputBodies } from './registry.js';

describe('Bash output bodies', () => {
  it('drops terminal styling from stdout and stderr', () => {
    expect(filterBashOutputBodies({
      stdout: '\u001B[31mok\u001B[0m',
      stderr: '\u001B[33mwarn\u001B[0m',
    })).toEqual({ stdout: 'ok', stderr: 'warn' });
  });

  it('returns the raw bodies untouched when there is no styling to drop', () => {
    const raw = { stdout: 'abc 1234567 commit-1\nabc 1234568 commit-2', stderr: 'note' };

    expect(filterBashOutputBodies(raw)).toBe(raw);
  });

  it('keeps cursor controls that cannot be dropped without changing the text', () => {
    const raw = { stdout: 'abc\u001B[2DXY', stderr: '' };

    expect(filterBashOutputBodies(raw)).toBe(raw);
  });
});
