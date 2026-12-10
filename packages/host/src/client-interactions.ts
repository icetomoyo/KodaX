/**
 * Typed Interaction mapping over the Host's user-input and permission
 * registries (FEATURE_298 T05). One surface, precise request ids, first valid
 * answer wins — the client path never carries revision or lease requirements.
 */
import type {
  AskUserMultiOptions,
  AskUserQuestionOptions,
} from '@kodax-ai/agent';
import type {
  ClientHandoffInteractionOptions,
  ClientInteraction,
  ClientInteractionResponse,
  ClientInteractionResult,
  ClientPermissionDecision,
} from '@kodax-ai/coding/client-contract';
import type { KodaXInputArtifact } from '@kodax-ai/agent/media';
import type {
  RuntimeInteractionService,
  RuntimePermissionDecision,
  RuntimePermissionRequest,
  RuntimePermissionService,
  RuntimeUserInputRequest,
  RuntimeUserInputService,
} from './embedded-runtime.js';

export interface RuntimeHandoffRequest {
  readonly id: string;
  readonly sessionId: string;
  readonly runId: string;
  readonly createdAt: string;
  readonly expiresAt?: string;
  readonly options: ClientHandoffInteractionOptions;
}

export interface RuntimeHandoffService {
  listPending(filter?: { readonly sessionId?: string }): Promise<readonly RuntimeHandoffRequest[]>;
  respond(
    requestId: string,
    response: {
      readonly status: 'completed' | 'cancelled' | 'failed';
      readonly note?: string;
      readonly inputArtifacts?: readonly KodaXInputArtifact[];
      readonly dismissed?: boolean;
    },
  ): Promise<ClientInteractionResult>;
}

/** Only the registry operations the Interaction surface needs. */
export interface ClientInteractionRegistries {
  readonly userInputs: Pick<RuntimeUserInputService, 'listPending' | 'respond' | 'dismiss'>;
  readonly permissions: Pick<RuntimePermissionService, 'listPending' | 'respond'>;
  readonly handoffs?: RuntimeHandoffService;
}

function invalidClientInteractionInput(
  message: string,
): Error & { readonly code: 'invalid_input' } {
  return Object.assign(new Error(message), { code: 'invalid_input' as const });
}

export async function listClientInteractions(
  registries: ClientInteractionRegistries,
  filter?: { readonly sessionId?: string },
): Promise<readonly ClientInteraction[]> {
  const [questions, permissions, handoffs] = await Promise.all([
    registries.userInputs.listPending(filter),
    registries.permissions.listPending(filter),
    registries.handoffs?.listPending(filter) ?? Promise.resolve([]),
  ]);
  return [
    ...questions.map(toQuestionInteraction),
    ...permissions.map(toPermissionInteraction),
    ...handoffs.map(toHandoffInteraction),
  ];
}

/** How many answers that settled an interaction the Host keeps, to answer a repeat of one. */
const KEPT_ANSWERS = 256;

/**
 * Lists and answers interactions. An answer a client names with `answerId` and sends
 * again gets what it got the first time, so a client that lost the reply learns
 * whether its own answer settled the interaction.
 */
export function createClientInteractionService(registries: ClientInteractionRegistries): RuntimeInteractionService {
  const answers = new Map<string, { readonly response: string; readonly result: Promise<ClientInteractionResult> }>();
  return {
    list: (filter) => listClientInteractions(registries, filter),
    respond(requestId, response, answerId) {
      if (answerId === undefined) return respondToClientInteraction(registries, requestId, response);
      const key = JSON.stringify([requestId, answerId]);
      const sent = JSON.stringify(response);
      const before = answers.get(key);
      if (before !== undefined) {
        if (before.response !== sent) {
          return Promise.reject(Object.assign(new Error('This answer id already answered with another response.'), {
            code: 'conflict', currentRevision: 0,
          }));
        }
        return before.result;
      }
      const result = respondToClientInteraction(registries, requestId, response);
      answers.set(key, { response: sent, result });
      if (answers.size > KEPT_ANSWERS) answers.delete(answers.keys().next().value!);
      // Only an answer that settled the interaction is kept: one that did not may be tried again.
      const forget = (): void => { if (answers.get(key)?.result === result) answers.delete(key); };
      result.then(({ accepted }) => { if (!accepted) forget(); }, forget);
      return result;
    },
  };
}

