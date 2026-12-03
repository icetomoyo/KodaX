/**
 * FEATURE_314 T01. A v2 call is checked twice today: once against the v2
 * method table, then again for each v1 method its handler calls, so what a
 * role may do is the intersection of the two tables. Deleting v1 drops the
 * second check. This test reads which v1 methods each v2 handler reaches and
 * proves the v2 table alone already gives the result the two checks give
 * together. The connection kind (IPC, memory, stdio, network) does not enter
 * either table: both decide by role, so role is the whole key.
 *
 * Delete this file with v1 (FEATURE_314 T15).
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { HOST_METHODS, type HostMethodRegistry } from '../host-protocol/methods.js';
import {
  RUNTIME_METHOD_PLANES, runtimeRoleHasPlane, runtimeRoleRefusal, type RuntimeConnectionRole, type RuntimeMethodPlane,
} from './access.js';

const ROLES: readonly RuntimeConnectionRole[] = ['owner', 'user', 'service'];
/** The v1 parameters only a role with the trusted plane may send (`TRUSTED_PARAMS` in access.ts). */
const V1_TRUSTED_PARAMS = ['authorization', 'credential', 'hostTools', 'policy', 'runOptions'] as const;
/** v2 methods the peer answers without any handler. */
const PEER_METHODS = new Set(['initialize', 'ping', 'request.cancel', 'auth.renew', 'device.pair', 'device.list', 'device.revoke']);

const rpcSource = readFileSync(new URL('./host-rpc.ts', import.meta.url), 'utf8');
const v1Planes = RUNTIME_METHOD_PLANES as Readonly<Record<string, RuntimeMethodPlane>>;
const v2Methods = HOST_METHODS as HostMethodRegistry;

/** The text of each `HOST_HANDLERS` entry, by v2 method. */
function handlerBodies(): Map<string, string> {
  const start = rpcSource.indexOf('const HOST_HANDLERS');
  const end = rpcSource.indexOf('\n};', start);
  const table = rpcSource.slice(start, end);
  const bodies = new Map<string, string>();
  const entries = [...table.matchAll(/^ {2}'([A-Za-z.]+)': /gmu)];
  entries.forEach((entry, index) => {
    bodies.set(entry[1]!, table.slice(entry.index, entries[index + 1]?.index ?? table.length));
  });
  return bodies;
}

