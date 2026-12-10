import {
  createRuntimePermissionMatcher,
  hasDynamicExpansionForPermissionShell,
  type RuntimeExactCommandPermissionMatcher,
  runtimePermissionHostPlatform,
  type RuntimePermissionMatcher,
  runtimePermissionMatcherMatches,
} from '../runtime-permission-scope.js';
import { createRuntimeInvalidInputError, createRuntimeStaleRevisionError } from './errors.js';
import { assertRuntimePermissionExpiresAt, resolvePermissionTimeoutMs, runtimeDeadlineReached } from './interaction-timeouts.js';
import type {
  PendingPermission,
  RuntimeEventBus,
  RuntimePermissionGrantCandidate,
  RuntimePermissionGrantContext,
  RuntimePersistence,
} from './internal-types.js';
import { assertRuntimeTimeout } from './limits.js';
import { runtimePermissionTimeoutDecision } from './permission-gate.js';
import {
  normalizePermissionInputPreview,
  PERMISSION_PREVIEW_SCAN_MAX_LENGTH,
  previewInput,
  redactPermissionPreviewString,
} from './permission-preview.js';
import type {
  RuntimePermissionDecision,
  RuntimePermissionFilter,
  RuntimePermissionGrant,
  RuntimePermissionGrantChangedEventPayload,
  RuntimePermissionRequest,
  RuntimePermissionRequestInput,
  RuntimePermissionScope,
  RuntimePermissionService,
  RuntimeVersionedValue,
} from './types.js';
import { bashSignalCollector, checkAbsoluteDeny } from '@kodax-ai/coding';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function createRuntimePermissionRegistry(
  bus: RuntimeEventBus,
  defaultTimeoutMs: number,
  persistence: RuntimePersistence,
) {
  const pending = new Map<string, PendingPermission>();
  const sessionGrants = new Map<string, RuntimePermissionGrant>();
  let grantRevision = 0;

  const settlePending = (
    item: PendingPermission,
    decision: RuntimePermissionDecision,
  ): void => {
    pending.delete(item.request.id);
    if (item.timer) clearTimeout(item.timer);
    for (const resolve of item.waiters) resolve(decision);
    bus.emit(
      "permission.resolved",
      { requestId: item.request.id, decision },
      {
        sessionId: item.request.sessionId,
        runId: item.request.runId,
        ...(item.request.turnId !== undefined
          ? { turnId: item.request.turnId }
          : {}),
      },
    );
  };

  const trackAndWait = (
    request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
    timeoutMs = defaultTimeoutMs,
    grantContext?: RuntimePermissionGrantContext,
  ): {
    readonly request: RuntimePermissionRequest;
    readonly response: Promise<RuntimePermissionDecision>;
  } => {
    let resolveResponse: (
      decision: RuntimePermissionDecision,
    ) => void = () => {};
    const response = new Promise<RuntimePermissionDecision>((resolve) => {
      resolveResponse = resolve;
    });
    const created = createPendingPermission(
      request,
      [resolveResponse],
      resolvePermissionTimeoutMs(request.expiresAt, timeoutMs),
      grantContext,
    );
    return { request: created, response };
  };

  const resolvePending = (
    requestId: string,
    decision: RuntimePermissionDecision,
    expectedRunId?: string,
  ): boolean => {
    const item = pending.get(requestId);
    if (!item) return false;
    if (expectedRunId !== undefined && item.request.runId !== expectedRunId)
      return false;
    if (runtimeDeadlineReached(item.request.expiresAt)) {
      settlePending(item, runtimePermissionTimeoutDecision());
      return false;
    }
    if (decision.type === "allow_session" || decision.type === "allow_always") {
      const candidate = resolveRuntimePermissionGrantCandidate(item, decision);
      saveRuntimePermissionCandidate(candidate, item.request);
    }
    settlePending(item, decision);
    return true;
  };

  const resolveMatching = (
    predicate: (request: RuntimePermissionRequest) => boolean,
    decision: RuntimePermissionDecision,
  ): void => {
    const ids = [...pending.values()]
      .filter((item) => predicate(item.request))
      .map((item) => item.request.id);
    for (const id of ids) {
      resolvePending(id, decision);
    }
  };

  const service: RuntimePermissionService = {
    request(input) {
      return requestPermission(input);
    },

    async listPending(filter) {
      return [...pending.values()]
        .map((item) => item.request)
        .filter((request) => persistence.sideChats.admits(request.sessionId) && permissionMatchesFilter(request, filter));
    },

    async respond(requestId, decision, options) {
      const item = pending.get(requestId);
      if (!item || !persistence.sideChats.admits(item.request.sessionId)) return false;
      return resolvePending(requestId, decision, options?.runId);
    },
    async listGrants() {
      const persistent = loadPersistentPermissionGrants();
      return {
        revision: grantRevision,
        value: [...persistent.value, ...sessionGrants.values()].filter(grant =>
          !grant.scope.sessionId || persistence.sideChats.admits(grant.scope.sessionId)),
      };
    },
    async revokeGrant(grantId, expectedRevision) {
      const persistent = loadPersistentPermissionGrants();
      const sessionGrant = sessionGrants.get(grantId);
      const target = sessionGrant ?? persistent.value.find(grant => grant.id === grantId);
      // A grant already gone, as when this is sent again after it applied, is answered rather than refused.
      if (target === undefined) return false;
      if (expectedRevision !== undefined && grantRevision !== expectedRevision) {
        throw createRuntimeStaleRevisionError(
          `Permission grant revision ${expectedRevision} is stale; current revision is ${grantRevision}`,
          grantRevision,
        );
      }
      if (target?.scope.sessionId && !persistence.sideChats.admits(target.scope.sessionId)) return false;
      if (sessionGrant !== undefined) {
        sessionGrants.delete(grantId);
        grantRevision += 1;
        persistence.savePermissionGrants({
          revision: grantRevision,
          value: persistent.value,
        });
        emitPermissionGrantChanged("revoked", sessionGrant, grantRevision);
        return true;
      }
      const revoked = persistent.value.find((grant) => grant.id === grantId);
      const next = persistent.value.filter((grant) => grant.id !== grantId);
      if (next.length === persistent.value.length) return false;
      grantRevision += 1;
      persistence.savePermissionGrants({
        revision: grantRevision,
        value: next,
      });
      if (revoked !== undefined) {
        emitPermissionGrantChanged("revoked", revoked, grantRevision);
      }
      return true;
    },
  };

  function requestPermission(
    input: RuntimePermissionRequestInput,
    ownerContext?: RuntimePermissionGrantContext,
  ): Promise<RuntimePermissionDecision> {
    assertRuntimeTimeout(
      "permission request timeoutMs",
      input.timeoutMs,
      0,
    );
    const grantContext =
      ownerContext ??
      (input.toolInput !== undefined
        ? { toolInput: input.toolInput }
        : undefined);
    const grant = findPermissionGrant(
      input.sessionId,
      input.toolName,
      grantContext?.toolInput,
      input.executionCwd,
      grantContext?.shell,
      grantContext?.shellContractFingerprint,
    );
    if (grant !== undefined) {
      return grant.persistence === "session"
        ? Promise.resolve({ type: "allow_session", suggestionId: grant.id })
        : Promise.resolve({ type: "allow_always", suggestionId: grant.id });
    }
    const { toolInput: _toolInput, ...requestInput } = input;
    const trustedInputPreview =
      grantContext === undefined
        ? requestInput.inputPreview
        : previewInput(grantContext.toolInput);
    const request: Omit<RuntimePermissionRequest, "id" | "createdAt"> = {
      sessionId: requestInput.sessionId,
      runId: requestInput.runId,
      ...(requestInput.turnId !== undefined
        ? { turnId: requestInput.turnId }
        : {}),
      ...(requestInput.toolCallId !== undefined
        ? { toolCallId: requestInput.toolCallId }
        : {}),
      toolName: requestInput.toolName,
      ...(requestInput.reason !== undefined
        ? { reason: requestInput.reason }
        : {}),
      ...(requestInput.extensionAsks !== undefined ? { extensionAsks: requestInput.extensionAsks } : {}),
      ...(requestInput.risk !== undefined ? { risk: requestInput.risk } : {}),
      ...(trustedInputPreview !== undefined
        ? { inputPreview: trustedInputPreview }
        : {}),
      ...(requestInput.plan !== undefined ? { plan: requestInput.plan } : {}),
      ...(requestInput.executionCwd !== undefined
        ? { executionCwd: requestInput.executionCwd }
        : {}),
      ...(requestInput.autoModeDiagnostics !== undefined
        ? { autoModeDiagnostics: requestInput.autoModeDiagnostics }
        : {}),
      ...(requestInput.expiresAt !== undefined
        ? { expiresAt: requestInput.expiresAt }
        : {}),
    };
    const coalesced =
      grantContext === undefined
        ? undefined
        : joinMatchingPendingPermission(request, grantContext);
    if (coalesced !== undefined) return coalesced;
    const pendingPermission = trackAndWait(
      request,
      requestInput.timeoutMs ?? defaultTimeoutMs,
      grantContext,
    );
    return pendingPermission.response;
  }

  function loadPersistentPermissionGrants(): RuntimeVersionedValue<
    readonly RuntimePermissionGrant[]
  > {
    const current = persistence.loadPermissionGrants();
    grantRevision = Math.max(grantRevision, current.revision);
    return current;
  }

  function findPermissionGrant(
    sessionId: string,
    toolName: string,
    toolInput?: Readonly<Record<string, unknown>>,
    executionCwd?: string,
    shell?: RuntimeExactCommandPermissionMatcher["shell"],
    shellContractFingerprint?: string,
  ): RuntimePermissionGrant | undefined {
    const persistent = loadPersistentPermissionGrants().value;
    return [...sessionGrants.values(), ...persistent].find((grant) => {
      if (
        grant.scope.sessionId !== undefined &&
        grant.scope.sessionId !== sessionId
      )
        return false;
      if (
        grant.scope.toolName !== undefined &&
        grant.scope.toolName !== toolName
      )
        return false;
      // Legacy coarse grants remain visible and revocable, but cannot authorize
      // a concrete call without a Runtime-issued matcher.
      if (grant.scope.matcher === undefined) return false;
      if (toolInput === undefined) return false;
      if (
        grant.persistence !== "session" &&
        grant.scope.matcher.kind === "exact-command" &&
        typeof toolInput.command === "string" &&
        hasDynamicExpansionForPermissionShell(
          toolInput.command,
          shell ??
            (runtimePermissionHostPlatform() === "win32" ? "cmd" : "posix"),
        )
      )
        return false;
      return runtimePermissionMatcherMatches(grant.scope.matcher, {
        toolName,
        toolInput,
        executionCwd: executionCwd ?? process.cwd(),
        ...(shell !== undefined ? { shell } : {}),
        ...(shellContractFingerprint !== undefined
          ? { shellContractFingerprint }
          : {}),
      });
    });
  }

  function joinMatchingPendingPermission(
    request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
    context: RuntimePermissionGrantContext,
  ): Promise<RuntimePermissionDecision> | undefined {
    const candidates = createRuntimePermissionGrantCandidates(request, context);
    if (candidates.length === 0) return undefined;
    const match = [...pending.values()].find(
      (item) =>
        item.request.sessionId === request.sessionId &&
        item.request.runId === request.runId &&
        item.grantCandidates.length === candidates.length &&
        candidates.every((candidate) =>
          item.grantCandidates.some(
            (existing) =>
              existing.persistence === candidate.persistence &&
              permissionScopesEqual(existing.scope, candidate.scope),
          ),
        ),
    );
    if (!match) return undefined;
    return new Promise<RuntimePermissionDecision>((resolve) => {
      match.waiters.push(resolve);
    });
  }

  function resolveRuntimePermissionGrantCandidate(
    item: PendingPermission,
    decision: Extract<
      RuntimePermissionDecision,
      { readonly type: "allow_session" | "allow_always" }
    >,
  ): RuntimePermissionGrantCandidate {
    const expectedKind =
      decision.type === "allow_session" ? "session" : "persistent";
    const candidate =
      "suggestionId" in decision
        ? item.grantCandidates.find(
            (entry) =>
              entry.suggestion.id === decision.suggestionId &&
              entry.persistence === expectedKind,
          )
        : resolveLegacyRuntimePermissionGrantCandidate(
            item,
            decision.scope,
            expectedKind,
          );
    if (!candidate) {
      throw createRuntimeInvalidInputError(
        "Permission decision does not select a Runtime-issued grant suggestion.",
      );
    }
    return candidate;
  }

  function saveRuntimePermissionCandidate(
    candidate: RuntimePermissionGrantCandidate,
    request: RuntimePermissionRequest,
  ): void {
    const grant: RuntimePermissionGrant = {
      id: `grant_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      scope: candidate.scope,
      createdAt: new Date().toISOString(),
      persistence: candidate.persistence,
      label: candidate.suggestion.label,
      sourcePermissionId: request.id,
    };
    if (candidate.persistence === "session") {
      if (
        [...sessionGrants.values()].some((item) =>
          permissionScopesEqual(item.scope, grant.scope),
        )
      )
        return;
      const persistent = loadPersistentPermissionGrants();
      grantRevision += 1;
      sessionGrants.set(grant.id, grant);
      persistence.savePermissionGrants({
        revision: grantRevision,
        value: persistent.value,
      });
      emitPermissionGrantChanged("created", grant, grantRevision, request);
      return;
    }
    const current = loadPersistentPermissionGrants();
    if (
      current.value.some((item) =>
        permissionScopesEqual(item.scope, grant.scope),
      )
    )
      return;
    grantRevision += 1;
    persistence.savePermissionGrants({
      revision: grantRevision,
      value: [...current.value, grant],
    });
    emitPermissionGrantChanged("created", grant, grantRevision, request);
  }

  function emitPermissionGrantChanged(
    action: RuntimePermissionGrantChangedEventPayload["action"],
    grant: RuntimePermissionGrant,
    revision: number,
    request?: RuntimePermissionRequest,
  ): void {
    bus.emit(
      "permission.grant.changed",
      { action, grant, revision },
      {
        sessionId: request?.sessionId ?? grant.scope.sessionId ?? "runtime",
        runId: request?.runId ?? "permission-grants",
        ...(request?.turnId !== undefined ? { turnId: request.turnId } : {}),
      },
    );
  }

  return {
    service,
    requestOwned(
      input: RuntimePermissionRequestInput,
      context: RuntimePermissionGrantContext,
    ): Promise<RuntimePermissionDecision> {
      return requestPermission(input, context);
    },
    track(
      request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
    ): RuntimePermissionRequest {
      const created = createPendingPermission(
        request,
        [],
        resolvePermissionTimeoutMs(request.expiresAt, defaultTimeoutMs),
      );
      return created;
    },
    trackAndWait(
      request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
      timeoutMs = defaultTimeoutMs,
      grantContext?: RuntimePermissionGrantContext,
    ) {
      return trackAndWait(request, timeoutMs, grantContext);
    },
    resolve(requestId: string, decision: RuntimePermissionDecision): void {
      resolvePending(requestId, decision);
    },
    isGranted(
      sessionId: string,
      toolName: string,
      toolInput?: Readonly<Record<string, unknown>>,
      executionCwd?: string,
      shell?: RuntimeExactCommandPermissionMatcher["shell"],
      shellContractFingerprint?: string,
    ): boolean {
      return (
        findPermissionGrant(
          sessionId,
          toolName,
          toolInput,
          executionCwd,
          shell,
          shellContractFingerprint,
        ) !== undefined
      );
    },
    rejectForRun(runId: string, reason: string): void {
      resolveMatching((request) => request.runId === runId, {
        type: "reject",
        reason,
      });
    },
    rejectAll(reason: string): void {
      resolveMatching(() => true, { type: "reject", reason });
    },
    releaseSession(sessionId: string): void {
      const persistent = loadPersistentPermissionGrants();
      const removed = [...sessionGrants.values()].filter(
        (grant) => grant.scope.sessionId === sessionId,
      );
      if (removed.length === 0) return;
      for (const grant of removed) sessionGrants.delete(grant.id);
      grantRevision += 1;
      persistence.savePermissionGrants({
        revision: grantRevision,
        value: persistent.value,
      });
      for (const grant of removed) {
        emitPermissionGrantChanged("expired", grant, grantRevision);
      }
    },
    releaseAllSessionGrants(): void {
      if (sessionGrants.size === 0) return;
      const persistent = loadPersistentPermissionGrants();
      const removed = [...sessionGrants.values()];
      sessionGrants.clear();
      grantRevision += 1;
      persistence.savePermissionGrants({
        revision: grantRevision,
        value: persistent.value,
      });
      for (const grant of removed) {
        emitPermissionGrantChanged("expired", grant, grantRevision);
      }
    },
  };

  function createPendingPermission(
    request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
    waiters: Array<(decision: RuntimePermissionDecision) => void>,
    timeoutMs = defaultTimeoutMs,
    grantContext?: RuntimePermissionGrantContext,
  ): RuntimePermissionRequest {
    assertRuntimeTimeout("permission request timeoutMs", timeoutMs, 0);
    assertRuntimePermissionExpiresAt(request.expiresAt);
    const inputPreview =
      request.inputPreview === undefined
        ? undefined
        : normalizePermissionInputPreview(request.inputPreview);
    const grantCandidates =
      grantContext === undefined
        ? []
        : createRuntimePermissionGrantCandidates(request, grantContext);
    const createdAt = new Date();
    const created: RuntimePermissionRequest = {
      ...request,
      ...(inputPreview !== undefined ? { inputPreview } : {}),
      executionCwd: path.resolve(request.executionCwd ?? process.cwd()),
      id: `perm_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      createdAt: createdAt.toISOString(),
      ...(request.expiresAt === undefined && timeoutMs > 0
        ? { expiresAt: new Date(createdAt.getTime() + timeoutMs).toISOString() }
        : {}),
      ...(grantCandidates.length > 0
        ? {
            grantSuggestions: grantCandidates.map(
              (candidate) => candidate.suggestion,
            ),
          }
        : {}),
    };
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            const item = pending.get(created.id);
            if (!item) return;
            settlePending(item, runtimePermissionTimeoutDecision());
          }, timeoutMs)
        : undefined;
    timer?.unref?.();
    pending.set(created.id, {
      request: created,
      waiters,
      grantCandidates,
      ...(timer !== undefined ? { timer } : {}),
    });
    bus.emit("permission.requested", created, {
      sessionId: created.sessionId,
      runId: created.runId,
      ...(created.turnId !== undefined ? { turnId: created.turnId } : {}),
    });
    return created;
  }
}

