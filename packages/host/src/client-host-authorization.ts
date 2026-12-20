/** Trusted Main bridge contracts; keep this leaf free of Node and Runtime implementation types. */
import type {
  ClientCommandInput, ClientReviewInput, ClientSubmitInput, ClientToolInvocationInput, ClientWorkflowStartInput,
} from '@kodax-ai/coding/client-contract';
import type { KodaXToolResultImageItem, KodaXToolResultTextItem } from '@kodax-ai/llm';
import type { AgentSpawnInput, KodaXJsonValue } from '@kodax-ai/agent';
import type {
  KodaXAgentProfile, KodaXPromptSpec, KodaXTaskVerificationContract, KodaXToolVisibilityMeta, KodaXToolVisibilityPolicy,
} from '@kodax-ai/coding/client-contract';

export interface RuntimeExecutionProfile {
  /** Required root execution mode; independent of tool permissions and child Agent declarations. */
  readonly requiredWorkMode?: 'agent';
  readonly defaultSkill?: RuntimeDefaultSkill;
  readonly agentProfile?: KodaXAgentProfile;
  /** Application prompt customization; requires the `promptSpec` Host capability. */
  readonly prompt?: KodaXPromptSpec;
  readonly taskVerification?: KodaXTaskVerificationContract;
  /** Additional ceiling, intersected with the selected mode and Host restrictions. */
  readonly tools?: readonly string[];
  /** Metadata accepted by a predicate at admission; rechecked on every target tool. */
  readonly toolMetadata?: readonly KodaXToolVisibilityMeta[];
}

export interface RuntimeExecutionProfileSource {
  readonly requiredWorkMode?: 'agent';
  readonly defaultSkill?: RuntimeDefaultSkill;
  readonly agentProfile?: KodaXAgentProfile;
  readonly prompt?: KodaXPromptSpec;
  readonly taskVerification?: KodaXTaskVerificationContract;
  readonly toolVisibilityPolicy?: KodaXToolVisibilityPolicy;
  readonly excludeTools?: readonly string[];
}

/** A method reference resolved only by the executing Host's registry. */
export interface RuntimeDefaultSkill { readonly name: string; }

/** Non-secret committed application identity; never credentials or callbacks. */
export interface RuntimeBusinessBinding {
  readonly id: string;
  readonly revision: string;
  readonly data?: Readonly<Record<string, KodaXJsonValue>>;
}

export interface RuntimeExecutionBindingSnapshot {
  readonly businessBinding: RuntimeBusinessBinding;
  readonly defaultSkill?: RuntimeDefaultSkill;
}

export interface RuntimeExecutionBindingRequest {
  readonly phase: 'admission' | 'recovery';
  readonly sessionId: string;
  readonly input?: ClientSubmitInput;
  readonly recovery?: { readonly runId: string; readonly snapshot?: RuntimeExecutionBindingSnapshot;
    readonly profile: RuntimeExecutionProfile };
}

export type RuntimeExecutionBindingResolver = (request: RuntimeExecutionBindingRequest, services: KodaXClientHostServices, signal: AbortSignal)
  => Promise<Omit<RuntimeExecutionAuthorization, 'binding'>>;

export interface RuntimeExecutionBindingService {
  register(resolver: RuntimeExecutionBindingResolver): Promise<{ readonly id: string }>;
  revoke(leaseId: string): Promise<boolean>;
}

export interface RuntimeCredentialRequest {
  readonly leaseId: string;
  readonly provider: string;
  readonly sessionId: string;
  readonly runId: string;
}

export type RuntimeCredentialBroker = (
  request: RuntimeCredentialRequest,
) => Promise<string | undefined>;

/** Public binding only carries authority; credential material never crosses this input. */
export type RuntimeCredentialBinding =
  | {
      readonly leaseId: string;
      /** v1 compatibility: one credential is acquired for the complete Run. */
      readonly provider: string;
    }
  | {
      readonly leaseId: string;
      readonly mode: "scoped";
      /** Operation-local narrowing of the registered v2 lease allowlist. */
      readonly providers: readonly string[];
    };

