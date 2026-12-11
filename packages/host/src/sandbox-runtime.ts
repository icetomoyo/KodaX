import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { emitKodaXDiagnostic, getAgentConfigHome, prepareInternalNodeLaunch, type RunnerToolCall } from '@kodax-ai/agent';
import { KodaXPreparedShellSandboxInvocation, KodaXShellSandbox, KodaXSkillScriptRunner } from '@kodax-ai/coding';
import {
  ASRT_MODULE_URL,
  type AsrtShellAgentHomeAccess,
  type AsrtShellSandboxSelection,
  canonicalRelative,
  type CreateAsrtShellSandboxInput,
  type CreateSkillScriptRunnerInput,
  interpreterFor,
  KODAX_ASRT_VERSION,
  networkEndpoints,
  normalizedSandboxEnvironment,
  resetWindowsNetworkBrokerSequenceForTest,
  SANDBOX_BROKER_CONTROL_MAX_BYTES,
  type SandboxBrokerRequest,
  sandboxRuntimeCapability,
  sanitizedEnvironment,
  snapshotAdmissions,
  windowsNetworkBrokerLiveStates,
  windowsNetworkBrokers,
  withAdditionalWorkspaceRoots,
} from './sandbox/common.js';
import {
  asrtBrokerSource,
  doctorSandboxRuntime,
  encodeControlledBrokerRequest,
  legacyWindowsSandboxAclPoisonDirectory,
  parseSandboxBrokerControl,
  resetWindowsArtifactsStateForTest,
  sandboxJavaScriptCommand,
  windowsSandboxAclPoisonDirectory,
} from './sandbox/windows-artifacts.js';
import {
  sandboxConfig,
  windowsAgentHomeAccessRoots,
  workspaceShellCommandSandboxConfig,
  workspaceShellExecutable,
  workspaceShellFilesystemAccessIsRepresentable,
  workspaceShellRuntimeReadScopes,
} from './sandbox/workspace-policy.js';
import {
  prepareWindowsV2ShellInvocation,
  promoteOutputs,
  runBroker,
  stageInputFiles,
  stopSharedWindowsNetworkBroker,
} from './sandbox/windows-v2-runtime.js';

export {
  KODAX_ASRT_VERSION,
  rewriteWindowsGitSafeDirectoryArgv,
  sandboxRuntimeCapability,
  windowsGitTrustRoots,
} from './sandbox/common.js';
export type {
  SandboxRuntimeDoctorResult,
  CreateSkillScriptRunnerInput,
  AsrtShellAgentHomeAccess,
  AsrtShellSandboxSelection,
  CreateAsrtShellSandboxInput,
  KodaXSandboxNetworkPolicy,
  KodaXSandboxFilesystemPolicy,
  KodaXSandboxRunInput,
  KodaXSandboxRunResult,
  SandboxSetupOutcome,
  KodaXSandboxCapability,
} from './sandbox/common.js';
export {
  bundledSrtWinSidecarPath,
  resolveSrtWinSourcePath,
  overrideWindowsSandboxV2CutoverDirectoryForTest,
  isWindowsSandboxV2SetupCurrent,
  readWindowsSandboxBootIdentity,
  doctorSandboxRuntime,
} from './sandbox/windows-artifacts.js';
export {
  runKodaXSandboxed,
  doctorSandboxExecution,
} from './sandbox/windows-v2-runtime.js';
export {
  overrideWindowsElevatedSessionForTest,
  overrideWindowsSetupCapabilityInstallerForTest,
  setupSandboxRuntime,
  sandboxSetupGuidance,
  prepareSandboxRuntimeForSetup,
} from './sandbox/windows-setup.js';
export {
  withWindowsSandboxChildEnvironment,
  runAsrtBrokerProcess,
  runAsrtWindowsNetworkBrokerProcess,
} from './sandbox/broker-processes.js';

