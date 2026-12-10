import type { RuntimeAgentBindingService } from '../runtime-agent-binding.js';
import { createRuntimeCredentialUnavailableError } from './errors.js';
import type {
  RuntimeAgentActorRegistry,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeTrustedAgentFollowupOptions,
  RuntimeTrustedAgentOperationOptions,
} from './internal-types.js';
import type { RuntimeAgentOperationOptions, RuntimeAgentService } from './types.js';
import type {
  AgentActorClient,
  AgentDispatchContext,
  AgentExecutorPlane,
  DispatchableAgentListing,
  DispatchableAgentQuery,
} from '@kodax-ai/agent';
import {
  type CodingActorCredentialAccessFactory,
  type CodingActorEnvironmentFactory,
  type CodingActorSession,
  listCodingDispatchableAgents,
} from '@kodax-ai/coding';

/** Whom an external Agent checks a Session's children as. */
export function sessionAgentContext(defaultContext: AgentDispatchContext | undefined, sessionId: string): AgentDispatchContext {
  return defaultContext ?? { actorId: `runtime:${sessionId}` };
}

function assertRuntimeAgentContext(context: AgentDispatchContext): void {
  if (context.actorId.trim().length === 0) {
    throw new Error("Runtime agent context actorId must not be empty.");
  }
}

function localAgentReasons(
  listing: ReturnType<typeof listCodingDispatchableAgents>[number],
  query: DispatchableAgentQuery,
): string[] {
  const reasons: string[] = [];
  const skills = new Set(listing.skills);
  for (const skill of query.requiredSkills ?? []) {
    if (!skills.has(skill))
      reasons.push(`required skill is unavailable: ${skill}`);
  }
  const required = query.requiredCapabilities;
  if (required) {
    for (const key of [
      "streaming",
      "durableTasks",
      "inputRequired",
      "cancellation",
      "artifacts",
    ] as const) {
      if (required[key] === true && listing.capabilities[key] !== "supported") {
        reasons.push(
          `required capability ${key} is ${listing.capabilities[key]}`,
        );
      }
    }
  }
  return reasons;
}

function runtimeLocalListings(
  query: DispatchableAgentQuery,
): readonly DispatchableAgentListing[] {
  assertRuntimeAgentContext(query);
  return listCodingDispatchableAgents(query)
    .map((descriptor): DispatchableAgentListing => {
      const reasons = localAgentReasons(descriptor, query);
      return {
        descriptor,
        dispatchability: {
          status: reasons.length === 0 ? "dispatchable" : "unavailable",
          checkedAt: new Date().toISOString(),
          reasons,
        },
      };
    })
    .filter((listing) => listing.dispatchability.status === "dispatchable");
}

