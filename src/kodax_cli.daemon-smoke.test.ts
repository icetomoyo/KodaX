import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  killChildProcessTree,
  killPidTree,
  rememberChildProcessTree,
} from '@kodax-ai/agent';
import { createMcpTestServerFixture } from '../packages/agent/src/capabilities/mcp/test-helpers.js';
import { readA2AIntegration, setA2AServerConfig } from '@kodax-ai/host/internal/a2a/config';

import { getKodaXRuntimeOwnerState } from "../tests/runtime-fixture.js";

import { launchLocalHost } from '@kodax-ai/host/internal/host-launcher';
import { connectHostRpc, type HostRpcClient } from '@kodax-ai/host/internal/host-protocol/client';
import { createRequestId } from '@kodax-ai/host/host-client';
import { ensureKodaXHostClient } from '@kodax-ai/host/internal/local-host-client';
import {
  ensureRuntimeDaemonProcess,
  RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
  runtimeDaemonBootstrapLogPath,
} from '@kodax-ai/host/internal/runtime-daemon/process';
import {
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonShutdownOutcome,
  readRuntimeDaemonState,
  readRuntimeDaemonToken,
  releaseRuntimeDaemonOwnership,
  resolveRuntimeDaemonPaths,
  resolveRuntimeDaemonPathsFromConfigHome,
  RUNTIME_HOST_SLOT,
  tryAcquireRuntimeDaemonLock,
  writeRuntimeDaemonState,
} from '@kodax-ai/host/internal/runtime-daemon/state';
import {
  isRuntimeDaemonPidAlive,
  observeRuntimeDaemonHealth,
  runtimeDaemonEndpointFromState,
} from '@kodax-ai/host/internal/runtime-daemon/lifecycle';
import { dialRuntimeDaemonHostRpc } from '@kodax-ai/host/internal/runtime-daemon/transport';

const tempRoots: string[] = [];
const DEFAULT_NODE_PROCESS_TIMEOUT_MS = 90_000;
// Allow a real SDK client to attach under CI scheduling load. Tests below
// still wait past this entire interval when checking retention or idle exit.
const CONNECTED_HOST_IDLE_FIXTURE_MS = 5_000;