/** The text of each top-level function, by name. */
function functionBodies(source: string): Map<string, string> {
  const bodies = new Map<string, string>();
  for (const match of source.matchAll(/^(?:export )?(?:async )?function (\w+)\(/gmu)) {
    const close = source.indexOf('\n}', match.index);
    bodies.set(match[1]!, source.slice(match.index, close));
  }
  return bodies;
}

/**
 * The text of each `v1(...)` call in a body, matched to its closing parenthesis.
 * A handler that calls the engine directly names the v1 method whose check it
 * replaces, so its `engine(...)` calls count too.
 */
function v1Calls(body: string): string[] {
  const calls: string[] = [];
  for (const match of body.matchAll(/\b(?:v1|engine)\(/gu)) {
    let depth = 0;
    for (let index = match.index + match[0].length - 1; index < body.length; index += 1) {
      if (body[index] === '(') depth += 1;
      else if (body[index] === ')' && --depth === 0) {
        calls.push(body.slice(match.index, index + 1));
        break;
      }
    }
  }
  return calls;
}

const handlers = handlerBodies();
const functions = functionBodies(rpcSource);

/**
 * Helpers that do nothing unless the call sent a given v2 param: they look
 * the client's leases up only when `leases` names one.
 */
const GATED_HELPERS: Readonly<Record<string, string>> = { credentialBinding: 'leases', leaseAuthorization: 'leases' };

/** Whether a role may send a param of a v2 method. */
function v2LetsSend(role: RuntimeConnectionRole, method: string, param: string): boolean {
  const plane = v2Methods[method]!.restricted?.[param];
  return plane === undefined || runtimeRoleHasPlane(role, plane);
}

/**
 * Every `v1(...)` call a handler can make for a role, following the helpers
 * and handlers it calls. A gated helper counts only when the role may send its param.
 */
function reachedCalls(method: string, role?: RuntimeConnectionRole): string[] {
  const seen = new Set<string>();
  const calls: string[] = [];
  const visit = (key: string, body: string | undefined): void => {
    if (body === undefined || seen.has(key)) return;
    seen.add(key);
    calls.push(...v1Calls(body));
    for (const [, name] of body.matchAll(/\b(\w+)\(/gu)) {
      const gate = GATED_HELPERS[name!];
      if (gate !== undefined && role !== undefined && !v2LetsSend(role, method, gate)) continue;
      visit(`fn:${name}`, functions.get(name!));
    }
    for (const [, name] of body.matchAll(/HOST_HANDLERS\['([A-Za-z.]+)'\]/gu)) visit(`h:${name}`, handlers.get(name!));
  };
  visit(`h:${method}`, handlers.get(method));
  return calls;
}

/** The v1 methods named in the calls a handler can make for a role. */
function reachedV1Methods(method: string, role: RuntimeConnectionRole): string[] {
  const names = reachedCalls(method, role).flatMap(call => [...call.matchAll(/'([A-Za-z_.]+)'/gu)].map(match => match[1]!));
  return [...new Set(names.filter(name => Object.hasOwn(v1Planes, name)))].sort();
}

function v2Allows(role: RuntimeConnectionRole, method: string): boolean {
  return runtimeRoleHasPlane(role, v2Methods[method]!.plane) && runtimeRoleRefusal(role, method) === undefined;
}

function v1Allows(role: RuntimeConnectionRole, method: string): boolean {
  return runtimeRoleHasPlane(role, v1Planes[method]!) && runtimeRoleRefusal(role, method) === undefined;
}

describe('v2 access without the v1 check (FEATURE_314 T01)', () => {
  it('finds a handler for every v2 method the peer does not answer itself', () => {
    const unserved = Object.keys(v2Methods).filter(method => !PEER_METHODS.has(method) && !handlers.has(method));
    expect(unserved).toEqual([]);
  });

  it('reads the v1 calls of handlers and the helpers they call', () => {
    // Guards the checks below against passing because the parsing found nothing.
    expect(reachedV1Methods('session.list', 'owner')).toContain('session.list');
    expect(reachedV1Methods('actor.spawn', 'owner')).toContain('credential.get');
    expect(reachedV1Methods('actor.spawn', 'user')).not.toContain('credential.get');
    expect(reachedV1Methods('view.subscribe', 'owner')).toContain('workflow.subscribe');
  });

  it('gives every role the same answer from the v2 table alone as from both tables together', () => {
    const differences: string[] = [];
    for (const method of handlers.keys()) {
      for (const role of ROLES) {
        if (!v2Allows(role, method)) continue;
        const refusedBy = reachedV1Methods(method, role).filter(v1Method => !v1Allows(role, v1Method));
        if (refusedBy.length > 0) differences.push(`${method} as ${role}: v1 refuses ${refusedBy.join(', ')}`);
      }
    }
    expect(differences).toEqual([]);
  });

  it('restricts in v2 every trusted parameter a handler passes on to v1', () => {
    const differences: string[] = [];
    for (const method of handlers.keys()) {
      const spec = v2Methods[method]!;
      const restrictsTrusted = Object.values(spec.restricted ?? {}).includes('trusted');
      const passed = V1_TRUSTED_PARAMS.filter(name => reachedCalls(method).some(call => new RegExp(`\\b${name}\\b`, 'u').test(call)));
      for (const role of ROLES) {
        if (!v2Allows(role, method) || runtimeRoleHasPlane(role, 'trusted') || passed.length === 0 || restrictsTrusted) continue;
        differences.push(`${method} as ${role}: passes ${passed.join(', ')} with no trusted-only v2 param`);
      }
    }
    expect(differences).toEqual([]);
  });
});