/** Answer one pending interaction by precise id; only the first valid answer counts. */
export async function respondToClientInteraction(
  registries: ClientInteractionRegistries,
  requestId: string,
  response: ClientInteractionResponse,
): Promise<ClientInteractionResult> {
  const pendingQuestion = (await registries.userInputs.listPending())
    .find((request) => request.id === requestId);
  if (pendingQuestion !== undefined) {
    if (response.kind === 'skip') {
      if (response.reason !== undefined && response.reason !== 'non_interactive') {
        throw invalidClientInteractionInput('Skip reason must be non_interactive or omitted.');
      }
      return registries.userInputs.respond(requestId, { unanswered: true, reason: response.reason ?? 'skipped' });
    }
    if (response.kind === 'cancel') return registries.userInputs.dismiss(requestId);
    if (response.kind === 'question' && pendingQuestion.kind === 'askUser') {
      return registries.userInputs.respond(requestId, response.answer);
    }
    if (response.kind === 'question_multi' && pendingQuestion.kind === 'askUserMulti') {
      return registries.userInputs.respond(requestId, response.answers);
    }
    if (response.kind === 'question_input' && pendingQuestion.kind === 'askUserInput') {
      return registries.userInputs.respond(requestId, response.text);
    }
    throw invalidClientInteractionInput(
      `Response kind '${response.kind}' does not match pending question kind '${pendingQuestion.kind}'.`,
    );
  }
  const pendingPermission = (await registries.permissions.listPending())
    .find((request) => request.id === requestId);
  if (pendingPermission !== undefined) {
    if (response.kind === 'cancel') {
      const cancelled = await registries.permissions.respond(requestId, {
        type: 'reject',
        reason: response.reason ?? 'Cancelled by user.',
      });
      return cancelled
        ? { requestId, accepted: true, status: 'dismissed' }
        : { requestId, accepted: false, status: 'already_resolved' };
    }
    if (response.kind !== 'permission') {
      throw invalidClientInteractionInput(
        `Response kind '${response.kind}' does not match pending permission request '${pendingPermission.toolName}'.`,
      );
    }
    const accepted = await registries.permissions.respond(
      requestId,
      toRuntimePermissionDecision(response.decision),
    );
    return accepted
      ? { requestId, accepted: true, status: 'answered' }
      : { requestId, accepted: false, status: 'already_resolved' };
  }
  const pendingHandoff = (await registries.handoffs?.listPending() ?? [])
    .find((request) => request.id === requestId);
  if (pendingHandoff === undefined) {
    return { requestId, accepted: false, status: 'already_resolved' };
  }
  if (response.kind === 'cancel') {
    return registries.handoffs!.respond(requestId, {
      status: 'cancelled',
      ...(response.reason !== undefined ? { note: response.reason } : {}),
      dismissed: true,
    });
  }
  if (response.kind !== 'handoff') {
    throw invalidClientInteractionInput(
      `Response kind '${response.kind}' does not match pending handoff request '${pendingHandoff.options.reason}'.`,
    );
  }
  return registries.handoffs!.respond(requestId, {
    status: response.status,
    ...(response.note !== undefined ? { note: response.note } : {}),
    ...(response.inputArtifacts !== undefined ? { inputArtifacts: response.inputArtifacts } : {}),
  });
}

function toQuestionInteraction(request: RuntimeUserInputRequest): ClientInteraction {
  const base = {
    requestId: request.id,
    sessionId: request.sessionId,
    runId: request.runId,
    createdAt: request.createdAt,
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
  };
  // Options originate from the Host's own tool wiring (ask_user_question and
  // the MCP elicitation mapping), so the payload is trusted at this boundary.
  if (request.kind === 'askUser') {
    return { ...base, kind: 'question', options: request.options as AskUserQuestionOptions };
  }
  if (request.kind === 'askUserMulti') {
    return { ...base, kind: 'question_multi', options: request.options as AskUserMultiOptions };
  }
  return {
    ...base,
    kind: 'question_input',
    options: request.options as { question: string; default?: string },
  };
}

function toPermissionInteraction(request: RuntimePermissionRequest): ClientInteraction {
  return {
    requestId: request.id,
    sessionId: request.sessionId,
    runId: request.runId,
    createdAt: request.createdAt,
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    kind: 'permission',
    options: {
      toolName: request.toolName,
      ...(request.toolCallId !== undefined ? { toolCallId: request.toolCallId } : {}),
      ...(request.reason !== undefined ? { reason: request.reason } : {}),
      ...(request.extensionAsks !== undefined ? { extensionAsks: request.extensionAsks } : {}),
      ...(request.risk !== undefined ? { risk: request.risk } : {}),
      ...(request.inputPreview !== undefined ? { inputPreview: request.inputPreview } : {}),
      ...(request.diff !== undefined ? { diff: request.diff } : {}),
      ...(request.plan !== undefined ? { plan: request.plan } : {}),
      ...(request.executionCwd !== undefined ? { executionCwd: request.executionCwd } : {}),
      ...(request.grantSuggestions !== undefined ? { grantSuggestions: request.grantSuggestions } : {}),
    },
  };
}