function resolveLegacyRuntimePermissionGrantCandidate(
  item: PendingPermission,
  requestedScope: RuntimePermissionScope,
  persistence: "session" | "persistent",
): RuntimePermissionGrantCandidate | undefined {
  if (
    requestedScope.toolName !== undefined &&
    requestedScope.toolName !== item.request.toolName
  )
    return undefined;
  if (
    requestedScope.sessionId !== undefined &&
    requestedScope.sessionId !== item.request.sessionId
  )
    return undefined;
  const candidate = item.grantCandidates.find((candidate) => {
    if (candidate.persistence !== persistence) return false;
    if (requestedScope.matcher !== undefined) {
      return (
        candidate.scope.matcher?.kind === requestedScope.matcher.kind &&
        candidate.scope.matcher.fingerprint ===
          requestedScope.matcher.fingerprint
      );
    }
    // Compatibility callers can identify only the legacy tool/session
    // projection. The Runtime persists the already-issued concrete candidate,
    // never the broader caller-supplied projection.
    return true;
  });
  if (!candidate || requestedScope.sessionId === undefined) return candidate;
  return {
    ...candidate,
    scope: { ...candidate.scope, sessionId: requestedScope.sessionId },
  };
}

function createRuntimePermissionGrantCandidates(
  request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
  context: RuntimePermissionGrantContext,
): readonly RuntimePermissionGrantCandidate[] {
  const executionCwd = path.resolve(request.executionCwd ?? process.cwd());
  const matcher = createRuntimePermissionMatcher({
    toolName: request.toolName,
    toolInput: context.toolInput,
    executionCwd,
    ...(context.shell !== undefined ? { shell: context.shell } : {}),
    ...(context.shellContractFingerprint !== undefined
      ? { shellContractFingerprint: context.shellContractFingerprint }
      : {}),
  });
  if (
    matcher.kind === "exact-command" &&
    (typeof context.toolInput.command !== "string" ||
      context.toolInput.command.trim().length === 0)
  )
    return [];
  const label = runtimePermissionGrantLabel(matcher, context.toolInput);
  const candidates: RuntimePermissionGrantCandidate[] = [
    {
      suggestion: {
        id: `scope_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        kind: "session",
        label: runtimePermissionGrantSuggestionLabel(
          matcher,
          label,
          request.toolName,
          "session",
        ),
      },
      scope: {
        toolName: request.toolName,
        sessionId: request.sessionId,
        matcher,
      },
      persistence: "session",
    },
  ];
  if (
    matcher.kind !== "exact-call" &&
    isPersistentRuntimePermissionSafe(request, context, executionCwd)
  ) {
    candidates.push({
      suggestion: {
        id: `scope_${randomUUID().replace(/-/g, "").slice(0, 16)}`,
        kind: "persistent",
        label: runtimePermissionGrantSuggestionLabel(
          matcher,
          label,
          request.toolName,
          "persistent",
        ),
      },
      scope: { toolName: request.toolName, matcher },
      persistence: "persistent",
    });
  }
  return candidates;
}

function isPersistentRuntimePermissionSafe(
  request: Omit<RuntimePermissionRequest, "id" | "createdAt">,
  context: RuntimePermissionGrantContext,
  executionCwd: string,
): boolean {
  if (request.risk === "high") return false;
  const call = {
    id: request.toolCallId ?? "permission-scope",
    name: request.toolName,
    input: context.toolInput,
  };
  const projectRoot = path.resolve(context.projectRoot ?? executionCwd);
  if (checkAbsoluteDeny(call, projectRoot, executionCwd).denied) return false;
  const signals = [
    ...(context.signals ?? []),
    ...bashSignalCollector.collect(call, projectRoot, executionCwd),
  ];
  if (signals.some((signal) => signal.kind === "dangerous_pattern"))
    return false;
  if (request.toolName === "bash") {
    const command =
      typeof context.toolInput.command === "string"
        ? context.toolInput.command
        : "";
    if (
      hasDynamicExpansionForPermissionShell(
        command,
        context.shell ??
          (runtimePermissionHostPlatform() === "win32" ? "cmd" : "posix"),
      )
    )
      return false;
  }
  return true;
}

function runtimePermissionGrantLabel(
  matcher: RuntimePermissionMatcher,
  toolInput: Readonly<Record<string, unknown>>,
): string {
  const raw =
    matcher.kind === "exact-command"
      ? typeof toolInput.command === "string"
        ? toolInput.command
        : matcher.toolName
      : matcher.kind === "exact-path"
        ? matcher.path
        : matcher.toolName;
  const normalized = redactPermissionPreviewString(
    raw.slice(0, PERMISSION_PREVIEW_SCAN_MAX_LENGTH),
  )
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length <= 120
    ? normalized
    : `${normalized.slice(0, 117)}...`;
}

function runtimePermissionGrantSuggestionLabel(
  matcher: RuntimePermissionMatcher,
  label: string,
  toolName: string,
  persistence: "session" | "persistent",
): string {
  if (matcher.kind === "exact-command") {
    return persistence === "session"
      ? `Allow this exact command for this Runtime session: ${label}`
      : `Always allow this exact command: ${label}`;
  }
  if (matcher.kind === "exact-path") {
    return persistence === "session"
      ? `Allow ${toolName} on this path for this Runtime session: ${label}`
      : `Always allow ${toolName} on this path: ${label}`;
  }
  return `Allow this exact ${toolName} call for this Runtime session`;
}

function permissionScopesEqual(
  left: RuntimePermissionScope,
  right: RuntimePermissionScope,
): boolean {
  return (
    left.toolName === right.toolName &&
    left.sessionId === right.sessionId &&
    left.matcher?.kind === right.matcher?.kind &&
    left.matcher?.fingerprint === right.matcher?.fingerprint
  );
}

function permissionMatchesFilter(
  request: RuntimePermissionRequest,
  filter: RuntimePermissionFilter | undefined,
): boolean {
  if (!filter) return true;
  if (filter.sessionId !== undefined && request.sessionId !== filter.sessionId)
    return false;
  if (filter.runId !== undefined && request.runId !== filter.runId)
    return false;
  if (filter.toolName !== undefined && request.toolName !== filter.toolName)
    return false;
  return true;
}
