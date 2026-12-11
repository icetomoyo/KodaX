import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { writeSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { SandboxAskCallback, SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { ELECTRON_NODE_ENV_SCRUB_IMPORT, ELECTRON_RUN_AS_NODE_ENV, emitKodaXDiagnostic } from '@kodax-ai/agent';
import { rewriteWindowsGitSafeDirectoryArgv, windowsGitTrustRoots } from '../windows-git-sandbox.js';
import { splitAsrtWindowsInvocation, WINDOWS_SANDBOX_V2_PROTOCOL } from '../windows-sandbox-v2.js';
import {
  TARGET_ARGV_BOOTSTRAP_BASE64,
  TARGET_ARGV_LOADER,
} from './child-scripts.js';
import {
  getWindowsSandboxUserStatus,
  rejectWindowsLegacyAsrtFilesystemBackend,
  resolveSrtWin,
  SANDBOX_BROKER_CONTROL_MAX_BYTES,
  SANDBOX_BROKER_REQUEST_MAX_BYTES,
  type SandboxBrokerControlObservation,
  type SandboxBrokerRequest,
  SandboxManager,
  sanitizedEnvironment,
  type WindowsNetworkBrokerExit,
  type WindowsNetworkBrokerReady,
  type WindowsNetworkBrokerRequest,
} from './common.js';
import {
  errorText,
  sandboxJavaScriptCommand,
  windowsSandboxAccountDiagnostics,
} from './windows-artifacts.js';

let warnedUnexpectedAsrtGitEnv = false;

function warnUnexpectedAsrtGitEnvShape(): void {
  if (warnedUnexpectedAsrtGitEnv) return;
  warnedUnexpectedAsrtGitEnv = true;
  emitKodaXDiagnostic({
    source: 'sandbox:git-safe-directory',
    level: 'warn',
    message: 'ASRT git env block had an unexpected shape; execution was rejected.',
  });
}

export function withWindowsSandboxChildEnvironment(
  argv: readonly string[],
  environment: Readonly<NodeJS.ProcessEnv>,
  gitTrustRoots?: readonly string[],
): string[] {
  const separator = argv.lastIndexOf('--');
  if (separator < 0) throw new Error('ASRT Windows wrapper omitted its child separator.');
  const requestedEntries: Array<readonly [string, string]> = [];
  const requestedNames = new Set<string>();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (!name || name.includes('=') || name.includes('\0') || value.includes('\0')) {
      throw new Error('Invalid environment entry for ASRT Windows child.');
    }
    const normalized = name.toLowerCase();
    if (requestedNames.has(normalized)) {
      throw new Error(
        `Ambiguous Windows child environment variable: ${name}; names: `
        + Object.keys(environment).join(', '),
      );
    }
    requestedNames.add(normalized);
    requestedEntries.push([name, value]);
  }
  const controlled = new Set<string>();
  const requestedOverrides = new Set(requestedEntries.flatMap(([name]) => (
    ['path', 'pathext'].includes(name.toLowerCase())
      ? [name.toLowerCase()]
      : []
  )));
  const wrapperPrefix: string[] = [];
  for (let index = 0; index < separator; index += 1) {
    if (argv[index] !== '--env' || index + 1 >= separator) {
      wrapperPrefix.push(argv[index]!);
      continue;
    }
    const assignment = argv[index + 1]!;
    const name = assignment.split('=', 1)[0]?.toLowerCase();
    if (name) controlled.add(name);
    if (!name || !requestedOverrides.has(name)) {
      wrapperPrefix.push(argv[index]!, assignment);
    }
    index += 1;
  }
  const injected: string[] = [];
  for (const [name, value] of requestedEntries) {
    const normalized = name.toLowerCase();
    if (
      controlled.has(normalized)
      && normalized !== 'path'
      && normalized !== 'pathext'
    ) continue;
    injected.push('--env', `${name}=${value}`);
  }
  const result = [...wrapperPrefix, ...injected, ...argv.slice(separator)];
  let withGitTrust = result;
  if (gitTrustRoots !== undefined) {
    try {
      withGitTrust = rewriteWindowsGitSafeDirectoryArgv(result, gitTrustRoots);
    } catch (error: unknown) {
      warnUnexpectedAsrtGitEnvShape();
      throw error;
    }
  }
  const estimate = withGitTrust.reduce((size, value) => size + value.length + 3, 0);
  if (estimate > 30_000) {
    throw new Error(
      'ASRT Windows child environment exceeds the CreateProcess command-line limit.',
    );
  }
  return withGitTrust;
}

async function wrapSandboxTarget(
  request: SandboxBrokerRequest,
  targetStartedMarker: string,
): Promise<NonNullable<SandboxBrokerRequest['wrappedInvocation']>> {
  const bootstrapCommand = request.bootstrapCommand ?? sandboxJavaScriptCommand();
  const bootstrapIsElectronNode = (
    bootstrapCommand === process.execPath
    && process.versions.electron !== undefined
  );
  const internalElectronNode = (
    request.command === process.execPath
    && process.versions.electron !== undefined
  );
  const childArgs = internalElectronNode
    ? ['--import', ELECTRON_NODE_ENV_SCRUB_IMPORT, ...request.args]
    : request.args;
  const requestedEnv = internalElectronNode || bootstrapIsElectronNode
    ? { ...request.env, [ELECTRON_RUN_AS_NODE_ENV]: '1' }
    : request.env;
  const quote = (value: string): string => process.platform === 'win32'
    ? `"${value.replaceAll('"', '""')}"`
    : `'${value.replaceAll("'", `'"'"'`)}'`;
  const command = [
    quote(bootstrapCommand),
    '-e',
    quote(TARGET_ARGV_LOADER),
    TARGET_ARGV_BOOTSTRAP_BASE64,
    Buffer.from(JSON.stringify({
      command: request.command,
      args: childArgs,
      windowsVerbatimArguments: request.windowsVerbatimArguments === true,
      cwd: request.cwd,
      targetStartedMarker,
      electronRunAsNode: internalElectronNode,
    }), 'utf8').toString('base64'),
  ].join(' ');
  if (process.platform === 'win32') {
    // Windows supports per-exec denies but not grants. Empty grant arrays keep
    // the session's workspace/PATH grants while the command receives all denies.
    const perExecConfig = {
      filesystem: {
        denyRead: request.config.filesystem.denyRead,
        allowRead: [],
        allowWrite: [],
        denyWrite: request.config.filesystem.denyWrite,
      },
    } satisfies Partial<SandboxRuntimeConfig>;
    const wrapped = await SandboxManager.wrapWithSandboxArgv(
      command,
      'cmd',
      perExecConfig,
      undefined,
      request.cwd,
    );
    const argv = withWindowsSandboxChildEnvironment(
      wrapped.argv,
      requestedEnv,
      process.platform === 'win32'
        ? windowsGitTrustRoots(
            request.cwd,
            request.config.filesystem.allowWrite,
            request.config.filesystem.allowRead,
          )
        : undefined,
    );
    return {
      executable: argv[0]!,
      args: argv.slice(1),
      env: wrapped.env,
      shell: false,
    };
  }
  return {
    executable: await SandboxManager.wrapWithSandbox(command),
    args: [],
    env: requestedEnv,
    shell: true,
  };
}

async function writeBrokerObservation(
  request: SandboxBrokerRequest,
  observation: SandboxBrokerControlObservation,
): Promise<void> {
  if (request.controlInvocationId !== undefined) {
    const payload = Buffer.from(`${JSON.stringify({
      version: 1,
      invocationId: request.controlInvocationId,
      observation,
    })}\n`, 'utf8');
    if (payload.byteLength > SANDBOX_BROKER_CONTROL_MAX_BYTES) {
      throw new Error('Sandbox broker control frame exceeded its byte limit.');
    }
    if (writeSync(3, payload) !== payload.byteLength) {
      throw new Error('Sandbox broker control frame was only partially written.');
    }
    return;
  }
  if (request.observationFile === undefined) return;
  await writeFile(
    request.observationFile,
    JSON.stringify(observation),
    { mode: 0o600 },
  );
}

interface SandboxedBrokerChildResult {
  readonly exitCode: number;
  readonly targetStarted: boolean;
  readonly spawnFailedBeforeSpawn: boolean;
  readonly controlFailure?: string;
  readonly diagnostic?: string;
}

function waitForSandboxedBrokerTarget(
  child: ReturnType<typeof spawn>,
  request: SandboxBrokerRequest,
  targetStartedMarker: string,
): Promise<SandboxedBrokerChildResult> {
  const marker = Buffer.from(targetStartedMarker, 'utf8');
  const stderr = child.stderr;
  if (stderr === null) {
    throw new Error('ASRT wrapper stderr attestation pipe was not created.');
  }
  let pending = Buffer.alloc(0);
  let diagnostic = Buffer.alloc(0);
  let processError: string | undefined;
  let wrapperSpawned = false;
  let targetStarted = false;
  let observationWrite = Promise.resolve();
  return new Promise<SandboxedBrokerChildResult>((resolve) => {
    let settled = false;
    child.once('spawn', () => {
      wrapperSpawned = true;
    });
    const finish = (result: SandboxedBrokerChildResult): void => {
      if (settled) return;
      settled = true;
      void observationWrite.then(() => resolve(result));
    };
    stderr.on('data', (chunk: Buffer) => {
      if (targetStarted) {
        process.stderr.write(chunk);
        return;
      }
      pending = Buffer.concat([pending, chunk]);
      const markerOffset = pending.indexOf(marker);
      if (markerOffset >= 0) {
        targetStarted = true;
        const suffix = pending.subarray(markerOffset + marker.length);
        pending = Buffer.alloc(0);
        diagnostic = Buffer.alloc(0);
        observationWrite = writeBrokerObservation(request, {
          version: 1,
          state: 'applied',
          backend: request.observationBackend ?? 'unsupported',
          policyId: 'kodax-workspace-shell-v1',
        }).catch((error: unknown) => {
          processError = errorText(error);
          child.kill('SIGTERM');
        });
        if (suffix.length > 0) process.stderr.write(suffix);
        return;
      }
      const retained = Math.max(0, marker.length - 1);
      if (pending.length > retained) {
        diagnostic = Buffer.concat([
          diagnostic,
          pending.subarray(0, pending.length - retained),
        ]).subarray(-65_536);
        pending = pending.subarray(pending.length - retained);
      }
    });
    child.once('error', (error: Error) => {
      processError = error.message;
    });
    child.once('close', (code, signal) => {
      const preTarget = Buffer.concat([diagnostic, pending]).toString('utf8').trim();
      finish({
        exitCode: signal ? 1 : code ?? 1,
        targetStarted,
        spawnFailedBeforeSpawn: processError !== undefined && !wrapperSpawned,
        ...(targetStarted && processError ? { controlFailure: processError } : {}),
        ...(preTarget || processError
          ? { diagnostic: preTarget || processError }
          : {}),
      });
    });
  });
}

async function resetSandboxManagerBestEffort(): Promise<void> {
  try {
    SandboxManager.cleanupAfterCommand();
  } catch {
    // Cleanup diagnostics must not alter an already completed user command.
  }
  await SandboxManager.reset().catch(() => undefined);
}

async function readSandboxBrokerRequest(
  requestFile?: string,
): Promise<SandboxBrokerRequest> {
  if (requestFile !== undefined) {
    if (process.env.NODE_ENV !== 'test') {
      throw new Error('File-backed ASRT broker requests are test-only.');
    }
    const request = JSON.parse(await readFile(requestFile, 'utf8')) as SandboxBrokerRequest;
    await rm(requestFile, { force: true });
    return request;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    const value = Buffer.from(chunk);
    bytes += value.byteLength;
    if (bytes > SANDBOX_BROKER_REQUEST_MAX_BYTES) {
      throw new Error('Sandbox broker request exceeded its byte limit.');
    }
    chunks.push(value);
  }
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as SandboxBrokerRequest;
  if (typeof request.controlInvocationId !== 'string' || request.controlInvocationId === '') {
    throw new Error('Sandbox broker request omitted its control invocation identity.');
  }
  return request;
}

/** Internal entry used only by the standalone binary's isolated broker process. */
export async function runAsrtBrokerProcess(requestFile?: string): Promise<number> {
  rejectWindowsLegacyAsrtFilesystemBackend();
  let request: SandboxBrokerRequest | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let targetStarted = false;
  try {
    request = await readSandboxBrokerRequest(requestFile);
    const targetStartedMarker = request.targetStartedMarker
      ?? `\0KODAX_ASRT_TARGET_STARTED:${randomUUID()}\0\n`;
    if (request.wrappedInvocation === undefined) {
      const endpoints = new Set(
        request.endpoints.map((item) => `${item.host.toLowerCase()}:${item.port}`),
      );
      const callback: SandboxAskCallback | undefined = request.allowAllNetwork === true
        ? async () => true
        : request.endpoints.length === 0
          ? undefined
          : async ({ host, port }) => (
              port !== undefined && endpoints.has(`${host.toLowerCase()}:${port}`)
            );
      await SandboxManager.initialize(request.config, callback);
    }
    const wrapped = request.wrappedInvocation
      ?? await wrapSandboxTarget(request, targetStartedMarker);
    child = spawn(wrapped.executable, [...wrapped.args], {
      cwd: request.cwd,
      env: wrapped.env,
      shell: wrapped.shell,
      stdio: ['inherit', 'inherit', 'pipe'],
      windowsHide: true,
    });
    const stop = (): void => { child?.kill('SIGTERM'); };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    const result = await waitForSandboxedBrokerTarget(
      child,
      request,
      targetStartedMarker,
    );
    targetStarted = result.targetStarted;
    if (result.controlFailure !== undefined) {
      process.stderr.write(`${result.controlFailure}\n`);
      return 125;
    }
    if (!targetStarted) {
      if (result.spawnFailedBeforeSpawn) {
        await writeBrokerObservation(request, {
          version: 1,
          state: 'not_started',
          diagnostic: result.diagnostic,
        });
      }
      process.stderr.write(
        `${result.diagnostic ?? 'Sandbox target launch could not be attested.'}\n`,
      );
    }
    return targetStarted ? result.exitCode : result.spawnFailedBeforeSpawn ? 1 : 125;
  } catch (error: unknown) {
    if (!targetStarted && request !== undefined && child === undefined) {
      await writeBrokerObservation(request, {
        version: 1,
        state: 'not_started',
        diagnostic: errorText(error),
      }).catch(() => undefined);
    }
    process.stderr.write(`${errorText(error)}\n`);
    return targetStarted ? 125 : 1;
  } finally {
    if (request?.wrappedInvocation === undefined) {
      await resetSandboxManagerBestEffort();
    }
  }
}

function writeWindowsNetworkBrokerReady(response: WindowsNetworkBrokerReady): void {
  writeSync(3, `${JSON.stringify(response)}\n`);
}

interface WindowsNativeControllerProcess {
  readonly child: ReturnType<typeof spawn>;
  readonly pipe: string;
  readonly exit: Promise<WindowsNetworkBrokerExit>;
  readonly stderrTail: () => string;
  stopping: boolean;
  outcome?: WindowsNetworkBrokerExit;
}

async function startWindowsNativeController(
  executable: string,
): Promise<WindowsNativeControllerProcess> {
  const child = spawn(executable, ['__controller', String(process.pid)], {
    env: sanitizedEnvironment(),
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderrTail = Buffer.alloc(0);
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrTail = Buffer.concat([stderrTail, chunk]).subarray(-16 * 1024);
  });
  let processError: Error | undefined;
  let pipe = '';
  let resolveExit!: (outcome: WindowsNetworkBrokerExit) => void;
  const exit = new Promise<WindowsNetworkBrokerExit>((resolve) => {
    resolveExit = resolve;
  });
  const state: WindowsNativeControllerProcess = {
    child,
    get pipe() { return pipe; },
    exit,
    stderrTail: () => stderrTail.toString('utf8'),
    stopping: false,
  };
  child.once('error', (error) => { processError = error; });
  child.once('close', (code, signal) => {
    const outcome = {
      code,
      signal,
      ...(processError === undefined ? {} : { error: processError }),
    };
    state.outcome = outcome;
    resolveExit(outcome);
  });
  try {
    const stdout = child.stdout;
    if (stdout === null) throw new Error('Windows native controller stdout pipe was not created.');
    pipe = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let buffered = Buffer.alloc(0);
      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stdout.off('data', onData);
        child.off('error', onError);
        child.off('exit', onExit);
        action();
      };
      const onError = (error: Error): void => finish(() => reject(error));
      const onExit = (code: number | null): void => finish(() => reject(new Error(
        `Windows native controller exited ${String(code)} before readiness: ${state.stderrTail()}`,
      )));
      const onData = (chunk: Buffer): void => {
        buffered = Buffer.concat([buffered, chunk]);
        if (buffered.length > 4_096) {
          finish(() => reject(new Error('Windows native controller readiness exceeded 4 KiB.')));
          return;
        }
        const newline = buffered.indexOf(0x0a);
        if (newline >= 0) {
          finish(() => resolve(buffered.subarray(0, newline).toString('utf8').trim()));
        }
      };
      const timer = setTimeout(
        () => finish(() => reject(new Error('Windows native controller readiness timed out.'))),
        10_000,
      );
      timer.unref();
      stdout.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
    });
    const match = /^\\\\\.\\pipe\\kodax-v2-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(pipe);
    if (match === null || child.pid === undefined || Number(match[1]) !== child.pid) {
      throw new Error('Windows native controller returned an unauthenticated pipe name.');
    }
    return state;
  } catch (error: unknown) {
    try {
      await stopWindowsNativeController(state);
    } catch (cleanupError: unknown) {
      throw new AggregateError(
        [error, cleanupError],
        'Windows native controller startup and cleanup both failed.',
      );
    }
    throw error;
  }
}