function toHandoffInteraction(request: RuntimeHandoffRequest): ClientInteraction {
  return {
    requestId: request.id,
    sessionId: request.sessionId,
    runId: request.runId,
    createdAt: request.createdAt,
    ...(request.expiresAt !== undefined ? { expiresAt: request.expiresAt } : {}),
    kind: 'handoff',
    options: request.options,
  };
}

function toRuntimePermissionDecision(
  decision: ClientPermissionDecision,
): RuntimePermissionDecision {
  // The wire schema and this guard both validate the decision: an unknown
  // variant must never consume a first-answer slot or settle a request.
  if (decision.type === 'allow_once') return { type: 'allow_once' };
  if (decision.type === 'allow_session' || decision.type === 'allow_always') {
    if (typeof decision.suggestionId !== 'string' || decision.suggestionId.length === 0) {
      throw invalidClientInteractionInput(
        `Permission decision ${decision.type} requires the request's suggestionId.`,
      );
    }
    return decision.type === 'allow_session'
      ? { type: 'allow_session', suggestionId: decision.suggestionId }
      : { type: 'allow_always', suggestionId: decision.suggestionId };
  }
  if (decision.type === 'reject') {
    return {
      type: 'reject',
      ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
    };
  }
  throw invalidClientInteractionInput(
    `Unknown permission decision: ${JSON.stringify(decision)}.`,
  );
}

/**
 * Back-mapping for daemon-client facades that still expose the registry-shaped
 * members: the wire only carries the typed Interaction RPCs (the old
 * permission and user_input aliases are retired), so these views rebuild the
 * registry payloads from interaction.list.
 */
export function toRuntimeUserInputRequest(
  interaction: ClientInteraction,
): RuntimeUserInputRequest | null {
  if (interaction.kind === 'permission' || interaction.kind === 'handoff') return null;
  const base = {
    id: interaction.requestId,
    // Synthetic: the interaction path carries no revision; the registry never
    // bumps one today, so 0 is the only value a caller can legitimately echo.
    revision: 0,
    sessionId: interaction.sessionId,
    runId: interaction.runId,
    createdAt: interaction.createdAt,
    ...(interaction.expiresAt !== undefined ? { expiresAt: interaction.expiresAt } : {}),
  };
  if (interaction.kind === 'question') {
    return { ...base, kind: 'askUser', options: interaction.options };
  }
  if (interaction.kind === 'question_multi') {
    return { ...base, kind: 'askUserMulti', options: interaction.options };
  }
  return { ...base, kind: 'askUserInput', options: interaction.options };
}

export function toRuntimePermissionRequest(
  interaction: ClientInteraction,
): RuntimePermissionRequest | null {
  if (interaction.kind !== 'permission') return null;
  return {
    id: interaction.requestId,
    sessionId: interaction.sessionId,
    runId: interaction.runId,
    ...(interaction.options.toolCallId !== undefined ? { toolCallId: interaction.options.toolCallId } : {}),
    toolName: interaction.options.toolName,
    ...(interaction.options.reason !== undefined ? { reason: interaction.options.reason } : {}),
    ...(interaction.options.extensionAsks !== undefined ? { extensionAsks: interaction.options.extensionAsks } : {}),
    ...(interaction.options.risk !== undefined ? { risk: interaction.options.risk } : {}),
    ...(interaction.options.inputPreview !== undefined ? { inputPreview: interaction.options.inputPreview } : {}),
    ...(interaction.options.diff !== undefined ? { diff: interaction.options.diff } : {}),
    ...(interaction.options.plan !== undefined ? { plan: interaction.options.plan } : {}),
    ...(interaction.options.executionCwd !== undefined ? { executionCwd: interaction.options.executionCwd } : {}),
    ...(interaction.options.grantSuggestions !== undefined ? { grantSuggestions: interaction.options.grantSuggestions } : {}),
    createdAt: interaction.createdAt,
    ...(interaction.expiresAt !== undefined ? { expiresAt: interaction.expiresAt } : {}),
  };
}
