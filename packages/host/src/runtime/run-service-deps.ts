import type { ExecutionFactsStore } from '../execution-facts.js';
import { type RuntimeInvocationService } from '../runtime-invocations.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import type { SessionViewOwner } from '../session-view.js';
import type {
  RuntimeAgentActorRegistry,
  RuntimeArtifactStore,
  RuntimeEventBus,
  RuntimePermissionRegistry,
  RuntimePersistence,
  RuntimeRunRecord,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
  RuntimeUserInputRegistry,
} from './internal-types.js';
import type { SkillResolutionEvidenceStore } from './skill-resolution-evidence.js';
import type { RuntimeAutoReviewOptions, RuntimeExecPolicyOptions } from './types.js';
import {
  type AgentActorOwner,
  type AgentControllerHealth,
  type AgentDispatchContext,
  type AgentExecutorPlane,
} from '@kodax-ai/agent';
import { type KodaXEvents, type KodaXOptions, type RepoIntelSupervisor } from '@kodax-ai/coding';
import type { SessionManager } from '../headless.js';

export interface RuntimeRunServiceDeps {
  readonly executionFacts: ExecutionFactsStore;
  readonly deleteTemporarySession: (
    sessionId: string,
    options?: { readonly ignoreObserved?: boolean },
  ) => Promise<'deleted' | 'observed' | 'skipped'>;
  readonly onFirstUserInputAccepted?: (sessionId: string, text: string) => void;
  /** FEATURE_298 T37 — trusted Skill preparation for queued inputs. */
  readonly invocations: RuntimeInvocationService;
  /** FEATURE_298 T31 — manual-compaction occupancy (shared with sessions). */
  readonly activeCompactions: ReadonlySet<string>;
  readonly sessionViews: SessionViewOwner;
  readonly actorRegistry: RuntimeAgentActorRegistry;
  readonly setActorSettlementFenceHandler: (
    handler: (record: RuntimeRunRecord, health: AgentControllerHealth) => void,
  ) => void;
  readonly waitForActorHealthResolution: (
    sessionId: string,
    observed: AgentControllerHealth,
  ) => Promise<AgentControllerHealth>;
  readonly sessionRecoveries: SessionRecoveryTracker;
  readonly waitForActorHealthChange: (
    sessionId: string,
  ) => {
    readonly promise: Promise<AgentControllerHealth>;
    close(): void;
  };
  readonly agentPlane?: AgentExecutorPlane;
  /** The Host's RepoIntel engine, when it runs one; each Run's tools ask it about their repository. */
  readonly repoIntelEngine?: RepoIntelSupervisor;
  readonly artifacts: RuntimeArtifactStore;
  readonly bus: RuntimeEventBus;
  readonly defaultModel?: string;
  readonly defaultConfigHome: string;
  readonly defaultProvider?: string;
  readonly execPolicy?: RuntimeExecPolicyOptions;
  readonly autoReview?: RuntimeAutoReviewOptions;
  readonly hostToolCeiling?: () => readonly string[] | undefined;
  readonly defaultAgentContext?: AgentDispatchContext;
  readonly ensureOpen: () => void;
  readonly isClosed: () => boolean;
  readonly scheduleManagedTaskMaintenance: NonNullable<KodaXEvents["scheduleManagedTaskMaintenance"]>;
  readonly runMemoryWork: (work: Parameters<NonNullable<KodaXEvents['runMemoryWork']>>[0], principalId?: string) => Promise<void>;
  readonly permissions: RuntimePermissionRegistry;
  readonly userInputs: RuntimeUserInputRegistry;
  readonly enableSharedInteractions: boolean;
  readonly extensionRuntime: (sessionId: string) => KodaXOptions["extensionRuntime"];
  readonly persistence: RuntimePersistence;
  readonly runOwner: AgentActorOwner;
  readonly runs: Map<string, RuntimeRunRecord>;
  readonly sessionManager: SessionManager;
  readonly sessionAdmission: RuntimeSessionAdmission;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly persistDraftMcp: (sessionId: string) => void;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  /** Host-scoped in-memory evidence store for exact skill admission (FEATURE_344). */
  readonly skillResolutionEvidence?: SkillResolutionEvidenceStore;
}
