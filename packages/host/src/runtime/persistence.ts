import { parseExecutionBindingSnapshot } from '../execution-binding-snapshot.js';
import { RUNTIME_HOST_SLOT } from '../runtime-daemon/state.js';
import { parseGenerationCheckpoint } from '../runtime-generation-recovery.js';
import { isStoredSubmitInput, SessionInputQueue } from '../session-input-queue.js';
import { parseSessionSchedules, type SessionSchedule } from '../session-schedules.js';
import { parseSessionWakeState, type SessionWakeState } from '../session-wake.js';
import { SideChats } from '../side-chat.js';
import { createRuntimeConflictError, normalizeError, RuntimeStatusLockTimeoutError } from './errors.js';
import { renameRuntimeAtomicSync } from './atomic-writes.js';
import { withRuntimeStatusFileLock, withRuntimeStatusFileLockAsync, writeRuntimeJsonAtomic, writeRuntimeJsonAtomicAsync } from './file-locks.js';
import type { RuntimeGenerationRecovery, RuntimePersistence } from './internal-types.js';
import { resolveRuntimeConfigHome, resolveRuntimeStateHome } from './paths.js';
import { parseRuntimePermissionGrant } from './permission-grants.js';
import { parsePersistedRuntimeRunStatus, readPersistedRuntimeRunStatus } from './persisted-run-status.js';
import { runtimeCancellationFailureDetail } from './run-failure.js';
import { hasPersistedBlockingShellCleanups, isActiveRunPhase, isTerminalRunPhase } from './run-state.js';
import {
  capturedSessionDefaults,
  parseRuntimeSessionSettings,
  serializeSessionSettings,
  SESSION_DEFAULTS_CAPTURED,
  withCapturedSessionDefaults,
} from './session-settings.js';
import type { CreateKodaXHostRuntimeOptions, RuntimeRunStatus } from './types.js';
import { isRecord } from './validation.js';
import { type AgentActorOwner, emitKodaXDiagnostic, getAgentConfigPath } from '@kodax-ai/agent';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createRunStatusIndexStore } from './run-status-index.js';

