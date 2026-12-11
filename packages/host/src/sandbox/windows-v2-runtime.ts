import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, readdirSync, readFileSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { windowsSandboxAclExclusions } from '../windows-sandbox-read-policy.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { emitKodaXDiagnostic, killChildProcessTree, prepareInternalNodeLaunch, rememberChildProcessTree } from '@kodax-ai/agent';
import { KodaXPreparedShellSandboxInvocation, KodaXShellSandbox, KodaXShellSandboxCleanupResult, KodaXShellSandboxProcessControl, KodaXSkillScriptRunInput } from '@kodax-ai/coding';
import { mergeWindowsSandboxTargetEnvironment, windowsGitTrustRoots } from '../windows-git-sandbox.js';
import { asrtWindowsNetworkOnlyConfig, createWindowsSandboxV2RunRequest, encodeWindowsSandboxV2Bootstrap, encodeWindowsSandboxV2ControlFrame, WINDOWS_SANDBOX_V2_PROTOCOL, windowsSandboxV2Generation } from '../windows-sandbox-v2.js';
import { assertTrustedTextNativeStateNotDirectlyReadable, assertTrustedTextNativeStateNotDirectlyWritable, assertWindowsNativeArtifactStoreNotDirectlyWritable, assertWindowsSandboxControlStateNotDirectlyAccessible, trustedTextNativeArtifactStateRoots, windowsSandboxControlDirectory } from '../windows-native-artifacts.js';
import { isSecretPath } from '../secret-paths.js';
import {
  ASRT_MODULE_URL,
  type AsrtShellAgentHomeAccess,
  type AsrtShellSandboxSelection,
  canonicalRelative,
  collectProcess,
  type CreateSkillScriptRunnerInput,
  getWindowsSandboxUserStatus,
  isInside,
  KODAX_ASRT_VERSION,
  type KodaXSandboxNetworkPolicy,
  type KodaXSandboxRunInput,
  type KodaXSandboxRunResult,
  MAX_OUTPUT_BYTES,
  mergeSandboxEnvironment,
  moduleRequire,
  rejectWindowsLegacyAsrtFilesystemBackend,
  retireWindowsNetworkBrokerState,
  type SandboxBrokerControlObservation,
  type SandboxBrokerRequest,
  type SandboxBrokerResult,
  type SandboxEndpoint,
  type SandboxProcessResult,
  sandboxRuntimeCapability,
  type SandboxRuntimeDoctorResult,
  sanitizedEnvironment,
  SCRIPT_TIMEOUT_MS,
  setWindowsNetworkBrokerReferenced,
  touchWindowsNetworkBroker,
  WINDOWS_NETWORK_BROKER_IDLE_GRACE_MS,
  WINDOWS_V2_LAUNCH_PHASE_TIMEOUT_MS,
  WINDOWS_V2_LAUNCH_TIMEOUT_MS,
  WINDOWS_V2_PRE_RESUME_TERMINATION_MS,
  WINDOWS_V2_TERMINATION_ATTESTATION_MS,
  type WindowsNetworkBrokerExit,
  type WindowsNetworkBrokerLease,
  windowsNetworkBrokerLiveStates,
  type WindowsNetworkBrokerReady,
  type WindowsNetworkBrokerRequest,
  windowsNetworkBrokers,
  type WindowsNetworkBrokerState,
} from './common.js';
import {
  asrtBrokerSource,
  collectSandboxBrokerControl,
  currentWindowsSandboxV2Cutover,
  doctorSandboxRuntime,
  encodeControlledBrokerRequest,
  errorText,
  isFileSystemError,
  parseSandboxBrokerControl,
  prepareWindowsControlDirectory,
  prepareWindowsSandboxRunner,
  prepareWindowsShellArtifact,
  sandboxJavaScriptCommand,
  windowsSandboxV2CutoverError,
  windowsSandboxV2CutoverMarkerFile,
} from './windows-artifacts.js';
import {
  createWorkspaceShellTempDirectory,
  normalizedSandboxPaths,
  removeWorkspaceShellTempDirectory,
  reportWindowsDegradedReadRoots,
  sdkSandboxEndpoints,
  windowsNativeRuntimeReadScopes,
  windowsSandboxPreinstalledReadRoots,
  withPreparedWindowsRunner,
  workspaceShellCommandSandboxConfig,
  workspaceShellExecutable,
  workspaceShellRuntimeReadScopes,
} from './workspace-policy.js';

function sandboxAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Operation aborted', 'AbortError');
}

interface WindowsV2ProcessControl extends KodaXShellSandboxProcessControl {
  getPreStartUnavailableDiagnostic(): string | undefined;
  getDegradedReadRoots(): readonly string[];
  shouldRetireBrokerAfterStartFailure(): boolean;
  waitForTerminalObservation(): Promise<void>;
}