async function stopWindowsNativeController(
  controller: WindowsNativeControllerProcess,
): Promise<void> {
  controller.stopping = true;
  const stdin = controller.child.stdin;
  if (stdin !== null && !stdin.destroyed) {
    await new Promise<void>((resolve) => {
      const finish = (): void => resolve();
      stdin.once('error', finish);
      stdin.end(finish);
    });
  }
  const graceful = await Promise.race([
    controller.exit.then((outcome) => ({ graceful: true as const, outcome })),
    new Promise<false>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5_000);
      timer.unref();
    }),
  ]);
  if (graceful === false) {
    controller.child.kill('SIGKILL');
    await controller.exit;
    throw new Error('Windows native controller did not exit within its cleanup budget.');
  }
  if (
    graceful.outcome.error !== undefined
    || graceful.outcome.code !== 0
    || graceful.outcome.signal !== null
  ) {
    throw new Error(
      `Windows native controller cleanup failed (code ${String(graceful.outcome.code)}, `
      + `signal ${String(graceful.outcome.signal)}): ${controller.stderrTail().trim()}`,
      graceful.outcome.error === undefined ? undefined : { cause: graceful.outcome.error },
    );
  }
}

/**
 * One process owns exactly one ASRT network proxy and one host-only native
 * controller. It never launches the target; the native host owns target
 * containment and each command keeps independent runner IPC and a Job.
 */
