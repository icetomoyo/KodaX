import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { KodaXOptions, KodaXTrustedTextMutationHost } from '@kodax-ai/coding';

const mocks = vi.hoisted(() => ({
  clientOptions: [] as KodaXOptions[],
  clientRunners: [] as Array<(options: KodaXOptions, prompt: string) => Promise<unknown>>,
  createTaskRunner: vi.fn(),
  createDefaultAgent: vi.fn(),
  host: {
    snapshot: vi.fn(),
    commit: vi.fn(),
  } as KodaXTrustedTextMutationHost,
  createHost: vi.fn(),
  managed: vi.fn(),
  run: vi.fn(),
  start: vi.fn(),
  substrate: vi.fn(),
  catastrophic: vi.fn((command: string): string | undefined => (
    command === 'rm -rf /' ? 'It deletes the filesystem root.' : undefined
  )),
}));

vi.mock('@kodax-ai/coding', () => ({
  KodaXClient: class {
    constructor(options: KodaXOptions, run: (options: KodaXOptions, prompt: string) => Promise<unknown>) {
      mocks.clientOptions.push(options);
      mocks.clientRunners.push(run);
    }
  },
  agentHomeWriteRefusal: () => undefined,
  allowAll: async () => true,
  assertTrustedTextMutationPolicy: vi.fn(),
  detectCatastrophicShellCommand: mocks.catastrophic,
  isAgentHomeHostLoadedTarget: () => false,
  isAlwaysConfirmPath: () => false,
  isPlanModeAllowedPath: () => false,
  isUserOwnedKodaXStatePath: () => false,
  resolveToolTargetPath: (path: string) => path,
  createDefaultCodingAgent: mocks.createDefaultAgent,
  createKodaXTaskRunner: mocks.createTaskRunner,
  runKodaX: mocks.run,
  runManagedTask: mocks.managed,
  startKodaX: mocks.start,
}));

vi.mock('./windows-text-transaction.js', () => ({
  createTrustedTextMutationHost: mocks.createHost,
}));

import { allowAll } from '@kodax-ai/coding';
import {
  Client,
  createDefaultCodingAgent,
  createKodaXTaskRunner,
  KodaXClient,
  runKodaX,
  runManagedTask,
  startKodaX,
} from './trusted-coding-entry.js';

function options(context: KodaXOptions['context'] = {}): KodaXOptions {
  return { provider: 'test', context };
}

