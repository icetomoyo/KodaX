import { EventEmitter, once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { link, mkdir, mkdtemp as makeTemporaryDirectory, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { Server } from 'node:net';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { readProcessStartIdentity, registerRuntimeAgentHome, SkillRegistry, type KodaXDiagnostic } from '@kodax-ai/agent';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ensureWindowsSandboxControlDirectory,
  resolveWindowsAsrtRunnerArtifact,
  trustedTextNativeArtifactStateRoots,
  verifyWindowsSandboxControlDirectory,
  windowsNativeArtifactCacheRoot,
  windowsSandboxControlDirectory,
} from './windows-native-artifacts.js';
import { resolveWindowsSandboxV2Executable } from './windows-sandbox-v2.js';
import { SandboxSetupError, type WindowsElevatedRequest } from './windows-elevated-setup.js';
import { installWindowsSandbox, uninstallWindowsSandbox } from '@anthropic-ai/sandbox-runtime';

const capturedBrokerRequests = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedSpawnEnvironments = vi.hoisted(
  () => [] as NodeJS.ProcessEnv[],
);
const capturedSpawnArgv = vi.hoisted(
  () => [] as string[][],
);
const capturedSpawnCwds = vi.hoisted(
  () => [] as Array<string | undefined>,
);
const capturedSyncSpawns = vi.hoisted(
  () => [] as Array<{
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd?: string;
    readonly input?: string;
  }>,
);
const capturedWrappedCommands = vi.hoisted(
  () => [] as string[],
);
const capturedWorkspaceSessionConfigs = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedWorkspaceRequests = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedStandaloneGateLaunches = vi.hoisted(
  () => [] as Array<{
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  }>,
);
const capturedSandboxWrapConfigs = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedKillSignals = vi.hoisted(
  () => [] as Array<NodeJS.Signals | number | undefined>,
);
const capturedProcessTreeKillOptions = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedDiagnostics = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedWindowsNetworkBrokerRequests = vi.hoisted(
  () => [] as Array<Readonly<Record<string, unknown>>>,
);
const capturedWindowsNetworkBrokerStops = vi.hoisted(() => ({ count: 0 }));
const windowsNetworkBrokerMock = vi.hoisted(() => ({
  silentReadiness: false,
  spawnErrorBeforeReady: false,
  readinessDelayMs: 0,
  beforeReady: undefined as (() => void) | undefined,
  stopOutcome: 'clean' as 'clean' | 'unknown',
  nativeBootstrapWritePending: false,
}));
const aclRecoveryGateChildren = vi.hoisted(() => new WeakSet<object>());
const boundedMetadataReadMock = vi.hoisted(() => ({
  trackedPaths: new Set<string>(),
  fullReads: [] as string[],
}));
const processTreeKillMock = vi.hoisted(() => ({
  outcome: 'actual' as 'actual' | 'unknown' | 'close_then_unknown' | 'close_then_reject',
  childPid: undefined as number | undefined,
  releaseUnknown: undefined as (() => void) | undefined,
  synchronousNativeHostSpawnFailure: false,
  unopenableLaunchCwd: undefined as string | undefined,
}));
const windowsEffectJobMock = vi.hoisted(() => ({
  aclRecoveryDrainFailure: undefined as string | undefined,
  containCalls: 0,
  containFailureOnCall: undefined as number | undefined,
  terminateOutcome: 'drained' as 'drained' | 'not_found',
  drainFailure: undefined as string | undefined,
  drainFailureOnCall: undefined as number | undefined,
  drainPending: false,
  releaseDrain: undefined as (() => void) | undefined,
  unrefCalls: 0,
  latestChild: undefined as (EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: [PassThrough, PassThrough, PassThrough, PassThrough];
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  }) | undefined,
  containedChild: undefined as (EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
    stdio: [PassThrough, PassThrough, PassThrough, PassThrough];
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  }) | undefined,
  aclRecoveryUncontainedStarts: 0,
}));
const standaloneBrokerDetachMock = vi.hoisted(() => ({
  childRefCalls: 0,
  childUnrefCalls: 0,
  stdinRefCalls: 0,
  stdinUnrefCalls: 0,
  stderrRefCalls: 0,
  stdoutUnrefCalls: 0,
  stderrUnrefCalls: 0,
  controlRefCalls: 0,
  controlUnrefCalls: 0,
}));
const processIdentityMock = vi.hoisted(() => ({
  windowsBootIdentity: 'windows-boot-100' as string | undefined,
  pid4StartIdentity: '13370000000000' as string | undefined,
  unreadablePids: new Set<number>(),
}));
const recoveryLockMock = vi.hoisted(() => ({
  timeoutFailures: 0,
  timeoutOnCall: undefined as number | undefined,
  calls: 0,
  releaseFailures: 0,
  effectCalls: 0,
  effectFailureStartCall: undefined as number | undefined,
  beforeOperation: undefined as (() => void | Promise<void>) | undefined,
}));
const fileSystemMock = vi.hoisted(() => ({
  rmFailurePath: undefined as string | undefined,
  writeBrokerRequestFailure: false,
  writeAclPoisonMarkerFailure: false,
  renameAclPoisonMarkerFailures: 0,
  aclPoisonMarkerWriteTargets: [] as string[],
}));
const stubbornBroker = vi.hoisted(() => ({
  mode: 'none' as 'none' | 'silent' | 'overflow',
}));
const deferredBrokerRead = vi.hoisted(() => ({
  enabled: false,
  missing: false,
}));
const sandboxInitialize = vi.hoisted(
  () => vi.fn<() => Promise<void>>(() => Promise.resolve()),
);
const sandboxWrapper = vi.hoisted(() => ({
  mode: 'attest' as
    | 'attest'
    | 'late_marker'
    | 'missing'
    | 'not_started'
    | 'fallback'
    | 'control_missing'
    | 'control_oversized'
    | 'control_error'
    | 'wrong_invocation'
    | 'spawn_error',
}));
const workspaceSessionControl = vi.hoisted(() => ({
  delayReady: false,
  releaseReady: undefined as (() => void) | undefined,
  delayWrap: false,
  releaseWrap: undefined as (() => void) | undefined,
  wrapFailure: undefined as string | undefined,
  cleanupFailure: undefined as string | undefined,
  cleanupFailureOnCall: undefined as number | undefined,
  delayCleanup: false,
  releaseCleanup: undefined as (() => void) | undefined,
  afterWrapResponse: undefined as (() => void) | undefined,
  cleanupRequests: 0,
  malformedReady: false,
  beforeReady: undefined as (() => void) | undefined,
  malformedResponseFor: undefined as 'wrap' | 'cleanup' | undefined,
  delayClose: false,
  releaseClose: undefined as (() => void) | undefined,
  closeExitCode: 0,
}));
const windowsSandboxMock = vi.hoisted(() => ({
  hostUserSid: 'S-1-5-21-9000',
  runnerSource: '',
  nullDeviceReady: true,
  readCapabilitiesReady: true,
  deleteArtifactDuringControlVerification: undefined as string | undefined,
  wfpOutcome: 'blocked' as 'blocked' | 'connected' | 'access_denied' | 'timeout',
  aclRecoveryOutcome: 'success' as 'success' | 'failure' | 'malformed',
  aclRecoveryOutcomes: [] as Array<'success' | 'failure' | 'malformed'>,
  sidProcessesActive: true,
  sidInspectionCalls: 0,
  sidProbeLaunches: [] as Array<Readonly<Record<string, unknown>>>,
  sidInspectionFailure: undefined as string | undefined,
  guardReady: true,
  user: {
    provisioned: true,
    sid: 'S-1-5-21-1000' as string | undefined,
    groupExists: true,
    groupSid: 'S-1-5-21-1001',
    inBuiltinUsers: true,
    inSandboxGroup: true,
    hiddenFromLogon: true,
    credPresent: true,
    markerVersion: 1,
    realUserSid: 'S-1-5-21-1002',
  },
  grantFailure: undefined as string | undefined,
  grants: [] as Array<Readonly<Record<string, unknown>>>,
  revokes: [] as Array<Readonly<Record<string, unknown>>>,
  installCalls: 0,
  installOptions: [] as Array<Readonly<Record<string, unknown>>>,
  uninstallCalls: 0,
  uninstallOptions: [] as Array<Readonly<Record<string, unknown>>>,
  nextInstalledUserSid: undefined as string | undefined,
  nextInstalledGroupSid: undefined as string | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    rm: vi.fn(async (target: string | URL, options?: Parameters<typeof actual.rm>[1]) => {
      if (typeof target === 'string' && target === fileSystemMock.rmFailurePath) {
        throw Object.assign(new Error('injected rm EPERM'), { code: 'EPERM' });
      }
      await actual.rm(target, options);
    }),
    writeFile: vi.fn(async (...args: Parameters<typeof actual.writeFile>) => {
      const target = args[0];
      if (
        fileSystemMock.writeBrokerRequestFailure
        && typeof target === 'string'
        && path.basename(target).startsWith('kodax-asrt-')
      ) {
        throw Object.assign(new Error('injected broker request write failure'), { code: 'EPERM' });
      }
      await actual.writeFile(...args);
    }),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: vi.fn((...args: Parameters<typeof actual.readFileSync>) => {
      const target = args[0];
      if (typeof target === 'string' && boundedMetadataReadMock.trackedPaths.has(path.resolve(target))) {
        boundedMetadataReadMock.fullReads.push(path.resolve(target));
      }
      return actual.readFileSync(...args);
    }),
    renameSync: vi.fn((
      oldPath: Parameters<typeof actual.renameSync>[0],
      newPath: Parameters<typeof actual.renameSync>[1],
    ) => {
      if (
        fileSystemMock.renameAclPoisonMarkerFailures > 0
        && typeof newPath === 'string'
        && path.basename(newPath).startsWith('recovery-owner-')
      ) {
        fileSystemMock.renameAclPoisonMarkerFailures -= 1;
        throw Object.assign(new Error('injected ACL poison marker rename failure'), { code: 'EPERM' });
      }
      return actual.renameSync(oldPath, newPath);
    }),
    writeFileSync: vi.fn((
      target: Parameters<typeof actual.writeFileSync>[0],
      data: Parameters<typeof actual.writeFileSync>[1],
      options?: Parameters<typeof actual.writeFileSync>[2],
    ) => {
      if (
        typeof target === 'string'
        && path.basename(path.dirname(target)).startsWith('acl-poison')
      ) {
        fileSystemMock.aclPoisonMarkerWriteTargets.push(target);
      }
      if (
        fileSystemMock.writeAclPoisonMarkerFailure
        && typeof target === 'string'
        && path.basename(path.dirname(target)).startsWith('acl-poison')
      ) {
        throw Object.assign(new Error('injected ACL poison marker write failure'), { code: 'EPERM' });
      }
      return actual.writeFileSync(target, data, options);
    }),
  };
});

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn((
      command: string,
      args: readonly string[] = [],
      options?: { readonly cwd?: string; readonly input?: string },
    ) => {
      capturedSyncSpawns.push({
        command,
        args: [...args],
        cwd: options?.cwd,
        input: options?.input,
      });
      if (command === process.execPath && args.length === 1 && args[0] === '--version') {
        return {
          status: 0,
          signal: null,
          stdout: `${process.version}\n`,
          stderr: '',
        };
      }
      if (args.length === 1 && args[0] === '__current-user-sid') {
        return {
          status: 0,
          signal: null,
          stdout: `${windowsSandboxMock.hostUserSid}\n`,
          stderr: '',
        };
      }
      if (args.length === 2 && args[0] === '__verify-null-device') {
        const executableExists = existsSync(command);
        return {
          status: windowsSandboxMock.nullDeviceReady && executableExists ? 0 : 2,
          signal: null,
          stdout: '',
          stderr: windowsSandboxMock.nullDeviceReady && executableExists
            ? ''
            : 'missing exact sandbox-account ACE or executable',
        };
      }
      if (args.length === 1 && args[0] === '__verify-account-capabilities') {
        return { status: windowsSandboxMock.readCapabilitiesReady ? 0 : 2, signal: null, stdout: '',
          stderr: windowsSandboxMock.readCapabilitiesReady ? '' : 'Missing setup read capability at AppData' };
      }
      if (args.length === 2 && args[0] === '__recover-execution-denies') {
        return {
          status: 0,
          signal: null,
          stdout: '',
          stderr: '',
        };
      }
      if (args.length === 1 && args[0] === '__setup-acl-roots') {
        return {
          status: 0,
          signal: null,
          stdout: '',
          stderr: '',
        };
      }
      if (
        args.length === 4
        && args[0] === '__persistent-deny-read'
        && (args[1] === 'verify' || args[1] === 'install' || args[1] === 'remove')
      ) {
        const paths = JSON.parse(options?.input ?? '[]') as readonly string[];
        const install = args[1] === 'install';
        const missing = args[1] === 'remove'
          ? []
          : windowsSandboxMock.guardReady || install ? [] : paths;
        if (install) windowsSandboxMock.guardReady = true;
        return {
          status: 0,
          signal: null,
          stdout: JSON.stringify(missing),
          stderr: '',
        };
      }
      const encodedIndex = args.indexOf('-EncodedCommand');
      if (encodedIndex >= 0) {
        const script = Buffer.from(args[encodedIndex + 1] ?? '', 'base64').toString('utf16le');
        if (script.includes('KodaXWindowsBootIdentity-v1')) {
          return {
            status: processIdentityMock.windowsBootIdentity === undefined ? 1 : 0,
            signal: null,
            stdout: processIdentityMock.windowsBootIdentity?.replace('windows-boot-', '') ?? '',
            stderr: '',
          };
        }
      }
      if (
        windowsSandboxMock.deleteArtifactDuringControlVerification !== undefined
        && args.includes('__control-directory')
      ) {
        rmSync(windowsSandboxMock.deleteArtifactDuringControlVerification, { force: true });
        windowsSandboxMock.deleteArtifactDuringControlVerification = undefined;
      }
      if (args.includes('wfp') && args.includes('verify')) {
        if (windowsSandboxMock.wfpOutcome === 'timeout') {
          return {
            status: null,
            signal: 'SIGTERM',
            stdout: '',
            stderr: '',
            error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }),
          };
        }
        if (windowsSandboxMock.wfpOutcome === 'access_denied') {
          return {
            status: 1,
            signal: null,
            stdout: '',
            stderr: 'CreateProcessWithLogonW(srt-sandbox): 拒绝访问。 (0x80070005)',
          };
        }
        return {
          status: windowsSandboxMock.wfpOutcome === 'connected' ? 3 : 0,
          signal: null,
          stdout: JSON.stringify({
            egress_probe: windowsSandboxMock.wfpOutcome === 'connected' ? 'connected' : 'blocked',
            target: '127.0.0.1:49152',
            runner_exit: 0,
          }),
          stderr: 'BLOCKED',
        };
      }
      if (args.includes('acl') && args.includes('recover')) {
        const outcome = windowsSandboxMock.aclRecoveryOutcomes.shift()
          ?? windowsSandboxMock.aclRecoveryOutcome;
        if (outcome === 'failure') {
          return {
            status: 1,
            signal: null,
            stdout: '',
            stderr: 'injected ACL recovery failure',
          };
        }
        return {
          status: 0,
          signal: null,
          stdout: outcome === 'malformed'
            ? 'not-json'
            : JSON.stringify({ deadBrokers: 1, acesRevoked: 2 }),
          stderr: '',
        };
      }
      return actual.spawnSync(command, args, options);
    }),
    spawn: vi.fn((
      command: string,
      argsOrOptions?: readonly string[] | object,
      explicitOptions?: object,
    ) => {
      if (Array.isArray(argsOrOptions)) {
        capturedSpawnArgv.push([command, ...argsOrOptions]);
      }
      const options = Array.isArray(argsOrOptions) ? explicitOptions : argsOrOptions;
      if (options !== undefined) {
        const environment = (options as { readonly env?: NodeJS.ProcessEnv }).env;
        if (environment !== undefined) capturedSpawnEnvironments.push(environment);
        capturedSpawnCwds.push((options as { readonly cwd?: string }).cwd);
      }
      if (
        processTreeKillMock.synchronousNativeHostSpawnFailure
        && Array.isArray(argsOrOptions)
        && argsOrOptions[0] === '__host'
      ) {
        processTreeKillMock.synchronousNativeHostSpawnFailure = false;
        throw new Error('injected synchronous native host spawn failure');
      }
      if (
        Array.isArray(argsOrOptions)
        && argsOrOptions[0] === '__host'
        && processTreeKillMock.unopenableLaunchCwd !== undefined
        && (options as { readonly cwd?: string } | undefined)?.cwd?.toLowerCase()
          === processTreeKillMock.unopenableLaunchCwd.toLowerCase()
      ) {
        throw new Error('srt-win: error: CreateProcessWithLogonW(srt-sandbox): The directory name is invalid. (0x8007010B)');
      }
      const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        stderr: PassThrough;
        stdio: [PassThrough, PassThrough, PassThrough, PassThrough];
        kill: ReturnType<typeof vi.fn>;
        ref: ReturnType<typeof vi.fn>;
        unref: ReturnType<typeof vi.fn>;
        pid: number | undefined;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      const control = new PassThrough();
      child.stdio = [child.stdin, child.stdout, child.stderr, control];
      child.ref = vi.fn(() => { standaloneBrokerDetachMock.childRefCalls += 1; });
      child.unref = vi.fn(() => { standaloneBrokerDetachMock.childUnrefCalls += 1; });
      Reflect.set(
        child.stdin,
        'ref',
        vi.fn(() => { standaloneBrokerDetachMock.stdinRefCalls += 1; }),
      );
      Reflect.set(
        child.stdin,
        'unref',
        vi.fn(() => { standaloneBrokerDetachMock.stdinUnrefCalls += 1; }),
      );
      Reflect.set(
        child.stdout,
        'unref',
        vi.fn(() => { standaloneBrokerDetachMock.stdoutUnrefCalls += 1; }),
      );
      Reflect.set(
        child.stderr,
        'ref',
        vi.fn(() => { standaloneBrokerDetachMock.stderrRefCalls += 1; }),
      );
      Reflect.set(
        child.stderr,
        'unref',
        vi.fn(() => { standaloneBrokerDetachMock.stderrUnrefCalls += 1; }),
      );
      Reflect.set(
        control,
        'ref',
        vi.fn(() => { standaloneBrokerDetachMock.controlRefCalls += 1; }),
      );
      Reflect.set(
        control,
        'unref',
        vi.fn(() => { standaloneBrokerDetachMock.controlUnrefCalls += 1; }),
      );
      child.pid = processTreeKillMock.childPid;
      child.exitCode = null;
      child.signalCode = null;
      windowsEffectJobMock.latestChild = child;
      child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        capturedKillSignals.push(signal);
        if (signal === 'SIGKILL') {
          queueMicrotask(() => {
            child.signalCode = 'SIGKILL';
            child.stdout.end();
            child.stderr.end();
            control.end();
            child.emit('close', null, 'SIGKILL');
            child.emit('exit', null, 'SIGKILL');
          });
        }
        return true;
      });
      const spawnArgs = Array.isArray(argsOrOptions) ? argsOrOptions : [];
      // A native controller consumes its control stream before Resume. Without
      // a reader, larger CI environments fill PassThrough and stall callbacks.
      if (spawnArgs[0] === '__host') child.stdin.resume();
      if (spawnArgs.includes('acl') && spawnArgs.includes('recover')) {
        capturedSyncSpawns.push({
          command,
          args: [...spawnArgs],
          cwd: (explicitOptions as { readonly cwd?: string } | undefined)?.cwd,
        });
        const outcome = windowsSandboxMock.aclRecoveryOutcomes.shift()
          ?? windowsSandboxMock.aclRecoveryOutcome;
        queueMicrotask(() => {
          child.emit('spawn');
          if (outcome === 'failure') {
            child.stderr.end('injected ACL recovery failure');
            child.stdout.end();
            Reflect.set(child, 'exitCode', 1);
            child.emit('close', 1, null);
            child.emit('exit', 1, null);
            return;
          }
          child.stdout.end(outcome === 'malformed'
            ? 'not-json'
            : JSON.stringify({ deadBrokers: 1, acesRevoked: 2 }));
          child.stderr.end();
          Reflect.set(child, 'exitCode', 0);
          child.emit('close', 0, null);
          child.emit('exit', 0, null);
        });
        return child;
      }
      let requestFile = Array.isArray(argsOrOptions) ? argsOrOptions.at(-1) : undefined;
      const windowsNetworkBroker = typeof requestFile === 'string'
        && path.basename(requestFile).startsWith('windows-network-')
        && requestFile.endsWith('.json');
      if (windowsNetworkBroker) {
        const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
          readonly srtWinPath: string;
        };
        capturedWindowsNetworkBrokerRequests.push(request);
        rmSync(requestFile, { force: true });
        if (windowsNetworkBrokerMock.spawnErrorBeforeReady) {
          queueMicrotask(() => {
            const error = new Error('injected broker spawn error');
            child.stderr.end(error.message);
            child.stdout.end();
            control.end();
            child.emit('error', error);
            child.emit('close', null, null);
          });
          return child;
        }
        child.stdin.once('finish', () => {
          capturedWindowsNetworkBrokerStops.count += 1;
          if (windowsNetworkBrokerMock.stopOutcome === 'unknown') return;
          queueMicrotask(() => {
            Reflect.set(child, 'exitCode', 0);
            control.end();
            child.emit('exit', 0, null);
            child.emit('close', 0, null);
          });
        });
        const publishReady = (): void => {
          windowsNetworkBrokerMock.beforeReady?.();
          child.emit('spawn');
          if (windowsNetworkBrokerMock.silentReadiness) return;
          control.write(`${JSON.stringify({
            version: 1,
            ok: true,
            asrtExecutable: request.srtWinPath,
            asrtPrefixArgs: ['--srt-win', 'exec', '--quiet', '--'],
            asrtChildEnvironment: {
              HTTP_PROXY: 'http://srt:test@localhost:60080',
              HTTPS_PROXY: 'http://srt:test@localhost:60080',
            },
            sandboxUserSid: windowsSandboxMock.user.sid,
            sandboxGroupSid: windowsSandboxMock.user.groupSid,
            controllerPipe: `\\\\.\\pipe\\kodax-v2-${process.pid}-${randomUUID()}`,
          })}\n`);
        };
        if (windowsNetworkBrokerMock.readinessDelayMs > 0) {
          setTimeout(publishReady, windowsNetworkBrokerMock.readinessDelayMs);
        } else {
          queueMicrotask(publishReady);
        }
        return child;
      }
      const standaloneGate = typeof requestFile === 'string'
        && path.basename(requestFile).startsWith('kodax-asrt-gate-');
      let aclRecoveryGate = false;
      if (standaloneGate) {
        child.pid ??= process.pid;
        const gate = JSON.parse(readFileSync(requestFile, 'utf8')) as {
          readonly command: string;
          readonly args: readonly string[];
          readonly cwd?: string;
          readonly env: NodeJS.ProcessEnv;
        };
        aclRecoveryGate = gate.args.includes('acl') && gate.args.includes('recover');
        if (aclRecoveryGate) {
          capturedSyncSpawns.push({
            command: gate.command,
            args: [...gate.args],
            cwd: gate.cwd,
          });
        } else {
          capturedStandaloneGateLaunches.push(gate);
        }
        requestFile = gate.args.at(-1);
      }
      if (aclRecoveryGate) {
        aclRecoveryGateChildren.add(child);
        let gateInput = '';
        child.stdin.on('data', (chunk: Buffer) => { gateInput += chunk.toString('utf8'); });
        child.stdin.once('finish', () => {
          if (gateInput.trim() !== 'go') {
            child.emit('close', 125, null);
            child.emit('exit', 125, null);
            return;
          }
          if (windowsEffectJobMock.containedChild !== child) {
            windowsEffectJobMock.aclRecoveryUncontainedStarts += 1;
          }
          const outcome = windowsSandboxMock.aclRecoveryOutcomes.shift()
            ?? windowsSandboxMock.aclRecoveryOutcome;
          queueMicrotask(() => {
            child.emit('spawn');
            if (outcome === 'failure') {
              child.stderr.end('injected ACL recovery failure');
              child.stdout.end();
              Reflect.set(child, 'exitCode', 1);
              child.emit('close', 1, null);
              child.emit('exit', 1, null);
              return;
            }
            child.stdout.end(outcome === 'malformed'
              ? 'not-json'
              : JSON.stringify({ deadBrokers: 1, acesRevoked: 2 }));
            child.stderr.end();
            Reflect.set(child, 'exitCode', 0);
            child.emit('close', 0, null);
            child.emit('exit', 0, null);
          });
        });
        return child;
      }
      const workspaceSession = Array.isArray(argsOrOptions)
        && typeof requestFile === 'string'
        && path.basename(requestFile).startsWith('workspace-')
        && requestFile.endsWith('.json');
      if (workspaceSession) {
        child.pid ??= process.pid;
        if (typeof requestFile === 'string') {
          const init = JSON.parse(readFileSync(requestFile, 'utf8')) as {
            readonly config: Readonly<Record<string, unknown>>;
          };
          capturedWorkspaceSessionConfigs.push(init.config);
          rmSync(requestFile, { force: true });
        }
        let input = '';
        let workspaceGateAuthorized = !standaloneGate;
        child.stdin.on('data', (chunk: Buffer) => {
          input += chunk.toString('utf8');
          let newline = input.indexOf('\n');
          while (newline >= 0) {
            const line = input.slice(0, newline);
            input = input.slice(newline + 1);
            if (!workspaceGateAuthorized && line === 'go') {
              workspaceGateAuthorized = true;
              newline = input.indexOf('\n');
              continue;
            }
            const message = JSON.parse(line) as {
              readonly id: string;
              readonly type: 'wrap' | 'cleanup';
              readonly request?: Readonly<Record<string, unknown>> & {
                readonly targetStartedMarker?: string;
              };
            };
            if (message.type === 'wrap' && message.request !== undefined) {
              capturedWorkspaceRequests.push(message.request);
            }
            if (message.type === 'cleanup') workspaceSessionControl.cleanupRequests += 1;
            const cleanupFailure = workspaceSessionControl.cleanupFailure
              ?? (workspaceSessionControl.cleanupFailureOnCall
                === workspaceSessionControl.cleanupRequests
                ? 'injected transient cleanup failure'
                : undefined);
            const response = message.type === 'wrap'
              ? workspaceSessionControl.wrapFailure === undefined ? {
                  id: message.id,
                  type: 'result',
                  ok: true,
                  invocation: {
                    executable: process.execPath,
                    args: ['--version'],
                    env: {},
                    shell: false,
                  },
                } : {
                  id: message.id,
                  type: 'result',
                  ok: false,
                  error: workspaceSessionControl.wrapFailure,
                }
              : cleanupFailure === undefined
                ? { id: message.id, type: 'result', ok: true }
                : {
                    id: message.id,
                    type: 'result',
                    ok: false,
                    error: cleanupFailure,
                  };
            const reportResponse = (): void => {
              control.write(workspaceSessionControl.malformedResponseFor === message.type
                ? `${JSON.stringify({ type: 'unexpected' })}\n`
                : `${JSON.stringify(response)}\n`);
              if (message.type === 'wrap') workspaceSessionControl.afterWrapResponse?.();
            };
            if (message.type === 'wrap' && workspaceSessionControl.delayWrap) {
              workspaceSessionControl.releaseWrap = reportResponse;
            } else if (message.type === 'cleanup' && workspaceSessionControl.delayCleanup) {
              workspaceSessionControl.releaseCleanup = reportResponse;
            } else {
              reportResponse();
            }
            newline = input.indexOf('\n');
          }
        });
        child.stdin.once('finish', () => {
          if (stubbornBroker.mode !== 'none') return;
          const completeClose = (): void => {
            control.end();
            child.exitCode = workspaceSessionControl.closeExitCode;
            child.emit('exit', workspaceSessionControl.closeExitCode, null);
            child.emit('close', workspaceSessionControl.closeExitCode, null);
          };
          if (workspaceSessionControl.delayClose) {
            workspaceSessionControl.releaseClose = completeClose;
          } else {
            completeClose();
          }
        });
        queueMicrotask(() => {
          child.emit('spawn');
          const reportReady = (): void => {
            workspaceSessionControl.beforeReady?.();
            control.write(workspaceSessionControl.malformedReady
              ? '{malformed\n'
              : `${JSON.stringify({ type: 'ready', ok: true })}\n`);
          };
          if (workspaceSessionControl.delayReady) {
            workspaceSessionControl.releaseReady = reportReady;
          } else {
            reportReady();
          }
        });
        return child;
      }
      const controlledBroker = Array.isArray(argsOrOptions)
        && !standaloneGate
        && (
          argsOrOptions.includes('__asrt-broker')
          || (
            argsOrOptions.includes('--input-type=module')
            && (explicitOptions as { readonly stdio?: readonly string[] } | undefined)
              ?.stdio?.length === 4
          )
        );
      let brokerRequest: Readonly<Record<string, unknown>> | undefined;
      const recordBrokerRequest = (request: Readonly<Record<string, unknown>>): void => {
        brokerRequest = request;
        capturedBrokerRequests.push(request);
        if (
          typeof request.cwd === 'string'
          && path.basename(path.dirname(request.cwd)) === '.kodax-a2a-script'
        ) {
          mkdirSync(path.join(request.cwd, 'outputs'), { recursive: true });
          writeFileSync(path.join(request.cwd, 'outputs', 'report.txt'), 'report');
        }
      };
      const captureRequest = (): void => {
        if (typeof requestFile !== 'string' || !requestFile.endsWith('.json')) return;
        recordBrokerRequest(
          JSON.parse(readFileSync(requestFile, 'utf8')) as Readonly<Record<string, unknown>>,
        );
      };
      const complete = (): void => {
        const writeControl = (observation: Readonly<Record<string, unknown>>): void => {
          if (brokerRequest?.controlInvocationId === undefined) return;
          control.write(`${JSON.stringify({
            version: 1,
            invocationId: sandboxWrapper.mode === 'wrong_invocation'
              ? 'wrong-invocation'
              : brokerRequest.controlInvocationId,
            observation,
          })}\n`);
        };
        if (sandboxWrapper.mode === 'spawn_error') {
          sandboxWrapper.mode = 'attest';
          child.stderr.end('wrapper spawn failed');
          control.end();
          child.emit('error', new Error('wrapper spawn failed'));
          child.emit('close', null, null);
          return;
        }
        child.emit('spawn');
        child.stdout.end('sandbox output');
        if (
          typeof brokerRequest?.terminalRecordPath === 'string'
          && typeof brokerRequest.terminalNonce === 'string'
        ) {
          const terminalName = path.basename(brokerRequest.terminalRecordPath);
          const recordIdentity = terminalName.slice('windows-terminal-'.length);
          writeFileSync(
            path.join(path.dirname(brokerRequest.terminalRecordPath), `windows-started-${recordIdentity}`),
            JSON.stringify({
              protocol: 10,
              nonce: brokerRequest.terminalNonce,
              targetPid: process.pid,
              jobContained: true,
            }),
          );
          writeFileSync(brokerRequest.terminalRecordPath, JSON.stringify({
            protocol: 10,
            nonce: brokerRequest.terminalNonce,
            jobDrained: true,
            targetExitCode: 0,
            terminationRequested: false,
            brokerRetirementRecommended: false,
            denyReadCleanupDeferred: false,
          }));
        }
        if (sandboxWrapper.mode === 'missing') {
          child.stderr.write('sandbox target launch failed before attestation');
        }
        if (sandboxWrapper.mode === 'not_started' && brokerRequest !== undefined) {
          child.stderr.write('sandbox target was proven not to have started');
          writeControl({
            version: 1,
            state: 'not_started',
            diagnostic: 'sandbox target was proven not to have started',
          });
        }
        if (sandboxWrapper.mode === 'fallback') {
          writeControl({
            version: 1,
            state: 'fallback',
            reason: 'backend_failed',
            execution: 'normal_permission_policy',
          });
        }
        if (
          sandboxWrapper.mode === 'attest'
          || sandboxWrapper.mode === 'late_marker'
          || sandboxWrapper.mode === 'wrong_invocation'
          || sandboxWrapper.mode === 'control_missing'
        ) {
          if (sandboxWrapper.mode !== 'control_missing') {
            writeControl({
              version: 1,
              state: 'applied',
              backend: brokerRequest?.observationBackend ?? 'unsupported',
              policyId: 'kodax-workspace-shell-v1',
            });
          }
          const wrappedCommand = capturedWrappedCommands.at(-1);
          const encoded = wrappedCommand?.trim().split(/\s+/).at(-1);
          if (encoded !== undefined) {
            const payload = JSON.parse(
              Buffer.from(encoded, 'base64').toString('utf8'),
            ) as { readonly targetStartedMarker?: string };
            if (payload.targetStartedMarker !== undefined) {
              if (sandboxWrapper.mode === 'late_marker') {
                child.emit('exit', 0, null);
              }
              child.stderr.write(payload.targetStartedMarker);
            }
          }
        }
        if (sandboxWrapper.mode === 'control_oversized') {
          control.write(Buffer.alloc(16_385, 0x78));
        }
        if (sandboxWrapper.mode === 'control_error') {
          control.destroy(new Error('injected broker control stream failure'));
        }
        child.stderr.end();
        if (sandboxWrapper.mode !== 'control_error') control.end();
        const failed = sandboxWrapper.mode === 'missing'
          || sandboxWrapper.mode === 'not_started'
          || sandboxWrapper.mode === 'control_oversized'
          || sandboxWrapper.mode === 'control_error';
        child.emit('close', failed ? 1 : 0);
        if (sandboxWrapper.mode !== 'late_marker') {
          child.emit('exit', failed ? 1 : 0, null);
        }
      };
      if (standaloneGate) {
        let gateInput = '';
        child.stdin.on('data', (chunk: Buffer) => { gateInput += chunk.toString('utf8'); });
        child.stdin.once('finish', () => {
          if (gateInput.trim() !== 'go') {
            child.emit('close', 125, null);
            child.emit('exit', 125, null);
            return;
          }
          captureRequest();
          if (stubbornBroker.mode !== 'none') {
            queueMicrotask(() => child.emit('spawn'));
            if (stubbornBroker.mode === 'overflow') {
              queueMicrotask(() => child.stdout.write('output-over-limit'));
            }
            return;
          }
          queueMicrotask(complete);
        });
        return child;
      }
      if (controlledBroker) {
        const chunks: Buffer[] = [];
        child.stdin.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.stdin.once('finish', () => {
          recordBrokerRequest(JSON.parse(
            Buffer.concat(chunks).toString('utf8'),
          ) as Readonly<Record<string, unknown>>);
          if (stubbornBroker.mode !== 'none') {
            queueMicrotask(() => child.emit('spawn'));
            if (stubbornBroker.mode === 'overflow') {
              queueMicrotask(() => child.stdout.write('output-over-limit'));
            }
            return;
          }
          queueMicrotask(complete);
        });
        return child;
      }
      if (deferredBrokerRead.enabled && typeof requestFile === 'string') {
        setImmediate(() => {
          try {
            captureRequest();
          } catch {
            deferredBrokerRead.missing = true;
          }
          complete();
        });
        return child;
      }
      if (
        windowsNetworkBrokerMock.nativeBootstrapWritePending
        && typeof requestFile === 'string'
        && path.basename(requestFile).startsWith('windows-shell-')
      ) {
        Reflect.set(child.stdin, 'write', vi.fn(() => true));
      }
      captureRequest();
      if (stubbornBroker.mode !== 'none') {
        queueMicrotask(() => child.emit('spawn'));
        if (stubbornBroker.mode === 'overflow') {
          queueMicrotask(() => child.stdout.write('output-over-limit'));
        }
        return child;
      }
      queueMicrotask(complete);
      return child;
    }),
  };
});

