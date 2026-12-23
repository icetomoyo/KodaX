import { isSideId } from '../side-chat.js';
import { CODER_DAEMON_SESSION_SURFACES } from './config-values.js';
import { createSessionArchivedError, sessionNotFoundError } from './errors.js';
import type { RuntimeAgentActorRegistry, RuntimeReadBudget, RuntimeSessionAdmission } from './internal-types.js';
import { RUNTIME_PREFLIGHT_READ_RETRY_DELAYS_MS, RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS } from './limits.js';
import type { RuntimeReadOptions, RuntimeRunStatus } from './types.js';
import { protectRuntimeWorkflowProject } from './workflow-service.js';
import type { KodaXSessionData } from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import type { SessionManager, SessionReadOptions } from '../headless.js';

async function loadRequiredSession(
  manager: SessionManager,
  sessionId: string,
  options?: SessionReadOptions,
): Promise<KodaXSessionData> {
  const budget = createRuntimeReadBudget(options);
  for (
    let attempt = 0;
    attempt <= RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS.length;
    attempt += 1
  ) {
    try {
      const data = await manager.storage.read(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
      if (!data) throw sessionNotFoundError(sessionId);
      return data;
    } catch (error: unknown) {
      if (
        !(error instanceof hostInfrastructure.SessionReadError)
        || error.code !== "data_changed"
      ) throw error;
      const delayMs = RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw error;
      await awaitRuntimeReadOperation(
        () => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
        budget,
      );
    }
  }
  throw new Error("unreachable Session load retry state");
}

async function loadRequiredSessionMetadata(
  manager: SessionManager,
  sessionId: string,
  options?: SessionReadOptions,
): Promise<{ readonly id: string; readonly runtimeInfo?: KodaXSessionData['runtimeInfo'] }> {
  const budget = createRuntimeReadBudget(options);
  for (
    let attempt = 0;
    attempt <= RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS.length;
    attempt += 1
  ) {
    try {
      const data = await manager.storage.readActorMetadata(
        sessionId,
        sessionReadOptionsFromBudget(budget),
      );
      if (!data) throw sessionNotFoundError(sessionId);
      return data;
    } catch (error: unknown) {
      if (
        !(error instanceof hostInfrastructure.SessionReadError)
        || error.code !== "data_changed"
      ) throw error;
      const delayMs = RUNTIME_SESSION_LOAD_RETRY_DELAYS_MS[attempt];
      if (delayMs === undefined) throw error;
      await awaitRuntimeReadOperation(
        () => new Promise<void>((resolve) => setTimeout(resolve, delayMs)),
        budget,
      );
    }
  }
  throw new Error("unreachable Session metadata load retry state");
}

/**
 * Preflight reads every Session, and another process may be writing one of
 * them. A strict read fails while that write is in flight, so wait for the
 * write to land instead of failing the whole preflight. Corrupt or
 * incompatible data still fails at once.
 */
export async function retryChangedPreflightRead<T>(
  read: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await read();
    } catch (error: unknown) {
      const delayMs = RUNTIME_PREFLIGHT_READ_RETRY_DELAYS_MS[attempt];
      if (
        !(error instanceof hostInfrastructure.SessionReadError)
        || error.code !== "data_changed"
        || delayMs === undefined
      ) throw error;
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      signal?.throwIfAborted();
    }
  }
}

export function createRuntimeReadBudget(
  options: RuntimeReadOptions | undefined,
): RuntimeReadBudget {
  if (
    options?.timeoutMs !== undefined
    && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)
  ) {
    throw new Error("Runtime read timeoutMs must be a positive finite number");
  }
  return {
    ...(options?.timeoutMs !== undefined
      ? { deadline: Date.now() + options.timeoutMs }
      : {}),
    ...(options?.signal !== undefined ? { signal: options.signal } : {}),
  };
}

export function sessionReadOptionsFromBudget(
  budget: RuntimeReadBudget,
): SessionReadOptions {
  if (budget.signal?.aborted) {
    throw new hostInfrastructure.SessionReadError(
      "read_cancelled",
      "Runtime history read cancelled",
    );
  }
  if (budget.deadline === undefined) {
    return budget.signal === undefined ? {} : { signal: budget.signal };
  }
  const timeoutMs = budget.deadline - Date.now();
  if (timeoutMs <= 0) {
    throw new hostInfrastructure.SessionReadError(
      "read_timeout",
      "Runtime history read timed out",
    );
  }
  return {
    timeoutMs,
    ...(budget.signal !== undefined ? { signal: budget.signal } : {}),
  };
}

export function awaitRuntimeReadOperation<T>(
  operation: () => Promise<T>,
  budget: RuntimeReadBudget,
): Promise<T> {
  const options = sessionReadOptionsFromBudget(budget);
  const pending = Promise.resolve().then(operation);
  if (options.timeoutMs === undefined && options.signal === undefined) {
    return pending;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const limits: Promise<T>[] = [];
  if (options.timeoutMs !== undefined) {
    limits.push(new Promise<T>((_resolve, reject) => {
      timer = setTimeout(() => reject(new hostInfrastructure.SessionReadError(
        "read_timeout",
        "Runtime history read timed out",
      )), options.timeoutMs);
      timer.unref?.();
    }));
  }
  if (options.signal !== undefined) {
    limits.push(new Promise<T>((_resolve, reject) => {
      onAbort = () => reject(new hostInfrastructure.SessionReadError(
        "read_cancelled",
        "Runtime history read cancelled",
      ));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    }));
  }
  return Promise.race([pending, ...limits]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) {
      options.signal?.removeEventListener("abort", onAbort);
    }
  });
}

