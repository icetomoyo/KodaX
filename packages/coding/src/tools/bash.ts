import { spawn } from 'child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter as pathDelimiter, dirname, join as pathJoin } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  emitKodaXDiagnostic,
  isCurrentProcessWindowsJobContained,
  killChildProcessTree,
  killChildProcessTreeSync,
  markChildProcessTreeCleanupVerified,
  registerManagedChildProcess,
  prepareWindowsManagedProcess,
  WindowsManagedProcessStartError,
  withManagedChildProcessConfigHome,
} from '@kodax-ai/agent';
import {
  KODAX_DEFAULT_TIMEOUT,
  KODAX_HARD_TIMEOUT,
  KODAX_MAX_BASH_TIMEOUT_SECONDS,
} from '../constants.js';
import type {
  KodaXPreparedShellSandboxInvocation,
  KodaXToolExecutionContext,
} from '../types.js';
import type { StructuredToolResult } from './types.js';
import { resolveExecutionCwd } from '../runtime-paths.js';
import { getGovernedMemoryShellWriteDenial } from '../permissions/permission.js';
import { getManagedProcessInvocation } from '../extensions/managed-process.js';
import {
  BASH_CAPTURE_COMPLETE_MARKER,
  BASH_CAPTURE_INCOMPLETE_MARKER,
  appendBashOutputChunk,
  createBashOutputCollector,
  decodeBashOutputBuffer,
  disposeBashOutputCollector,
  finishBashOutputCollector,
  finishBashOutputRecovery,
  startBashOutputRecovery,
  type BashOutputCollector,
  type BashOutputDecodeResult,
} from './bash-output-collector.js';
import { filterBashOutputBodies } from './output-filters/registry.js';
import {
  getToolResultPolicy,
  TOOL_RESULT_INCOMPLETE_MARKER,
} from './tool-result-policy.js';
import { persistToolOutput } from './truncate.js';
import {
  createShellCommandInvocation,
  PowerShellCommandLengthError,
  resolveShellExecution,
  type ShellCommandInvocation,
} from '../shell-execution/resolver.js';
import {
  hardenShellCommandEnvironment,
} from '../shell-execution/environment.js';

const BACKGROUND_ABORT_KILL_MS = process.platform === 'win32' ? 5_000 : 2_000;
const FOREGROUND_CLOSE_DRAIN_MS = process.platform === 'win32' ? 2_000 : 1_000;

function resolveMaxBashTimeoutSeconds(configured: number | undefined): number {
  if (configured === undefined || typeof configured !== 'number' || !Number.isFinite(configured)) {
    return KODAX_HARD_TIMEOUT;
  }
  return Math.min(KODAX_MAX_BASH_TIMEOUT_SECONDS, Math.max(1, Math.floor(configured)));
}

function timeoutCapSuffix(maxTimeout: number, capped: boolean): string {
  return capped ? ` (capped at ${maxTimeout}s)` : '';
}

function higherTimeoutRetryHint(timeout: number, maxTimeout: number, capped: boolean): string | undefined {
  return !capped && timeout < maxTimeout
    ? `If the command legitimately needs more time, retry with a higher timeout (up to ${maxTimeout}s).`
    : undefined;
}

type ManagedChildProcess = Parameters<typeof killChildProcessTree>[0];
type KillChildProcessTreeOptions = NonNullable<Parameters<typeof killChildProcessTree>[1]>;

interface StreamRecovery {
  readonly path?: string;
  readonly error?: string;
}

interface ForegroundOutputRecovery {
  readonly stdout: StreamRecovery;
  readonly stderr: StreamRecovery;
}

class ShellSandboxPreStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ShellSandboxPreStartError';
  }
}

function closePreparedShellInput(
  proc: ManagedChildProcess,
  prefix: Uint8Array | undefined,
  signal: AbortSignal | undefined,
  deadlineAt: number,
  processControl: KodaXPreparedShellSandboxInvocation['processControl'],
): Promise<void> {
  if (processControl !== undefined) {
    return processControl.closeInput(proc, signal, deadlineAt);
  }
  const stdin = proc.stdin;
  if (stdin === null) {
    return prefix === undefined
      ? Promise.resolve()
      : Promise.reject(new Error('Native shell bootstrap pipe was not created.'));
  }
  if (signal?.aborted) {
    return Promise.reject(new DOMException('Operation aborted', 'AbortError'));
  }
  if (prefix === undefined) {
    // Ordinary shells do not receive a bootstrap payload. Closing their input is
    // therefore not a delivery phase that may fail the command: under a busy
    // host the command deadline can expire after spawn but before Node reports
    // the writable-side `finish` event. Keep a listener through `close` so a
    // delayed EPIPE remains observed, then let the command timeout path collect
    // any stdout/stderr and stop the already-started process.
    const observeCloseError = (): void => undefined;
    const releaseCloseErrorObserver = (): void => {
      stdin.off('error', observeCloseError);
    };
    stdin.on('error', observeCloseError);
    stdin.once('close', releaseCloseErrorObserver);
    stdin.end();
    return Promise.resolve();
  }
  if (Date.now() >= deadlineAt) {
    return Promise.reject(new Error('Native shell bootstrap delivery timed out.'));
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => finish(new Error('Native shell bootstrap delivery timed out.')),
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
    const onError = (): void => finish(new Error('Native shell bootstrap delivery failed.'));
    const onAbort = (): void => finish(new DOMException('Operation aborted', 'AbortError'));
    const onClose = (): void => {
      stdin.off('error', onError);
      if (!settled) finish(new Error('Native shell bootstrap pipe closed before delivery completed.'));
    };
    // The end callback can precede a delayed EPIPE from the final flush. Keep
    // observing stream errors until close so a request failure cannot escape as
    // an uncaught process-level exception.
    stdin.on('error', onError);
    stdin.once('close', onClose);
    stdin.once('finish', () => finish());
    signal?.addEventListener('abort', onAbort, { once: true });
    stdin.end(prefix);
  });
}

function collectPreparedShellControl(
  proc: ManagedChildProcess,
  fd: 3,
  maxOutputBytes: number,
): Promise<Uint8Array> {
  const control = proc.stdio[fd];
  if (control === null || control === undefined || typeof control.on !== 'function') {
    return Promise.reject(new Error('Sandbox broker control pipe was not created.'));
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      control.off('data', onData);
      control.off('error', onError);
      control.off('end', onEnd);
      control.off('close', onClose);
      if (error === undefined) resolve(Buffer.concat(chunks));
      else reject(error);
    };
    const onData = (chunk: Buffer): void => {
      bytes += chunk.byteLength;
      if (bytes > maxOutputBytes) {
        finish(new Error(`Sandbox broker control output exceeded ${maxOutputBytes} bytes.`));
        control.destroy();
        return;
      }
      chunks.push(chunk);
    };
    const onError = (error: Error): void => finish(error);
    const onEnd = (): void => finish();
    const onClose = (): void => finish();
    control.on('data', onData);
    control.once('error', onError);
    control.once('end', onEnd);
    control.once('close', onClose);
  });
}

function waitForChildSpawn(proc: ManagedChildProcess): Promise<void> {
  if (proc.pid !== undefined) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const finish = (error?: Error): void => {
      proc.off('spawn', onSpawn);
      proc.off('error', onError);
      if (error === undefined) resolve();
      else reject(error);
    };
    const onSpawn = (): void => finish(
      proc.pid === undefined ? new Error('Shell process spawned without a process id.') : undefined,
    );
    const onError = (error: Error): void => finish(error);
    proc.once('spawn', onSpawn);
    proc.once('error', onError);
  });
}

type ChildProcessSettlement =
  | { readonly type: 'close'; readonly code: number | null }
  | { readonly type: 'error'; readonly error: Error };

function observeChildSettlement(proc: ManagedChildProcess): Promise<ChildProcessSettlement> {
  return new Promise<ChildProcessSettlement>((resolve) => {
    const finish = (result: ChildProcessSettlement): void => {
      proc.off('close', onClose);
      proc.off('error', onError);
      resolve(result);
    };
    const onClose = (code: number | null): void => finish({ type: 'close', code });
    const onError = (error: Error): void => finish({ type: 'error', error });
    proc.once('close', onClose);
    proc.once('error', onError);
  });
}

function sandboxLifecycleErrorDetail(error: unknown): string {
  if (error instanceof AggregateError) {
    const details = error.errors.map(sandboxLifecycleErrorDetail).filter(Boolean);
    return [error.message, ...details].join(': ');
  }
  if (error instanceof Error) {
    const cause = error.cause === undefined ? '' : `: ${sandboxLifecycleErrorDetail(error.cause)}`;
    return `${error.message}${cause}`;
  }
  return String(error);
}

export interface BashToolMetadata extends Readonly<Record<string, unknown>> {
  readonly exitCode: number | null;
  readonly interrupted: boolean;
  readonly hasStderr: boolean;
  readonly outputPath?: string;
  readonly cancelled?: true;
  readonly outcomeUnknown?: true;
  readonly cleanupUnverified?: true;
  readonly cleanupUnverifiedPid?: number;
}

function bashResult(
  content: string,
  meta: {
    readonly isError: boolean;
    readonly exitCode: number | null;
    readonly interrupted: boolean;
    readonly hasStderr: boolean;
    readonly outputPath?: string;
    readonly cancelled?: true;
    readonly outcomeUnknown?: true;
    readonly cleanupUnverified?: true;
    readonly cleanupUnverifiedPid?: number;
    readonly stopTurn?: true;
  },
): StructuredToolResult {
  const cleanupUnverifiedPid =
    typeof meta.cleanupUnverifiedPid === 'number'
    && Number.isInteger(meta.cleanupUnverifiedPid)
    && meta.cleanupUnverifiedPid > 0
      ? meta.cleanupUnverifiedPid
      : undefined;
  const metadata: BashToolMetadata = {
    exitCode: meta.exitCode,
    interrupted: meta.interrupted,
    hasStderr: meta.hasStderr,
    ...(meta.outputPath !== undefined ? { outputPath: meta.outputPath } : {}),
    ...(meta.cancelled === true ? { cancelled: true } : {}),
    ...(meta.outcomeUnknown === true ? { outcomeUnknown: true } : {}),
    ...(meta.cleanupUnverified === true ? { cleanupUnverified: true } : {}),
    ...(cleanupUnverifiedPid !== undefined ? { cleanupUnverifiedPid } : {}),
  };
  return {
    content,
    isError: meta.isError,
    metadata,
    ...(meta.stopTurn === true ? { stopTurn: true } : {}),
  };
}

