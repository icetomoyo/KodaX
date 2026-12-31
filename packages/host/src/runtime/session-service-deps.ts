import type { ExecutionFactsStore } from '../execution-facts.js';
import type { createHostIntegrations } from '../host-integrations.js';
import type { SessionRecoveryTracker } from '../session-recovery.js';
import type { SessionViewOwner } from '../session-view.js';
import type {
  RuntimeCompactionControl,
  RuntimeEventBus,
  RuntimePersistence,
  RuntimeSessionAdmission,
  RuntimeSessionOperationGate,
  RuntimeSessionSettingsOwner,
} from './internal-types.js';
import type {
  RuntimeHostDocumentChange,
  RuntimeIdentity,
  RuntimePermissionRequest,
  RuntimeRunStatus,
  RuntimeSessionSchedules,
  RuntimeSessionService,
} from './types.js';
import { type McpServerConfig } from '@kodax-ai/agent';
import { type AutoModeStats, type KodaXSessionRuntimeInfo } from '@kodax-ai/coding';
import type { ClientSession } from '@kodax-ai/coding/client-contract';
import type { SessionManager } from '../headless.js';

export interface RuntimeSessionServiceDeps {
  readonly identity: RuntimeIdentity;
  readonly configHome: string;
  readonly manager: SessionManager;
  readonly bus: RuntimeEventBus;
  readonly persistence: RuntimePersistence;
  readonly ensureOpen: () => void;
  readonly activeRunOwner: (
    sessionId: string,
  ) => Promise<"local" | "foreign" | undefined>;
  readonly settingsOwner: RuntimeSessionSettingsOwner;
  readonly listRuns: (sessionId: string) => Promise<readonly RuntimeRunStatus[]>;
  readonly inspectRuns: (sessionId: string) => Promise<readonly RuntimeRunStatus[]>;
  readonly inspectRun: (runId: string) => Promise<RuntimeRunStatus | undefined>;
  readonly listPendingPermissions: (
    sessionId: string,
  ) => Promise<readonly RuntimePermissionRequest[]>;
  readonly readAutoModeStats: (sessionId: string) => AutoModeStats | undefined;
  readonly sessionOperations: RuntimeSessionOperationGate;
  readonly withActorSessionFileMutation: <T>(
    sessionId: string,
    operation: "mutate" | "archive" | "unarchive" | "delete",
    mutation: (ownerId?: string) => Promise<T>,
  ) => Promise<T>;
  readonly onSessionDeleted: (sessionId: string) => void;
  readonly admission: RuntimeSessionAdmission;
  readonly registerTranscriptSnapshotCleanup: (
    beginClose: () => void,
    cleanup: () => Promise<void>,
  ) => void;
  readonly sessionViews: SessionViewOwner;
  readonly integrations: Awaited<ReturnType<typeof createHostIntegrations>>;
  readonly sessionMcpStore: {
    create(
      sessionId: string,
      workspaceRoot: string,
      servers: Readonly<Record<string, McpServerConfig>>,
      draft: boolean,
    ): void;
    update(sessionId: string, workspaceRoot: string, servers: Readonly<Record<string, unknown>>, draft: boolean):
      ReturnType<RuntimeSessionService['updateMcpServers']>;
    remove(sessionId: string): void;
    rebuild(sessionId: string): Promise<void>;
  };
  /** FEATURE_298 T31 — shared manual-compaction occupancy (see factory). */
  readonly activeCompactions: Set<string>;
  readonly cancel: RuntimeSessionService["cancel"];
  readonly stopBackground: RuntimeSessionService["stopBackground"];
  readonly chargeGoal: RuntimeSessionService["chargeGoal"];
  readonly schedules: RuntimeSessionSchedules;
  readonly executionFacts: ExecutionFactsStore;
  readonly compactionControls: Map<string, RuntimeCompactionControl>;
  /** What a Session that chose no provider runs on. */
  readonly hostDefault: { readonly provider?: string; readonly model?: string };
  readonly recoveries: SessionRecoveryTracker;
  /** Tells those following the Session list that it may have changed. */
  readonly sessionListChanged: (change?: RuntimeHostDocumentChange) => void;
  /** Adds how the Session's last Run ended. */
  readonly attachLastRun: <Session extends ClientSession>(session: Session) => Session;
}

export type PreparedConversationPage = NonNullable<Awaited<
    ReturnType<SessionManager["storage"]["readConversationPageCache"]>
  >>;

export type SessionCreationRequest = NonNullable<KodaXSessionRuntimeInfo["creationRequest"]>;

export type RuntimeSessionOperations = RuntimeSessionService & {
  deleteTemporary(
    sessionId: string,
    options?: { readonly ignoreObserved?: boolean },
  ): Promise<'deleted' | 'observed' | 'skipped'>;
  scheduleAutoTitle(sessionId: string, userText: string): void;
};
