import { resolvePermissionTimeoutMs, runtimeDeadlineReached } from './interaction-timeouts.js';
import type {
  RuntimePermissionPromptGateOutcome,
  RuntimePermissionPromptObserver,
  RuntimePermissionPromptOutcome,
} from './internal-types.js';
import type {
  KodaXRuntime,
  RuntimePermissionDecision,
  RuntimePermissionPrompt,
  RuntimePermissionPromptResolution,
  RuntimePermissionRequest,
} from './types.js';
import { isRecord } from './validation.js';

export function runtimePermissionTimeoutDecision(): RuntimePermissionDecision {
  return {
    type: "reject",
    reason:
      "permission request timed out; choose a safer approach that does not require this approval",
    cause: "approval_timeout",
  };
}

/**
 * Run one host approval surface without making its Promise part of the Runtime
 * lifecycle. The Runtime remains authoritative: a timeout, abort, or competing
 * client resolution aborts the host prompt and wins over any late answer.
 */
export async function handleRuntimePermissionRequest(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
  prompt: RuntimePermissionPrompt,
): Promise<RuntimePermissionPromptResolution> {
  const controller = new AbortController();
  const timeoutDecision = runtimePermissionTimeoutDecision();
  const observer = createRuntimePermissionPromptObserver(
    runtime,
    request,
    timeoutDecision,
  );
  try {
    const outcome = await waitForRuntimePermissionPromptOutcome(
      runtime,
      request,
      prompt,
      controller.signal,
      observer.ready,
      observer.outcome,
      timeoutDecision,
    );
    return await commitRuntimePermissionPromptOutcome(
      runtime,
      request,
      outcome,
      timeoutDecision,
      controller,
      observer.observedDecision,
    );
  } finally {
    observer.close();
  }
}

async function runtimePermissionPromptGate(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
  runtimeOutcome: Promise<RuntimePermissionPromptOutcome>,
): Promise<RuntimePermissionPromptGateOutcome> {
  if (typeof runtime.permissions.listPending !== "function") {
    return { source: "pending" };
  }
  const pendingCheck = Promise.resolve()
    .then(() => runtime.permissions.listPending({ runId: request.runId }))
    .then(
      (pending): RuntimePermissionPromptGateOutcome => pending.some(
        (item) => item.id === request.id,
      )
        ? { source: "pending" }
        : { source: "runtime" },
      (error: unknown): RuntimePermissionPromptGateOutcome => ({
        source: "prompt",
        decision: {
          type: "reject",
          reason: `Unable to verify the pending approval safely: ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
      }),
    );
  return Promise.race([pendingCheck, runtimeOutcome]);
}

function createRuntimePermissionPromptObserver(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
  timeoutDecision: RuntimePermissionDecision,
): RuntimePermissionPromptObserver {
  let resolveRuntime: (outcome: RuntimePermissionPromptOutcome) => void = () => undefined;
  let observedDecision: RuntimePermissionDecision | undefined;
  const outcome = new Promise<RuntimePermissionPromptOutcome>((resolve) => {
    resolveRuntime = resolve;
  });
  const subscription = runtime.events.subscribe(
    { sessionId: request.sessionId, runId: request.runId, type: "permission.resolved" },
    (event) => {
      const payload = isRecord(event.payload) ? event.payload : undefined;
      if (payload?.requestId !== request.id) return;
      observedDecision = runtimePermissionDecisionFromPayload(payload.decision);
      resolveRuntime({ source: "runtime", decision: observedDecision });
    },
  );
  const expiresAtMs = request.expiresAt === undefined
    ? undefined
    : Date.parse(request.expiresAt);
  const timeout = expiresAtMs !== undefined && Number.isFinite(expiresAtMs)
    ? setTimeout(
        () => resolveRuntime({ source: "deadline", decision: timeoutDecision }),
        resolvePermissionTimeoutMs(request.expiresAt, 1),
      )
    : undefined;
  timeout?.unref?.();
  return {
    ...(subscription.ready !== undefined ? { ready: subscription.ready } : {}),
    outcome,
    observedDecision: () => observedDecision,
    close: () => {
      if (timeout !== undefined) clearTimeout(timeout);
      subscription.close();
    },
  };
}

function runRuntimePermissionPrompt(
  request: RuntimePermissionRequest,
  prompt: RuntimePermissionPrompt,
  signal: AbortSignal,
): Promise<RuntimePermissionPromptOutcome> {
  return Promise.resolve()
    .then(() => prompt(request, { signal }))
    .then(
      (decision): RuntimePermissionPromptOutcome => ({ source: "prompt", decision }),
      (error: unknown): RuntimePermissionPromptOutcome => ({
        source: "prompt",
        decision: {
          type: "reject",
          reason: error instanceof Error ? error.message : String(error),
        },
      }),
    );
}

async function waitForRuntimePermissionPromptOutcome(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
  prompt: RuntimePermissionPrompt,
  signal: AbortSignal,
  subscriptionReady: Promise<void> | undefined,
  runtimeOutcome: Promise<RuntimePermissionPromptOutcome>,
  timeoutDecision: RuntimePermissionDecision,
): Promise<RuntimePermissionPromptOutcome> {
  const readiness = await Promise.race([
    Promise.resolve(subscriptionReady).then(
      () => ({ source: "ready" as const }),
      (error: unknown): RuntimePermissionPromptOutcome => ({
        source: "prompt",
        decision: {
          type: "reject",
          reason: error instanceof Error ? error.message : String(error),
        },
      }),
    ),
    runtimeOutcome,
  ]);
  if (readiness.source !== "ready") return readiness;
  if (runtimeDeadlineReached(request.expiresAt)) {
    return { source: "deadline", decision: timeoutDecision };
  }
  const gate = await runtimePermissionPromptGate(runtime, request, runtimeOutcome);
  if (gate.source !== "pending") return gate;
  if (runtimeDeadlineReached(request.expiresAt)) {
    return { source: "deadline", decision: timeoutDecision };
  }
  return Promise.race([
    runRuntimePermissionPrompt(request, prompt, signal),
    runtimeOutcome,
  ]);
}

async function commitRuntimePermissionPromptOutcome(
  runtime: KodaXRuntime,
  request: RuntimePermissionRequest,
  outcome: RuntimePermissionPromptOutcome,
  timeoutDecision: RuntimePermissionDecision,
  controller: AbortController,
  observedDecision: () => RuntimePermissionDecision | undefined,
): Promise<RuntimePermissionPromptResolution> {
  if (outcome.source === "runtime") {
    controller.abort();
    return {
      requestId: request.id,
      status: "already_resolved",
      ...(outcome.decision !== undefined ? { decision: outcome.decision } : {}),
    };
  }
  const expired = runtimeDeadlineReached(request.expiresAt);
  const decision = expired ? timeoutDecision : outcome.decision;
  if (outcome.source === "deadline" || expired) controller.abort();
  const accepted = await runtime.permissions.respond(
    request.id,
    decision,
    { runId: request.runId },
  );
  if (accepted) return { requestId: request.id, status: "responded", decision };
  controller.abort();
  const authoritative = observedDecision();
  return {
    requestId: request.id,
    status: "already_resolved",
    ...(authoritative !== undefined ? { decision: authoritative } : {}),
  };
}

function runtimePermissionDecisionFromPayload(
  value: unknown,
): RuntimePermissionDecision | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  if (
    value.type !== "allow_once" &&
    value.type !== "allow_session" &&
    value.type !== "allow_always" &&
    value.type !== "reject"
  ) return undefined;
  return value as RuntimePermissionDecision;
}
