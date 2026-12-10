import { describe, expect, it } from 'vitest';
import {
  runtimeAuthorizationSubject,
  runtimeRoleHasPlane,
  runtimeRoleRefusal,
  type RuntimeConnectionRole,
  type RuntimeMethodPlane,
} from './access.js';

const PLANES: readonly RuntimeMethodPlane[] = ['data', 'settings', 'trusted', 'local'];

describe('runtime connection access model', () => {
  it('denies absent or unknown roles on every plane', () => {
    for (const plane of PLANES) {
      expect(runtimeRoleHasPlane(undefined, plane)).toBe(false);
      expect(runtimeRoleHasPlane('admin' as RuntimeConnectionRole, plane)).toBe(false);
    }
  });

  it('grants each role its expected planes', () => {
    expect(PLANES.filter(plane => runtimeRoleHasPlane('owner', plane))).toEqual(['data', 'settings', 'trusted', 'local']);
    expect(PLANES.filter(plane => runtimeRoleHasPlane('user', plane))).toEqual(['data', 'settings']);
    expect(PLANES.filter(plane => runtimeRoleHasPlane('service', plane))).toEqual(['data', 'trusted']);
  });

  it('keeps external agent registration management local to owner and refuses service interaction answers', () => {
    for (const method of ['agent.registration.list', 'agent.registration.upsert', 'agent.registration.setEnabled', 'agent.registration.remove']) {
      expect(runtimeRoleRefusal('user', method)).toMatch(/owner on the Host's machine/);
      expect(runtimeRoleRefusal('owner', method)).toBeUndefined();
    }
    expect(runtimeRoleRefusal('service', 'interaction.respond')).toMatch(/person/);
    expect(runtimeRoleRefusal('user', 'interaction.respond')).toBeUndefined();
    expect(runtimeRoleRefusal('owner', 'interaction.respond')).toBeUndefined();
  });

  it('maps connection roles to authorization subjects', () => {
    expect(runtimeAuthorizationSubject('owner', undefined)).toBe('person');
    expect(runtimeAuthorizationSubject('user', 'alice')).toBe('person');
    expect(runtimeAuthorizationSubject('service', 'worker-1')).toBe('service:worker-1');
    expect(runtimeAuthorizationSubject('service', undefined)).toBeUndefined();
    expect(runtimeAuthorizationSubject('service', '')).toBeUndefined();
    expect(runtimeAuthorizationSubject(undefined, 'worker-1')).toBeUndefined();
  });
});
