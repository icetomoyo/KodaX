import { describe, expect, it } from 'vitest';

import { toRoundOutcome } from './plane.js';

describe('toRoundOutcome', () => {
  it('carries what the Run took, whatever its end', () => {
    const run = { id: 'r1', sessionId: 's1', phase: 'cancelled', provider: 'p', model: 'm', startedAt: 10, endedAt: 250 };
    const usage = { inputTokens: 9, outputTokens: 41, totalTokens: 50 };
    expect(toRoundOutcome({ ...run, outcome: { status: 'cancelled', effects: 'none', code: 'cancelled', usage } }).summary)
      .toEqual({ startedAt: 10, endedAt: 250, model: 'm', outputTokens: 41 });
    expect(toRoundOutcome({ ...run, phase: 'completed', outcome: { status: 'completed', effects: 'none', code: 'completed' } }).summary)
      .toEqual({ startedAt: 10, endedAt: 250, model: 'm', outputTokens: undefined });
  });
});
