/**
 * The launcher's decisions as tables (FEATURE_314 T13): what to do with the
 * Host it found, and whether an older Host may be stopped for a newer one.
 */
import { describe, expect, it } from 'vitest';

import { chooseHost, chooseReplacement, type LocalHostBuild } from './host-launcher.js';
import type { RuntimeDaemonProbedHost } from './runtime-daemon/state.js';

const LOCAL: LocalHostBuild = {
  version: '0.7.100', launcherCurrent: true,
  build: { origin: '/install/a', fingerprint: 'a-new' },
};

function found(overrides: Partial<RuntimeDaemonProbedHost> = {}): RuntimeDaemonProbedHost {
  return {
    protocol: 'v2', revision: 2, id: 'host-1', profile: 'default', version: '0.7.100',
    build: { origin: '/install/a', fingerprint: 'a-new' }, ...overrides,
  };
}

const SAME_ORIGIN_OLDER = { origin: '/install/a', fingerprint: 'a-old' };
const OTHER_ORIGIN = { origin: '/install/b', fingerprint: 'b' };

describe('chooseHost', () => {
  it.each([
    ['the same build', found(), LOCAL, { kind: 'use' }],
    ['an older version of this installation', found({ version: '0.7.99', build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'replace' }],
    ['an older v1 Host of this installation', found({ protocol: 'v1', revision: undefined, version: '0.7.97', build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'replace' }],
    ['this installation rebuilt at the same version', found({ build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'replace' }],
    ['a development build of this installation', found({ version: '0.0.0', build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'replace' }],
    ['a newer version of this installation', found({ version: '0.7.101', build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'use' }],
    ['a newer v1 Host of this installation', found({ protocol: 'v1', revision: undefined, version: '0.7.101', build: SAME_ORIGIN_OLDER }), LOCAL,
      { kind: 'refuse', reason: 'client_too_old' }],
    ['a v2 Host of another installation', found({ version: '0.7.99', build: OTHER_ORIGIN }), LOCAL, { kind: 'use' }],
    ['a v1 Host of another installation', found({ protocol: 'v1', revision: undefined, version: '0.7.97', build: OTHER_ORIGIN }), LOCAL,
      { kind: 'refuse', reason: 'host_too_old' }],
    ['a v2 Host with no build identity', found({ build: undefined, version: '0.7.99' }), LOCAL, { kind: 'use' }],
    ['a v1 Host with no build identity', found({ protocol: 'v1', revision: undefined, build: undefined, version: '0.7.90' }), LOCAL,
      { kind: 'refuse', reason: 'host_too_old' }],
    ['a v2 Host whose version is not SemVer', found({ version: 'nightly', build: SAME_ORIGIN_OLDER }), LOCAL, { kind: 'use' }],
    ['a v1 Host whose version is not SemVer', found({ protocol: 'v1', revision: undefined, version: 'nightly', build: SAME_ORIGIN_OLDER }), LOCAL,
      { kind: 'refuse', reason: 'host_too_old' }],
    ['an older v2 Host while this process runs an earlier build', found({ version: '0.7.99', build: SAME_ORIGIN_OLDER }),
      { ...LOCAL, launcherCurrent: false }, { kind: 'use' }],
    ['an older v1 Host while this process runs an earlier build', found({ protocol: 'v1', revision: undefined, version: '0.7.97', build: SAME_ORIGIN_OLDER }),
      { ...LOCAL, launcherCurrent: false }, { kind: 'refuse', reason: 'client_too_old' }],
  ] as const)('given %s', (_case, host, local, expected) => {
    expect(chooseHost(host, local)).toEqual(expected);
  });
});

describe('chooseReplacement', () => {
  const idle = { canStop: true, blockers: [] as string[] };
  it.each([
    ['an idle v2 Host whose owner is confirmed', 'v2', idle, true, { kind: 'stop' }],
    ['an idle v1 Host whose owner is confirmed', 'v1', idle, true, { kind: 'stop' }],
    ['an idle Host whose owner is not confirmed', 'v2', idle, false, { kind: 'retry', progress: { stage: 'checking' } }],
    ['a busy v2 Host', 'v2', { canStop: false, blockers: ['active_runs'] }, true, { kind: 'use' }],
    ['a v2 Host that other clients use', 'v2', { canStop: false, blockers: ['connected_clients'] }, false, { kind: 'use' }],
    ['a v1 Host that other clients use', 'v1', { canStop: false, blockers: ['connected_clients'] }, true,
      { kind: 'retry', progress: { stage: 'waiting', reason: 'connected_clients' } }],
    ['a busy v1 Host', 'v1', { canStop: false, blockers: ['connected_clients', 'active_runs'] }, true,
      { kind: 'refuse', reason: 'host_busy' }],
  ] as const)('given %s', (_case, protocol, preflight, ownerConfirmed, expected) => {
    expect(chooseReplacement({ protocol, ...preflight, ownerConfirmed })).toEqual(expected);
  });
});