function cancelledCommandResult(command: string): string {
  return `Command: ${command}\n[Cancelled] Operation cancelled by user`;
}

function commandPreparationTimeoutResult(
  command: string,
  timeout: number,
  maxTimeout: number,
  capped: boolean,
): string {
  return `Command: ${command}\n[Timeout] Command was not started because preparation exceeded ${timeout}s${timeoutCapSuffix(maxTimeout, capped)}`;
}

function exposeCurrentRuntimeOnPath(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment };
  const pathName = Object.keys(result).find((name) => name.toUpperCase() === 'PATH') ?? 'PATH';
  const runtimeDirectory = dirname(process.execPath);
  const entries = (result[pathName] ?? '').split(pathDelimiter).filter(Boolean);
  if (!entries.some((entry) => entry.toLowerCase() === runtimeDirectory.toLowerCase())) {
    result[pathName] = [runtimeDirectory, ...entries].join(pathDelimiter);
  }
  return result;
}

function directShellEnvironment(
  executable: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  const isCurrentRuntime = process.platform === 'win32'
    ? executable.toLowerCase() === process.execPath.toLowerCase()
    : executable === process.execPath;
  if (!isCurrentRuntime) delete result.ELECTRON_RUN_AS_NODE;
  delete result.KODAX_EFFECT_COMMAND_JSON;
  return result;
}