function capturedWorkspaceOwnerArgv(): string[][] {
  const isWorkspaceOwner = (argv: readonly string[]): boolean => argv.some((arg) => (
    arg.includes('sandbox-workspace-session')
    || arg === '__asrt-workspace-session'
  ));
  return [
    ...capturedSpawnArgv.filter(isWorkspaceOwner),
    ...capturedStandaloneGateLaunches
      .map((launch) => [process.execPath, ...launch.args])
      .filter(isWorkspaceOwner),
  ];
}

vi.mock('@kodax-ai/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/agent')>();
  return {
    ...actual,
    emitKodaXDiagnostic: (diagnostic: KodaXDiagnostic) => {
      capturedDiagnostics.push({ ...diagnostic });
      actual.emitKodaXDiagnostic(diagnostic);
    },
    acquireKodaXFileLock: async (
      lockPath: string,
      acquireTimeoutMs?: number,
    ) => {
      if (lockPath.endsWith('model-filesystem-effects.lock')) {
        recoveryLockMock.effectCalls += 1;
        if (
          recoveryLockMock.effectFailureStartCall !== undefined
          && recoveryLockMock.effectCalls >= recoveryLockMock.effectFailureStartCall
        ) {
          throw new Error('injected filesystem-effect coordinator failure');
        }
      }
      return actual.acquireKodaXFileLock(lockPath, acquireTimeoutMs);
    },
    containWindowsEffectProcess: (pid: number) => {
      windowsEffectJobMock.containCalls += 1;
      if (windowsEffectJobMock.containFailureOnCall === windowsEffectJobMock.containCalls) {
        return Promise.reject(new Error('injected Windows Job containment failure'));
      }
      const containedChild = windowsEffectJobMock.latestChild;
      windowsEffectJobMock.containedChild = containedChild;
      const drainFailure = containedChild !== undefined && aclRecoveryGateChildren.has(containedChild)
        ? windowsEffectJobMock.aclRecoveryDrainFailure
        : windowsEffectJobMock.drainFailureOnCall === undefined
          || windowsEffectJobMock.drainFailureOnCall === windowsEffectJobMock.containCalls
          ? windowsEffectJobMock.drainFailure
          : undefined;
      const drainPending = containedChild !== undefined
        && !aclRecoveryGateChildren.has(containedChild)
        && windowsEffectJobMock.drainPending;
      const drained = drainPending
        ? new Promise<void>((resolve) => { windowsEffectJobMock.releaseDrain = resolve; })
        : drainFailure === undefined
          ? new Promise<void>((resolve) => {
              if (
                containedChild === undefined
                || containedChild.exitCode !== null
                || containedChild.signalCode !== null
              ) {
                resolve();
              } else {
                containedChild.once('exit', () => resolve());
              }
            })
          : Promise.reject(new Error(drainFailure));
      void drained.catch(() => undefined);
      return Promise.resolve({
        drained,
        supervisorPid: pid,
        jobName: 'Global\\KodaXEffect-00000000-0000-4000-8000-000000000001',
        unref: () => { windowsEffectJobMock.unrefCalls += 1; },
      });
    },
    terminateWindowsEffectJob: () => {
      windowsEffectJobMock.releaseDrain?.();
      const containedChild = windowsEffectJobMock.containedChild;
      if (
        windowsEffectJobMock.terminateOutcome === 'drained'
        && containedChild !== undefined
        && containedChild.exitCode === null
        && containedChild.signalCode === null
      ) {
        queueMicrotask(() => {
          containedChild.signalCode = 'SIGKILL';
          containedChild.stdout.end();
          containedChild.stderr.end();
          containedChild.stdio[3].end();
          containedChild.emit('exit', null, 'SIGKILL');
          containedChild.emit('close', null, 'SIGKILL');
        });
      }
      return Promise.resolve(windowsEffectJobMock.terminateOutcome);
    },
    windowsSandboxSidHasOtherProcesses: (
      sid: string,
      launcher: Readonly<Record<string, unknown>>,
    ) => {
      windowsSandboxMock.sidInspectionCalls += 1;
      windowsSandboxMock.sidProbeLaunches.push({ sid, launcher });
      if (windowsSandboxMock.sidInspectionFailure !== undefined) {
        return Promise.reject(new Error(windowsSandboxMock.sidInspectionFailure));
      }
      return Promise.resolve(windowsSandboxMock.sidProcessesActive);
    },
    readProcessStartIdentity: (pid: number) => (
      processIdentityMock.unreadablePids.has(pid)
        ? undefined
        : pid === 4
        ? processIdentityMock.pid4StartIdentity
        : actual.readProcessStartIdentity(pid)
    ),
    killChildProcessTree: (
      child: Parameters<typeof actual.killChildProcessTree>[0],
      options: Parameters<typeof actual.killChildProcessTree>[1] = {},
    ) => {
      capturedProcessTreeKillOptions.push({ ...options });
      if (processTreeKillMock.outcome === 'unknown') {
        processTreeKillMock.releaseUnknown = () => {
          child.emit('exit', null, 'SIGKILL');
          child.emit('close', null, 'SIGKILL');
        };
        return Promise.resolve({ status: 'unknown' as const });
      }
      if (
        processTreeKillMock.outcome === 'close_then_unknown'
        || processTreeKillMock.outcome === 'close_then_reject'
      ) {
        const outcome = processTreeKillMock.outcome;
        queueMicrotask(() => {
          child.emit('close', null, 'SIGTERM');
          child.emit('exit', null, 'SIGTERM');
        });
        return new Promise<{ readonly status: 'unknown' }>((resolve, reject) => {
          processTreeKillMock.releaseUnknown = () => {
            if (outcome === 'close_then_reject') {
              reject(new Error('injected delayed process-tree termination failure'));
            } else {
              resolve({ status: 'unknown' });
            }
          };
        });
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Synthetic children still record the termination attempt.
      }
      try {
        child.kill('SIGKILL');
      } catch {
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      }
      return Promise.resolve({ status: 'terminated' as const });
    },
    withKodaXFileLock: async <T>(
      lockPath: string,
      operation: () => Promise<T>,
      acquireTimeoutMs?: number,
    ): Promise<T> => {
      if (lockPath.endsWith('acl-recovery.lock')) {
        recoveryLockMock.calls += 1;
        if (
          recoveryLockMock.timeoutFailures > 0
          || recoveryLockMock.timeoutOnCall === recoveryLockMock.calls
        ) {
          recoveryLockMock.timeoutFailures = Math.max(0, recoveryLockMock.timeoutFailures - 1);
          throw new actual.KodaXFileLockTimeoutError(lockPath);
        }
        await recoveryLockMock.beforeOperation?.();
      }
      const result = await actual.withKodaXFileLock(lockPath, operation, acquireTimeoutMs);
      if (lockPath.endsWith('acl-recovery.lock') && recoveryLockMock.releaseFailures > 0) {
        recoveryLockMock.releaseFailures -= 1;
        throw new Error(`injected recovery lock release failure: ${lockPath}`);
      }
      return result;
    },
  };
});

vi.mock('@anthropic-ai/sandbox-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/sandbox-runtime')>();
  return {
    ...actual,
    SandboxManager: {
      isSupportedPlatform: () => true,
      checkDependencies: vi.fn(() => ({ errors: [], warnings: [] })),
      cleanupAfterCommand: () => undefined,
      reset: () => Promise.resolve(),
      initialize: sandboxInitialize,
      wrapWithSandbox: (command: string) => {
        capturedWrappedCommands.push(command);
        return Promise.resolve(command);
      },
      wrapWithSandboxArgv: (
        command: string,
        _binShell?: string,
        customConfig?: Readonly<Record<string, unknown>>,
      ) => {
        capturedWrappedCommands.push(command);
        if (customConfig) capturedSandboxWrapConfigs.push(customConfig);
        return Promise.resolve({
          argv: [
            process.execPath,
            'exec',
            '--quiet',
            '--env',
            'Path=wrapper-path',
            '--env',
            'PATHEXT=.EXE',
            '--env',
            'WRAPPED_ONLY=yes',
            '--',
            process.execPath,
            '-e',
            command,
          ],
          env: process.env,
        });
      },
    },
    getSrtWinPath: () => windowsSandboxMock.runnerSource || process.execPath,
    resolveSrtWin: (config?: { readonly path?: string }) => ({
      exe: config?.path ?? windowsSandboxMock.runnerSource ?? process.execPath,
      prependArgs: ['--srt-win'],
    }),
    grantWindowsAcl: (options: Readonly<Record<string, unknown>>) => {
      windowsSandboxMock.grants.push(options);
      if (windowsSandboxMock.grantFailure !== undefined) {
        throw new Error(windowsSandboxMock.grantFailure);
      }
    },
    revokeWindowsAcl: (options: Readonly<Record<string, unknown>>) => {
      windowsSandboxMock.revokes.push(options);
      return [];
    },
    getWindowsSandboxUserStatus: () => ({ ...windowsSandboxMock.user }),
    verifyWindowsWfpEgress: () => Promise.resolve(),
    installWindowsSandbox: (options?: Readonly<Record<string, unknown>>) => {
      windowsSandboxMock.installCalls += 1;
      windowsSandboxMock.installOptions.push(options ?? {});
      if (windowsSandboxMock.nextInstalledUserSid !== undefined) {
        windowsSandboxMock.user = {
          ...windowsSandboxMock.user,
          provisioned: true,
          sid: windowsSandboxMock.nextInstalledUserSid,
          groupSid: windowsSandboxMock.nextInstalledGroupSid ?? windowsSandboxMock.user.groupSid,
          credPresent: true,
        };
      }
      return {
        cancelled: false,
        wfp: {},
        user: { ...windowsSandboxMock.user },
      };
    },
    uninstallWindowsSandbox: (options?: Readonly<Record<string, unknown>>) => {
      windowsSandboxMock.uninstallCalls += 1;
      windowsSandboxMock.uninstallOptions.push(options ?? {});
      windowsSandboxMock.user = {
        ...windowsSandboxMock.user,
        provisioned: false,
        sid: undefined,
        credPresent: false,
      };
      return { cancelled: false };
    },
  };
});

import {
  KODAX_ASRT_VERSION,
  bundledSrtWinSidecarPath,
  createAsrtShellSandbox,
  createAsrtSkillScriptRunner,
  doctorSandboxExecution,
  doctorSandboxRuntime,
  isWindowsSandboxV2SetupCurrent,
  overrideWindowsElevatedSessionForTest,
  overrideWindowsSandboxV2CutoverDirectoryForTest,
  overrideWindowsSetupCapabilityInstallerForTest,
  prepareSandboxRuntimeForSetup,
  readWindowsSandboxBootIdentity,
  runKodaXSandboxed,
  runAsrtBrokerProcess,
  setupSandboxRuntime,
  resetSandboxRuntimeForTest,
  resolveSrtWinSourcePath,
  rewriteWindowsGitSafeDirectoryArgv,
  sandboxRuntimeCapability,
  sandboxSetupGuidance,
  windowsGitTrustRoots,
  withWindowsSandboxChildEnvironment,
} from './sandbox-runtime.js';

// Native policy records use physical paths. Alias-specific cases below explicitly
// derive real short spellings after creating their ordinary fixture directories.
async function createTestDirectory(prefix: string): Promise<string> {
  return realpathSync.native(await makeTemporaryDirectory(prefix));
}

const tempRoots: string[] = [];
let nativeArtifactLocalAppData = '';
let cutoverDirectory = '';
let restoreCutoverDirectory: (() => void) | undefined;

beforeAll(async () => {
  if (process.platform !== 'win32') return;
  // Mock SID artifacts and destructive cache-recovery tests must not touch
  // the native cache used by live sandbox sessions. Provisioning requires
  // an ordinary host token; this suite cannot provision inside a sandbox.
  nativeArtifactLocalAppData = await createTestDirectory(path.join(os.tmpdir(), 'kn-'));
  const shortRoot = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${nativeArtifactLocalAppData}") do @echo %~sI`],
    { encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true });
  if (shortRoot.status !== 0) throw new Error('Cannot prepare the short-name native cache fixture.');
  const alias = shortRoot.stdout.trim();
  expect(realpathSync.native(alias).toLowerCase()).toBe(realpathSync.native(nativeArtifactLocalAppData).toLowerCase());
  nativeArtifactLocalAppData = alias;
  vi.stubEnv('LOCALAPPDATA', nativeArtifactLocalAppData);
  const runnerSource = path.resolve(
    'node_modules', '@anthropic-ai', 'sandbox-runtime',
    'vendor', 'srt-win', process.arch, 'srt-win.exe',
  );
  resolveWindowsAsrtRunnerArtifact(
    import.meta.url,
    runnerSource,
    KODAX_ASRT_VERSION,
    { provision: true },
  );
  resolveWindowsSandboxV2Executable({
    sandboxReadSid: windowsSandboxMock.user.groupSid,
    provision: true,
  });
  resolveWindowsSandboxV2Executable({ provision: true });
  ensureWindowsSandboxControlDirectory();
});