afterEach(async () => {
  for (const dir of tempRoots.splice(0)) {
    await stopDaemonBestEffort(dir);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('daemon CLI smoke', () => {
  it('keeps child bootstrap output bounded before the daemon becomes ready', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-bootstrap-bound-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const start = runDaemonCommand(
      [
        'start',
        '--home',
        homeDir,
        '--provider',
        'mock-provider',
        '--timeout-ms',
        '30000',
        '--json',
      ],
      {
        KODAX_INTERNAL_DAEMON_TEST_BOOTSTRAP_BYTES: String(
          RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES * 3,
        ),
        KODAX_INTERNAL_DAEMON_TEST_READY_DELAY_MS: '1000',
      },
    );

    await waitForHealthyDaemonStatus(paths, 'starting');
    expect(fs.statSync(runtimeDaemonBootstrapLogPath(paths)).size).toBeLessThanOrEqual(
      RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
    );
    await expect(start).resolves.toMatchObject({ started: true, health: 'ready' });
    expect(fs.statSync(runtimeDaemonBootstrapLogPath(paths)).size).toBeLessThanOrEqual(
      RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES,
    );
  }, 90_000);

  it('kills a timed-out node process tree', async () => {
    const markerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-node-timeout-'));
    const markerFile = path.join(markerDir, 'nested-pid.txt');
    const script = [
      'const { spawn } = require("node:child_process");',
      'const fs = require("node:fs");',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"],',
      '{ stdio: "ignore", windowsHide: true });',
      `fs.writeFileSync(${JSON.stringify(markerFile)}, String(child.pid));`,
      'setInterval(() => {}, 1000);',
    ].join(' ');
    let nestedPid: number | undefined;

    try {
      await expect(runNodeProcess(['-e', script], {}, 250))
        .rejects.toThrow('timed out after 250ms');
      await waitForFile(markerFile);
      nestedPid = Number(fs.readFileSync(markerFile, 'utf8'));
      expect(Number.isInteger(nestedPid) && nestedPid > 0).toBe(true);
      await waitForDaemonPidExit(nestedPid, 10_000);
    } finally {
      if (nestedPid !== undefined && isRuntimeDaemonPidAlive(nestedPid)) {
        await killPidTree(nestedPid);
      }
      fs.rmSync(markerDir, { recursive: true, force: true });
    }
  }, 15_000);

  it('uses an arbitrary KODAX_HOME for default daemon ownership and A2A mutation', async () => {
    const configHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-config-home-'));
    const profile = RUNTIME_HOST_SLOT;
    const env = { KODAX_HOME: configHome };
    const integrationDir = path.join(configHome, 'integrations');
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(
      path.join(integrationDir, 'a2a.json'),
      JSON.stringify({ version: 2, agents: {} }),
      'utf8',
    );
    try {
      await expect(runDaemonCommand([
        'start', '--provider', 'mock-provider',
        '--timeout-ms', '30000', '--json',
      ], env)).resolves.toMatchObject({ started: true, health: 'ready' });

      const paths = resolveRuntimeDaemonPathsFromConfigHome(configHome, profile);
      expect(JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'))).toMatchObject({
        profile,
        configHome: path.resolve(configHome),
        status: 'ready',
      });
      await runKodaXCommand([
        'a2a', 'add', 'configured', 'https://agents.example.com/card',
        '--disabled', '--no-test', '--effect', 'none',
      ], env);
      expect(JSON.parse(fs.readFileSync(path.join(integrationDir, 'a2a.json'), 'utf8')))
        .toMatchObject({ agents: { configured: { enabled: false } } });
      await expect(runDaemonCommand(['status', '--json'], env))
        .resolves.toMatchObject({ health: 'ready', stateFile: paths.stateFile });
    } finally {
      await runDaemonCommand([
        'stop', '--timeout-ms', '30000', '--force', '--json',
      ], env).catch(() => undefined);
      fs.rmSync(configHome, { recursive: true, force: true });
    }
  }, 90_000);

  it('does not become ready before initial A2A reconciliation completes', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-a2a-fence-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    let releaseCard: (() => void) | undefined;
    let observeCardRequest: (() => void) | undefined;
    let cardPort: number | undefined;
    let clientPromise: ReturnType<typeof ensureKodaXHostClient> | undefined;
    const cardRequest = new Promise<void>((resolve) => { observeCardRequest = resolve; });
    const cardRelease = new Promise<void>((resolve) => { releaseCard = resolve; });
    const cardServer = createServer(async (request, response) => {
      if (request.url !== '/.well-known/agent-card.json') {
        response.writeHead(404).end();
        return;
      }
      observeCardRequest?.();
      await cardRelease;
      if (cardPort === undefined) throw new Error('Card server port is unavailable.');
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        name: 'Startup Fence Agent',
        description: 'Delayed Agent Card used to verify daemon readiness fencing.',
        version: '1.0.0',
        supportedInterfaces: [{
          url: `http://127.0.0.1:${cardPort}/a2a`,
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
        }],
        capabilities: {},
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
        skills: [],
      }));
    });
    await new Promise<void>((resolve, reject) => {
      cardServer.once('error', reject);
      cardServer.listen(0, '127.0.0.1', resolve);
    });
    try {
      const address = cardServer.address();
      if (address === null || typeof address === 'string') throw new Error('Card server address is unavailable.');
      cardPort = address.port;
      const configDir = path.join(homeDir, '.kodax', 'integrations');
      fs.mkdirSync(configDir, { recursive: true });
      fs.writeFileSync(path.join(configDir, 'a2a.json'), JSON.stringify({
        version: 2,
        agents: {
          delayed: {
            cardUrl: `http://127.0.0.1:${address.port}/.well-known/agent-card.json`,
            enabled: true,
            effect: 'read',
          },
        },
      }), 'utf8');

      const start = runDaemonCommand([
        'start', '--home', homeDir,
        '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
      ]);
      await Promise.race([
        cardRequest,
        start.then(() => {
          throw new Error('Daemon start completed before initial A2A discovery began.');
        }),
      ]);
      const paths = resolveRuntimeDaemonPaths(homeDir, profile);
      const startingOwner = readRuntimeDaemonLockOwner(paths.lockFile);
      expect(startingOwner).toMatchObject({ kind: 'daemon' });
      expect(fs.existsSync(paths.stateFile)).toBe(false);
      // Keep actual discovery pending while both callers attempt to attach.
      // A fixed ready-delay window can expire before the assertions run.

      const descriptorMarker = path.join(homeDir, 'initial-missing-descriptor.txt');
      const concurrentStart = runDaemonCommand([
        'start', '--home', homeDir,
        '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
      ], {
        NODE_OPTIONS: `--import=${pathToFileURL(path.join(process.cwd(), 'tests/daemon-startup-observer.mjs')).href}`,
        KODAX_TEST_DAEMON_DESCRIPTOR_FILE: paths.stateFile,
        KODAX_TEST_DAEMON_DESCRIPTOR_MARKER: descriptorMarker,
      });
      clientPromise = ensureKodaXHostClient({
        client: { name: 'a2a-fence-follower', version: '1.0.0' },
        homeDir,
        daemonStartupTimeoutMs: 30_000,
      });
      let concurrentStartSettled = false;
      let runtimeSettled = false;
      void concurrentStart.then(
        () => { concurrentStartSettled = true; },
        () => { concurrentStartSettled = true; },
      );
      void clientPromise.then(
        () => { runtimeSettled = true; },
        () => { runtimeSettled = true; },
      );
      await Promise.race([
        waitForFile(descriptorMarker),
        concurrentStart.then(() => { throw new Error('Concurrent start settled before initial A2A reconciliation completed.'); }),
      ]);
      expect(concurrentStartSettled).toBe(false);
      expect(runtimeSettled).toBe(false);

      releaseCard?.();
      const [first, second, client] = await Promise.all([start, concurrentStart, clientPromise]);
      // Reporting a new start must not be confused with actually replacing the
      // owner that was reconciling before either follower could attach.
      expect(first).toMatchObject({ state: { runtimeId: startingOwner!.runtimeId, pid: startingOwner!.pid } });
      expect(second).toMatchObject({ state: { runtimeId: startingOwner!.runtimeId, pid: startingOwner!.pid } });
      expect(client.handshake.host.id).toBe(startingOwner!.runtimeId);
      expect(first).toMatchObject({ started: true, health: 'ready' });
      expect(second).toMatchObject({
        started: false,
        reason: 'already_running',
        state: { status: 'ready' },
      });
      expect(JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'))).toMatchObject({
        configHome: path.resolve(homeDir, '.kodax'),
      });
      // Initial reconciliation already registered the configured Agent when the follower attached.
      expect((await client.call('agent.registration.list', {})).items).toEqual([
        expect.objectContaining({ agentId: 'external:delayed', enabled: true }),
      ]);
      client.close();
      await client.closed;
      clientPromise = undefined;
      await expect(runDaemonCommand([
        'stop', '--home', homeDir,
        '--timeout-ms', '30000', '--json',
      ])).resolves.toMatchObject({ stopped: true, health: 'stopped' });
      await waitForDaemonState(profile, homeDir, false);
    } finally {
      releaseCard?.();
      // A failed CLI assertion must not leave the SDK follower attached and
      // turn the real failure into a connected_clients cleanup rejection.
      if (clientPromise) await clientPromise.then(client => client.close(), () => undefined);
      await new Promise<void>((resolve, reject) => {
        cardServer.close((error) => error ? reject(error) : resolve());
      });
    }
  }, 90_000);

  it('binds foreground daemon A2A config to --home and degrades an invalid domain safely', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-a2a-home-'));
    const ambientHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-a2a-ambient-'));
    tempRoots.push(homeDir, ambientHome);
    const profile = RUNTIME_HOST_SLOT;
    const homeConfigDir = path.join(homeDir, '.kodax', 'integrations');
    const ambientConfigHome = path.join(ambientHome, 'custom-config-home');
    fs.mkdirSync(homeConfigDir, { recursive: true });
    fs.mkdirSync(path.join(ambientConfigHome, 'integrations'), { recursive: true });
    fs.writeFileSync(path.join(homeConfigDir, 'a2a.json'), JSON.stringify({
      version: 2,
      agents: {
        invalid: {
          cardUrl: 'https://agents.example.com/.well-known/agent-card.json',
          enabled: true,
          effect: 'invalid',
        },
      },
    }), 'utf8');
    fs.writeFileSync(
      path.join(ambientConfigHome, 'integrations', 'a2a.json'),
      JSON.stringify({ version: 2, agents: {} }),
      'utf8',
    );

    let stderr = '';
    let stdout = '';
    // Through the bootstrap, as the kodax command runs: it points the data root at --home.
    const child = spawn(process.execPath, [
      '--import', 'tsx', path.join(process.cwd(), 'src', 'kodax_bootstrap.ts'),
      'host', 'serve', '--home', homeDir,
      '--provider', 'mock-provider',
    ], {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, KODAX_HOME: ambientConfigHome, KODAX_TRACING: '0' },
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    try {
      await waitForHealthyDaemonStatus(paths, 'ready');
      // Run by an operator, the Host prints its log to stdout as JSON lines, for a container's collector.
      await vi.waitFor(() => expect(stdout.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line) as { message: string }))
        .toContainEqual(expect.objectContaining({ level: 'info', message: 'Runtime daemon ready.' })));
      const client = await connectRunningHost(homeDir, 'a2a-home-inspector');
      try {
        await expect(client.request('host.get')).resolves.toMatchObject({
          integrations: {
            state: 'degraded',
            domains: expect.arrayContaining([
              expect.objectContaining({
                domain: 'a2a',
                path: path.join(homeConfigDir, 'a2a.json'),
                source: 'user',
                diagnostic: expect.objectContaining({ code: 'invalid-config' }),
              }),
            ]),
          },
        });
      } finally {
        client.close();
        await client.closed;
      }
      expect(stderr).toMatch(/Integration configuration is invalid/i);
      const stop = await runDaemonCommand([
        'stop', '--home', homeDir,
        '--timeout-ms', '30000', '--json',
      ]);
      if (process.platform === 'win32') {
        expect(stop).toMatchObject({
          stopped: false,
          reason: 'cleanup_unverified',
        });
        expect(String(stop.error)).toMatch(/containment metadata is unavailable/i);
        if (child.exitCode === null && child.signalCode === null) {
          await killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 });
        }
      } else {
        expect(stop).toMatchObject({ stopped: true });
      }
      const exitCode = child.exitCode ?? await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', resolve);
      });
      expect(exitCode).toBe(0);
    } finally {
      if (isRuntimeDaemonPidAlive(child.pid ?? -1)) {
        await killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 });
      }
    }
    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);
  }, 90_000);

  it('hosts A2A serving inside the Runtime daemon Host from bootstrap listen config (T21)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-a2a-hosted-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const probe = createServer();
    await new Promise<void>((resolve, reject) => {
      probe.once('error', reject);
      probe.listen(0, '127.0.0.1', resolve);
    });
    const address = probe.address();
    if (address === null || typeof address === 'string') throw new Error('Probe address unavailable.');
    const listenPort = address.port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const configDir = path.join(homeDir, '.kodax', 'integrations');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'a2a.json'), JSON.stringify({
      version: 2,
      agents: {},
      server: {
        execution: { kind: 'runtime-default' },
        published: {
          name: 'Hosted KodaX Agent',
          description: 'Served by the daemon Host itself.',
          version: '1.0.0',
          skills: [],
          inputModes: ['text/plain'],
          outputModes: ['text/plain'],
        },
        listen: { hostname: '127.0.0.1', port: listenPort },
        authentication: {
          type: 'bearer-env',
          tokenEnv: 'KODAX_TEST_HOSTED_A2A_TOKEN',
          principalId: 'hosted-caller',
        },
        dataDir: path.join(homeDir, '.kodax', 'a2a-tasks'),
      },
    }), 'utf8');

    const child = spawn(process.execPath, [
      '--import', 'tsx', path.join(process.cwd(), 'src', 'kodax_bootstrap.ts'),
      'host', 'serve', '--home', homeDir,
      '--provider', 'mock-provider',
      '--orphan-exit-ms', '150',
    ], {
      cwd: process.cwd(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        KODAX_TEST_HOSTED_A2A_TOKEN: 'hosted-secret',
        KODAX_TRACING: '0',
      },
    });
    // The serving Host writes stderr continuously; drain it so a full pipe
    // buffer cannot stall the child.
    let bootstrapError = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      bootstrapError = (bootstrapError + chunk.toString('utf8')).slice(-RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES);
    });
    const baseUrl = `http://127.0.0.1:${listenPort}`;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    try {
      try { await waitForHealthyDaemonStatus(paths, 'ready'); }
      catch (error: unknown) {
        throw new Error(`${String(error)}; hosted A2A exit=${child.exitCode}, signal=${child.signalCode}; ${bootstrapError}`, { cause: error });
      }

      await new Promise((resolve) => setTimeout(resolve, 500));
      const servingPid = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { pid: number };
      // A client that wants an idle-exit Host attaches to the serving one, which tells it that serving keeps it up.
      const idleClient = await ensureKodaXHostClient({
        client: { name: 'hosted-a2a-idle-client', version: '1.0.0' }, homeDir, exitWhenIdle: true,
      });
      expect(idleClient.handshake.retention).toBe('service');
      idleClient.close();
      await idleClient.closed;
      // Past the 150 ms orphan exit: serving, not a client, keeps the Host alive.
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      expect((JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { pid: number }).pid).toBe(servingPid.pid);
      expect(isRuntimeDaemonPidAlive(servingPid.pid)).toBe(true);
      const card = await fetch(`${baseUrl}/.well-known/agent-card.json`);
      expect(card.status).toBe(200);
      const cardBody = await card.json() as { readonly name: string };
      expect(cardBody.name).toBe('Hosted KodaX Agent');

      const unauthenticated = await fetch(`${baseUrl}/a2a`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'a2a-version': '1.0' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'hosted-auth', method: 'SendMessage',
          params: {
            message: {
              messageId: 'hosted-message', role: 'ROLE_USER', parts: [{ text: 'hello' }],
            },
            configuration: { returnImmediately: true },
          },
        }),
      });
      expect(unauthenticated.status).toBe(401);

      const admitted = await fetch(`${baseUrl}/a2a`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer hosted-secret',
          'content-type': 'application/json',
          'a2a-version': '1.0',
        },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 'hosted-send', method: 'SendMessage',
          params: {
            message: {
              messageId: 'hosted-message', role: 'ROLE_USER', parts: [{ text: 'hello' }],
            },
            configuration: { returnImmediately: true },
          },
        }),
      });
      expect(admitted.status).toBe(200);
      const admittedBody = await admitted.json() as {
        readonly result?: { readonly task?: { readonly id: string; readonly status?: { readonly state: string } } };
      };
      expect(admittedBody.result?.task?.id).toBeDefined();

      // Hot publication fields apply live on the serving Host.
      const configHomeDir = path.join(homeDir, '.kodax');
      const servingConfig = readA2AIntegration(configHomeDir).document.server;
      if (!servingConfig) throw new Error('Hosted A2A server block disappeared.');
      setA2AServerConfig(configHomeDir, {
        ...servingConfig,
        published: { ...servingConfig.published, name: 'Hosted KodaX Agent Renamed' },
      });
      const cardName = async (): Promise<string> => {
        const card = await fetch(`${baseUrl}/.well-known/agent-card.json`);
        expect(card.status).toBe(200);
        return (await card.json() as { readonly name: string }).name;
      };
      const renameDeadline = Date.now() + 15_000;
      while (await cardName() !== 'Hosted KodaX Agent Renamed') {
        if (Date.now() > renameDeadline) {
          throw new Error('Hosted A2A hot rename did not propagate to the agent card.');
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
      }

      // Listen changes stay restart-required: the live Host keeps serving the
      // bootstrap address and never binds the rewritten one.
      const secondProbe = createServer();
      await new Promise<void>((resolve, reject) => {
        secondProbe.once('error', reject);
        secondProbe.listen(0, '127.0.0.1', resolve);
      });
      const secondAddress = secondProbe.address();
      if (secondAddress === null || typeof secondAddress === 'string') {
        throw new Error('Second probe address unavailable.');
      }
      const untouchedPort = secondAddress.port;
      await new Promise<void>((resolve) => secondProbe.close(() => resolve()));
      const renamedConfig = readA2AIntegration(configHomeDir).document.server;
      if (!renamedConfig) throw new Error('Hosted A2A server block disappeared.');
      setA2AServerConfig(configHomeDir, {
        ...renamedConfig,
        listen: { hostname: '127.0.0.1', port: untouchedPort },
      });
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      await expect(cardName()).resolves.toBe('Hosted KodaX Agent Renamed');
      await expect(fetch(`http://127.0.0.1:${untouchedPort}/.well-known/agent-card.json`)).rejects.toThrow();

      await runDaemonCommand([
        'stop', '--home', homeDir,
        '--timeout-ms', '30000', '--json',
      ]).catch(() => undefined);
      if (child.exitCode === null && child.signalCode === null) {
        await killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 });
      }

      // Serving lives and dies with the Host process.
      await expect(fetch(`${baseUrl}/.well-known/agent-card.json`)).rejects.toThrow();
    } finally {
      if (isRuntimeDaemonPidAlive(child.pid ?? -1)) {
        await killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 });
      }
    }
  }, 150_000);

  it('keeps the Host ready when the A2A port is busy and serves once the config names a free port', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-a2a-busy-'));
    tempRoots.push(homeDir);
    const listenOnFreePort = async (): Promise<ReturnType<typeof createServer>> => {
      const server = createServer();
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return server;
    };
    const portOf = (server: ReturnType<typeof createServer>): number => {
      const address = server.address();
      if (address === null || typeof address === 'string') throw new Error('Probe address unavailable.');
      return address.port;
    };
    const blocker = await listenOnFreePort();
    const busyPort = portOf(blocker);
    const configHomeDir = path.join(homeDir, '.kodax');
    fs.mkdirSync(path.join(configHomeDir, 'integrations'), { recursive: true });
    fs.writeFileSync(path.join(configHomeDir, 'integrations', 'a2a.json'), JSON.stringify({
      version: 2,
      agents: {},
      server: {
        execution: { kind: 'runtime-default' },
        published: {
          name: 'Busy Port Agent',
          description: 'Starts once its port is free.',
          version: '1.0.0',
          skills: [],
          inputModes: ['text/plain'],
          outputModes: ['text/plain'],
        },
        listen: { hostname: '127.0.0.1', port: busyPort },
        authentication: { type: 'bearer-env', tokenEnv: 'KODAX_TEST_BUSY_A2A_TOKEN', principalId: 'busy-caller' },
        dataDir: path.join(configHomeDir, 'a2a-tasks'),
      },
    }), 'utf8');

    // Through the bootstrap, as the kodax command runs: it points the data root at --home.
    const child = spawn(process.execPath, [
      '--import', 'tsx', path.join(process.cwd(), 'src', 'kodax_bootstrap.ts'),
      'host', 'serve', '--home', homeDir,
      '--provider', 'mock-provider',
      '--orphan-exit-ms', '150',
    ], {
      cwd: process.cwd(),
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      env: { ...process.env, KODAX_TEST_BUSY_A2A_TOKEN: 'busy-secret', KODAX_TRACING: '0' },
    });
    let bootstrapError = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      bootstrapError = (bootstrapError + chunk.toString('utf8')).slice(-RUNTIME_DAEMON_BOOTSTRAP_LOG_MAX_BYTES);
    });
    const paths = resolveRuntimeDaemonPaths(homeDir, RUNTIME_HOST_SLOT);
    try {
      try { await waitForHealthyDaemonStatus(paths, 'ready'); }
      catch (error: unknown) {
        throw new Error(`${String(error)}; busy-port Host exit=${child.exitCode}; ${bootstrapError}`, { cause: error });
      }
      const noticeDeadline = Date.now() + 15_000;
      while (!bootstrapError.includes(`port ${busyPort}`)) {
        if (Date.now() > noticeDeadline) throw new Error(`No busy-port notice: ${bootstrapError}`);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(bootstrapError).toContain('server.listen.port');

      const probe = await listenOnFreePort();
      const freePort = portOf(probe);
      await new Promise<void>((resolve) => probe.close(() => resolve()));
      const busyConfig = readA2AIntegration(configHomeDir).document.server;
      if (!busyConfig) throw new Error('A2A server block disappeared.');
      setA2AServerConfig(configHomeDir, { ...busyConfig, listen: { hostname: '127.0.0.1', port: freePort } });

      const servingDeadline = Date.now() + 15_000;
      for (;;) {
        const card = await fetch(`http://127.0.0.1:${freePort}/.well-known/agent-card.json`).catch(() => undefined);
        if (card?.status === 200) {
          expect((await card.json() as { readonly name: string }).name).toBe('Busy Port Agent');
          break;
        }
        if (Date.now() > servingDeadline) throw new Error(`Serving did not start on the new port: ${bootstrapError}`);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(isRuntimeDaemonPidAlive(child.pid ?? -1)).toBe(true);

      await runDaemonCommand(['stop', '--home', homeDir, '--timeout-ms', '30000', '--json']).catch(() => undefined);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      if (isRuntimeDaemonPidAlive(child.pid ?? -1)) {
        await killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 });
      }
    }
  }, 150_000);

  it('SDK auto-start owns a daemon process outside the embedding process', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-sdk-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const extensionPath = path.join(homeDir, 'daemon-owner-extension.mjs');
    fs.writeFileSync(extensionPath, `export default function(api) {
      api.registerTool({
        name: 'daemon_owner_echo',
        description: 'Daemon owner extension smoke',
        input_schema: { type: 'object', properties: {} },
        handler: async () => 'ok',
      });
    }`, 'utf8');
    fs.mkdirSync(path.join(homeDir, '.kodax'), { recursive: true });
    fs.writeFileSync(
      path.join(homeDir, '.kodax', 'config.json'),
      JSON.stringify({ extensions: [extensionPath] }),
      'utf8',
    );
    const probeScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const client = await ensureKodaXHostClient({
        client: { name: 'sdk-auto-start-probe', version: '1.0.0' },
        homeDir: process.argv[1],
      });
      const extensions = await client.call('extension.list', {});
      const runtimeId = client.handshake.host.id;
      client.close();
      await client.closed;
      process.stdout.write(JSON.stringify({ callerPid: process.pid, runtimeId, extensions }) + '\\n');
    `;
    const probe = JSON.parse(await runNodeProcess([
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      probeScript,
      homeDir,
      profile,
    ])) as {
      callerPid: number;
      runtimeId: string;
      extensions: { active: boolean; extensions: Array<{ path: string }> };
    };
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { pid: number; runtimeId: string };

    expect(state.pid).not.toBe(probe.callerPid);
    expect(state.runtimeId).toBe(probe.runtimeId);
    expect(probe.extensions).toMatchObject({
      active: true,
      extensions: [expect.objectContaining({ path: extensionPath })],
    });

    const status = await runDaemonCommand([
      'status',
      '--home',
      homeDir,
      '--json',
    ]);
    expect(status).toMatchObject({ health: 'ready' });
  }, 90_000);

  it('retains an existing idle-exit Host when daemon start explicitly makes it persistent', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-retain-'));
    tempRoots.push(homeDir);
    const client = await startIdleExitHost(homeDir, 'retain-first-client', { delayAttachMs: 500 });
    const runtimeId = client.handshake.host.id;
    try {
      const started = await runDaemonCommand(['start', '--home', homeDir, '--json']);
      expect(started).toMatchObject({ started: false, reason: 'already_running', state: { runtimeId } });
    } finally {
      client.close();
      await client.closed;
    }
    // A later client that wants an idle-exit Host attaches to the retained one and is told so.
    const idleClient = await ensureKodaXHostClient({
      client: { name: 'retain-idle-client', version: '1.0.0' }, homeDir, exitWhenIdle: true,
    });
    try {
      expect(idleClient.handshake).toMatchObject({ host: { id: runtimeId }, retention: 'explicit' });
    } finally {
      idleClient.close();
      await idleClient.closed;
    }
    await new Promise((resolve) => setTimeout(resolve, CONNECTED_HOST_IDLE_FIXTURE_MS + 500));
    const status = await runDaemonCommand(['status', '--home', homeDir, '--json']);
    expect(status).toMatchObject({ health: 'ready', state: { runtimeId } });
  }, 90_000);

  it('acts on the legacy-slot Host that owns Session storage (Issues 406, 407)', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-redirect-'));
    tempRoots.push(homeDir);
    const legacy = await startLegacySlotHost(homeDir, 'coder');
    try {
      const started = await runDaemonCommand(['start', '--home', homeDir, '--json']);
      expect(started).toMatchObject({ started: false, reason: 'already_running',
        state: { runtimeId: legacy.runtimeId, profile: 'coder', status: 'ready' } });
      const passive = await ensureKodaXHostClient({ client: { name: 'legacy-slot-client', version: '1.0.0' }, homeDir });
      try {
        expect(passive.handshake.host.id).toBe(legacy.runtimeId);
        await expect(passive.call('host.get', {})).resolves.toMatchObject({ host: { id: legacy.runtimeId, profile: 'coder' } });
      } finally {
        passive.close();
        await passive.closed;
      }
      expect(await runDaemonCommand(['status', '--home', homeDir, '--json']))
        .toMatchObject({ profile: 'coder', health: 'ready', state: { runtimeId: legacy.runtimeId } });
      expect(await runDaemonCommand(['logs', '--home', homeDir, '--json'])).toMatchObject({ profile: 'coder' });
      expect(await runDaemonCommand(['stop', '--home', homeDir, '--json']))
        .toMatchObject({ stopped: true });
    } finally { await legacy.close(); }
  }, 90_000);

  it('self-stops a Space-managed daemon after its final client disconnects', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-orphan-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    // The launcher's exitWhenIdle waits 30 s; the same Host idle exit is observed here with a short window.
    const client = await startIdleExitHost(homeDir, 'kodax-space');
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { pid: number };

    client.close();
    await client.closed;
    await waitForDaemonState(profile, homeDir, false, 10_000);
    await waitForDaemonPidExit(state.pid, 10_000);

    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);
  }, 30_000);

  it('self-stops an opt-in daemon that becomes ready before any client initializes', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-bootstrap-orphan-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const serving = runNodeProcess(
      [
        '--import',
        'tsx',
        path.join(process.cwd(), 'src', 'kodax_bootstrap.ts'),
        'host',
        'serve',
        '--home',
        homeDir,
        '--orphan-exit-ms',
        '1000',
      ],
      {},
      DEFAULT_NODE_PROCESS_TIMEOUT_MS,
    );

    await waitForHealthyDaemonStatus(paths, 'ready');
    const state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { pid: number };
    await serving;
    await waitForDaemonState(profile, homeDir, false, 10_000);
    await waitForDaemonPidExit(state.pid, 10_000);

    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);
  }, 120_000);

  it('lets process-distinct concurrent SDK starters elect exactly one owner', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-race-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const probeScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const client = await ensureKodaXHostClient({
        client: { name: 'race-probe', version: '1.0.0', instanceId: 'probe-' + process.pid },
        homeDir: process.argv[1],
      });
      process.stdout.write(JSON.stringify({ runtimeId: client.handshake.host.id }) + '\\n');
      client.close();
      await client.closed;
    `;

    const [first, second] = await Promise.all([
      runSdkProbe(probeScript, homeDir, profile),
      runSdkProbe(probeScript, homeDir, profile),
    ]) as Array<{ readonly runtimeId: string }>;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const state = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as {
      readonly runtimeId: string;
    };

    expect(first.runtimeId).toBe(second.runtimeId);
    expect(state.runtimeId).toBe(first.runtimeId);
    expect(JSON.parse(fs.readFileSync(paths.lockFile, 'utf8'))).toMatchObject({
      runtimeId: state.runtimeId,
      kind: 'daemon',
    });
  }, 120_000);

  it('counts process-distinct clients and retains one-way Host ownership across restarts', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-management-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    // Launched links do not reconnect, so a Host this test stops stays stopped.
    const first = (await launchLocalHost({
      client: { name: 'management-parent', version: '1.0.0', instanceId: 'management-parent' }, homeDir,
    })).rpc;
    await expect(first.request('host.preflight')).resolves.toMatchObject({
      clients: [expect.objectContaining({ name: 'management-parent' })],
      blockers: [],
      canStop: true,
    });

    const readyFile = path.join(homeDir, 'child-ready');
    const releaseFile = path.join(homeDir, 'child-release');
    const childScript = `
      const fs = await import('node:fs');
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const client = await ensureKodaXHostClient({
        client: { name: 'management-child', version: '1.0.0', instanceId: 'management-child' },
        homeDir: process.argv[1],
      });
      fs.writeFileSync(process.argv[3], 'ready', 'utf8');
      while (!fs.existsSync(process.argv[4])) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      client.close();
      await client.closed;
      process.stdout.write(JSON.stringify({ runtimeId: client.handshake.host.id }) + '\\n');
    `;
    const child = runSdkProbe(childScript, homeDir, profile, readyFile, releaseFile);
    try {
      await waitForFile(readyFile);
      await expect(first.request('host.preflight')).resolves.toMatchObject({
        clients: expect.arrayContaining([
          expect.objectContaining({ name: 'management-parent' }),
          expect.objectContaining({ name: 'management-child' }),
        ]),
        blockers: ['connected_clients'],
        canStop: false,
      });
      await expect(first.request('host.stop', { requestId: createRequestId() }))
        .rejects.toMatchObject({ kodaxCode: 'conflict' });
    } finally {
      fs.writeFileSync(releaseFile, 'release', 'utf8');
    }
    await expect(child).resolves.toEqual({ runtimeId: first.handshake.host.id });
    await waitForDaemonClientCount(first, 1);
    const firstDaemonPid = readDaemonPid(homeDir, profile);
    const firstSupervisorPid = process.platform === 'win32'
      ? readDaemonSupervisorPid(homeDir, profile)
      : undefined;
    // FEATURE_298 T25 — the retired rollbackToInline exit protocol is gone;
    // the real idle shutdown stops the daemon without touching owner mode.
    await expect(first.request('host.stop', { requestId: createRequestId() })).resolves.toEqual({});
    first.close();
    await first.closed;
    await waitForDaemonState(profile, homeDir, false);
    await waitForDaemonPidExit(firstDaemonPid, 10_000);
    if (firstSupervisorPid !== undefined) {
      await waitForDaemonPidExit(firstSupervisorPid, 10_000);
    }
    expect(getKodaXRuntimeOwnerState({ homeDir })).toMatchObject({
      policy: { mode: 'daemon', revision: 1 },
      ownerStatus: 'unowned',
      owner: null,
    });

    const second = (await launchLocalHost({
      client: { name: 'management-second', version: '1.0.0', instanceId: 'management-second' }, homeDir,
    }).catch((error: unknown) => {
      throw new AggregateError(
        [error],
        `Second ownership daemon bootstrap failed: ${readDaemonBootstrapLog(homeDir, profile)}`,
      );
    })).rpc;
    const secondDaemonPid = readDaemonPid(homeDir, profile);
    const secondSupervisorPid = process.platform === 'win32'
      ? readDaemonSupervisorPid(homeDir, profile)
      : undefined;
    await second.request('host.stop', { requestId: createRequestId() });
    second.close();
    await second.closed;
    await waitForDaemonState(profile, homeDir, false);
    await waitForDaemonPidExit(secondDaemonPid, 10_000);
    if (secondSupervisorPid !== undefined) {
      await waitForDaemonPidExit(secondSupervisorPid, 10_000);
    }

    const third = await ensureKodaXHostClient({
      client: { name: 'management-third', version: '1.0.0', instanceId: 'management-third' }, homeDir,
    });
    expect(getKodaXRuntimeOwnerState({ homeDir })).toMatchObject({
      policy: { mode: 'daemon', revision: 1 },
      ownerStatus: 'owned',
      owner: { runtimeId: third.handshake.host.id, kind: 'daemon' },
    });
    expect((await third.call('host.preflight', {})).clients).toHaveLength(1);
    third.close();
    await third.closed;
    await expect(runDaemonCommand([
      'status', '--home', homeDir, '--json',
    ])).resolves.toMatchObject({ health: 'ready' });
  }, 180_000);

  it('removes a killed client and reconnects the same instance without a ghost entry', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-inventory-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const parent = (await launchLocalHost({
      client: { name: 'inventory-parent', version: '1.0.0', instanceId: 'inventory-parent' }, homeDir,
    })).rpc;
    const readyFile = path.join(homeDir, 'killed-client-ready');
    const reconnectInstance = {
      instanceId: 'inventory-reconnect-instance',
      instanceSecret: 'kodax-daemon-smoke-reconnect-instance-secret',
    };
    const killedClientScript = `
      const fs = await import('node:fs');
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      await ensureKodaXHostClient({
        client: {
          name: 'inventory-killed-client', version: '1.0.0',
          instanceId: 'inventory-reconnect-instance',
          instanceSecret: 'kodax-daemon-smoke-reconnect-instance-secret',
        },
        homeDir: process.argv[1],
      });
      fs.writeFileSync(process.argv[3], 'ready', 'utf8');
      setInterval(() => {}, 1000);
    `;
    const clientNames = async (): Promise<Array<string | undefined>> => (
      await parent.request('host.preflight') as { readonly clients: ReadonlyArray<{ readonly name?: string }> }
    ).clients.map(client => client.name);
    const killedClient = spawn(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      killedClientScript,
      homeDir,
      profile,
      readyFile,
    ], {
      cwd: process.cwd(),
      detached: process.platform !== 'win32',
      env: { ...process.env, KODAX_TRACING: '0' },
      stdio: 'ignore',
      windowsHide: true,
    });
    rememberChildProcessTree(killedClient);

    try {
      await waitForFile(readyFile);
      await waitForDaemonClientCount(parent, 2);
      expect((await clientNames()).sort()).toEqual(['inventory-killed-client', 'inventory-parent']);

      await killChildProcessTree(killedClient, { forceMs: 2_000, taskkillMs: 5_000 });
      await waitForDaemonClientCount(parent, 1);
      expect(await clientNames()).toEqual(['inventory-parent']);

      // The same instance comes back on a new connection: one entry, none left from the killed one.
      const reconnected = await ensureKodaXHostClient({
        client: { name: 'inventory-reconnected-client', version: '1.0.0', ...reconnectInstance }, homeDir,
      });
      try {
        expect((await clientNames()).sort()).toEqual(['inventory-parent', 'inventory-reconnected-client']);
      } finally {
        reconnected.close();
        await reconnected.closed;
      }
      await waitForDaemonClientCount(parent, 1);
    } finally {
      if (killedClient.exitCode === null && killedClient.signalCode === null) {
        await killChildProcessTree(killedClient, { forceMs: 2_000, taskkillMs: 5_000 });
      }
      parent.close();
      await parent.closed;
    }
  }, 120_000);

  it('converges process-distinct SDK clients and brokers a scoped credential without persistence', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-shared-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const mcpFixture = await createMcpTestServerFixture(homeDir);
    const applicationDir = path.join(homeDir, 'space-application');
    fs.mkdirSync(applicationDir, { recursive: true });
    const mcpServer = mcpFixture.servers[mcpFixture.serverId];
    if (mcpServer === undefined) throw new Error('MCP test server is missing.');
    const integrationDir = path.join(homeDir, '.kodax', 'integrations');
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(path.join(integrationDir, 'mcp.json'), JSON.stringify({
      version: 1,
      servers: {
        ...mcpFixture.servers,
        [mcpFixture.serverId]: { ...mcpServer, cwd: applicationDir },
      },
    }), 'utf8');
    // A provider the catalog knows, whose key only the client's credential lease supplies.
    const providerAuthorizations: Array<string | undefined> = [];
    const providerServer = await startOpenAiTextProvider(providerAuthorizations);
    onTestFinished(() => new Promise<void>((resolve, reject) => {
      providerServer.closeAllConnections();
      providerServer.close(error => error ? reject(error) : resolve());
    }));
    const providerAddress = providerServer.address();
    if (providerAddress === null || typeof providerAddress === 'string') throw new Error('Provider address unavailable.');
    fs.writeFileSync(path.join(homeDir, '.kodax', 'config.json'), JSON.stringify({
      customProviders: [{
        name: 'space-provider',
        protocol: 'openai',
        baseUrl: `http://127.0.0.1:${providerAddress.port}/v1`,
        apiKeyEnv: 'KODAX_DAEMON_SMOKE_UNSET_KEY',
        model: 'space-model',
      }],
    }), 'utf8');
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ]);
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const daemonPid = readDaemonPid(homeDir, profile);
    const mcpPid = await waitForManagedChildPid(
      path.join(homeDir, '.kodax'),
      mcpFixture.scriptPath,
    );

    const spaceScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const { createRequestId } = await import('./packages/host/src/host-protocol/host-client.ts');
      const client = await ensureKodaXHostClient({
        client: { name: 'space-smoke', version: '1.0.0', instanceId: 'space-smoke-1' },
        homeDir: process.argv[1],
      });
      const { session } = await client.call('session.create', {
        requestId: createRequestId(), title: 'Shared', projectRoot: process.argv[3],
      });
      const settings = await client.call('session.settings.get', { sessionId: session.id });
      const updated = await client.call('session.settings.update', {
        requestId: createRequestId(), sessionId: session.id,
        patch: { provider: 'space-provider', model: 'space-model' }, ifRevision: settings.revision,
      });
      let brokerCalls = 0;
      client.answerLeaseRequests(async (request) => {
        brokerCalls += 1;
        if (request.sessionId !== session.id || request.provider !== 'space-provider') throw new Error('scope mismatch');
        return 'SPACE_SMOKE_SECRET_DO_NOT_PERSIST';
      });
      client.answerToolCalls(async () => ({ content: 'artifact-created' }));
      const credential = await client.call('lease.register', {
        requestId: createRequestId(), kind: 'credential', providers: ['space-provider'],
      });
      const hostTools = await client.call('lease.register', {
        requestId: createRequestId(), kind: 'host_tool',
        tools: [{
          name: 'space_artifact_create',
          description: 'Create a Space artifact',
          inputSchema: { type: 'object' },
          sideEffect: 'non_idempotent',
        }],
      });
      const { input } = await client.call('input.submit', {
        requestId: createRequestId(), sessionId: session.id, text: 'credential smoke',
        leases: { credential: credential.lease.id, hostTools: hostTools.lease.id },
      });
      const { run } = await client.call('run.wait', { runId: input.runId });
      process.stdout.write(JSON.stringify({
        brokerCalls, outcome: run.outcome, runtimeId: client.handshake.host.id,
        sessionId: session.id, revision: updated.revision,
      }) + '\\n');
      client.close();
      await client.closed;
    `;
    const space = await runSdkProbe(spaceScript, homeDir, profile, applicationDir) as {
      brokerCalls: number;
      runtimeId: string;
      sessionId: string;
      revision: string;
      outcome?: { status: string };
    };
    expect(space.brokerCalls, JSON.stringify(space.outcome)).toBe(1);
    expect(space.outcome).toMatchObject({ status: 'completed' });
    // The model call carried the brokered key, which no file or environment variable supplies.
    expect(providerAuthorizations).toContain('Bearer SPACE_SMOKE_SECRET_DO_NOT_PERSIST');

    const observerScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const client = await ensureKodaXHostClient({
        client: { name: 'observer-smoke', version: '1.0.0', instanceId: 'observer-smoke-1' },
        homeDir: process.argv[1],
      });
      const sessionId = process.argv[3];
      const { session } = await client.call('session.get', { sessionId });
      const settings = await client.call('session.settings.get', { sessionId });
      const runs = await client.call('run.list', { sessionId });
      process.stdout.write(JSON.stringify({
        runtimeId: client.handshake.host.id,
        sessionId: session.id,
        settings: { revision: settings.revision, model: settings.settings.model },
        terminalRuns: runs.items.map((run) => run.id + ':' + (run.outcome ? run.outcome.status : run.phase)),
      }) + '\\n');
      client.close();
      await client.closed;
    `;
    const observer = await runSdkProbe(observerScript, homeDir, profile, space.sessionId) as {
      runtimeId: string;
      sessionId: string;
      settings: { revision: string; model: string };
      terminalRuns: string[];
    };
    expect(observer).toMatchObject({
      runtimeId: space.runtimeId,
      sessionId: space.sessionId,
      settings: { revision: space.revision, model: 'space-model' },
    });
    expect(new Set(observer.terminalRuns).size).toBe(observer.terminalRuns.length);
    expect(observer.terminalRuns.length).toBe(1);
    expect(observer.terminalRuns[0]).toMatch(/:(completed|failed|cancelled|interrupted)$/);
    expect(readAllDaemonText(homeDir)).not.toContain('SPACE_SMOKE_SECRET_DO_NOT_PERSIST');

    const stop = await runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '30000', '--json',
    ]);
    expect(stop).toMatchObject({ stopped: true, health: 'stopped' });
    await waitForDaemonPidExit(daemonPid, 5_000);
    await waitForDaemonPidExit(mcpPid, 5_000);
    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);

    const releasedRoot = `${paths.rootDir}.released`;
    fs.renameSync(paths.rootDir, releasedRoot);
    fs.renameSync(releasedRoot, paths.rootDir);
    const releasedApplication = `${applicationDir}.released`;
    fs.renameSync(applicationDir, releasedApplication);
    fs.renameSync(releasedApplication, applicationDir);
  }, 120_000);

  it('resumes client-owned credential and Host Tool leases from a distinct process', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-resume-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const instanceSecret = `space_${'s'.repeat(48)}`;
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ]);

    const registerScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const { createRequestId } = await import('./packages/host/src/host-protocol/host-client.ts');
      const client = await ensureKodaXHostClient({
        client: {
          name: 'space-resume-smoke', version: '1.0.0',
          instanceId: 'space-resume-installation',
          instanceSecret: process.argv[3],
        },
        homeDir: process.argv[1],
      });
      client.answerLeaseRequests(async () => 'secret');
      client.answerToolCalls(async () => ({ content: 'done' }));
      const credential = await client.call('lease.register', {
        requestId: createRequestId(), kind: 'credential', providers: ['mock-provider'],
      });
      const hostTools = await client.call('lease.register', {
        requestId: createRequestId(), kind: 'host_tool',
        tools: [{ name: 'space_control', description: 'Control Space', inputSchema: { type: 'object' }, sideEffect: 'non_idempotent' }],
      });
      process.stdout.write(JSON.stringify({ credentialId: credential.lease.id, hostToolId: hostTools.lease.id }) + '\\n');
      client.close();
      await client.closed;
    `;
    const registered = await runSdkProbe(
      registerScript,
      homeDir,
      profile,
      instanceSecret,
    ) as { readonly credentialId: string; readonly hostToolId: string };

    const resumeScript = `
      const { ensureKodaXHostClient } = await import('@kodax-ai/host/internal/local-host-client');
      const client = await ensureKodaXHostClient({
        client: {
          name: 'space-resume-smoke', version: '1.0.0',
          instanceId: 'space-resume-installation',
          instanceSecret: process.argv[3],
        },
        homeDir: process.argv[1],
      });
      client.answerLeaseRequests(async () => 'secret');
      client.answerToolCalls(async () => ({ content: 'done' }));
      const credential = (await client.call('lease.resume', { kind: 'credential', leaseId: process.argv[4] })).lease;
      const hostTools = (await client.call('lease.resume', { kind: 'host_tool', leaseId: process.argv[5] })).lease;
      process.stdout.write(JSON.stringify({ credential, hostTools }) + '\\n');
      client.close();
      await client.closed;
    `;
    await expect(runSdkProbe(
      resumeScript,
      homeDir,
      profile,
      instanceSecret,
      registered.credentialId,
      registered.hostToolId,
    )).resolves.toMatchObject({
      credential: { id: registered.credentialId, kind: 'credential', providers: ['mock-provider'] },
      hostTools: { id: registered.hostToolId, kind: 'host_tool', tools: [expect.objectContaining({ name: 'space_control' })] },
    });
  }, 120_000);

  it('prints JSON for real start/stop commands and releases daemon state', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-cli-smoke-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;

    const start = await runDaemonCommand([
      'start',
      '--home',
      homeDir,
      '--provider',
      'mock-provider',
      '--timeout-ms',
      '60000',
      '--json',
    ]);
    expect(
      start,
      `${JSON.stringify(start)}\n${readDaemonBootstrapLog(homeDir, profile)}`,
    ).toMatchObject({
      started: true,
      health: 'ready',
    });
    expect(start.state).toMatchObject({
      profile,
      status: 'ready',
    });
    const daemonPaths = resolveRuntimeDaemonPaths(homeDir, profile);
    const firstOwner = JSON.parse(fs.readFileSync(daemonPaths.lockFile, 'utf8')) as {
      readonly processContainment?: unknown;
      readonly supervisorPid?: unknown;
    };
    if (process.platform === 'win32') {
      expect(firstOwner.processContainment).toBe('windows-job');
      expect(typeof firstOwner.supervisorPid).toBe('number');
      expect(isRuntimeDaemonPidAlive(firstOwner.supervisorPid as number)).toBe(true);
    }

    const status = await runDaemonCommand([
      'status',
      '--home',
      homeDir,
      '--json',
    ]);
    expect(status).toMatchObject({
      profile,
      health: 'ready',
      runtime: {
        ok: true,
        summary: {
          // status reads over a probe connection, which is not a client.
          clients: 0,
          sessions: 0,
          runs: 0,
          activeRuns: 0,
          queuedRuns: 0,
          pendingInteractions: 0,
          workflows: 0,
        },
      },
    });

    const logs = await runDaemonCommand([
      'logs',
      '--home',
      homeDir,
      '--json',
    ]);
    expect(logs).toMatchObject({
      profile,
      exists: true,
    });
    expect(Array.isArray(logs.lines) ? logs.lines.join('\n') : '').toContain('Runtime daemon ready.');
    expect(String(logs.logFile)).toContain(path.join('.kodax', 'runtime', 'daemon', profile, 'daemon.log'));
    await expect(runDaemonCommand(['logs', '--home', homeDir, '--follow', '--json'])).rejects.toThrow(/leave out --json/);

    const configClient = await connectRunningHost(homeDir, 'daemon-home-config');
    try {
      await expect(configClient.request('config.update', {
        requestId: createRequestId(),
        patch: { provider: 'mock-provider', model: 'daemon-home-model' },
      })).resolves.toMatchObject({
        config: { provider: 'mock-provider', model: 'daemon-home-model' },
      });
    } finally {
      configClient.close();
      await configClient.closed;
    }
    const configFile = path.join(homeDir, '.kodax', 'config.json');
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8'))).toMatchObject({
      provider: 'mock-provider',
      model: 'daemon-home-model',
    });

    const restart = await runDaemonCommand([
      'restart',
      '--home',
      homeDir,
      '--provider',
      'mock-provider',
      '--timeout-ms',
      '60000',
      '--json',
    ], {}, 150_000);
    expect(restart).toMatchObject({
      restarted: true,
      stop: {
        stopped: true,
      },
      start: {
        started: true,
        health: 'ready',
      },
    });
    if (process.platform === 'win32') {
      expect(isRuntimeDaemonPidAlive(firstOwner.supervisorPid as number)).toBe(false);
    }
    const restartedOwner = JSON.parse(fs.readFileSync(daemonPaths.lockFile, 'utf8')) as {
      readonly supervisorPid?: unknown;
    };

    const stop = await runDaemonCommand([
      'stop',
      '--home',
      homeDir,
      '--timeout-ms',
      '30000',
      '--json',
    ]);
    expect(stop).toEqual({
      stopped: true,
      health: 'stopped',
      state: null,
    });
    if (process.platform === 'win32') {
      expect(isRuntimeDaemonPidAlive(restartedOwner.supervisorPid as number)).toBe(false);
    }
    // No Host now: status says so with exit code 3, and restart simply starts one.
    await expect(runDaemonCommand(['status', '--home', homeDir, '--json'])).rejects.toThrow(/exited with code 3/);
    const restartFromStopped = await runDaemonCommand([
      'restart', '--home', homeDir, '--provider', 'mock-provider', '--timeout-ms', '60000', '--json',
    ], {}, 150_000);
    expect(restartFromStopped).toMatchObject({
      restarted: true,
      stop: { stopped: false, reason: 'stopped' },
      start: { started: true, health: 'ready' },
    });
    await expect(runDaemonCommand(['stop', '--home', homeDir, '--timeout-ms', '30000', '--json']))
      .resolves.toMatchObject({ stopped: true, health: 'stopped' });

    const stateFile = path.join(homeDir, '.kodax', 'runtime', 'daemon', profile, 'daemon.json');
    const lockFile = path.join(homeDir, '.kodax', 'runtime', 'daemon', profile, 'daemon.lock');
    expect(fs.existsSync(stateFile)).toBe(false);
    expect(fs.existsSync(lockFile)).toBe(false);
    const shutdownOutcomes = fs.readdirSync(path.dirname(stateFile)).filter(
      (name) => name.startsWith('shutdown-outcome.'),
    );
    // One outcome per Host: the first, the restarted one, and the one restart started from stopped.
    expect(shutdownOutcomes).toHaveLength(3);
    expect(new Set(shutdownOutcomes.map((name) => name.split('.')[1])).size).toBe(3);
  }, 240_000);

  it.skipIf(process.platform !== 'win32')(
    'reports cleanup failure rather than safe stop for a live uncontained daemon',
    async () => {
      const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-uncontained-stop-'));
      tempRoots.push(homeDir);
      const profile = RUNTIME_HOST_SLOT;
      await runDaemonCommand([
        'start', '--home', homeDir,
        '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
      ]);
      const paths = resolveRuntimeDaemonPaths(homeDir, profile);
      const owner = JSON.parse(fs.readFileSync(paths.lockFile, 'utf8')) as {
        readonly runtimeId: string;
        readonly pid: number;
        readonly createdAt: string;
        readonly kind?: 'daemon';
      };
      fs.writeFileSync(paths.lockFile, `${JSON.stringify({
        runtimeId: owner.runtimeId,
        pid: owner.pid,
        createdAt: owner.createdAt,
        ...(owner.kind !== undefined ? { kind: owner.kind } : {}),
      }, null, 2)}\n`, 'utf8');

      const stop = await runDaemonCommand([
        'stop', '--home', homeDir,
        '--timeout-ms', '30000', '--json',
      ]);

      expect(stop).toMatchObject({
        stopped: false,
        reason: 'cleanup_failed',
      });
      expect(String(stop.error)).toMatch(/shutdown did not complete successfully/i);
    },
    90_000,
  );

  it('shuts down a test-owned daemon when its explicitly watched parent exits', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-parent-watch-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const parentScript = `
      const { launchLocalHost } = await import('@kodax-ai/host/internal/host-launcher');
      const { readRuntimeDaemonState, resolveRuntimeDaemonPaths } = await import('./packages/host/src/runtime-daemon/state.ts');
      process.env.KODAX_INTERNAL_DAEMON_TEST_PARENT_PID = String(process.pid);
      await launchLocalHost({
        client: { name: 'watched-parent', version: '1.0.0', instanceId: 'watched-parent-' + process.pid },
        homeDir: process.argv[1], defaultProvider: 'mock-provider',
      });
      const state = readRuntimeDaemonState(resolveRuntimeDaemonPaths(process.argv[1], process.argv[2]));
      if (!state) throw new Error('daemon did not publish state');
      process.stdout.write(JSON.stringify({ pid: state.pid }), () => process.exit(0));
    `;

    const result = await runSdkProbe(parentScript, homeDir, profile) as { readonly pid: number };
    try {
      await waitForDaemonState(profile, homeDir, false, 5_000);
      await waitForDaemonPidExit(result.pid, 5_000);
    } finally {
      await stopDaemonBestEffort(homeDir);
    }
  }, 90_000);

  it('force-cleans stale daemon ownership without a live owner process', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-cli-force-stale-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    writeRuntimeDaemonState(paths, {
      runtimeId: 'runtime-stale',
      profile,
      pid: 999_999_999,
      startedAt: '2026-07-09T00:00:00.000Z',
      endpoint: process.platform === 'win32'
        ? '\\\\.\\pipe\\kodax-runtime-force-stale-missing'
        : path.join(os.tmpdir(), 'kodax-runtime-force-stale-missing.sock'),
      version: '0.7.66',
      status: 'ready',
    });
    expect(tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: 'runtime-stale',
      pid: 999_999_999,
      createdAt: '2026-07-09T00:00:00.000Z',
    })).toBeDefined();

    const stop = await runDaemonCommand([
      'stop',
      '--home',
      homeDir,
      '--timeout-ms',
      '3000',
      '--force',
      '--json',
    ]);

    expect(stop).toMatchObject({
      stopped: true,
      forced: true,
      health: 'stopped',
      state: null,
    });
    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);
  }, 30_000);

  it('refuses force stop when a live pid cannot be verified as the daemon owner', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-cli-force-live-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    writeRuntimeDaemonState(paths, {
      runtimeId: 'runtime-live',
      profile,
      pid: process.pid,
      startedAt: '2026-07-09T00:00:00.000Z',
      endpoint: process.platform === 'win32'
        ? '\\\\.\\pipe\\kodax-runtime-force-live-missing'
        : path.join(os.tmpdir(), 'kodax-runtime-force-live-missing.sock'),
      version: '0.7.66',
      status: 'ready',
    });
    const lock = tryAcquireRuntimeDaemonLock(paths, {
      runtimeId: 'runtime-live',
      pid: process.pid,
      createdAt: '2026-07-09T00:00:00.000Z',
    });
    expect(lock).toBeDefined();

    try {
      const stop = await runDaemonCommand([
        'stop',
        '--home',
        homeDir,
        '--timeout-ms',
        '3000',
        '--force',
        '--json',
      ]);

      expect(stop).toMatchObject({
        stopped: false,
        forced: true,
        reason: 'unverified_owner',
        health: 'unreachable',
        state: {
          runtimeId: 'runtime-live',
          pid: process.pid,
        },
      });
      expect(fs.existsSync(paths.stateFile)).toBe(true);
      expect(fs.existsSync(paths.lockFile)).toBe(true);
    } finally {
      // This test created metadata, not a daemon. Remove only its owned fixture.
      if (lock !== undefined) releaseRuntimeDaemonOwnership(paths, lock);
    }
  }, 30_000);

  it('does not report stop success when detached serve final cleanup fails', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-cleanup-failure-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ], {
      KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_ERROR: '1',
    });
    const daemonPid = readDaemonPid(homeDir, profile);

    const stop = await runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '30000', '--json',
    ]);

    expect(stop).toMatchObject({
      stopped: false,
      reason: 'cleanup_failed',
      health: 'stopped',
    });
    await waitForDaemonPidExit(daemonPid, 5_000);
  }, 60_000);

  it('persists a failed outcome when a scheduled Runtime host close fails', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-host-close-error-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ], {
      NODE_ENV: 'test',
      KODAX_INTERNAL_DAEMON_TEST_HOST_CLOSE_ERROR: '1',
    });
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const owner = readRuntimeDaemonLockOwner(paths.lockFile);
    expect(owner).toBeDefined();
    if (owner === undefined) throw new Error('Expected daemon owner for failed host close test.');

    const stop = await runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '5000', '--json',
    ], {}, 15_000);

    expect(stop).toMatchObject({
      stopped: false,
      reason: 'cleanup_failed',
    });
    expect(readRuntimeDaemonShutdownOutcome(paths, owner)).toMatchObject({
      runtimeId: owner.runtimeId,
      pid: owner.pid,
      status: 'failed',
    });
    await waitForDaemonPidExit(owner.pid, 5_000);
  }, 60_000);

  it.skipIf(process.platform !== 'win32')('force-reclaims the exact daemon process when Runtime host close hangs', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-host-close-hang-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ], {
      NODE_ENV: 'test',
      KODAX_INTERNAL_DAEMON_TEST_HOST_CLOSE_HANG: '1',
    });
    const daemonPid = readDaemonPid(homeDir, profile);

    const stop = await runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '1000', '--json',
    ], {}, 30_000);

    expect(stop).toMatchObject({
      stopped: false,
      reason: 'cleanup_unverified',
      health: 'stopped',
      state: null,
    });
    await waitForDaemonPidExit(daemonPid, 5_000);
    await waitForDaemonState(profile, homeDir, false, 5_000);
  }, 60_000);

  it.skipIf(process.platform !== 'win32')('force-reclaims the exact daemon process when final cleanup blocks synchronously', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-cleanup-block-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const mcpFixture = await createMcpTestServerFixture(homeDir);
    const applicationDir = path.join(homeDir, 'blocked-application');
    fs.mkdirSync(applicationDir, { recursive: true });
    const mcpServer = mcpFixture.servers[mcpFixture.serverId];
    if (mcpServer === undefined) throw new Error('MCP test server is missing.');
    const integrationDir = path.join(homeDir, '.kodax', 'integrations');
    fs.mkdirSync(integrationDir, { recursive: true });
    fs.writeFileSync(path.join(integrationDir, 'mcp.json'), JSON.stringify({
      version: 1,
      servers: {
        ...mcpFixture.servers,
        [mcpFixture.serverId]: { ...mcpServer, cwd: applicationDir },
      },
    }), 'utf8');
    await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ], {
      KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_BLOCK_MS: '30000',
    });
    const daemonPid = readDaemonPid(homeDir, profile);
    const paths = resolveRuntimeDaemonPaths(homeDir, profile);
    const mcpPid = await waitForManagedChildPid(
      path.join(homeDir, '.kodax'),
      mcpFixture.scriptPath,
    );

    const stop = await runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '1000', '--json',
    ], {}, 30_000);

    expect(stop).toMatchObject({
      stopped: false,
      reason: 'cleanup_unverified',
      health: 'stopped',
      state: null,
    });
    await waitForDaemonPidExit(daemonPid, 5_000);
    await waitForDaemonPidExit(mcpPid, 5_000);
    expect(fs.existsSync(paths.stateFile)).toBe(false);
    expect(fs.existsSync(paths.lockFile)).toBe(false);

    const releasedRoot = `${paths.rootDir}.released`;
    fs.renameSync(paths.rootDir, releasedRoot);
    fs.renameSync(releasedRoot, paths.rootDir);
    const releasedApplication = `${applicationDir}.released`;
    fs.renameSync(applicationDir, releasedApplication);
    fs.renameSync(releasedApplication, applicationDir);
  }, 60_000);

  it('reports a replacement daemon that takes ownership while the old process exits', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-replacement-race-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const initial = await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '60000', '--json',
    ], {
      KODAX_INTERNAL_DAEMON_TEST_FINAL_CLEANUP_DELAY_MS: '8000',
    });
    const oldPid = readDaemonResultPid(initial, profile);
    const stopPromise = runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '30000', '--json',
    ], {}, 45_000);
    await waitForDaemonState(profile, homeDir, false, 10_000);

    const replacement = await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '60000', '--json',
    ]);
    expect(replacement, JSON.stringify(replacement)).toMatchObject({
      started: true,
      health: 'ready',
    });
    const replacementPid = readDaemonResultPid(replacement, profile);
    const stop = await stopPromise;

    expect(replacementPid).not.toBe(oldPid);
    expect(stop).toMatchObject({
      stopped: false,
      reason: 'replacement_running',
      replacementRunning: true,
    });
    // Stop can observe the replacement's claim before it publishes ready.
    // The completed replacement start, rather than that earlier snapshot,
    // is the boundary at which health and identity must both be established.
    await expect(observeRuntimeDaemonHealth(resolveRuntimeDaemonPaths(homeDir, profile)))
      .resolves.toMatchObject({ pidAlive: true, endpointReachable: true,
        identityMatches: true, state: { pid: replacementPid, status: 'ready' } });
    await waitForDaemonPidExit(oldPid, 5_000);
  }, 180_000);

  it('does not send a stale stop request to a replacement daemon on the same endpoint', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-stale-stop-race-'));
    tempRoots.push(homeDir);
    const profile = RUNTIME_HOST_SLOT;
    const observedFile = path.join(homeDir, 'stop-observed');
    const initial = await runDaemonCommand([
      'start', '--home', homeDir,
      '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ]);
    const oldPid = readDaemonResultPid(initial, profile);
    const staleStop = runDaemonCommand([
      'stop', '--home', homeDir,
      '--timeout-ms', '30000', '--json',
    ], {
      KODAX_INTERNAL_DAEMON_TEST_STOP_OBSERVED_FILE: observedFile,
    }, 45_000).then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const releaseObservation = (): void => {
      try { fs.unlinkSync(observedFile); }
      catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    };
    try {
      await waitForFile(observedFile);
      await expect(runDaemonCommand([
        'stop', '--home', homeDir,
        '--timeout-ms', '30000', '--json',
      ])).resolves.toMatchObject({ stopped: true, health: 'stopped' });
      await waitForDaemonPidExit(oldPid, 5_000);
      const replacement = await runDaemonCommand([
        'start', '--home', homeDir,
        '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
      ]);
      expect(replacement).toMatchObject({ started: true, health: 'ready' });
      const replacementPid = readDaemonResultPid(replacement, profile);
      releaseObservation();
      const outcome = await staleStop;
      if (outcome.ok) throw new Error('Stale stop unexpectedly succeeded.');
      expect(() => { throw outcome.error; }).toThrow(
        'The Host changed before the stop request',
      );
      expect(isRuntimeDaemonPidAlive(replacementPid)).toBe(true);
      await expect(observeRuntimeDaemonHealth(resolveRuntimeDaemonPaths(homeDir, profile)))
        .resolves.toMatchObject({
          pidAlive: true,
          endpointReachable: true,
          identityMatches: true,
          state: { pid: replacementPid, status: 'ready' },
        });
    } finally {
      try { releaseObservation(); }
      finally { await staleStop; }
    }
  }, 90_000);

  it('does not load Host extensions before acquiring daemon ownership in daemon serve', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-daemon-serve-lock-first-'));
    tempRoots.push(homeDir);
    const extDir = path.join(homeDir, '.kodax', 'extensions');
    const loadLog = path.join(homeDir, 'extension-loads.log');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(
      path.join(extDir, 'probe.mjs'),
      `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(loadLog)}, \`\${process.pid}\\n\`);\nexport default function () {}\n`,
      'utf8',
    );

    const started = await runDaemonCommand([
      'start', '--home', homeDir, '--provider', 'mock-provider', '--timeout-ms', '30000', '--json',
    ]);
    expect(started).toMatchObject({ started: true, health: 'ready' });
    const ownerPid = readDaemonResultPid(started, RUNTIME_HOST_SLOT);
    const loadsBefore = fs.readFileSync(loadLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    expect(loadsBefore).toContain(String(ownerPid));

    await expect(runKodaXCommand(
      ['host', 'serve', '--home', homeDir, '--provider', 'mock-provider'],
      { KODAX_HOME: path.join(homeDir, '.kodax') },
    )).rejects.toThrow(/already served by a Host \(PID /i);
    const loadsAfter = fs.readFileSync(loadLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    expect(loadsAfter).toEqual(loadsBefore);
  }, 90_000);
});

