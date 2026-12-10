import { externalAgentsDisabled } from './agent-service.js';
import type { RuntimeAdminService } from './types.js';
import type { AgentExecutorPlane } from '@kodax-ai/agent';

export function createRuntimeAdminService(
  plane: AgentExecutorPlane | undefined,
): RuntimeAdminService {
  return {
    agentRegistrations: plane?.registrations ?? {
      async list() {
        return [];
      },
      async upsert() {
        throw externalAgentsDisabled();
      },
      async setEnabled() {
        throw externalAgentsDisabled();
      },
      async remove() {
        throw externalAgentsDisabled();
      },
    },
  };
}
