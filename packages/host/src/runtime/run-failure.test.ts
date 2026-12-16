import { describe, expect, it } from 'vitest';
import { runtimeCancellationFailureDetail } from './run-failure.js';

describe('runtimeCancellationFailureDetail (Issue 321)', () => {
  it('keeps user attribution for explicit user cancellations by default', () => {
    expect(runtimeCancellationFailureDetail()).toEqual({
      failureKind: 'cancelled',
      stage: 'runtime_control',
      providerErrorCode: 'cancelled',
      safeMessage: 'Runtime run was cancelled by the user.',
    });
    expect(runtimeCancellationFailureDetail('user').safeMessage).toBe(
      'Runtime run was cancelled by the user.',
    );
  });

  it('uses neutral phrasing for runtime shutdown and internal aborts without blaming the user', () => {
    expect(runtimeCancellationFailureDetail('runtime')).toEqual({
      failureKind: 'cancelled',
      stage: 'runtime_control',
      providerErrorCode: 'cancelled',
      safeMessage: 'Runtime run was cancelled.',
    });
  });
});