function createWindowsV2ProcessControl(
  bootstrap: Uint8Array,
  resumeRecordPath: string,
  startedRecordPath: string,
  terminalRecordPath: string,
  terminalNonce: string,
  validateStart: NonNullable<KodaXShellSandboxProcessControl['validateStart']>,
): WindowsV2ProcessControl {
  type ControlPhase =
    | 'bootstrap-pending'
    | 'control-open'
    | 'pre-start-unavailable'
    | 'started'
    | 'terminal';
  const terminations = new WeakMap<ReturnType<typeof spawn>, Promise<void>>();
  const startAttestations = new WeakMap<
    ReturnType<typeof spawn>,
    ReturnType<NonNullable<KodaXShellSandboxProcessControl['attestStart']>>
  >();
  const phases = new WeakMap<ReturnType<typeof spawn>, ControlPhase>();
  let preStartUnavailableDiagnostic: string | undefined;
  let degradedReadRoots: readonly string[] = [];
  let startAttestationFailureDiagnostic: string | undefined;
  let retireBrokerAfterStartFailure = false;
  let terminalObservation: Promise<void> | undefined;
  const initialInput = Buffer.concat([
    Buffer.from(bootstrap),
    encodeWindowsSandboxV2ControlFrame('close-stdin'),
  ]);

  const closeInput: KodaXShellSandboxProcessControl['closeInput'] = (
    child,
    signal,
    deadlineAt,
  ) => {
    const phaseDeadlineAt = Math.min(
      deadlineAt,
      Date.now() + WINDOWS_V2_LAUNCH_PHASE_TIMEOUT_MS,
    );
    const stdin = child.stdin;
    if (stdin === null) {
      return Promise.reject(new Error('Native sandbox bootstrap pipe was not created.'));
    }
    if (signal?.aborted) return Promise.reject(sandboxAbortError(signal));
    if (Date.now() >= phaseDeadlineAt) {
      return Promise.reject(new Error('Native sandbox bootstrap delivery timed out.'));
    }
    let stderrTail = Buffer.alloc(0);
    const stderr = child.stderr;
    const onStderr = (chunk: Buffer): void => {
      stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-4_096);
    };
    stderr?.on('data', onStderr);
    phases.set(child, 'bootstrap-pending');
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let diagnosticTimer: NodeJS.Timeout | undefined;
      const timer = setTimeout(
        () => finish(new Error('Native sandbox bootstrap delivery timed out.')),
        Math.max(1, phaseDeadlineAt - Date.now()),
      );
      timer.unref();
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (diagnosticTimer !== undefined) clearTimeout(diagnosticTimer);
        signal?.removeEventListener('abort', onAbort);
        stderr?.off('data', onStderr);
        if (error === undefined) resolve();
        else {
          const diagnostic = stderrTail.toString('utf8').trim();
          reject(diagnostic === ''
            ? error
            : new Error(
                `${error.message} Native sandbox stderr: ${diagnostic}`,
                { cause: error },
              ));
        }
      };
      const failAfterStderrDrain = (error: Error): void => {
        if (settled || diagnosticTimer !== undefined) return;
        diagnosticTimer = setTimeout(() => finish(error), 100);
        diagnosticTimer.unref();
      };
      const onError = (error: Error): void => {
        failAfterStderrDrain(
          new Error('Native sandbox bootstrap delivery failed.', { cause: error }),
        );
      };
      const onClose = (): void => {
        stdin.off('error', onError);
        if (!settled) {
          failAfterStderrDrain(
            new Error('Native sandbox bootstrap pipe closed before delivery completed.'),
          );
        }
      };
      const onAbort = (): void => {
        if (signal !== undefined) finish(sandboxAbortError(signal));
      };
      // Keep observing late EPIPE until close. The write callback only proves that
      // bootstrap + CloseStdin entered the persistent native control stream.
      stdin.on('error', onError);
      stdin.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      stdin.write(initialInput, (error) => {
        if (error === null || error === undefined) {
          if (!settled) phases.set(child, 'control-open');
          finish();
        } else {
          failAfterStderrDrain(
            new Error('Native sandbox bootstrap delivery failed.', { cause: error }),
          );
        }
      });
    });
  };

  const verifyTerminalRecord = async (): Promise<void> => {
    const raw = await readFile(terminalRecordPath, 'utf8');
    const value = JSON.parse(raw) as unknown;
    const cleanupDeferred = typeof value === 'object' && value !== null
      ? Reflect.get(value, 'denyReadCleanupDeferred')
      : undefined;
    const cleanupDiagnostic = typeof value === 'object' && value !== null
      ? Reflect.get(value, 'denyReadCleanupDiagnostic')
      : undefined;
    const brokerRetirementRecommended = typeof value === 'object' && value !== null
      ? Reflect.get(value, 'brokerRetirementRecommended')
      : undefined;
    if (
      typeof value !== 'object'
      || value === null
      || Reflect.get(value, 'protocol') !== WINDOWS_SANDBOX_V2_PROTOCOL
      || Reflect.get(value, 'nonce') !== terminalNonce.toLowerCase()
      || Reflect.get(value, 'jobDrained') !== true
      || !Number.isSafeInteger(Reflect.get(value, 'targetExitCode'))
      || typeof Reflect.get(value, 'terminationRequested') !== 'boolean'
      || typeof brokerRetirementRecommended !== 'boolean'
      || typeof cleanupDeferred !== 'boolean'
      || (
        cleanupDeferred
        && (
          typeof cleanupDiagnostic !== 'string'
          || cleanupDiagnostic.length === 0
          || cleanupDiagnostic.length > 2_048
        )
      )
    ) {
      throw new Error('Native sandbox terminal record was invalid.');
    }
    if (brokerRetirementRecommended) retireBrokerAfterStartFailure = true;
    if (cleanupDeferred) {
      emitKodaXDiagnostic({
        source: 'sandbox:windows-v2',
        level: 'warn',
        message: 'Windows denyRead ACL cleanup was deferred for automatic recovery.',
        detail: cleanupDiagnostic,
      });
    }
  };

  const verifyLaunchRecord = async (recordPath: string): Promise<unknown> => {
    const raw = await readFile(recordPath, 'utf8');
    const value = JSON.parse(raw) as unknown;
    if (
      typeof value !== 'object'
      || value === null
      || Reflect.get(value, 'protocol') !== WINDOWS_SANDBOX_V2_PROTOCOL
      || Reflect.get(value, 'nonce') !== terminalNonce.toLowerCase()
      || !Number.isSafeInteger(Reflect.get(value, 'targetPid'))
      || Number(Reflect.get(value, 'targetPid')) <= 0
      || Reflect.get(value, 'jobContained') !== true
    ) {
      throw new Error('Native sandbox target-start record was invalid.');
    }
    return value;
  };

  const verifyStartedRecord = async (): Promise<void> => {
    const record = await verifyLaunchRecord(startedRecordPath) as object;
    const roots = Reflect.get(record, 'degradedReadRoots');
    degradedReadRoots = Array.isArray(roots)
      ? roots.filter((root): root is string => typeof root === 'string')
      : [];
    const repairDiagnostic = Reflect.get(record, 'protectedFileRepairDiagnostic');
    if (typeof repairDiagnostic === 'string' && repairDiagnostic.trim() !== '') {
      emitKodaXDiagnostic({
        source: 'sandbox:windows-v2',
        level: 'warn',
        message: 'Some materialized protected workspace files were skipped during Windows ACL repair.',
        detail: repairDiagnostic,
      });
    }
  };

  const attestStart: NonNullable<KodaXShellSandboxProcessControl['attestStart']> = (
    child,
    signal,
    deadlineAt,
  ) => {
    const existing = startAttestations.get(child);
    if (existing !== undefined) return existing;
    const phaseDeadlineAt = Math.min(
      deadlineAt,
      Date.now() + WINDOWS_V2_LAUNCH_PHASE_TIMEOUT_MS,
    );
    const phaseOwnsDeadline = phaseDeadlineAt < deadlineAt;
    const attestation = new Promise<
      | { readonly state: 'started' }
      | { readonly state: 'pre_start_unavailable'; readonly diagnostic: string }
    >((resolve, reject) => {
      let settled = false;
      let closed = child.exitCode !== null || child.signalCode !== null;
      let closeCode = child.exitCode;
      let closeSignal = child.signalCode;
      let pollTimer: NodeJS.Timeout | undefined;
      let stderrTail = Buffer.alloc(0);
      const stderr = child.stderr;
      const finish = (
        result?: { readonly state: 'started' }
          | { readonly state: 'pre_start_unavailable'; readonly diagnostic: string },
        error?: unknown,
      ): void => {
        if (settled) return;
        settled = true;
        if (pollTimer !== undefined) clearTimeout(pollTimer);
        child.off('close', onClose);
        signal?.removeEventListener('abort', onAbort);
        stderr?.off('data', onStderr);
        if (error !== undefined) {
          startAttestationFailureDiagnostic = errorText(error);
          reject(error);
        } else if (result !== undefined) {
          if (result.state === 'pre_start_unavailable') {
            preStartUnavailableDiagnostic = result.diagnostic;
            if (!signal?.aborted && Date.now() < deadlineAt) {
              retireBrokerAfterStartFailure = true;
            }
          }
          resolve(result);
        }
      };
      const onStderr = (chunk: Buffer): void => {
        stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-4_096);
      };
      const onClose = (code: number | null, closeSignalValue: NodeJS.Signals | null): void => {
        closed = true;
        closeCode = code;
        closeSignal = closeSignalValue;
        void poll();
      };
      const onAbort = (): void => {
        if (signal !== undefined) finish(undefined, sandboxAbortError(signal));
      };
      const poll = async (): Promise<void> => {
        if (settled) return;
        try {
          await verifyStartedRecord();
          phases.set(child, 'started');
          finish({ state: 'started' });
          return;
        } catch (error: unknown) {
          if (!isFileSystemError(error, 'ENOENT')) {
            finish(undefined, error);
            return;
          }
        }
        if (closed) {
          try {
            await verifyLaunchRecord(resumeRecordPath);
          } catch (error: unknown) {
            if (!isFileSystemError(error, 'ENOENT')) {
              finish(undefined, error);
              return;
            }
            phases.set(child, 'pre-start-unavailable');
            const diagnostic = stderrTail.toString('utf8').trim()
              || `Native sandbox exited before target-start attestation `
                + `(code ${String(closeCode)}, signal ${String(closeSignal)}).`;
            finish({ state: 'pre_start_unavailable', diagnostic });
            return;
          }
          const diagnostic = stderrTail.toString('utf8').trim()
            || 'Native sandbox authorized target Resume but exited before target-start '
              + 'attestation; execution is started-or-unknown and will not be replayed.';
          finish(undefined, new Error(diagnostic));
          return;
        }
        if (Date.now() >= phaseDeadlineAt) {
          if (phaseOwnsDeadline) retireBrokerAfterStartFailure = true;
          finish(undefined, new Error('Native sandbox target-start attestation timed out.'));
          return;
        }
        pollTimer = setTimeout(() => { void poll(); }, 20);
        pollTimer.unref();
      };
      stderr?.on('data', onStderr);
      child.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
      else void poll();
    });
    startAttestations.set(child, attestation);
    void attestation.catch(() => undefined);
    return attestation;
  };

  const terminate: KodaXShellSandboxProcessControl['terminate'] = (child) => {
    const existing = terminations.get(child);
    if (existing !== undefined) return existing;
    const termination = new Promise<void>((resolve, reject) => {
      const phase = phases.get(child);
      const provenNotStarted = phase === undefined || phase === 'pre-start-unavailable';
      const preResume = phase !== 'started';
      const stdin = child.stdin;
      if (stdin === null) {
        reject(new Error('Native sandbox control pipe was not created.'));
        return;
      }
      const verifyClosedBoundary = async (
        code: number | null,
        closeSignal: NodeJS.Signals | null,
        deliveryFailure?: Error,
      ): Promise<void> => {
        if (provenNotStarted) return;
        if (preResume) {
          try {
            await verifyLaunchRecord(resumeRecordPath);
          } catch (error: unknown) {
            if (isFileSystemError(error, 'ENOENT')) {
              preStartUnavailableDiagnostic ??= startAttestationFailureDiagnostic
                ?? 'Native sandbox target Resume never occurred.';
              phases.set(child, 'pre-start-unavailable');
              return;
            }
            throw error;
          }
        }
        try {
          await verifyTerminalRecord();
        } catch (recordError: unknown) {
          throw new Error(
            `Native sandbox closed without a Job-drain attestation (code ${String(code)}, `
            + `signal ${String(closeSignal)}).`,
            {
              cause: new AggregateError(
                [recordError, ...(deliveryFailure === undefined ? [] : [deliveryFailure])],
                'Native sandbox terminal record verification failed.',
              ),
            },
          );
        }
      };
      if (child.exitCode !== null || child.signalCode !== null) {
        void verifyClosedBoundary(child.exitCode, child.signalCode).then(
          () => {
            phases.set(child, 'terminal');
            resolve();
          },
          reject,
        );
        return;
      }
      let settled = false;
      let emergencyStarted = false;
      let deliveryFailure: Error | undefined;
      let terminationBudgetMs = preResume
        ? WINDOWS_V2_PRE_RESUME_TERMINATION_MS
        : WINDOWS_V2_TERMINATION_ATTESTATION_MS;
      const terminationStartedAt = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        child.off('close', onClose);
        child.off('error', onChildError);
        stdin.off('error', onStdinError);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onClose = (code: number | null, closeSignal: NodeJS.Signals | null): void => {
        if (emergencyStarted) return;
        void verifyClosedBoundary(code, closeSignal, deliveryFailure).then(
          () => {
            phases.set(child, 'terminal');
            finish();
          },
          (error: unknown) => finish(
            error instanceof Error ? error : new Error(String(error)),
          ),
        );
      };
      const onChildError = (error: Error): void => {
        deliveryFailure ??= error;
      };
      const onStdinError = (error: Error): void => {
        deliveryFailure ??= error;
      };
      const startEmergencyCleanup = (): void => {
        if (settled || emergencyStarted) return;
        emergencyStarted = true;
        void killChildProcessTree(child, { forceMs: 500, taskkillMs: 500 }).then(
          (result) => {
            if (result.status === 'unknown') {
              finish(new AggregateError(
                [
                  new Error('Emergency process-tree termination was not confirmed.'),
                  ...(deliveryFailure === undefined ? [] : [deliveryFailure]),
                ],
                'Native sandbox termination was not confirmed by its runner.',
              ));
              return;
            }
            void verifyClosedBoundary(child.exitCode, child.signalCode, deliveryFailure).then(
              () => {
                phases.set(child, 'terminal');
                finish();
              },
              (error: unknown) => finish(new AggregateError(
                [
                  new Error(
                    `Native sandbox did not attest Job drain within `
                    + `${terminationBudgetMs} ms.`,
                  ),
                  error,
                ],
                'Native sandbox termination was not confirmed by its runner.',
              )),
            );
          },
          (error: unknown) => finish(new AggregateError(
            [
              new Error(
                `Native sandbox did not attest Job drain within `
                + `${terminationBudgetMs} ms.`,
              ),
              ...(deliveryFailure === undefined ? [] : [deliveryFailure]),
              error,
            ],
            'Native sandbox termination and emergency cleanup both failed.',
          )),
        );
      };
      const onTerminationBudgetExpired = (): void => {
        if (!preResume) {
          startEmergencyCleanup();
          return;
        }
        void verifyLaunchRecord(resumeRecordPath).then(
          () => {
            if (settled || emergencyStarted) return;
            terminationBudgetMs = WINDOWS_V2_TERMINATION_ATTESTATION_MS;
            const remaining = Math.max(
              0,
              terminationBudgetMs - (Date.now() - terminationStartedAt),
            );
            timer = setTimeout(startEmergencyCleanup, remaining);
            timer.unref();
          },
          (error: unknown) => {
            if (!isFileSystemError(error, 'ENOENT')) {
              deliveryFailure ??= error instanceof Error ? error : new Error(String(error));
            }
            startEmergencyCleanup();
          },
        );
      };
      timer = setTimeout(onTerminationBudgetExpired, terminationBudgetMs);
      timer.unref();
      child.once('close', onClose);
      child.once('error', onChildError);
      stdin.on('error', onStdinError);
      stdin.end(
        phases.get(child) === undefined
          ? undefined
          : encodeWindowsSandboxV2ControlFrame('terminate'),
        (error?: Error | null) => {
          if (error !== null && error !== undefined) deliveryFailure ??= error;
        },
      );
    });
    terminations.set(child, termination);
    terminalObservation = termination;
    void termination.catch(() => undefined);
    return termination;
  };

  return {
    validateStart,
    closeInput,
    attestStart,
    terminate,
    getPreStartUnavailableDiagnostic: () => preStartUnavailableDiagnostic,
    getDegradedReadRoots: () => degradedReadRoots,
    shouldRetireBrokerAfterStartFailure: () => retireBrokerAfterStartFailure,
    async waitForTerminalObservation() {
      const active = terminalObservation;
      if (active === undefined) {
        await verifyTerminalRecord();
        return;
      }
      await active;
    },
  };
}