/** @internal Test isolation for cached doctor and staged Windows runner state. */
export async function resetSandboxRuntimeForTest(): Promise<void> {
  resetWindowsArtifactsStateForTest();
  const brokerStops = [...windowsNetworkBrokerLiveStates].map((state) => {
    state.references = 0;
    return stopSharedWindowsNetworkBroker(state);
  });
  const brokerResults = await Promise.allSettled(brokerStops);
  windowsNetworkBrokers.clear();
  windowsNetworkBrokerLiveStates.clear();
  resetWindowsNetworkBrokerSequenceForTest();
  rmSync(windowsSandboxAclPoisonDirectory(), { recursive: true, force: true });
  rmSync(legacyWindowsSandboxAclPoisonDirectory(), { recursive: true, force: true });
  const failures = brokerResults.flatMap((result) => (
    result.status === 'rejected' ? [result.reason] : []
  ));
  if (failures.length > 0) {
    throw new AggregateError(failures, 'Windows network broker test reset failed.');
  }
}

async function preparePortableAsrtShellInvocation(input: {
  readonly workspaceRoot: string;
  readonly agentHomeAccess: AsrtShellAgentHomeAccess | undefined;
  readonly filesystemAccess: AsrtShellSandboxSelection['filesystemAccess'];
  readonly readOnlyRoots: readonly string[];
  readonly trustedProjectExecPolicyPath: string | undefined;
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly windowsVerbatimArguments: boolean;
}): Promise<Awaited<ReturnType<KodaXShellSandbox['prepare']>>> {
  const runtimeReadScopes = workspaceShellRuntimeReadScopes(input.env, input.executable);
  const request: SandboxBrokerRequest = {
    config: workspaceShellCommandSandboxConfig(
      input.workspaceRoot,
      undefined,
      input.agentHomeAccess,
      input.filesystemAccess,
      runtimeReadScopes,
      input.trustedProjectExecPolicyPath,
      input.readOnlyRoots,
    ),
    command: input.executable,
    args: input.args,
    windowsVerbatimArguments: input.windowsVerbatimArguments,
    cwd: input.cwd,
    env: input.env,
    endpoints: [],
    allowAllNetwork: true,
    bootstrapCommand: sandboxJavaScriptCommand(),
    observationBackend: sandboxRuntimeCapability().backend,
    targetStartedMarker: `\0KODAX_ASRT_TARGET_STARTED:${randomUUID()}\0\n`,
  };
  const controlled = encodeControlledBrokerRequest(request);
  const brokerArgs = process.env.KODAX_BUNDLED === 'true'
    ? ['__asrt-broker']
    : ['--input-type=module', '-e', asrtBrokerSource(), ASRT_MODULE_URL!];
  const launch = prepareInternalNodeLaunch({
    args: brokerArgs,
    env: sanitizedEnvironment(),
    isElectron: process.versions.electron !== undefined,
  });
  let cleanupPromise: ReturnType<KodaXPreparedShellSandboxInvocation['cleanup']> | undefined;
  return {
    executable: process.execPath,
    args: launch.args,
    env: launch.env,
    stdinPrefix: controlled.payload,
    controlChannel: {
      fd: 3,
      maxOutputBytes: SANDBOX_BROKER_CONTROL_MAX_BYTES,
    },
    cleanup(cleanupInput) {
      cleanupPromise ??= (async () => {
        const controlOutput = cleanupInput?.controlOutput;
        if (controlOutput === undefined) {
          if (cleanupInput?.execution === 'started_or_unknown') {
            return {
              version: 1,
              state: 'execution_uncertain',
              diagnostic: 'Required OS sandbox execution could not be attested.',
            };
          }
          return undefined;
        }
        const observation = parseSandboxBrokerControl(
          controlOutput,
          controlled.invocationId,
          controlled.request.observationBackend ?? 'unsupported',
        );
        if (observation === undefined) {
          return {
            version: 1,
            state: 'execution_uncertain',
            diagnostic: 'Required OS sandbox execution could not be attested.',
          };
        }
        return observation.state === 'not_started'
          ? {
              version: 1,
              state: 'pre_start_unavailable',
              ...(observation.diagnostic === undefined
                ? {}
                : { diagnostic: observation.diagnostic }),
            }
          : observation;
      })();
      return cleanupPromise;
    },
  };
}

