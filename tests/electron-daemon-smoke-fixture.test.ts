import { spawnSync } from 'node:child_process';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

interface ProbeDoctor {
  readonly ready: boolean;
  readonly diagnostics: readonly string[];
  readonly setupRequired: boolean;
}

interface ProbeRunResult {
  readonly status: 'completed';
  readonly sandboxed: true;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

interface ProbeUnavailableResult {
  readonly status: 'unavailable';
  readonly sandboxed: false;
  readonly reason: 'unsupported_policy';
}

type ProbeSandboxResult = ProbeRunResult | ProbeUnavailableResult;

interface ProbeHarness {
  doctor(): Promise<ProbeDoctor>;
  toolBash(context: { readonly abortSignal?: AbortSignal }): Promise<string>;
  runSandboxed(input: {
    readonly args?: readonly string[];
    readonly filesystem?: { readonly denyRead?: readonly string[] };
    readonly signal?: AbortSignal;
  }): Promise<ProbeSandboxResult>;
}

interface GeneratedExtension {
  default(api: {
    registerModelProvider(input: unknown): void;
    registerTool(input: unknown): void;
  }): void;
}

const fixtureSource = readFileSync(
  fileURLToPath(new URL('./fixtures/electron-daemon-smoke/main.cjs', import.meta.url)),
  'utf8',
).replace(/\r\n/g, '\n');
const nodeRequire = createRequire(import.meta.url);
const probeGlobal = globalThis as typeof globalThis & {
  __kodaxElectronProbeHarness?: ProbeHarness;
};

function generateExtension(
  temporaryRoot: string,
  proofPath: string,
  deadlineMs = 1_000,
): string {
  const appDirectory = path.join(temporaryRoot, 'app');
  const stubDirectory = path.join(
    appDirectory,
    'node_modules',
    '@kodax-ai',
    'kodax',
    'dist',
  );
  mkdirSync(stubDirectory, { recursive: true });
  writeFileSync(path.join(appDirectory, 'package.json'), '{"type":"module"}', 'utf8');
  writeFileSync(
    path.join(stubDirectory, 'sdk-llm.js'),
    'export class KodaXBaseProvider {}\n',
    'utf8',
  );
  writeFileSync(
    path.join(stubDirectory, 'sdk-coding.js'),
    [
      'export function toolBash(_input, context) {',
      '  return globalThis.__kodaxElectronProbeHarness.toolBash(context);',
      '}',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    path.join(stubDirectory, 'sdk-sandbox.js'),
    [
      'export function doctorKodaXSandbox() {',
      '  return globalThis.__kodaxElectronProbeHarness.doctor();',
      '}',
      'export function runKodaXSandboxed(input) {',
      '  return globalThis.__kodaxElectronProbeHarness.runSandboxed(input);',
      '}',
    ].join('\n'),
    'utf8',
  );

  const invocationStart = fixtureSource.indexOf('void run().catch');
  const invocationEnd = fixtureSource.indexOf('\n\nasync function run()', invocationStart);
  if (invocationStart < 0 || invocationEnd <= invocationStart) {
    throw new Error('Packaged Electron fixture invocation boundary was not found.');
  }
  const sourceWithoutInvocation =
    fixtureSource.slice(0, invocationStart) + fixtureSource.slice(invocationEnd);
  const fixtureRequire = (specifier: string): unknown => (
    specifier === 'electron'
      ? { app: { on: () => undefined } }
      : nodeRequire(specifier)
  );
  runInNewContext(
    `${sourceWithoutInvocation}\nprepareEnvironmentProbeExtension();`,
    {
      __dirname: appDirectory,
      exports: {},
      module: { exports: {} },
      process: {
        env: {
          ...process.env,
          KODAX_SMOKE_HOME: temporaryRoot,
          KODAX_SMOKE_RESULT: path.join(temporaryRoot, 'result.json'),
          KODAX_SMOKE_DETACH: path.join(temporaryRoot, 'detach'),
          KODAX_SMOKE_GUI_COUNT: path.join(temporaryRoot, 'gui-count'),
          KODAX_SMOKE_ENV_PROOF: proofPath,
          KODAX_SMOKE_ENV_PROOF_DEADLINE_MS: String(deadlineMs),
          KODAX_CONSOLE_PROBE_QUERY: path.join(temporaryRoot, 'query'),
          KODAX_CONSOLE_PROBE_EXECUTABLE: process.execPath,
          KODAX_SMOKE_NODE_EXECUTABLE: process.execPath,
          KODAX_SMOKE_PROFILE_TOOLCHAIN: path.join(temporaryRoot, 'toolchain'),
          KODAX_SMOKE_QUERY_COUNT: '1',
        },
        pid: process.pid,
      },
      require: fixtureRequire,
    },
  );
  return path.join(temporaryRoot, 'daemon-environment-probe.mjs');
}

async function activateExtension(extensionPath: string): Promise<void> {
  const extension = await import(pathToFileURL(extensionPath).href) as GeneratedExtension;
  extension.default({
    registerModelProvider: () => undefined,
    registerTool: () => undefined,
  });
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('Timed out waiting for the packaged Electron probe fixture.');
}

function completedProbe(stdout: string): ProbeRunResult {
  return { status: 'completed', sandboxed: true, exitCode: 0, stdout, stderr: '' };
}

function unsupportedDenyReadProbe(): ProbeUnavailableResult {
  return { status: 'unavailable', sandboxed: false, reason: 'unsupported_policy' };
}

interface JsonSchema {
  readonly properties?: Record<string, JsonSchema>;
  readonly additionalProperties?: boolean;
  readonly minimum?: number;
  readonly maximum?: number;
}

const contract = JSON.parse(readFileSync(
  new URL('../packages/host/src/host-protocol/host-protocol.contract.json', import.meta.url), 'utf8',
)) as { methods: Record<string, { params: JsonSchema }> };

/** The Host refuses every parameter outside the published contract: an undeclared key or an out-of-range number. */
function refuseOutsideContract(schema: JsonSchema | undefined, value: unknown, at: string): void {
  if (typeof value === 'number') {
    if ((schema?.minimum !== undefined && value < schema.minimum)
      || (schema?.maximum !== undefined && value > schema.maximum)) {
      throw new Error(`${at}: ${value} is outside the contract.`);
    }
    return;
  }
  if (!schema || typeof value !== 'object' || value === null || Array.isArray(value)) return;
  const properties = schema.properties ?? {};
  for (const [key, child] of Object.entries(value)) {
    if (schema.additionalProperties === false && !(key in properties)) {
      throw new Error(`${at}: ${key} is outside the contract.`);
    }
    refuseOutsideContract(properties[key], child, `${at}.${key}`);
  }
}

/** A Host that answers the smoke's calls with contract-shaped results. */
function contractHost() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const runsOfSession = new Map<string, string[]>();
  const waitedOnce = new Set<string>();
  let runSequence = 0;
  let sessionSequence = 0;
  return {
    calls,
    client: {
      handshake: { host: { id: 'rt_fixture' } },
      async call(method: string, params: Record<string, unknown>): Promise<unknown> {
        refuseOutsideContract(contract.methods[method]?.params, params, method);
        calls.push({ method, params });
        switch (method) {
          case 'session.create':
            return { session: { id: `session-${++sessionSequence}` } };
          case 'session.settings.update':
            return { revision: 1 };
          case 'input.submit': {
            const runId = `run-${++runSequence}`;
            runsOfSession.set(String(params.sessionId), [...(runsOfSession.get(String(params.sessionId)) ?? []), runId]);
            return { input: { runId } };
          }
          case 'run.wait': {
            // A wait ends at its limit; the Run answers without an outcome until it ends.
            if (!waitedOnce.has(String(params.runId))) {
              waitedOnce.add(String(params.runId));
              return { run: { id: params.runId, phase: 'running' } };
            }
            return { run: { id: params.runId, outcome: { status: 'completed', code: 'ok', finalText: 'done' } } };
          }
          case 'stats.tools':
            return {
              items: [
                ...(runsOfSession.get(String(params.sessionId)) ?? []).map((runId) => ({
                  target: { runId }, sandbox: [{ state: 'applied', backend: 'windows-restricted-user' }],
                })),
                // Another Run's failure is listed last; it is not this Run's observation.
                { target: { runId: 'run-of-another-session' }, sandbox: [{ state: 'unavailable' }] },
              ],
            };
          case 'host.preflight':
            return { clients: [{ type: 'product', connectedAt: 0 }] };
          case 'interaction.respond':
            return {};
          default:
            throw new Error(`${method} is not part of the packaged smoke.`);
        }
      },
      async observeSession(
        _sessionId: string,
        observer: { onView(view: unknown): void },
      ): Promise<{ close(): void }> {
        const id = `permission-${++sessionSequence}`;
        observer.onView({ interactions: [{ id: `question-${id}`, kind: 'question' }, { id, kind: 'permission' }] });
        return { close: () => undefined };
      },
    },
  };
}

afterEach(() => {
  delete probeGlobal.__kodaxElectronProbeHarness;
  vi.restoreAllMocks();
});

describe('packaged Electron daemon environment probe', () => {
  it('awaits event subscription readiness before launching parallel Runtime runs', () => {
    const subscriptionBarrier = fixtureSource.indexOf(
      'await Promise.all(sessions.map((session) => client.observeSession(',
    );
    const parallelRunStart = fixtureSource.indexOf('const runQuery = async (index) =>');

    expect(subscriptionBarrier).toBeGreaterThan(0);
    expect(parallelRunStart).toBeGreaterThan(subscriptionBarrier);
  });

  it('waits for the exact sandbox observation after each parallel Run result', () => {
    const resultSettlement = fixtureSource.indexOf("await client.call('run.wait',");
    const observationSettlement = fixtureSource.indexOf(
      'await verifyAppliedSandboxObservation(session.id, input.runId);',
    );

    expect(resultSettlement).toBeGreaterThan(0);
    expect(observationSettlement).toBeGreaterThan(resultSettlement);
    expect(fixtureSource).toContain("observation.state !== 'applied'");
    expect(fixtureSource).toContain("observation.backend !== 'windows-restricted-user'");
  });

  it('includes the daemon Windows sandbox diagnostic when an observation is not applied', () => {
    const observationFailure = fixtureSource.indexOf(
      '`Run ${runId} reported a non-applied Windows sandbox:',
    );
    const diagnosticRead = fixtureSource.lastIndexOf(
      'readWindowsSandboxDiagnostics()',
      observationFailure,
    );

    expect(observationFailure).toBeGreaterThan(0);
    expect(diagnosticRead).toBeGreaterThan(0);
    expect(diagnosticRead).toBeLessThan(observationFailure);
    expect(fixtureSource).toContain("entry?.data?.source !== 'sandbox:windows-v2'");
  });

  it('drives its queries through the protocol v2 contract', async () => {
    const queryCount = 20;
    const host = contractHost();
    const writes: unknown[] = [];
    let requestSequence = 0;
    const first = fixtureSource.indexOf('  const sessions = await Promise.all(');
    const last = fixtureSource.indexOf('  await waitForFile(detachFile, 90_000);', first);
    expect(first).toBeGreaterThan(0);
    expect(last).toBeGreaterThan(first);
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-query-'));
    try {
      await runInNewContext(`(async () => {\n${fixtureSource.slice(first, last)}})()`, {
        client: host.client,
        createRequestId: () => `request-${++requestSequence}`,
        workspaceDir: path.join(temporaryRoot, 'workspace'),
        homeDir: temporaryRoot,
        parallelSessionCount: 4,
        ordinaryQueryCount: queryCount,
        environmentProof: { probe: 'fixture' },
        consoleProbeQueryFile: path.join(temporaryRoot, 'query.txt'),
        profileToolchainPath: path.join(temporaryRoot, 'toolchain'),
        profileToolchainCmdSetup: 'set "PATH=toolchain;%PATH%"',
        process: { env: {} },
        fs,
        path,
        setTimeout,
        countExecutionDenyReceiptsForPath: () => 0,
        readWindowsSandboxDiagnostics: () => [],
        writeResult: (value: unknown) => writes.push(value),
      });
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
    expect(writes).toHaveLength(1);
    const result = JSON.parse(JSON.stringify(writes[0])) as Record<string, unknown>;
    expect(result).toMatchObject({
      ok: true,
      runtimeId: 'rt_fixture',
      clientCount: 1,
      ordinaryQueryCount: queryCount,
      parallelSessionCount: 4,
      appliedSandboxCount: queryCount,
      executionDenyReceiptCount: 0,
    });
    const submitted = host.calls.filter((call) => call.method === 'input.submit');
    expect(submitted).toHaveLength(queryCount);
    // Every Session answers its own permission once, and no question.
    const responded = host.calls.filter((call) => call.method === 'interaction.respond');
    expect(responded).toHaveLength(4);
    for (const call of responded) {
      expect(call.params.response).toEqual({ kind: 'permission', decision: { type: 'allow_once' } });
    }
  });

  it('requires preconfigured setup and carries cancellable signals', () => {
    expect(fixtureSource).not.toContain('setupKodaXSandbox');
    expect(fixtureSource).not.toContain('Promise.race');
    expect(fixtureSource).toContain('operation(controller.signal)');
    expect(fixtureSource).toContain('abortSignal: signal');
  });

  it.each(['waiting', 'already-aborted'] as const)('does not publish timeout failure before %s cleanup settles', async mode => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-timeout-'));
    const proofPath = path.join(temporaryRoot, 'environment-proof.json');
    let abortObserved = false;
    let releaseCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    try {
      const extensionPath = generateExtension(temporaryRoot, proofPath, 250);
      probeGlobal.__kodaxElectronProbeHarness = {
        doctor: async () => ({ ready: true, diagnostics: [], setupRequired: false }),
        toolBash: async ({ abortSignal }) => {
          if (abortSignal === undefined) throw new Error('Expected a shell probe abort signal.');
          if (mode === 'already-aborted') await waitUntil(() => abortSignal.aborted);
          await new Promise<void>((resolve) => {
            const aborted = () => {
              abortObserved = true;
              resolve();
            };
            if (abortSignal.aborted) aborted();
            else abortSignal.addEventListener('abort', aborted, { once: true });
          });
          await cleanup;
          return 'Exit: 1\ncancelled';
        },
        runSandboxed: async () => completedProbe('unexpected'),
      };
      await activateExtension(extensionPath);
      await waitUntil(() => abortObserved);
      expect(existsSync(proofPath)).toBe(false);
      releaseCleanup();
      await waitUntil(() => existsSync(proofPath));
      const proof = JSON.parse(readFileSync(proofPath, 'utf8')) as {
        readonly probeError?: { readonly phase?: string };
      };
      expect(proof.probeError?.phase).toBe('shell-probe');
    } finally {
      releaseCleanup();
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('lets cold shell admission repair newly materialized persistent ACL guards', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-doctor-'));
    const proofPath = path.join(temporaryRoot, 'environment-proof.json');
    let commandCalls = 0;
    let doctorCalls = 0;
    try {
      const extensionPath = generateExtension(temporaryRoot, proofPath);
      probeGlobal.__kodaxElectronProbeHarness = {
        doctor: async () => {
          doctorCalls += 1;
          return doctorCalls === 1
            ? {
                ready: false,
                diagnostics: ['[acl_guards_missing] setup required'],
                setupRequired: true,
              }
            : { ready: true, diagnostics: [], setupRequired: false };
        },
        toolBash: async () => {
          commandCalls += 1;
          return 'Exit: 0\nshell-probe-ok\nnode-mode=absent\nprofile-toolchain-ok';
        },
        runSandboxed: async (input) => {
          commandCalls += 1;
          if ((input.filesystem?.denyRead?.length ?? 0) > 0) {
            return unsupportedDenyReadProbe();
          }
          return completedProbe('repaired');
        },
      };
      await activateExtension(extensionPath);
      await waitUntil(() => existsSync(proofPath));
      expect(commandCalls).toBe(4);
      expect(doctorCalls).toBe(2);
      expect(readFileSync(proofPath, 'utf8')).not.toContain('probeError');
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('fails closed on a non-guard doctor failure without starting a command', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-doctor-failed-'));
    const proofPath = path.join(temporaryRoot, 'environment-proof.json');
    let commandCalls = 0;
    try {
      const extensionPath = generateExtension(temporaryRoot, proofPath);
      probeGlobal.__kodaxElectronProbeHarness = {
        doctor: async () => ({
          ready: false,
          diagnostics: ['sandbox account generation does not match'],
          setupRequired: true,
        }),
        toolBash: async () => {
          commandCalls += 1;
          return 'unexpected';
        },
        runSandboxed: async () => {
          commandCalls += 1;
          return completedProbe('unexpected');
        },
      };
      await activateExtension(extensionPath);
      await waitUntil(() => existsSync(proofPath));
      expect(commandCalls).toBe(0);
      expect(readFileSync(proofPath, 'utf8')).toContain('preconfigured Windows sandbox');
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('atomically publishes complete success JSON', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-success-'));
    const proofPath = path.join(temporaryRoot, 'environment-proof.json');
    const originalComSpec = process.env.ComSpec;
    try {
      const extensionPath = generateExtension(temporaryRoot, proofPath);
      let directCalls = 0;
      probeGlobal.__kodaxElectronProbeHarness = {
        doctor: async () => ({ ready: true, diagnostics: [], setupRequired: false }),
        toolBash: async () => (
          'Exit: 0\nshell-probe-ok\nnode-mode=absent\nprofile-toolchain-ok'
        ),
        runSandboxed: async (input) => {
          directCalls += 1;
          if ((input.filesystem?.denyRead?.length ?? 0) > 0) {
            return unsupportedDenyReadProbe();
          }
          return completedProbe(directCalls === 1
            ? 'direct-sandbox-ok'
            : 'direct-powershell-ok');
        },
      };
      process.env.ComSpec = process.execPath;
      await activateExtension(extensionPath);
      await waitUntil(() => existsSync(proofPath));
      const proofJson = readFileSync(proofPath, 'utf8');
      const proof = JSON.parse(proofJson) as {
        readonly shellProbe?: string;
        readonly directSandboxProbe?: ProbeRunResult;
        readonly directPowerShellProbe?: ProbeRunResult;
        readonly unsupportedDenyReadProbe?: ProbeUnavailableResult;
        readonly unsupportedDenyReadTargetStarted?: boolean;
      };
      expect(proof.shellProbe).toBe('shell-probe-ok');
      expect(proof.directSandboxProbe?.stdout).toBe('direct-sandbox-ok');
      expect(proof.directPowerShellProbe?.stdout).toBe('direct-powershell-ok');
      expect(proof.unsupportedDenyReadProbe?.reason).toBe('unsupported_policy');
      expect(proof.unsupportedDenyReadTargetStarted).toBe(false);
      expect(proofJson.startsWith('{') && proofJson.endsWith('}')).toBe(true);
      expect(existsSync(`${proofPath}.${process.pid}.1.tmp`)).toBe(false);
    } finally {
      if (originalComSpec === undefined) delete process.env.ComSpec;
      else process.env.ComSpec = originalComSpec;
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('observes final publication failure without an unhandled rejection', async () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-publish-'));
    const proofPath = path.join(temporaryRoot, 'environment-proof.json');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const extensionPath = generateExtension(temporaryRoot, proofPath);
      mkdirSync(proofPath);
      probeGlobal.__kodaxElectronProbeHarness = {
        doctor: async () => ({ ready: false, diagnostics: ['not ready'], setupRequired: true }),
        toolBash: async () => 'unexpected',
        runSandboxed: async () => completedProbe('unexpected'),
      };
      await activateExtension(extensionPath);
      await waitUntil(() => stderr.mock.calls.some((call) => (
        String(call[0]).includes('environment proof publication failed')
      )));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });

  it('generates a syntactically valid environment probe extension', () => {
    const temporaryRoot = mkdtempSync(path.join(tmpdir(), 'kodax-electron-probe-syntax-'));
    try {
      const extensionPath = generateExtension(
        temporaryRoot,
        path.join(temporaryRoot, 'environment-proof.json'),
      );
      const syntax = spawnSync(process.execPath, ['--check', extensionPath], {
        encoding: 'utf8',
        windowsHide: true,
      });
      expect(syntax.status, syntax.stderr).toBe(0);
    } finally {
      rmSync(temporaryRoot, { force: true, recursive: true });
    }
  });
});