function closeNativeSandboxInput(
  child: ReturnType<typeof spawn>,
  prefix: Uint8Array | undefined,
  signal: AbortSignal | undefined,
  deadlineAt: number,
): Promise<void> {
  const stdin = child.stdin;
  if (stdin === null) {
    return Promise.reject(new Error('Native sandbox bootstrap pipe was not created.'));
  }
  if (signal?.aborted) return Promise.reject(sandboxAbortError(signal));
  if (Date.now() >= deadlineAt) {
    return Promise.reject(new Error('Native sandbox bootstrap delivery timed out.'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error('Native sandbox bootstrap delivery timed out.')),
      Math.max(0, deadlineAt - Date.now()),
    );
    timer.unref();
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onError = (): void => finish(new Error('Native sandbox bootstrap delivery failed.'));
    const onAbort = (): void => {
      if (signal !== undefined) finish(sandboxAbortError(signal));
    };
    const onClose = (): void => {
      stdin.off('error', onError);
      if (!settled) finish(new Error('Native sandbox bootstrap pipe closed before delivery completed.'));
    };
    // Keep observing errors until the stream actually closes. An end callback can
    // run before a later EPIPE is emitted when the native host exits during the
    // final flush; removing the listener at that callback would turn a request
    // failure into an uncaught process-level exception.
    stdin.on('error', onError);
    stdin.once('close', onClose);
    stdin.once('finish', () => finish());
    signal?.addEventListener('abort', onAbort, { once: true });
    if (prefix === undefined) stdin.end();
    else stdin.end(prefix);
  });
}

