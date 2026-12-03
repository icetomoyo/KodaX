import { describe, expect, it } from 'vitest';
import * as runtime from '@kodax-ai/kodax/runtime';
import * as root from '../src/index.js';

describe('published Runtime ownership boundary', () => {
  it.each([['runtime', runtime], ['root', root]] as const)(
    '%s exposes no engine constructor or mode switches',
    (_name, entry) => {
      for (const name of ['createKodaXHostRuntime', 'acquireKodaXInlineOwner',
        'setKodaXRuntimeOwnerMode', 'enableKodaXDaemonOwner']) {
        expect(entry).not.toHaveProperty(name);
      }
    },
  );

  // V1_WIRE: deleted with v1 at T15 (FEATURE_314).
  it.each([['runtime', runtime], ['root', root]] as const)('%s exposes the v1 connections', (_name, entry) => {
    expect(entry.createKodaXRuntime).toBeTypeOf('function');
    expect(entry.connectKodaXRuntime).toBeTypeOf('function');
  });

  it('offers a Host in this process, which owns a home of its own', () => {
    expect(runtime.createKodaXHost).toBeTypeOf('function');
  });
});