/**
 * Runs a real Host in a legacy slot, as an older client started it under its own profile (ADR-075).
 * On Windows it runs inside a Job like any spawned Host, because current clients require shutdown verification.
 */
async function startLegacySlotHost(homeDir: string, slot: string): Promise<{ readonly runtimeId: string; close(): Promise<void> }> {
  const script = path.join(homeDir, 'legacy-slot-host.mjs');
  const hostModule = (name: string) => JSON.stringify(import.meta.resolve('@kodax-ai/host/internal/' + name));
  fs.writeFileSync(script, [
    `import { acquireRuntimeDaemonLease } from ${hostModule('runtime-daemon/manager')};`,
    `import { createKodaXHostRuntime } from ${hostModule('embedded-runtime')};`,
    `import { writeRuntimeDaemonShutdownOutcome } from ${hostModule('runtime-daemon/state')};`,
    `const homeDir = ${JSON.stringify(homeDir)}; const profile = ${JSON.stringify(slot)};`,
    'let runtimeId;',
    'const lease = await acquireRuntimeDaemonLease({ homeDir, profile, createRuntime: async daemonHostRuntimeId => {',
    '  const runtime = await createKodaXHostRuntime({ homeDir, profile, sharedDaemonHost: true, daemonHostRuntimeId });',
    '  runtimeId = runtime.identity.runtimeId; return runtime; } });',
    // Like `daemon serve`, record the clean shutdown that `daemon stop` verifies.
    'await lease.hostClosed;',
    'writeRuntimeDaemonShutdownOutcome(lease.paths, { version: 1, runtimeId, pid: process.pid, status: "succeeded", completedAt: new Date().toISOString() });',
    'process.exit(0);',
  ].join('\n'));
  const args = ['--import', 'tsx', script];
  const env = { ...process.env, KODAX_TRACING: '0' };
  let stop: () => Promise<unknown>;
  if (process.platform === 'win32') {
    const { spawnWindowsJobContainedProcess } = await import('@kodax-ai/host/internal/runtime-daemon/windows-job-supervisor');
    const contained = await spawnWindowsJobContainedProcess({ executable: process.execPath, args, cwd: process.cwd(), env,
      logFile: path.join(homeDir, 'legacy-slot-host.log') });
    stop = contained.terminate;
  } else {
    const child = spawn(process.execPath, args, { cwd: process.cwd(), env, stdio: 'ignore' });
    const exited = new Promise(resolve => child.once('exit', resolve));
    stop = async () => { child.kill(); await exited; };
  }
  const paths = resolveRuntimeDaemonPaths(homeDir, slot);
  try {
    await waitForHealthyDaemonStatus(paths, 'ready');
  } catch (error) {
    await stop();
    throw error;
  }
  const { runtimeId } = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8')) as { runtimeId: string };
  return { runtimeId, close: async () => { await stop(); } };
}

