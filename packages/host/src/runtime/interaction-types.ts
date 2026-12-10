import type { RuntimePermissionMatcher } from '../runtime-permission-scope.js';
import type { AutoModeDecisionDiagnostics, ProposedFileChange } from '@kodax-ai/coding';
import type { ClientInteraction, ClientInteractionResponse, ClientInteractionResult } from '@kodax-ai/coding/client-contract';
import type { RuntimeVersionedValue } from './session-types.js';

export type RuntimePermissionRisk = "low" | "medium" | "high";

export interface RuntimePermissionScope {
  readonly toolName?: string;
  readonly sessionId?: string;
  /** Runtime-generated concrete matcher. Absent only on legacy 0.7.x grants. */
  readonly matcher?: RuntimePermissionMatcher;
}

export interface RuntimePermissionGrantSuggestion {
  /** Opaque pending-request-local identifier; clients must return it unchanged. */
  readonly id: string;
  readonly kind: "session" | "persistent";
  readonly label: string;
}

export interface RuntimePermissionRequest {
  /** Full finalized plan when the pending operation is exit_plan_mode. */
  readonly plan?: string;
  readonly id: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly reason?: string;
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  readonly risk?: RuntimePermissionRisk;
  readonly inputPreview?: string;
  /** What a file tool would change, worked out before asking. Absent when it changes no file or would refuse. */
  readonly diff?: ProposedFileChange;
  /** Effective directory used to resolve relative tool paths for this run. */
  readonly executionCwd?: string;
  /** Structured Auto[LLM] decision metadata; never includes prompt or response text. */
  readonly autoModeDiagnostics?: AutoModeDecisionDiagnostics;
  readonly grantSuggestions?: readonly RuntimePermissionGrantSuggestion[];
  readonly createdAt: string;
  readonly expiresAt?: string;
}

export interface RuntimePermissionRequestInput {
  readonly plan?: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly toolCallId?: string;
  readonly toolName: string;
  readonly reason?: string;
  readonly extensionAsks?: readonly { readonly extension: string; readonly reason: string }[];
  readonly risk?: RuntimePermissionRisk;
  readonly inputPreview?: string;
  readonly executionCwd?: string;
  /** Structured Auto[LLM] decision metadata; never includes prompt or response text. */
  readonly autoModeDiagnostics?: AutoModeDecisionDiagnostics;
  readonly expiresAt?: string;
  readonly timeoutMs?: number;
  /**
   * Concrete JSON tool input used by the Runtime to derive an opaque grant
   * candidate. It is neither emitted on Runtime events nor persisted.
   */
  readonly toolInput?: Readonly<Record<string, unknown>>;
}

export type RuntimePermissionDecision =
  | { readonly type: "allow_once" }
  | { readonly type: "allow_session"; readonly suggestionId: string }
  | { readonly type: "allow_always"; readonly suggestionId: string }
  /**
   * @deprecated v2 compatibility input. The Runtime maps this selection to
   * its narrower concrete candidate and never persists the supplied scope.
   */
  | { readonly type: "allow_always"; readonly scope: RuntimePermissionScope }
  | {
      readonly type: "reject";
      readonly reason?: string;
      readonly cause?: "approval_timeout";
    };

export interface RuntimePermissionPromptContext {
  /** Aborted when the Runtime resolves, expires, or rejects the request first. */
  readonly signal: AbortSignal;
}

export type RuntimePermissionPrompt = (
  request: RuntimePermissionRequest,
  context: RuntimePermissionPromptContext,
) => Promise<RuntimePermissionDecision>;

export interface RuntimePermissionPromptResolution {
  readonly requestId: string;
  readonly status: "responded" | "already_resolved";
  readonly decision?: RuntimePermissionDecision;
}

export interface RuntimePermissionFilter {
  readonly sessionId?: string;
  readonly runId?: string;
  readonly toolName?: string;
}

export interface RuntimePermissionRespondOptions {
  readonly runId?: string;
}

export interface RuntimePermissionGrant {
  readonly id: string;
  readonly scope: RuntimePermissionScope;
  readonly createdAt: string;
  readonly persistence?: "session" | "persistent";
  readonly label?: string;
  readonly sourcePermissionId?: string;
}

export interface RuntimePermissionService {
  request(
    input: RuntimePermissionRequestInput,
  ): Promise<RuntimePermissionDecision>;
  listPending(
    filter?: RuntimePermissionFilter,
  ): Promise<readonly RuntimePermissionRequest[]>;
  respond(
    requestId: string,
    decision: RuntimePermissionDecision,
    options?: RuntimePermissionRespondOptions,
  ): Promise<boolean>;
  listGrants(): Promise<
    RuntimeVersionedValue<readonly RuntimePermissionGrant[]>
  >;
  /** Without `expectedRevision` the grant is revoked whatever else changed. */
  revokeGrant(grantId: string, expectedRevision?: number): Promise<boolean>;
}

export type RuntimeUserInputKind = "askUser" | "askUserMulti" | "askUserInput";

export interface RuntimeUserInputRequest {
  readonly id: string;
  readonly revision: number;
  readonly sessionId: string;
  readonly runId: string;
  readonly turnId?: string;
  readonly kind: RuntimeUserInputKind;
  readonly options: unknown;
  readonly createdAt: string;
  /** Absent when this request waits indefinitely under Host policy. */
  readonly expiresAt?: string;
}

export interface RuntimeUserInputFilter {
  readonly sessionId?: string;
  readonly runId?: string;
}

export interface RuntimeUserInputResolution {
  readonly requestId: string;
  readonly accepted: boolean;
  readonly status: "answered" | "unanswered" | "dismissed" | "already_resolved";
}

export interface RuntimeUserInputService {
  listPending(
    filter?: RuntimeUserInputFilter,
  ): Promise<readonly RuntimeUserInputRequest[]>;
  respond(
    requestId: string,
    /** An answer, or `{ unanswered: true, reason: 'skipped' | 'non_interactive' }` to skip. */
    answer: unknown,
    options?: { readonly expectedRevision?: number; readonly runId?: string },
  ): Promise<RuntimeUserInputResolution>;
  /** Legacy question dismissal: settles as unanswered/skipped, never stops its Run. */
  dismiss(
    requestId: string,
    options?: { readonly expectedRevision?: number; readonly runId?: string },
  ): Promise<RuntimeUserInputResolution>;
}

/**
 * Typed Interaction surface over the user-input and permission registries
 * (FEATURE_298 T05). The client path works with precise request ids only; no
 * interaction revision or lease is required.
 */
export interface RuntimeInteractionService {
  list(filter?: { readonly sessionId?: string }): Promise<readonly ClientInteraction[]>;
  respond(
    requestId: string,
    response: ClientInteractionResponse,
    /** The client's id for this answer. The same answer sent again under it gets the first result. */
    answerId?: string,
  ): Promise<ClientInteractionResult>;
}
