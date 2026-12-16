import type { RuntimeCredentialBinding } from '../client-host-authorization.js';
import type { InstalledAgent } from '../session-agent.js';
import type { ReplRuntimeConfigPatch, RuntimeConfigPatchKey } from './internal-types.js';
import type { McpServerConfig, McpServerStatus, McpServerToolList, SkillMetadata, SkillOrigin, SkillProvenance } from '@kodax-ai/agent';
import type {
  ExtensionRuntimeDiagnostics,
  KodaXCustomProviderConfig,
  KodaXInputArtifactSource,
  LoadedExtensionDiagnostic,
} from '@kodax-ai/coding';
import type { ClientCapabilityProbeResult, ClientModelSelection, ClientProviderInfo } from '@kodax-ai/coding/client-contract';
import type { CommandInfo as ReplCommandInfo } from '../headless.js';

export type RuntimeConfigPatch = {
  [K in RuntimeConfigPatchKey]?: ReplRuntimeConfigPatch[K] | null;
};

export interface RuntimeConfigReloadResult {
  readonly ok: true;
  readonly config: unknown;
}

export type RuntimeEffectiveConfigSource =
  | "runtime_override"
  | "environment"
  | "persisted"
  | "unset";

export interface RuntimeEffectiveConfigEntry {
  readonly present: boolean;
  readonly applied: boolean;
  readonly source: RuntimeEffectiveConfigSource;
  readonly priority: number;
  readonly value?: unknown;
}

export interface RuntimeEffectiveCredentialEntry {
  readonly present: boolean;
  readonly source: "environment" | "unset";
}

export interface RuntimeEffectiveConfigSnapshot {
  readonly application?: import('@kodax-ai/coding/client-contract').ClientEffectiveExecutionConfig['application'];
  readonly schemaVersion: 1;
  readonly capturedAt: string;
  readonly persistedConfig: {
    readonly state: "loaded" | "missing" | "invalid";
  };
  readonly entries: Readonly<Record<string, RuntimeEffectiveConfigEntry>>;
  /** Credential values are deliberately never included. */
  readonly credentials: Readonly<Record<string, RuntimeEffectiveCredentialEntry>>;
}

export interface RuntimeConfigService {
  read(): Promise<unknown>;
  readEffective(): Promise<RuntimeEffectiveConfigSnapshot>;
  /** With `expectedRevision`, fails with a stale-revision conflict unless the saved configuration still has it. */
  patch(patch: RuntimeConfigPatch, options?: { readonly expectedRevision?: string }): Promise<unknown>;
  reload(): Promise<RuntimeConfigReloadResult>;
}

export interface RuntimeModelListFilter {
  readonly provider?: string;
}

export interface RuntimeCommandResolveInput {
  readonly name: string;
  readonly projectRoot?: string;
}

export interface RuntimeCommandInfo {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly description: string;
  readonly source: ReplCommandInfo["source"];
  readonly usage?: string;
  readonly argumentHint?: string;
  readonly location?: ReplCommandInfo["location"];
  readonly path?: string;
  readonly userInvocable?: boolean;
  readonly disableModelInvocation?: boolean;
  readonly allowedTools?: string;
  readonly context?: "fork";
  readonly agent?: string;
  readonly model?: string;
}

export interface RuntimeSkillListFilter {
  readonly sessionId?: string;
  readonly projectRoot?: string;
  /** @deprecated Every enabled Skill is explicitly user-invocable. */
  readonly userInvocableOnly?: boolean;
}

export interface RuntimeSkillDescribeInput {
  readonly sessionId?: string;
  readonly name: string;
  readonly projectRoot?: string;
}

export interface RuntimeSkillFileSummary {
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}

export interface RuntimeSkillSummary {
  readonly name: string;
  readonly description: string;
  /** Whether a caller may invoke the Skill explicitly. */
  readonly userInvocable: boolean;
  /** A Skill may opt out of command menus while remaining explicitly invocable. */
  readonly hideFromCommandMenu?: true;
  readonly argumentHint?: string;
  readonly path: string;
  readonly source: SkillMetadata["source"];
  /** True when the Skill is hidden from model discovery and the model tool. */
  readonly disableModelInvocation: boolean;
}

export interface RuntimeSkillDescription extends RuntimeSkillSummary {
  readonly content: string;
  readonly skillFilePath: string;
  readonly scripts?: readonly RuntimeSkillFileSummary[];
  readonly references?: readonly RuntimeSkillFileSummary[];
  readonly assets?: readonly RuntimeSkillFileSummary[];
  readonly templates?: readonly RuntimeSkillFileSummary[];
  readonly resources?: readonly RuntimeSkillFileSummary[];
}