async function runDaemonCommand(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  timeoutMs = DEFAULT_NODE_PROCESS_TIMEOUT_MS,
): Promise<Record<string, unknown>> {
  const stdout = await runNodeProcess([
    '--import',
    'tsx',
    path.join(process.cwd(), 'src', 'kodax_cli.ts'),
    'host',
    ...args,
  ], env, timeoutMs);
  return JSON.parse(stdout) as Record<string, unknown>;
}

async function runKodaXCommand(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
): Promise<string> {
  return runNodeProcess([
    '--import',
    'tsx',
    path.join(process.cwd(), 'src', 'kodax_cli.ts'),
    ...args,
  ], env);
}

async function runSdkProbe(
  script: string,
  homeDir: string,
  profile: string,
  ...args: readonly string[]
): Promise<unknown> {
  const stdout = await runNodeProcess([
    '--import',
    'tsx',
    '--input-type=module',
    '--eval',
    script,
    homeDir,
    profile,
    ...args,
  ]);
  return JSON.parse(stdout) as unknown;
}

function runNodeProcess(
  args: readonly string[],
  env: Readonly<Record<string, string>> = {},
  timeoutMs = DEFAULT_NODE_PROCESS_TIMEOUT_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...args], {
      cwd: process.cwd(),
      detached: process.platform !== 'win32',
      env: { ...process.env, KODAX_TRACING: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    rememberChildProcessTree(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });

    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== undefined) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      const timeoutError = new Error(
        `Node process timed out after ${timeoutMs}ms${stderr.trim() ? `: ${stderr.trim()}` : ''}`,
      );
      void killChildProcessTree(child, { forceMs: 2_000, taskkillMs: 5_000 }).then(
        () => finish(timeoutError),
        (cleanupError: unknown) => finish(new Error(
          `${timeoutError.message}; process-tree cleanup failed: ${String(cleanupError)}`,
          { cause: cleanupError },
        )),
      );
    }, timeoutMs);

    child.once('error', finish);
    child.once('close', (code, signal) => {
      if (timedOut) return;
      if (code === 0) {
        finish();
        return;
      }
      const detail = stderr.trim() || `signal ${signal ?? 'unknown'}`;
      finish(new Error(`Node process exited with code ${code ?? 'null'}: ${detail}`));
    });
  });
}

