import { sandboxRuntimeCapability } from '../sandbox-runtime.js';
import { MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES } from './limits.js';
import type { CreateKodaXHostRuntimeOptions } from './types.js';

export function hostCapabilities(options: CreateKodaXHostRuntimeOptions): Record<string, unknown> {
  // Single capability source for both the requirement gate and the public facade
  // metadata: what the embedded Runtime asserts it can satisfy is exactly what it
  // advertises on `runtime.capabilities`.
  return {
    productClient: { version: 1 },
    sessionPromotion: { version: 1 },
    productExecutionBinding: { version: 1 },
    productInputRecovery: { version: 1 },
    productExecutionModeConstraint: { version: 1 },
    promptSpec: { version: 1 },
    sessionDrafts: { version: 1 },
    productHistoryBoundaries: { version: 1 },
    sideChat: { version: 1 },
    productHistoryTurnResolution: { version: 2 },
    productHistoryLocation: { version: 2 },
    productExecutionAuthorization: { version: 2 },
    productExecutionProfile: { version: 2 },
    repoIntelligenceDiagnostics: { version: 1 },
    productExitControl: { version: 1 },
    productExecutionFacts: { version: 1 },
    productActorAuthorization: { version: 1 },
    providerProbeAuthorization: { version: 1 },
    providerCredentialConnectionBinding: { version: 1 },
    workflowSettingsDefaults: { version: 1 },
    externalAgents: options.externalAgents !== undefined,
    afterTurnInput: { version: 1 },
    interruptInput: { version: 1, availability: "per_run" },
    toolHookAsk: { version: 1 },
    contextCompaction: {
      version: 3,
      alwaysOn: true,
      absoluteThreshold: true,
      contextIdentity: true,
      canonicalFinishedEvent: true,
      durableBeforeEvict: true,
      exactHistoryRecovery: true,
    },
    transcriptPaging: {
      version: 1,
      maxPageBytes: MAX_RUNTIME_TRANSCRIPT_PAGE_BYTES,
    },
    transcriptSearch: {
      version: 1,
      defaultScope: "compacted",
      citedEntries: true,
    },
    conversationHistory: {
      version: 2,
      immutablePaging: true,
      revisionedBoundaries: true,
      ambiguityReporting: true,
      topologyTransparentManagedContext: true,
      directCloneProvenance: true,
    },
    actorControlPlane: { version: 1, methodNamespace: "agents" },
    // FEATURE_298 T37 — trusted invocation preparation over the daemon face;
    // clients gate on this instead of RPC'ing methods an older Host lacks
    // (an unknown method's id-less invalid_frame would never settle).
    invocationPreparation: { version: 1 },
    sessionCancellation: { version: 1, durableFrontier: true },
    toolInvocation: { version: 1 },
    effectiveConfig: {
      version: 1,
      credentialValues: false,
      sourceMetadata: true,
    },
    sandboxRuntime: sandboxRuntimeCapability(),
    managedRunDurability: {
      version: 1,
      initialInputBeforeExecution: true,
      completedTurnBeforeEvent: true,
      deliveredInputBeforeEvent: true,
      persistenceFailure: "fail_closed",
    },
    actorSettlementConvergence: {
      version: 3,
      rootFence: "fail_closed",
      sameOwnerRepair: "automatic",
      unknownAfterTurnQueue: true,
      terminal: "failed",
    },
    liveOutputSegments: {
      version: 1,
      segmentIdentity: "provider_request",
      replacement: "explicit",
    },
    runtimeEventCoalescing: { version: 1 },
    sharedSessionSettings: {
      version: 2,
      permissionModes: ["plan", "accept-edits", "auto", "full-access"],
      legacyPermissionModeAliases: { "auto-in-project": "auto" },
      keys: [
        "provider",
        "model",
        "effort",
        "planModeEffort",
        "thinking",
        "reasoningMode",
        "permissionMode",
        "executionCwd",
        "agentMode",
        "workMode",
        "toolMode",
        "autoModeClassifierModel",
      ],
    },
    ...(options.externalAgents !== undefined
      ? { externalAgentAdmin: { version: 1 } }
      : {}),
  };
}