describe('KodaX direct coding entries', () => {
  beforeEach(() => {
    mocks.clientOptions.length = 0;
    mocks.clientRunners.length = 0;
    mocks.createHost.mockReset().mockReturnValue(mocks.host);
    mocks.createDefaultAgent.mockReset().mockImplementation((overrides) => ({
      name: 'kodax/coding/default',
      instructions: 'coding',
      substrateExecutor: mocks.substrate,
      ...overrides,
    }));
    mocks.createTaskRunner.mockReset().mockImplementation((runnerOptions) => runnerOptions);
    mocks.managed.mockReset().mockResolvedValue({ success: true });
    mocks.run.mockReset().mockResolvedValue({ success: true });
    mocks.start.mockReset().mockReturnValue({ result: Promise.resolve({ success: true }) });
    mocks.substrate.mockReset().mockResolvedValue({ output: 'done', messages: [] });
  });

  it('binds the native trusted-text host to runKodaX workspace options', async () => {
    await runKodaX(options({ gitRoot: 'C:\\repo', executionCwd: 'C:\\repo\\work' }), 'write');

    expect(mocks.createHost).toHaveBeenCalledOnce();
    const roots = mocks.createHost.mock.calls[0]?.[0] as () => readonly string[];
    expect(roots()).toEqual(['C:\\repo', 'C:\\repo\\work']);
    expect(mocks.run.mock.calls[0]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
  });

  it('keeps the Host approval member when it wraps tool admission', async () => {
    const requestToolApproval = vi.fn(async () => true);
    await runKodaX({ ...options({ gitRoot: 'C:\\repo' }), events: { requestToolApproval } }, 'write');

    expect(mocks.run.mock.calls[0]?.[0].events?.requestToolApproval).toBe(requestToolApproval);
  });

  it('leaves tool approval unset when the embedder set none, so only read-only tools run', async () => {
    await runKodaX(options({ gitRoot: 'C:\repo' }), 'write');

    expect(mocks.run.mock.calls[0]?.[0].events?.beforeToolExecute).toBeUndefined();
  });

  it('asks the embedder approval callback and passes its verdict through', async () => {
    const beforeToolExecute = vi.fn(async () => 'No writes today.');
    await runKodaX({ ...options({ gitRoot: 'C:\repo' }), events: { beforeToolExecute } }, 'write');

    const wrapped = mocks.run.mock.calls[0]?.[0].events?.beforeToolExecute;
    expect(wrapped).not.toBe(beforeToolExecute);
    await expect(wrapped?.('write', { path: 'a.ts' }, { toolId: 't1' })).resolves.toBe('No writes today.');
    expect(beforeToolExecute).toHaveBeenCalledWith('write', { path: 'a.ts' }, { toolId: 't1' });
  });

  it('lets allowAll run routine commands but refuses a Full Access command nobody can undo', async () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation(() => undefined);
    try {
      await runKodaX({
        ...options({ gitRoot: 'C:\repo', resolveShellPermissionMode: () => 'full-access' }),
        events: { beforeToolExecute: allowAll },
      }, 'clean');
      const wrapped = mocks.run.mock.calls[0]?.[0].events?.beforeToolExecute;
      await expect(wrapped?.('bash', { command: 'rm -rf node_modules' }, { toolId: 't1' })).resolves.toBe(true);
      await expect(wrapped?.('bash', { command: 'rm -rf /' }, { toolId: 't2' }))
        .resolves.toContain('Full Access still needs the user');
      expect(warn).toHaveBeenCalledWith(expect.any(String), { code: 'KODAX_ALLOW_ALL_REFUSED' });
    } finally { warn.mockRestore(); }
  });

  it('runs a command nobody can undo when the embedder hook itself approves', async () => {
    await runKodaX({
      ...options({ gitRoot: 'C:\repo', resolveShellPermissionMode: () => 'full-access' }),
      events: { beforeToolExecute: async () => true },
    }, 'clean');
    const wrapped = mocks.run.mock.calls[0]?.[0].events?.beforeToolExecute;
    await expect(wrapped?.('bash', { command: 'rm -rf /' }, { toolId: 't1' })).resolves.toBe(true);
  });

  it('preserves an explicit embedder host without creating a competing authority', async () => {
    const explicit = { snapshot: vi.fn(), commit: vi.fn() } as KodaXTrustedTextMutationHost;
    const input = options({ trustedTextMutationHost: explicit });

    await runKodaX(input, 'write');

    expect(mocks.createHost).not.toHaveBeenCalled();
    expect(mocks.run.mock.calls[0]?.[0]).toBe(input);
  });

  it('reads newly registered workspace roots when each transaction starts', async () => {
    const registered: string[] = [];
    await runKodaX(options({
      executionCwd: 'C:\\repo',
      workspaceSandboxRoots: {
        list: () => registered,
        register: vi.fn(),
        unregister: vi.fn(),
      },
    }), 'write');
    const roots = mocks.createHost.mock.calls[0]?.[0] as () => readonly string[];

    registered.push('C:\\linked-worktree');

    expect(roots()).toEqual(['C:\\repo', 'C:\\repo', 'C:\\linked-worktree']);
  });

  it('binds startKodaX immediately and a fresh Client authority per send', async () => {
    startKodaX(options({ executionCwd: 'C:\\repo' }), 'write');
    new KodaXClient(options({ executionCwd: 'C:\\repo' }));
    new Client(options({ executionCwd: 'C:\\repo' }));

    expect(mocks.start.mock.calls[0]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
    expect(mocks.clientOptions[0]?.context?.trustedTextMutationHost).toBeUndefined();
    expect(mocks.clientOptions[1]?.context?.trustedTextMutationHost).toBeUndefined();
    await mocks.clientRunners[0]!(mocks.clientOptions[0]!, 'first');
    await mocks.clientRunners[0]!(mocks.clientOptions[0]!, 'second');
    expect(mocks.createHost).toHaveBeenCalledTimes(3);
    expect(mocks.run.mock.calls[0]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
    expect(mocks.run.mock.calls[1]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
  });

  it('binds the native authority to the public managed-task entry', async () => {
    await runManagedTask(options({ executionCwd: 'C:\\repo' }), 'write');

    expect(mocks.managed.mock.calls[0]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
  });

  it('binds the final per-task options for the public task-runner factory', async () => {
    const customRun = vi.fn().mockResolvedValue({ success: true });
    createKodaXTaskRunner({
      baseOptions: options({ executionCwd: 'C:\\repo' }),
      runAgent: customRun,
      createOptions: (_task, _context, defaults) => ({
        ...defaults,
        context: { executionCwd: 'C:\\linked' },
      }),
    });

    const factoryOptions = mocks.createTaskRunner.mock.calls[0]?.[0];
    expect(factoryOptions.baseOptions.context?.trustedTextMutationHost).toBeUndefined();
    const prepared = factoryOptions.createOptions(
      { id: 'task', title: 'task', prompt: 'write' },
      {},
      factoryOptions.baseOptions,
    );
    expect(prepared.context?.trustedTextMutationHost).toBe(mocks.host);
    const preparedRoots = mocks.createHost.mock.calls[0]?.[0] as () => readonly string[];
    expect(preparedRoots()).toEqual(['C:\\linked', 'C:\\linked']);

    await factoryOptions.runAgent(prepared, 'write');
    expect(customRun.mock.calls[0]?.[0].context?.trustedTextMutationHost).toBe(mocks.host);
    expect(mocks.createHost).toHaveBeenCalledOnce();
  });

  it('binds Runner preset options when the public default coding agent executes', async () => {
    const agent = createDefaultCodingAgent();
    const substrate = agent.substrateExecutor as typeof mocks.substrate;
    await substrate(agent, 'write', {
      presetOptions: options({ executionCwd: 'C:\\repo' }),
    });

    expect(mocks.substrate.mock.calls[0]?.[2].presetOptions.context.trustedTextMutationHost)
      .toBe(mocks.host);
  });
});