export interface RuntimeSkillTarget {
  readonly kind: 'skill';
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export interface RuntimeSkillResolveRequester {
  readonly principalId: string;
  readonly subject?: string;
}

export interface RuntimeSkillResolveInput {
  readonly target: RuntimeSkillTarget;
  readonly sessionId?: string;
  readonly projectRoot?: string;
  readonly requester?: RuntimeSkillResolveRequester;
}

export type RuntimeSkillResolveState =
  | 'ready'
  | 'not_found'
  | 'ambiguous'
  | 'policy_blocked'
  | 'unsupported_in_scope'
  | 'unavailable';

export type RuntimeSkillResolveScope = 'session' | 'project';

export interface RuntimeSkillResolvedDetail {
  readonly target: RuntimeSkillTarget;
  readonly description: string;
  readonly argumentHint?: string;
  readonly menuVisible: boolean;
  readonly provenance: SkillProvenance;
  readonly revision: string;
  readonly eligibility: {
    readonly explicit: boolean;
    readonly model: boolean;
  };
  readonly path?: string;
}

export interface RuntimeSkillResolveResult {
  readonly state: RuntimeSkillResolveState;
  readonly scope: RuntimeSkillResolveScope;
  readonly resolved?: RuntimeSkillResolvedDetail;
  readonly evidence?: string;
  readonly expiresAt?: number;
}

export interface RuntimeExtensionReloadResult {
  readonly ok: true;
  readonly active: boolean;
  readonly diagnostics?: ExtensionRuntimeDiagnostics;
}

export interface RuntimeExtensionListResult {
  readonly active: boolean;
  readonly extensions: readonly LoadedExtensionDiagnostic[];
  readonly diagnostics?: ExtensionRuntimeDiagnostics;
}

export interface RuntimeCatalogService {
  inspectRepoIntelligence?(sessionId: string): Promise<import('@kodax-ai/coding/client-contract').ClientRepoIntelligenceHostStatus>;
  prewarmRepoIntelligence?(sessionId: string): Promise<import('@kodax-ai/coding/client-contract').ClientRepoIntelligenceHostStatus>;
  executionTools?(sessionId: string): Promise<readonly import('@kodax-ai/coding/client-contract').KodaXToolVisibilityMeta[]>;
  reasoningEfforts(input: ClientModelSelection): Promise<readonly string[]>;
  probeReasoningEfforts(input: ClientModelSelection & { readonly efforts: readonly string[]; readonly credential?: RuntimeCredentialBinding }): Promise<readonly ClientCapabilityProbeResult[]>;
  forgetCapabilities(input?: { readonly provider?: string; readonly model?: string }): Promise<void>;
  providers(): Promise<readonly ClientProviderInfo[]>;
  models(filter?: RuntimeModelListFilter): Promise<unknown>;
  commands(projectRoot?: string): Promise<readonly RuntimeCommandInfo[]>;
  resolveCommand(
    input: RuntimeCommandResolveInput,
  ): Promise<RuntimeCommandInfo | null>;
  skills(
    filter?: RuntimeSkillListFilter,
  ): Promise<readonly RuntimeSkillSummary[]>;
  describeSkill(
    input: RuntimeSkillDescribeInput,
  ): Promise<RuntimeSkillDescription | null>;
  resolveSkill?(
    input: RuntimeSkillResolveInput,
  ): Promise<RuntimeSkillResolveResult>;
  /** The Agents installed in the Host home: each is one a Session can be created as. */
  agents(): Promise<readonly InstalledAgent[]>;
  customProviders(): Promise<readonly KodaXCustomProviderConfig[]>;
  upsertCustomProvider(
    config: KodaXCustomProviderConfig,
  ): Promise<KodaXCustomProviderConfig>;
  deleteCustomProvider(name: string): Promise<boolean>;
  extensions(): Promise<RuntimeExtensionListResult>;
  reloadExtensions(): Promise<RuntimeExtensionReloadResult>;
}

export interface RuntimeMcpToolListFilter {
  readonly server?: string;
  readonly forceRefresh?: boolean;
}

export interface RuntimeMcpReloadResult {
  readonly ok: true;
  readonly servers: readonly McpServerStatus[];
}

export type RuntimeMcpValidateResult =
  | {
      readonly ok: true;
      readonly config: McpServerConfig;
    }
  | {
      readonly ok: false;
      readonly error: string;
    };

export interface RuntimeMcpService {
  status(): Promise<readonly McpServerStatus[]>;
  listServers(): Promise<Record<string, McpServerConfig>>;
  getServer(name: string): Promise<McpServerConfig | undefined>;
  validateServer(
    name: string,
    config: unknown,
  ): Promise<RuntimeMcpValidateResult>;
  upsertServer(name: string, config: McpServerConfig): Promise<McpServerConfig>;
  deleteServer(name: string): Promise<boolean>;
  reloadServers(): Promise<RuntimeMcpReloadResult>;
  listTools(
    filter?: RuntimeMcpToolListFilter,
  ): Promise<readonly McpServerToolList[]>;
}

export type RuntimeArtifactKind = "image" | "file" | "video";

export interface RuntimeCreateArtifactInput {
  readonly kind: RuntimeArtifactKind;
  readonly path: string;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
}

export interface RuntimeArtifact {
  readonly id: string;
  readonly kind: RuntimeArtifactKind;
  readonly path: string;
  readonly sizeBytes: number;
  readonly mediaType?: string;
  readonly mimeType?: string;
  readonly name?: string;
  readonly source?: KodaXInputArtifactSource;
  readonly description?: string;
  readonly createdAt: string;
}

export interface RuntimeArtifactService {
  create(input: RuntimeCreateArtifactInput): Promise<RuntimeArtifact>;
  get(artifactId: string): Promise<RuntimeArtifact | undefined>;
  delete(artifactId: string): Promise<boolean>;
}
