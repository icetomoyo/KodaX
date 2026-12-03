import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { RUNTIME_DAEMON_METHODS } from './runtime-daemon/protocol.js';

// FEATURE_314: Host protocol v1 is removed in 0.7.100, or in 0.8.0 if that comes first. 0.8.0 sorts after
// 0.7.100, so 0.7.100 is the one line. The check fails from the first 0.7.100 build, prereleases included,
// so CI stops a release that still carries v1. Delete this file in the commit that deletes v1.
const REMOVE_AT = [0, 7, 100] as const;

/**
 * How many v1 methods the v2 handlers still call. Each migration lowers it and
 * none may raise it; v1 can go once it is 0.
 */
const V1_METHODS_STILL_CALLED = 0;

/** The v1 methods named in the first argument of a `v1(...)` call in the v2 handlers. */
function v1MethodsCalled(): ReadonlySet<string> {
  const known = new Set<string>(RUNTIME_DAEMON_METHODS);
  const called = new Set<string>();
  for (const file of ['runtime-daemon/host-rpc.ts', 'runtime-daemon/host-view.ts']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    for (const call of source.matchAll(/\bv1\s*\(/g)) {
      let depth = 0;
      let argument = '';
      for (const char of source.slice(call.index + call[0].length)) {
        if ('([{'.includes(char)) depth += 1;
        else if (')]}'.includes(char) && depth-- === 0) break;
        else if (char === ',' && depth === 0) break;
        argument += char;
      }
      for (const [, name] of argument.matchAll(/'([A-Za-z_.]+)'/g)) if (known.has(name!)) called.add(name!);
    }
  }
  return called;
}

function isRemovalDue(version: string): boolean {
  const core = version.split(/[-+]/)[0]!.split('.').map(Number);
  if (core.length !== 3 || core.some(part => !Number.isInteger(part))) throw new Error(`Not a version: ${version}`);
  for (let i = 0; i < 3; i++) {
    if (core[i] !== REMOVE_AT[i]) return core[i]! > REMOVE_AT[i];
  }
  return true;
}

describe('Host protocol v1 removal', () => {
  it('counts every build of the removal version as due, prereleases included', () => {
    expect(isRemovalDue('0.7.97-beta.13')).toBe(false);
    expect(isRemovalDue('0.7.99')).toBe(false);
    expect(isRemovalDue('0.7.100-alpha.1')).toBe(true);
    expect(isRemovalDue('0.8.0')).toBe(true);
  });

  it('only ever lowers the v1 methods the v2 handlers call', () => {
    const called = v1MethodsCalled();
    expect(called.size, `Set V1_METHODS_STILL_CALLED to ${called.size}.`).toBe(V1_METHODS_STILL_CALLED);
  });

  it('is not due yet for the package version', () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(isRemovalDue(version), `${version} must not ship protocol v1. Do FEATURE_314 in docs/FEATURE_LIST.md, `
      + 'delete the hidden `kodax daemon` alias (FEATURE_318, configureKodaXHostCommand in src/cli/host.ts), '
      + 'then delete this test.').toBe(false);
  });
});