function readAllDaemonText(homeDir: string): string {
  const root = path.join(homeDir, '.kodax', 'runtime');
  if (!fs.existsSync(root)) return '';
  const content: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(target);
      else content.push(fs.readFileSync(target, 'utf8'));
    }
  };
  visit(root);
  return content.join('\n');
}

async function waitForFile(file: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() <= deadline) {
    if (fs.existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for process marker: ${file}`);
}

async function waitForDaemonClientCount(client: HostRpcClient, expected: number): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() <= deadline) {
    const preflight = await client.request('host.preflight') as { readonly clients: readonly unknown[] };
    if (preflight.clients.length === expected) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for daemon client count ${expected}.`);
}

/** An OpenAI-compatible provider that answers every chat completion with one text reply and keeps each request's authorization. */
async function startOpenAiTextProvider(authorizations: Array<string | undefined>): Promise<ReturnType<typeof createServer>> {
  const frame = (delta: unknown, finishReason: string | null): string => `data: ${JSON.stringify({
    id: 'chatcmpl-daemon-smoke', object: 'chat.completion.chunk', created: 1, model: 'space-model',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })}\n\n`;
  const server = createServer((request, response) => {
    if (!request.url?.includes('/chat/completions')) {
      response.writeHead(404).end();
      return;
    }
    authorizations.push(request.headers.authorization);
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.end(`${frame({ role: 'assistant', content: 'Credential smoke done.' }, null)}${frame({}, 'stop')}data: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
}

/** A v2 client of the Host already running for `homeDir`; it never starts or reconnects one. */
async function connectRunningHost(homeDir: string, name: string): Promise<HostRpcClient> {
  const paths = resolveRuntimeDaemonPaths(homeDir, RUNTIME_HOST_SLOT);
  const state = readRuntimeDaemonState(paths);
  const token = readRuntimeDaemonToken(paths);
  if (state === undefined || token === undefined) throw new Error(`No running Host published its endpoint in ${homeDir}.`);
  return connectHostRpc(dialRuntimeDaemonHostRpc(runtimeDaemonEndpointFromState(state)), {
    client: { name, version: '1.0.0', instanceId: `${name}-${process.pid}` },
    auth: { scheme: 'ipc', token },
  });
}

/**
 * Starts a real Host that exits CONNECTED_HOST_IDLE_FIXTURE_MS after its last
 * client leaves, and connects one v2 client. The launcher's `exitWhenIdle`
 * fixes that window at 30 s, so the tests start the Host process directly.
 */
async function startIdleExitHost(
  homeDir: string,
  name: string,
  options: { readonly delayAttachMs?: number } = {},
): Promise<HostRpcClient> {
  const ensured = await ensureRuntimeDaemonProcess({
    homeDir, profile: RUNTIME_HOST_SLOT, orphanExitMs: CONNECTED_HOST_IDLE_FIXTURE_MS, startupTimeoutMs: 30_000,
  });
  if (options.delayAttachMs !== undefined) {
    // Deschedule only this caller while the independent Host runs.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, options.delayAttachMs);
  }
  const token = readRuntimeDaemonToken(ensured.paths);
  if (token === undefined) throw new Error('The started Host published no local credential.');
  return connectHostRpc(dialRuntimeDaemonHostRpc(ensured.endpoint), {
    client: { name, version: '1.0.0', instanceId: `${name}-${process.pid}` },
    auth: { scheme: 'ipc', token },
  });
}

async function waitForDaemonState(
  profile: string,
  homeDir: string,
  present: boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const paths = resolveRuntimeDaemonPaths(homeDir, profile);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const exists = fs.existsSync(paths.stateFile) || fs.existsSync(paths.lockFile);
    if (exists === present) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for daemon state present=${present}.`);
}

async function waitForHealthyDaemonStatus(
  paths: ReturnType<typeof resolveRuntimeDaemonPaths>,
  expected: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastObservation: Awaited<ReturnType<typeof observeRuntimeDaemonHealth>> | undefined;
  while (Date.now() <= deadline) {
    const observation = await observeRuntimeDaemonHealth(paths);
    lastObservation = observation;
    if (
      observation.endpointReachable
      && observation.identityMatches
      && observation.state?.status === expected
    ) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for healthy daemon status=${expected}; last observation: ${JSON.stringify({
    status: lastObservation?.state?.status, pidAlive: lastObservation?.pidAlive,
    endpointReachable: lastObservation?.endpointReachable, identityMatches: lastObservation?.identityMatches,
  })}`);
}

async function waitForDaemonPidExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isRuntimeDaemonPidAlive(pid)) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for daemon PID ${pid} to exit.`);
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function readDaemonPid(homeDir: string, profile: string): number {
  const paths = resolveRuntimeDaemonPaths(homeDir, profile);
  const state: unknown = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
  if (
    state === null
    || typeof state !== 'object'
    || !('pid' in state)
    || typeof state.pid !== 'number'
  ) {
    throw new Error(`Daemon profile ${profile} did not publish a numeric PID.`);
  }
  return state.pid;
}

function readDaemonSupervisorPid(homeDir: string, profile: string): number {
  const paths = resolveRuntimeDaemonPaths(homeDir, profile);
  const owner = JSON.parse(fs.readFileSync(paths.lockFile, 'utf8')) as {
    readonly supervisorPid?: unknown;
  };
  if (typeof owner.supervisorPid !== 'number') {
    throw new Error(`Runtime daemon ${profile} has no Windows Job supervisor PID.`);
  }
  return owner.supervisorPid;
}

function readDaemonBootstrapLog(homeDir: string, profile: string): string {
  const logFile = runtimeDaemonBootstrapLogPath(resolveRuntimeDaemonPaths(homeDir, profile));
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '<missing>';
}

function readDaemonResultPid(result: Readonly<Record<string, unknown>>, profile: string): number {
  const state = result.state;
  if (
    state === null
    || typeof state !== 'object'
    || !('pid' in state)
    || typeof state.pid !== 'number'
  ) {
    throw new Error(`Daemon profile ${profile} did not return a numeric PID.`);
  }
  return state.pid;
}

async function waitForManagedChildPid(
  configHome: string,
  expectedArg: string,
): Promise<number> {
  const registryDir = path.join(configHome, 'runtime', 'processes', 'children');
  const deadline = Date.now() + 30_000;
  while (Date.now() <= deadline) {
    if (fs.existsSync(registryDir)) {
      for (const entry of fs.readdirSync(registryDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(
            fs.readFileSync(path.join(registryDir, entry.name), 'utf8'),
          );
        } catch {
          continue;
        }
        if (
          parsed !== null
          && typeof parsed === 'object'
          && 'pid' in parsed
          && typeof parsed.pid === 'number'
          && 'args' in parsed
          && Array.isArray(parsed.args)
          && (parsed.args as readonly unknown[]).includes(expectedArg)
        ) return parsed.pid;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for managed child registered with ${expectedArg}.`);
}

async function stopDaemonBestEffort(homeDir: string): Promise<void> {
  const daemonRoot = path.join(homeDir, '.kodax', 'runtime', 'daemon');
  if (!fs.existsSync(daemonRoot)) return;
  for (const entry of fs.readdirSync(daemonRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const profile = entry.name;
    try {
      const result = await runDaemonCommand([
        'stop',
        '--home',
        homeDir,
        '--timeout-ms',
        '3000',
        '--json',
      ], {}, 10_000);
      if (result.stopped !== true) throw new Error('Test daemon did not stop.');
    } catch {
      try {
        // Fixture state can deliberately name an unrelated live PID (including
        // this worker). Force cleanup must retain the daemon's ownership check.
        const result = await runDaemonCommand([
          'stop', '--home', homeDir,
          '--timeout-ms', '3000', '--force', '--json',
        ], {}, 10_000);
        if (result.stopped !== true) throw new Error('Verified test daemon stop was refused.');
      } catch (error) {
        // Leave the temporary scope intact when verified cleanup fails.
        throw new Error(`Failed to clean up test daemon ${profile} in ${homeDir}.`, { cause: error });
      }
    }
  }
}