/**
 * Runtime-owned broker for admitted workspace shell calls. Non-admitted calls
 * return undefined so the caller keeps the ordinary authorized execution path.
 */
export function createAsrtShellSandbox(
  input: CreateAsrtShellSandboxInput,
): KodaXShellSandbox {
  const workspaceRoot = path.resolve(input.workspaceRoot);
  return {
    processTreeContainment: process.platform === 'linux'
      ? 'root-exit-drains'
      : undefined,
    async prepare(shellInput) {
      if (!shellInput.toolCallId) {
        shellInput.reportObservation?.({
          version: 1,
          state: 'not_selected',
        });
        return undefined;
      }
      const call: RunnerToolCall = {
        id: shellInput.toolCallId,
        name: 'bash',
        input: { ...shellInput.toolInput },
      };
      const selected = await input.shouldSandbox(call);
      const selection = selected
        ? withAdditionalWorkspaceRoots(
            selected,
            input.additionalWorkspaceRoots?.() ?? [],
          )
        : false;
      if (!selection) {
        shellInput.reportObservation?.({
          version: 1,
          state: 'not_selected',
        });
        return undefined;
      }
      const requestedAgentHomeAccess = typeof selection === 'object'
        ? selection.agentHomeAccess
        : undefined;
      const agentHomeAccess = process.platform === 'win32'
        && requestedAgentHomeAccess !== undefined
        ? windowsAgentHomeAccessRoots(
            path.resolve(getAgentConfigHome()),
            requestedAgentHomeAccess,
          )
        : requestedAgentHomeAccess;
      const filesystemAccess = typeof selection === 'object'
        ? selection.filesystemAccess
        : undefined;
      if (!workspaceShellFilesystemAccessIsRepresentable(filesystemAccess)) {
        throw new Error('The selected filesystem access is not representable by the OS sandbox.');
      }
      const executable = workspaceShellExecutable(shellInput.executable);
      const args = shellInput.args
        ?? (process.platform === 'win32'
          ? ['/d', '/s', '/c', shellInput.command]
          : ['-c', shellInput.command]);
      const commandEnvironment = normalizedSandboxEnvironment(shellInput.env);
      const readOnlyRoots = input.readOnlyRoots ?? [];
      const trustedProjectExecPolicyPath = input.trustedProjectExecPolicyPath
        ?? shellInput.trustedProjectExecPolicyPath;
      if (process.platform === 'win32') {
        try {
          return await prepareWindowsV2ShellInvocation({
            workspaceRoot,
            agentHomeAccess,
            filesystemAccess,
            readOnlyRoots,
            trustedProjectExecPolicyPath,
            executable,
            args,
            cwd: shellInput.cwd,
            env: commandEnvironment,
            signal: shellInput.signal,
            deadlineAt: shellInput.deadlineAt,
          });
        } catch (error: unknown) {
          if (
            shellInput.signal?.aborted
            || (
              shellInput.deadlineAt !== undefined
              && Date.now() >= shellInput.deadlineAt
            )
          ) {
            throw error;
          }
          emitKodaXDiagnostic({
            source: 'sandbox:windows-v2',
            level: 'warn',
            message: 'Windows native shell preparation failed before target start.',
            detail: error,
          });
          throw error;
        }
      }
      try {
        return await preparePortableAsrtShellInvocation({
          workspaceRoot,
          agentHomeAccess,
          filesystemAccess,
          readOnlyRoots,
          trustedProjectExecPolicyPath,
          executable,
          args,
          cwd: shellInput.cwd,
          env: commandEnvironment,
          windowsVerbatimArguments: shellInput.windowsVerbatimArguments === true,
        });
      } catch (error: unknown) {
        if (
          shellInput.signal?.aborted
          || (shellInput.deadlineAt !== undefined && Date.now() >= shellInput.deadlineAt)
        ) {
          throw error;
        }
        emitKodaXDiagnostic({
          source: 'sandbox:portable-asrt',
          level: 'warn',
          message: 'Portable ASRT shell preparation failed before target start.',
          detail: error,
        });
        throw error;
      }
    },
  };
}

