import { describe, expect, it } from 'vitest';

import type { MemoryNote } from '@kodax-ai/agent';

import { HIDDEN_RULE, MARKED_RULE, markedIndex, swapRule, UNCONFIRMED_MARK } from './runner.js';

const note = (id: string, status: MemoryNote['status']): MemoryNote => ({
  id, scope: 'project', type: 'procedure', status, source: 'inferred', description: `about ${id}`, body: id, used: 0,
});

describe('feature-308-inferred arm M', () => {
  it('lists candidates with the unconfirmed mark and leaves other lines alone', () => {
    const index = markedIndex([note('kept', 'active'), note('guess', 'candidate'), note('old', 'archived')], 'project');
    expect(index).toContain(`- [guess](guess.md) — ${UNCONFIRMED_MARK}about guess`);
    expect(index).toContain('- [kept](kept.md) — about kept');
    expect(index).not.toContain('old');
  });

  it('swaps the candidate rule and refuses a prompt without it', () => {
    expect(swapRule(`a\n${HIDDEN_RULE}\nb`)).toBe(`a\n${MARKED_RULE}\nb`);
    expect(() => swapRule('no rule here')).toThrow(/found 0/);
  });
});