export function createRuntimeAgentService(
  plane: AgentExecutorPlane | undefined,
  bindings: RuntimeAgentBindingService,
  actors: RuntimeAgentActorRegistry,
  admission: RuntimeSessionAdmission,
  sessionOperations: RuntimeSessionOperationGate,
  ensureOpen: () => void,
  environment: (sessionId: string, options: RuntimeTrustedAgentOperationOptions) => CodingActorEnvironmentFactory,
  defaultContext: AgentDispatchContext | undefined,
): RuntimeAgentService {
  const withActorSession = <T>(
    sessionId: string,
    operation: (session: CodingActorSession) => Promise<T> | T,
  ): Promise<T> =>
    sessionOperations.run(sessionId, async () => {
      ensureOpen();
      await admission.loadExecutable(sessionId);
      return operation(await actors.forSession(sessionId));
    });
  const withRoot = <T>(
    sessionId: string,
    operation: (root: AgentActorClient) => Promise<T> | T,
  ): Promise<T> =>
    withActorSession(sessionId, (session) => operation(session.rootControl()));

  /**
   * A turn a Host client starts, or one a key is lent for, runs on its own
   * within the Session's policy and the Host's tools, with a lent key or the
   * Host's own. Other turns run in the Run they are part of.
   */
  const clientTurnEnvironment = (
    sessionId: string, external: boolean, credentialFactory: CodingActorCredentialAccessFactory | undefined,
    trusted: RuntimeTrustedAgentOperationOptions | undefined,
  ): CodingActorEnvironmentFactory | undefined =>
    external || (credentialFactory === undefined && trusted?.origin === undefined) ? undefined : environment(sessionId, trusted ?? {});
  const trustedCredentialFactory = (
    options: RuntimeAgentOperationOptions | undefined,
  ): CodingActorCredentialAccessFactory | undefined => {
    const trusted = options as RuntimeTrustedAgentOperationOptions | undefined;
    if (
      options?.credential !== undefined
      && trusted?.providerCredentialAccessFactory === undefined
    ) {
      throw createRuntimeCredentialUnavailableError(
        "Embedded Agent operations cannot resolve daemon credential bindings.",
      );
    }
    return trusted?.providerCredentialAccessFactory;
  };

  return {
    execution: bindings,
    enabled: plane !== undefined,
    sessionContext: (sessionId) => sessionAgentContext(defaultContext, sessionId),
    async listDispatchable(query, options) {
      ensureOpen();
      assertRuntimeAgentContext(query);
      const local = listCodingDispatchableAgents(query);
      return plane
        ? plane.listDispatchable(query, local, options)
        : runtimeLocalListings(query);
    },
    async describe(agentId, query) {
      assertRuntimeAgentContext(query);
      const local = listCodingDispatchableAgents(query);
      if (plane) return plane.describe(agentId, query, local);
      return runtimeLocalListings(query).find(
        (listing) => listing.descriptor.agentId === agentId,
      );
    },
    async preflight(input) {
      assertRuntimeAgentContext(input.query);
      const local = listCodingDispatchableAgents(input.query);
      if (plane) return plane.preflight(input, local);
      const listing = runtimeLocalListings(input.query).find(
        (candidate) => candidate.descriptor.agentId === input.agentId,
      );
      const reasons = listing ? [] : ["agent is not dispatchable"];
      if (
        listing &&
        input.expectedConfigurationRevision !== undefined &&
        listing.descriptor.configurationRevision !==
          input.expectedConfigurationRevision
      )
        reasons.push("configuration revision changed");
      return {
        ok: listing !== undefined && reasons.length === 0,
        ...(listing ? { descriptor: listing.descriptor } : {}),
        dispatchability: listing?.dispatchability ?? {
          status: "unavailable",
          checkedAt: new Date().toISOString(),
          reasons,
        },
        reasons,
      };
    },
    async tree(sessionId) {
      return withRoot(sessionId, (root) => root.list());
    },
    async detail(sessionId, actorPath) {
      return withRoot(sessionId, (root) => root.get(actorPath));
    },
    async spawn(sessionId, input, options) {
      const credentialFactory = trustedCredentialFactory(options);
      return withActorSession(sessionId, (session) =>
        session.spawnRoot(input, { executionPrincipalId: (options as RuntimeTrustedAgentOperationOptions | undefined)?.origin?.principalId,
          requestId: (options as RuntimeTrustedAgentOperationOptions | undefined)?.requestId }, credentialFactory,
          clientTurnEnvironment(sessionId, input.kind === 'external', credentialFactory, options as RuntimeTrustedAgentOperationOptions | undefined)));
    },
    async send(sessionId, actorPath, content, classification, requestId) {
      await withRoot(sessionId, (root) =>
        root.send(actorPath, content, classification, undefined, requestId),
      );
    },
    async followup(sessionId, actorPath, objective, options) {
      const credentialFactory = trustedCredentialFactory(options);
      const trusted = options as RuntimeTrustedAgentFollowupOptions | undefined;
      return withActorSession(sessionId, async (session) => {
        const external = session.rootControl().list().actors.find(actor => actor.path === actorPath)?.kind === 'external';
        // An external Agent runs on its own credentialRef: what its Session lends is not for it.
        const lentToExternal = external && trusted?.credentialLent === true;
        const bound = lentToExternal ? undefined : credentialFactory;
        if (external && !lentToExternal && (trusted?.tools !== undefined || trusted?.actorExtensionRuntime !== undefined)) {
          throw Object.assign(new Error('External Actors cannot bind native tools or a Host Tool runtime.'), { code: 'invalid_params' });
        }
        return session.followupRoot(
          actorPath,
          objective,
          { ...(trusted?.expectedRevision === undefined ? {} : { expectedRevision: trusted.expectedRevision }),
            executionPrincipalId: trusted?.origin?.principalId, requestId: trusted?.requestId,
            ...(trusted?.credentialLent ? { credentialLent: true } : {}) },
          bound,
          clientTurnEnvironment(sessionId, external, bound, trusted),
        );
      });
    },
    async interrupt(sessionId, actorPath, reason, turnId) {
      await withRoot(sessionId, (root) => root.interrupt(actorPath, reason, undefined, turnId));
    },
    async output(sessionId, actorPath, turnId) {
      return withRoot(sessionId, (root) => root.output(actorPath, turnId));
    },
    async events(sessionId, afterSequence) {
      return withRoot(
        sessionId,
        (root) => root.eventSnapshot(afterSequence),
      );
    },
    async wait(sessionId, afterSequence, timeoutMs, options) {
      const root = await withRoot(sessionId, (actorRoot) => actorRoot);
      return root.wait(afterSequence, timeoutMs, options?.signal);
    },
  };
}

export function externalAgentsDisabled(): Error {
  return new Error("Runtime external agent executor plane is not enabled.");
}
