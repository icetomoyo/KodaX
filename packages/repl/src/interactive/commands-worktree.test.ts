import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./worktree-command.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./worktree-command.js')>(),
  createGitWorktree: vi.fn(async () => ({ path: 'C:/work/repo-feat-x', branch: 'feat-x', createdBranch: true })),
}));

import { BUILTIN_COMMANDS, type CommandCallbacks, type CurrentConfig } from './commands.js';
import { createInteractiveContext, type InteractiveContext } from './context.js';

const worktree = BUILTIN_COMMANDS.find(command => command.name === 'worktree')!;
const config = {} as CurrentConfig;

function callbacks(overrides: Partial<CommandCallbacks> = {}): CommandCallbacks {
  return {
    saveSession: vi.fn(async () => undefined),
    clearHistory: vi.fn(),
    getSessionStatus: vi.fn(async () => ({ messageCount: 2 })),
    ...overrides,
  } as unknown as CommandCallbacks;
}

describe('/worktree <name>', () => {
  let context: InteractiveContext;
  let output: () => string;

  beforeEach(async () => {
    context = await createInteractiveContext({ gitRoot: 'C:/work/repo', sessionId: 'old-session' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    output = () => log.mock.calls.flat().join('\n');
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it('saves the current session and continues in a new session in the new worktree', async () => {
    const startNewSession = vi.fn(async () => undefined);
    const cb = callbacks({ startNewSession });
    await worktree.handler(['feat-x'], context, cb, config);
    expect(cb.saveSession).toHaveBeenCalledOnce();
    expect(startNewSession).toHaveBeenCalledWith('C:/work/repo-feat-x');
    expect(output()).toContain('Now working in C:/work/repo-feat-x');
    expect(output()).toContain('/resume old-session');
  });

  it('prints how to launch there when this client cannot switch sessions', async () => {
    await worktree.handler(['feat-x'], context, callbacks(), config);
    expect(output()).toContain('Launch with: cd "C:/work/repo-feat-x" && kodax');
  });

  it('keeps the worktree and says how to reach it when the switch fails', async () => {
    const cb = callbacks({ startNewSession: vi.fn(async () => { throw new Error('Host unavailable'); }) });
    await worktree.handler(['feat-x'], context, cb, config);
    expect(output()).toContain('Worktree ready: C:/work/repo-feat-x');
    expect(output()).toContain('Host unavailable');
    expect(output()).toContain('cd "C:/work/repo-feat-x" && kodax');
  });
});