export type RuntimeScopedCredentialTarget =
  | {
      readonly kind: "run";
      readonly runId: string;
    }
  | {
      readonly kind: "operation";
      readonly operationId: string;
      readonly operation: "session.compact" | "provider.reasoning.probe" | "provider.verify";
    }
  | {
      readonly kind: "actor_turn";
      readonly actorPath: string;
      readonly turnId: string;
      readonly parentRunId?: string;
    }
  | {
      readonly kind: "workflow";
      readonly workflowRunId: string;
      readonly parentRunId?: string;
    };

export type RuntimeScopedCredentialPurpose =
  | "primary"
  | "fallback"
  | "classifier"
  | "sidecar"
  | "compaction"
  | "workflow"
  | "utility";

export interface RuntimeScopedCredentialRequest {
  /** Optional negotiation; older hosts and callbacks retain plain-string credentials. */
  readonly credentialContextVersion?: 1;
  readonly rejectedCredentialFingerprint?: string;
  /** Actual adapter destination proof; required by destination-bound credential sources. */
  readonly connectionFingerprint?: string;
  readonly requestId: string;
  readonly leaseId: string;
  readonly provider: string;
  readonly sessionId: string;
  readonly target: RuntimeScopedCredentialTarget;
  readonly purpose: RuntimeScopedCredentialPurpose;
}

export type RuntimeScopedCredentialBroker = (
  request: RuntimeScopedCredentialRequest,
) => Promise<string | undefined>;

export interface RuntimeCredentialLease {
  readonly id: string;
  readonly providers: readonly string[];
  readonly expiresAt?: string;
  /** Absent on legacy v1 daemons. */
  readonly brokerVersion?: 1 | 2;
}

export interface RuntimeCredentialService {
  register(
    input: {
      readonly providers: readonly string[];
      readonly expiresAt?: string;
    },
    broker: RuntimeCredentialBroker,
  ): Promise<RuntimeCredentialLease>;
  resume(
    leaseId: string,
    broker: RuntimeCredentialBroker,
  ): Promise<RuntimeCredentialLease>;
  registerScoped(
    input: {
      readonly providers: readonly string[];
      readonly expiresAt?: string;
    },
    broker: RuntimeScopedCredentialBroker,
  ): Promise<RuntimeCredentialLease>;
  resumeScoped(
    leaseId: string,
    broker: RuntimeScopedCredentialBroker,
  ): Promise<RuntimeCredentialLease>;
  revoke(leaseId: string): Promise<boolean>;
}

export interface RuntimeHostToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Optional declared return shape, disclosed on demand through mcp_describe. */
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly sideEffect: "none" | "idempotent" | "non_idempotent";
  /** `false` keeps the tool out of Script cells while the model can still call it directly. Absent means callable. */
  readonly scriptCallable?: boolean;
  /** `true` lets the Auto reviewer ask the client what one call would act on. */
  readonly reviewFacts?: boolean;
  /** `true` keeps the tool out of the model's tool list until it finds it with tool_search; calls go through tool_call. */
  readonly deferLoading?: boolean;
  /** Optional per-tool call timeout in milliseconds (1_000..3_600_000). Absent uses the Host's default. */
  readonly timeoutMs?: number;
  /** Optional stateful resource isolation key; tools sharing a scope execute serially in direct and script modes. */
  readonly serialScope?: string;
}

export interface RuntimeHostToolInvocation {
  readonly invocationId: string;
  readonly leaseId: string;
  readonly toolName: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly input: Readonly<Record<string, unknown>>;
}

export interface RuntimeHostToolResult {
  readonly content: string | (KodaXToolResultTextItem | KodaXToolResultImageItem)[];
  readonly structuredContent?: unknown;
  /** The tool ran and failed: the model reads `content` as the error. */
  readonly isError?: boolean;
  /** When `true` alongside `isError: true` on a scoped tool, halts remaining same-scope calls in the current cell/batch. */
  readonly haltSerialScope?: boolean;
  /** Ends the Run once its tool batch settles, as `StructuredToolResult.endRun` does. */
  readonly endRun?: { readonly reason?: string };
  /** Hands the Run to a person once its tool batch settles, as `StructuredToolResult.handoff` does. */
  readonly handoff?: {
    readonly reason: string;
    readonly instructions?: string;
    readonly category?: string;
    readonly target?: string;
  };
}