export async function createAsrtSkillScriptRunner(input: CreateSkillScriptRunnerInput): Promise<KodaXSkillScriptRunner> {
  if (process.platform === 'win32') {
    throw new Error(
      'Windows isolated Skill scripts are unavailable because their required per-command denyRead policy is unsupported by the WRITE_RESTRICTED backend.',
    );
  }
  const doctor = await doctorSandboxRuntime();
  if (!doctor.ready) throw new Error(`ASRT ${KODAX_ASRT_VERSION} is not ready: ${doctor.diagnostics.join(' ') || 'run kodax sandbox setup'}`);
  const runnerRoot = path.join(input.snapshotRoot, randomUUID());
  const snapshotRoot = path.join(runnerRoot, 'skills');
  await mkdir(snapshotRoot, { recursive: true, mode: 0o700 });
  try {
    const scripts = await snapshotAdmissions(input, snapshotRoot);
    const endpoints = networkEndpoints(input.network);
    let previousRun = Promise.resolve();
    return {
      async run(runInput, context) {
        const waitForPrevious = previousRun;
        let releaseRun: (() => void) | undefined;
        previousRun = new Promise<void>((resolve) => { releaseRun = resolve; });
        await waitForPrevious;
        if (context.signal?.aborted) {
          releaseRun?.();
          throw context.signal.reason ?? new Error('Sandboxed Skill script was cancelled.');
        }
        try {
          if (runInput.args.length > 64 || runInput.args.some((arg) => arg.length > 8_192)) {
            throw new Error('Skill script arguments exceed the bounded remote contract.');
          }
          if (runInput.inputs.length > 32 || runInput.outputs.length > 32) {
            throw new Error('Skill script file mappings exceed the bounded remote contract.');
          }
          const relative = canonicalRelative(runInput.script, 'Skill script');
          const admitted = scripts.get(`${runInput.skill}\0${relative}`);
          if (!admitted) throw new Error('Skill script is not admitted by this Runtime binding.');
          if (['.cmd', '.bat'].includes(path.extname(admitted.snapshotPath).toLowerCase())
            && runInput.args.some((arg) => /[&|<>^]/.test(arg))) {
            throw new Error('Batch Skill script arguments cannot contain command operators.');
          }
          const stage = path.join(context.workspaceRoot, '.kodax-a2a-script', randomUUID());
          try {
            await mkdir(path.join(stage, 'inputs'), { recursive: true, mode: 0o700 });
            await mkdir(path.join(stage, 'outputs'), { recursive: true, mode: 0o700 });
            await stageInputFiles(context.workspaceRoot, stage, runInput, input.workspaceAccess);
            const interpreter = interpreterFor(admitted.snapshotPath);
            const stdout = await runBroker({
              config: sandboxConfig(stage, runnerRoot, endpoints, interpreter.command),
              command: interpreter.command,
              args: [...interpreter.args, ...runInput.args],
              cwd: stage,
              env: sanitizedEnvironment(),
              endpoints,
            }, context.signal);
            const outputs = await promoteOutputs(
              context.workspaceRoot,
              stage,
              runInput,
              input.workspaceAccess,
              input.workspaceByteLimit,
            );
            return JSON.stringify({ stdout: stdout.trim(), outputs });
          } finally {
            await rm(stage, { recursive: true, force: true });
          }
        } finally {
          releaseRun?.();
        }
      },
      async dispose() {
        await previousRun;
        await rm(runnerRoot, { recursive: true, force: true });
      },
    };
  } catch (error: unknown) {
    await rm(runnerRoot, { recursive: true, force: true });
    throw error;
  }
}