afterAll(async () => {
  if (nativeArtifactLocalAppData !== '') {
    await rm(nativeArtifactLocalAppData, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

async function readDirectoryIfPresent(directory: string): Promise<string[]> {
  try {
    return await readdir(directory);
  } catch (error: unknown) {
    if (
      error instanceof Error
      && 'code' in error
      && Reflect.get(error, 'code') === 'ENOENT'
    ) return [];
    throw error;
  }
}

function isPathInside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function hasQueuedFileSystemCleanup(): boolean {
  const workerScope = process.env.VITEST_WORKER_ID === undefined
    ? undefined
    : `${process.env.VITEST_WORKER_ID}-${process.pid}`.replace(/[^a-z0-9_-]/gi, '_');
  const statePath = path.join(
    path.resolve(process.env.ProgramData!),
    'KodaX',
    'sandbox-runtime',
    'runtime',
    ...(workerScope === undefined ? [] : [`test-filesystem-effects-${workerScope}`]),
    'model-filesystem-effects.json',
  );
  try {
    const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
      readonly namespaces: readonly { readonly cleanupTransition?: boolean }[];
    };
    return state.namespaces.some((owner) => owner.cleanupTransition === true);
  } catch {
    return false;
  }
}

beforeEach(async () => {
  if (nativeArtifactLocalAppData !== '') vi.stubEnv('LOCALAPPDATA', nativeArtifactLocalAppData);
  processIdentityMock.windowsBootIdentity = 'windows-boot-100';
  processIdentityMock.pid4StartIdentity = '13370000000000';
  processIdentityMock.unreadablePids.clear();
  recoveryLockMock.timeoutFailures = 0;
  recoveryLockMock.timeoutOnCall = undefined;
  recoveryLockMock.calls = 0;
  recoveryLockMock.releaseFailures = 0;
  recoveryLockMock.effectCalls = 0;
  recoveryLockMock.effectFailureStartCall = undefined;
  recoveryLockMock.beforeOperation = undefined;
  const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-runner-'));
  tempRoots.push(root);
  const source = path.resolve(
    'node_modules', '@anthropic-ai', 'sandbox-runtime',
    'vendor', 'srt-win', process.arch, 'srt-win.exe',
  );
  windowsSandboxMock.runnerSource = source;
  vi.stubEnv('ProgramData', path.join(root, 'program-data'));
  vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
  await mkdir(process.env.KODAX_HOME!, { recursive: true });
  cutoverDirectory = path.join(root, 'cutover');
  restoreCutoverDirectory = overrideWindowsSandboxV2CutoverDirectoryForTest(
    () => cutoverDirectory,
  );
  await mkdir(cutoverDirectory, { recursive: true });
  await writeFile(
    path.join(cutoverDirectory, 'windows-v2-cutover.json'),
    JSON.stringify({
      version: 11,
      protocol: 10,
      generationNonce: '00000000-0000-4000-8000-000000000001',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      setupReadRoots: [],
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }),
    'utf8',
  );
  await mkdir(path.join(
    path.resolve(process.env.ProgramData!),
    'KodaX',
    'sandbox-runtime',
  ), { recursive: true });
  await writeFile(
    path.join(
      path.resolve(process.env.ProgramData!),
      'KodaX',
      'sandbox-runtime',
      'read-policy-v2.json',
    ),
    JSON.stringify({
      version: 1,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }),
    'utf8',
  );
});

afterEach(async () => {
  windowsNetworkBrokerMock.stopOutcome = 'clean';
  windowsNetworkBrokerMock.nativeBootstrapWritePending = false;
  fileSystemMock.rmFailurePath = undefined;
  fileSystemMock.writeBrokerRequestFailure = false;
  fileSystemMock.writeAclPoisonMarkerFailure = false;
  fileSystemMock.renameAclPoisonMarkerFailures = 0;
  fileSystemMock.aclPoisonMarkerWriteTargets.length = 0;
  processTreeKillMock.releaseUnknown?.();
  processTreeKillMock.releaseUnknown = undefined;
  processTreeKillMock.outcome = 'actual';
  processTreeKillMock.childPid = undefined;
  processTreeKillMock.synchronousNativeHostSpawnFailure = false;
  processTreeKillMock.unopenableLaunchCwd = undefined;
  windowsEffectJobMock.drainFailure = undefined;
  windowsEffectJobMock.drainFailureOnCall = undefined;
  windowsEffectJobMock.aclRecoveryDrainFailure = undefined;
  windowsEffectJobMock.containCalls = 0;
  windowsEffectJobMock.containFailureOnCall = undefined;
  windowsEffectJobMock.terminateOutcome = 'drained';
  windowsEffectJobMock.releaseDrain?.();
  windowsEffectJobMock.drainPending = false;
  windowsEffectJobMock.releaseDrain = undefined;
  windowsEffectJobMock.unrefCalls = 0;
  windowsEffectJobMock.latestChild = undefined;
  windowsEffectJobMock.containedChild = undefined;
  windowsEffectJobMock.aclRecoveryUncontainedStarts = 0;
  standaloneBrokerDetachMock.childRefCalls = 0;
  standaloneBrokerDetachMock.childUnrefCalls = 0;
  standaloneBrokerDetachMock.stdinRefCalls = 0;
  standaloneBrokerDetachMock.stdinUnrefCalls = 0;
  standaloneBrokerDetachMock.stderrRefCalls = 0;
  standaloneBrokerDetachMock.stdoutUnrefCalls = 0;
  standaloneBrokerDetachMock.stderrUnrefCalls = 0;
  standaloneBrokerDetachMock.controlRefCalls = 0;
  standaloneBrokerDetachMock.controlUnrefCalls = 0;
  processIdentityMock.windowsBootIdentity = 'windows-boot-100';
  processIdentityMock.pid4StartIdentity = '13370000000000';
  workspaceSessionControl.releaseReady?.();
  workspaceSessionControl.releaseWrap?.();
  workspaceSessionControl.delayReady = false;
  workspaceSessionControl.releaseReady = undefined;
  workspaceSessionControl.delayWrap = false;
  workspaceSessionControl.releaseWrap = undefined;
  workspaceSessionControl.wrapFailure = undefined;
  workspaceSessionControl.cleanupFailure = undefined;
  workspaceSessionControl.cleanupFailureOnCall = undefined;
  workspaceSessionControl.delayCleanup = false;
  workspaceSessionControl.releaseCleanup?.();
  workspaceSessionControl.releaseCleanup = undefined;
  workspaceSessionControl.afterWrapResponse = undefined;
  workspaceSessionControl.cleanupRequests = 0;
  workspaceSessionControl.malformedReady = false;
  workspaceSessionControl.beforeReady = undefined;
  workspaceSessionControl.malformedResponseFor = undefined;
  workspaceSessionControl.delayClose = false;
  workspaceSessionControl.releaseClose?.();
  workspaceSessionControl.releaseClose = undefined;
  workspaceSessionControl.closeExitCode = 0;
  stubbornBroker.mode = 'none';
  boundedMetadataReadMock.trackedPaths.clear();
  boundedMetadataReadMock.fullReads.length = 0;
  await resetSandboxRuntimeForTest();
  restoreCutoverDirectory?.();
  restoreCutoverDirectory = undefined;
  capturedBrokerRequests.length = 0;
  capturedSpawnEnvironments.length = 0;
  capturedSpawnArgv.length = 0;
  capturedSpawnCwds.length = 0;
  capturedSyncSpawns.length = 0;
  capturedWrappedCommands.length = 0;
  capturedWorkspaceSessionConfigs.length = 0;
  capturedWorkspaceRequests.length = 0;
  capturedStandaloneGateLaunches.length = 0;
  capturedSandboxWrapConfigs.length = 0;
  capturedKillSignals.length = 0;
  capturedProcessTreeKillOptions.length = 0;
  capturedWindowsNetworkBrokerRequests.length = 0;
  capturedWindowsNetworkBrokerStops.count = 0;
  windowsNetworkBrokerMock.silentReadiness = false;
  windowsNetworkBrokerMock.spawnErrorBeforeReady = false;
  windowsNetworkBrokerMock.readinessDelayMs = 0;
  windowsNetworkBrokerMock.beforeReady = undefined;
  deferredBrokerRead.enabled = false;
  deferredBrokerRead.missing = false;
  sandboxInitialize.mockReset();
  sandboxInitialize.mockResolvedValue();
  windowsSandboxMock.runnerSource = '';
  windowsSandboxMock.nullDeviceReady = true;
  windowsSandboxMock.readCapabilitiesReady = true;
  windowsSandboxMock.deleteArtifactDuringControlVerification = undefined;
  windowsSandboxMock.wfpOutcome = 'blocked';
  windowsSandboxMock.aclRecoveryOutcome = 'success';
  windowsSandboxMock.aclRecoveryOutcomes.length = 0;
  windowsSandboxMock.sidProcessesActive = true;
  windowsSandboxMock.sidInspectionCalls = 0;
  windowsSandboxMock.sidProbeLaunches.length = 0;
  windowsSandboxMock.sidInspectionFailure = undefined;
  capturedDiagnostics.length = 0;
  windowsSandboxMock.guardReady = true;
  windowsSandboxMock.user = {
    provisioned: true,
    sid: 'S-1-5-21-1000' as string | undefined,
    groupExists: true,
    groupSid: 'S-1-5-21-1001',
    inBuiltinUsers: true,
    inSandboxGroup: true,
    hiddenFromLogon: true,
    credPresent: true,
    markerVersion: 1,
    realUserSid: 'S-1-5-21-1002',
  };
  windowsSandboxMock.grantFailure = undefined;
  windowsSandboxMock.grants.length = 0;
  windowsSandboxMock.revokes.length = 0;
  windowsSandboxMock.installCalls = 0;
  windowsSandboxMock.installOptions.length = 0;
  windowsSandboxMock.uninstallCalls = 0;
  windowsSandboxMock.uninstallOptions.length = 0;
  windowsSandboxMock.nextInstalledUserSid = undefined;
  windowsSandboxMock.nextInstalledGroupSid = undefined;
  elevatedSessionMock.opens = 0;
  elevatedSessionMock.closes = 0;
  elevatedSessionMock.requests.length = 0;
  elevatedSessionMock.openFailure = undefined;
  sandboxWrapper.mode = 'attest';
  vi.unstubAllEnvs();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 20,
    retryDelay: 50,
  })));
});

const elevatedSessionMock = {
  opens: 0,
  closes: 0,
  requests: [] as WindowsElevatedRequest[],
  openFailure: undefined as Error | undefined,
};

// Stands in for the native one-consent session: it runs the mocked ASRT
// install/uninstall and the account capability step in-process.
overrideWindowsElevatedSessionForTest(async (_runner, onPhase) => {
  elevatedSessionMock.opens += 1;
  onPhase?.('awaiting-elevation');
  if (elevatedSessionMock.openFailure !== undefined) throw elevatedSessionMock.openFailure;
  onPhase?.('elevated');
  return {
    request: async (request) => {
      elevatedSessionMock.requests.push(request);
      if (request.op === 'account-capabilities') windowsSandboxMock.nullDeviceReady = true;
      else if (request.args[0] === 'uninstall') uninstallWindowsSandbox({ keepUser: false });
      else installWindowsSandbox({ force: true });
      return { exitCode: 0, output: '' };
    },
    close: async () => {
      elevatedSessionMock.closes += 1;
    },
  };
});

function elevatedSteps(): string[] {
  return elevatedSessionMock.requests.map((request) => (
    request.op === 'srt-win' ? request.args.join(' ') : request.op
  ));
}

async function createRegistry(script = 'hello.mjs'): Promise<SkillRegistry> {
  const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-test-'));
  tempRoots.push(root);
  const skillRoot = path.join(root, 'skills', 'demo');
  await mkdir(path.join(skillRoot, 'scripts'), { recursive: true });
  await writeFile(
    path.join(skillRoot, 'SKILL.md'),
    '---\nname: demo\ndescription: Test isolated scripts\n---\n\nUse the admitted script.\n',
    'utf8',
  );
  await writeFile(path.join(skillRoot, 'scripts', script), 'process.stdout.write("hello")', 'utf8');
  const registry = new SkillRegistry(root, {
    projectPaths: [], userPaths: [path.join(root, 'skills')], pluginPaths: [], builtinPath: path.join(root, 'builtin'),
  });
  await registry.discover();
  return registry;
}

async function markSandboxRuntimeUnavailable(): Promise<void> {
  if (process.platform === 'win32') {
    windowsSandboxMock.user.provisioned = false;
  } else {
    const asrt = await import('@anthropic-ai/sandbox-runtime');
    vi.mocked(asrt.SandboxManager.checkDependencies).mockReturnValueOnce({
      errors: ['bubblewrap is unavailable'],
      warnings: [],
    });
  }
  await doctorSandboxRuntime({ refresh: true });
}