export async function yieldToRuntimeReadBudget(
  budget: RuntimeReadBudget,
): Promise<void> {
  await awaitRuntimeReadOperation(
    () => new Promise<void>((resolve) => setImmediate(resolve)),
    budget,
  );
  sessionReadOptionsFromBudget(budget);
}

export async function fullSideLineage(manager: SessionManager, id: string, lineage: KodaXSessionData['lineage']) {
  if (!lineage?.entries.some(e => e.type === 'archive_marker')) return lineage;
  const snapshot = await manager.storage.readFullSnapshot(id);
  if (!snapshot?.lineage) throw new Error('Parent lineage could not be verified.');
  return snapshot.lineage;
}

export function createRuntimeSessionAdmission(
  profile: string,
  manager: SessionManager,
  enforced: boolean,
  admitsSide: (sessionId: string) => boolean,
): RuntimeSessionAdmission {
  const admitted = (
    surface: string | undefined,
    profileId: string | undefined,
  ): boolean => {
    if (!enforced) return true;
    return (
      surface === undefined ||
      surface.toLowerCase() === 'partner' ||
      CODER_DAEMON_SESSION_SURFACES.has(surface.toLowerCase())
    );
  };
  const reject = (sessionId: string): never => {
    throw Object.assign(
      new Error(
        `Session is not admitted by shared Runtime profile ${profile}: ${sessionId}`,
      ),
      { code: "session_not_admitted" as const },
    );
  };
  const loadAdmitted = async (
    sessionId: string,
    options?: RuntimeReadOptions,
    executable = false,
  ): Promise<KodaXSessionData> => {
    if (!admitsSide(sessionId)) reject(sessionId);
    const data = executable
      ? await manager.loadSession(sessionId)
      : await loadRequiredSession(manager, sessionId, options);
    if (data === null) {
      throw sessionNotFoundError(sessionId);
    }
    if (!admitted(data.runtimeInfo?.surface, data.runtimeInfo?.profileId)) {
      reject(sessionId);
    }
    return data;
  };
  return {
    assertCreate(input) {
      if (input.sessionId && isSideId(input.sessionId)) reject(input.sessionId);
      if (!admitted(input.surface, input.profileId))
        reject(input.sessionId ?? "<new>");
    },
    assertFilter(filter) {
      if (
        filter?.surface !== undefined &&
        !admitted(filter.surface, undefined)
      ) {
        reject("<list>");
      }
    },
    admitsData(data) {
      return admitted(data.runtimeInfo?.surface, data.runtimeInfo?.profileId);
    },
    admitsSummary(summary) {
      return admitted(
        summary.runtimeInfo?.surface,
        summary.runtimeInfo?.profileId,
      );
    },
    assertCachedIdentity(sessionId, identity) {
      if (!admitsSide(sessionId)) reject(sessionId);
      if (!admitted(identity.surface, identity.profileId)) reject(sessionId);
    },
    async admitsSession(sessionId) {
      if (!admitsSide(sessionId)) return false;
      if (!enforced) return true;
      // Admission depends on canonical identity metadata, not transcript bytes.
      // A historical body's read failure must not block global Run inspection.
      const data = await manager.storage.readActorMetadata(sessionId);
      return (
        data !== undefined &&
        admitted(data.runtimeInfo?.surface, data.runtimeInfo?.profileId)
      );
    },
    async assertRunAccess(sessionId) {
      if (!admitsSide(sessionId)) reject(sessionId);
      if (!enforced) return;
      await loadAdmitted(sessionId);
    },
    async loadMetadataRequired(sessionId, options) {
      if (!admitsSide(sessionId)) reject(sessionId);
      const data = await loadRequiredSessionMetadata(manager, sessionId, options);
      if (!admitted(data.runtimeInfo?.surface, data.runtimeInfo?.profileId)) {
        reject(sessionId);
      }
      return data;
    },
    async loadRequired(sessionId, options) {
      return loadAdmitted(sessionId, options);
    },
    async captureRequired(sessionId, options) {
      if (!admitsSide(sessionId)) reject(sessionId);
      const capture = await manager.readSessionCapture(sessionId, options);
      if (capture === null) {
        throw sessionNotFoundError(sessionId);
      }
      if (!admitted(
        capture.data.runtimeInfo?.surface,
        capture.data.runtimeInfo?.profileId,
      )) {
        reject(sessionId);
      }
      return capture;
    },
    async loadExecutable(sessionId) {
      const data = await loadAdmitted(sessionId, undefined, true);
      if (await manager.storage.isArchived(sessionId)) {
        throw createSessionArchivedError(sessionId);
      }
      for (const root of new Set([data.gitRoot, data.runtimeInfo?.canonicalRepoRoot,
        data.runtimeInfo?.workspaceRoot, data.runtimeInfo?.executionCwd])) await protectRuntimeWorkflowProject(root);
      return data;
    },
  };
}

export async function filterAdmittedRunStatuses(
  statuses: readonly RuntimeRunStatus[],
  admission: RuntimeSessionAdmission,
  actors: RuntimeAgentActorRegistry,
): Promise<readonly RuntimeRunStatus[]> {
  const admittedBySession = new Map<string, boolean>();
  const result: RuntimeRunStatus[] = [];
  for (const status of statuses) {
    let admitted = admittedBySession.get(status.sessionId);
    if (admitted === undefined) {
      // As in Actor preflight, a claimed live controller already passed Session
      // admission. Its fence survives Run completion and trailing persistence.
      // Unclaimed Sessions still require strict canonical metadata admission.
      admitted = (!isSideId(status.sessionId) && actors.ownsAdmittedSession(status.sessionId))
        || await admission.admitsSession(status.sessionId);
      admittedBySession.set(status.sessionId, admitted);
    }
    if (admitted) result.push(status);
  }
  return result;
}
