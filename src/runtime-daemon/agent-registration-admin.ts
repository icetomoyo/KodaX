import type { KodaXRuntime } from '../runtime/types.js';

/**
 * The external Agent registrations a client may administer. The Host process
 * decides whether its clients may (a network listener does not let them), and a
 * Host without external Agents has nothing to administer.
 */
export function agentRegistrationAdmin(host: {
  readonly runtime: KodaXRuntime;
  readonly allowAgentRegistrationAdmin?: boolean;
}): KodaXRuntime['admin']['agentRegistrations'] {
  if (host.allowAgentRegistrationAdmin !== true) {
    throw Object.assign(new Error('Runtime daemon host denied Agent registration administration.'), { code: 'permission_denied' });
  }
  if (!host.runtime.agents.enabled) {
    throw Object.assign(new Error('Runtime external agent executor plane is not enabled.'), { code: 'method_not_found' });
  }
  return host.runtime.admin.agentRegistrations;
}