describe.skipIf(process.platform === 'win32')('portable ASRT shell adapter', () => {
  it('keeps MCP OAuth tokens and client secrets out of commands', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-portable-mcp-mask-'));
    tempRoots.push(root);
    const prepared = await createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true }).prepare({
      toolCallId: 'mcp-mask', toolInput: { command: 'echo ok' }, command: 'echo ok', executable: '/bin/sh',
      args: ['-c', 'echo ok'], cwd: root, env: process.env, fallbackToNormalExecution: false,
    });
    if (prepared?.stdinPrefix === undefined) throw new Error('expected a portable broker');
    const request = JSON.parse(Buffer.from(prepared.stdinPrefix).toString('utf8')) as {
      readonly config: { readonly filesystem: { readonly denyRead: readonly string[] } };
    };
    const agentHome = path.resolve(process.env.KODAX_HOME!);
    for (const directory of ['mcp-tokens', 'mcp-clients']) {
      expect(request.config.filesystem.denyRead).toContain(path.join(agentHome, directory));
    }
    await prepared.cleanup({ execution: 'not_started' });
  });

  it('prepares independent per-command brokers without a workspace-session owner', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-portable-shell-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'echo ok' },
      command: 'echo ok',
      executable: '/bin/sh',
      args: ['-c', 'echo ok'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });

    const [first, second] = await Promise.all([prepare('portable-a'), prepare('portable-b')]);
    if (first === undefined || second === undefined) throw new Error('expected portable brokers');
    expect(first.stdinPrefix).toBeInstanceOf(Uint8Array);
    expect(second.stdinPrefix).toBeInstanceOf(Uint8Array);
    const request = JSON.parse(Buffer.from(first.stdinPrefix!).toString('utf8')) as {
      readonly controlInvocationId: string;
      readonly wrappedInvocation?: unknown;
      readonly config: { readonly filesystem: { readonly allowWrite: readonly string[] } };
    };
    const secondRequest = JSON.parse(Buffer.from(second.stdinPrefix!).toString('utf8')) as {
      readonly controlInvocationId: string;
    };
    expect(request.controlInvocationId).not.toBe(secondRequest.controlInvocationId);
    expect(request.wrappedInvocation).toBeUndefined();
    expect(request.config.filesystem.allowWrite).toContain(root);
    expect(first.args.join(' ')).not.toContain('workspace-session');
    expect(first.controlChannel).toEqual({ fd: 3, maxOutputBytes: 16 * 1024 });
    await Promise.all([
      first.cleanup({ execution: 'not_started' }),
      second.cleanup({ execution: 'not_started' }),
    ]);
  });

  it('leaves a non-admitted call on the normal permission path', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-portable-shell-denied-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => false,
    });
    await expect(sandbox.prepare({
      toolCallId: 'portable-denied',
      toolInput: { command: 'echo normal' },
      command: 'echo normal',
      cwd: root,
      env: process.env,
    })).resolves.toBeUndefined();
  });

  it('rejects model Bash read carve-backs into trusted text native state', async () => {
    const protectedRoot = trustedTextNativeArtifactStateRoots().at(-1);
    if (protectedRoot === undefined) throw new Error('expected a protected native text root');
    await mkdir(protectedRoot, { recursive: true, mode: 0o700 });
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-portable-protected-read-'));
    tempRoots.push(root);
    const alias = path.join(root, 'alias');
    await symlink(protectedRoot, alias, 'dir');
    const protectedLock = path.join(protectedRoot, 'reviewed-slot.lock');
    const readRoots = [
      protectedRoot,
      protectedLock,
      path.parse(protectedRoot).root,
      path.join(alias, 'missing-slot.lock'),
    ];
    const spawnCount = capturedSpawnArgv.length;

    for (const readRoot of readRoots) {
      const sandbox = createAsrtShellSandbox({
        workspaceRoot: root,
        shouldSandbox: () => ({
          filesystemAccess: { read: [readRoot], write: [] },
        }),
      });
      await expect(sandbox.prepare({
        toolCallId: `protected-read-${readRoots.indexOf(readRoot)}`,
        toolInput: { command: 'echo denied' },
        command: 'echo denied',
        executable: '/bin/sh',
        args: ['-c', 'echo denied'],
        cwd: root,
        env: process.env,
        fallbackToNormalExecution: false,
      })).rejects.toThrow(/protected native text state/i);
    }
    expect(capturedSpawnArgv).toHaveLength(spawnCount);
  });

  it('adds readOnlyRoots to denyWrite without modifying allowWrite or denyRead', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-portable-ro-roots-'));
    tempRoots.push(root);
    const workspace = path.join(root, 'workspace');
    const workspaceWiki = path.join(workspace, '.agent', 'wiki');
    const writableWiki = path.join(root, 'external-wiki');
    const writableRaw = path.join(writableWiki, 'raw');
    const externalRef = path.join(root, 'external-ref');
    await mkdir(workspaceWiki, { recursive: true });
    await mkdir(writableRaw, { recursive: true });
    await mkdir(externalRef, { recursive: true });

    const sandbox = createAsrtShellSandbox({
      workspaceRoot: workspace,
      additionalWorkspaceRoots: () => [writableWiki],
      readOnlyRoots: () => [workspaceWiki, writableRaw, externalRef, workspaceWiki],
      shouldSandbox: () => true,
    });
    const prepared = await sandbox.prepare({
      toolCallId: 'portable-ro-roots',
      toolInput: { command: 'echo ok' },
      command: 'echo ok',
      executable: '/bin/sh',
      args: ['-c', 'echo ok'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (prepared?.stdinPrefix === undefined) throw new Error('expected a portable broker');
    const request = JSON.parse(Buffer.from(prepared.stdinPrefix).toString('utf8')) as {
      readonly config: {
        readonly filesystem: {
          readonly allowWrite: readonly string[];
          readonly denyRead: readonly string[];
          readonly denyWrite: readonly string[];
        };
      };
    };
    const canonicalWorkspaceWiki = await realpath(workspaceWiki);
    const canonicalWritableRaw = await realpath(writableRaw);
    const canonicalExternalRef = await realpath(externalRef);
    expect(request.config.filesystem.denyWrite).toContain(canonicalWorkspaceWiki);
    expect(request.config.filesystem.denyWrite).toContain(canonicalWritableRaw);
    expect(request.config.filesystem.denyWrite).toContain(canonicalExternalRef);
    expect(request.config.filesystem.allowWrite).not.toContain(canonicalExternalRef);
    expect(request.config.filesystem.allowWrite).not.toContain(canonicalWorkspaceWiki);
    expect(request.config.filesystem.allowWrite).not.toContain(canonicalWritableRaw);
    expect(request.config.filesystem.denyRead).not.toContain(canonicalWorkspaceWiki);
    expect(request.config.filesystem.denyRead).not.toContain(canonicalWritableRaw);
    expect(request.config.filesystem.denyRead).not.toContain(canonicalExternalRef);
    await prepared.cleanup({ execution: 'not_started' });

    // Static array readOnlyRoots is accepted symmetrically with the callback form
    const staticSandbox = createAsrtShellSandbox({
      workspaceRoot: workspace,
      readOnlyRoots: [workspaceWiki, externalRef],
      shouldSandbox: () => true,
    });
    const staticPrepared = await staticSandbox.prepare({
      toolCallId: 'portable-ro-roots-static',
      toolInput: { command: 'echo ok' },
      command: 'echo ok',
      executable: '/bin/sh',
      args: ['-c', 'echo ok'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (staticPrepared?.stdinPrefix === undefined) throw new Error('expected a portable broker');
    const staticRequest = JSON.parse(Buffer.from(staticPrepared.stdinPrefix).toString('utf8')) as {
      readonly config: { readonly filesystem: { readonly denyWrite: readonly string[] } };
    };
    expect(staticRequest.config.filesystem.denyWrite).toContain(canonicalWorkspaceWiki);
    expect(staticRequest.config.filesystem.denyWrite).toContain(canonicalExternalRef);
    await staticPrepared.cleanup({ execution: 'not_started' });
  });
});

interface BrokerGitHelpers {
  readonly rewriteWindowsGitSafeDirectoryArgv: (
    argv: readonly string[],
    trustRoots: readonly string[],
  ) => string[];
  readonly windowsGitTrustRoots: (input: {
    readonly cwd?: string;
    readonly config: {
      readonly filesystem: {
        readonly allowWrite?: readonly string[];
        readonly allowRead?: readonly string[];
      };
    };
  }) => string[];
}

async function buildMinifiedWindowsGitBrokerHelpers(): Promise<BrokerGitHelpers> {
  const moduleUrl = new URL('./windows-git-sandbox.ts', import.meta.url);
  const result = await build({
    stdin: {
      contents: readFileSync(moduleUrl, 'utf8'),
      loader: 'ts',
      resolveDir: path.dirname(fileURLToPath(moduleUrl)),
      sourcefile: 'windows-git-sandbox.ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    minify: true,
    keepNames: true,
    write: false,
    logLevel: 'silent',
  });
  const bundledModule: { exports: unknown } = { exports: {} };
  Function('require', 'module', 'exports', result.outputFiles[0]!.text)(
    createRequire(import.meta.url),
    bundledModule,
    bundledModule.exports,
  );
  const api = bundledModule.exports as { windowsGitBrokerHelpersSource: () => string };
  const helperSource = api.windowsGitBrokerHelpersSource();
  return Function(
    'realpathSync',
    'statSync',
    'path',
    `${helperSource}\nreturn { windowsGitTrustRoots, rewriteWindowsGitSafeDirectoryArgv };`,
  )(realpathSync, statSync, path) as BrokerGitHelpers;
}

describe('Windows git safe.directory argv takeover', () => {
  const envAssignments = (result: readonly string[]): string[] => {
    const assignments: string[] = [];
    for (let index = 0; index < result.length; index += 1) {
      if (result[index] === '--env' && index + 1 < result.length) {
        assignments.push(result[index + 1]!);
      }
    }
    return assignments;
  };

  it.runIf(process.platform === 'win32')(
    'derives bounded trust roots from the cwd, write roots, and repo-bearing read roots',
    async () => {
      const base = await createTestDirectory(path.join(os.tmpdir(), 'kodax-git-trust-'));
      tempRoots.push(base);
      const repo = path.join(base, 'repo');
      const plain = path.join(base, 'plain');
      const missing = path.join(base, 'missing');
      await mkdir(repo);
      await mkdir(path.join(repo, '.git'));
      await mkdir(plain);
      const expected = realpathSync(repo).replaceAll('\\', '/').replace(/\/+$/, '');
      expect(windowsGitTrustRoots(repo, [repo, missing], [plain, repo])).toEqual([expected]);
      const many: string[] = [];
      for (let index = 0; index < 10; index += 1) {
        const root = path.join(base, `root-${index}`);
        await mkdir(root);
        many.push(root);
      }
      expect(windowsGitTrustRoots(undefined, many, [])).toHaveLength(8);
      expect(windowsGitTrustRoots(plain, many, [repo])).toContain(expected);
    },
  );

  it('rewrites the ASRT directory collapse to exact authorized roots', () => {
    const argv = [
      'wrapper.exe', 'exec', '--quiet',
      '--env', 'Path=wrapper-path',
      '--env', 'GIT_CONFIG_COUNT=2',
      '--env', 'GIT_CONFIG_KEY_0=safe.directory',
      '--env', 'GIT_CONFIG_VALUE_0=*',
      '--env', 'GIT_CONFIG_KEY_1=http.schannelUseSSLCAInfo',
      '--env', 'GIT_CONFIG_VALUE_1=0',
      '--', 'git.exe', 'status',
    ];
    const rewritten = rewriteWindowsGitSafeDirectoryArgv(argv, ['C:/ws/main', 'C:/ws/other']);
    expect(envAssignments(rewritten)).toEqual([
      'Path=wrapper-path',
      'GIT_CONFIG_KEY_0=safe.directory',
      'GIT_CONFIG_VALUE_0=C:/ws/main',
      'GIT_CONFIG_KEY_1=safe.directory',
      'GIT_CONFIG_VALUE_1=C:/ws/main/*',
      'GIT_CONFIG_KEY_2=safe.directory',
      'GIT_CONFIG_VALUE_2=C:/ws/other',
      'GIT_CONFIG_KEY_3=safe.directory',
      'GIT_CONFIG_VALUE_3=C:/ws/other/*',
      'GIT_CONFIG_KEY_4=http.schannelUseSSLCAInfo',
      'GIT_CONFIG_VALUE_4=0',
      'GIT_CONFIG_COUNT=5',
    ]);
    expect(rewritten.slice(rewritten.lastIndexOf('--'))).toEqual(['--', 'git.exe', 'status']);
  });

  it('appends the trust set when the vendored ASRT emitted no git env', () => {
    const argv = [
      'wrapper.exe', 'exec', '--quiet',
      '--env', 'Path=wrapper-path',
      '--', 'git.exe', 'status',
    ];
    const rewritten = rewriteWindowsGitSafeDirectoryArgv(argv, ['C:/ws/main']);
    const separator = rewritten.lastIndexOf('--');
    expect(rewritten.slice(0, separator)).toEqual([
      'wrapper.exe', 'exec', '--quiet',
      '--env', 'Path=wrapper-path',
      '--env', 'GIT_CONFIG_KEY_0=safe.directory',
      '--env', 'GIT_CONFIG_VALUE_0=C:/ws/main',
      '--env', 'GIT_CONFIG_KEY_1=safe.directory',
      '--env', 'GIT_CONFIG_VALUE_1=C:/ws/main/*',
      '--env', 'GIT_CONFIG_COUNT=2',
    ]);
    expect(rewritten.slice(separator)).toEqual(['--', 'git.exe', 'status']);
  });

  it('removes ASRT wildcard trust when no authorized root survives', () => {
    const argv = [
      'wrapper.exe',
      '--env', 'GIT_CONFIG_COUNT=2',
      '--env', 'GIT_CONFIG_KEY_0=safe.directory',
      '--env', 'GIT_CONFIG_VALUE_0=*',
      '--env', 'GIT_CONFIG_KEY_1=http.schannelUseSSLCAInfo',
      '--env', 'GIT_CONFIG_VALUE_1=0',
      '--', 'git.exe', 'status',
    ];

    expect(envAssignments(withWindowsSandboxChildEnvironment(argv, {}, []))).toEqual([
      'GIT_CONFIG_KEY_0=http.schannelUseSSLCAInfo',
      'GIT_CONFIG_VALUE_0=0',
      'GIT_CONFIG_COUNT=1',
    ]);
  });

  it('fails closed on unexpected ASRT git env shapes', () => {
    const incomplete = [
      'wrapper.exe',
      '--env', 'GIT_CONFIG_COUNT=2',
      '--env', 'GIT_CONFIG_KEY_0=safe.directory',
      '--env', 'GIT_CONFIG_VALUE_0=*',
      '--', 'git.exe',
    ];
    expect(() => withWindowsSandboxChildEnvironment(incomplete, {}, ['C:/ws']))
      .toThrow('unexpected shape');
    const duplicatedCount = [
      'wrapper.exe',
      '--env', 'GIT_CONFIG_COUNT=1',
      '--env', 'GIT_CONFIG_COUNT=1',
      '--', 'git.exe',
    ];
    expect(() => withWindowsSandboxChildEnvironment(duplicatedCount, {}, ['C:/ws']))
      .toThrow('unexpected shape');
  });

  it('ignores git env names on the child side of the separator', () => {
    const argv = [
      'wrapper.exe',
      '--env', 'Path=wrapper-path',
      '--', 'child.exe',
      '--env', 'GIT_CONFIG_COUNT=9',
      '--env', 'GIT_CONFIG_VALUE_0=child-owned',
    ];
    const rewritten = rewriteWindowsGitSafeDirectoryArgv(argv, ['C:/ws']);
    const separator = rewritten.lastIndexOf('--');
    expect(rewritten.slice(separator)).toEqual(argv.slice(argv.lastIndexOf('--')));
    expect(envAssignments(rewritten.slice(0, separator))).toContain('GIT_CONFIG_COUNT=2');
  });

  it('injects the trust set through the wrapper environment path', () => {
    const wrapped = [
      process.execPath, 'exec', '--quiet',
      '--env', 'Path=wrapper-path',
      '--env', 'PATHEXT=.EXE',
      '--env', 'WRAPPED_ONLY=yes',
      '--', process.execPath, '-e', 'code',
    ];
    const result = withWindowsSandboxChildEnvironment(wrapped, {
      USERPROFILE: 'C:/Users/admin',
      PATHEXT: '.COM',
    }, ['C:/ws/main']);
    const assignments = envAssignments(result);
    expect(assignments).toContain('USERPROFILE=C:/Users/admin');
    expect(assignments).toContain('PATHEXT=.COM');
    expect(assignments).toContain('WRAPPED_ONLY=yes');
    expect(assignments).toContain('GIT_CONFIG_VALUE_0=C:/ws/main');
    expect(assignments).toContain('GIT_CONFIG_VALUE_1=C:/ws/main/*');
    expect(result.slice(result.lastIndexOf('--'))).toEqual(['--', process.execPath, '-e', 'code']);
  });

  it.runIf(process.platform === 'win32')(
    'grants a linked worktree read access to the main .git and denies gitfile edits',
    async () => {
      const base = await createTestDirectory(path.join(os.tmpdir(), 'kodax-git-worktree-'));
      tempRoots.push(base);
      await mkdir(path.join(base, 'profile'));
      vi.stubEnv('USERPROFILE', path.join(base, 'profile'));
      const mainRepo = path.join(base, 'main-repo');
      const worktree = path.join(base, 'linked-wt');
      const mainGit = path.join(mainRepo, '.git');
      await mkdir(path.join(mainGit, 'worktrees', 'linked-wt'), { recursive: true });
      await writeFile(path.join(mainGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      await mkdir(worktree);
      const gitfile = path.join(worktree, '.git');
      await writeFile(gitfile, `gitdir: ${mainGit}\\worktrees\\linked-wt\n`, 'utf8');
      await writeFile(
        path.join(mainGit, 'worktrees', 'linked-wt', 'gitdir'),
        `${gitfile}\n`,
        'utf8',
      );
      await writeFile(
        path.join(mainGit, 'worktrees', 'linked-wt', 'commondir'),
        '../..\n',
        'utf8',
      );
      const sandbox = createAsrtShellSandbox({
        workspaceRoot: worktree,
        shouldSandbox: () => true,
      });
      const hostileWorkspace = path.join(base, 'hostile-wt');
      const innocentDirectory = path.join(base, 'innocent-dir');
      await mkdir(innocentDirectory);
      await mkdir(hostileWorkspace);
      await writeFile(
        path.join(hostileWorkspace, '.git'),
        `gitdir: ${innocentDirectory}\n`,
        'utf8',
      );
      const prepared = await sandbox.prepare({
        toolCallId: 'linked-worktree-git',
        toolInput: { command: 'git status' },
        command: 'git status',
        cwd: worktree,
        env: { PATH: process.env.PATH },
      });
      if (!prepared) throw new Error('expected a linked-workspace invocation');
      try {
        const filesystem = preparedWindowsFilesystem(prepared.args);
        expect(filesystem.allowRead).toContain(path.resolve(mainGit));
        expect(filesystem.denyWrite).toContain(path.resolve(gitfile));
        expect(windowsGitTrustRoots(
          worktree,
          [worktree],
          filesystem.allowRead,
        )).toContain(realpathSync(mainGit).replaceAll('\\', '/'));
      } finally {
        await prepared.cleanup();
      }
      const hostileSandbox = createAsrtShellSandbox({
        workspaceRoot: hostileWorkspace,
        shouldSandbox: () => true,
      });
      const hostilePrepared = await hostileSandbox.prepare({
        toolCallId: 'hostile-gitfile-rejected',
        toolInput: { command: 'git status' },
        command: 'git status',
        cwd: hostileWorkspace,
        env: { PATH: process.env.PATH },
      });
      if (!hostilePrepared) throw new Error('expected a hostile-workspace invocation');
      try {
        expect(preparedWindowsFilesystem(hostilePrepared.args).allowRead).not.toContain(
          path.resolve(innocentDirectory),
        );
      } finally {
        await hostilePrepared.cleanup();
      }

      const foreignRepo = path.join(base, 'foreign-repo');
      const foreignGit = path.join(foreignRepo, '.git');
      const forgedWorkspace = path.join(base, 'forged-wt');
      await mkdir(foreignGit, { recursive: true });
      await writeFile(path.join(foreignGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      await mkdir(forgedWorkspace);
      await writeFile(path.join(forgedWorkspace, '.git'), `gitdir: ${foreignGit}\n`, 'utf8');
      const forgedSandbox = createAsrtShellSandbox({
        workspaceRoot: forgedWorkspace,
        shouldSandbox: () => true,
      });
      const forgedPrepared = await forgedSandbox.prepare({
        toolCallId: 'foreign-real-gitdir-rejected',
        toolInput: { command: 'git status' },
        command: 'git status',
        cwd: forgedWorkspace,
        env: { PATH: process.env.PATH },
      });
      if (!forgedPrepared) throw new Error('expected a forged-workspace invocation');
      try {
        expect(preparedWindowsFilesystem(forgedPrepared.args).allowRead).not.toContain(path.resolve(foreignGit));
      } finally {
        await forgedPrepared.cleanup();
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'bounds linked-worktree relationship metadata before granting main .git access',
    async () => {
      const base = await createTestDirectory(path.join(os.tmpdir(), 'kodax-git-metadata-bound-'));
      tempRoots.push(base);
      await mkdir(path.join(base, 'profile'));
      vi.stubEnv('USERPROFILE', path.join(base, 'profile'));
      const mainGit = path.join(base, 'main', '.git');
      const workspace = path.join(base, 'linked');
      const linkedGit = path.join(mainGit, 'worktrees', 'linked');
      const gitfile = path.join(workspace, '.git');
      const commondir = path.join(linkedGit, 'commondir');
      const backlink = path.join(linkedGit, 'gitdir');
      await mkdir(linkedGit, { recursive: true });
      await mkdir(workspace, { recursive: true });
      await writeFile(path.join(mainGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      await writeFile(gitfile, `gitdir: ${linkedGit}\n`, 'utf8');
      await writeFile(commondir, `${'x'.repeat(4_097)}\n`, 'utf8');
      await writeFile(backlink, `${gitfile}\n`, 'utf8');
      boundedMetadataReadMock.trackedPaths.add(path.resolve(gitfile));
      boundedMetadataReadMock.trackedPaths.add(path.resolve(commondir));
      boundedMetadataReadMock.trackedPaths.add(path.resolve(backlink));

      const readRoots = await preparedSandboxReadRoots(workspace, 'oversized-linked-metadata');

      expect(readRoots).not.toContain(path.resolve(mainGit));
      expect(boundedMetadataReadMock.fullReads).toEqual([]);
    },
  );

  it.runIf(process.platform === 'win32')(
    'binds nested submodule metadata through its core.worktree backlink',
    async () => {
      const base = await createTestDirectory(path.join(os.tmpdir(), 'kodax-nested-submodule-'));
      tempRoots.push(base);
      await mkdir(path.join(base, 'profile'));
      vi.stubEnv('USERPROFILE', path.join(base, 'profile'));
      const superproject = path.join(base, 'super');
      const workspace = path.join(superproject, 'A', 'B');
      const forgedWorkspace = path.join(superproject, 'A', 'modules', 'B');
      const gitdir = path.join(superproject, '.git', 'modules', 'A', 'modules', 'B');
      await mkdir(workspace, { recursive: true });
      await mkdir(forgedWorkspace, { recursive: true });
      await mkdir(gitdir, { recursive: true });
      await writeFile(path.join(gitdir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      await writeFile(
        path.join(gitdir, 'config'),
        `[core]\n\tworktree = ${path.relative(gitdir, workspace)}\n`,
        'utf8',
      );
      await writeFile(path.join(workspace, '.git'), `gitdir: ${gitdir}\n`, 'utf8');
      await writeFile(path.join(forgedWorkspace, '.git'), `gitdir: ${gitdir}\n`, 'utf8');

      expect(await preparedSandboxReadRoots(workspace, 'nested-submodule-valid'))
        .toContain(path.resolve(gitdir));
      expect(await preparedSandboxReadRoots(forgedWorkspace, 'nested-submodule-forged'))
        .not.toContain(path.resolve(gitdir));
    },
  );

  it('reports the v11 setup-owned-root capability over setup v10', () => {
    const capability = sandboxRuntimeCapability();
    expect(capability.version).toBe(11);
    expect(capability.gitSafeDirectory).toBe('authorized-repo-roots');
    expect(capability.delayedEffectDrainRecovery).toBe('automatic');
    expect(capability.sameBootAclRecovery).toBe('sandbox-user-process-probe');
    expect(capability.trustedTextAuthority).toBe('host-transaction');
    expect(capability.windowsShellAuthority).toBe('native-token-job-v2');
    expect(capability.commandLifetimeFilesystemLease).toBe(false);
    expect(capability.controls).toEqual([
      'filesystem', 'network', 'environment', 'timeout', 'output',
    ]);
  });

  it('executes the broker helpers after the production minify settings', async () => {
    const base = await createTestDirectory(path.join(os.tmpdir(), 'kodax-git-broker-minify-'));
    tempRoots.push(base);
    const cwd = path.join(base, 'cwd');
    const repo = path.join(base, 'review-repo');
    await mkdir(cwd);
    await mkdir(path.join(repo, '.git'), { recursive: true });
    const writes: string[] = [];
    for (let index = 0; index < 9; index += 1) {
      const root = path.join(base, `write-${index}`);
      await mkdir(root);
      writes.push(root);
    }
    const broker = await buildMinifiedWindowsGitBrokerHelpers();
    expect(broker.windowsGitTrustRoots({
      cwd,
      config: { filesystem: { allowWrite: writes, allowRead: [repo] } },
    })).toEqual(windowsGitTrustRoots(cwd, writes, [repo]));
    const wildcard = ['wrapper', '--env', 'GIT_CONFIG_COUNT=1',
      '--env', 'GIT_CONFIG_KEY_0=safe.directory', '--env', 'GIT_CONFIG_VALUE_0=*',
      '--', 'git.exe'];
    expect(broker.rewriteWindowsGitSafeDirectoryArgv(wildcard, []))
      .toEqual(rewriteWindowsGitSafeDirectoryArgv(wildcard, []));
    expect(() => broker.rewriteWindowsGitSafeDirectoryArgv([
      'wrapper', '--env', 'GIT_CONFIG_COUNT=1', '--', 'git.exe',
    ], [])).toThrow('unexpected shape');
  });
});

describe('ASRT setup guidance', () => {
  it.each([
    ['win32', 'UAC'],
    ['darwin', 'brew install ripgrep'],
    ['linux', 'apt install bubblewrap socat ripgrep'],
  ] as const)('provides actionable %s activation guidance', (platform, expected) => {
    const lines = sandboxSetupGuidance({
      ready: false,
      platform,
      version: KODAX_ASRT_VERSION,
      diagnostics: ['bubblewrap (bwrap) not installed', 'socat not installed', 'ripgrep (rg) not found'],
      setupRequired: true,
    });
    expect(lines.join('\n')).toContain(expected);
  });
});

describe.runIf(process.platform === 'win32')('Windows boot identity resolution', () => {
  it('uses PowerShell 7 for the boot identity probe when it is installed', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-pwsh-boot-'));
    tempRoots.push(root);
    const pwsh = path.join(root, 'PowerShell', '7', 'pwsh.exe');
    await mkdir(path.dirname(pwsh), { recursive: true });
    await writeFile(pwsh, '', 'utf8');
    vi.stubEnv('ProgramFiles', root);
    const spawnsBefore = capturedSyncSpawns.length;
    expect(readWindowsSandboxBootIdentity()).toBe('windows-boot-100');
    const probe = capturedSyncSpawns.slice(spawnsBefore).find(({ command, args }) => (
      command === pwsh && args.includes('-EncodedCommand')
    ));
    expect(probe).toBeDefined();
    const script = Buffer.from(probe?.args.at(-1) ?? '', 'base64').toString('utf16le');
    expect(script).toContain('Get-CimInstance Win32_OperatingSystem -Property LastBootUpTime');
  });

  it('leaves the boot identity unavailable when the Windows query fails', async () => {
    await resetSandboxRuntimeForTest();
    processIdentityMock.windowsBootIdentity = undefined;
    expect(readWindowsSandboxBootIdentity()).toBeUndefined();
  });
});

describe.runIf(process.platform === 'win32')('Windows v2 account cutover', () => {
  function cutoverMarkerFile(): string {
    return path.join(cutoverDirectory, 'windows-v2-cutover.json');
  }

  it('keeps the hot-path doctor verify-only and proves target start only on explicit doctor', async () => {
    const hostSpawnsBefore = capturedSpawnArgv.filter((argv) => argv[1] === '__host').length;

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({ ready: true });
    expect(capturedSpawnArgv.filter((argv) => argv[1] === '__host')).toHaveLength(hostSpawnsBefore);

    const result = await doctorSandboxExecution();
    expect(result, result.diagnostics.join('\n')).toMatchObject({
      ready: true,
      setupRequired: false,
    });
    expect(capturedSpawnArgv.filter((argv) => argv[1] === '__host')).toHaveLength(
      hostSpawnsBefore + 1,
    );
    expect(capturedDiagnostics).toContainEqual(expect.objectContaining({
      source: 'sandbox:windows-v2',
      message: 'Windows native sandbox request prepared.',
      detail: expect.objectContaining({ protocol: 10 }),
    }));
  });

  it('reports explicit doctor unready when a real target cannot start', async () => {
    processTreeKillMock.synchronousNativeHostSpawnFailure = true;

    await expect(doctorSandboxExecution()).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
      diagnostics: expect.arrayContaining([
        expect.stringContaining('Sandbox launch probe failed'),
      ]),
    });
  });

  it('proves launch without depending on a host cwd the sandbox account cannot open', async () => {
    const hostCwd = path.join(os.tmpdir(), 'kodax-unopenable-host-cwd');
    processTreeKillMock.unopenableLaunchCwd = hostCwd;
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(hostCwd);
    try {
      const result = await doctorSandboxExecution();
      expect(result, result.diagnostics.join('\n')).toMatchObject({ ready: true, setupRequired: false });
    } finally {
      cwd.mockRestore();
    }
  });

  it('reports a stable code when the execution check still fails after setup', async () => {
    const shell = process.env.COMSPEC ?? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    processTreeKillMock.unopenableLaunchCwd = path.dirname(shell);
    const doctor = await doctorSandboxExecution();

    const outcome = await prepareSandboxRuntimeForSetup({ initialDoctor: doctor });
    expect(outcome).toMatchObject({
      status: 'unavailable',
      attempted: true,
      code: 'launch_probe_failed',
      error: expect.stringContaining('0x8007010B'),
    });
  });

  it('reapplies current setup after an explicit execution probe fails', async () => {
    processTreeKillMock.synchronousNativeHostSpawnFailure = true;
    const doctor = await doctorSandboxExecution();
    expect(doctor).toMatchObject({ ready: false, setupRequired: true });
    // Still failing when setup rechecks it inside the setup lock.
    processTreeKillMock.synchronousNativeHostSpawnFailure = true;

    await expect(prepareSandboxRuntimeForSetup({ initialDoctor: doctor })).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });

    expect(windowsSandboxMock.installCalls).toBe(1);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
  });

  it('reuses a launch that works again by the time setup holds the lock', async () => {
    processTreeKillMock.synchronousNativeHostSpawnFailure = true;
    const doctor = await doctorSandboxExecution();
    expect(doctor).toMatchObject({ ready: false, setupRequired: true });

    await expect(prepareSandboxRuntimeForSetup({ initialDoctor: doctor })).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });

    expect(windowsSandboxMock.installCalls).toBe(0);
    expect(elevatedSessionMock.opens).toBe(0);
  });

  it('fails doctor and shell admission before broker launch when the cutover marker is absent', async () => {
    await rm(cutoverMarkerFile(), { force: true });

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
      diagnostics: expect.arrayContaining([
        expect.stringContaining('[windows_v2_acl_cutover_required]'),
      ]),
    });

    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-cutover-admission-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const launchesBefore = capturedSpawnArgv.length;
    await expect(sandbox.prepare({
      toolCallId: 'cutover-required',
      toolInput: { command: 'echo denied' },
      command: 'echo denied',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    })).rejects.toThrow('[windows_v2_acl_cutover_required]');
    expect(capturedSpawnArgv).toHaveLength(launchesBefore);
  });

  it('keeps doctor verify-only when a controller disappears between checks', async () => {
    const controller = resolveWindowsSandboxV2Executable({
      sandboxReadSid: windowsSandboxMock.user.groupSid,
      provision: true,
    });
    windowsSandboxMock.deleteArtifactDuringControlVerification = controller.path;
    try {
      await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
        ready: false,
        setupRequired: true,
        diagnostics: expect.arrayContaining([
          expect.stringMatching(/NUL-device compatibility|executable/i),
        ]),
      });
      expect(existsSync(controller.path)).toBe(false);
    } finally {
      windowsSandboxMock.deleteArtifactDuringControlVerification = undefined;
      resolveWindowsSandboxV2Executable({
        sandboxReadSid: windowsSandboxMock.user.groupSid,
        provision: true,
      });
    }
  });

  it('self-heals a missing current controller on first execution after verify-only doctor', async () => {
    const controller = resolveWindowsSandboxV2Executable({
      sandboxReadSid: windowsSandboxMock.user.groupSid,
      provision: true,
    });
    await rm(controller.path, { force: true });
    await resetSandboxRuntimeForTest();

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
    });
    expect(existsSync(controller.path)).toBe(false);

    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-controller-self-heal-'));
    tempRoots.push(root);
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({ status: 'completed', sandboxed: true });
    expect(existsSync(controller.path)).toBe(true);
    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: true,
      setupRequired: false,
    });
  });

  it('self-heals a missing current controller during the explicit execution doctor', async () => {
    const controller = resolveWindowsSandboxV2Executable({
      sandboxReadSid: windowsSandboxMock.user.groupSid,
      provision: true,
    });
    await rm(controller.path, { force: true });
    await resetSandboxRuntimeForTest();

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
    });
    expect(existsSync(controller.path)).toBe(false);

    await expect(doctorSandboxExecution()).resolves.toMatchObject({
      ready: true,
      setupRequired: false,
    });
    expect(existsSync(controller.path)).toBe(true);
  });

  it('does not let concurrent verify-only doctor suppress execution artifact self-healing', async () => {
    const runner = resolveWindowsAsrtRunnerArtifact(
      import.meta.url,
      resolveSrtWinSourcePath(),
      KODAX_ASRT_VERSION,
      { provision: true },
    );
    const controller = resolveWindowsSandboxV2Executable({
      sandboxReadSid: windowsSandboxMock.user.groupSid,
      provision: true,
    });
    await rm(runner.path, { force: true });
    await rm(controller.path, { force: true });
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-doctor-execution-race-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });

    const doctor = doctorSandboxRuntime({ refresh: true });
    const prepared = sandbox.prepare({
      toolCallId: 'doctor-execution-race',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const [, invocation] = await Promise.all([doctor, prepared]);

    expect(invocation).toBeDefined();
    expect(existsSync(runner.path)).toBe(true);
    expect(existsSync(controller.path)).toBe(true);
    await invocation?.cleanup();
  });

  it('keeps controller self-healing independent from concurrent verify-only doctor', async () => {
    const controller = resolveWindowsSandboxV2Executable({
      sandboxReadSid: windowsSandboxMock.user.groupSid,
      provision: true,
    });
    await rm(controller.path, { force: true });
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-controller-doctor-race-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });

    const doctor = doctorSandboxRuntime({ refresh: true });
    const prepared = sandbox.prepare({
      toolCallId: 'controller-doctor-race',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const [, invocation] = await Promise.all([doctor, prepared]);

    expect(invocation).toBeDefined();
    expect(existsSync(controller.path)).toBe(true);
    await invocation?.cleanup();
  });

  it('prepares a cold shell adapter and shares one network broker across concurrent commands', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-cold-adapter-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const operationDeadlineUnixMs = Date.now() + 120_000;
    const prepared = await Promise.all(Array.from({ length: 4 }, async (_, index) => {
      const invocation = await sandbox.prepare({
        toolCallId: `cold-adapter-${index}`,
        toolInput: { command: `echo ${index}` },
        command: `echo ${index}`,
        executable: process.execPath,
        args: ['--version'],
        cwd: root,
        env: process.env,
        fallbackToNormalExecution: false,
        deadlineAt: operationDeadlineUnixMs,
      });
      if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
      return invocation;
    }));

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    const brokerRequest = capturedWindowsNetworkBrokerRequests[0] as {
      readonly srtWinPath: string;
      readonly srtWinSha256: string;
      readonly controllerExecutable: string;
      readonly controllerSha256: string;
      readonly controllerProtocol: number;
      readonly config: { readonly filesystem: { readonly allowRead: readonly string[] } };
    };
    expect(brokerRequest.controllerExecutable).toMatch(/kodax-windows-sandbox\.exe$/i);
    expect(brokerRequest.srtWinSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(brokerRequest.controllerSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(brokerRequest.controllerProtocol).toBe(10);
    expect(brokerRequest.config.filesystem.allowRead).not.toContain(
      path.dirname(brokerRequest.srtWinPath),
    );
    const requestFiles = prepared.map((invocation) => invocation.args.at(-1));
    expect(new Set(requestFiles).size).toBe(4);
    const operationDeadlines = requestFiles.map((requestFile) => {
      if (requestFile === undefined) throw new Error('expected a native request file');
      return (JSON.parse(readFileSync(requestFile, 'utf8')) as {
        readonly operationDeadlineUnixMs: number;
      }).operationDeadlineUnixMs;
    });
    expect(operationDeadlines).toEqual(Array.from({ length: 4 }, () => operationDeadlineUnixMs));

    await Promise.all(prepared.map((invocation) => invocation.cleanup()));
    const syncSpawnsBeforeReuse = capturedSyncSpawns.length;
    const reused = await sandbox.prepare({
      toolCallId: 'cold-adapter-reused',
      toolInput: { command: 'echo reused' },
      command: 'echo reused',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (reused === undefined) throw new Error('expected a reused Windows v2 invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    expect(capturedSyncSpawns).toHaveLength(syncSpawnsBeforeReuse);
    await reused.cleanup();
  });

  it('does not remove obsolete persistent read guards on cold shell admission', async () => {
    await resetSandboxRuntimeForTest();
    windowsSandboxMock.guardReady = false;
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-cold-guards-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const input = {
      toolCallId: 'cold-guard-admission',
      toolInput: { command: 'echo guarded' },
      command: 'echo guarded',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    } as const;
    const prepared = await sandbox.prepare(input);
    if (prepared === undefined) throw new Error('expected guarded Windows v2 invocation');
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read'
    )).map(({ args }) => args[1])).toEqual([]);
    await prepared.cleanup({ execution: 'not_started' });
  });

  it('does not install obsolete read guards before the public SDK doctor gate', async () => {
    await resetSandboxRuntimeForTest();
    windowsSandboxMock.guardReady = false;
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-sdk-cold-guards-'));
    tempRoots.push(root);
    const legacyTicketDirectory = path.join(
      path.resolve(process.env.ProgramData!),
      'KodaX',
      'sandbox-runtime',
      'acl-poison',
    );
    await mkdir(legacyTicketDirectory, { recursive: true });
    await writeFile(path.join(legacyTicketDirectory, 'legacy.json'), '{}', 'utf8');

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [root], allowWrite: [] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({ status: 'completed', sandboxed: true });
    expect(capturedSyncSpawns.some(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'install'
    ))).toBe(false);
  });

  it('fails closed on unsupported Windows denyRead before doctor or target launch', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-deny-read-unsupported-'));
    tempRoots.push(root);
    const syncSpawnCount = capturedSyncSpawns.length;
    const targetSpawnCount = capturedSpawnArgv.length;

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [root], allowWrite: [], denyRead: [root] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({
      status: 'unavailable',
      sandboxed: false,
      reason: 'unsupported_policy',
      diagnostic: expect.stringContaining('denyRead is unsupported'),
      doctor: { ready: false, setupRequired: false },
    });
    expect(capturedSyncSpawns).toHaveLength(syncSpawnCount);
    expect(capturedSpawnArgv).toHaveLength(targetSpawnCount);
  });

  it('does not hide a blocking doctor failure behind repairable guard diagnostics', async () => {
    await resetSandboxRuntimeForTest();
    windowsSandboxMock.guardReady = false;
    windowsSandboxMock.wfpOutcome = 'access_denied';
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-sdk-blocked-guards-'));
    tempRoots.push(root);

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [root], allowWrite: [] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({
      status: 'unavailable',
      sandboxed: false,
      reason: 'doctor_not_ready',
    });
    expect(capturedSyncSpawns.some(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'install'
    ))).toBe(false);
  });

  it('canonicalizes Windows runtime read scopes before native ACL validation', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-runtime-scope-'));
    tempRoots.push(root);
    const target = path.join(root, 'runtime-target');
    const linked = path.join(root, 'runtime-link');
    await mkdir(target);
    await symlink(target, linked, 'junction');
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const invocation = await sandbox.prepare({
      toolCallId: 'canonical-runtime-scope',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: { ...process.env, PATH: linked },
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowRead: readonly string[];
      readonly allowWrite: readonly string[];
    };
    const canonicalTarget = await realpath(target);
    const canonicalTemp = await realpath(os.tmpdir());
    const canonicalPrivateTempRoot = path.join(canonicalTemp, 'kodax-sandbox');
    expect(request.allowRead.map((entry) => entry.toLowerCase())).not.toContain(
      canonicalTarget.toLowerCase(),
    );
    expect(request.allowWrite.map((entry) => entry.toLowerCase())).not.toContain(
      canonicalTemp.toLowerCase(),
    );
    expect(request.allowWrite.some((entry) => (
      isPathInside(canonicalPrivateTempRoot, entry)
    ))).toBe(true);
    expect(request.allowRead.map((entry) => entry.toLowerCase())).not.toContain(
      linked.toLowerCase(),
    );
    await invocation.cleanup();
  });

  it('allows reads but denies writes for workspace-local Runtime state', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-runtime-state-deny-'));
    tempRoots.push(root);
    const runtimeState = path.join(root, '.kodax', 'runtime');
    await mkdir(runtimeState, { recursive: true });
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const invocation = await sandbox.prepare({
      toolCallId: 'workspace-runtime-state-deny',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly denyRead: readonly string[];
      readonly denyWrite: readonly string[];
    };
    const canonicalRuntimeState = await realpath(runtimeState);
    expect(request.denyRead.map((entry) => entry.toLowerCase())).not.toContain(
      canonicalRuntimeState.toLowerCase(),
    );
    expect(request.denyWrite.map((entry) => entry.toLowerCase())).toContain(
      canonicalRuntimeState.toLowerCase(),
    );
    await invocation.cleanup();
  });

  it.each(['broad', 'scoped', 'legacy'])('keeps Memory readable while masking writes under a %s workspace grant', async (grant) => {
    await resetSandboxRuntimeForTest();
    const longRoot = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-memory-write-mask-'));
    tempRoots.push(longRoot);
    const alias = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${longRoot}") do @echo %~sI`],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
    expect(alias.status).toBe(0);
    const root = alias.stdout.trim();
    expect(realpathSync.native(root)).toBe(realpathSync.native(longRoot));
    const home = path.join(root, '.kodax');
    const scoped = path.join(home, 'memory-scopes');
    const legacy = path.join(home, 'projects', 'fixture-project', 'memory');
    await mkdir(scoped, { recursive: true }); await mkdir(legacy, { recursive: true });
    const workspace = grant === 'broad' ? root : path.join(grant === 'scoped' ? scoped : legacy, 'child');
    await mkdir(workspace, { recursive: true });
    vi.stubEnv('KODAX_HOME', home);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: workspace, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({ toolCallId: 'memory-write-mask', toolInput: { command: 'node --version' },
      command: 'node --version', executable: process.execPath, args: ['--version'], cwd: workspace, env: process.env, fallbackToNormalExecution: false });
    if (!invocation) throw new Error('expected Windows v2 invocation');
    const request = JSON.parse(readFileSync(invocation.args.at(-1)!, 'utf8')) as { denyRead: string[]; denyWrite: string[] };
    for (const directory of grant === 'broad' ? [scoped, legacy] : [grant === 'scoped' ? scoped : legacy]) {
      const canonical = (await realpath(directory)).toLowerCase();
      expect(request.denyWrite.map(value => value.toLowerCase())).toContain(canonical);
      expect(request.denyRead.map(value => value.toLowerCase())).not.toContain(canonical);
    }
    expect(request.denyWrite.map(value => value.toLowerCase())).not.toContain(path.join(home, 'projects').toLowerCase());
    await invocation.cleanup();
  });

  it('masks shell writes to Host-loaded extensions and integrations under a broad grant', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-host-loaded-write-mask-'));
    tempRoots.push(root);
    const home = path.join(root, '.kodax');
    await mkdir(path.join(home, 'extensions'), { recursive: true });
    vi.stubEnv('KODAX_HOME', home);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({ toolCallId: 'host-loaded-write-mask', toolInput: { command: 'node --version' },
      command: 'node --version', executable: process.execPath, args: ['--version'], cwd: root, env: process.env, fallbackToNormalExecution: false });
    if (!invocation) throw new Error('expected Windows v2 invocation');
    const request = JSON.parse(readFileSync(invocation.args.at(-1)!, 'utf8')) as { denyRead: string[]; denyWrite: string[] };
    for (const directory of ['extensions', 'integrations']) {
      const canonical = (await realpath(path.join(home, directory))).toLowerCase();
      expect(request.denyWrite.map(value => value.toLowerCase())).toContain(canonical);
      expect(request.denyRead.map(value => value.toLowerCase())).not.toContain(canonical);
    }
    await invocation.cleanup();
  });

  it('masks shell writes to internal state of an inline Runtime agent home inside the workspace', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-runtime-home-write-mask-'));
    tempRoots.push(root);
    const runtimeHome = path.join(root, '.kodax');
    const release = registerRuntimeAgentHome(runtimeHome);
    try {
      const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
      const invocation = await sandbox.prepare({ toolCallId: 'runtime-home-write-mask', toolInput: { command: 'node --version' },
        command: 'node --version', executable: process.execPath, args: ['--version'], cwd: root, env: process.env, fallbackToNormalExecution: false });
      if (!invocation) throw new Error('expected Windows v2 invocation');
      const request = JSON.parse(readFileSync(invocation.args.at(-1)!, 'utf8')) as { denyWrite: string[] };
      for (const directory of ['extensions', 'integrations', 'runtime']) {
        const canonical = (await realpath(path.join(runtimeHome, directory))).toLowerCase();
        expect(request.denyWrite.map(value => value.toLowerCase())).toContain(canonical);
      }
      await invocation.cleanup();
    } finally {
      release();
    }
  });

  it('allows broad home reads and isolates host temporary writes per command', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-broad-host-access-'));
    tempRoots.push(root);
    const home = path.join(root, 'host-home');
    const agentHome = path.resolve(process.env.KODAX_HOME!);
    const globalGitConfig = path.join(home, '.gitconfig');
    await mkdir(home, { recursive: true });
    await writeFile(globalGitConfig, '[user]\n\tname = Test\n', 'utf8');
    vi.stubEnv('USERPROFILE', home);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const invocation = await sandbox.prepare({
      toolCallId: 'broad-home-and-temp-access',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowRead: readonly string[];
      readonly allowWrite: readonly string[];
      readonly denyRead: readonly string[];
      readonly denyWrite: readonly string[];
    };
    const normalize = (entries: readonly string[]) => entries.map((entry) => (
      path.resolve(entry).toLowerCase()
    ));
    expect(normalize(request.allowRead)).toContain(path.resolve(globalGitConfig).toLowerCase());
    expect(normalize(request.allowRead)).not.toContain(path.resolve(home).toLowerCase());
    expect(normalize(request.allowRead)).toContain(agentHome.toLowerCase());
    expect(normalize(request.denyRead)).not.toContain(path.resolve(globalGitConfig).toLowerCase());
    expect(normalize(request.denyRead)).not.toContain(agentHome.toLowerCase());
    expect(normalize(request.allowWrite)).not.toContain(path.resolve(os.tmpdir()).toLowerCase());
    expect(normalize(request.allowWrite)).toContain(path.resolve(root).toLowerCase());
    const privateTemp = request.allowWrite.find((entry) => (
      isPathInside(path.join(realpathSync.native(os.tmpdir()), 'kodax-sandbox'), entry)
    ));
    expect(privateTemp).toBeDefined();
    expect(statSync(privateTemp!).isDirectory()).toBe(true);
    const privateTempParent = path.dirname(privateTemp!);
    expect(normalize(request.denyWrite)).not.toContain(
      path.resolve(root, '.kodax', 'exec-policy.jsonc').toLowerCase(),
    );
    await invocation.cleanup();
    expect(() => statSync(privateTemp!)).toThrow();
    expect(statSync(privateTempParent).isDirectory()).toBe(true);
  });

  it('enforces readOnlyRoots via bounded denyWrite and grants allowRead for external read-only roots without denyRead', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-ro-roots-'));
    tempRoots.push(root);
    const hostHome = path.join(root, 'host-home');
    const agentHome = path.join(root, 'agent-home');
    const workspace = path.join(root, 'workspace');
    const workspaceWiki = path.join(workspace, '.agent', 'wiki');
    const writableWiki = path.join(agentHome, 'wikis', 'demo');
    const writableRaw = path.join(writableWiki, 'raw');
    const externalRef = path.join(root, 'external-ref');
    const missingReadOnly = path.join(workspace, '.agent', 'gone');
    await mkdir(hostHome, { recursive: true });
    await mkdir(workspaceWiki, { recursive: true });
    await mkdir(writableRaw, { recursive: true });
    await mkdir(externalRef, { recursive: true });
    vi.stubEnv('USERPROFILE', hostHome);
    vi.stubEnv('KODAX_HOME', agentHome);

    const sandbox = createAsrtShellSandbox({
      workspaceRoot: workspace,
      additionalWorkspaceRoots: () => [writableWiki],
      readOnlyRoots: () => [workspaceWiki, writableRaw, externalRef, missingReadOnly, workspaceWiki],
      shouldSandbox: () => true,
    });
    const invocation = await sandbox.prepare({
      toolCallId: 'windows-ro-roots',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowRead: readonly string[];
      readonly allowWrite: readonly string[];
      readonly denyRead: readonly string[];
      readonly denyWrite: readonly string[];
    };
    const normalize = (entries: readonly string[]) => entries.map((entry) => (
      path.resolve(entry).toLowerCase()
    ));
    const canonicalWorkspaceWiki = (await realpath(workspaceWiki)).toLowerCase();
    const canonicalWritableWiki = (await realpath(writableWiki)).toLowerCase();
    const canonicalWritableRaw = (await realpath(writableRaw)).toLowerCase();
    const canonicalExternalRef = (await realpath(externalRef)).toLowerCase();
    const canonicalMissing = path.resolve(missingReadOnly).toLowerCase();

    // Workspace and writableRoot read-only holes are enforced via denyWrite
    expect(normalize(request.denyWrite)).toContain(canonicalWorkspaceWiki);
    expect(normalize(request.denyWrite)).toContain(canonicalWritableRaw);
    expect(normalize(request.denyWrite).filter((entry) => entry === canonicalWorkspaceWiki)).toHaveLength(1);
    // External readOnlyRoot does not overlap allowWrite, so boundedWindowsWorkspaceDenies omits it from denyWrite
    expect(normalize(request.denyWrite)).not.toContain(canonicalExternalRef);
    expect(normalize(request.denyWrite)).not.toContain(canonicalMissing);
    // External readOnlyRoot is readable via allowRead, never writable via allowWrite
    expect(normalize(request.allowRead)).toContain(canonicalExternalRef);
    expect(normalize(request.allowRead)).not.toContain(canonicalMissing);
    expect(normalize(request.allowWrite)).toContain(canonicalWritableWiki);
    expect(normalize(request.allowWrite)).not.toContain(canonicalExternalRef);
    expect(normalize(request.allowWrite)).not.toContain(canonicalWorkspaceWiki);
    expect(normalize(request.allowWrite)).not.toContain(canonicalWritableRaw);
    // denyRead is never populated on Windows
    expect(request.denyRead).toEqual([]);
    await invocation.cleanup();

    // Static array readOnlyRoots works identically to the callback form
    const staticSandbox = createAsrtShellSandbox({
      workspaceRoot: workspace,
      readOnlyRoots: [workspaceWiki, externalRef],
      shouldSandbox: () => true,
    });
    const staticInvocation = await staticSandbox.prepare({
      toolCallId: 'windows-ro-roots-static',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (staticInvocation === undefined) throw new Error('expected a Windows v2 invocation');
    const staticRequestFile = staticInvocation.args.at(-1);
    if (staticRequestFile === undefined) throw new Error('expected a native request file');
    const staticRequest = JSON.parse(readFileSync(staticRequestFile, 'utf8')) as {
      readonly allowRead: readonly string[];
      readonly denyWrite: readonly string[];
    };
    expect(normalize(staticRequest.denyWrite)).toContain(canonicalWorkspaceWiki);
    expect(normalize(staticRequest.allowRead)).toContain(canonicalExternalRef);
    await staticInvocation.cleanup();
  });

  it('keeps setup-owned profile roots fixed to the published setup generation', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-setup-root-snapshot-'));
    tempRoots.push(root);
    const home = path.join(root, 'host-home');
    const installedAtSetup = path.join(home, 'installed-at-setup');
    const createdAfterSetup = path.join(home, 'created-after-setup');
    const workspace = path.join(root, 'workspace');
    await mkdir(installedAtSetup, { recursive: true });
    await mkdir(workspace);
    vi.stubEnv('USERPROFILE', home);
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 11,
      protocol: 10,
      generationNonce: '00000000-0000-4000-8000-000000000001',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      setupReadRoots: [installedAtSetup],
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    await mkdir(createdAfterSetup);

    const sandbox = createAsrtShellSandbox({ workspaceRoot: workspace, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({
      toolCallId: 'setup-root-snapshot',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowRead: readonly string[];
      readonly preinstalledReadRoots: readonly string[];
    };
    const normalize = (entries: readonly string[]) => entries.map((entry) => (
      path.resolve(entry).toLowerCase()
    ));
    expect(normalize(request.allowRead)).toContain(path.resolve(createdAfterSetup).toLowerCase());
    expect(normalize(request.preinstalledReadRoots)).toContain(
      path.resolve(installedAtSetup).toLowerCase(),
    );
    expect(normalize(request.preinstalledReadRoots)).not.toContain(
      path.resolve(createdAfterSetup).toLowerCase(),
    );
    await invocation.cleanup({ execution: 'not_started' });
  });

  it('keeps a proven sandbox outcome when private Temp deletion is blocked', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-temp-cleanup-'));
    tempRoots.push(root);
    const tempRoot = await createTestDirectory(path.join(os.tmpdir(), 'kt-'));
    tempRoots.push(tempRoot);
    const shortTemp = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${tempRoot}") do @echo %~sI`],
      { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true });
    expect(shortTemp.status).toBe(0);
    expect(realpathSync.native(shortTemp.stdout.trim())).toBe(tempRoot);
    vi.stubEnv('TEMP', shortTemp.stdout.trim());
    vi.stubEnv('TMP', shortTemp.stdout.trim());
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({
      toolCallId: 'temp-cleanup-after-proof',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowWrite: readonly string[];
    };
    const privateTemp = request.allowWrite.find((entry) => (
      isPathInside(path.join(realpathSync.native(os.tmpdir()), 'kodax-sandbox'), entry)
    ));
    expect(privateTemp).toBeDefined();
    fileSystemMock.rmFailurePath = privateTemp;
    try {
      await expect(invocation.cleanup({ execution: 'not_started' })).resolves.toBeDefined();
      expect(capturedDiagnostics).toContainEqual(expect.objectContaining({
        source: 'sandbox:windows-v2',
        level: 'warn',
        message: 'Private Windows shell Temp cleanup was deferred after lifecycle proof.',
      }));
    } finally {
      fileSystemMock.rmFailurePath = undefined;
      await rm(privateTemp!, { recursive: true, force: true });
    }
  });

  it('removes a private command Temp when policy construction fails', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-temp-policy-failure-'));
    tempRoots.push(root);
    const invalidAgentHome = path.join(root, 'agent-home-file');
    await writeFile(invalidAgentHome, 'not a directory', 'utf8');
    vi.stubEnv('KODAX_HOME', invalidAgentHome);
    const privateTempRoot = path.join(
      os.tmpdir(),
      'kodax-sandbox',
      createHash('sha256').update('windows-v2-command').digest('hex').slice(0, 16),
    );
    const before = (await readDirectoryIfPresent(privateTempRoot))
      .filter((entry) => entry.startsWith(`${process.pid}-`))
      .sort();
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });

    await expect(sandbox.prepare({
      toolCallId: 'temp-policy-failure',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
    })).rejects.toThrow();

    const after = (await readDirectoryIfPresent(privateTempRoot))
      .filter((entry) => entry.startsWith(`${process.pid}-`))
      .sort();
    expect(after).toEqual(before);
  });

  it('does not widen an Agent Home under system Temp into the private command Temp policy', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-agent-home-materialize-'));
    tempRoots.push(root);
    const agentHome = path.join(root, '.kodax');
    const workspace = path.join(root, 'workspace');
    await mkdir(workspace, { recursive: true });
    vi.stubEnv('KODAX_HOME', agentHome);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: workspace,
      shouldSandbox: () => true,
    });

    const invocation = await sandbox.prepare({
      toolCallId: 'materialize-agent-home',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: workspace,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly allowWrite: readonly string[];
    };
    expect(request.allowWrite.some((entry) => (
      path.resolve(entry).toLowerCase() === path.resolve(agentHome).toLowerCase()
        || isPathInside(entry, agentHome)
    ))).toBe(false);
    expect(request.allowWrite.some((entry) => (
      isPathInside(path.join(realpathSync.native(os.tmpdir()), 'kodax-sandbox'), entry)
    ))).toBe(true);
    await invocation.cleanup();
  });

  it('keeps an initialized auth.json file intact when the workspace contains its config root', async () => {
    await resetSandboxRuntimeForTest();
    const agentHome = path.resolve(process.env.KODAX_HOME!), root = path.dirname(agentHome), file = path.join(agentHome, 'auth.json');
    const bytes = '{"version":2,"apiKeys":{},"oauth":{}}'; await writeFile(file, bytes);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({ toolCallId: 'credential-file-root', toolInput: { command: 'node --version' },
      command: 'node --version', executable: process.execPath, args: ['--version'], cwd: root, env: process.env, fallbackToNormalExecution: false });
    expect(invocation).toBeDefined(); expect(await readFile(file, 'utf8')).toBe(bytes);
    // A deny-write root gets the sandbox group's grant, which also reads; the file's own DACL keeps it out.
    const requestFile = invocation?.args.at(-1); if (requestFile === undefined) throw new Error('expected a native request file');
    const denied = (JSON.parse(readFileSync(requestFile, 'utf8')) as { readonly denyWrite: readonly string[] }).denyWrite.map((entry) => path.resolve(entry).toLowerCase());
    expect(denied.filter((entry) => entry.startsWith(file.toLowerCase()))).toEqual([]);
    await invocation?.cleanup();
  });
  it('protects an explicitly snapshotted workspace Exec Policy from sandbox writes', async () => {
    await resetSandboxRuntimeForTest();
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-exec-policy-deny-'));
    tempRoots.push(root);
    const execPolicy = path.join(root, '.kodax', 'exec-policy.jsonc');
    await mkdir(path.dirname(execPolicy), { recursive: true });
    await writeFile(execPolicy, '{ "rules": [] }', 'utf8');
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      trustedProjectExecPolicyPath: execPolicy,
      shouldSandbox: () => true,
    });
    const invocation = await sandbox.prepare({
      toolCallId: 'trusted-exec-policy-deny',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly denyWrite: readonly string[];
    };
    expect(request.denyWrite.map((entry) => path.resolve(entry).toLowerCase())).toContain(
      path.resolve(execPolicy).toLowerCase(),
    );
    await invocation.cleanup();

    const standaloneSandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const standaloneInvocation = await standaloneSandbox.prepare({
      toolCallId: 'standalone-trusted-exec-policy-deny',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      trustedProjectExecPolicyPath: execPolicy,
    });
    if (standaloneInvocation === undefined) {
      throw new Error('expected a standalone Windows v2 invocation');
    }
    const standaloneRequestFile = standaloneInvocation.args.at(-1);
    if (standaloneRequestFile === undefined) {
      throw new Error('expected a standalone native request file');
    }
    const standaloneRequest = JSON.parse(readFileSync(standaloneRequestFile, 'utf8')) as {
      readonly denyWrite: readonly string[];
    };
    expect(standaloneRequest.denyWrite.map((entry) => path.resolve(entry).toLowerCase())).toContain(
      path.resolve(execPolicy).toLowerCase(),
    );
    await standaloneInvocation.cleanup();

    await rm(execPolicy, { force: true });
    await expect(sandbox.prepare({
      toolCallId: 'removed-trusted-exec-policy-deny',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    })).rejects.toThrow(/trusted project Exec Policy snapshot disappeared/i);
  });

  it('never reconciles machine-wide legacy ACLs during shell admission', async () => {
    await resetSandboxRuntimeForTest();
    await writeFile(
      path.join(
        path.resolve(process.env.ProgramData!),
        'KodaX',
        'sandbox-runtime',
        'read-policy-v2.json',
      ),
      JSON.stringify({
        version: 2,
        sandboxGroupSid: windowsSandboxMock.user.groupSid,
      }),
      'utf8',
    );
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-legacy-acl-reconcile-'));
    tempRoots.push(root);
    const home = path.join(root, 'host-home');
    const agentHome = path.join(home, '.kodax');
    const globalGitConfig = path.join(home, '.gitconfig');
    const agentConfig = path.join(agentHome, 'config.json');
    const agentRuntime = path.join(agentHome, 'runtime');
    await mkdir(home, { recursive: true });
    await mkdir(agentRuntime, { recursive: true });
    await writeFile(globalGitConfig, '[user]\n\tname = Test\n', 'utf8');
    await writeFile(agentConfig, '{}', 'utf8');
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('KODAX_HOME', agentHome);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = async (toolCallId: string) => {
      const invocation = await sandbox.prepare({
        toolCallId,
        toolInput: { command: 'node --version' },
        command: 'node --version',
        executable: process.execPath,
        args: ['--version'],
        cwd: root,
        env: process.env,
        fallbackToNormalExecution: false,
      });
      if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
      await invocation.cleanup({ execution: 'not_started' });
    };

    await prepare('legacy-acl-reconcile-first');
    await prepare('legacy-acl-reconcile-second');

    const removals = capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ));
    expect(removals).toEqual([]);
  });

  it('keeps the native operation deadline independent from static preparation', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-startup-deadline-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const preparedAt = Date.now();
    const invocation = await sandbox.prepare({
      toolCallId: 'startup-deadline',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      deadlineAt: preparedAt + 180_000,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly operationDeadlineUnixMs: number;
    };

    expect(request.operationDeadlineUnixMs).toBe(preparedAt + 180_000);
    await invocation.cleanup({ execution: 'not_started' });
  });

  it('reports pre-start unavailability when termination proves target Resume never occurred', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-pre-start-observation-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const deadlineAt = Date.now() + 180_000;
    const invocation = await sandbox.prepare({
      toolCallId: 'pre-start-observation',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: { SystemRoot: process.env.SystemRoot, CI_FIXTURE_PADDING: 'x'.repeat(18 * 1024) },
      deadlineAt,
      fallbackToNormalExecution: false,
    });
    if (invocation?.processControl === undefined) {
      throw new Error('expected Windows v2 process control');
    }
    stubbornBroker.mode = 'silent';
    const child = spawn(invocation.executable, [...invocation.args], {
      cwd: root,
      env: invocation.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // A selected controller reads the bootstrap even when it never attests
    // Resume. CI's larger environment must not deadlock the mock stdin pipe.
    await invocation.processControl.closeInput?.(child, undefined, Date.now() + 1_000);
    vi.useFakeTimers();
    try {
      const attestation = expect(
        invocation.processControl.attestStart?.(child, undefined, deadlineAt),
      ).rejects.toThrow(/attestation timed out/i);
      await vi.advanceTimersByTimeAsync(16_000);
      await attestation;
    } finally {
      vi.useRealTimers();
    }
    await invocation.processControl.terminate(child);

    await expect(invocation.cleanup({ execution: 'started_or_unknown' })).resolves.toMatchObject({
      state: 'pre_start_unavailable',
    });
  }, 10_000);

  it('partitions shared network brokers by exact network authority', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-partition-'));
    tempRoots.push(root);
    const base = {
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [] as string[], allowWrite: [] as string[] },
    };

    await expect(Promise.all([
      runKodaXSandboxed({ ...base, network: { mode: 'deny' } }),
      runKodaXSandboxed({ ...base, network: { mode: 'allow' } }),
    ])).resolves.toEqual([
      expect.objectContaining({ status: 'completed', sandboxed: true }),
      expect.objectContaining({ status: 'completed', sandboxed: true }),
    ]);

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    expect(capturedWindowsNetworkBrokerRequests.map((request) => (
      Reflect.get(request, 'allowAllNetwork')
    )).sort()).toEqual([false, true]);
  });

  it('re-references an idle shared network broker for its next command lease', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-ref-'));
    tempRoots.push(root);
    const request = {
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [] as string[], allowWrite: [] as string[] },
      network: { mode: 'deny' as const },
    };

    await expect(runKodaXSandboxed(request)).resolves.toMatchObject({
      status: 'completed', sandboxed: true,
    });
    expect(standaloneBrokerDetachMock.childUnrefCalls).toBeGreaterThan(0);
    expect(standaloneBrokerDetachMock.controlUnrefCalls).toBeGreaterThan(0);

    await expect(runKodaXSandboxed(request)).resolves.toMatchObject({
      status: 'completed', sandboxed: true,
    });
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    expect(standaloneBrokerDetachMock.childRefCalls).toBeGreaterThan(0);
    expect(standaloneBrokerDetachMock.controlRefCalls).toBeGreaterThan(0);
  });

  it.runIf(process.platform === 'win32')(
    'keeps trusted PowerShell artifact verification out of warm SDK command admission',
    async () => {
      const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-artifact-revalidation-'));
      tempRoots.push(root);
      const request = {
        command: process.execPath,
        args: ['--version'],
        cwd: root,
        filesystem: { allowRead: [] as string[], allowWrite: [] as string[] },
        network: { mode: 'deny' as const },
      };

      await expect(runKodaXSandboxed(request)).resolves.toMatchObject({
        status: 'completed', sandboxed: true,
      });
      vi.stubEnv('SystemRoot', path.join(root, 'missing-system-root'));

      await expect(runKodaXSandboxed(request)).resolves.toMatchObject({
        status: 'completed', sandboxed: true,
      });
    },
  );

  it('does not let one short caller deadline poison a shared broker startup', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-deadline-'));
    tempRoots.push(root);
    windowsNetworkBrokerMock.readinessDelayMs = 1_500;
    const base = {
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [] as string[], allowWrite: [] as string[] },
      network: { mode: 'deny' as const },
    };

    const shortStartedAt = performance.now();
    await expect(runKodaXSandboxed({ ...base, timeoutMs: 1_000 }))
      .rejects.toThrow(/preparation|timeout/i);
    expect(performance.now() - shortStartedAt).toBeLessThan(2_500);

    const patient = runKodaXSandboxed({ ...base, timeoutMs: 4_000 });
    await expect(patient).resolves.toMatchObject({ status: 'completed', sandboxed: true });
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
  });

  it('replaces a shared broker after terminal proof fails without interrupting active leases', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-terminal-isolation-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const holder = await prepare('terminal-holder');
    const failed = await prepare('terminal-failure');
    if (holder === undefined || failed === undefined) throw new Error('expected Windows v2 invocations');
    const failedRequestFile = failed.args.at(-1);
    if (failedRequestFile === undefined) throw new Error('expected a native request file');
    const failedRequest = JSON.parse(readFileSync(failedRequestFile, 'utf8')) as {
      readonly allowWrite: readonly string[];
      readonly terminalRecordPath: string;
    };
    const failedPrivateTemp = failedRequest.allowWrite.find((entry) => (
      isPathInside(path.join(realpathSync.native(os.tmpdir()), 'kodax-sandbox'), entry)
    ));
    if (failedPrivateTemp === undefined) throw new Error('expected a private command Temp');
    tempRoots.push(failedPrivateTemp);
    await writeFile(failedRequest.terminalRecordPath, '{}', 'utf8');

    await expect(failed.cleanup({ execution: 'started_or_unknown' })).rejects.toThrow(/terminal|cleanup/i);
    expect(statSync(failedPrivateTemp).isDirectory()).toBe(true);
    const third = await Promise.race([
      prepare('terminal-third'),
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('third command waited for an unrelated holder')),
        5_000,
      )),
    ]);
    if (third === undefined) throw new Error('expected the third Windows v2 invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    await Promise.all([
      holder.cleanup({ execution: 'not_started' }),
      third.cleanup({ execution: 'not_started' }),
    ]);
  });

  it.runIf(process.platform === 'win32')(
    'extends pre-start termination when a durable Resume record appears',
    async () => {
      const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-resume-termination-'));
      tempRoots.push(root);
      stubbornBroker.mode = 'silent';
      const running = runKodaXSandboxed({
        command: process.execPath,
        args: ['--version'],
        cwd: root,
        filesystem: { allowRead: [], allowWrite: [] },
        network: { mode: 'deny' },
        timeoutMs: 4_000,
      });
      void running.catch(() => undefined);
      await vi.waitUntil(
        () => capturedBrokerRequests.some((candidate) => (
          typeof candidate.terminalRecordPath === 'string'
        )),
        { timeout: 8_000, interval: 20 },
      );
      const request = capturedBrokerRequests.find((candidate) => (
        typeof candidate.terminalRecordPath === 'string'
      )) as {
        readonly terminalRecordPath: string;
        readonly terminalNonce: string;
      };
      const recordIdentity = path.basename(request.terminalRecordPath)
        .slice('windows-terminal-'.length);
      const resumeRecordPath = path.join(
        path.dirname(request.terminalRecordPath),
        `windows-resume-${recordIdentity}`,
      );
      await writeFile(resumeRecordPath, JSON.stringify({
        protocol: 10,
        nonce: request.terminalNonce,
        targetPid: process.pid,
        jobContained: true,
      }), 'utf8');
      const host = windowsEffectJobMock.latestChild;
      if (host === undefined) throw new Error('expected a native sandbox host');
      host.stdio[0].once('finish', () => {
        setTimeout(() => {
          writeFileSync(request.terminalRecordPath, JSON.stringify({
            protocol: 10,
            nonce: request.terminalNonce,
            jobDrained: true,
            targetExitCode: 1,
            terminationRequested: true,
            brokerRetirementRecommended: false,
            denyReadCleanupDeferred: false,
          }));
          Reflect.set(host, 'exitCode', 1);
          host.stdout.end();
          host.stderr.end();
          host.stdio[3].end();
          host.emit('exit', 1, null);
          host.emit('close', 1, null);
        }, 1_500);
      });

      await expect(running).rejects.toThrow(/attestation timed out|timeout/i);
      expect(capturedProcessTreeKillOptions).toEqual([]);
    },
    15_000,
  );

  it('retires an unreferenced broker after trusted terminal proof reports controller loss', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-terminal-retire-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const failed = await prepare('terminal-retire-failure');
    if (failed === undefined) throw new Error('expected a Windows v2 invocation');
    const failedRequestFile = failed.args.at(-1);
    if (failedRequestFile === undefined) throw new Error('expected a native request file');
    const failedRequest = JSON.parse(readFileSync(failedRequestFile, 'utf8')) as {
      readonly terminalRecordPath: string;
      readonly terminalNonce: string;
    };
    await writeFile(failedRequest.terminalRecordPath, JSON.stringify({
      protocol: 10,
      nonce: failedRequest.terminalNonce,
      jobDrained: true,
      targetExitCode: 1,
      terminationRequested: true,
      brokerRetirementRecommended: true,
      denyReadCleanupDeferred: false,
    }), 'utf8');

    await failed.cleanup({ execution: 'started_or_unknown' });
    const replacement = await Promise.race([
      prepare('terminal-retire-replacement'),
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('replacement reused a broker with a lost controller')),
        5_000,
      )),
    ]);
    if (replacement === undefined) throw new Error('expected a replacement Windows v2 invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    expect(capturedWindowsNetworkBrokerStops.count).toBeGreaterThanOrEqual(1);
    await replacement.cleanup({ execution: 'not_started' });
  });

  it('replaces a failed shared broker without waiting for an unrelated active lease', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-broker-rolling-replace-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const holder = await prepare('rolling-replace-holder');
    if (holder?.processControl === undefined) {
      throw new Error('expected a Windows v2 holder invocation');
    }
    const holderRequestFile = holder.args.at(-1);
    if (holderRequestFile === undefined) throw new Error('expected a holder request file');
    const holderRequest = JSON.parse(readFileSync(holderRequestFile, 'utf8')) as {
      readonly terminalRecordPath: string;
      readonly terminalNonce: string;
    };
    const holderRecordIdentity = path.basename(holderRequest.terminalRecordPath)
      .slice('windows-terminal-'.length);

    stubbornBroker.mode = 'silent';
    const holderChild = spawn(holder.executable, [...holder.args], {
      cwd: root,
      env: holder.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const holderDeadlineAt = Date.now() + 5_000;
    await holder.processControl.closeInput?.(holderChild, undefined, holderDeadlineAt);
    await writeFile(path.join(
      path.dirname(holderRequest.terminalRecordPath),
      `windows-started-${holderRecordIdentity}`,
    ), JSON.stringify({
      protocol: 10,
      nonce: holderRequest.terminalNonce,
      targetPid: process.pid,
      jobContained: true,
    }), 'utf8');
    await expect(
      holder.processControl.attestStart?.(holderChild, undefined, holderDeadlineAt),
    ).resolves.toEqual({ state: 'started' });
    const failed = await prepare('rolling-replace-failure');
    if (failed?.processControl === undefined) throw new Error('expected failed process control');
    const failedChild = spawn(failed.executable, [...failed.args], {
      cwd: root,
      env: failed.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const failedDeadlineAt = Date.now() + 120_000;
    await failed.processControl.closeInput?.(failedChild, undefined, failedDeadlineAt);
    vi.useFakeTimers();
    try {
      const failure = expect(
        failed.processControl.attestStart?.(failedChild, undefined, failedDeadlineAt),
      ).rejects.toThrow(/attestation timed out/i);
      await vi.advanceTimersByTimeAsync(16_000);
      await failure;
    } finally {
      vi.useRealTimers();
    }
    Reflect.set(failedChild, 'exitCode', 1);
    failedChild.stdout?.destroy();
    failedChild.stderr?.destroy();
    failedChild.emit('exit', 1, null);
    failedChild.emit('close', 1, null);
    await failed.processControl.terminate(failedChild);
    await failed.cleanup({ execution: 'started_or_unknown' });
    stubbornBroker.mode = 'none';

    const replacement = await Promise.race([
      prepare('rolling-replace-next'),
      new Promise<never>((_resolve, reject) => setTimeout(
        () => reject(new Error('replacement waited for the unrelated holder')),
        5_000,
      )),
    ]);
    if (replacement === undefined) throw new Error('expected a replacement Windows v2 invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    await writeFile(holderRequest.terminalRecordPath, JSON.stringify({
      protocol: 10,
      nonce: holderRequest.terminalNonce,
      jobDrained: true,
      targetExitCode: 0,
      terminationRequested: false,
      brokerRetirementRecommended: false,
      denyReadCleanupDeferred: false,
    }), 'utf8');
    Reflect.set(holderChild, 'exitCode', 0);
    holderChild.stdout?.destroy();
    holderChild.stderr?.destroy();
    holderChild.emit('exit', 0, null);
    holderChild.emit('close', 0, null);
    await Promise.all([
      holder.cleanup({ execution: 'started_or_unknown' }),
      replacement.cleanup({ execution: 'not_started' }),
    ]);
  }, 15_000);

  it('does not count detached brokers against a process-local admission limit', async () => {
    const roots = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
      const root = await createTestDirectory(path.join(os.tmpdir(), `kodax-v2-detached-capacity-${index}-`));
      tempRoots.push(root);
      return root;
    }));
    const primary = createAsrtShellSandbox({ workspaceRoot: roots[0]!, shouldSandbox: () => true });
    const writeGeneration = async (): Promise<void> => {
      await writeFile(
        path.join(cutoverDirectory, 'windows-v2-cutover.json'),
        JSON.stringify({
          version: 11,
          protocol: 10,
          generationNonce: randomUUID(),
          filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
          setupReadRoots: [],
          hostUserSid: windowsSandboxMock.hostUserSid,
          sandboxUserSid: windowsSandboxMock.user.sid,
          sandboxGroupSid: windowsSandboxMock.user.groupSid,
        }),
        'utf8',
      );
    };
    const prepareAt = (root: string, toolCallId: string) => createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    }).prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const held: Array<NonNullable<Awaited<ReturnType<typeof prepareAt>>>> = [];
    try {
      const detachedHolder = await primary.prepare({
        toolCallId: 'detached-capacity-holder',
        toolInput: { command: 'node --version' },
        command: 'node --version',
        executable: process.execPath,
        args: ['--version'],
        cwd: roots[0]!,
        env: process.env,
        fallbackToNormalExecution: false,
      });
      if (detachedHolder === undefined) throw new Error('expected a detached holder');
      held.push(detachedHolder);
      const failed = await primary.prepare({
        toolCallId: 'detached-capacity-failure',
        toolInput: { command: 'node --version' },
        command: 'node --version',
        executable: process.execPath,
        args: ['--version'],
        cwd: roots[0]!,
        env: process.env,
        fallbackToNormalExecution: false,
      });
      if (failed?.processControl === undefined) throw new Error('expected failed process control');
      stubbornBroker.mode = 'silent';
      const failedChild = spawn(failed.executable, [...failed.args], {
        cwd: roots[0]!,
        env: failed.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const failedDeadlineAt = Date.now() + 120_000;
      await failed.processControl.closeInput?.(failedChild, undefined, failedDeadlineAt);
      vi.useFakeTimers();
      try {
        const failure = expect(
          failed.processControl.attestStart?.(failedChild, undefined, failedDeadlineAt),
        ).rejects.toThrow(/attestation timed out/i);
        await vi.advanceTimersByTimeAsync(16_000);
        await failure;
      } finally {
        vi.useRealTimers();
      }
      Reflect.set(failedChild, 'exitCode', 1);
      failedChild.stdout?.destroy();
      failedChild.stderr?.destroy();
      failedChild.emit('exit', 1, null);
      failedChild.emit('close', 1, null);
      await failed.processControl.terminate(failedChild);
      await failed.cleanup({ execution: 'started_or_unknown' });
      stubbornBroker.mode = 'none';

      for (let index = 0; index < 4; index += 1) {
        await writeGeneration();
        const invocation = await prepareAt(
          roots[index]!,
          `detached-capacity-live-${index}`,
        );
        if (invocation === undefined) throw new Error('expected a live broker holder');
        held.push(invocation);
      }
      await writeGeneration();
      const next = await prepareAt(roots[4]!, 'detached-capacity-next');
      if (next === undefined) throw new Error('expected an independently admitted broker');
      held.push(next);
      expect(capturedWindowsNetworkBrokerRequests).toHaveLength(6);
    } finally {
      stubbornBroker.mode = 'none';
      await Promise.all(held.map((invocation) => (
        invocation.cleanup({ execution: 'not_started' })
      )));
    }
  }, 20_000);

  it('does not replace a healthy broker after caller-local start attestation abort', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-attestation-abort-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const aborted = await prepare('attestation-abort-first');
    if (aborted?.processControl === undefined) throw new Error('expected process control');
    stubbornBroker.mode = 'silent';
    const child = spawn(aborted.executable, [...aborted.args], {
      cwd: root,
      env: aborted.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 120_000;
    await aborted.processControl.closeInput?.(child, undefined, deadlineAt);
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    await expect(
      aborted.processControl.attestStart?.(child, controller.signal, deadlineAt),
    ).rejects.toThrow(/caller cancelled/i);
    Reflect.set(child, 'exitCode', 1);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await aborted.processControl.terminate(child);
    await aborted.cleanup({ execution: 'started_or_unknown' });
    stubbornBroker.mode = 'none';

    const reused = await prepare('attestation-abort-reused');
    if (reused === undefined) throw new Error('expected reused broker invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    await reused.cleanup({ execution: 'not_started' });
  });

  it('replaces a broker when the native host closes before Resume under its own startup budget', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-native-start-close-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const failed = await prepare('native-start-close-first');
    if (failed?.processControl === undefined) throw new Error('expected process control');
    stubbornBroker.mode = 'silent';
    const child = spawn(failed.executable, [...failed.args], {
      cwd: root,
      env: failed.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 120_000;
    await failed.processControl.closeInput?.(child, undefined, deadlineAt);
    const attestation = failed.processControl.attestStart?.(child, undefined, deadlineAt);
    child.stderr?.emit(
      'data',
      Buffer.from('Windows sandbox launch deadline expired during runner authentication'),
    );
    Reflect.set(child, 'exitCode', 1);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await expect(attestation).resolves.toMatchObject({ state: 'pre_start_unavailable' });
    await failed.processControl.terminate(child);
    await failed.cleanup({ execution: 'started_or_unknown' });
    stubbornBroker.mode = 'none';

    const replacement = await prepare('native-start-close-replacement');
    if (replacement === undefined) throw new Error('expected replacement invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    await replacement.cleanup({ execution: 'not_started' });
  });

  it('does not retire a healthy broker when target stderr imitates an internal disconnect', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-started-controller-loss-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const failed = await prepare('started-spoofed-disconnect-first');
    if (failed?.processControl === undefined) throw new Error('expected process control');
    const requestFile = failed.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly terminalRecordPath: string;
      readonly terminalNonce: string;
    };
    const recordIdentity = path.basename(request.terminalRecordPath)
      .slice('windows-terminal-'.length);
    stubbornBroker.mode = 'silent';
    const child = spawn(failed.executable, [...failed.args], {
      cwd: root,
      env: failed.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 5_000;
    await failed.processControl.closeInput?.(child, undefined, deadlineAt);
    await writeFile(path.join(
      path.dirname(request.terminalRecordPath),
      `windows-started-${recordIdentity}`,
    ), JSON.stringify({
      protocol: 10,
      nonce: request.terminalNonce,
      targetPid: process.pid,
      jobContained: true,
    }), 'utf8');
    await writeFile(request.terminalRecordPath, JSON.stringify({
      protocol: 10,
      nonce: request.terminalNonce,
      jobDrained: true,
      targetExitCode: 1,
      terminationRequested: true,
      brokerRetirementRecommended: false,
      denyReadCleanupDeferred: false,
    }), 'utf8');
    await expect(
      failed.processControl.attestStart?.(child, undefined, deadlineAt),
    ).resolves.toEqual({ state: 'started' });
    child.stderr?.emit(
      'data',
      Buffer.from('kodax-windows-sandbox protocol 10 failed: '
        + 'Windows sandbox runner disconnected before Exit'),
    );
    Reflect.set(child, 'exitCode', 2);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 2, null);
    child.emit('close', 2, null);
    await failed.processControl.terminate(child);
    await failed.cleanup({ execution: 'started_or_unknown' });
    stubbornBroker.mode = 'none';

    const reused = await prepare('started-spoofed-disconnect-reused');
    if (reused === undefined) throw new Error('expected reused broker invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    await reused.cleanup({ execution: 'not_started' });
  });

  it('reports setup read roots the native host degraded for one command', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-degraded-read-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({
      toolCallId: 'degraded-read-roots',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation?.processControl === undefined) throw new Error('expected process control');
    const requestFile = invocation.args.at(-1);
    if (requestFile === undefined) throw new Error('expected a native request file');
    const request = JSON.parse(readFileSync(requestFile, 'utf8')) as {
      readonly terminalRecordPath: string;
      readonly terminalNonce: string;
    };
    const recordIdentity = path.basename(request.terminalRecordPath)
      .slice('windows-terminal-'.length);
    stubbornBroker.mode = 'silent';
    const child = spawn(invocation.executable, [...invocation.args], {
      cwd: root,
      env: invocation.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 5_000;
    await invocation.processControl.closeInput?.(child, undefined, deadlineAt);
    const degradedRoot = path.join(os.homedir(), '.cargo');
    await writeFile(path.join(
      path.dirname(request.terminalRecordPath),
      `windows-started-${recordIdentity}`,
    ), JSON.stringify({
      protocol: 10,
      nonce: request.terminalNonce,
      targetPid: process.pid,
      jobContained: true,
      degradedReadRoots: [degradedRoot],
    }), 'utf8');
    await writeFile(request.terminalRecordPath, JSON.stringify({
      protocol: 10,
      nonce: request.terminalNonce,
      jobDrained: true,
      targetExitCode: 0,
      terminationRequested: false,
      brokerRetirementRecommended: false,
      denyReadCleanupDeferred: false,
    }), 'utf8');
    await expect(
      invocation.processControl.attestStart?.(child, undefined, deadlineAt),
    ).resolves.toEqual({ state: 'started' });
    Reflect.set(child, 'exitCode', 0);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
    stubbornBroker.mode = 'none';

    await expect(invocation.cleanup({ execution: 'started_or_unknown' })).resolves.toEqual({
      version: 1,
      state: 'applied',
      backend: 'windows-restricted-user',
      policyId: 'kodax-workspace-shell-v1',
      degradedReadRoots: [degradedRoot],
    });
  });

  it('keeps a healthy broker after a native-host bootstrap-delivery timeout', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-bootstrap-timeout-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const failed = await prepare('bootstrap-timeout-first');
    if (failed?.processControl === undefined) throw new Error('expected process control');
    windowsNetworkBrokerMock.nativeBootstrapWritePending = true;
    const child = spawn(failed.executable, [...failed.args], {
      cwd: root,
      env: failed.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 20_000;
    vi.useFakeTimers();
    try {
      const delivery = expect(
        failed.processControl.closeInput?.(child, undefined, deadlineAt),
      ).rejects.toThrow(/bootstrap delivery timed out/i);
      await vi.advanceTimersByTimeAsync(16_000);
      await delivery;
    } finally {
      vi.useRealTimers();
    }
    Reflect.set(child, 'exitCode', 1);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await failed.processControl.terminate(child);
    await failed.cleanup({ execution: 'started_or_unknown' });
    windowsNetworkBrokerMock.nativeBootstrapWritePending = false;

    const reused = await prepare('bootstrap-timeout-reuse');
    if (reused === undefined) throw new Error('expected reused invocation');
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(1);
    await reused.cleanup({ execution: 'not_started' });
  });

  it('does not let an unconfirmed retired broker impose a process-local admission limit', async () => {
    const roots = await Promise.all(Array.from({ length: 5 }, async (_, index) => {
      const root = await createTestDirectory(path.join(os.tmpdir(), `kodax-v2-unknown-stop-${index}-`));
      tempRoots.push(root);
      return root;
    }));
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: roots[0]!,
      shouldSandbox: () => true,
    });
    const prepare = (root: string, toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const failed = await prepare(roots[0]!, 'unknown-stop-first');
    if (failed?.processControl === undefined) throw new Error('expected process control');
    stubbornBroker.mode = 'silent';
    const child = spawn(failed.executable, [...failed.args], {
      cwd: roots[0]!,
      env: failed.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const deadlineAt = Date.now() + 120_000;
    await failed.processControl.closeInput?.(child, undefined, deadlineAt);
    const attestation = failed.processControl.attestStart?.(child, undefined, deadlineAt);
    Reflect.set(child, 'exitCode', 1);
    child.stdout?.destroy();
    child.stderr?.destroy();
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await expect(attestation).resolves.toMatchObject({ state: 'pre_start_unavailable' });
    await failed.processControl.terminate(child);
    stubbornBroker.mode = 'none';
    windowsNetworkBrokerMock.stopOutcome = 'unknown';
    processTreeKillMock.outcome = 'unknown';
    vi.useFakeTimers();
    try {
      const cleanup = expect(
        failed.cleanup({ execution: 'started_or_unknown' }),
      ).rejects.toThrow(/cleanup failed/i);
      await vi.advanceTimersByTimeAsync(6_000);
      await cleanup;
    } finally {
      vi.useRealTimers();
    }
    windowsNetworkBrokerMock.stopOutcome = 'clean';
    processTreeKillMock.outcome = 'actual';

    const held: NonNullable<Awaited<ReturnType<typeof prepare>>>[] = [];
    try {
      for (let index = 0; index < 4; index += 1) {
        await writeFile(
          path.join(cutoverDirectory, 'windows-v2-cutover.json'),
          JSON.stringify({
            version: 11,
            protocol: 10,
            generationNonce: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
            filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
            setupReadRoots: [],
            hostUserSid: windowsSandboxMock.hostUserSid,
            sandboxUserSid: windowsSandboxMock.user.sid,
            sandboxGroupSid: windowsSandboxMock.user.groupSid,
          }),
          'utf8',
        );
        const invocation = await prepare(roots[index + 1]!, `unknown-stop-live-${index}`);
        if (invocation === undefined) throw new Error('expected live invocation');
        held.push(invocation);
      }
      await writeFile(
        path.join(cutoverDirectory, 'windows-v2-cutover.json'),
        JSON.stringify({
          version: 11,
          protocol: 10,
          generationNonce: '00000000-0000-4000-8000-000000000099',
          filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
          setupReadRoots: [],
          hostUserSid: windowsSandboxMock.hostUserSid,
          sandboxUserSid: windowsSandboxMock.user.sid,
          sandboxGroupSid: windowsSandboxMock.user.groupSid,
        }),
        'utf8',
      );
      const next = await prepare(roots[0]!, 'unknown-stop-next');
      if (next === undefined) throw new Error('expected an independently admitted broker');
      held.push(next);
      expect(capturedWindowsNetworkBrokerRequests).toHaveLength(6);
    } finally {
      processTreeKillMock.releaseUnknown?.();
      processTreeKillMock.releaseUnknown = undefined;
      await Promise.all(held.map((invocation) => invocation.cleanup({ execution: 'not_started' })));
    }
  }, 20_000);

  it('retires an idle shared broker after its bounded reuse grace', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-idle-'));
    tempRoots.push(root);
    const request = {
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [] as string[], allowWrite: [] as string[] },
      network: { mode: 'deny' as const },
    };

    await expect(runKodaXSandboxed(request)).resolves.toMatchObject({ status: 'completed' });
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    await expect(runKodaXSandboxed(request)).resolves.toMatchObject({ status: 'completed' });

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    expect(capturedWindowsNetworkBrokerStops.count).toBeGreaterThanOrEqual(1);
  });

  it('does not evict an unrelated idle broker to admit a sixth network authority', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-lru-'));
    tempRoots.push(root);
    for (let index = 0; index < 6; index += 1) {
      const result = await runKodaXSandboxed({
        command: process.execPath,
        args: ['--version'],
        cwd: root,
        filesystem: { allowRead: [], allowWrite: [] },
        network: { mode: 'allowlist', origins: [`https://service-${index}.example.com`] },
      });
      expect(result).toMatchObject({ status: 'completed', sandboxed: true });
    }

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(6);
    expect(capturedWindowsNetworkBrokerStops.count).toBe(0);
  });

  it('does not impose a process-local capacity gate on a sixth active broker lease', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-active-capacity-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const held: Array<NonNullable<Awaited<ReturnType<typeof sandbox.prepare>>>> = [];
    const writeGeneration = async (): Promise<void> => {
      await writeFile(
        path.join(cutoverDirectory, 'windows-v2-cutover.json'),
        JSON.stringify({
          version: 11,
          protocol: 10,
          generationNonce: randomUUID(),
          filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
          setupReadRoots: [],
          hostUserSid: windowsSandboxMock.hostUserSid,
          sandboxUserSid: windowsSandboxMock.user.sid,
          sandboxGroupSid: windowsSandboxMock.user.groupSid,
        }),
        'utf8',
      );
    };
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    try {
      for (let index = 0; index < 5; index += 1) {
        await writeGeneration();
        const invocation = await prepare(`active-capacity-${index}`);
        if (invocation === undefined) throw new Error('expected a Windows v2 invocation');
        held.push(invocation);
      }
      await writeGeneration();
      const sixth = await prepare('active-capacity-sixth');
      if (sixth === undefined) throw new Error('expected a sixth Windows v2 invocation');
      held.push(sixth);
      expect(capturedWindowsNetworkBrokerRequests).toHaveLength(6);
    } finally {
      await Promise.all(held.map((invocation) => (
        invocation.cleanup({ execution: 'not_started' })
      )));
    }
  });

  it('revalidates the setup generation before an SDK native host spawn and cleans up', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-sdk-generation-'));
    tempRoots.push(root);
    const controlFilesBefore = (await readdir(windowsSandboxControlDirectory())).sort();
    const hostSpawnsBefore = capturedSpawnArgv.filter((argv) => argv[1] === '__host').length;
    windowsNetworkBrokerMock.beforeReady = () => {
      windowsNetworkBrokerMock.beforeReady = undefined;
      writeFileSync(cutoverMarkerFile(), JSON.stringify({
        version: 11,
        protocol: 10,
        generationNonce: randomUUID(),
        filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
        setupReadRoots: [],
        hostUserSid: windowsSandboxMock.hostUserSid,
        sandboxUserSid: windowsSandboxMock.user.sid,
        sandboxGroupSid: windowsSandboxMock.user.groupSid,
      }));
    };

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
    })).rejects.toThrow(/generation changed/i);

    expect(capturedSpawnArgv.filter((argv) => argv[1] === '__host')).toHaveLength(
      hostSpawnsBefore,
    );
    expect((await readdir(windowsSandboxControlDirectory())).sort()).toEqual(controlFilesBefore);
  });

  it('releases an SDK native request when host spawn throws synchronously', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-sdk-spawn-failure-'));
    tempRoots.push(root);
    const commandControlFiles = async (): Promise<readonly string[]> => (
      (await readdir(windowsSandboxControlDirectory()))
        .filter((name) => /^windows-(shell|resume|started|terminal)-/.test(name))
        .sort()
    );
    const controlFilesBefore = await commandControlFiles();
    processTreeKillMock.synchronousNativeHostSpawnFailure = true;

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
    })).rejects.toThrow(/synchronous native host spawn failure/i);

    expect(await commandControlFiles()).toEqual(controlFilesBefore);
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    expect(capturedWindowsNetworkBrokerStops.count).toBeGreaterThanOrEqual(1);
  });

  it('retires a silent network broker so the next command can create a healthy broker', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-silent-'));
    tempRoots.push(root);
    windowsNetworkBrokerMock.silentReadiness = true;

    const startedAt = performance.now();
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
      timeoutMs: 60_000,
    })).rejects.toThrow(/preparation|readiness|timeout/i);
    expect(performance.now() - startedAt).toBeLessThan(18_000);

    expect(capturedWindowsNetworkBrokerStops.count).toBeGreaterThanOrEqual(1);
    windowsNetworkBrokerMock.silentReadiness = false;
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({ status: 'completed', sandboxed: true });
    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
  }, 25_000);

  it('does not consume live broker capacity after spawn errors without exit events', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-network-spawn-error-'));
    tempRoots.push(root);
    windowsNetworkBrokerMock.spawnErrorBeforeReady = true;

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await expect(runKodaXSandboxed({
        command: process.execPath,
        args: ['--version'],
        cwd: root,
        filesystem: { allowRead: [], allowWrite: [] },
        network: { mode: 'deny' },
      })).rejects.toThrow(/spawn error|readiness|cleanup/i);
    }

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(6);
  });

  it('partitions shared network brokers after a same-account setup generation change', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-account-partition-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({
      workspaceRoot: root,
      shouldSandbox: () => true,
    });
    const prepare = (toolCallId: string) => sandbox.prepare({
      toolCallId,
      toolInput: { command: 'echo generation' },
      command: 'echo generation',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    const first = await prepare('account-generation-before');
    if (first === undefined) throw new Error('expected the first Windows v2 invocation');
    const firstRequestFile = first.args.at(-1);
    if (firstRequestFile === undefined) throw new Error('expected the first native request file');
    const firstRequest = JSON.parse(readFileSync(firstRequestFile, 'utf8')) as {
      readonly setupMarkerSha256: string;
    };

    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 11,
      protocol: 10,
      generationNonce: '00000000-0000-4000-8000-000000000002',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      setupReadRoots: [],
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    expect(() => first.processControl?.validateStart?.()).toThrow(/generation changed/i);
    const second = await prepare('account-generation-after');
    if (second === undefined) throw new Error('expected the rotated Windows v2 invocation');
    const secondRequestFile = second.args.at(-1);
    if (secondRequestFile === undefined) throw new Error('expected the second native request file');
    const secondRequest = JSON.parse(readFileSync(secondRequestFile, 'utf8')) as {
      readonly setupMarkerSha256: string;
    };

    expect(capturedWindowsNetworkBrokerRequests).toHaveLength(2);
    expect(capturedWindowsNetworkBrokerRequests.map((request) => (
      Reflect.get(request, 'setupGenerationNonce')
    ))).toEqual([
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
    ]);
    expect(secondRequest.setupMarkerSha256).not.toBe(firstRequest.setupMarkerSha256);
    await Promise.all([first.cleanup(), second.cleanup()]);
  });

  it('does not run a host-identity subprocess for a marker under the host-only cache', async () => {
    const marker = JSON.parse(await readFile(cutoverMarkerFile(), 'utf8')) as {
      hostUserSid: string;
    };
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      ...marker,
      hostUserSid: 'S-1-5-21-9999',
    }), 'utf8');

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: true,
      setupRequired: false,
    });
    expect(capturedSyncSpawns.some(({ args }) => args[0] === '__current-user-sid')).toBe(false);
  });

  it('does not require setup or install guards when the obsolete guard probe is missing', async () => {
    windowsSandboxMock.guardReady = false;

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: true,
      setupRequired: false,
      diagnostics: [],
    });

    const outcome = await prepareSandboxRuntimeForSetup();
    expect(outcome).toMatchObject({ status: 'ready', attempted: false });
    const guardCalls = capturedSyncSpawns.flatMap((call) => (
      call.args[0] === '__persistent-deny-read' && call.input
        ? [{ action: call.args[1], paths: JSON.parse(call.input) as readonly string[] }]
        : []
    ));
    expect(guardCalls).toEqual([]);
  });

  it('rejects per-command denyRead before creating a native ACL transaction', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-persistent-deny-'));
    tempRoots.push(root);
    const customDeny = path.join(root, 'policy-secret');
    await mkdir(customDeny);
    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({ ready: true });

    const brokerRequestCount = capturedBrokerRequests.length;
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [root], allowWrite: [], denyRead: [customDeny] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({
      status: 'unavailable',
      sandboxed: false,
      reason: 'unsupported_policy',
      diagnostic: expect.stringContaining('denyRead is unsupported'),
    });
    expect(capturedBrokerRequests).toHaveLength(brokerRequestCount);
  });

  it('rejects startup and doctor readiness when setup read capabilities are missing despite a healthy account and NUL', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-missing-read-capability-'));
    tempRoots.push(root);
    const marker = JSON.parse(await readFile(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...marker, setupReadRoots: [root] }));
    windowsSandboxMock.readCapabilitiesReady = false;
    expect(isWindowsSandboxV2SetupCurrent()).toBe(false);
    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false, setupRequired: true,
      diagnostics: expect.arrayContaining([expect.stringContaining('Missing setup read capability')]),
    });
    expect(windowsSandboxMock.installCalls).toBe(0);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    const accountSid = windowsSandboxMock.user.sid;
    const restore = overrideWindowsSetupCapabilityInstallerForTest(() => {
      windowsSandboxMock.readCapabilitiesReady = true;
    });
    try {
      await expect(prepareSandboxRuntimeForSetup()).resolves.toMatchObject({ status: 'ready', attempted: true });
      expect(windowsSandboxMock.user.sid).toBe(accountSid);
      expect(windowsSandboxMock.uninstallCalls).toBe(0);
    } finally { restore(); }
  });

  it('reinstalls a missing NUL compatibility ACE without rotating the current v2 account', async () => {
    windowsSandboxMock.nullDeviceReady = false;
    windowsSandboxMock.sidProcessesActive = false;
    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
      diagnostics: expect.arrayContaining([
        expect.stringContaining('NUL-device compatibility ACE is missing or unsafe'),
      ]),
    });

    const setupRequests: Array<{
      readonly version: 2;
      readonly sandboxSid: string;
      readonly sandboxGroupSid: string;
      readonly filesystemCapabilityNonce: string;
      readonly setupMarkerPath: string;
      readonly setupMarkerSha256: string;
      readonly readRoots: readonly string[];
      readonly writeRoots: readonly string[];
    }> = [];
    const restore = overrideWindowsSetupCapabilityInstallerForTest((request) => {
      const markerBytes = readFileSync(request.setupMarkerPath);
      expect(createHash('sha256').update(markerBytes).digest('hex'))
        .toBe(request.setupMarkerSha256);
      expect(JSON.parse(markerBytes.toString('utf8'))).toMatchObject({
        version: 11,
        protocol: 10,
        state: 'installing',
      });
      setupRequests.push(request);
      windowsSandboxMock.nullDeviceReady = true;
    });
    try {
      const outcome = await prepareSandboxRuntimeForSetup();
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'ready', attempted: true });
      expect(windowsSandboxMock.uninstallCalls).toBe(0);
      expect(windowsSandboxMock.installCalls).toBe(1);
      expect(setupRequests).toHaveLength(1);
      expect(setupRequests[0]).toMatchObject({
        version: 2,
        sandboxSid: windowsSandboxMock.user.sid,
        sandboxGroupSid: windowsSandboxMock.user.groupSid,
        filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      });
      expect(setupRequests[0]?.setupMarkerPath).toBe(cutoverMarkerFile());
      expect(setupRequests[0]?.setupMarkerSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(setupRequests[0]?.readRoots.some((root) => (
        isPathInside(root, path.dirname(process.execPath))
      ))).toBe(true);
      expect(setupRequests[0]?.writeRoots).toEqual([]);
      expect(capturedSyncSpawns.some(({ args }) => args[0] === '__setup-acl-roots')).toBe(false);
      expect(capturedSyncSpawns.filter(({ args }) => (
        args[0] === '__persistent-deny-read' && args[1] === 'remove'
      ))).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('repairs NUL access after a historical setup read root disappears', async () => {
    const removedRoot = path.join(cutoverDirectory, 'retired-profile-log');
    await writeFile(removedRoot, 'old setup root');
    const previous = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...previous, setupReadRoots: [removedRoot] }));
    await rm(removedRoot);
    windowsSandboxMock.nullDeviceReady = false;

    const restore = overrideWindowsSetupCapabilityInstallerForTest((request) => {
      const pending = JSON.parse(readFileSync(request.setupMarkerPath, 'utf8')) as {
        readonly setupReadRoots: readonly string[];
      };
      expect(pending.setupReadRoots).toContain(removedRoot);
      expect(request.readRoots).not.toContain(removedRoot);
      windowsSandboxMock.nullDeviceReady = true;
    });
    try {
      const outcome = await prepareSandboxRuntimeForSetup();
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'ready', attempted: true });
      expect(windowsSandboxMock.uninstallCalls).toBe(0);
    } finally {
      restore();
    }
  });

  it('does not publish a setup generation when elevated capability setup fails', async () => {
    windowsSandboxMock.nullDeviceReady = false;
    windowsSandboxMock.sidProcessesActive = false;
    let pendingMarker: unknown;
    const restore = overrideWindowsSetupCapabilityInstallerForTest((request) => {
      pendingMarker = JSON.parse(readFileSync(request.setupMarkerPath, 'utf8'));
      throw new Error('injected elevated setup failure');
    });
    try {
      const outcome = await prepareSandboxRuntimeForSetup();
      expect(outcome).toMatchObject({ status: 'unavailable', attempted: true });
      expect(outcome.error).toContain('injected elevated setup failure');
      expect(pendingMarker).toMatchObject({ version: 11, protocol: 10, state: 'installing' });
      expect(() => JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8'))).not.toThrow();
      await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
        ready: false,
        setupRequired: true,
      });
      expect(capturedSyncSpawns.some(({ args }) => args[0] === '__setup-acl-roots')).toBe(false);
    } finally {
      restore();
    }
  });

  it('migrates setup-10 SSH roots and explicit key files without changing account identity', async () => {
    const home = path.join(path.dirname(cutoverDirectory), 'ssh-migration-home');
    const ssh = path.join(home, '.ssh');
    const key = path.join(ssh, 'custom-key');
    await mkdir(ssh, { recursive: true });
    await writeFile(key, 'fixture, not a private key');
    vi.stubEnv('USERPROFILE', home);
    const previous = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...previous, version: 10, setupReadRoots: [ssh] }));
    windowsSandboxMock.sidProcessesActive = false;
    const restore = overrideWindowsSetupCapabilityInstallerForTest((request) => {
      expect(request.readRoots).not.toContain(ssh);
      expect(request.aclExclusions).toContain(ssh);
      expect(request.legacyAclCleanup).toMatchObject({
        sandboxGroupSid: previous.sandboxGroupSid, filesystemCapabilityNonce: previous.filesystemCapabilityNonce,
        roots: expect.arrayContaining([ssh, key]),
      });
      windowsSandboxMock.nullDeviceReady = true;
    });
    try {
      expect(await prepareSandboxRuntimeForSetup()).toMatchObject({ status: 'ready' });
      const published = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
      expect(published).toMatchObject({ version: 11, sandboxUserSid: previous.sandboxUserSid });
      expect(published.legacyAclCleanup).toBeUndefined();
      expect(windowsSandboxMock.uninstallCalls).toBe(0);
    } finally { restore(); }
  });

  it('retains a rotated account cleanup identity across failed setup retries', async () => {
    const marker = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    const legacyAclCleanup = {
      roots: [path.join(path.dirname(cutoverDirectory), 'old-ssh')],
      sandboxGroupSid: 'S-1-5-21-1-2-3-8888',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000004',
    };
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...marker, state: 'installing', legacyAclCleanup }));
    windowsSandboxMock.sidProcessesActive = false;
    let attempts = 0;
    const restore = overrideWindowsSetupCapabilityInstallerForTest((request) => {
      expect(request.legacyAclCleanup).toEqual(legacyAclCleanup);
      attempts += 1;
      if (attempts === 1) throw new Error('injected cleanup interruption');
      windowsSandboxMock.nullDeviceReady = true;
    });
    try {
      expect(await prepareSandboxRuntimeForSetup()).toMatchObject({ status: 'unavailable' });
      expect(JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8'))).toMatchObject({ legacyAclCleanup });
      expect(await prepareSandboxRuntimeForSetup()).toMatchObject({ status: 'ready' });
      expect(attempts).toBe(2);
    } finally { restore(); }
  });

  it('reinstalls a same-SID setup generation while that account is active', async () => {
    windowsSandboxMock.nullDeviceReady = false;
    windowsSandboxMock.sidProcessesActive = true;

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.installCalls).toBe(1);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(elevatedSessionMock.opens).toBe(1);
    expect(elevatedSessionMock.closes).toBe(1);
    expect(elevatedSteps()).toEqual([
      'install --proxy-port-range 60080-60143 --force',
      'account-capabilities',
    ]);
  });

  it('rotates an old sandbox account through a single elevated session', async () => {
    const marker = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...marker, sandboxUserSid: 'S-1-5-21-1999' }));
    windowsSandboxMock.nullDeviceReady = false;
    windowsSandboxMock.sidProcessesActive = false;
    windowsSandboxMock.nextInstalledUserSid = 'S-1-5-21-2000';
    const phases: string[] = [];

    const outcome = await prepareSandboxRuntimeForSetup({ onProgress: (phase) => phases.push(phase) });

    expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.user.sid).toBe('S-1-5-21-2000');
    expect(elevatedSessionMock.opens).toBe(1);
    expect(elevatedSteps()).toEqual([
      'uninstall',
      'install --proxy-port-range 60080-60143 --force',
      'account-capabilities',
    ]);
    expect(phases).toEqual(['awaiting-elevation', 'elevated']);
  });

  it.each([
    ['elevation_cancelled', 'cancelled'],
    ['elevation_timeout', 'unavailable'],
  ] as const)('returns %s when the UAC consent does not arrive', async (code, status) => {
    windowsSandboxMock.nullDeviceReady = false;
    elevatedSessionMock.openFailure = new SandboxSetupError(code, 'injected consent failure');

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status, attempted: true, code });
    expect(windowsSandboxMock.installCalls).toBe(0);
    expect(elevatedSessionMock.opens).toBe(1);
  });

  it('reports an interrupted setup instead of a corrupt marker, then finishes it', async () => {
    const marker = JSON.parse(readFileSync(cutoverMarkerFile(), 'utf8')) as Record<string, unknown>;
    await writeFile(cutoverMarkerFile(), JSON.stringify({ ...marker, state: 'installing' }));
    windowsSandboxMock.sidProcessesActive = false;

    const doctor = await doctorSandboxRuntime({ refresh: true });
    expect(doctor).toMatchObject({ ready: false, setupRequired: true });
    expect(doctor.diagnostics).toEqual(expect.arrayContaining([
      expect.stringMatching(/^\[windows_setup_interrupted\] The previous sandbox setup was interrupted/),
    ]));
    expect(doctor.diagnostics.join(' ')).not.toContain('incompatible schema');

    await expect(prepareSandboxRuntimeForSetup({ initialDoctor: doctor }))
      .resolves.toMatchObject({ status: 'ready', attempted: true });
  });

  it('provisions a fresh native cache before first-account control setup', async () => {
    const freshLocalAppData = path.join(path.dirname(process.env.KODAX_HOME!), 'fresh-local-app-data');
    await mkdir(freshLocalAppData);
    vi.stubEnv('LOCALAPPDATA', freshLocalAppData);
    restoreCutoverDirectory?.();
    cutoverDirectory = windowsNativeArtifactCacheRoot();
    restoreCutoverDirectory = overrideWindowsSandboxV2CutoverDirectoryForTest(
      () => cutoverDirectory,
    );
    await rm(cutoverDirectory, { recursive: true, force: true });
    const legacyCutover = path.join(
      path.resolve(process.env.ProgramData!),
      'KodaX',
      'sandbox-runtime',
      'windows-v2-cutover.json',
    );
    await writeFile(legacyCutover, JSON.stringify({ version: 4, protocol: 7 }), 'utf8');
    windowsSandboxMock.user = {
      ...windowsSandboxMock.user,
      provisioned: false,
      sid: undefined,
      credPresent: false,
    };
    windowsSandboxMock.sidProcessesActive = false;
    windowsSandboxMock.nextInstalledUserSid = 'S-1-5-21-2000';

    expect(existsSync(windowsNativeArtifactCacheRoot())).toBe(false);
    const outcome = await prepareSandboxRuntimeForSetup();

    if (outcome.status !== 'ready') {
      throw new Error(`Fresh Windows sandbox setup failed: ${JSON.stringify(outcome)}`);
    }
    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(existsSync(windowsNativeArtifactCacheRoot())).toBe(true);
    expect(existsSync(windowsSandboxControlDirectory())).toBe(true);
    expect(existsSync(legacyCutover)).toBe(false);
    expect(existsSync(path.join(cutoverDirectory, 'windows-v2-legacy-drain.json'))).toBe(false);
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
  });

  it('does not repair an existing control DACL when a provisioned account SID is unavailable', async () => {
    const freshLocalAppData = path.join(path.dirname(process.env.KODAX_HOME!), 'sid');
    await mkdir(freshLocalAppData);
    vi.stubEnv('LOCALAPPDATA', freshLocalAppData);
    windowsSandboxMock.sidProcessesActive = false;
    const initialized = await prepareSandboxRuntimeForSetup();
    if (initialized.status !== 'ready') {
      throw new Error(`Initial Windows sandbox setup failed: ${JSON.stringify(initialized)}`);
    }
    expect(initialized).toMatchObject({ status: 'ready', attempted: true });
    const installCallsAfterInitialization = windowsSandboxMock.installCalls;
    const uninstallCallsAfterInitialization = windowsSandboxMock.uninstallCalls;
    const control = ensureWindowsSandboxControlDirectory();
    const corruption = String.raw`
$ErrorActionPreference = 'Stop'
$path = $env:KODAX_CONTROL_TEST_PATH
$acl = [IO.Directory]::GetAccessControl($path)
$users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$rule = [Security.AccessControl.FileSystemAccessRule]::new($users, [Security.AccessControl.FileSystemRights]::ReadAndExecute, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
[void]$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($path, $acl)
`;
    const powershell = path.join(
      process.env.SystemRoot ?? String.raw`C:\Windows`,
      'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe',
    );
    const corrupted = spawnSync(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(corruption, 'utf16le').toString('base64'),
    ], {
      env: { ...process.env, KODAX_CONTROL_TEST_PATH: control },
      encoding: 'utf8',
      windowsHide: true,
    });
    expect(corrupted.status).toBe(0);
    expect(() => verifyWindowsSandboxControlDirectory()).toThrow(/exact|unexpected|host\/SYSTEM/i);
    windowsSandboxMock.user = {
      ...windowsSandboxMock.user,
      provisioned: true,
      sid: undefined,
    };
    await resetSandboxRuntimeForTest();

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'unavailable', attempted: true });
    expect(outcome.error).toContain('SID is unavailable');
    expect(() => verifyWindowsSandboxControlDirectory()).toThrow(/exact|unexpected|host\/SYSTEM/i);
    expect(windowsSandboxMock.installCalls).toBe(installCallsAfterInitialization);
    expect(windowsSandboxMock.uninstallCalls).toBe(uninstallCallsAfterInitialization);
  });

  it('reuses a healthy fixed account SID when recording a missing v2 cutover', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    const previousSid = windowsSandboxMock.user.sid;
    windowsSandboxMock.sidProcessesActive = false;
    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(windowsSandboxMock.installCalls).toBe(1);
    expect(windowsSandboxMock.user.sid).toBe(previousSid);
    await expect(readFile(cutoverMarkerFile(), 'utf8')).resolves.toContain(
      `"sandboxUserSid":"${previousSid}"`,
    );
    await expect(readFile(cutoverMarkerFile(), 'utf8')).resolves.toContain(
      `"hostUserSid":"${windowsSandboxMock.hostUserSid}"`,
    );
  });

  it('requires current NUL access before skipping interactive startup recovery', () => {
    windowsSandboxMock.nullDeviceReady = false;
    const markerBefore = readFileSync(cutoverMarkerFile(), 'utf8');

    expect(isWindowsSandboxV2SetupCurrent()).toBe(false);
    expect(readFileSync(cutoverMarkerFile(), 'utf8')).toBe(markerBefore);
    expect(windowsSandboxMock.installCalls).toBe(0);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);

    windowsSandboxMock.nullDeviceReady = true;
    expect(isWindowsSandboxV2SetupCurrent()).toBe(true);
  });

  it('uses the exact current cutover marker as the interactive startup fast path', async () => {
    expect(isWindowsSandboxV2SetupCurrent()).toBe(true);

    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 9,
      protocol: 9,
      generationNonce: '00000000-0000-4000-8000-000000000001',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      setupReadRoots: [],
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');

    expect(isWindowsSandboxV2SetupCurrent()).toBe(false);
  });

  it('treats a missing or malformed cutover marker as needing startup recovery', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    expect(isWindowsSandboxV2SetupCurrent()).toBe(false);

    await writeFile(cutoverMarkerFile(), '{not-json', 'utf8');
    expect(isWindowsSandboxV2SetupCurrent()).toBe(false);
  });

  it('migrates a previous setup generation without rotating its healthy identity', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 3,
      protocol: 8,
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    const previousSid = windowsSandboxMock.user.sid;
    const previousGroupSid = windowsSandboxMock.user.groupSid;
    windowsSandboxMock.sidProcessesActive = false;

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
      diagnostics: expect.arrayContaining([
        expect.stringContaining('[windows_v2_acl_cutover_required]'),
      ]),
    });

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.user.sid).toBe(previousSid);
    expect(windowsSandboxMock.user.groupSid).toBe(previousGroupSid);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    const removals = capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ));
    expect(removals).toHaveLength(1);
    expect(removals[0]?.args[3]).toBe(previousGroupSid);
    expect(removals[0]?.args[3]).toBe(windowsSandboxMock.user.groupSid);
    await expect(readFile(cutoverMarkerFile(), 'utf8')).resolves.toContain('"version":11');

    const removalsAfterSetup = capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    )).length;
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-v2-post-setup-admission-'));
    tempRoots.push(root);
    const sandbox = createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true });
    const invocation = await sandbox.prepare({
      toolCallId: 'post-versioned-setup',
      toolInput: { command: 'node --version' },
      command: 'node --version',
      executable: process.execPath,
      args: ['--version'],
      cwd: root,
      env: process.env,
      fallbackToNormalExecution: false,
    });
    if (invocation === undefined) throw new Error('expected a post-setup Windows v2 invocation');
    await invocation.cleanup({ execution: 'not_started' });
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(removalsAfterSetup);
  });

  it('refuses destructive legacy ACL migration while the previous sandbox SID is active', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 3,
      protocol: 7,
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = true;

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'unavailable', attempted: true, code: 'sandbox_account_busy' });
    if (outcome.status !== 'unavailable') throw new Error('expected migration to fail closed');
    expect(outcome.error).toContain('close sandboxed shells');
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
    expect(existsSync(cutoverMarkerFile())).toBe(false);
  });

  it('cuts protocol 8 over to protocol 10 without rotating its healthy identity', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 8,
      protocol: 8,
      generationNonce: '00000000-0000-4000-8000-000000000002',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    const previousSid = windowsSandboxMock.user.sid;
    const previousGroupSid = windowsSandboxMock.user.groupSid;
    windowsSandboxMock.sidProcessesActive = true;

    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: false,
      setupRequired: true,
    });
    await expect(prepareSandboxRuntimeForSetup()).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });

    expect(windowsSandboxMock.user.sid).toBe(previousSid);
    expect(windowsSandboxMock.user.groupSid).toBe(previousGroupSid);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
    const marker = JSON.parse(await readFile(cutoverMarkerFile(), 'utf8')) as {
      readonly version: number;
      readonly protocol: number;
      readonly filesystemCapabilityNonce: string;
    };
    expect(marker).toMatchObject({
      version: 11,
      protocol: 10,
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
    });
  });

  it('upgrades a setup-8 protocol-9 account in place without replaying legacy ACL cleanup', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 8,
      protocol: 9,
      generationNonce: '00000000-0000-4000-8000-000000000002',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = true;

    await expect(prepareSandboxRuntimeForSetup()).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });

    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
    await expect(readFile(cutoverMarkerFile(), 'utf8')).resolves.toContain('"version":11');
  });

  it('self-heals the released setup-9 marker and proves a real target start before reporting ready', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 9,
      protocol: 9,
      generationNonce: '00000000-0000-4000-8000-000000000002',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = true;
    const hostSpawnsBefore = capturedSpawnArgv.filter((argv) => argv[1] === '__host').length;

    await expect(prepareSandboxRuntimeForSetup()).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });

    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(capturedSpawnArgv.filter((argv) => argv[1] === '__host')).toHaveLength(
      hostSpawnsBefore + 1,
    );
    const marker = JSON.parse(await readFile(cutoverMarkerFile(), 'utf8')) as {
      readonly version: number;
      readonly protocol: number;
      readonly setupReadRoots: readonly string[];
    };
    expect(marker).toMatchObject({ version: 11, protocol: 10 });
    expect(marker.setupReadRoots.length).toBeGreaterThan(0);
  });

  it('converges concurrent startup recovery through one setup operation', async () => {
    await writeFile(cutoverMarkerFile(), JSON.stringify({
      version: 9,
      protocol: 9,
      generationNonce: '00000000-0000-4000-8000-000000000002',
      filesystemCapabilityNonce: '00000000-0000-4000-8000-000000000003',
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = true;

    await expect(Promise.all([
      prepareSandboxRuntimeForSetup(),
      prepareSandboxRuntimeForSetup(),
    ])).resolves.toEqual([
      expect.objectContaining({ status: 'ready', attempted: true }),
      expect.objectContaining({ status: 'ready', attempted: true }),
    ]);

    expect(windowsSandboxMock.installCalls).toBe(1);
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(elevatedSessionMock.opens).toBe(1);
  });

  it('fails Windows isolated Skill scripts before doctor or snapshot staging', async () => {
    const snapshotRoot = path.join(tempRoots[0]!, 'unsupported-windows-skill-snapshots');
    await expect(createAsrtSkillScriptRunner({
      registry: {} as Parameters<typeof createAsrtSkillScriptRunner>[0]['registry'],
      admissions: {},
      snapshotRoot,
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    })).rejects.toThrow(/required per-command denyRead policy is unsupported/i);
    await expect(stat(snapshotRoot)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('retires the protocol-7 ProgramData marker without a hard-timeout drain', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    const legacyMarker = path.join(
      path.resolve(process.env.ProgramData!),
      'KodaX',
      'sandbox-runtime',
      'windows-v2-cutover.json',
    );
    await writeFile(legacyMarker, JSON.stringify({
      version: 4,
      protocol: 7,
      hostUserSid: windowsSandboxMock.hostUserSid,
      sandboxUserSid: windowsSandboxMock.user.sid,
      sandboxGroupSid: windowsSandboxMock.user.groupSid,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = false;
    const outcome = await prepareSandboxRuntimeForSetup();
    if (outcome.status !== 'ready') throw new Error(outcome.error);
    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    await expect(stat(legacyMarker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('removes an obsolete protocol-7 drain marker without waiting', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    const drainMarker = path.join(cutoverDirectory, 'windows-v2-legacy-drain.json');
    await writeFile(drainMarker, JSON.stringify({
      version: 1,
      state: 'draining',
      deadlineUnixMs: Date.now() + 60_000,
    }), 'utf8');
    windowsSandboxMock.sidProcessesActive = false;
    await expect(prepareSandboxRuntimeForSetup()).resolves.toMatchObject({
      status: 'ready',
      attempted: true,
    });
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    await expect(stat(drainMarker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('separates an inconclusive account process probe from a busy account', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    windowsSandboxMock.sidInspectionFailure = 'injected probe failure';

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'unavailable', attempted: true, code: 'idle_probe_failed' });
    expect(outcome.error).toContain('injected probe failure');
    expect(elevatedSessionMock.opens).toBe(0);
  });

  it('refuses an ambiguous missing-marker migration while the sandbox SID is active', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    windowsSandboxMock.sidProcessesActive = true;
    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'unavailable', attempted: true });
    if (outcome.status !== 'unavailable') throw new Error('expected ambiguous migration to fail closed');
    expect(outcome.error).toContain('close sandboxed shells');
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(windowsSandboxMock.installCalls).toBe(0);
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
    // The sandbox user runs the native probe from the copy its group can read.
    expect(windowsSandboxMock.sidProbeLaunches[0]?.launcher).toMatchObject({
      nativeHelper: expect.stringMatching(/[\\/]shellSandbox[\\/]sandbox-[0-9a-f]+[\\/][0-9a-f]{64}[\\/]kodax-windows-sandbox\.exe$/),
    });
  });

  it('repairs a missing cutover marker online after exact setup migration proof', async () => {
    await rm(cutoverMarkerFile(), { force: true });
    await writeFile(
      path.join(
        path.resolve(process.env.ProgramData!),
        'KodaX',
        'sandbox-runtime',
        'read-policy-v2.json',
      ),
      JSON.stringify({
        version: 2,
        setupVersion: 8,
        sandboxGroupSid: windowsSandboxMock.user.groupSid,
      }),
      'utf8',
    );
    windowsSandboxMock.sidProcessesActive = true;

    const outcome = await prepareSandboxRuntimeForSetup();

    expect(outcome).toMatchObject({ status: 'ready', attempted: true });
    expect(windowsSandboxMock.uninstallCalls).toBe(0);
    expect(windowsSandboxMock.installCalls).toBe(1);
    expect(capturedSyncSpawns.filter(({ args }) => (
      args[0] === '__persistent-deny-read' && args[1] === 'remove'
    ))).toHaveLength(0);
  });
});

describe('Windows WFP probe allocation', () => {
  it.runIf(process.platform === 'win32')(
    'keeps Windows doctor ready when ephemeral allocation repeatedly selects proxy ports',
    async () => {
      const originalListen = Server.prototype.listen;
      const originalAddress = Server.prototype.address;
      const ephemeralListeners = new Set<Server>();
      const listeners = new Set<Server>();
      const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server, ...args: Parameters<Server['listen']>
      ) {
        listeners.add(this);
        if ((args as unknown[])[0] === 0) ephemeralListeners.add(this);
        return Reflect.apply(originalListen, this, args);
      });
      const address = vi.spyOn(Server.prototype, 'address').mockImplementation(function (this: Server) {
        return ephemeralListeners.has(this)
          ? { address: '127.0.0.1', family: 'IPv4', port: 60080 }
          : originalAddress.call(this);
      });
      try {
        await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
          ready: true,
          setupRequired: false,
          diagnostics: [],
        });
        expect(ephemeralListeners.size).toBe(0);
        expect([...listeners].every((server) => !server.listening)).toBe(true);
      } finally {
        listen.mockRestore();
        address.mockRestore();
        for (const server of listeners) if (server.listening) server.close();
      }
    },
  );

  it.runIf(process.platform === 'win32').each([
    ['EADDRINUSE', 1], ['EACCES', 1], ['EACCES', 2],
  ] as const)(
    'retries distinct probe ports after %s (%s collisions) without entering the proxy range',
    async (code, collisions) => {
      const originalListen = Server.prototype.listen;
      const ports: number[] = [];
      const listeners: Server[] = [];
      const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server, ...args: Parameters<Server['listen']>
      ) {
        ports.push(Number((args as unknown[])[0]));
        listeners.push(this);
        if (ports.length <= collisions) {
          queueMicrotask(() => this.emit('error', Object.assign(new Error(code), { code })));
          return this;
        }
        return Reflect.apply(originalListen, this, args);
      });
      try {
        await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({ ready: true });
        // A real runner may reject another randomly chosen port after the
        // injected collisions. Keep the production bound and uniqueness check.
        expect(ports.length).toBeGreaterThanOrEqual(collisions + 1);
        expect(ports.length).toBeLessThanOrEqual(5);
        expect(new Set(ports).size).toBe(ports.length);
        expect(ports.every((port) => port >= 1024 && port < 60080)).toBe(true);
        expect(listeners.every((server) => !server.listening)).toBe(true);
      } finally {
        listen.mockRestore();
        for (const server of listeners) if (server.listening) server.close();
      }
    },
  );

  it.runIf(process.platform === 'win32').each([
    ['EADDRINUSE', 5, '[wfp_probe_bind_failed]'],
    ['EMFILE', 1, 'EMFILE'],
  ] as const)('bounds probe binding failure %s and never launches verification', async (code, count, diagnostic) => {
    const ports: number[] = [];
    const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
      this: Server, ...args: Parameters<Server['listen']>
    ) {
      ports.push(Number((args as unknown[])[0]));
      queueMicrotask(() => this.emit('error', Object.assign(new Error(code), { code })));
      return this;
    });
    const probesBefore = capturedSyncSpawns.filter(({ args }) => args.includes('wfp')).length;
    try {
      await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
        ready: false,
        diagnostics: expect.arrayContaining([expect.stringContaining(diagnostic)]),
      });
      expect(ports).toHaveLength(count);
      expect(new Set(ports).size).toBe(count);
      expect(capturedSyncSpawns.filter(({ args }) => args.includes('wfp'))).toHaveLength(probesBefore);
    } finally {
      listen.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32').each(['blocked', 'connected', 'access_denied', 'timeout'] as const)(
    'keeps the probe listener live through verification and closes it after %s',
    async (outcome) => {
      windowsSandboxMock.wfpOutcome = outcome;
      const listeners: Server[] = [];
      const originalListen = Server.prototype.listen;
      const originalSpawn = vi.mocked(spawnSync).getMockImplementation()!;
      const listen = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
        this: Server, ...args: Parameters<Server['listen']>
      ) {
        listeners.push(this);
        return Reflect.apply(originalListen, this, args);
      });
      let verified = false;
      vi.mocked(spawnSync).mockImplementation((...args) => {
        if (Array.isArray(args[1]) && args[1].includes('wfp') && args[1].includes('verify')) {
          verified = true;
          expect(listeners.some((server) => server.listening)).toBe(true);
          const target = args[1][args[1].indexOf('--target') + 1];
          const activeAddress = listeners.find((server) => server.listening)?.address();
          expect(activeAddress).toMatchObject({ port: Number(target?.split(':')[1]) });
        }
        return Reflect.apply(originalSpawn, undefined, args);
      });
      try {
        await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
          ready: outcome === 'blocked',
        });
        expect(verified).toBe(true);
        expect(listeners.every((server) => !server.listening)).toBe(true);
      } finally {
        listen.mockRestore();
        vi.mocked(spawnSync).mockImplementation(originalSpawn);
        for (const server of listeners) if (server.listening) server.close();
      }
    },
  );

});