export type RuntimeHostToolHandler = (
  invocation: RuntimeHostToolInvocation,
) => Promise<RuntimeHostToolResult>;

export interface RuntimeHostToolLease {
  readonly id: string;
  readonly tools: readonly RuntimeHostToolDescriptor[];
}

export interface RuntimeHostToolInvocationStatus {
  readonly invocationId: string;
  readonly leaseId: string;
  readonly toolName: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly state:
    "prepared" | "dispatched" | "completed" | "unknown" | "not_dispatched";
  readonly updatedAt: string;
}

export interface RuntimeHostToolService {
  register(
    tools: readonly RuntimeHostToolDescriptor[],
    handlers: Readonly<Record<string, RuntimeHostToolHandler>>,
  ): Promise<RuntimeHostToolLease>;
  resume(
    leaseId: string,
    handlers: Readonly<Record<string, RuntimeHostToolHandler>>,
  ): Promise<RuntimeHostToolLease>;
  getInvocation(
    invocationId: string,
  ): Promise<RuntimeHostToolInvocationStatus | undefined>;
  revoke(leaseId: string): Promise<boolean>;
}

/** Narrow, Run-owned ceilings. Concurrency uses the existing Host workflow config. */
export interface KodaXClientWorkflowHostPolicy {
  readonly maxAgents?: number;
  /** Output-token budget; 0 keeps the existing unbounded-budget semantics. */
  readonly tokenBudget?: number;
}

/** Non-secret capabilities selected by trusted Main code, never by a Product input. */
export interface RuntimeExecutionAuthorization {
  /** Resolve the committed application binding at actual consumption, through this Main-owned lease. */
  readonly binding?: { readonly leaseId: string };
  readonly businessBinding?: RuntimeBusinessBinding;
  /** Trusted root behavior and tool ceiling; callbacks remain in Main. */
  readonly profile?: RuntimeExecutionProfile;
  readonly credential?: Extract<RuntimeCredentialBinding, { readonly mode: 'scoped' }>;
  readonly hostTools?: { readonly leaseId: string };
  /** Additional ceiling for roots or independently admitted Actor turns. */
  readonly tools?: readonly string[];
  /** Captured for this Product Run, including its Workflow children; not arbitrary Run options. */
  readonly workflowHostPolicy?: KodaXClientWorkflowHostPolicy;
}

export type KodaXClientExecutionRequest =
  | { readonly kind: 'provider_probe'; readonly input: { readonly provider: string; readonly model?: string; readonly efforts: readonly string[] } }
  | { readonly kind: 'recovery'; readonly input: { readonly sessionId: string; readonly runId: string } }
  | { readonly kind: 'input'; readonly input: ClientSubmitInput }
  | { readonly kind: 'command'; readonly input: ClientCommandInput }
  | { readonly kind: 'review' | 'agents_lean'; readonly input: ClientReviewInput }
  | { readonly kind: 'tool'; readonly input: ClientToolInvocationInput }
  | { readonly kind: 'workflow'; readonly input: ClientWorkflowStartInput }
  | { readonly kind: 'agent_spawn'; readonly input: { readonly sessionId: string; readonly agent: AgentSpawnInput } }
  | { readonly kind: 'agent_followup'; readonly input: { readonly sessionId: string; readonly actorPath: string; readonly objective: string; readonly expectedRevision?: number } }
  | { readonly kind: 'compaction'; readonly input: { readonly sessionId: string; readonly customInstructions?: string } };

export interface KodaXClientHostServices {
  readonly identity: { readonly runtimeId: string; readonly profile?: string };
  readonly credentials: RuntimeCredentialService;
  readonly hostTools: RuntimeHostToolService;
  readonly executionBindings: RuntimeExecutionBindingService;
  /** Evaluate in Main against this Session's actual Host catalog plus the selected lease. */
  readonly createExecutionProfile: (context: RuntimeExecutionProfileSource, hostTools?: readonly RuntimeHostToolDescriptor[]) => Promise<RuntimeExecutionProfile>;
}

export type KodaXClientHostAuthorization = (
  request: KodaXClientExecutionRequest,
  services: KodaXClientHostServices,
) => Promise<RuntimeExecutionAuthorization | undefined>;