export function createRuntimePersistence(
  options: CreateKodaXHostRuntimeOptions,
  runOwner: AgentActorOwner,
): RuntimePersistence {
  const runtimeDir =
    options.sharedDaemonHost === true
      ? path.join(
          resolveRuntimeStateHome(options),
          "runtime",
          "profiles",
          encodeURIComponent(options.profile ?? RUNTIME_HOST_SLOT),
        )
      : path.join(resolveRuntimeStateHome(options), "runtime");
  const runsDir = path.join(runtimeDir, "runs");
  const sessionSettingsDir = path.join(runtimeDir, "session-settings");
  const sessionOrdersDir = path.join(runtimeDir, "session-orders");
  const pendingInputsDir = path.join(runtimeDir, 'pending-inputs');
  // Apart from pending-inputs, whose strict reader an older Host would trip on.
  const pendingWakesDir = path.join(runtimeDir, 'pending-wakes');
  const wakeFile = (sessionId: string) => path.join(pendingWakesDir, `${encodeURIComponent(sessionId)}.json`);
  const schedulesDir = path.join(runtimeDir, 'schedules');
  const scheduleFile = (sessionId: string) => path.join(schedulesDir, `${encodeURIComponent(sessionId)}.json`);
  const pendingInputDigests = new Map<string, string>();
  const unreadablePendingInputFiles = new Set<string>();
  const assertPendingInputsReadable = (sessionId: string): void => {
    if (unreadablePendingInputFiles.has(`${encodeURIComponent(sessionId)}.json`)) {
      throw createRuntimeConflictError('Pending Session inputs are unreadable and have been retained. Repair the original queue file and restart the Host before submitting work to this Session.', 0);
    }
  };
  const permissionGrantsFile = path.join(runtimeDir, "permission-grants.json");

  const runDir = (runId: string): string =>
    path.join(runsDir, encodeURIComponent(runId));
  const statusFile = (runId: string): string =>
    path.join(runDir(runId), "status.json");
  const sessionSettingsFile = (sessionId: string): string =>
    path.join(sessionSettingsDir, `${encodeURIComponent(sessionId)}.json`);
  const sessionOrderFile = (sessionId: string): string =>
    path.join(sessionOrdersDir, `${encodeURIComponent(sessionId)}.json`);

  const findMaxPersistedSessionOrder = async (sessionId: string): Promise<number> => {
    if (!fs.existsSync(runsDir)) return 0;
    let maxOrder = 0;
    for await (const entry of await fs.promises.opendir(runsDir)) {
      if (!entry.isDirectory()) continue;
      try {
        const statusPath = path.join(runsDir, entry.name, 'status.json');
        const raw = process.platform === 'win32'
          ? fs.readFileSync(statusPath, 'utf8')
          : await fs.promises.readFile(statusPath, 'utf8');
        const persisted = parsePersistedRuntimeRunStatus(JSON.parse(raw));
        if (persisted?.status.sessionId !== sessionId) continue;
        maxOrder = Math.max(
          maxOrder,
          persisted.status.sessionOrder ?? 0,
        );
      } catch {
        // Malformed status records are reported by the normal status reader.
      }
    }
    return maxOrder;
  };
  const {
    reader,
    prepareRunDirectory,
    prepareRunDirectoryAsync,
    finalizeRunStatusIndex,
    finalizeRunStatusIndexAsync,
    updateRunStatusIndex,
    updateRunStatusIndexAsync,
  } = createRunStatusIndexStore(runtimeDir, runsDir, statusFile);
  const prepareStatus = (file: string, ...[status, actor, expected]: Parameters<RuntimePersistence['saveRunStatus']>) => {
    const existing = readPersistedRuntimeRunStatus(file);
    if (expected && (!existing || existing.revision !== expected.revision
      || existing.owner?.ownerId !== expected.owner?.ownerId
      || existing.status.sessionId !== expected.status.sessionId
      || existing.status.runId !== expected.status.runId
      || !isDeepStrictEqual(existing.actor, expected.actor))) {
      if (!existing) throw createRuntimeConflictError('Actor Run disappeared before settlement.', 0);
      return { status: existing.status };
    }
    if (actor && existing?.actor && !isDeepStrictEqual(actor, existing.actor)) {
      throw createRuntimeConflictError('Actor Run binding changed.', existing.revision);
    }
    if (hasPersistedBlockingShellCleanups(existing) && isTerminalRunPhase(status.phase)) {
      return { status: existing!.status };
    }
    if (existing && isTerminalRunPhase(existing.status.phase)) {
      return { status: existing.status };
    }
    if (
      existing?.owner !== undefined
      && existing.owner.ownerId !== runOwner.ownerId
      && !isTerminalRunPhase(status.phase)
    ) {
      return { status: existing.status };
    }
    const value = {
      ...status,
      _runtime: {
        revision: (existing?.revision ?? 0) + 1,
        owner: runOwner,
        ...((actor ?? existing?.actor) ? { actor: actor ?? existing?.actor } : {}),
        ...(existing?.shellCleanups !== undefined ? { shellCleanups: existing.shellCleanups } : {}),
      },
    };
    const publish = () => {
      // Commit the canonical status first. Publish a new active Run once;
      // nonterminal progress keeps the same index membership, and the first
      // terminal transition removes it with one index update.
      if (isTerminalRunPhase(status.phase)) {
        finalizeRunStatusIndex(status);
      } else if (existing === undefined) {
        updateRunStatusIndex(status, false);
      }
    };
    const publishAsync = async () => {
      if (isTerminalRunPhase(status.phase)) {
        await finalizeRunStatusIndexAsync(status);
      } else if (existing === undefined) {
        await updateRunStatusIndexAsync(status, false);
      }
    };
    return { status, value, publish, publishAsync };
  };
  return {
    ...reader,
    runtimeDir,
    sideChats: new SideChats(path.join(runtimeDir, "side-chats"), writeRuntimeJsonAtomic),
    configHome: resolveRuntimeConfigHome(options) ?? getAgentConfigPath(),
    savePendingInputs(sessionId, inputs, withdrawn) {
      assertPendingInputsReadable(sessionId);
      fs.mkdirSync(pendingInputsDir, { recursive: true });
      const file = path.join(pendingInputsDir, `${encodeURIComponent(sessionId)}.json`);
      withRuntimeStatusFileLock(file, () => {
        const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) as unknown : undefined;
        const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
        const observed = current === undefined ? undefined : digest(current);
        // Legacy Hosts reject the envelope instead of replaying withdrawn inputs.
        const state = withdrawn.length === 0 && inputs.every(input => input.requiredWorkMode === undefined)
          ? inputs : { version: 2, pending: inputs, withdrawn };
        const next = digest(state);
        if (observed !== next && observed !== pendingInputDigests.get(sessionId)) {
          throw createRuntimeConflictError('Pending Session inputs changed in another Host; reconnect before retrying.', 0);
        }
        if (observed !== next) writeRuntimeJsonAtomic(file, state);
        pendingInputDigests.set(sessionId, next);
      });
    },
    hasPendingInputs(sessionId) { return fs.existsSync(path.join(pendingInputsDir, `${encodeURIComponent(sessionId)}.json`)); },
    assertPendingInputsReadable,
    saveWakes(sessionId, state) {
      if (state === undefined) { fs.rmSync(wakeFile(sessionId), { force: true }); return; }
      fs.mkdirSync(pendingWakesDir, { recursive: true });
      writeRuntimeJsonAtomic(wakeFile(sessionId), state);
    },
    loadWakes() {
      const states = new Map<string, SessionWakeState>();
      if (!fs.existsSync(pendingWakesDir)) return states;
      for (const name of fs.readdirSync(pendingWakesDir).filter(name => name.endsWith('.json'))) {
        let state: SessionWakeState | undefined;
        try { state = parseSessionWakeState(JSON.parse(fs.readFileSync(path.join(pendingWakesDir, name), 'utf8'))); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn', message: 'Pending wakes are unreadable.', detail: { file: name, error: normalizeError(error) } }); }
        // Wakes are notices, not user input: an unreadable file is reported and replaced by the next wake.
        if (state === undefined) continue;
        states.set(decodeURIComponent(name.slice(0, -5)), state);
      }
      return states;
    },
    saveSchedules(sessionId, schedules) {
      if (schedules.length === 0) { fs.rmSync(scheduleFile(sessionId), { force: true }); return; }
      fs.mkdirSync(schedulesDir, { recursive: true });
      writeRuntimeJsonAtomic(scheduleFile(sessionId), schedules);
    },
    loadSchedules() {
      const all = new Map<string, readonly SessionSchedule[]>();
      if (!fs.existsSync(schedulesDir)) return all;
      for (const name of fs.readdirSync(schedulesDir).filter(name => name.endsWith('.json'))) {
        let schedules: readonly SessionSchedule[] | undefined;
        try { schedules = parseSessionSchedules(JSON.parse(fs.readFileSync(path.join(schedulesDir, name), 'utf8'))); }
        catch (error: unknown) { emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn', message: 'Session schedules are unreadable.', detail: { file: name, error: normalizeError(error) } }); }
        // Kept as it is: the next change to the Session's schedules replaces it.
        if (schedules === undefined) continue;
        all.set(decodeURIComponent(name.slice(0, -5)), schedules);
      }
      return all;
    },
    removeDeletedSessionState(sessionId) {
      // Run records stay: they are addressable by runId and anchor the order
      // fallback scan, so a recreated Session id keeps numbering monotonic.
      fs.rmSync(sessionSettingsFile(sessionId), { force: true });
      fs.rmSync(sessionOrderFile(sessionId), { force: true });
      fs.rmSync(wakeFile(sessionId), { force: true });
      fs.rmSync(scheduleFile(sessionId), { force: true });
      const name = `${encodeURIComponent(sessionId)}.json`;
      const file = path.join(pendingInputsDir, name);
      if (unreadablePendingInputFiles.has(name) || !fs.existsSync(file)) return;
      withRuntimeStatusFileLock(file, () => {
        const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
        const pending: unknown = Array.isArray(stored) ? stored : isRecord(stored) ? stored.pending : undefined;
        // Inputs another Host queued after the release are retained for it to report.
        if (!Array.isArray(pending) || pending.length > 0) return;
        fs.rmSync(file, { force: true });
        pendingInputDigests.delete(sessionId);
      });
    },
    loadInputState() {
      const pending: import('../session-input-queue.js').PendingSessionInput[] = [];
      const withdrawn: import('../session-input-queue.js').WithdrawnSessionInput[] = [];
      if (!fs.existsSync(pendingInputsDir)) return { pending, withdrawn };
      for (const name of fs.readdirSync(pendingInputsDir).filter(name => name.endsWith('.json'))) {
        try {
        const stored: unknown = JSON.parse(fs.readFileSync(path.join(pendingInputsDir, name), 'utf8'));
        const values: unknown = Array.isArray(stored) ? stored : isRecord(stored) && stored.version === 2 ? stored.pending : undefined;
        const receipts: unknown = Array.isArray(stored) ? [] : isRecord(stored) && stored.version === 2 ? stored.withdrawn : undefined;
        const validIdentity = (value: unknown) => isRecord(value)
          && (value.principalId === undefined || typeof value.principalId === 'string')
          && (value.subject === undefined || typeof value.subject === 'string')
          && (value.intentDigest === undefined || typeof value.intentDigest === 'string') && isRecord(value.input)
          && typeof value.input.sessionId === 'string' && `${encodeURIComponent(value.input.sessionId)}.json` === name
          && isStoredSubmitInput(value.input);
        if (!Array.isArray(values) || !values.every(value => isRecord(value) && typeof value.skill === 'boolean'
          && validIdentity(value)) || !Array.isArray(receipts) || !receipts.every(validIdentity)) {
          throw new Error('Malformed pending Session input recovery.');
        }
        const validator = new SessionInputQueue(() => undefined);
        validator.restore(values as import('../session-input-queue.js').PendingSessionInput[], true);
        validator.restoreWithdrawn(receipts as import('../session-input-queue.js').WithdrawnSessionInput[]);
        pendingInputDigests.set(decodeURIComponent(name.slice(0, -5)), createHash('sha256').update(JSON.stringify(stored)).digest('hex'));
        pending.push(...values as import('../session-input-queue.js').PendingSessionInput[]);
        withdrawn.push(...receipts as import('../session-input-queue.js').WithdrawnSessionInput[]);
        } catch {
          unreadablePendingInputFiles.add(name);
          emitKodaXDiagnostic({ source: 'runtime-persistence', level: 'warn',
            message: 'Pending inputs are unreadable; the original file is retained and only its Session is blocked.', detail: { file: name } });
        }
      }
      return { pending, withdrawn };
    },
    async nextSessionOrder(sessionId) {
      await fs.promises.mkdir(sessionOrdersDir, { recursive: true });
      const file = sessionOrderFile(sessionId);
      return withRuntimeStatusFileLockAsync(file, async () => {
        let current: number | undefined;
        if (fs.existsSync(file)) {
          try {
            const parsed: unknown = JSON.parse(
              await fs.promises.readFile(file, "utf-8"),
            );
            if (
              typeof parsed === "number"
              && Number.isSafeInteger(parsed)
              && parsed >= 0
            ) {
              current = parsed;
            }
          } catch {
            current = undefined;
          }
        }
        const next =
          (current ?? await findMaxPersistedSessionOrder(sessionId)) + 1;
        await writeRuntimeJsonAtomicAsync(file, next);
        return next;
      });
    },
    saveRunStatus(status, actor, expected) {
      const dir = runDir(status.runId);
      prepareRunDirectory(status.runId, dir);
      const file = statusFile(status.runId);
      let publish: (() => void) | undefined;
      const result = withRuntimeStatusFileLock(file, () => {
        const plan = prepareStatus(file, status, actor, expected);
        if (plan.value) {
          writeRuntimeJsonAtomic(file, plan.value);
          publish = plan.publish;
        }
        return plan.status;
      });
      // Release the per-run lock before touching run-status-index.json so the
      // two locks are never nested.
      publish?.();
      return result;
    },
    async saveRunProgress(status) {
      // Never hold a lock across fsync for progress. Stop, recovery and terminal
      // fences take precedence over a pending update to an older revision.
      const file = statusFile(status.runId);
      const plan = prepareStatus(file, status);
      const revision = plan.value?._runtime.revision;
      if (!revision || revision === 1) return;
      await writeRuntimeJsonAtomicAsync(file, plan.value, temporary => withRuntimeStatusFileLock(file, () => {
        const current = readPersistedRuntimeRunStatus(file);
        if (current?.revision !== revision - 1 || current.owner?.ownerId !== runOwner.ownerId) return false;
        renameRuntimeAtomicSync(temporary, file);
        return true;
      }));
    },
    async admitRunStatus(status, actor, onCommitted) {
      const dir = runDir(status.runId);
      await prepareRunDirectoryAsync(status.runId, dir);
      const file = statusFile(status.runId);
      const deadline = performance.now() + 2_000;
      let committedStatus: RuntimeRunStatus | undefined;
      let publishAsync: (() => Promise<void>) | undefined;
      for (let delay = 5;; delay = Math.min(100, delay * 2)) {
        const initialPlan = prepareStatus(file, status, actor);
        if (!initialPlan.value) return initialPlan.status;
        try {
          // Write and flush the temporary status file outside the per-run lock,
          // then hold the synchronous lock only for re-validation, atomic rename,
          // and onCommitted. Per-run status.json therefore never holds a disk
          // lock across an await.
          await writeRuntimeJsonAtomicAsync(file, initialPlan.value, (temporary) =>
            withRuntimeStatusFileLock(file, () => {
              const plan = prepareStatus(file, status, actor);
              if (!plan.value) {
                committedStatus = plan.status;
                return false;
              }
              if (isDeepStrictEqual(plan.value, initialPlan.value)) {
                renameRuntimeAtomicSync(temporary, file);
                onCommitted?.();
                committedStatus = plan.status;
                publishAsync = plan.publishAsync;
                return true;
              }
              writeRuntimeJsonAtomic(file, plan.value);
              onCommitted?.();
              committedStatus = plan.status;
              publishAsync = plan.publishAsync;
              return false;
            }),
          );
          break;
        } catch (error: unknown) {
          if (!(error instanceof RuntimeStatusLockTimeoutError) || performance.now() >= deadline) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
      await publishAsync?.();
      return committedStatus ?? status;
    },
    saveGenerationRecovery(runId, recovery) {
      withRuntimeStatusFileLock(statusFile(runId), () => {
        const current = readPersistedRuntimeRunStatus(statusFile(runId));
        if (!current || current.owner?.ownerId !== runOwner.ownerId || current.status.stop || isTerminalRunPhase(current.status.phase)) {
          throw createRuntimeConflictError('Generation checkpoint owner changed.', current?.revision ?? 0);
        }
        writeRuntimeJsonAtomic(path.join(runDir(runId), 'generation-recovery.json'), recovery);
      });
    },
    loadGenerationRecovery(runId) {
      const file = path.join(runDir(runId), 'generation-recovery.json');
      if (!fs.existsSync(file)) return undefined;
      const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!isRecord(value) || (value.version !== 1 && value.version !== 2 && value.version !== 3) || !parseGenerationCheckpoint(value.checkpoint)
        || !isRecord(value.start) || typeof value.start.prompt !== 'string' || !isRecord(value.start.options)
        || !Array.isArray(value.start.requiredBindings) || !value.start.requiredBindings.every(binding => isRecord(binding)
          && typeof binding.path === 'string' && typeof binding.type === 'string')
        || typeof value.requiresCredential !== 'boolean' || typeof value.requiresHostTools !== 'boolean'
        || !Array.isArray(value.actorTurnBaseline) || !value.actorTurnBaseline.every(id => typeof id === 'string')) {
        throw new Error('Malformed generation recovery checkpoint.');
      }
      const binding = parseExecutionBindingSnapshot(value.start.options.executionBinding);
      const context = isRecord(value.start.options.context) ? value.start.options.context : {};
      const admissions = [context.skillInvocation, context.commandInvocation].flatMap(invocation =>
        isRecord(invocation) && isRecord(invocation.runtimePolicy) && invocation.runtimePolicy.admission !== undefined
          ? [invocation.runtimePolicy.admission] : []);
      if ((value.version === 3) !== (value.start.options.executionWorkMode === 'agent')
        || (value.start.options.executionWorkMode !== undefined && value.start.options.executionWorkMode !== 'agent')
        || (value.version !== 3 && (value.version === 2) !== (binding !== undefined || admissions.length > 0))
        || (value.start.options.executionBinding !== undefined && binding === undefined)
        || admissions.some(admission => !isRecord(admission) || typeof admission.policyFingerprint !== 'string'
          || !/^[a-f0-9]{64}$/.test(admission.policyFingerprint) || typeof admission.additionalContext !== 'string')) {
        throw new Error('Generation recovery business binding is missing or corrupt.');
      }
      return value as unknown as RuntimeGenerationRecovery;
    },
    claimGenerationRecovery(runId, expectedRevision, prepare) {
      withRuntimeStatusFileLock(statusFile(runId), () => {
        const current = readPersistedRuntimeRunStatus(statusFile(runId));
        if (!current || current.revision !== expectedRevision || current.status.stop
          || current.status.phase !== 'recovering' || !current.status.contextRecovery?.checkpoint
          || hasPersistedBlockingShellCleanups(current)) {
          throw createRuntimeConflictError('Generation recovery checkpoint changed.', current?.revision ?? 0);
        }
        prepare?.();
        writeRuntimeJsonAtomic(statusFile(runId), { ...current.status,
          _runtime: { revision: current.revision + 1, owner: runOwner,
            ...(current.actor ? { actor: current.actor } : {}),
            ...(current.shellCleanups !== undefined ? { shellCleanups: current.shellCleanups } : {}) } });
      });
    },
    saveRunShellCleanups(runId, references, expectedRevision) {
      const file = statusFile(runId);
      withRuntimeStatusFileLock(file, () => {
        const existing = readPersistedRuntimeRunStatus(file);
        if (existing === undefined) throw new Error(`Runtime run not found: ${runId}`);
        if (existing.revision !== expectedRevision) {
          throw createRuntimeConflictError("Runtime Shell cleanup reference changed", existing.revision);
        }
        writeRuntimeJsonAtomic(file, { ...existing.status, _runtime: {
          revision: existing.revision + 1, owner: existing.owner,
          ...(existing.actor ? { actor: existing.actor } : {}),
          shellCleanups: references,
        } });
      });
    },
    requestRunStop(runId, reason, ownedUnknownOwnerId, source = "user") {
      const file = statusFile(runId);
      let finalizedStatus: RuntimeRunStatus | undefined;
      const stopResult = withRuntimeStatusFileLock(file, () => {
        const existing = readPersistedRuntimeRunStatus(file);
        if (existing === undefined) {
          throw new Error(`Runtime run not found: ${runId}`);
        }
        if (
          existing.owner !== undefined
          && existing.owner.ownerId !== runOwner.ownerId
          && !isTerminalRunPhase(existing.status.phase)
        ) {
          throw createRuntimeConflictError(
            `Runtime ${runOwner.runtimeId} does not own run ${runId}`,
            existing.revision,
          );
        }
        const current = existing.status;
        const exactLocalOwner =
          ownedUnknownOwnerId === runOwner.ownerId
          && existing.owner?.ownerId === runOwner.ownerId;
        // A live local executor still needs a first cancellation request even
        // when an earlier lifecycle fault already made its durable phase
        // unknown. Both the live record and durable owner must prove the exact
        // same Runtime owner before enabling this path.
        const canStopOwnedUnknown =
          exactLocalOwner
          && current.phase === "unknown"
          && current.stop === undefined;
        if (
          current.stop !== undefined
          || (current.phase === "unknown" && !canStopOwnedUnknown)
          || isTerminalRunPhase(current.phase)
          || (
            !canStopOwnedUnknown
            && current.phase !== "queued"
            && !isActiveRunPhase(current.phase)
          )
        ) {
          return {
            accepted: false,
            effectDeliveryAllowed:
              exactLocalOwner
              && current.phase === "unknown"
              && current.stop?.state === "unknown"
              && current.terminal === undefined,
            status: current,
            revision: existing.revision,
          };
        }
        const requestedAt = new Date().toISOString();
        const {
          lifecycleError: _discardedLifecycleError,
          ...currentWithoutLifecycleError
        } = current;
        const currentForStop = canStopOwnedUnknown
          ? current
          : currentWithoutLifecycleError;
        const next: RuntimeRunStatus = current.phase === "queued"
          ? {
              ...currentForStop,
              phase: "cancelled",
              stage: "terminal",
              stageChangedAt: requestedAt,
              activeSubtaskCount: 0,
              endedAt: requestedAt,
              failureDetail: runtimeCancellationFailureDetail(source),
              stop: {
                requestedAt,
                state: "confirmed",
                outcome: "cancelled",
                reason,
                resolvedAt: requestedAt,
              },
              terminal: {
                revision: 1,
                kind: "cancelled",
                code: "cancelled",
                effectOutcome: "none",
                message: reason,
                failureKind: "cancelled",
              },
            }
          : {
              ...currentForStop,
              phase: "unknown",
              stage: "unknown",
              stageChangedAt: requestedAt,
              error: "stop_outcome_unconfirmed",
              failureDetail: runtimeCancellationFailureDetail(source),
              stop: {
                requestedAt,
                state: "unknown",
                outcome: "unknown",
                reason,
              },
            };
        const revision = existing.revision + 1;
        writeRuntimeJsonAtomic(file, {
          ...next,
          _runtime: {
            revision,
            owner: runOwner,
            ...(existing.actor ? { actor: existing.actor } : {}),
              ...(existing.shellCleanups !== undefined ? { shellCleanups: existing.shellCleanups } : {}),
          },
        });
        finalizedStatus = next;
        return {
          accepted: true,
          effectDeliveryAllowed: exactLocalOwner,
          status: next,
          revision,
        };
      });
      if (finalizedStatus !== undefined) finalizeRunStatusIndex(finalizedStatus);
      return stopResult;
    },
    loadSessionSettingsVersioned(sessionId) {
      const file = sessionSettingsFile(sessionId);
      if (!fs.existsSync(file)) return { revision: 0, value: {} };
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
        if (
          isRecord(parsed) &&
          Number.isSafeInteger(parsed.revision) &&
          typeof parsed.revision === "number" &&
          parsed.revision >= 0 &&
          isRecord(parsed.value)
        ) {
          return {
            revision: parsed.revision,
            value: isRecord(parsed.defaults)
              ? withCapturedSessionDefaults(parseRuntimeSessionSettings(parsed.value), parseRuntimeSessionSettings(parsed.defaults))
              : parseRuntimeSessionSettings(parsed.value),
          };
        }
        // v0.7.68 and earlier stored a plain settings object.
        return { revision: 0, value: parseRuntimeSessionSettings(parsed) };
      } catch (error: unknown) {
        emitKodaXDiagnostic({
          source: "runtime.persistence",
          level: "warn",
          message: `Skipped malformed runtime session settings at ${path.basename(file)}: ${normalizeError(error).message}`,
          detail: { sessionId, file },
        });
        return { revision: 0, value: {} };
      }
    },
    loadSessionSettings(sessionId) {
      return this.loadSessionSettingsVersioned(sessionId).value;
    },
    async saveSessionSettingsVersioned(sessionId, settings) {
      await fs.promises.mkdir(sessionSettingsDir, { recursive: true });
      const file = sessionSettingsFile(sessionId);
      await writeRuntimeJsonAtomicAsync(file, {
        revision: settings.revision,
        value: serializeSessionSettings(settings.value),
        ...(SESSION_DEFAULTS_CAPTURED in settings.value ? { defaults: capturedSessionDefaults(settings.value) } : {}),
      });
    },
    saveSessionSettings(sessionId, settings) {
      const current = this.loadSessionSettingsVersioned(sessionId);
      return this.saveSessionSettingsVersioned(sessionId, {
        revision: current.revision + 1,
        value: settings,
      });
    },
    loadPermissionGrants() {
      if (!fs.existsSync(permissionGrantsFile))
        return { revision: 0, value: [] };
      try {
        const parsed: unknown = JSON.parse(
          fs.readFileSync(permissionGrantsFile, "utf-8"),
        );
        if (
          !isRecord(parsed) ||
          !Number.isSafeInteger(parsed.revision) ||
          !Array.isArray(parsed.value)
        ) {
          throw new Error("invalid permission grant store shape");
        }
        return {
          revision: parsed.revision as number,
          value: parsed.value.map(parseRuntimePermissionGrant),
        };
      } catch (error: unknown) {
        throw new Error(
          `Permission grant store is untrusted: ${normalizeError(error).message}`,
        );
      }
    },
    savePermissionGrants(grants) {
      fs.mkdirSync(runtimeDir, { recursive: true });
      writeRuntimeJsonAtomic(permissionGrantsFile, grants);
    },
  };
}