async function startStreamRecovery(collector: BashOutputCollector): Promise<StreamRecovery> {
  try {
    return { path: await startBashOutputRecovery(collector) };
  } catch (error) {
    return {
      path: collector.spoolPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function startForegroundOutputRecovery(
  stdout: BashOutputCollector,
  stderr: BashOutputCollector,
): Promise<ForegroundOutputRecovery> {
  return {
    stdout: await startStreamRecovery(stdout),
    stderr: await startStreamRecovery(stderr),
  };
}

async function finishForegroundOutputRecovery(
  recovery: ForegroundOutputRecovery,
  stdout: BashOutputCollector,
  stderr: BashOutputCollector,
): Promise<void> {
  if (recovery.stdout.path) await finishBashOutputRecovery(stdout);
  else await disposeBashOutputCollector(stdout);
  if (recovery.stderr.path) await finishBashOutputRecovery(stderr);
  else await disposeBashOutputCollector(stderr);
}

/**
 * Splits a stream into lines for a monitor. Lines that arrive before the
 * monitor is registered wait for it; `end` passes on an unfinished last line.
 */
function createLineSplitter(): {
  readonly write: (chunk: Buffer) => void;
  readonly attach: (onLine: (line: string) => void) => void;
  readonly end: () => void;
} {
  // A character split across chunks is kept whole.
  const decoder = new StringDecoder('utf8');
  let rest = '';
  let onLine: ((line: string) => void) | undefined;
  const early: string[] = [];
  const emit = (line: string): void => {
    if (onLine === undefined) early.push(line);
    else onLine(line);
  };
  return {
    write(chunk) {
      const lines = (rest + decoder.write(chunk)).split(/\r?\n/);
      rest = lines.pop() ?? '';
      for (const line of lines) emit(line);
    },
    attach(handler) {
      onLine = handler;
      for (const line of early.splice(0)) handler(line);
    },
    end() {
      rest += decoder.end();
      if (rest !== '') emit(rest);
      rest = '';
    },
  };
}

async function buildGuaranteedOversizeResult(
  command: string,
  exitCode: number | null,
  stdout: BashOutputCollector,
  stderr: BashOutputCollector,
  ctx: KodaXToolExecutionContext,
): Promise<{ readonly content: string; readonly outputPath?: string } | undefined> {
  const policy = getToolResultPolicy('bash');
  const totalBytes = stdout.totalBytes + stderr.totalBytes;
  const totalLines = stdout.totalLines + stderr.totalLines;
  const capacityTokens = ctx.toolResultCapacityTokens ?? ctx.maximumInputTokens;
  const exceedsCapacity = capacityTokens !== undefined
    && totalBytes > Math.max(0, Math.floor(capacityTokens)) * 4;
  const exceedsPolicy = totalBytes > policy.maxBytes || totalLines > policy.maxLines;
  if (!exceedsPolicy && !exceedsCapacity) return undefined;

  const recovery = await startForegroundOutputRecovery(stdout, stderr);
  if (!recovery.stdout.path || !recovery.stderr.path) {
    await finishForegroundOutputRecovery(recovery, stdout, stderr);
    const availablePath = recovery.stdout.path ?? recovery.stderr.path;
    return {
      content: [
        `Command: ${command}`,
        `Exit: ${exitCode}`,
        ...(['stdout', 'stderr'] as const).map(stream => recovery[stream].path
          ? `${stream} recovery: ${recovery[stream].path}`
          : `${stream} recovery unavailable: ${recovery[stream].error ?? 'Recovery file could not be created.'}`),
        `[${TOOL_RESULT_INCOMPLETE_MARKER}. Raw Bash output exceeded its capture budget and recovery creation failed; output was not materialized inline.]`,
      ].join('\n'),
      ...(availablePath !== undefined ? { outputPath: availablePath } : {}),
    };
  }
  const stdoutComplete = await finishBashOutputRecovery(stdout);
  const stderrComplete = await finishBashOutputRecovery(stderr);
  const completion = stdoutComplete && stderrComplete
    ? 'Both artifacts are sealed with KODAX_CAPTURE_COMPLETE.'
    : 'At least one artifact could not be sealed; inspect its tail before relying on completeness.';
  let recoveryPath = recovery.stdout.path;
  try {
    recoveryPath = await persistToolOutput('bash-recovery-manifest', [
      `Command: ${command}`,
      `Exit: ${exitCode}`,
      `stdout recovery: ${recovery.stdout.path}`,
      `stderr recovery: ${recovery.stderr.path}`,
      completion,
    ].join('\n'), ctx);
  } catch {
    // The sealed stream artifacts remain recoverable and are still surfaced.
  }
  let registrationWarning: string | undefined;
  try {
    if (ctx.toolCallId) ctx.recordToolResultArtifact?.(ctx.toolCallId, recoveryPath);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    registrationWarning = `[warn] Bash recovery artifact registration failed: ${detail}`;
  }
  return {
    content: [
      `Command: ${command}`,
      `Exit: ${exitCode}`,
      `stdout recovery: ${recovery.stdout.path}`,
      `stderr recovery: ${recovery.stderr.path}`,
      completion,
      ...(registrationWarning ? [registrationWarning] : []),
      `[${TOOL_RESULT_INCOMPLETE_MARKER}. Raw Bash output exceeded `
        + `${exceedsPolicy ? `the ${policy.maxBytes}-byte/${policy.maxLines}-line policy` : 'the active request capacity'} `
        + `and was not materialized inline. Full output saved to: ${recoveryPath}.]`,
    ].join('\n'),
    outputPath: recoveryPath,
  };
}

function openBackgroundLog(outputFile: string): Promise<WriteStream> {
  return new Promise<WriteStream>((resolve, reject) => {
    const stream = createWriteStream(outputFile, { flags: 'wx', mode: 0o600 });
    const onOpen = (): void => {
      stream.off('error', onError);
      resolve(stream);
    };
    const onError = (error: Error): void => {
      stream.off('open', onOpen);
      reject(error);
    };
    stream.once('open', onOpen);
    stream.once('error', onError);
  });
}

function killChildProcessTreeBestEffort(
  proc: ManagedChildProcess,
  options?: KillChildProcessTreeOptions,
  onSettled?: () => void,
): void {
  void killChildProcessTree(proc, options)
    .catch(() => undefined)
    .then(() => {
      if (!onSettled) return;
      try {
        onSettled();
      } catch {
        // Kill cleanup is an observer path; it must never promote a cancelled
        // shell command into a process-level unhandled rejection.
      }
    })
    .catch(() => {});
}

async function decodeCollector(collector: BashOutputCollector): Promise<BashOutputDecodeResult> {
  const buffer = await finishBashOutputCollector(collector);
  try {
    return decodeBashOutputBuffer(buffer);
  } finally {
    // The decoded string is the canonical in-memory representation from here;
    // retaining the raw Buffer would double steady-state memory for large output.
    collector.finalBuffer = undefined;
  }
}

const WINDOWS_CMD_INLINE_MULTILINE_RE =
  /(?:^|[\s&|;])(?:"[^"]*\b(?:python3?|node|ruby|perl)(?:\.exe)?"|\b(?:python3?|node|ruby|perl)(?:\.exe)?)\s+(?:-\w+(?:\s+(?![-"'])\S+)?\s+)*-[ce]\s+["'][\s\S]*[\r\n]/i;
const WINDOWS_CMD_HEREDOC_RE =
  /<<-?\s*(['"])?[A-Za-z_][A-Za-z0-9_]*\1?[ \t]*(?:\r?\n|$)/;

/**
 * Y-1/Y-2: Pre-flight Fail-Closed check for Windows cmd.exe patterns that
 * cmd silently truncates or mangles (often returning Exit: 0 with no output).
 */
function detectWindowsCmdFailClosedError(
  command: string,
  usesWindowsCmd: boolean,
): string | undefined {
  if (!usesWindowsCmd) return undefined;
  if (WINDOWS_CMD_HEREDOC_RE.test(command)) {
    return '[Tool Error] Windows cmd.exe does not support POSIX heredoc (<<EOF). Write a script file with the write tool and execute it instead.';
  }
  if (WINDOWS_CMD_INLINE_MULTILINE_RE.test(command)) {
    return '[Tool Error] Windows cmd.exe truncates multi-line inline scripts passed via -c/-e (often exiting 0 silently without running the body). Write a .py/.js/.rb/.pl file and execute that file instead.';
  }
  if (/[\r\n]/.test(command)) {
    return '[Tool Error] Windows cmd.exe cannot execute commands containing raw newlines (cmd silently truncates at the first newline and may exit 0). Write a script file (e.g. .py/.js/.ps1/.cmd) and execute it instead, or join single-line statements with &&.';
  }
  return undefined;
}

/**
 * Y-1/Y-2: Post-flight detection of Windows cmd gotchas kept as a defense-in-depth
 * hint generator for any legacy or timeout paths.
 */
function detectWindowsCmdGotchas(
  command: string,
  usesWindowsCmd: boolean,
): string[] {
  if (!usesWindowsCmd) return [];
  const hints: string[] = [];

  if (WINDOWS_CMD_INLINE_MULTILINE_RE.test(command)) {
    hints.push(
      '[hint] Windows cmd mangles multi-line inline scripts passed via -c/-e; the script body may not reach the interpreter. Write a .py/.js/.rb/.pl file and run it instead.',
    );
  }

  if (WINDOWS_CMD_HEREDOC_RE.test(command)) {
    hints.push(
      '[hint] Windows cmd does not support heredoc (<<EOF). Write a script file or use PowerShell with a here-string.',
    );
  }

  return hints;
}

interface PreparedShellCommand {
  readonly command: string;
  readonly cwd: string;
  readonly invocation: ShellCommandInvocation;
  readonly timeout: number;
  readonly maxTimeout: number;
  readonly deadlineAt: number;
  readonly capped: boolean;
  readonly runInBackground: boolean;
  /** Set for a monitor; with `timeoutMs` it is stopped once that time has passed. */
  readonly monitor?: { readonly timeoutMs?: number };
  readonly usesWindowsCmd: boolean;
}

export async function toolBashStructured(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  return withManagedChildProcessConfigHome(ctx.configHome, () => toolBashInHome(input, ctx));
}

export async function toolBash(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  const result = await toolBashStructured(input, ctx);
  return result.content as string;
}

async function toolBashInHome(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  const toolInput = { ...input };
  const permissionMode = ctx.resolveShellPermissionMode?.();
  const directHostExecution = permissionMode === 'full-access';
  const command = toolInput.command as string;
  const fixedProcess = getManagedProcessInvocation(command);
  const maxTimeout = resolveMaxBashTimeoutSeconds(ctx.maxBashTimeoutSeconds);
  const rawUserTimeout = fixedProcess?.timeoutSeconds ?? toolInput.timeout as number | undefined;
  const validUserTimeout = typeof rawUserTimeout === 'number' && Number.isFinite(rawUserTimeout) && rawUserTimeout > 0
    ? rawUserTimeout
    : undefined;
  const timeout = Math.min(maxTimeout, validUserTimeout ?? KODAX_DEFAULT_TIMEOUT);
  const deadlineAt = Date.now() + timeout * 1000;
  const capped = validUserTimeout !== undefined && validUserTimeout > maxTimeout;
  // A monitor is a background command whose output lines reach the Session as events.
  const monitor = fixedProcess === undefined && toolInput.monitor === true;
  const runInBackground = fixedProcess === undefined
    ? monitor || ((toolInput.run_in_background as boolean) ?? false) : false;
  if (ctx.allowBackgroundShell === false && (runInBackground || monitor)) {
    return bashResult(
      '[Tool Error] Background and monitor shell commands are disabled by host policy. Run the command in the foreground instead.',
      { isError: true, exitCode: null, interrupted: false, hasStderr: false },
    );
  }
  if (monitor && ctx.backgroundShells === undefined) {
    return bashResult(
      '[Tool Error] monitor is unavailable here: nothing keeps this Session running to hear the lines. '
        + 'Run the command with run_in_background and read its output file instead.',
      { isError: true, exitCode: null, interrupted: false, hasStderr: false },
    );
  }
  const cwd = resolveExecutionCwd(ctx);
  const usesWindowsCmd =
    fixedProcess === undefined && process.platform === 'win32'
    && (ctx.shellExecution === undefined || ctx.shellExecution.shell.kind === 'cmd');
  const cmdFailClosedError = detectWindowsCmdFailClosedError(command, usesWindowsCmd);
  if (cmdFailClosedError !== undefined) {
    return bashResult(cmdFailClosedError, {
      isError: true, exitCode: null, interrupted: false, hasStderr: false,
    });
  }
  const legacyEnvSource = ctx.sessionScratchDir
    ? {
      ...process.env,
      KODAX_SESSION_TMP: ctx.sessionScratchDir,
    }
    : process.env;
  const legacyEnv = exposeCurrentRuntimeOnPath(
    hardenShellCommandEnvironment(
      legacyEnvSource,
      usesWindowsCmd ? 'cmd' : 'bash',
      process.platform,
    ),
  );
  const legacyCommandInvocation = usesWindowsCmd
    ? {
      executable: legacyEnv.ComSpec ?? legacyEnv.COMSPEC ?? 'cmd.exe',
      args: [
        '/d',
        '/v:off',
        '/s',
        '/c',
        command.trimStart().startsWith('"') ? `"${command.trimStart()}"` : command,
      ],
      env: legacyEnv,
      windowsVerbatimArguments: true as const,
    }
    : undefined;
  let commandInvocation:
    | ReturnType<typeof createShellCommandInvocation>
    | undefined;
  if (ctx.shellExecution !== undefined) {
    if (ctx.abortSignal?.aborted) {
      return bashResult(cancelledCommandResult(command), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
      });
    }
    try {
      const resolved = await resolveShellExecution(
        ctx.shellExecution,
        cwd,
        ctx.sessionScratchDir,
        ctx.abortSignal,
      );
      commandInvocation = fixedProcess === undefined
        ? createShellCommandInvocation(resolved, command)
        : { executable: fixedProcess.executable, args: [...fixedProcess.args], env: resolved.env };
    } catch (error) {
      if (error instanceof PowerShellCommandLengthError) {
        return bashResult(error.message, {
          isError: true, exitCode: null, interrupted: false, hasStderr: false,
        });
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return bashResult(cancelledCommandResult(command), {
          isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      return bashResult(
        `[Error] Command was not started because the configured shell environment could not be resolved: ${message}`,
        { isError: true, exitCode: null, interrupted: false, hasStderr: false },
      );
    }
  }
  let sandboxInvocation:
    | Awaited<ReturnType<NonNullable<typeof ctx.shellSandbox>['prepare']>>
    | undefined;
  let sandboxPreparationDiagnostic: string | undefined;
  // 固定 argv 沿原 Bash 权限/沙箱/结算链路执行，绝不交给平台 shell 重新解释参数。
  if (fixedProcess !== undefined && commandInvocation === undefined) {
    commandInvocation = { executable: fixedProcess.executable, args: [...fixedProcess.args], env: legacyEnv };
  }
  if (!directHostExecution && ctx.shellSandbox) {
    try {
      sandboxInvocation = await ctx.shellSandbox.prepare({
        toolCallId: ctx.toolCallId,
        toolInput,
        command,
        executable: commandInvocation?.executable ?? legacyCommandInvocation?.executable,
        args: commandInvocation?.args ?? legacyCommandInvocation?.args,
        cwd,
        env: commandInvocation?.env ?? legacyEnv,
        windowsVerbatimArguments: commandInvocation?.windowsVerbatimArguments
          ?? legacyCommandInvocation?.windowsVerbatimArguments,
        signal: ctx.abortSignal,
        deadlineAt,
        fallbackToNormalExecution: false,
        reportObservation: ctx.reportToolSandboxObservation,
      });
    } catch (error: unknown) {
      if (ctx.abortSignal?.aborted) {
        return bashResult(cancelledCommandResult(command), {
          isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
        });
      }
      if (Date.now() >= deadlineAt) {
        return bashResult(commandPreparationTimeoutResult(command, timeout, maxTimeout, capped), {
          isError: true, exitCode: null, interrupted: true, hasStderr: false,
        });
      }
      sandboxPreparationDiagnostic = error instanceof Error ? error.message : String(error);
    }
  }
  const ordinaryInvocation: ShellCommandInvocation = commandInvocation
    ?? legacyCommandInvocation
    ?? { executable: '/bin/sh', args: ['-c', command], env: legacyEnv };
  const preparedCommand: PreparedShellCommand = {
    command,
    cwd,
    invocation: ordinaryInvocation,
    timeout,
    maxTimeout,
    deadlineAt,
    capped,
    runInBackground,
    ...(monitor ? { monitor: rawUserTimeout === undefined ? {} : { timeoutMs: rawUserTimeout * 1000 } } : {}),
    usesWindowsCmd,
  };
  const executeAtHostBoundary = async (
    reason: 'direct-host' | 'sandbox_unavailable' | 'sandbox_denied',
    diagnostic?: string,
    observationReason?: 'not_ready' | 'prepare_failed' | 'backend_failed',
  ): Promise<StructuredToolResult> => {
    if (ctx.abortSignal?.aborted) {
      return bashResult(cancelledCommandResult(command), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
      });
    }
    const memoryDenial = getGovernedMemoryShellWriteDenial(command, cwd, ctx.configHome);
    if (memoryDenial) {
      return bashResult(memoryDenial, {
        isError: true, exitCode: null, interrupted: false, hasStderr: false,
      });
    }
    if (reason !== 'direct-host' && diagnostic !== undefined) {
      emitKodaXDiagnostic({ source: 'coding:bash', level: 'warn',
        message: 'Sandbox target did not start; requesting host-boundary authorization.',
        detail: { reason, diagnostic, toolCallId: ctx.toolCallId, runtimeRunId: ctx.runtimeRunId } });
    }
    const authorize = ctx.authorizeShellHostExecution;
    if (authorize === undefined) {
      return bashResult(
        reason === 'direct-host'
          ? '[Blocked] Direct host execution requires a host policy decision.'
          : '[Sandbox boundary] Command was not started because the selected OS sandbox '
            + 'was unavailable. Host execution requires a new permission decision.'
            + (diagnostic === undefined ? '' : ` Diagnostic: ${diagnostic}`),
        { isError: true, exitCode: null, interrupted: false, hasStderr: false },
      );
    }
    const decision = await authorize({
      toolCallId: ctx.toolCallId,
      toolInput,
      command,
      cwd,
      executable: ordinaryInvocation.executable,
      args: ordinaryInvocation.args,
      reason,
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(diagnostic === undefined ? {} : { diagnostic }),
    });
    if (ctx.abortSignal?.aborted) {
      return bashResult(cancelledCommandResult(command), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
      });
    }
    if (decision !== true) {
      return bashResult(
        typeof decision === 'string'
          ? decision
          : reason === 'direct-host'
            ? '[Blocked] Direct host execution was not authorized.'
            : '[Denied] Host execution was not authorized after the sandbox boundary.',
        { isError: true, exitCode: null, interrupted: false, hasStderr: false },
      );
    }
    if (observationReason !== undefined) {
      ctx.reportToolSandboxObservation?.({
        version: 1,
        state: 'fallback',
        reason: observationReason,
        execution: 'normal_permission_policy',
      });
    }
    // Approval has its own interaction budget. Execute the already resolved
    // action with a fresh command deadline; never reread input or shell state.
    return executePreparedShellCommand({
      ...preparedCommand,
      deadlineAt: Date.now() + timeout * 1000,
    }, ctx);
  };
  if (directHostExecution) return executeAtHostBoundary('direct-host');
  if (ctx.shellSandbox !== undefined && sandboxInvocation === undefined) {
    if (ctx.abortSignal?.aborted) {
      return bashResult(cancelledCommandResult(command), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false, cancelled: true, stopTurn: true,
      });
    }
    if (Date.now() >= deadlineAt) {
      return bashResult(commandPreparationTimeoutResult(command, timeout, maxTimeout, capped), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false,
      });
    }
    return executeAtHostBoundary(
      sandboxPreparationDiagnostic === undefined ? 'sandbox_denied' : 'sandbox_unavailable',
      sandboxPreparationDiagnostic,
      sandboxPreparationDiagnostic === undefined ? 'not_ready' : 'prepare_failed',
    );
  }
  try {
    return await executePreparedShellCommand(preparedCommand, ctx, sandboxInvocation);
  } catch (error: unknown) {
    if (!(error instanceof ShellSandboxPreStartError)) throw error;
    return executeAtHostBoundary('sandbox_unavailable', error.message, 'backend_failed');
  }
}

async function executePreparedShellCommand(
  prepared: PreparedShellCommand,
  ctx: KodaXToolExecutionContext,
  sandboxInvocation?: KodaXPreparedShellSandboxInvocation,
): Promise<StructuredToolResult> {
  const {
    command, cwd, timeout, maxTimeout, deadlineAt, capped, runInBackground, monitor, usesWindowsCmd,
    invocation: ordinaryInvocation,
  } = prepared;
  let sandboxCleanup:
    | Promise<Awaited<ReturnType<NonNullable<typeof sandboxInvocation>['cleanup']>>>
    | undefined;
  let sandboxControlOutput: Promise<Uint8Array> | undefined;
  let sandboxCleanupError: unknown;
  let targetStartAttested = false;
  let sandboxPreStartUnavailable = false;
  let sandboxPreStartDiagnostic: string | undefined;
  let releaseRunCleanup: ((outcome?: 'deferred') => void) | undefined;
  let retryRunCleanup: () => Promise<void> = async () => undefined;
  let deferredCleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const deferRunCleanup = (): void => {
    if (deferredCleanupTimer) clearTimeout(deferredCleanupTimer);
    try {
      releaseRunCleanup?.('deferred');
    } catch (error: unknown) {
      emitKodaXDiagnostic({
        source: 'coding:bash', level: 'error',
        message: 'Failed to persist deferred Shell cleanup; retrying the status write.', detail: error,
      });
      deferredCleanupTimer = setTimeout(deferRunCleanup, 1_000);
      deferredCleanupTimer.unref();
    }
  };
  let foregroundStopRequested = false;
  let nativeTerminationVerified = false;
  const cleanupSandbox = async (
    execution: 'not_started' | 'started_or_unknown' = 'not_started',
  ): Promise<void> => {
    if (!sandboxInvocation) return;
    if (sandboxCleanupError !== undefined && ctx.registerShellCleanup !== undefined) {
      sandboxCleanup = undefined;
      sandboxCleanupError = undefined;
    }
    sandboxCleanup ??= (async () => {
      let controlOutput: Uint8Array | undefined;
      let controlFailure: unknown;
      if (sandboxControlOutput !== undefined) {
        try {
          controlOutput = await sandboxControlOutput;
        } catch (error: unknown) {
          controlFailure = error;
        }
      }
      try {
        const observation = await sandboxInvocation.cleanup({
          execution,
          ...(controlOutput === undefined ? {} : { controlOutput }),
        });
        if (controlFailure !== undefined) throw controlFailure;
        return observation;
      } catch (cleanupError: unknown) {
        if (controlFailure === undefined || cleanupError === controlFailure) throw cleanupError;
        throw new AggregateError(
          [controlFailure, cleanupError],
          'Sandbox control collection and request cleanup both failed.',
        );
      }
    })()
      .then((observation) => {
        if (observation?.state === 'pre_start_unavailable') {
          if (targetStartAttested) {
            throw new Error('Sandbox cleanup contradicted the attested target start.');
          }
          sandboxPreStartUnavailable = true;
          sandboxPreStartDiagnostic = observation.diagnostic;
          return observation;
        }
        if (observation?.state === 'execution_uncertain') {
          sandboxCleanupError = new Error(observation.diagnostic);
          return observation;
        }
        if (observation) ctx.reportToolSandboxObservation?.(observation);
        return observation;
      })
      .catch((error: unknown) => {
        sandboxCleanupError = error;
        emitKodaXDiagnostic({
          source: 'coding:bash-sandbox',
          level: 'warn',
          message: 'Request-scoped shell sandbox cleanup failed.',
          detail: error,
        });
        return undefined;
      });
    await sandboxCleanup;
  };
  const withSandboxCleanupFailure = (result: string): string => {
    if (sandboxCleanupError === undefined) return result;
    const detail = sandboxLifecycleErrorDetail(sandboxCleanupError);
    return `${result}\n[Error] Required OS sandbox cleanup failed: ${detail}`;
  };
  if (ctx.abortSignal?.aborted) {
    await cleanupSandbox();
    return bashResult(withSandboxCleanupFailure(cancelledCommandResult(command)), {
      isError: true,
      exitCode: null,
      interrupted: true,
      hasStderr: false,
      cancelled: true,
      stopTurn: true,
      ...(sandboxCleanupError !== undefined ? { outcomeUnknown: true } : {}),
    });
  }
  if (Date.now() >= deadlineAt) {
    await cleanupSandbox();
    return bashResult(withSandboxCleanupFailure(commandPreparationTimeoutResult(command, timeout, maxTimeout, capped)), {
      isError: true, exitCode: null, interrupted: true, hasStderr: false,
    });
  }
  const resolvedInvocation = sandboxInvocation ?? ordinaryInvocation;
  const directEnvironment = directShellEnvironment(
    resolvedInvocation.executable,
    resolvedInvocation.env,
  );
  let startWindowsCommand: (() => Promise<void>) | undefined;
  const spawnCommand = async (): Promise<ManagedChildProcess> => {
    const controlChannel = sandboxInvocation?.controlChannel;
    const managed = process.platform === 'win32'
      && sandboxInvocation?.processTreeContainment !== 'native-job'
      && !isCurrentProcessWindowsJobContained()
      ? await prepareWindowsManagedProcess({
        executable: resolvedInvocation.executable, args: resolvedInvocation.args, cwd,
        env: directEnvironment, windowsVerbatimArguments: resolvedInvocation.windowsVerbatimArguments,
        controlPipe: controlChannel !== undefined,
        signal: ctx.abortSignal,
        deadlineAt,
      }) : undefined;
    startWindowsCommand = managed?.start;
    const proc = managed?.child ?? spawn(resolvedInvocation.executable, [...resolvedInvocation.args], {
      shell: false,
      windowsHide: true,
      cwd,
      env: directEnvironment,
      detached: process.platform !== 'win32',
      windowsVerbatimArguments: resolvedInvocation.windowsVerbatimArguments,
      ...(controlChannel === undefined
        ? {}
        : { stdio: ['pipe', 'pipe', 'pipe', 'pipe'] as const }),
    });
    if (controlChannel !== undefined) {
      sandboxControlOutput = collectPreparedShellControl(
        proc,
        controlChannel.fd,
        controlChannel.maxOutputBytes,
      );
      void sandboxControlOutput.catch(() => undefined);
    }
    return proc;
  };

  const spawnManagedCommand = async (
    kind: 'bash' | 'bash-background',
    observeOutput: (proc: ManagedChildProcess) => void,
  ): Promise<{
    readonly proc: ManagedChildProcess;
    readonly settlement: Promise<ChildProcessSettlement>;
    readonly unregister: () => void;
  }> => {
    try {
      await sandboxInvocation?.processControl?.validateStart?.();
    } catch (error: unknown) {
      await cleanupSandbox('not_started');
      throw new ShellSandboxPreStartError(sandboxLifecycleErrorDetail(error));
    }
    let proc: ManagedChildProcess;
    let settlement: Promise<ChildProcessSettlement>;
    try {
      proc = await spawnCommand();
      settlement = observeChildSettlement(proc);
      observeOutput(proc);
    } catch (error: unknown) {
      await cleanupSandbox('not_started');
      throw error;
    }
    try {
      await waitForChildSpawn(proc);
    } catch (error: unknown) {
      await cleanupSandbox('not_started');
      if (sandboxInvocation !== undefined && sandboxCleanupError === undefined) {
        const diagnostic = sandboxPreStartDiagnostic
          ?? `Sandbox wrapper failed before assigning a process id: ${sandboxLifecycleErrorDetail(error)}`;
        throw new ShellSandboxPreStartError(diagnostic);
      }
      throw error;
    }
    let unregister: (() => void) | undefined;
    retryRunCleanup = () => cleanupStartedCommand(proc, () => unregister?.());
    try {
      unregister = registerManagedChildProcess(proc, { kind, command, cwd,
        runtimeRunId: ctx.runtimeRunId }, {
        manualUnregister: true,
        requireDurableRecord: true,
        ...(!runInBackground && ctx.registerShellCleanup ? {
          onRegistered: (reference) => {
            releaseRunCleanup = ctx.registerShellCleanup!(reference, () => {
              // Owner cleanup can arrive before a child Actor's abort signal.
              foregroundStopRequested = true;
              return retryRunCleanup();
            });
          },
        } : {}),
      });
    } catch (error) {
      foregroundStopRequested = !runInBackground;
      if (sandboxInvocation?.processControl !== undefined) {
        try {
          await sandboxInvocation.processControl.terminate(proc);
          nativeTerminationVerified = true;
        } catch (terminationError: unknown) {
          emitKodaXDiagnostic({
            source: 'coding:bash-sandbox',
            level: 'warn',
            message: 'Process cleanup failed after durable child registration was rejected.',
            detail: terminationError,
          });
        }
      } else {
        let termination = killChildProcessTreeSync(proc);
        if (termination.status === 'unknown') {
          try {
            termination = await killChildProcessTree(proc, {
              forceMs: 500,
            });
          } catch (terminationError: unknown) {
            emitKodaXDiagnostic({
              source: 'coding:bash-sandbox',
              level: 'warn',
              message: 'Process cleanup failed after durable child registration was rejected.',
              detail: terminationError,
            });
          }
        }
        if (termination.status === 'unknown') proc.kill('SIGKILL');
      }
      await cleanupSandbox(proc.pid === undefined ? 'not_started' : 'started_or_unknown');
      throw error;
    }
    // Shell tools are non-interactive. In particular, the native runner host must
    // see EOF immediately; stdin is framed by that host without a model-side gate.
    try {
      let deliveryFailure: unknown;
      try {
        if (foregroundStopRequested) throw new DOMException('Operation aborted', 'AbortError');
        await startWindowsCommand?.();
        await closePreparedShellInput(
          proc,
          sandboxInvocation?.stdinPrefix,
          ctx.abortSignal,
          deadlineAt,
          sandboxInvocation?.processControl,
        );
      } catch (error: unknown) {
        deliveryFailure = error;
      }
      let startAttestation: Awaited<ReturnType<NonNullable<
        NonNullable<KodaXPreparedShellSandboxInvocation['processControl']>['attestStart']
      >>> | undefined;
      try {
        startAttestation = await sandboxInvocation?.processControl?.attestStart?.(
          proc,
          ctx.abortSignal,
          deadlineAt,
        );
      } catch (error: unknown) {
        throw deliveryFailure === undefined
          ? error
          : new AggregateError(
              [deliveryFailure, error],
              'Native shell bootstrap delivery and target-start attestation both failed.',
            );
      }
      if (startAttestation?.state === 'pre_start_unavailable') {
        sandboxPreStartUnavailable = true;
        const diagnostic = deliveryFailure === undefined
          ? startAttestation.diagnostic
          : `${startAttestation.diagnostic} Bootstrap delivery also failed: `
            + sandboxLifecycleErrorDetail(deliveryFailure);
        sandboxPreStartDiagnostic = diagnostic;
        throw new ShellSandboxPreStartError(diagnostic);
      }
      targetStartAttested = startAttestation?.state === 'started';
      if (deliveryFailure !== undefined) throw deliveryFailure;
    } catch (error: unknown) {
      let inputFailure = foregroundStopRequested || ctx.abortSignal?.aborted
        ? new DOMException('Operation aborted', 'AbortError') : error;
      if (error instanceof WindowsManagedProcessStartError && sandboxInvocation !== undefined) {
        sandboxPreStartUnavailable = true;
        sandboxPreStartDiagnostic = error.message;
        inputFailure = new ShellSandboxPreStartError(error.message);
      }
      foregroundStopRequested = !runInBackground;
      if (sandboxInvocation?.processControl !== undefined) {
        try {
          await sandboxInvocation.processControl.terminate(proc);
          nativeTerminationVerified = true;
        } catch (terminationError: unknown) {
          inputFailure = new AggregateError(
            [error, terminationError],
            `Native shell bootstrap failed: ${sandboxLifecycleErrorDetail(error)}; `
              + `termination also failed: ${sandboxLifecycleErrorDetail(terminationError)}.`,
          );
        }
      } else {
        killChildProcessTreeSync(proc);
      }
      try {
        await cleanupSandbox(
          inputFailure instanceof ShellSandboxPreStartError ? 'not_started' : 'started_or_unknown',
        );
      } catch (cleanupError: unknown) {
        inputFailure = new AggregateError(
          [inputFailure, cleanupError],
          'Shell input, termination, and sandbox cleanup did not all settle cleanly.',
        );
      }
      // Keep the durable witness if bootstrap cleanup could not be verified.
      // The owner can retry this exact child even though command startup failed.
      if (ctx.registerShellCleanup !== undefined || startWindowsCommand !== undefined) {
        try { await cleanupStartedCommand(proc, unregister); }
        catch (cleanupError: unknown) {
          deferRunCleanup();
          throw new AggregateError([inputFailure, cleanupError],
            `${sandboxLifecycleErrorDetail(inputFailure)} [Unknown] Shell PID: ${proc.pid}; `
              + `cwd: ${cwd}. Cleanup could not be confirmed; descendants may still be running.`);
        }
      } else {
        unregister();
      }
      if (
        sandboxPreStartUnavailable
        && sandboxCleanupError === undefined
        && !ctx.abortSignal?.aborted
      ) {
        throw new ShellSandboxPreStartError(
          sandboxPreStartDiagnostic ?? sandboxLifecycleErrorDetail(inputFailure),
        );
      }
      throw inputFailure;
    }
    return { proc, settlement, unregister };
  };

  const cleanupStartedCommand = async (
    proc: ManagedChildProcess,
    unregister: () => void,
  ): Promise<void> => {
    let treeCleanupVerified = true;
    if (!nativeTerminationVerified && (foregroundStopRequested || ctx.abortSignal?.aborted)
      && sandboxInvocation?.processControl) {
      await sandboxInvocation.processControl.terminate(proc);
      nativeTerminationVerified = true;
    }
    if (sandboxInvocation?.processTreeContainment !== 'native-job') {
      const result = await killChildProcessTree(proc, { forceMs: 500 });
      treeCleanupVerified = result.status !== 'unknown';
      if (result.status === 'unknown') {
        if (startWindowsCommand !== undefined || foregroundStopRequested || ctx.abortSignal?.aborted) {
          throw new Error('Shell process-tree cleanup is unconfirmed.');
        }
        // A naturally completed short-lived command may exit before Windows
        // can capture its identity. Preserve its existing completion semantics;
        // an accepted Stop above must instead retain the cleanup fence.
        emitKodaXDiagnostic({ source: 'coding:bash', level: 'warn',
          message: 'Naturally completed shell process-tree cleanup could not be confirmed.' });
      }
    }
    await cleanupSandbox('started_or_unknown');
    // A native Job sandbox proves in its cleanup that the Job drained, so no descendant outlives the command.
    if (sandboxInvocation?.processTreeContainment === 'native-job' && sandboxCleanupError === undefined) {
      markChildProcessTreeCleanupVerified(proc);
    }
    if (!treeCleanupVerified && (foregroundStopRequested || ctx.abortSignal?.aborted)) {
      throw new Error('Shell process-tree cleanup is unconfirmed.');
    }
    if (sandboxCleanupError !== undefined && ctx.registerShellCleanup !== undefined
      && (foregroundStopRequested || ctx.abortSignal?.aborted)) {
      throw sandboxCleanupError;
    }
    releaseRunCleanup?.();
    if (deferredCleanupTimer) clearTimeout(deferredCleanupTimer);
    releaseRunCleanup = undefined;
    unregister();
  };

  if (runInBackground) {
    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const outputFile = pathJoin(tmpdir(), `kodax-bg-${jobId}.log`);
    let logStream: WriteStream;
    try {
      logStream = await openBackgroundLog(outputFile);
    } catch (error) {
      await cleanupSandbox();
      const message = error instanceof Error ? error.message : String(error);
      return bashResult(
        withSandboxCleanupFailure(
          `[Error] Background command was not started because its output file could not be created: ${message}`,
        ),
        { isError: true, exitCode: null, interrupted: false, hasStderr: false },
      );
    }

    const stopBackgroundChild = (child: ManagedChildProcess): void => {
      if (sandboxInvocation?.processControl !== undefined) {
        // The stop owns native termination; cleanup must not issue a second one.
        nativeTerminationVerified = true;
        void sandboxInvocation.processControl.terminate(child).catch((error: unknown) => {
          emitKodaXDiagnostic({
            source: 'coding:bash-sandbox',
            level: 'warn',
            message: 'Native background command termination was not attested.',
            detail: error,
          });
        });
      } else {
        killChildProcessTreeBestEffort(child, {
          forceMs: BACKGROUND_ABORT_KILL_MS,
          taskkillMs: BACKGROUND_ABORT_KILL_MS,
        });
      }
    };
    const monitorLines = createLineSplitter();
    let proc: ManagedChildProcess;
    let settlement: Promise<ChildProcessSettlement>;
    let unregisterManagedChild: () => void;
    try {
      ({ proc, settlement, unregister: unregisterManagedChild } = await spawnManagedCommand(
        'bash-background',
        (spawned) => {
          logStream.on('error', (error) => {
            try {
              ctx.reportToolProgress?.(`[Background capture failed; stopping command] ${error.message}`);
            } catch {
              // The process stop below is authoritative; progress rendering is optional.
            }
            stopBackgroundChild(spawned);
          });
          spawned.stdout?.pipe(logStream, { end: false });
          spawned.stderr?.pipe(logStream, { end: false });
          if (monitor) spawned.stdout?.on('data', (chunk: Buffer) => monitorLines.write(chunk));
        },
      ));
    } catch (error) {
      logStream.destroy();
      await cleanupSandbox();
      if (error instanceof Error && error.name === 'TimeoutError') {
        return bashResult(withSandboxCleanupFailure(commandPreparationTimeoutResult(command, timeout, maxTimeout, capped)), {
          isError: true, exitCode: null, interrupted: true, hasStderr: false,
        });
      }
      if (error instanceof Error && error.name === 'AbortError') {
        return bashResult(withSandboxCleanupFailure(cancelledCommandResult(command)), {
          isError: true,
          exitCode: null,
          interrupted: true,
          hasStderr: false,
          cancelled: true,
          stopTurn: true,
          ...(sandboxCleanupError !== undefined ? { outcomeUnknown: true } : {}),
        });
      }
      throw error;
    }
    const cleanupOnProcessExit = (): void => { killChildProcessTreeSync(proc); };
    if (
      sandboxInvocation?.processControl === undefined
      && !isCurrentProcessWindowsJobContained()
    ) process.once('exit', cleanupOnProcessExit);
    const abortSignal = ctx.abortSignal;
    let hooksCleared = false;
    let onAbort: (() => void) | undefined;
    const clearProcessHooks = (): void => {
      if (hooksCleared) return;
      hooksCleared = true;
      process.off('exit', cleanupOnProcessExit);
      if (onAbort) abortSignal?.removeEventListener('abort', onAbort);
    };
    const stopBackgroundProcess = (): void => stopBackgroundChild(proc);
    // A Session that outlives this Run keeps the command and hears when it ends.
    const sessionShell = ctx.backgroundShells?.start({
      command, outputFile, stop: stopBackgroundProcess,
      ...(monitor ? { monitor } : {}),
    });
    if (sessionShell !== undefined) monitorLines.attach(sessionShell.line);
    let backgroundCleanup: Promise<void> | undefined;
    const finishBackground = (): Promise<void> => {
      backgroundCleanup ??= cleanupStartedCommand(proc, unregisterManagedChild)
        .finally(clearProcessHooks);
      return backgroundCleanup;
    };
    const reportBackgroundCleanupFailure = (error: unknown): void => {
      emitKodaXDiagnostic({
        source: 'coding:bash-sandbox',
        level: 'warn',
        message: 'Background request cleanup failed after its process settled.',
        detail: error,
      });
      clearProcessHooks();
      if (!logStream.destroyed) logStream.end();
      sessionShell?.settle({ error: error instanceof Error ? error.message : String(error) });
    };
    const backgroundSandboxFailure = (): string | undefined => {
      if (sandboxPreStartUnavailable) {
        const detail = sandboxPreStartDiagnostic ?? 'The sandbox did not start the target.';
        return `\n[Sandbox boundary] ${detail}\n`
          + '[Safety] Background host retry was not attempted after the tool returned.\n';
      }
      if (sandboxCleanupError === undefined) return undefined;
      const detail = sandboxLifecycleErrorDetail(sandboxCleanupError);
      return `\n[Error] Required OS sandbox execution could not be verified: ${detail}\n`
        + '[Safety] The command was not retried because it may have started.\n';
    };
    void settlement.then((result) => {
      monitorLines.end();
      void finishBackground().then(() => {
        const sandboxFailure = backgroundSandboxFailure();
        const settle = (): void => sessionShell?.settle(sandboxFailure !== undefined ? { error: sandboxFailure.trim() }
          : result.type === 'error' ? { error: result.error.message }
          : result.code === null ? {} : { exitCode: result.code });
        if (logStream.destroyed) return settle();
        logStream.write(
          sandboxFailure ?? (result.type === 'close'
            ? `\n[Exit: ${result.code}]\n`
            : `\n[Error: ${result.error.message}]\n`),
        );
        logStream.end(settle);
      }).catch(reportBackgroundCleanupFailure);
    });
    if (sessionShell === undefined && abortSignal?.aborted) {
      stopBackgroundProcess();
    } else if (sessionShell === undefined && abortSignal) {
      onAbort = stopBackgroundProcess;
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    ctx.reportShellExecutionOutcome?.({ success: true });
    const bgContent = sessionShell !== undefined && monitor
      ? `Monitor started as ${sessionShell.id}.\nPID: ${proc.pid}\nOutput: ${outputFile}\n\nEach line it prints to stdout reaches you as a <monitor-event>, also after this turn ends, so there is no need to poll it. You are told when it ends. Stop it with background_shells once you no longer need it.`
      : sessionShell !== undefined
        ? `Command started in background as ${sessionShell.id}.\nPID: ${proc.pid}\nOutput: ${outputFile}\n\nIt keeps running after this turn ends. You are told how it ended when it ends, so there is no need to poll it. Read the output file when you need what it has written so far. Stop it with background_shells.`
        : `Command started in background.\nPID: ${proc.pid}\nOutput: ${outputFile}\n\nUse the read tool to check output when done. A final [Exit: ...] footer confirms capture completed; if it is absent, the command is still running or capture failed.`;
    return bashResult(bgContent, {
      isError: false, exitCode: null, interrupted: false, hasStderr: false, outputPath: outputFile,
    });
  }

  const bashOutputPolicy = getToolResultPolicy('bash');
  const collectorOptions = {
    spoolThresholdBytes: bashOutputPolicy.maxBytes,
    spoolThresholdLines: bashOutputPolicy.maxLines,
    configHome: ctx.configHome,
    sessionId: ctx.contextIdentitySessionId ?? ctx.sessionId,
  };
  const stdout = createBashOutputCollector(collectorOptions);
  const stderr = createBashOutputCollector(collectorOptions);
  const disposeCollectors = (): void => {
    for (const collector of [stdout, stderr]) {
      void disposeBashOutputCollector(collector).catch(error => emitKodaXDiagnostic({
        source: 'coding:bash', level: 'warn', message: 'Bash capture cleanup failed: ' + String(error),
      }));
    }
  };
  let proc: ManagedChildProcess;
  let settlement: Promise<ChildProcessSettlement>;
  let unregisterManagedChild: () => void;
  try {
    ({ proc, settlement, unregister: unregisterManagedChild } = await spawnManagedCommand(
      'bash',
      (spawned) => {
        spawned.stdout?.on('data', (chunk: Buffer) => appendBashOutputChunk(stdout, chunk, spawned.stdout ?? undefined));
        spawned.stderr?.on('data', (chunk: Buffer) => appendBashOutputChunk(stderr, chunk, spawned.stderr ?? undefined));
      },
    ));
  } catch (error) {
    disposeCollectors();
    if (error instanceof Error && error.name === 'TimeoutError') {
      return bashResult(withSandboxCleanupFailure(commandPreparationTimeoutResult(command, timeout, maxTimeout, capped)), {
        isError: true, exitCode: null, interrupted: true, hasStderr: false,
      });
    }
    if (error instanceof Error && error.name === 'AbortError') {
      return bashResult(withSandboxCleanupFailure(cancelledCommandResult(command)), {
        isError: true,
        exitCode: null,
        interrupted: true,
        hasStderr: false,
        cancelled: true,
        stopTurn: true,
        ...(sandboxCleanupError !== undefined ? { outcomeUnknown: true } : {}),
      });
    }
    throw error;
  }
  return new Promise<StructuredToolResult>((resolve, reject) => {
    const cleanupOnProcessExit = (): void => { killChildProcessTreeSync(proc); };
    if (
      sandboxInvocation?.processControl === undefined
      && !isCurrentProcessWindowsJobContained()
    ) process.once('exit', cleanupOnProcessExit);
    let foregroundCommandRegistered = true;
    const unregisterForegroundCommand = (): void => {
      if (!foregroundCommandRegistered) return;
      unregisterManagedChild();
      foregroundCommandRegistered = false;
      process.off('exit', cleanupOnProcessExit);
    };
    let finishForegroundRequest: Promise<void> | undefined;
    let cleanupAttempt: Promise<void> | undefined;
    let cleanupRetryTimer: ReturnType<typeof setTimeout> | undefined;
    let cleanupRetryCount = 0;
    let resolveForegroundCleanup: (() => void) | undefined;
    let rejectForegroundCleanup: ((error: unknown) => void) | undefined;
    const attemptForegroundCleanup = (): Promise<void> => {
      if (cleanupAttempt) return cleanupAttempt;
      if (!foregroundCommandRegistered) return Promise.resolve();
      if (cleanupRetryTimer) clearTimeout(cleanupRetryTimer);
      cleanupAttempt = (async () => {
        try {
          await cleanupStartedCommand(proc, unregisterForegroundCommand);
          resolveForegroundCleanup?.();
        } catch (error: unknown) {
          emitKodaXDiagnostic({
            source: 'coding:bash', level: 'warn',
            message: 'Shell cleanup is unconfirmed; retaining the child registration for retry.',
            detail: error,
          });
          if (cleanupRetryCount < 3) {
            cleanupRetryTimer = setTimeout(() => {
              void attemptForegroundCleanup();
            }, 1_000 * 2 ** cleanupRetryCount++);
            cleanupRetryTimer.unref();
          } else {
            // Return diagnostics to the model without discarding OS cleanup
            // evidence or turning a failed cleanup probe into a Run lock.
            rejectForegroundCleanup?.(error);
            deferRunCleanup();
          }
        } finally {
          cleanupAttempt = undefined;
        }
      })();
      return cleanupAttempt;
    };
    retryRunCleanup = async () => {
      cleanupRetryCount = 0;
      await attemptForegroundCleanup();
    };
    const finishForeground = (): Promise<void> => {
      if (!foregroundCommandRegistered) return Promise.resolve();
      if (!ctx.registerShellCleanup) {
        finishForegroundRequest ??= cleanupStartedCommand(proc, unregisterForegroundCommand);
        return finishForegroundRequest;
      }
      finishForegroundRequest ??= new Promise<void>((resolveCleanup, rejectCleanup) => {
        resolveForegroundCleanup = resolveCleanup;
        rejectForegroundCleanup = rejectCleanup;
      });
      void attemptForegroundCleanup();
      return finishForegroundRequest;
    };
    let settled = false;
    let stopReason: 'cancelled' | 'timeout' | undefined;
    let stoppedOutputRecovery: ForegroundOutputRecovery | undefined;
    let closeObserved = false;
    let resolveProcessClosed: (() => void) | undefined;
    const processClosed = new Promise<void>((resolveClosed) => {
      resolveProcessClosed = resolveClosed;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;

    const settle = (result: StructuredToolResult) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const reportPreStartFailure = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      reject(new ShellSandboxPreStartError(
        sandboxPreStartDiagnostic ?? 'The sandbox did not start the target.',
      ));
    };

    const markProcessClosed = (): void => {
      if (closeObserved) return;
      closeObserved = true;
      resolveProcessClosed?.();
    };

    const waitForProcessClose = (): Promise<boolean> => {
      if (closeObserved) return Promise.resolve(true);
      return new Promise<boolean>((resolveClosed) => {
        let completed = false;
        const finish = (closed: boolean): void => {
          if (completed) return;
          completed = true;
          clearTimeout(drainTimer);
          resolveClosed(closed);
        };
        const drainTimer = setTimeout(
          () => finish(false),
          FOREGROUND_CLOSE_DRAIN_MS,
        );
        void processClosed.then(() => finish(true));
      });
    };

    const decodePartialOutput = async (): Promise<string> => {
      const partialStdout = (await decodeCollector(stdout)).text;
      const partialStderr = (await decodeCollector(stderr)).text;
      let partial = partialStdout;
      if (partialStderr) {
        partial += `${partial ? '\n' : ''}[stderr]\n${partialStderr}`;
      }
      return partial;
    };

    const buildStoppedResult = (
      reason: 'cancelled' | 'timeout',
      partial: string,
      lifecycleWarnings: readonly string[],
    ): string => {
      const warningNote = lifecycleWarnings.length > 0
        ? `\n${lifecycleWarnings.join('\n')}`
        : '';
      if (reason === 'timeout') {
        const gotchaHints = detectWindowsCmdGotchas(command, usesWindowsCmd);
        const gotchaNote = gotchaHints.length > 0 ? `\n${gotchaHints.join('\n')}` : '';
        const retryHint = higherTimeoutRetryHint(timeout, maxTimeout, capped);
        const retryNote = retryHint === undefined ? '' : `\n- ${retryHint}`;
        return `Command: ${command}\n[Timeout] Command interrupted after ${timeout}s${timeoutCapSuffix(maxTimeout, capped)}\n\nPartial output:\n${partial}${gotchaNote}${warningNote}\n\n[Suggestion] The command took too long. Consider:\n- Is this a watch/dev server? Run in a separate terminal.\n- Can the task be broken into smaller steps?\n- Is there an error causing it to hang?${retryNote}`;
      }

      let result = `Command: ${command}\n[Cancelled] Operation cancelled by user`;
      if (partial) result += `\n\nPartial output:\n${partial}`;
      return `${result}${warningNote}`;
    };

    const buildRecoveryResult = (
      reason: 'cancelled' | 'timeout',
      recovery: ForegroundOutputRecovery,
      lifecycleWarnings: readonly string[],
    ): string => {
      const status = reason === 'timeout'
        ? `[Timeout] Command interrupted after ${timeout}s${timeoutCapSuffix(maxTimeout, capped)}`
        : '[Cancelled] Operation cancelled by user';
      const streamLine = (name: 'stdout' | 'stderr', value: StreamRecovery): string => {
        if (value.path) {
          const warning = value.error ? ` (promotion warning: ${value.error})` : '';
          return `${name} recovery: ${value.path}${warning}`;
        }
        return `${name} recovery unavailable: ${value.error ?? 'artifact creation failed'}`;
      };
      const retryHint = reason === 'timeout' ? higherTimeoutRetryHint(timeout, maxTimeout, capped) : undefined;
      return [
        `Command: ${command}`,
        status,
        `[${BASH_CAPTURE_INCOMPLETE_MARKER}] Process streams did not close within ${FOREGROUND_CLOSE_DRAIN_MS}ms; capture has not been finalized.`,
        streamLine('stdout', recovery.stdout),
        streamLine('stderr', recovery.stderr),
        `Drain continues after this result. An artifact is complete only after [${BASH_CAPTURE_COMPLETE_MARKER}] appears at its end.`,
        ...(retryHint === undefined ? [] : [`[Suggestion] ${retryHint}`]),
        ...lifecycleWarnings,
      ].join('\n');
    };

    const settleStoppedCommand = async (reason: 'cancelled' | 'timeout'): Promise<void> => {
      const cancelledMeta = reason === 'cancelled'
        ? { cancelled: true as const, stopTurn: true as const }
        : {};
      await finishForeground();
      const streamsClosed = await waitForProcessClose();
      const hasStderr = stderr.totalBytes > 0;

      const lifecycleWarnings: string[] = [];
      if (!streamsClosed && !closeObserved) {
        const recovery = await startForegroundOutputRecovery(stdout, stderr);
        if (closeObserved) await finishForegroundOutputRecovery(recovery, stdout, stderr);
        else stoppedOutputRecovery = recovery;
        const recoveryPath = recovery.stdout.path ?? recovery.stderr.path;
        settle(bashResult(buildRecoveryResult(reason, recovery, lifecycleWarnings), {
          isError: true,
          exitCode: null,
          interrupted: true,
          hasStderr,
          ...cancelledMeta,
          outcomeUnknown: true,
          ...(recoveryPath !== undefined ? { outputPath: recoveryPath } : {}),
        }));
        return;
      }

      if (sandboxCleanupError !== undefined) {
        const detail = sandboxLifecycleErrorDetail(sandboxCleanupError);
        lifecycleWarnings.push(`[warn] Required OS sandbox cleanup failed: ${detail}`);
      }

      let partial: string;
      try {
        partial = await decodePartialOutput();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        disposeCollectors();
        settle(bashResult(
          `Command: ${command}\n[${reason === 'timeout' ? 'Timeout' : 'Cancelled'}] ` +
          `Command stopped, but captured output could not be decoded: ${message}`,
          {
            isError: true,
            exitCode: null,
            interrupted: true,
            hasStderr,
            ...cancelledMeta,
            ...(sandboxCleanupError !== undefined ? { outcomeUnknown: true } : {}),
          },
        ));
        return;
      }

      disposeCollectors();
      settle(bashResult(buildStoppedResult(reason, partial, lifecycleWarnings), {
        isError: true,
        exitCode: null,
        interrupted: true,
        hasStderr,
        ...cancelledMeta,
        ...(sandboxCleanupError !== undefined ? { outcomeUnknown: true } : {}),
      }));
    };

    const requestStop = (reason: 'cancelled' | 'timeout'): void => {
      if (settled || stopReason || !foregroundCommandRegistered) return;
      stopReason = reason;
      foregroundStopRequested = true;
      if (timer) clearTimeout(timer);
      const cancelledMeta = reason === 'cancelled'
        ? { cancelled: true as const, stopTurn: true as const }
        : {};
      void settleStoppedCommand(reason).catch(async (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        const hasStderr = stderr.totalBytes > 0;
        if (foregroundCommandRegistered) {
          const cleanupUnverifiedMeta = {
            cleanupUnverified: true as const,
            ...(typeof proc.pid === 'number' && Number.isInteger(proc.pid) && proc.pid > 0
              ? { cleanupUnverifiedPid: proc.pid }
              : {}),
          };
          const warnings = [
            `[Unknown] Shell cleanup could not be verified: ${message}`,
            `Shell PID: ${proc.pid}; working directory: ${cwd}. Descendants may still be running. Inspect processes and partial output before repeating side effects.`,
            `Root exit code: ${proc.exitCode ?? 'not observed'}; signal: ${proc.signalCode ?? 'none'}; cleanup attempts: ${cleanupRetryCount + 1}.`,
          ];
          if (!closeObserved) {
            stoppedOutputRecovery = await startForegroundOutputRecovery(stdout, stderr);
            const recoveryPath = stoppedOutputRecovery.stdout.path ?? stoppedOutputRecovery.stderr.path;
            settle(bashResult(buildRecoveryResult(reason, stoppedOutputRecovery, warnings), {
              isError: true,
              exitCode: null,
              interrupted: true,
              hasStderr,
              ...cancelledMeta,
              outcomeUnknown: true,
              ...cleanupUnverifiedMeta,
              ...(recoveryPath !== undefined ? { outputPath: recoveryPath } : {}),
            }));
          } else {
            let partial: string;
            try { partial = await decodePartialOutput(); }
            catch (captureError: unknown) {
              partial = `[warn] Partial output unavailable: ${sandboxLifecycleErrorDetail(captureError)}`;
            } finally { disposeCollectors(); }
            settle(bashResult(buildStoppedResult(reason, partial, warnings), {
              isError: true,
              exitCode: null,
              interrupted: true,
              hasStderr,
              ...cancelledMeta,
              outcomeUnknown: true,
              ...cleanupUnverifiedMeta,
            }));
          }
          return;
        }
        if (!closeObserved) {
          const recovery = await startForegroundOutputRecovery(stdout, stderr);
          if (closeObserved) await finishForegroundOutputRecovery(recovery, stdout, stderr);
          else stoppedOutputRecovery = recovery;
          const recoveryPath = recovery.stdout.path ?? recovery.stderr.path;
          settle(bashResult(buildRecoveryResult(reason, recovery, [
            `[warn] Failed to settle stopped command: ${message}`,
          ]), {
            isError: true,
            exitCode: null,
            interrupted: true,
            hasStderr,
            ...cancelledMeta,
            outcomeUnknown: true,
            ...(recoveryPath !== undefined ? { outputPath: recoveryPath } : {}),
          }));
          return;
        }
        disposeCollectors();
        settle(bashResult(
          `Command: ${command}\n[warn] Failed to settle stopped command: ${message}`,
          {
            isError: true,
            exitCode: null,
            interrupted: true,
            hasStderr,
            ...cancelledMeta,
            outcomeUnknown: true,
          },
        ));
      });
    };

    timer = setTimeout(
      () => requestStop('timeout'),
      Math.max(0, deadlineAt - Date.now()),
    );

    // Issue 113: Kill child process when abort signal fires (Ctrl+C).
    const abortSignal = ctx.abortSignal;
    if (abortSignal) {
      if (abortSignal.aborted) {
        requestStop('cancelled');
      } else {
        const onAbort = () => {
          requestStop('cancelled');
        };
        abortSignal.addEventListener('abort', onAbort, { once: true });
        // Clean up listener when process exits naturally to avoid leak.
        const cleanupAbortListener = () => abortSignal.removeEventListener('abort', onAbort);
        void settlement.then(cleanupAbortListener);
      }
    }

    // FEATURE_149 (v0.7.38) — live progress for long-running bash. Mirrors
    // Claude Code's `BashTool.renderToolUseProgressMessage` (the user sees
    // command output scrolling live in the transcript instead of a 30s
    // silent wait). Strategy: maintain a small UTF-8 string tail
    // (`liveTail`) separate from the complete capture collectors; on each
    // chunk, append + cap, then call `ctx.reportToolProgress` with the
    // last 3 complete lines, throttled to ~10 fps so we don't flood the
    // Ink renderer. Final output (post-`close`) still flows through the
    // existing decodeCollector path — this is purely an additive UI hint.
    let liveTail = '';
    const LIVE_TAIL_MAX_CHARS = 1024; // ~3-5 lines worth of stdout context
    const LIVE_PROGRESS_THROTTLE_MS = 100;
    let lastProgressAt = 0;
    const reportLiveProgress = (force: boolean): void => {
      if (!ctx.reportToolProgress) return;
      const now = Date.now();
      if (!force && now - lastProgressAt < LIVE_PROGRESS_THROTTLE_MS) return;
      lastProgressAt = now;
      // Pick the last few non-empty lines for a compact "tail" display.
      const lines = liveTail.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
      if (lines.length === 0) return;
      const tail = lines.slice(-3).join(' | ');
      // Cap the displayed tail so the spinner line stays readable.
      const display = tail.length > 120 ? '…' + tail.slice(-119) : tail;
      try {
        ctx.reportToolProgress(display);
      } catch {
        // Progress hints are best-effort UI sugar; a renderer failure must not
        // turn a completed shell command into a process-level crash.
      }
    };

    proc.stdout?.on('data', (chunk: Buffer) => {
      // Best-effort UTF-8 decode for the live tail. Multi-byte chars
      // straddling a chunk boundary may render imperfectly for one frame
      // — acceptable for a transient progress hint (the captured output
      // is still decoded correctly via decodeCollector at end-of-stream).
      liveTail = (liveTail + chunk.toString('utf-8')).slice(-LIVE_TAIL_MAX_CHARS);
      reportLiveProgress(false);
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      // stderr also feeds the live tail — many CLIs (npm / cargo / pytest)
      // emit progress to stderr.
      liveTail = (liveTail + chunk.toString('utf-8')).slice(-LIVE_TAIL_MAX_CHARS);
      reportLiveProgress(false);
    });
    void settlement.then((result) => {
      if (result.type === 'close') {
        const code = result.code;
        markProcessClosed();
        void (async () => {
        let stdoutDecoded: BashOutputDecodeResult | undefined;
        let stderrDecoded: BashOutputDecodeResult | undefined;
        try {
          if (timer) clearTimeout(timer);
          if (stopReason && stoppedOutputRecovery) {
            const recovery = stoppedOutputRecovery;
            stoppedOutputRecovery = undefined;
            await finishForegroundOutputRecovery(recovery, stdout, stderr);
          }
          await finishForeground();
          if (stopReason) {
            return;
          }
          // A spawn-level error may have already owned the proven pre-start
          // fallback. Never authorize or execute a second host attempt here.
          if (settled) {
            disposeCollectors();
            return;
          }
          if (sandboxPreStartUnavailable) {
            disposeCollectors();
            reportPreStartFailure();
            return;
          }
          if (sandboxCleanupError !== undefined) {
            const detail = sandboxLifecycleErrorDetail(sandboxCleanupError);
            const hasStderr = stderr.totalBytes > 0;
            let capturedProcessOutput = '';
            try {
              capturedProcessOutput = await decodePartialOutput();
            } catch (error: unknown) {
              const captureDetail = error instanceof Error ? error.message : String(error);
              capturedProcessOutput = `[warn] Captured sandbox process output could not be decoded: ${captureDetail}`;
            }
            disposeCollectors();
            settle(bashResult(
              `Command: ${command}\n[Error] Required OS sandbox execution could not be verified: ${detail}\n`
              + '[Safety] The command was not retried because it may have started.\n'
              + `[Sandbox process exit: ${code}]`
              + (capturedProcessOutput ? `\n${capturedProcessOutput}` : ''),
              { isError: true, exitCode: code, interrupted: false, hasStderr, outcomeUnknown: true },
            ));
            return;
          }
          // Trailing flush of live progress so the final tail (often the most
          // informative — exit notice, "X tests passed", final commit hash)
          // always lands before the tool result. Without this, fast commands
          // (< throttle window) emit zero progress events, and on heavy load
          // only the first throttled fire wins so the tail (e.g. last
          // "epsilon"-style line) is silently dropped.
          reportLiveProgress(true);
          const hasStderr = stderr.totalBytes > 0;
          const oversizedResult = await buildGuaranteedOversizeResult(
            command,
            code,
            stdout,
            stderr,
            ctx,
          );
          if (oversizedResult) {
            ctx.reportShellExecutionOutcome?.({ success: code === 0 });
            settle(bashResult(oversizedResult.content, {
              isError: code !== 0,
              exitCode: code,
              interrupted: false,
              hasStderr,
              ...(oversizedResult.outputPath !== undefined ? { outputPath: oversizedResult.outputPath } : {}),
            }));
            return;
          }
          stdoutDecoded = await decodeCollector(stdout);
          stderrDecoded = await decodeCollector(stderr);
          const { stdout: stdoutText, stderr: stderrText } = filterBashOutputBodies({
            stdout: stdoutDecoded.text,
            stderr: stderrDecoded.text,
          });

          let out = `Command: ${command}\nExit: ${code}\n${stdoutText}`;
          if (stderrText) {
            out += `\n[stderr]\n${stderrText}`;
          }
          if (capped) {
            out += `\n[Note] Timeout capped at ${maxTimeout}s`;
          }

          // Y-3: Surface the existing UTF-8 → GBK fallback so the LLM knows output
          // may have been reinterpreted. This doesn't mean the text is garbled —
          // GBK decode is usually correct for Chinese Windows — but mixed encodings
          // (e.g. a Python script that prints UTF-8 while the shell is GBK) can
          // produce confusing results that the LLM should double-check.
          if (stdoutDecoded.encodingFallback || stderrDecoded.encodingFallback) {
            out += `\n[warn] Output encoding fallback fired (UTF-8 → GBK). If text looks garbled, the command may mix encodings; re-run with an explicit encoding (e.g. PYTHONIOENCODING=utf-8).`;
          }

          // Y-1/Y-2: Append Windows cmd gotcha hints if the command pattern suggests
          // the shell may have silently mangled it. Added last so they're preserved
          // even if the output is truncated (truncateTail keeps the tail).
          const gotchaHints = detectWindowsCmdGotchas(command, usesWindowsCmd);
          if (gotchaHints.length > 0) {
            out += `\n${gotchaHints.join('\n')}`;
          }

          disposeCollectors();
          ctx.reportShellExecutionOutcome?.({ success: code === 0 });
          settle(bashResult(out, {
            isError: code !== 0,
            exitCode: code,
            interrupted: false,
            hasStderr,
          }));
        } catch (error) {
          if (stopReason) return; // The stop result owns partial output and recovery artifacts.
          const message = error instanceof Error ? error.message : String(error);
          const hasStderr = stderr.totalBytes > 0;
          if (foregroundCommandRegistered) {
            let captured = `Command: ${command}\nExit: ${code}`;
            let outputPath: string | undefined;
            try {
              // Process streams have closed even when owner cleanup has not settled.
              const oversized = await buildGuaranteedOversizeResult(command, code, stdout, stderr, ctx);
              if (oversized) {
                captured = oversized.content;
                outputPath = oversized.outputPath;
              } else {
                const stdoutText = stdoutDecoded?.text ?? (await decodeCollector(stdout)).text;
                const stderrText = stderrDecoded?.text ?? (await decodeCollector(stderr)).text;
                if (stdoutText) captured += `\n${stdoutText}`;
                if (stderrText) captured += `\n[stderr]\n${stderrText}`;
              }
            } catch (captureError: unknown) {
              const detail = captureError instanceof Error ? captureError.message : String(captureError);
              captured += `\n[warn] Captured shell output could not be delivered: ${detail}`;
            }
            disposeCollectors();
            settle(bashResult(
              captured
              + `\n[Unknown] Shell cleanup could not be verified: ${message}`,
              {
                isError: true,
                exitCode: code,
                interrupted: false,
                hasStderr,
                outcomeUnknown: true,
                cleanupUnverified: true,
                ...(typeof proc.pid === 'number' && Number.isInteger(proc.pid) && proc.pid > 0
                  ? { cleanupUnverifiedPid: proc.pid }
                  : {}),
                ...(outputPath !== undefined ? { outputPath } : {}),
              },
            ));
            return;
          }
          const stdoutText = stdoutDecoded?.text ?? (await decodeCollector(stdout)).text;
          const stderrText = stderrDecoded?.text ?? (await decodeCollector(stderr)).text;
          let out = `Command: ${command}\nExit: ${code}\n${stdoutText}`;
          if (stderrText) {
            out += `\n[stderr]\n${stderrText}`;
          }
          out += `\n[warn] Bash output post-processing failed; returned raw captured output instead: ${message}`;
          disposeCollectors();
          settle(bashResult(out, {
            isError: code !== 0,
            exitCode: code,
            interrupted: false,
            hasStderr: hasStderr || Boolean(stderrText),
          }));
        }
        })().catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          const hasStderr = stderr.totalBytes > 0;
          disposeCollectors();
          settle(bashResult(
            `Command: ${command}\nExit: ${code}\n` +
              `[warn] Bash output post-processing failed before raw fallback could render: ${message}`,
            { isError: true, exitCode: code, interrupted: false, hasStderr },
          ));
        });
        return;
      }
      const error = result.error;
      void (async () => {
        if (stopReason) return;
        if (timer) clearTimeout(timer);
        if (proc.pid === undefined) {
          unregisterForegroundCommand();
          await cleanupSandbox();
          if (sandboxInvocation !== undefined && sandboxCleanupError === undefined && !sandboxPreStartUnavailable) {
            sandboxPreStartUnavailable = true;
            sandboxPreStartDiagnostic = `Sandbox wrapper failed before assigning a process id: ${error.message}`;
          }
          if (sandboxPreStartUnavailable) {
            disposeCollectors();
            reportPreStartFailure();
            return;
          }
        } else {
          await finishForeground();
        }
        const hasStderr = stderr.totalBytes > 0;
        disposeCollectors();
        // Y-1/Y-2: Same hints on spawn-level errors — a malformed command
        // string (newlines in `-c`, heredoc not understood by cmd) can surface
        // as a spawn error on some platforms.
        const gotchaHints = detectWindowsCmdGotchas(command, usesWindowsCmd);
        const gotchaNote = gotchaHints.length > 0 ? `\n${gotchaHints.join('\n')}` : '';
        settle(bashResult(
          withSandboxCleanupFailure(`Command: ${command}\n[Error] ${error.message}${gotchaNote}`),
          { isError: true, exitCode: null, interrupted: false, hasStderr },
        ));
      })().catch((cleanupError: unknown) => {
        const message = cleanupError instanceof Error
          ? cleanupError.message
          : String(cleanupError);
        const hasStderr = stderr.totalBytes > 0;
        disposeCollectors();
        settle(bashResult(
          `Command: ${command}\n[Error] ${error.message}\n[warn] Sandbox diagnostics cleanup failed: ${message}`,
          { isError: true, exitCode: null, interrupted: false, hasStderr },
        ));
      });
    });
  });
}