export async function runAsrtWindowsNetworkBrokerProcess(
  requestFile: string,
): Promise<number> {
  let controller: WindowsNativeControllerProcess | undefined;
  let stopLifetimeObservation: (() => void) | undefined;
  let readyWritten = false;
  const cleanupFailures: unknown[] = [];
  try {
    const request = JSON.parse(await readFile(requestFile, 'utf8')) as WindowsNetworkBrokerRequest;
    await rm(requestFile, { force: true });
    if (
      request.version !== 1
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        request.setupGenerationNonce,
      )
      || request.config.filesystem.disabled !== true
      || !path.isAbsolute(request.cwd)
      || !path.isAbsolute(request.srtWinPath)
      || !/^[0-9a-f]{64}$/i.test(request.srtWinSha256)
      || !path.isAbsolute(request.controllerExecutable)
      || !/^[0-9a-f]{64}$/i.test(request.controllerSha256)
      || request.controllerProtocol !== WINDOWS_SANDBOX_V2_PROTOCOL
      || !/^S-\d+(?:-\d+)+$/i.test(request.expectedSandboxUserSid)
      || !/^S-\d+(?:-\d+)+$/i.test(request.expectedSandboxGroupSid)
    ) {
      throw new Error('Windows network broker request is invalid or enables filesystem authority.');
    }
    const srtWinBytes = await readFile(request.srtWinPath);
    if (
      createHash('sha256').update(srtWinBytes).digest('hex')
      !== request.srtWinSha256.toLowerCase()
    ) {
      throw new Error('ASRT Windows runner artifact changed before broker startup.');
    }
    const controllerBytes = await readFile(request.controllerExecutable);
    if (
      createHash('sha256').update(controllerBytes).digest('hex')
      !== request.controllerSha256.toLowerCase()
    ) {
      throw new Error('Windows native controller artifact changed before broker startup.');
    }
    const endpoints = new Set(
      request.endpoints.map((item) => `${item.host.toLowerCase()}:${item.port}`),
    );
    const callback: SandboxAskCallback | undefined = request.allowAllNetwork
      ? async () => true
      : endpoints.size === 0
        ? undefined
        : async ({ host, port }) => (
            port !== undefined && endpoints.has(`${host.toLowerCase()}:${port}`)
          );
    await SandboxManager.initialize(request.config, callback);
    const sentinel = `KODAX_WINDOWS_V2_${randomUUID()}`;
    const wrapped = await SandboxManager.wrapWithSandboxArgv(
      `echo ${sentinel}`,
      'cmd',
      undefined,
      undefined,
      request.cwd,
    );
    if (wrapped.argv.length < 2 || !wrapped.argv.some((value) => value.includes(sentinel))) {
      throw new Error('ASRT Windows wrapper did not preserve the controlled target sentinel.');
    }
    const invocation = splitAsrtWindowsInvocation({
      executable: wrapped.argv[0]!,
      args: wrapped.argv.slice(1),
    });
    const sandboxUser = getWindowsSandboxUserStatus({
      srtWin: resolveSrtWin({ path: request.srtWinPath }),
    });
    if (
      !sandboxUser.sid
      || !sandboxUser.groupSid
      || windowsSandboxAccountDiagnostics(sandboxUser).length > 0
    ) {
      throw new Error('Windows sandbox account is not ready for native shell execution.');
    }
    if (
      sandboxUser.sid.toUpperCase() !== request.expectedSandboxUserSid.toUpperCase()
      || sandboxUser.groupSid.toUpperCase() !== request.expectedSandboxGroupSid.toUpperCase()
    ) {
      throw new Error('Windows sandbox account changed while the network broker was starting.');
    }
    controller = await startWindowsNativeController(request.controllerExecutable);
    writeWindowsNetworkBrokerReady({
      version: 1,
      ok: true,
      asrtExecutable: invocation.executable,
      asrtPrefixArgs: invocation.prefixArgs,
      asrtChildEnvironment: invocation.childEnvironment,
      sandboxUserSid: sandboxUser.sid,
      sandboxGroupSid: sandboxUser.groupSid,
      controllerPipe: controller.pipe,
    });
    readyWritten = true;
    const brokerLifetime = new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        process.stdin.off('end', finish);
        process.stdin.off('close', finish);
        process.off('SIGINT', finish);
        process.off('SIGTERM', finish);
        process.stdin.pause();
        resolve();
      };
      stopLifetimeObservation = finish;
      process.stdin.once('end', finish);
      process.stdin.once('close', finish);
      process.once('SIGINT', finish);
      process.once('SIGTERM', finish);
      if (process.stdin.readableEnded || process.stdin.destroyed) finish();
      else process.stdin.resume();
    });
    const controllerLifetime = controller.exit.then((outcome) => {
      if (controller?.stopping) return;
      throw new Error(
        `Windows native controller exited while its broker was active `
        + `(code ${String(outcome.code)}, signal ${String(outcome.signal)}): `
        + controller!.stderrTail().trim(),
        outcome.error === undefined ? undefined : { cause: outcome.error },
      );
    });
    await Promise.race([brokerLifetime, controllerLifetime]);
    if (controller.outcome !== undefined && !controller.stopping) {
      throw new Error('Windows native controller exited before broker shutdown completed.');
    }
  } catch (error: unknown) {
    if (!readyWritten) {
      try {
        writeWindowsNetworkBrokerReady({ version: 1, ok: false, error: errorText(error) });
        readyWritten = true;
      } catch (reportError: unknown) {
        cleanupFailures.push(reportError);
      }
    }
    cleanupFailures.push(error);
  } finally {
    stopLifetimeObservation?.();
    if (controller !== undefined) {
      try {
        await stopWindowsNativeController(controller);
      } catch (error: unknown) {
        cleanupFailures.push(error);
      }
    }
    try {
      SandboxManager.cleanupAfterCommand();
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      await SandboxManager.reset();
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
    try {
      await rm(requestFile, { force: true });
    } catch (error: unknown) {
      cleanupFailures.push(error);
    }
  }
  if (cleanupFailures.length > 0) {
    process.stderr.write(
      `Windows network broker failed: ${cleanupFailures.map(errorText).join(' | ')}\n`,
    );
    return 1;
  }
  return 0;
}
