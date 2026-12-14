/**
 * Who a connection speaks for. The transport that accepted the connection
 * decides it: the local IPC endpoint is the owner; a network transport reads
 * it from the verified token. A connection without a role can call nothing.
 */
export type RuntimeConnectionRole = 'owner' | 'user' | 'service';

/**
 * data     — sessions, inputs, Runs, interactions, views, history, read-only catalogs
 * settings — the person's own Host settings (MCP, extensions, providers, config); a platform may lock items
 * trusted  — leases and execution authorization a backend supplies for a person
 * local    — Host start/stop, logs, client exit, diagnostics
 */
export type RuntimeMethodPlane = 'data' | 'settings' | 'trusted' | 'local';

export const ROLE_PLANES: Readonly<Record<RuntimeConnectionRole, ReadonlySet<RuntimeMethodPlane>>> = {
  owner: new Set<RuntimeMethodPlane>(['data', 'settings', 'trusted', 'local']),
  user: new Set<RuntimeMethodPlane>(['data', 'settings']),
  service: new Set<RuntimeMethodPlane>(['data', 'trusted']),
};

/** Whether a role reaches a plane. An absent or unknown role reaches none. */
export function runtimeRoleHasPlane(role: RuntimeConnectionRole | undefined, plane: RuntimeMethodPlane): boolean {
  return role !== undefined && Object.hasOwn(ROLE_PLANES, role) && ROLE_PLANES[role].has(plane);
}

// A registration's credentialEnv sends any variable of the Host's environment, as a Bearer token, to the address it names.
const REGISTRATION_REFUSAL = "External Agent registrations stay with the owner on the Host's machine.";

/** Methods a role may not call although it reaches their plane, each with why. */
export const ROLE_REFUSALS: Readonly<Record<RuntimeConnectionRole, Readonly<Record<string, string>>>> = {
  owner: {},
  user: Object.fromEntries([
    'agent.registration.list', 'agent.registration.upsert', 'agent.registration.setEnabled', 'agent.registration.remove',
  ].map(method => [method, REGISTRATION_REFUSAL])),
  service: {
    'interaction.respond': 'A service connection cannot answer an approval or question addressed to the person.',
  },
};

/**
 * Why a role may not call a method of a plane it reaches, or `undefined`.
 */
export function runtimeRoleRefusal(role: RuntimeConnectionRole, method: string): string | undefined {
  return Object.hasOwn(ROLE_REFUSALS[role], method) ? ROLE_REFUSALS[role][method] : undefined;
}

/**
 * Who a connection acts for. Every human connection to a Host is the one person
 * it belongs to; a backend service is named by its verified token subject. A
 * service without one has no identity, so the caller must refuse it.
 */
export function runtimeAuthorizationSubject(
  role: RuntimeConnectionRole | undefined,
  tokenSubject: string | undefined,
): string | undefined {
  if (role === 'owner' || role === 'user') return 'person';
  if (role === 'service' && tokenSubject) return `service:${tokenSubject}`;
  return undefined;
}