async function runBrokerResult(
  request: SandboxBrokerRequest,
  signal?: AbortSignal,
  timeoutMs = SCRIPT_TIMEOUT_MS,
  maxOutputBytes = MAX_OUTPUT_BYTES,
): Promise<SandboxBrokerResult> {
  rejectWindowsLegacyAsrtFilesystemBackend();
  const controlled = encodeControlledBrokerRequest({
    ...request,
    bootstrapCommand: request.bootstrapCommand ?? sandboxJavaScriptCommand(),
  });
  const args = process.env.KODAX_BUNDLED === 'true'
    ? ['__asrt-broker']
    : ['--input-type=module', '-e', asrtBrokerSource(), ASRT_MODULE_URL!];
  const launch = prepareInternalNodeLaunch({
    args,
    env: sanitizedEnvironment(),
    isElectron: process.versions.electron !== undefined,
  });
  const child = spawn(process.execPath, launch.args, {
    cwd: request.cwd,
    env: launch.env,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  rememberChildProcessTree(child);
  const collecting = collectProcess(child, signal, timeoutMs, maxOutputBytes);
  const control = collectSandboxBrokerControl(child).then(
    (output) => ({ output, failure: undefined }),
    (error: unknown) => ({ output: new Uint8Array(), failure: errorText(error) }),
  );
  try {
    await closeNativeSandboxInput(
      child,
      controlled.payload,
      signal,
      Date.now() + timeoutMs,
    );
  } catch (error: unknown) {
    child.kill('SIGTERM');
    await Promise.allSettled([collecting, control]);
    throw error;
  }
  const [result, controlResult] = await Promise.all([collecting, control]);
  return {
    ...result,
    ...(controlResult.failure === undefined
      ? {}
      : { controlFailure: controlResult.failure }),
    controlInvocationId: controlled.invocationId,
    controlOutput: controlResult.output,
    expectedBackend: controlled.request.observationBackend ?? 'unsupported',
  };
}

export async function runBroker(request: SandboxBrokerRequest, signal?: AbortSignal): Promise<string> {
  let result: SandboxProcessResult;
  if (process.platform === 'win32') {
    const deadlineAt = Date.now() + SCRIPT_TIMEOUT_MS;
    const prepared = await prepareWindowsV2Invocation({
      shellPolicy: request.config,
      executable: request.command,
      args: request.args,
      cwd: request.cwd,
      env: request.env,
      endpoints: request.endpoints,
      allowAllNetwork: request.allowAllNetwork === true,
      signal,
      deadlineAt,
    });
    if (prepared === undefined) throw new Error('Windows native sandbox invocation was not prepared.');
    if (prepared.processControl === undefined) {
      throw new Error('Windows native sandbox invocation has no persistent process control.');
    }
    const processControl = prepared.processControl;
    const child = spawn(prepared.executable, [...prepared.args], {
      cwd: request.cwd,
      env: prepared.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rememberChildProcessTree(child);
    let executionFailure: unknown;
    try {
      const collecting = collectProcess(
        child,
        signal,
        Math.max(1, deadlineAt - Date.now()),
        MAX_OUTPUT_BYTES,
        true,
        processControl,
      );
      // The native host can close while bootstrap delivery is still draining.
      // Observe collection immediately so that its early rejection cannot reach
      // the process-level unhandledRejection hook before the delivery branch joins it.
      void collecting.catch(() => undefined);
      try {
        await processControl.closeInput(child, signal, deadlineAt);
      } catch (deliveryError: unknown) {
        let finalError = deliveryError;
        try {
          await processControl.terminate(child);
        } catch (terminationError: unknown) {
          finalError = new AggregateError(
            [deliveryError, terminationError],
            'Native sandbox bootstrap and termination both failed.',
          );
        }
        await collecting.catch(() => undefined);
        throw finalError;
      }
      const collected = await collecting;
      result = collected;
    } catch (error: unknown) {
      executionFailure = error;
      throw error;
    } finally {
      try {
        await prepared.cleanup({ execution: 'started_or_unknown' });
      } catch (cleanupError: unknown) {
        if (executionFailure !== undefined) {
          throw new AggregateError(
            [executionFailure, cleanupError],
            'Sandboxed Skill execution and cleanup both failed.',
          );
        }
        throw cleanupError;
      }
    }
  } else {
    result = await runBrokerResult(request, signal);
  }
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`Sandboxed Skill script failed (${result.exitCode}): ${detail}`);
  }
  return result.stdout;
}

async function workspaceSource(root: string, relative: string): Promise<string> {
  const realRoot = await realpath(root);
  const candidate = path.resolve(root, canonicalRelative(relative, 'Skill script input'));
  const resolved = await realpath(candidate);
  if (!isInside(realRoot, resolved) || isSecretPath(path.relative(realRoot, resolved))) {
    throw new Error('Skill script input is outside the permitted workspace surface.');
  }
  if (!(await stat(resolved)).isFile()) throw new Error('Skill script inputs must be files.');
  return resolved;
}

async function workspaceTarget(root: string, relative: string): Promise<string> {
  const realRoot = await realpath(root);
  const candidate = path.resolve(root, canonicalRelative(relative, 'Skill script output target'));
  if (!isInside(path.resolve(root), candidate) || isSecretPath(path.relative(path.resolve(root), candidate))) {
    throw new Error('Skill script output target is outside the permitted workspace surface.');
  }
  await mkdir(path.dirname(candidate), { recursive: true });
  if (!isInside(realRoot, await realpath(path.dirname(candidate)))) throw new Error('Skill script output target escapes through a symlink.');
  try { await stat(candidate); throw new Error('Skill script output target already exists.'); }
  catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return candidate;
}

export async function stageInputFiles(root: string, stage: string, input: KodaXSkillScriptRunInput, access: CreateSkillScriptRunnerInput['workspaceAccess']): Promise<void> {
  if (input.inputs.length > 0 && access === 'none') throw new Error('Skill script inputs require workspace read access.');
  for (const item of input.inputs) {
    const source = await workspaceSource(root, item.path);
    const relative = canonicalRelative(item.as ?? path.basename(source), 'Skill script staged input');
    const target = path.resolve(stage, 'inputs', ...relative.split('/'));
    if (!isInside(path.join(stage, 'inputs'), target)) throw new Error('Skill script staged input escapes staging.');
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(source, target);
  }
}

export async function promoteOutputs(
  root: string,
  stage: string,
  input: KodaXSkillScriptRunInput,
  access: CreateSkillScriptRunnerInput['workspaceAccess'],
  workspaceByteLimit?: number,
): Promise<string[]> {
  if (input.outputs.length > 0 && access !== 'write') throw new Error('Skill script outputs require workspace write access.');
  const promoted: string[] = [];
  for (const item of input.outputs) {
    const relative = canonicalRelative(item.path, 'Skill script staged output');
    const source = path.resolve(stage, 'outputs', ...relative.split('/'));
    const realSource = await realpath(source);
    if (!isInside(path.join(stage, 'outputs'), realSource)
      || (await lstat(source)).isSymbolicLink()
      || !(await stat(source)).isFile()) {
      throw new Error(`Skill script did not produce output "${relative}".`);
    }
    const target = await workspaceTarget(root, item.target);
    if (workspaceByteLimit !== undefined
      && directorySize(root, true) + (await stat(source)).size > workspaceByteLimit) {
      throw new Error('Skill script outputs would exceed the remote workspace byte quota.');
    }
    await copyFile(source, target, constants.COPYFILE_EXCL);
    promoted.push(path.relative(root, target));
  }
  return promoted;
}

function directorySize(root: string, skipScriptStaging = false): number {
  let total = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (skipScriptStaging && entry.name === '.kodax-a2a-script') continue;
    if (entry.isSymbolicLink()) continue;
    const item = path.join(root, entry.name);
    if (entry.isDirectory()) total += directorySize(item);
    else if (entry.isFile()) total += statSync(item).size;
  }
  return total;
}

async function runWindowsV2Sandboxed(
  input: KodaXSandboxRunInput,
  cwd: string,
  env: NodeJS.ProcessEnv,
  network: KodaXSandboxNetworkPolicy,
  endpoints: readonly SandboxEndpoint[],
): Promise<SandboxProcessResult> {
  const deadlineAt = Date.now() + (input.timeoutMs ?? SCRIPT_TIMEOUT_MS);
  const targetLaunch = input.command === process.execPath
    ? prepareInternalNodeLaunch({
        args: input.args ?? [],
        env,
        isElectron: process.versions.electron !== undefined,
      })
    : { args: [...(input.args ?? [])], env };
  const shellPolicy: SandboxRuntimeConfig = {
    network: {
      allowedDomains: [],
      deniedDomains: [],
      strictAllowlist: network.mode === 'deny',
      allowUnixSockets: [],
      allowAllUnixSockets: false,
      allowLocalBinding: false,
    },
    filesystem: {
      allowRead: normalizedSandboxPaths(input.filesystem.allowRead, cwd),
      allowWrite: normalizedSandboxPaths(input.filesystem.allowWrite, cwd),
      denyRead: normalizedSandboxPaths(input.filesystem.denyRead, cwd),
      denyWrite: normalizedSandboxPaths(input.filesystem.denyWrite, cwd),
    },
  };
  const prepared = await prepareWindowsV2Invocation({
    shellPolicy,
    executable: input.command,
    args: targetLaunch.args,
    cwd,
    env: targetLaunch.env,
    endpoints,
    allowAllNetwork: network.mode === 'allow',
    signal: input.signal,
    deadlineAt,
  });
  if (prepared === undefined) throw new Error('Windows native sandbox invocation was not prepared.');
  let cleanupExecution: 'not_started' | 'started_or_unknown' = 'not_started';
  let executionFailure: unknown;
  let nativeHostFailure: Error | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    if (prepared.processControl === undefined) {
      throw new Error('Windows native sandbox invocation has no persistent process control.');
    }
    const processControl = prepared.processControl;
    await processControl.validateStart?.();
    child = spawn(prepared.executable, [...prepared.args], {
      cwd,
      env: prepared.env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments === true,
    });
    cleanupExecution = 'started_or_unknown';
    rememberChildProcessTree(child);
    const result = collectProcess(
      child,
      input.signal,
      Math.max(1, deadlineAt - Date.now()),
      input.maxOutputBytes ?? MAX_OUTPUT_BYTES,
      true,
      processControl,
    );
    // Controller/host loss may reject collection before closeInput finishes its
    // bounded stderr drain. Attach the observer now; the authoritative await and
    // error propagation remain below.
    void result.catch(() => undefined);
    try {
      await processControl.closeInput(child, input.signal, deadlineAt);
    } catch (deliveryError: unknown) {
      let finalError = deliveryError;
      try {
        await processControl.terminate(child);
      } catch (terminationError: unknown) {
        finalError = new AggregateError(
          [deliveryError, terminationError],
          'Native sandbox bootstrap and termination both failed.',
        );
      }
      await result.catch(() => undefined);
      throw finalError;
    }
    const start = await processControl.attestStart?.(child, input.signal, deadlineAt);
    if (start?.state === 'pre_start_unavailable') {
      cleanupExecution = 'not_started';
      throw new Error(start.diagnostic);
    }
    const collected = await result;
    if (collected.exitCode !== 0) {
      const internalDiagnostic = collected.stderr
        .split(/\r?\n/u)
        .filter((line) => line.startsWith('kodax-windows-sandbox protocol '))
        .slice(-4)
        .join('\n');
      nativeHostFailure = new Error(
        internalDiagnostic.length > 0
          ? internalDiagnostic
          : `Windows native sandbox host exited with code ${collected.exitCode}.`,
      );
    }
    return collected;
  } catch (error: unknown) {
    executionFailure = error;
    emitKodaXDiagnostic({
      source: 'sandbox:windows-v2',
      level: 'warn',
      message: 'Windows native sandbox command failed.',
      detail: {
        phase: cleanupExecution === 'not_started' ? 'target-start' : 'target-execution',
        protocol: WINDOWS_SANDBOX_V2_PROTOCOL,
        error,
      },
    });
    if (child !== undefined && prepared.processControl !== undefined) {
      try {
        await prepared.processControl.terminate(child);
      } catch (terminationError: unknown) {
        executionFailure = new AggregateError(
          [error, terminationError],
          'Windows native sandbox execution and termination both failed.',
        );
      }
    }
    throw executionFailure;
  } finally {
    try {
      await prepared.cleanup({ execution: cleanupExecution });
    } catch (cleanupError: unknown) {
      if (executionFailure !== undefined) {
        throw new AggregateError(
          [executionFailure, cleanupError],
          'Windows native sandbox execution and cleanup both failed.',
        );
      }
      if (nativeHostFailure !== undefined) {
        throw new AggregateError(
          [nativeHostFailure, cleanupError],
          'Windows native sandbox host and cleanup both failed.',
        );
      }
      throw cleanupError;
    }
  }
}

/**
 * Public SDK executor. An unavailable sandbox is returned as structured state;
 * this function never runs the command without containment.
 */
