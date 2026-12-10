import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ call: vi.fn(), close: vi.fn() }));
const storage = vi.hoisted(() => ({ delete: vi.fn(async () => {}), deleteAll: vi.fn(async () => {}) }));
const acp = vi.hoisted(() => ({
  find: vi.fn(async () => [{ id: 'acp-1' }]),
  archive: vi.fn(async (_storage: unknown, candidates: readonly unknown[]) => candidates),
}));

vi.mock('@kodax-ai/host/internal/local-host-client', () => ({ ensureKodaXHostClient: vi.fn(async () => host) }));
vi.mock('../acp_session_cleanup.js', () => ({
  findAcpPollutionCandidates: acp.find,
  archiveAcpPollutionCandidates: acp.archive,
}));
vi.mock('@kodax-ai/host/headless', async (importOriginal) => ({
  ...await importOriginal<typeof import('@kodax-ai/host/headless')>(),
  FileSessionStorage: class {
    delete = storage.delete;
    deleteAll = storage.deleteAll;
  },
}));

const { configureKodaXSessionsCommand, rejectRemovedSessionOperation } = await import('./sessions.js');

const SESSION = { id: 'session-1', title: 'Fix the parser', archived: false, messageCount: 4, lastMessageAt: Date.parse('2026-11-20T10:00:00Z') };

let stdout = '';
let stderr = '';

async function kodax(...args: string[]): Promise<void> {
  const program = new Command().name('kodax').exitOverride();
  configureKodaXSessionsCommand(program, '9.9.9');
  await program.parseAsync(['node', 'kodax', ...args]);
}

beforeEach(() => {
  stdout = '';
  stderr = '';
  host.call.mockResolvedValue({ items: [SESSION] });
  vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { stdout += `${parts.join(' ')}\n`; });
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => { stdout += String(chunk); return true; });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => { stderr += String(chunk); return true; });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  process.exitCode = undefined;
});

describe('kodax sessions', () => {
  it.each([[['sessions']], [['sessions', 'list']]])('%j lists the project sessions from the Host', async (args) => {
    await kodax(...args);
    expect(host.call).toHaveBeenCalledWith('session.list', expect.objectContaining({ projectRoot: process.cwd() }));
    expect(stdout).toContain('session-1 [4]');
    expect(stdout).toContain('Fix the parser');
    expect(host.close).toHaveBeenCalledTimes(1);
  });

  it.each([[['sessions', 'list', '--json']], [['sessions', '--json']]])('%j prints the list as JSON', async (args) => {
    await kodax(...args);
    expect(JSON.parse(stdout)).toEqual([expect.objectContaining({ id: 'session-1', msgCount: 4 })]);
  });

  it('says so when there is nothing to resume', async () => {
    host.call.mockResolvedValue({ items: [] });
    await kodax('sessions', 'list');
    expect(stdout).toContain('No resumable sessions.');
  });

  it('deletes one session by id', async () => {
    await kodax('sessions', 'delete', 'session-1');
    expect(storage.delete).toHaveBeenCalledWith('session-1');
    expect(stdout).toContain('Deleted session: session-1');
  });

  it('deletes every session', async () => {
    await kodax('sessions', 'delete-all');
    expect(storage.deleteAll).toHaveBeenCalledTimes(1);
  });

  it('previews ACP cleanup and archives only with --apply', async () => {
    await kodax('sessions', 'cleanup-acp');
    expect(acp.archive).not.toHaveBeenCalled();
    expect(stdout).toContain('Re-run with --apply');
    await kodax('sessions', 'cleanup-acp', '--apply');
    expect(acp.archive).toHaveBeenCalledTimes(1);
  });
});

describe('retired -s session operations', () => {
  it.each([
    ['list', 'kodax sessions list'],
    ['delete', 'kodax sessions delete <id>'],
    ['delete session-2', 'kodax sessions delete <id>'],
    ['delete-all', 'kodax sessions delete-all'],
    ['cleanup-acp', 'kodax sessions cleanup-acp'],
  ])('rejects -s %s with exit code 2 and points at %s', (session, replacement) => {
    expect(rejectRemovedSessionOperation(session)).toBe(true);
    expect(process.exitCode).toBe(2);
    expect(stderr).toContain('was removed in 0.8.0');
    expect(stderr).toContain(`\`${replacement}\``);
    expect(host.call).not.toHaveBeenCalled();
    expect(storage.delete).not.toHaveBeenCalled();
    expect(storage.deleteAll).not.toHaveBeenCalled();
    expect(acp.archive).not.toHaveBeenCalled();
  });

  it('leaves -s <id> and -s resume to the resume path', () => {
    expect(rejectRemovedSessionOperation('resume')).toBe(false);
    expect(rejectRemovedSessionOperation('session-1')).toBe(false);
    expect(process.exitCode).toBeUndefined();
    expect(stderr).toBe('');
  });
});