describe.skipIf(process.platform === 'win32')('POSIX ASRT Skill-script adapter', () => {

  it('checks the exact installed version and required JavaScript interpreter', async () => {
    await expect(doctorSandboxRuntime({ refresh: true })).resolves.toMatchObject({
      ready: true,
      version: KODAX_ASRT_VERSION,
      setupRequired: false,
    });
  });

  it('fails closed when configuration admits a script absent from the pinned Skill snapshot', async () => {
    const registry = await createRegistry();
    const snapshotRoot = path.join(tempRoots[0]!, 'snapshots');

    await expect(createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/missing.mjs'] },
      snapshotRoot,
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    })).rejects.toThrow(/has no script/i);
    await expect(readdir(snapshotRoot)).resolves.toEqual([]);
  });

  it('rejects call-time scripts outside the exact prepared admission', async () => {
    const registry = await createRegistry();
    const snapshotRoot = path.join(tempRoots[0]!, 'snapshots');
    const runner = await createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/hello.mjs'] },
      snapshotRoot,
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    });
    try {
      await expect(runner.run({
        skill: 'demo', script: 'scripts/other.mjs', args: [], inputs: [], outputs: [],
      }, {
        workspaceRoot: tempRoots[0]!,
      })).rejects.toThrow(/not admitted/i);
    } finally {
      await runner.dispose();
    }
  });

  it('runs one exact admission with a clean broker contract and promotes declared output', async () => {
    const registry = await createRegistry();
    const root = tempRoots[0]!;
    const runner = await createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/hello.mjs'] },
      snapshotRoot: path.join(root, 'snapshots'),
      workspaceAccess: 'write',
      network: { mode: 'allowlist', origins: ['https://reports.example.com'] },
    });
    try {
      await expect(runner.run({
        skill: 'demo', script: 'scripts/hello.mjs', args: [], inputs: [],
        outputs: [{ path: 'report.txt', target: 'result/report.txt' }],
      }, { workspaceRoot: root })).resolves.toBe(JSON.stringify({
        stdout: 'sandbox output', outputs: [path.join('result', 'report.txt')],
      }));
      expect(readFileSync(path.join(root, 'result', 'report.txt'), 'utf8')).toBe('report');
      const request = capturedBrokerRequests.at(-1) as {
        readonly config: {
          readonly filesystem: {
            readonly allowRead: readonly string[];
            readonly denyWrite: readonly string[];
          };
          readonly windows?: {
            readonly srtWin?: { readonly path?: string };
          };
        };
      };
      const runnerDirectory = request.config.filesystem.allowRead.find(
        (entry) => entry.includes(path.join('sandbox-runtime', 'runner')),
      );
      if (process.platform === 'win32') {
        expect(runnerDirectory).toBeDefined();
        expect(request.config.filesystem.allowRead).toContain(path.dirname(process.execPath));
        expect(request.config.filesystem.denyWrite).toEqual([]);
        expect(request.config.windows?.srtWin?.path).toBe(
          path.join(runnerDirectory!, 'srt-win.exe'),
        );
      } else {
        expect(runnerDirectory).toBeUndefined();
        expect(request.config.windows).toBeUndefined();
      }
    } finally {
      await runner.dispose();
    }
  });

  it('enforces argument, mapping, cancellation, and workspace-access bounds before execution', async () => {
    const registry = await createRegistry();
    const root = tempRoots[0]!;
    const runner = await createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/hello.mjs'] },
      snapshotRoot: path.join(root, 'snapshots'),
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    });
    const base = { skill: 'demo', script: 'scripts/hello.mjs', args: [], inputs: [], outputs: [] };
    try {
      await expect(runner.run({ ...base, args: Array.from({ length: 65 }, () => 'x') }, {
        workspaceRoot: root,
      })).rejects.toThrow(/arguments exceed/i);
      await expect(runner.run({
        ...base, inputs: Array.from({ length: 33 }, (_, index) => ({ path: `input-${index}` })),
      }, { workspaceRoot: root })).rejects.toThrow(/file mappings exceed/i);
      await expect(runner.run({ ...base, inputs: [{ path: 'input.txt' }] }, {
        workspaceRoot: root,
      })).rejects.toThrow(/require workspace read/i);
      const controller = new AbortController();
      controller.abort(new Error('cancelled by caller'));
      await expect(runner.run(base, {
        workspaceRoot: root, signal: controller.signal,
      })).rejects.toThrow(/cancelled by caller/i);
    } finally {
      await runner.dispose();
    }
  });

  it('rejects sensitive, escaping, existing, and over-quota workspace outputs', async () => {
    const registry = await createRegistry();
    const root = tempRoots[0]!;
    const inputPath = path.join(root, 'input.txt');
    await writeFile(inputPath, 'input', 'utf8');
    const runner = await createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/hello.mjs'] },
      snapshotRoot: path.join(root, 'snapshots'),
      workspaceAccess: 'write',
      workspaceByteLimit: 1,
      network: { mode: 'deny' },
    });
    const base = { skill: 'demo', script: 'scripts/hello.mjs', args: [], outputs: [] };
    try {
      await expect(runner.run({ ...base, inputs: [{ path: '../outside.txt' }] }, {
        workspaceRoot: root,
      })).rejects.toThrow(/safe relative path/i);
      await expect(runner.run({ ...base, inputs: [{ path: '.env' }] }, {
        workspaceRoot: root,
      })).rejects.toThrow();
      await expect(runner.run({
        ...base, inputs: [{ path: 'input.txt', as: '../escape.txt' }],
      }, { workspaceRoot: root })).rejects.toThrow(/safe relative path/i);
      await expect(runner.run({
        ...base, inputs: [], outputs: [{ path: 'report.txt', target: 'result/report.txt' }],
      }, { workspaceRoot: root })).rejects.toThrow(/byte quota/i);
    } finally {
      await runner.dispose();
    }
  });

  it('rejects unsafe admission paths and unsupported script types', async () => {
    const registry = await createRegistry('notes.txt');
    const root = tempRoots[0]!;
    await expect(createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['../notes.txt'] },
      snapshotRoot: path.join(root, 'bad-snapshots'),
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    })).rejects.toThrow(/safe relative path/i);
    const runner = await createAsrtSkillScriptRunner({
      registry,
      admissions: { demo: ['scripts/notes.txt'] },
      snapshotRoot: path.join(root, 'snapshots'),
      workspaceAccess: 'none',
      network: { mode: 'deny' },
    });
    try {
      await expect(runner.run({
        skill: 'demo', script: 'scripts/notes.txt', args: [], inputs: [], outputs: [],
      }, { workspaceRoot: root })).rejects.toThrow(/unsupported admitted/i);
    } finally {
      await runner.dispose();
    }
  });

  it('runs the standalone broker entry with the same pinned request shape', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-broker-test-'));
    tempRoots.push(root);
    const requestFile = path.join(root, 'request.json');
    const observationFile = path.join(root, 'observation.json');
    const sensitiveRead = path.join(os.homedir(), '.ssh');
    await writeFile(requestFile, JSON.stringify({
      config: {
        network: {
          allowedDomains: [], deniedDomains: [], strictAllowlist: true,
          allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
        },
        filesystem: { denyRead: [sensitiveRead], allowRead: [], allowWrite: [], denyWrite: [] },
      },
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      env: { REPORT_FORMAT: 'pdf' },
      endpoints: [],
      observationBackend: sandboxRuntimeCapability().backend,
      observationFile,
    }), 'utf8');
    await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(0);
    expect(JSON.parse(readFileSync(observationFile, 'utf8'))).toMatchObject({
      state: 'applied',
      backend: sandboxRuntimeCapability().backend,
    });
    if (process.platform === 'win32') {
      const childArgv = capturedSpawnArgv.at(-1) ?? [];
      expect(childArgv).toContain('--env');
      expect(childArgv).toContain('REPORT_FORMAT=pdf');
      expect(capturedSandboxWrapConfigs.at(-1)).toMatchObject({
        filesystem: {
          denyRead: [sensitiveRead],
          allowRead: [],
          allowWrite: [],
        },
      });
    } else {
      expect(capturedSpawnEnvironments.at(-1)).toMatchObject({
        REPORT_FORMAT: 'pdf',
      });
    }
  });

  it('reports pre-start unavailability without directly replaying on the host', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-broker-fallback-'));
    tempRoots.push(root);
    const requestFile = path.join(root, 'request.json');
    const observationFile = path.join(root, 'observation.json');
    await writeFile(requestFile, JSON.stringify({
      config: {
        network: {
          allowedDomains: [], deniedDomains: [], strictAllowlist: false,
          allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
        },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
      },
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      env: { KODAX_FALLBACK_VISIBLE: 'yes' },
      endpoints: [],
      fallbackToNormalExecution: true,
      observationFile,
    }), 'utf8');
    sandboxInitialize.mockRejectedValueOnce(new Error('backend initialization failed'));

    await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(1);
    expect(capturedSpawnArgv.filter(
      (argv) => JSON.stringify(argv) === JSON.stringify([process.execPath, '--version']),
    )).toHaveLength(0);
    expect(JSON.parse(readFileSync(observationFile, 'utf8'))).toMatchObject({
      version: 1,
      state: 'not_started',
      diagnostic: 'backend initialization failed',
    });
  });

  it(
    'does not replay when a spawned wrapper exits without target attestation',
    async () => {
      const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-attestation-fallback-'));
      tempRoots.push(root);
      const requestFile = path.join(root, 'request.json');
      const observationFile = path.join(root, 'observation.json');
      await writeFile(requestFile, JSON.stringify({
        config: {
          network: {
            allowedDomains: [], deniedDomains: [], strictAllowlist: false,
            allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
          },
          filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
        },
        command: process.execPath,
        args: ['--version'],
        cwd: root,
        env: {},
        endpoints: [],
        fallbackToNormalExecution: true,
        observationFile,
      }), 'utf8');
      sandboxWrapper.mode = 'missing';

      await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(125);
      expect(capturedSpawnArgv.filter(
        (argv) => JSON.stringify(argv) === JSON.stringify([process.execPath, '--version']),
      )).toHaveLength(0);
      await expect(readFile(observationFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    },
  );

  it('reports wrapper pre-start failure without directly replaying on the host', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-wrapper-spawn-fallback-'));
    tempRoots.push(root);
    const requestFile = path.join(root, 'request.json');
    const observationFile = path.join(root, 'observation.json');
    await writeFile(requestFile, JSON.stringify({
      config: {
        network: {
          allowedDomains: [], deniedDomains: [], strictAllowlist: false,
          allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
        },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
      },
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      env: {},
      endpoints: [],
      fallbackToNormalExecution: true,
      observationFile,
    }), 'utf8');
    sandboxWrapper.mode = 'spawn_error';

    await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(1);
    expect(capturedSpawnArgv.filter(
      (argv) => JSON.stringify(argv) === JSON.stringify([process.execPath, '--version']),
    )).toHaveLength(0);
    expect(JSON.parse(readFileSync(observationFile, 'utf8'))).toMatchObject({
      version: 1,
      state: 'not_started',
    });
  });

  it('drains target attestation before deciding whether fallback is safe', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-attestation-race-'));
    tempRoots.push(root);
    const requestFile = path.join(root, 'request.json');
    const observationFile = path.join(root, 'observation.json');
    await writeFile(requestFile, JSON.stringify({
      config: {
        network: {
          allowedDomains: [], deniedDomains: [], strictAllowlist: false,
          allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
        },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [root], denyWrite: [] },
      },
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      env: {},
      endpoints: [],
      fallbackToNormalExecution: true,
      observationBackend: sandboxRuntimeCapability().backend,
      observationFile,
    }), 'utf8');
    sandboxWrapper.mode = 'late_marker';

    await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(0);
    expect(capturedSpawnArgv).not.toContainEqual([process.execPath, '--version']);
    expect(JSON.parse(readFileSync(observationFile, 'utf8'))).toMatchObject({
      state: 'applied',
      backend: sandboxRuntimeCapability().backend,
    });
  });

  it('does not re-inject host secrets into a POSIX broker child environment', async () => {
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-asrt-broker-env-test-'));
    tempRoots.push(root);
    const requestFile = path.join(root, 'request.json');
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    process.env.KODAX_HOST_ONLY_SECRET = 'must-not-reach-sandbox';
    await writeFile(requestFile, JSON.stringify({
      config: {
        network: {
          allowedDomains: [], deniedDomains: [], strictAllowlist: true,
          allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
        },
        filesystem: { denyRead: [], allowRead: [], allowWrite: [], denyWrite: [] },
      },
      command: '/usr/bin/node',
      args: ['--version'],
      cwd: root,
      env: { KODAX_CHILD_VISIBLE: 'yes' },
      endpoints: [],
    }), 'utf8');
    try {
      Object.defineProperty(process, 'platform', { configurable: true, value: 'linux' });
      await expect(runAsrtBrokerProcess(requestFile)).resolves.toBe(0);
      const childEnvironment = capturedSpawnEnvironments.at(-1);
      expect(childEnvironment?.KODAX_CHILD_VISIBLE).toBe('yes');
      expect(childEnvironment?.KODAX_HOST_ONLY_SECRET).toBeUndefined();
      expect(Object.keys(childEnvironment ?? {})).toEqual(['KODAX_CHILD_VISIBLE']);
    } finally {
      delete process.env.KODAX_HOST_ONLY_SECRET;
      if (platformDescriptor !== undefined) {
        Object.defineProperty(process, 'platform', platformDescriptor);
      }
    }
  });

  it.each([
    {
      name: 'timeout',
      mode: 'silent' as const,
      options: { timeoutMs: 10 },
      expected: /exceeded its 10 ms timeout/i,
    },
    {
      name: 'output overflow',
      mode: 'overflow' as const,
      options: { maxOutputBytes: 1 },
      expected: /output exceeded 1 bytes/i,
    },
  ])('force-terminates a broker that ignores SIGTERM after $name', async ({
    mode,
    options,
    expected,
  }) => {
    stubbornBroker.mode = mode;
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: os.tmpdir(),
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
      ...options,
    })).rejects.toThrow(expected);
  });

  it.runIf(process.platform !== 'win32')(
    'rejects POSIX shell write roots that overlap trusted text native state before spawn', async () => {
    const spawnCount = capturedSpawnArgv.length;
    const [protectedRoot] = trustedTextNativeArtifactStateRoots();
    if (protectedRoot === undefined) throw new Error('expected a protected native text root');

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: path.dirname(protectedRoot),
      filesystem: { allowRead: [], allowWrite: [path.basename(protectedRoot)] },
      network: { mode: 'deny' },
    })).rejects.toThrow(/protected native text state/i);
    expect(capturedSpawnArgv).toHaveLength(spawnCount);
    },
  );

  it.runIf(process.platform !== 'win32').each([
    ['the exact protected root', (protectedRoot: string) => protectedRoot],
    ['a broad filesystem ancestor', (protectedRoot: string) => path.parse(protectedRoot).root],
  ])(
    'rejects POSIX shell read carve-back through %s', async (_name, readRoot) => {
    const spawnCount = capturedSpawnArgv.length;
    const [protectedRoot] = trustedTextNativeArtifactStateRoots();
    if (protectedRoot === undefined) throw new Error('expected a protected native text root');

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: os.tmpdir(),
      filesystem: { allowRead: [readRoot(protectedRoot)], allowWrite: [] },
      network: { mode: 'deny' },
    })).rejects.toThrow(/protected native text state/i);
    expect(capturedSpawnArgv).toHaveLength(spawnCount);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'canonicalizes a POSIX symlink ancestor before checking a missing write leaf', async () => {
    const spawnCount = capturedSpawnArgv.length;
    const [protectedRoot] = trustedTextNativeArtifactStateRoots();
    if (protectedRoot === undefined) throw new Error('expected a protected native text root');
    await mkdir(protectedRoot, { recursive: true, mode: 0o700 });
    const root = await createTestDirectory(path.join(os.tmpdir(), 'kodax-protected-state-alias-'));
    tempRoots.push(root);
    const alias = path.join(root, 'alias');
    await symlink(protectedRoot, alias, 'dir');

    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: root,
      filesystem: { allowRead: [], allowWrite: [path.join('alias', 'missing')] },
      network: { mode: 'deny' },
    })).rejects.toThrow(/protected native text state/i);
    expect(capturedSpawnArgv).toHaveLength(spawnCount);
    },
  );

  it.runIf(process.platform !== 'win32')(
    'forces trusted text native state into POSIX shell read and write denies', async () => {
    await expect(runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: os.tmpdir(),
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
    })).resolves.toMatchObject({ status: 'completed', sandboxed: true });

    const request = capturedBrokerRequests.at(-1) as {
      readonly config: {
        readonly filesystem: {
          readonly denyRead: readonly string[];
          readonly denyWrite: readonly string[];
        };
      };
    };
    for (const protectedRoot of trustedTextNativeArtifactStateRoots()) {
      expect(request.config.filesystem.denyRead).toContain(protectedRoot);
      expect(request.config.filesystem.denyWrite).toContain(protectedRoot);
    }
    },
  );

  it.runIf(process.platform !== 'win32')(
    'reports a proven pre-target POSIX backend failure as unavailable',
    async () => {
      sandboxWrapper.mode = 'not_started';

      await expect(runKodaXSandboxed({
        command: process.execPath,
        args: ['--version'],
        cwd: os.tmpdir(),
        filesystem: { allowRead: [], allowWrite: [] },
        network: { mode: 'deny' },
      })).resolves.toMatchObject({
        status: 'unavailable',
        sandboxed: false,
        reason: 'backend_launch_failed',
        diagnostic: expect.stringContaining('proven not to have started'),
        doctor: { ready: false, setupRequired: true },
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'never accepts an ordinary-permission fallback as a sandboxed SDK completion',
    async () => {
      sandboxWrapper.mode = 'fallback';

      await expect(runKodaXSandboxed({
        command: process.execPath,
        args: ['--version'],
        cwd: os.tmpdir(),
        filesystem: { allowRead: [], allowWrite: [] },
        network: { mode: 'deny' },
      })).resolves.toMatchObject({
        status: 'execution_uncertain',
        sandboxed: false,
        reason: 'attestation_failed',
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'reports missing or mismatched broker control as execution-uncertain',
    async () => {
      for (const mode of [
        'missing',
        'control_missing',
        'control_oversized',
        'control_error',
        'wrong_invocation',
      ] as const) {
        sandboxWrapper.mode = mode;
        await expect(runKodaXSandboxed({
          command: process.execPath,
          args: ['--version'],
          cwd: os.tmpdir(),
          filesystem: { allowRead: [], allowWrite: [] },
          network: { mode: 'deny' },
        })).resolves.toMatchObject({
          status: 'execution_uncertain',
          sandboxed: false,
          reason: 'attestation_failed',
          diagnostic: expect.any(String),
        });
      }
    },
  );

  it('force-terminates a broker that ignores cancellation', async () => {
    stubbornBroker.mode = 'silent';
    const controller = new AbortController();
    const running = runKodaXSandboxed({
      command: process.execPath,
      args: ['--version'],
      cwd: os.tmpdir(),
      filesystem: { allowRead: [], allowWrite: [] },
      network: { mode: 'deny' },
      signal: controller.signal,
    });
    controller.abort(new Error('cancelled by SDK caller'));
    await expect(running).rejects.toThrow(/cancelled by SDK caller/i);
  });
});

async function preparedSandboxReadRoots(workspaceRoot: string, toolCallId: string) {
  const sandbox = createAsrtShellSandbox({ workspaceRoot, shouldSandbox: () => true });
  const invocation = await sandbox.prepare({
    toolCallId, toolInput: { command: 'git status' }, command: 'git status',
    cwd: workspaceRoot, env: { PATH: process.env.PATH },
  });
  try {
    if (!invocation) throw new Error('Expected a native invocation.');
    return preparedWindowsFilesystem(invocation.args).allowRead;
  } finally {
    await invocation?.cleanup();
  }
}

function preparedWindowsFilesystem(args: readonly string[]): { allowRead: string[]; denyWrite: string[] } {
  const requestFile = args.at(-1);
  if (!requestFile) throw new Error('Expected the native V2 request file.');
  const request: unknown = JSON.parse(readFileSync(requestFile, 'utf8'));
  if (!request || typeof request !== 'object') throw new Error('Invalid native V2 request.');
  const allowRead: unknown = Reflect.get(request, 'allowRead');
  const denyWrite: unknown = Reflect.get(request, 'denyWrite');
  if (!Array.isArray(allowRead) || !allowRead.every((root): root is string => typeof root === 'string')
    || !Array.isArray(denyWrite) || !denyWrite.every((root): root is string => typeof root === 'string')) {
    throw new Error('Expected native V2 read and write-denial roots.');
  }
  return { allowRead, denyWrite };
}