export async function runKodaXSandboxed(
  input: KodaXSandboxRunInput,
): Promise<KodaXSandboxRunResult> {
  if (!input.command.trim()) throw new Error('Sandbox command must not be empty.');
  if (input.timeoutMs !== undefined && (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0)) {
    throw new Error('Sandbox timeoutMs must be a positive finite number.');
  }
  if (
    input.maxOutputBytes !== undefined
    && (!Number.isSafeInteger(input.maxOutputBytes) || input.maxOutputBytes <= 0)
  ) {
    throw new Error('Sandbox maxOutputBytes must be a positive safe integer.');
  }
  const cwd = path.resolve(input.cwd);
  const protectedTextStateRoots = process.platform === 'win32'
    ? []
    : trustedTextNativeArtifactStateRoots();
  const normalizedFilesystem = {
    allowRead: normalizedSandboxPaths(input.filesystem.allowRead, cwd),
    allowWrite: normalizedSandboxPaths(input.filesystem.allowWrite, cwd),
    denyRead: normalizedSandboxPaths(input.filesystem.denyRead, cwd),
    denyWrite: normalizedSandboxPaths(input.filesystem.denyWrite, cwd),
  };
  if (process.platform === 'win32' && (normalizedFilesystem.denyRead?.length ?? 0) > 0) {
    const diagnostic = 'Per-command Windows denyRead is unsupported by the WRITE_RESTRICTED backend.';
    return {
      status: 'unavailable',
      sandboxed: false,
      reason: 'unsupported_policy',
      diagnostic,
      doctor: {
        ready: false,
        platform: process.platform,
        version: KODAX_ASRT_VERSION,
        diagnostics: [diagnostic],
        setupRequired: false,
      },
    };
  }
  if (process.platform === 'win32') {
    assertWindowsSandboxControlStateNotDirectlyAccessible(normalizedFilesystem);
  }
  if (process.platform !== 'win32') {
    assertTrustedTextNativeStateNotDirectlyReadable(normalizedFilesystem.allowRead);
  }
  assertTrustedTextNativeStateNotDirectlyWritable(normalizedFilesystem.allowWrite);
  const protectedFilesystem = {
    ...normalizedFilesystem,
    denyRead: [
      ...(normalizedFilesystem.denyRead ?? []),
      ...protectedTextStateRoots,
    ],
    denyWrite: [
      ...(normalizedFilesystem.denyWrite ?? []),
      ...protectedTextStateRoots,
    ],
  };
  const network = input.network ?? { mode: 'deny' };
  const endpoints = sdkSandboxEndpoints(network);
  let doctor = await doctorSandboxRuntime();
  if (process.platform === 'win32' && !doctor.ready) {
    let provisioningFailure: unknown;
    try {
      const runner = await prepareWindowsSandboxRunner(normalizedFilesystem.allowWrite, true);
      const user = getWindowsSandboxUserStatus({ srtWin: runner.srtWin });
      if (user.groupSid !== undefined) {
        await prepareWindowsShellArtifact(user.groupSid, normalizedFilesystem.allowWrite);
      }
    } catch (error: unknown) {
      provisioningFailure = error;
    }
    doctor = await doctorSandboxRuntime({ refresh: true });
    if (provisioningFailure !== undefined) {
      doctor = {
        ...doctor,
        ready: false,
        setupRequired: true,
        diagnostics: [errorText(provisioningFailure), ...doctor.diagnostics],
      };
    }
  }
  if (!doctor.ready) {
    return {
      status: 'unavailable',
      sandboxed: false,
      doctor,
      reason: 'doctor_not_ready',
    };
  }
  const env = mergeSandboxEnvironment(
    input.inheritEnvironment !== false ? process.env : sanitizedEnvironment(),
    input.env ?? {},
  );
  if (process.platform === 'win32') {
    const result = await runWindowsV2Sandboxed(
      { ...input, filesystem: protectedFilesystem },
      cwd,
      env,
      network,
      endpoints,
    );
    return {
      status: 'completed',
      sandboxed: true,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }
  const request: SandboxBrokerRequest = {
    config: withPreparedWindowsRunner({
      network: {
        allowedDomains: [],
        deniedDomains: [],
        strictAllowlist: network.mode === 'deny',
        allowUnixSockets: [],
        allowAllUnixSockets: false,
        allowLocalBinding: false,
      },
      filesystem: {
        allowRead: normalizedSandboxPaths(protectedFilesystem.allowRead, cwd),
        allowWrite: normalizedSandboxPaths(protectedFilesystem.allowWrite, cwd),
        denyRead: normalizedSandboxPaths(protectedFilesystem.denyRead, cwd),
        denyWrite: normalizedSandboxPaths(protectedFilesystem.denyWrite, cwd),
      },
    }),
    command: input.command,
    args: input.args ?? [],
    cwd,
    env,
    endpoints,
    allowAllNetwork: network.mode === 'allow',
    observationBackend: sandboxRuntimeCapability().backend,
    targetStartedMarker: `\0KODAX_ASRT_TARGET_STARTED:${randomUUID()}\0\n`,
  };
  const result = await runBrokerResult(
    request,
    input.signal,
    input.timeoutMs ?? SCRIPT_TIMEOUT_MS,
    input.maxOutputBytes ?? MAX_OUTPUT_BYTES,
  );
  let observation: SandboxBrokerControlObservation | undefined;
  let controlFailure: unknown = result.controlFailure;
  if (controlFailure === undefined) {
    try {
      observation = parseSandboxBrokerControl(
        result.controlOutput,
        result.controlInvocationId,
        result.expectedBackend,
      );
    } catch (error: unknown) {
      controlFailure = error;
    }
  }
  if (observation?.state === 'not_started') {
    const diagnostic = [
      observation.diagnostic,
      result.stderr.trim(),
    ].filter((value): value is string => value !== undefined && value !== '')
      .join(' ')
      .slice(0, 4096) || 'The sandbox backend exited before target-start attestation.';
    return {
      status: 'unavailable',
      sandboxed: false,
      reason: 'backend_launch_failed',
      diagnostic,
      doctor: {
        ...doctor,
        ready: false,
        setupRequired: true,
        diagnostics: [...doctor.diagnostics, diagnostic],
      },
    };
  }
  if (observation?.state !== 'applied') {
    const diagnostic = [
      controlFailure === undefined ? undefined : errorText(controlFailure),
      result.stderr.trim(),
    ].filter((value): value is string => value !== undefined && value !== '')
      .join(' ')
      .slice(0, 4096) || 'Sandbox target execution could not be attested; do not retry blindly.';
    return {
      status: 'execution_uncertain',
      sandboxed: false,
      reason: 'attestation_failed',
      diagnostic,
      doctor,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }
  return {
    status: 'completed',
    sandboxed: true,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Explicit/post-setup execution proof. Ordinary command admission stays verify-only. */
export async function doctorSandboxExecution(
  _options: { readonly refresh?: boolean } = {},
): Promise<SandboxRuntimeDoctorResult> {
  const doctor = await doctorSandboxRuntime({ refresh: true });
  if (!doctor.ready && process.platform !== 'win32') return doctor;
  const command = workspaceShellExecutable();
  // The probe proves account, token and process start, not the host's cwd. A per-user
  // install directory can be closed to the sandbox account (Issue 456), while the
  // shell's own directory must be reachable for the probe to run at all.
  const cwd = process.platform === 'win32' ? path.dirname(command) : process.cwd();
  const args = process.platform === 'win32'
    ? ['/d', '/s', '/c', 'whoami']
    : ['-c', 'id -u'];
  const config = workspaceShellCommandSandboxConfig(
    cwd,
    undefined,
    undefined,
    undefined,
    workspaceShellRuntimeReadScopes(process.env, command),
  );
  try {
    const result = await runKodaXSandboxed({
      command,
      args,
      cwd,
      filesystem: {
        allowRead: config.filesystem.allowRead ?? [],
        allowWrite: [],
        denyRead: config.filesystem.denyRead,
        denyWrite: [],
      },
      network: { mode: 'deny' },
      timeoutMs: WINDOWS_V2_LAUNCH_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
    });
    if (result.status === 'completed' && result.exitCode === 0) {
      return doctorSandboxRuntime({ refresh: true });
    }
    const resultDoctor = result.status === 'completed' ? doctor : result.doctor;
    const diagnostic = result.status === 'completed'
      ? `Sandbox identity probe exited with code ${String(result.exitCode)}.`
      : result.diagnostic
        ?? (result.doctor.diagnostics.join(' ') || 'Sandbox target start was not proven.');
    return {
      ...resultDoctor,
      ready: false,
      setupRequired: true,
      diagnostics: [...resultDoctor.diagnostics, `Sandbox launch probe failed: ${diagnostic}`],
    };
  } catch (error: unknown) {
    return {
      ...doctor,
      ready: false,
      setupRequired: true,
      diagnostics: [...doctor.diagnostics, `Sandbox launch probe failed: ${errorText(error)}`],
    };
  }
}

function sandboxRunnerPreparationTimeoutError(): Error {
  const error = new Error('Sandbox runner preparation timed out.');
  error.name = 'TimeoutError';
  return error;
}

function throwIfSandboxRunnerPreparationStopped(
  signal?: AbortSignal,
  deadlineAt?: number,
): void {
  if (signal?.aborted) throw new DOMException('Operation aborted', 'AbortError');
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw sandboxRunnerPreparationTimeoutError();
  }
}

function waitForSandboxRunnerPreparation<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<T> {
  throwIfSandboxRunnerPreparationStopped(signal, deadlineAt);
  if (signal === undefined && deadlineAt === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      action();
    };
    const onAbort = (): void => {
      finish(() => reject(new DOMException('Operation aborted', 'AbortError')));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    if (deadlineAt !== undefined) {
      timer = setTimeout(() => {
        finish(() => reject(sandboxRunnerPreparationTimeoutError()));
      }, Math.max(0, deadlineAt - Date.now()));
      timer.unref();
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

function windowsNetworkBrokerEntryArgs(initFile: string): string[] {
  if (process.env.KODAX_BUNDLED === 'true') {
    return ['__asrt-windows-network-broker', initFile];
  }
  if (import.meta.url.endsWith('.ts')) {
    return [
      '--import',
      pathToFileURL(moduleRequire.resolve('tsx')).href,
      fileURLToPath(new URL('../sandbox-network-broker-entry.ts', import.meta.url)),
      initFile,
    ];
  }
  const currentDirectory = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(currentDirectory) === 'sandbox' && path.basename(fileURLToPath(import.meta.url)) === 'windows-v2-runtime.js') {
    return [path.join(path.dirname(currentDirectory), 'sandbox-network-broker-entry.js'), initFile];
  }
  const distributionDirectory = path.basename(currentDirectory) === 'chunks'
    ? path.dirname(currentDirectory)
    : currentDirectory;
  return [path.join(distributionDirectory, 'sandbox-network-broker.js'), initFile];
}

async function readWindowsNetworkBrokerReady(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<WindowsNetworkBrokerReady> {
  const control = child.stdio[3];
  if (!control) throw new Error('Windows network broker control pipe was not created.');
  return new Promise<WindowsNetworkBrokerReady>((resolve, reject) => {
    let settled = false;
    let buffered = Buffer.alloc(0);
    let timer: NodeJS.Timeout | undefined;
    const finish = (action: () => void): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      control.removeListener('data', onData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      action();
    };
    const onAbort = (): void => finish(() => reject(
      signal?.reason ?? new DOMException('Operation aborted', 'AbortError'),
    ));
    const onError = (error: Error): void => finish(() => reject(error));
    const onExit = (code: number | null): void => finish(() => reject(new Error(
      `Windows network broker exited ${String(code)} before readiness.`,
    )));
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 1024 * 1024) {
        finish(() => reject(new Error('Windows network broker readiness exceeded 1 MiB.')));
        return;
      }
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      try {
        const ready = JSON.parse(buffered.subarray(0, newline).toString('utf8')) as unknown;
        if (ready === null || typeof ready !== 'object' || (ready as { version?: unknown }).version !== 1) {
          throw new Error('Windows network broker returned an incompatible response.');
        }
        finish(() => resolve(ready as WindowsNetworkBrokerReady));
      } catch (error: unknown) {
        finish(() => reject(error));
      }
    };
    control.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (deadlineAt !== undefined) {
      timer = setTimeout(
        () => finish(() => reject(sandboxRunnerPreparationTimeoutError())),
        Math.max(0, deadlineAt - Date.now()),
      );
      timer.unref();
    }
  });
}

async function stopWindowsNetworkBroker(
  child: ReturnType<typeof spawn>,
  exit: Promise<WindowsNetworkBrokerExit>,
  stderrTail: () => string,
): Promise<void> {
  const assertCleanExit = (outcome: WindowsNetworkBrokerExit): void => {
    if (outcome.error !== undefined || outcome.code !== 0 || outcome.signal !== null) {
      const diagnostic = stderrTail().trim();
      throw new Error(
        `Windows network broker exited without a clean cleanup result `
        + `(code ${String(outcome.code)}, signal ${String(outcome.signal)})`
        + (diagnostic === '' ? '.' : `: ${diagnostic}`),
        outcome.error === undefined ? undefined : { cause: outcome.error },
      );
    }
  };
  if (child.exitCode !== null || child.signalCode !== null) {
    assertCleanExit(await exit);
    return;
  }
  await new Promise<void>((resolve) => {
    const stdin = child.stdin;
    if (stdin === null || stdin.destroyed) {
      resolve();
      return;
    }
    const finish = (): void => resolve();
    stdin.once('error', finish);
    stdin.end(finish);
  });
  const graceful = await Promise.race([
    exit.then((outcome) => ({ graceful: true as const, outcome })),
    new Promise<false>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5_000);
      timer.unref();
    }),
  ]);
  if (graceful !== false) {
    assertCleanExit(graceful.outcome);
    return;
  }
  const termination = await killChildProcessTree(child, { forceMs: 500, taskkillMs: 500 });
  if (termination.status === 'unknown') {
    throw new Error('Windows network broker process-tree termination was not confirmed.');
  }
  await exit;
  throw new Error('Windows network broker did not exit within its graceful cleanup budget.');
}

function normalizedWindowsNetworkBrokerRequest(
  request: WindowsNetworkBrokerRequest,
): WindowsNetworkBrokerRequest {
  return {
    ...request,
    srtWinPath: path.resolve(request.srtWinPath),
    srtWinSha256: request.srtWinSha256.toLowerCase(),
    controllerExecutable: path.resolve(request.controllerExecutable),
    controllerSha256: request.controllerSha256.toLowerCase(),
    endpoints: [...request.endpoints]
      .map(({ host, port }) => ({ host: host.toLowerCase(), port }))
      .sort((left, right) => (
        left.host.localeCompare(right.host) || left.port - right.port
      ))
      .filter((endpoint, index, endpoints) => (
        index === 0
        || endpoint.host !== endpoints[index - 1]!.host
        || endpoint.port !== endpoints[index - 1]!.port
      )),
  };
}

function canonicalWindowsNetworkBrokerValue(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Windows network broker policy number is invalid.');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalWindowsNetworkBrokerValue(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => (
      `${JSON.stringify(key)}:${canonicalWindowsNetworkBrokerValue(item)}`
    )).join(',')}}`;
  }
  throw new Error('Windows network broker policy contains an unsupported value.');
}

function windowsNetworkBrokerKey(request: WindowsNetworkBrokerRequest): string {
  const normalized = normalizedWindowsNetworkBrokerRequest(request);
  // With filesystem authority disabled, ASRT uses cwd only for safe.directory.
  // KodaX replaces that environment per native target, so cwd is deliberately
  // excluded while every network/account authority input remains in the key.
  const serialized = canonicalWindowsNetworkBrokerValue({
    version: normalized.version,
    setupGenerationNonce: normalized.setupGenerationNonce,
    config: normalized.config,
    srtWinPath: path.resolve(normalized.srtWinPath).toLowerCase(),
    srtWinSha256: normalized.srtWinSha256,
    controllerExecutable: normalized.controllerExecutable.toLowerCase(),
    controllerSha256: normalized.controllerSha256,
    controllerProtocol: normalized.controllerProtocol,
    expectedSandboxUserSid: normalized.expectedSandboxUserSid.toUpperCase(),
    expectedSandboxGroupSid: normalized.expectedSandboxGroupSid.toUpperCase(),
    endpoints: normalized.endpoints,
    allowAllNetwork: normalized.allowAllNetwork,
  });
  return createHash('sha256').update(serialized).digest('hex');
}

function createWindowsNetworkBrokerState(
  key: string,
  request: WindowsNetworkBrokerRequest,
  controlDirectory: string,
): WindowsNetworkBrokerState {
  let markStarted = (): void => undefined;
  const state: WindowsNetworkBrokerState = {
    key,
    requestFile: path.join(
      controlDirectory,
      `windows-network-${process.pid}-${randomUUID()}.json`,
    ),
    started: new Promise<void>((resolve) => { markStarted = resolve; }),
    markStarted: () => markStarted(),
    references: 0,
    failed: false,
    lastUsed: 0,
    stopRequested: false,
    stderrTail: Buffer.alloc(0),
  };
  windowsNetworkBrokerLiveStates.add(state);
  state.ready = (async () => {
    try {
      await writeFile(state.requestFile, JSON.stringify(request), { flag: 'wx', mode: 0o600 });
      if (state.stopRequested) throw new Error('Windows network broker start was cancelled.');
      const launch = prepareInternalNodeLaunch({
        args: windowsNetworkBrokerEntryArgs(state.requestFile),
        env: sanitizedEnvironment(),
        isElectron: process.versions.electron !== undefined,
      });
      const child = spawn(process.execPath, launch.args, {
        cwd: controlDirectory,
        env: launch.env,
        shell: false,
        stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      state.child = child;
      rememberChildProcessTree(child);
      state.markStarted();
      child.stderr?.on('data', (chunk: Buffer) => {
        state.stderrTail = Buffer.concat([state.stderrTail, chunk]).subarray(-16 * 1024);
      });
      state.exit = new Promise<WindowsNetworkBrokerExit>((resolve) => {
        let processError: Error | undefined;
        child.once('error', (error) => { processError = error; });
        child.once('close', (code, signal) => resolve({
          code,
          signal,
          ...(processError === undefined ? {} : { error: processError }),
        }));
      });
      if (state.references === 0) setWindowsNetworkBrokerReferenced(state, false);
      child.on('error', (error) => {
        emitKodaXDiagnostic({
          source: 'sandbox:windows-v2',
          level: 'warn',
          message: 'Shared Windows network broker process failed.',
          detail: error,
        });
      });
      child.once('close', () => {
        windowsNetworkBrokerLiveStates.delete(state);
        if (state.stopping === undefined && windowsNetworkBrokers.get(key) === state) {
          windowsNetworkBrokers.delete(key);
        }
      });
      child.once('exit', (code, signal) => {
        if (!state.stopRequested && (code !== 0 || signal !== null)) {
          retireWindowsNetworkBrokerState(state);
          emitKodaXDiagnostic({
            source: 'sandbox:windows-v2',
            level: 'warn',
            message: 'Shared Windows network broker exited unexpectedly.',
            detail: state.stderrTail.toString('utf8').trim()
              || `code ${String(code)}, signal ${String(signal)}`,
          });
        }
      });
      let ready: WindowsNetworkBrokerReady;
      try {
        ready = await readWindowsNetworkBrokerReady(
          child,
          undefined,
          Date.now() + WINDOWS_V2_LAUNCH_PHASE_TIMEOUT_MS,
        );
      } catch (error: unknown) {
        const diagnostic = state.stderrTail.toString('utf8').trim();
        throw new Error(
          diagnostic === ''
            ? 'Windows network broker failed before readiness.'
            : `Windows network broker failed before readiness: ${diagnostic}`,
          { cause: error },
        );
      }
      if (!ready.ok) throw new Error(ready.error);
      return ready;
    } finally {
      state.markStarted();
    }
  })().catch((error: unknown) => {
    retireWindowsNetworkBrokerState(state);
    throw error;
  });
  void state.ready.catch(() => undefined);
  return state;
}

export async function stopSharedWindowsNetworkBroker(state: WindowsNetworkBrokerState): Promise<void> {
  if (state.stopping !== undefined) return state.stopping;
  if (state.idleTimer !== undefined) {
    clearTimeout(state.idleTimer);
    state.idleTimer = undefined;
  }
  state.stopRequested = true;
  state.stopping = (async () => {
    await state.started;
    setWindowsNetworkBrokerReferenced(state, true);
    const results = await Promise.allSettled([
      ...(state.child === undefined || state.exit === undefined
        ? []
        : [stopWindowsNetworkBroker(
            state.child,
            state.exit,
            () => state.stderrTail.toString('utf8'),
          )]),
      rm(state.requestFile, { force: true }),
    ]);
    const failures = results.flatMap((result) => (
      result.status === 'rejected' ? [result.reason] : []
    ));
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Shared Windows network broker cleanup failed.');
    }
  })().finally(() => {
    if (state.child === undefined) windowsNetworkBrokerLiveStates.delete(state);
    setWindowsNetworkBrokerReferenced(state, false);
    if (windowsNetworkBrokers.get(state.key) === state) {
      windowsNetworkBrokers.delete(state.key);
    }
  });
  return state.stopping;
}

async function releaseWindowsNetworkBrokerState(
  state: WindowsNetworkBrokerState,
  retire = false,
): Promise<void> {
  if (retire) retireWindowsNetworkBrokerState(state);
  state.references = Math.max(0, state.references - 1);
  if (state.references !== 0) return;
  setWindowsNetworkBrokerReferenced(state, false);
  touchWindowsNetworkBroker(state);
  if (state.failed) {
    await stopSharedWindowsNetworkBroker(state);
    return;
  }
  state.idleTimer = setTimeout(() => {
    state.idleTimer = undefined;
    if (state.references !== 0 || state.stopping !== undefined) return;
    void stopSharedWindowsNetworkBroker(state).catch((error: unknown) => {
      emitKodaXDiagnostic({
        source: 'sandbox:windows-v2',
        level: 'warn',
        message: 'Idle Windows network broker cleanup failed.',
        detail: error,
      });
    });
  }, WINDOWS_NETWORK_BROKER_IDLE_GRACE_MS);
  state.idleTimer.unref();
}

async function acquireWindowsNetworkBroker(
  request: WindowsNetworkBrokerRequest,
  controlDirectory: string,
  signal?: AbortSignal,
  deadlineAt?: number,
): Promise<WindowsNetworkBrokerLease> {
  const normalized = normalizedWindowsNetworkBrokerRequest(request);
  const key = windowsNetworkBrokerKey(normalized);
  while (true) {
    let state = windowsNetworkBrokers.get(key);
    if (state?.stopping !== undefined) {
      await waitForSandboxRunnerPreparation(state.stopping, signal, deadlineAt);
      continue;
    }
    if (state?.failed) {
      if (state.references !== 0) {
        throw new Error(
          'Windows network broker failed while prior command leases are still settling; no command was started.',
        );
      }
      await waitForSandboxRunnerPreparation(
        stopSharedWindowsNetworkBroker(state),
        signal,
        deadlineAt,
      );
      continue;
    }
    if (state === undefined) {
      state = createWindowsNetworkBrokerState(key, normalized, controlDirectory);
      windowsNetworkBrokers.set(key, state);
    }
    touchWindowsNetworkBroker(state);
    if (state.idleTimer !== undefined) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
    state.references += 1;
    if (state.references === 1) setWindowsNetworkBrokerReferenced(state, true);
    let released = false;
    const release = async (options?: { readonly retire?: boolean }): Promise<void> => {
      if (released) return;
      released = true;
      await releaseWindowsNetworkBrokerState(state, options?.retire === true);
    };
    try {
      const readyPromise = state.ready;
      if (readyPromise === undefined) throw new Error('Windows network broker did not start.');
      const ready = await waitForSandboxRunnerPreparation(readyPromise, signal, deadlineAt);
      return {
        ready,
        release,
      };
    } catch (error: unknown) {
      try {
        await release();
      } catch (cleanupError: unknown) {
        throw new AggregateError(
          [error, cleanupError],
          'Windows network broker acquisition and cleanup both failed.',
        );
      }
      throw error;
    }
  }
}

export async function prepareWindowsV2ShellInvocation(input: {
  readonly workspaceRoot: string;
  readonly agentHomeAccess: AsrtShellAgentHomeAccess | undefined;
  readonly filesystemAccess: AsrtShellSandboxSelection['filesystemAccess'];
  readonly readOnlyRoots: readonly string[];
  readonly trustedProjectExecPolicyPath: string | undefined;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}): Promise<Awaited<ReturnType<KodaXShellSandbox['prepare']>>> {
  const shellTempDirectory = createWorkspaceShellTempDirectory(
    input.workspaceRoot,
    'windows-v2-command',
  );
  try {
    await mkdir(shellTempDirectory, { recursive: true, mode: 0o700 });
    const runtimeReadScopes = windowsNativeRuntimeReadScopes(
      workspaceShellRuntimeReadScopes(input.env, input.executable),
    );
    const shellPolicy = workspaceShellCommandSandboxConfig(
      input.workspaceRoot,
      shellTempDirectory,
      input.agentHomeAccess,
      input.filesystemAccess,
      runtimeReadScopes,
      input.trustedProjectExecPolicyPath,
      input.readOnlyRoots,
    );
    const prepared = await prepareWindowsV2Invocation({
      shellPolicy,
      executable: input.executable,
      args: input.args,
      cwd: input.cwd,
      env: {
        ...input.env,
        TEMP: shellTempDirectory,
        TMP: shellTempDirectory,
        TMPDIR: shellTempDirectory,
      },
      endpoints: [],
      allowAllNetwork: true,
      signal: input.signal,
      deadlineAt: input.deadlineAt,
    });
    if (prepared === undefined) {
      await removeWorkspaceShellTempDirectory(shellTempDirectory);
      return undefined;
    }
    let cleanupPromise: ReturnType<KodaXPreparedShellSandboxInvocation['cleanup']> | undefined;
    return {
      ...prepared,
      cleanup(cleanupInput) {
        cleanupPromise ??= (async () => {
          let sandboxCleanup: Awaited<ReturnType<typeof prepared.cleanup>>;
          try {
            sandboxCleanup = await prepared.cleanup(cleanupInput);
          } catch (error: unknown) {
            if (cleanupInput?.execution === 'started_or_unknown') throw error;
            try {
              await removeWorkspaceShellTempDirectory(shellTempDirectory);
            } catch (tempCleanupError: unknown) {
              throw new AggregateError(
                [error, tempCleanupError],
                'Windows native shell and private temp cleanup failed.',
              );
            }
            throw error;
          }
          try {
            await removeWorkspaceShellTempDirectory(shellTempDirectory);
          } catch (error: unknown) {
            emitKodaXDiagnostic({
              source: 'sandbox:windows-v2',
              level: 'warn',
              message: 'Private Windows shell Temp cleanup was deferred after lifecycle proof.',
              detail: error,
            });
          }
          return sandboxCleanup;
        })();
        return cleanupPromise;
      },
    };
  } catch (error: unknown) {
    try {
      await removeWorkspaceShellTempDirectory(shellTempDirectory);
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [error, cleanupError],
        'Windows native shell preparation and private temp cleanup both failed.',
      );
    }
    throw error;
  }
}

async function prepareWindowsV2Invocation(input: {
  readonly shellPolicy: SandboxRuntimeConfig;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly endpoints: readonly SandboxEndpoint[];
  readonly allowAllNetwork: boolean;
  readonly signal?: AbortSignal;
  readonly deadlineAt?: number;
}): Promise<Awaited<ReturnType<KodaXShellSandbox['prepare']>>> {
  const preparationDeadlineAt = input.deadlineAt
    ?? Date.now() + WINDOWS_V2_LAUNCH_TIMEOUT_MS;
  const runner = await waitForSandboxRunnerPreparation(
    prepareWindowsSandboxRunner(input.shellPolicy.filesystem.allowWrite),
    input.signal,
    preparationDeadlineAt,
  );
  throwIfSandboxRunnerPreparationStopped(input.signal, preparationDeadlineAt);
  const cutover = currentWindowsSandboxV2Cutover(runner);
  throwIfSandboxRunnerPreparationStopped(input.signal, preparationDeadlineAt);
  const shellPolicy = withPreparedWindowsRunner(input.shellPolicy);
  assertWindowsSandboxControlStateNotDirectlyAccessible({
    allowRead: shellPolicy.filesystem.allowRead ?? [],
    allowWrite: shellPolicy.filesystem.allowWrite,
    denyRead: shellPolicy.filesystem.denyRead,
    denyWrite: shellPolicy.filesystem.denyWrite,
  });
  assertWindowsNativeArtifactStoreNotDirectlyWritable(shellPolicy.filesystem.allowWrite);
  const shellArtifact = await waitForSandboxRunnerPreparation(
    prepareWindowsShellArtifact(
      cutover.sandboxGroupSid,
      shellPolicy.filesystem.allowWrite,
    ),
    input.signal,
    preparationDeadlineAt,
  );
  throwIfSandboxRunnerPreparationStopped(input.signal, preparationDeadlineAt);
  const controlDirectory = await waitForSandboxRunnerPreparation(
    prepareWindowsControlDirectory(),
    input.signal,
    preparationDeadlineAt,
  );
  throwIfSandboxRunnerPreparationStopped(input.signal, preparationDeadlineAt);
  if (controlDirectory.toLowerCase() !== windowsSandboxControlDirectory().toLowerCase()) {
    throw new Error('Windows native shell control state resolved to an unexpected path.');
  }
  const brokerRequest: WindowsNetworkBrokerRequest = {
    version: 1,
    setupGenerationNonce: cutover.generationNonce,
    config: asrtWindowsNetworkOnlyConfig(shellPolicy),
    cwd: input.cwd,
    srtWinPath: runner.path,
    srtWinSha256: runner.sha256,
    controllerExecutable: shellArtifact.path,
    controllerSha256: shellArtifact.sha256,
    controllerProtocol: WINDOWS_SANDBOX_V2_PROTOCOL,
    expectedSandboxUserSid: cutover.sandboxUserSid,
    expectedSandboxGroupSid: cutover.sandboxGroupSid,
    endpoints: input.endpoints,
    allowAllNetwork: input.allowAllNetwork,
  };
  let brokerLease: WindowsNetworkBrokerLease | undefined;
  let nativeRequestFile: string | undefined;
  let nativeTerminalRecordFile: string | undefined;
  try {
    brokerLease = await acquireWindowsNetworkBroker(
      brokerRequest,
      controlDirectory,
      input.signal,
      preparationDeadlineAt,
    );
    const ready = brokerLease.ready;
    if (
      ready.sandboxUserSid !== cutover.sandboxUserSid
      || ready.sandboxGroupSid !== cutover.sandboxGroupSid
    ) {
      throw windowsSandboxV2CutoverError(
        'The broker observed a sandbox account identity from another v2 generation',
      );
    }
    const generation = windowsSandboxV2Generation({
      setupGenerationNonce: cutover.generationNonce,
      sandboxUserSid: ready.sandboxUserSid,
      sandboxGroupSid: ready.sandboxGroupSid,
      asrtSha256: runner.sha256,
      shellSha256: shellArtifact.sha256,
    });
    nativeRequestFile = path.join(
      controlDirectory,
      `windows-shell-${process.pid}-${randomUUID()}.json`,
    );
    const recordIdentity = `${process.pid}-${randomUUID()}.json`;
    nativeTerminalRecordFile = path.join(controlDirectory, `windows-terminal-${recordIdentity}`);
    const nativeStartedRecordFile = path.join(controlDirectory, `windows-started-${recordIdentity}`);
    const nativeResumeRecordFile = path.join(controlDirectory, `windows-resume-${recordIdentity}`);
    const terminalNonce = randomUUID();
    const operationDeadlineUnixMs = input.deadlineAt
      ?? Date.now() + WINDOWS_V2_LAUNCH_TIMEOUT_MS;
    const targetEnvironment = mergeWindowsSandboxTargetEnvironment(
      ready.asrtChildEnvironment,
      input.env,
      windowsGitTrustRoots(
        input.cwd,
        shellPolicy.filesystem.allowWrite,
        shellPolicy.filesystem.allowRead,
      ),
    );
    const preinstalledReadRoots = windowsSandboxPreinstalledReadRoots(
      shellPolicy.filesystem.allowRead ?? [],
      cutover.setupReadRoots,
    );
    const nativeRequest = createWindowsSandboxV2RunRequest({
      aclExclusions: windowsSandboxAclExclusions(path.resolve(process.env.USERPROFILE ?? os.homedir())),
      generation,
      filesystemCapabilityNonce: cutover.filesystemCapabilityNonce,
      sandboxUserSid: ready.sandboxUserSid,
      sandboxGroupSid: ready.sandboxGroupSid,
      asrtInvocation: {
        executable: ready.asrtExecutable,
        prefixArgs: ready.asrtPrefixArgs,
        targetArgv: [],
        childEnvironment: {},
      },
      targetArgv: [input.executable, ...input.args],
      cwd: input.cwd,
      preinstalledReadRoots,
      allowRead: shellPolicy.filesystem.allowRead ?? [],
      allowWrite: shellPolicy.filesystem.allowWrite,
      denyRead: shellPolicy.filesystem.denyRead,
      denyWrite: shellPolicy.filesystem.denyWrite,
      controllerPipe: ready.controllerPipe,
      terminalRecordPath: nativeTerminalRecordFile,
      terminalNonce,
      operationDeadlineUnixMs,
      setupMarkerPath: windowsSandboxV2CutoverMarkerFile(),
      setupMarkerSha256: createHash('sha256')
        .update(readFileSync(windowsSandboxV2CutoverMarkerFile()))
        .digest('hex'),
    });
    await writeFile(nativeRequestFile, JSON.stringify(nativeRequest), { flag: 'wx', mode: 0o600 });
    emitKodaXDiagnostic({
      source: 'sandbox:windows-v2',
      level: 'debug',
      message: 'Windows native sandbox request prepared.',
      detail: {
        protocol: WINDOWS_SANDBOX_V2_PROTOCOL,
        setupGeneration: cutover.generationNonce,
        brokerGeneration: generation,
        runnerSha256: runner.sha256,
        controllerSha256: shellArtifact.sha256,
        preinstalledReadRootCount: preinstalledReadRoots.length,
      },
    });
    throwIfSandboxRunnerPreparationStopped(input.signal, operationDeadlineUnixMs);
    let cleanupPromise: Promise<KodaXShellSandboxCleanupResult | undefined> | undefined;
    const ownedBrokerLease = brokerLease;
    const ownedRequestFile = nativeRequestFile;
    const ownedTerminalRecordFile = nativeTerminalRecordFile;
    const bootstrap = encodeWindowsSandboxV2Bootstrap(targetEnvironment);
    const processControl = createWindowsV2ProcessControl(
      bootstrap,
      nativeResumeRecordFile,
      nativeStartedRecordFile,
      ownedTerminalRecordFile,
      terminalNonce,
      () => {
        const current = currentWindowsSandboxV2Cutover(runner);
        if (JSON.stringify(current) !== JSON.stringify(cutover)) {
          throw windowsSandboxV2CutoverError(
            'The Windows sandbox account generation changed before target start',
          );
        }
      },
    );
    return {
      executable: shellArtifact.path,
      args: ['__host', ownedRequestFile],
      env: sanitizedEnvironment(),
      stdinPrefix: bootstrap,
      processTreeContainment: 'native-job',
      processControl,
      cleanup(cleanupInput) {
        cleanupPromise ??= (async () => {
          let terminalFailure: unknown;
          if (cleanupInput?.execution === 'started_or_unknown') {
            try {
              await processControl.waitForTerminalObservation();
            } catch (error: unknown) {
              terminalFailure = error;
            }
          }
          const results = await Promise.allSettled([
            ownedBrokerLease.release({
              retire: terminalFailure !== undefined
                || processControl.shouldRetireBrokerAfterStartFailure(),
            }),
            rm(ownedRequestFile, { force: true }),
            rm(nativeResumeRecordFile, { force: true }),
            rm(nativeStartedRecordFile, { force: true }),
            rm(ownedTerminalRecordFile, { force: true }),
          ]);
          const failures = results.flatMap((result) => (
            result.status === 'rejected' ? [result.reason] : []
          ));
          if (terminalFailure !== undefined) failures.unshift(terminalFailure);
          if (failures.length > 0) {
            throw new AggregateError(failures, 'Windows native shell cleanup failed.');
          }
          const preStartDiagnostic = processControl.getPreStartUnavailableDiagnostic();
          if (preStartDiagnostic !== undefined) {
            return {
              version: 1,
              state: 'pre_start_unavailable',
              diagnostic: preStartDiagnostic,
            };
          }
          const degradedReadRoots = processControl.getDegradedReadRoots();
          reportWindowsDegradedReadRoots(degradedReadRoots);
          return {
            version: 1,
            state: 'applied',
            backend: 'windows-restricted-user',
            policyId: 'kodax-workspace-shell-v1',
            ...(degradedReadRoots.length === 0 ? {} : { degradedReadRoots }),
          };
        })();
        return cleanupPromise;
      },
    };
  } catch (error: unknown) {
    const cleanup = await Promise.allSettled([
      ...(brokerLease === undefined ? [] : [brokerLease.release()]),
      ...(nativeRequestFile === undefined ? [] : [rm(nativeRequestFile, { force: true })]),
      ...(nativeTerminalRecordFile === undefined
        ? []
        : [rm(nativeTerminalRecordFile, { force: true })]),
    ]);
    const failures = [
      error,
      ...cleanup.flatMap((result) => result.status === 'rejected' ? [result.reason] : []),
    ];
    if (failures.length === 1) throw error;
    throw new AggregateError(failures, 'Windows native shell preparation and cleanup both failed.');
  }
}
