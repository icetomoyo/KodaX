import { createRuntimeInvalidInputError } from './errors.js';
import { runtimeDeadlineReached } from './interaction-timeouts.js';
import type { PendingUserInput, RuntimeEventBus, RuntimePendingUserInputResolution } from './internal-types.js';
import type {
  RuntimeUserInputKind,
  RuntimeUserInputRequest,
  RuntimeUserInputResolution,
  RuntimeUserInputService,
} from './types.js';
import { isRecord } from './validation.js';
import { isAskUserUnanswered } from '@kodax-ai/agent';
import { randomUUID } from 'node:crypto';

export function createRuntimeUserInputRegistry(
  bus: RuntimeEventBus,
  defaultTimeoutMs: number,
  admits: (sessionId: string) => boolean,
) {
  const pending = new Map<string, PendingUserInput>();

  const settlePending = (
    item: PendingUserInput,
    resolution: RuntimePendingUserInputResolution,
    reason?: string,
  ): void => {
    pending.delete(item.request.id);
    if (item.timer) clearTimeout(item.timer);
    item.resolve(resolution);
    bus.emit(
      "user_input.resolved",
      {
        requestId: item.request.id,
        kind: item.request.kind,
        status: resolution.status,
        ...(reason !== undefined ? { reason } : {}),
      },
      {
        sessionId: item.request.sessionId,
        runId: item.request.runId,
        ...(item.request.turnId !== undefined
          ? { turnId: item.request.turnId }
          : {}),
      },
    );
  };

  const resolvePending = (
    requestId: string,
    resolution: RuntimePendingUserInputResolution,
    options?: { readonly expectedRevision?: number; readonly runId?: string },
    reason?: string,
  ): RuntimeUserInputResolution => {
    const item = pending.get(requestId);
    if (
      !item ||
      (options?.runId !== undefined && item.request.runId !== options.runId) ||
      (options?.expectedRevision !== undefined &&
        item.request.revision !== options.expectedRevision)
    ) {
      return { requestId, accepted: false, status: "already_resolved" };
    }
    if ((resolution.status !== "dismissed" || reason === "host_failed") && reason !== "timeout" && runtimeDeadlineReached(item.request.expiresAt)) {
      settlePending(
        item,
        { status: "unanswered", reason: "timeout" },
        "timeout",
      );
      return { requestId, accepted: false, status: "already_resolved" };
    }
    if (resolution.status === "answered") {
      assertRuntimeUserInputAnswer(item.request, resolution.answer);
    }
    settlePending(item, resolution, reason ?? (resolution.status === "unanswered" ? resolution.reason : undefined));
    return { requestId, accepted: true, status: resolution.status };
  };

  const trackAndWait = (
    input: {
      readonly sessionId: string;
      readonly runId: string;
      readonly turnId?: string;
      readonly kind: RuntimeUserInputKind;
      readonly options: unknown;
    },
    timeoutMs = defaultTimeoutMs,
  ): {
    readonly request: RuntimeUserInputRequest;
    readonly response: Promise<RuntimePendingUserInputResolution>;
  } => {
    const id = `input_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const createdAt = new Date();
    const hasDeadline = timeoutMs > 0;
    const request: RuntimeUserInputRequest = {
      id,
      revision: 0,
      sessionId: input.sessionId,
      runId: input.runId,
      ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
      kind: input.kind,
      options: input.options,
      createdAt: createdAt.toISOString(),
      ...(hasDeadline ? { expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString() } : {}),
    };
    let resolveResponse: (
      resolution: RuntimePendingUserInputResolution,
    ) => void = () => undefined;
    const response = new Promise<RuntimePendingUserInputResolution>(
      (resolve) => {
        resolveResponse = resolve;
      },
    );
    const timer = hasDeadline ? setTimeout(
      () => {
        resolvePending(
          id,
          { status: "unanswered", reason: "timeout" },
          undefined,
          "timeout",
        );
      },
      Math.max(1, timeoutMs),
    ) : undefined;
    timer?.unref?.();
    pending.set(id, { request, resolve: resolveResponse, timer });
    bus.emit("user_input.requested", request, {
      sessionId: request.sessionId,
      runId: request.runId,
      ...(request.turnId !== undefined ? { turnId: request.turnId } : {}),
    });
    return { request, response };
  };

  const dismissMatching = (
    predicate: (request: RuntimeUserInputRequest) => boolean,
    reason: string,
  ): void => {
    for (const item of [...pending.values()]) {
      if (predicate(item.request)) {
        resolvePending(
          item.request.id,
          { status: "dismissed" },
          undefined,
          reason,
        );
      }
    }
  };

  const service: RuntimeUserInputService = {
    async listPending(filter) {
      return [...pending.values()]
        .map((item) => item.request)
        .filter(
          (request) =>
            admits(request.sessionId) && (filter?.sessionId === undefined ||
              request.sessionId === filter.sessionId) &&
            (filter?.runId === undefined || request.runId === filter.runId),
        );
    },
    async respond(requestId, answer, options) {
      const item = pending.get(requestId);
      if (!item || !admits(item.request.sessionId)) return { requestId, accepted: false, status: 'already_resolved' };
      if (isAskUserUnanswered(answer) && answer.reason !== "timeout") {
        return resolvePending(requestId, { status: "unanswered", reason: answer.reason }, options);
      }
      return resolvePending(requestId, { status: "answered", answer }, options);
    },
    async dismiss(requestId, options) {
      const item = pending.get(requestId);
      if (!item || !admits(item.request.sessionId)) return { requestId, accepted: false, status: 'already_resolved' };
      return resolvePending(
        requestId,
        { status: "unanswered", reason: "skipped" },
        options,
      );
    },
  };

  return {
    service,
    trackAndWait,
    resolve: resolvePending,
    rejectForRun(runId: string, reason: string) {
      dismissMatching((request) => request.runId === runId, reason);
    },
    rejectAll(reason: string) {
      dismissMatching(() => true, reason);
    },
  };
}

function assertRuntimeUserInputAnswer(
  request: RuntimeUserInputRequest,
  answer: unknown,
): void {
  const { kind, options } = request;
  const valid =
    kind === "askUser"
      ? isRuntimeQuestionAnswer(options, answer)
      : kind === "askUserMulti"
        ? isRuntimeMultiQuestionAnswer(options, answer)
        : typeof answer === "string";
  if (!valid) {
    throw createRuntimeInvalidInputError(`Invalid answer for ${kind}`);
  }
}

function isRuntimeQuestionAnswer(options: unknown, answer: unknown): boolean {
  if (!isRecord(options)) return false;
  if (options.kind === "input") return typeof answer === "string";
  if (!Array.isArray(options.options)) return false;
  if ((options.multiSelect === true) !== Array.isArray(answer)) return false;
  const values = new Set(options.options.map((option: unknown) =>
    isRecord(option) ? option.value ?? option.label : undefined));
  const selections: unknown[] = Array.isArray(answer) ? answer : [answer];
  const identities = new Set<string>();
  for (const selection of selections) {
    let identity: string;
    if (typeof selection === "string" && values.has(selection)) identity = `option:${selection}`;
    else if (isRecord(selection) && selection.kind === "customInput"
      && typeof selection.value === "string" && options.allowCustomInput !== false) {
      identity = `custom:${selection.value}`;
    } else return false;
    if (identities.has(identity)) return false;
    identities.add(identity);
  }
  return options.multiSelect !== true
    || ((typeof options.minSelections !== "number" || identities.size >= options.minSelections)
      && (typeof options.maxSelections !== "number" || identities.size <= options.maxSelections));
}

function isRuntimeMultiQuestionAnswer(options: unknown, answer: unknown): boolean {
  if (!isRecord(options) || !Array.isArray(options.questions) || !isRecord(answer)) return false;
  // A partial map is a valid answer: questions left out count as skipped, and
  // an empty map skips them all (docs/CLIENT_CONTRACT.md, ask_user_question).
  const questions = new Map<string, unknown>();
  for (const question of options.questions as unknown[]) {
    if (!isRecord(question) || typeof question.question !== "string") return false;
    questions.set(question.question, question);
  }
  return Object.entries(answer).every(([text, value]) =>
    questions.has(text) && isRuntimeQuestionAnswer(questions.get(text), value));
}
