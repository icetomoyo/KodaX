import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('@kodax-ai/host/internal/windows-text-transaction', () => ({
  probeTrustedTextNativeBinding: () => ({ ready: true, protocol: 4 }),
}));

import { runDoctor } from './kodax_doctor.js';
import {
  RUNTIME_HOST_SLOT, resolveRuntimeDaemonPathsFromConfigHome, writeRuntimeDaemonState,
} from '@kodax-ai/host/internal/runtime-daemon/state';

describe('kodax doctor trusted text diagnostic', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('reports an explicitly requested native binding load and protocol check', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
      output.push(String(value));
    });

    await runDoctor('test', true, { nativeText: true });

    expect(output).toHaveLength(1);
    expect(JSON.parse(output[0]!)).toMatchObject({
      version: 'test',
      trustedTextNative: { ready: true, protocol: 4 },
    });
  });

  it('does not load or report native state during the default read-only doctor', async () => {
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => {
      output.push(String(value));
    });

    await runDoctor('test', true);

    expect(JSON.parse(output[0]!)).not.toHaveProperty('trustedTextNative');
  });

  it('diagnoses corrupt config and historical locks without revealing content or mutating them', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-retained-'));
    vi.stubEnv('KODAX_HOME', home);
    const config = path.join(home, 'config.json');
    const lock = `${config}.write.lock`;
    const owner = path.join(home, 'runtime', 'daemon', 'default', 'owner-policy.lock');
    const migration = path.join(home, 'sessions', '.migration-lock');
    const oauth = path.join(home, 'provider-oauth', `${'a'.repeat(64)}.sealed.lock`);
    const writer = path.join(home, 'sessions', '.write-locks', `${'b'.repeat(64)}.lock`);
    fs.mkdirSync(path.dirname(owner), { recursive: true });
    fs.mkdirSync(migration, { recursive: true });
    fs.mkdirSync(oauth, { recursive: true });
    fs.mkdirSync(path.dirname(writer), { recursive: true });
    fs.writeFileSync(writer, '');
    fs.writeFileSync(config, '{"apiKey":"NEVER_PRINT_CREDENTIAL",}');
    fs.writeFileSync(lock, '');
    fs.writeFileSync(owner, '{');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    try {
      await runDoctor('test', true);
      const report = JSON.parse(output[0]!) as { coreConfig: { state: string; path: string; offset: number }; locks: { items: { path: string }[] } };
      expect(report.coreConfig).toMatchObject({ state: 'invalid', path: config, offset: expect.any(Number) });
      expect(report.locks.items.map(item => item.path)).toEqual(expect.arrayContaining([lock, owner, migration, oauth, writer]));
      expect(report.locks.items).toContainEqual(expect.objectContaining({ path: owner, record: 'invalid-json', ownership: 'unverified' }));
      expect(output[0]).not.toContain('NEVER_PRINT_CREDENTIAL');
      expect(fs.readFileSync(config, 'utf8')).toBe('{"apiKey":"NEVER_PRINT_CREDENTIAL",}');
      expect(fs.readFileSync(lock, 'utf8')).toBe('');
      expect(fs.readFileSync(owner, 'utf8')).toBe('{');
      expect(fs.existsSync(migration)).toBe(true);
      expect(fs.existsSync(oauth)).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('does not traverse a directory alias while inspecting retained locks', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-alias-'));
    const home = path.join(root, 'home');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(home);
    fs.mkdirSync(path.join(outside, 'daemon', 'default'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'daemon', 'default', 'owner-policy.lock'), 'private');
    fs.symlinkSync(outside, path.join(home, 'runtime'), process.platform === 'win32' ? 'junction' : 'dir');
    vi.stubEnv('KODAX_HOME', home);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    try {
      await runDoctor('test', true);
      expect(output[0]).not.toContain('owner-policy.lock');
      expect(JSON.parse(output[0]!).locks.items).toContainEqual({ path: path.join(home, 'runtime'), state: 'alias' });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('distinguishes unreadable ownership records and reclamation claims without claiming they are abandoned', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-lock-records-'));
    vi.stubEnv('KODAX_HOME', home);
    const lock = path.join(home, 'config.json.write.lock');
    const claim = `${lock}.reclaim.fixture`;
    const migration = path.join(home, 'sessions', '.migration-lock');
    fs.mkdirSync(migration, { recursive: true });
    fs.writeFileSync(lock, '');
    fs.writeFileSync(claim, JSON.stringify({ version: 1, pid: process.pid, nonce: 'DO_NOT_PRINT_OWNER_NONCE' }));
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    try {
      await runDoctor('test', true);
      const report = JSON.parse(output[0]!);
      expect(report.locks.items).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: lock, record: 'empty', ownership: 'unverified' }),
        expect.objectContaining({ path: claim, kind: 'reclamation-claim', record: 'json-object', ownership: 'unverified' }),
        expect.objectContaining({ path: migration, record: 'missing', ownership: 'unverified' }),
      ]));
      expect(output[0]).not.toContain('DO_NOT_PRINT_OWNER_NONCE');
      expect(fs.readFileSync(lock, 'utf8')).toBe('');
      expect(fs.existsSync(claim)).toBe(true);
      expect(fs.existsSync(migration)).toBe(true);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('reports the Host state and fails only when something is broken', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-host-'));
    vi.stubEnv('KODAX_HOME', home);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    const doctor = async (): Promise<{ report: { host: { state: string } }; exitCode: number }> => {
      output.length = 0;
      const exitCode = await runDoctor('test', true);
      return { report: JSON.parse(output[0]!), exitCode };
    };
    try {
      // No Host running is a normal state, not a failure.
      expect(await doctor()).toMatchObject({ report: { host: { state: 'stopped' } }, exitCode: 0 });

      // A live process owns the state file but nothing answers at its endpoint.
      writeRuntimeDaemonState(resolveRuntimeDaemonPathsFromConfigHome(home, RUNTIME_HOST_SLOT), {
        runtimeId: 'doctor-unreachable', profile: RUNTIME_HOST_SLOT, pid: process.pid,
        startedAt: new Date().toISOString(), version: 'test', status: 'ready',
        endpoint: process.platform === 'win32'
          ? `\\\\.\\pipe\\kodax-doctor-missing-${process.pid}`
          : path.join(home, 'missing.sock'),
      });
      expect(await doctor()).toMatchObject({ report: { host: { state: 'unreachable' } }, exitCode: 1 });

      fs.rmSync(path.join(home, 'runtime'), { recursive: true, force: true });
      fs.writeFileSync(path.join(home, 'config.json'), '{');
      expect(await doctor()).toMatchObject({ report: { host: { state: 'stopped' } }, exitCode: 1 });
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('reports the RepoIntel v2 engine: off by default, and how to supply a missing program without failing', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-repo-intel-'));
    vi.stubEnv('KODAX_HOME', home);
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    try {
      await runDoctor('test', true);
      expect(JSON.parse(output[0]!)).toMatchObject({ repoIntel: { enabled: false } });

      const missing = path.join(home, 'kodax-repo-intel');
      vi.stubEnv('KODAX_REPO_INTELLIGENCE_ENGINE', 'v2');
      vi.stubEnv('KODAX_REPO_INTELLIGENCE_ENGINE_PATH', missing);
      output.length = 0;
      expect(await runDoctor('test', true)).toBe(0);
      expect(JSON.parse(output[0]!)).toMatchObject({ repoIntel: { enabled: true, searched: [missing] } });

      output.length = 0;
      await runDoctor('test', false);
      expect(output.join('\n')).toMatch(/RepoIntel v2 engine\r?\n {2}✗ program not found[\s\S]*KODAX_REPO_INTELLIGENCE_ENGINE_PATH/);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it('never treats digits in a parser excerpt as an offset', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kodax-doctor-excerpt-'));
    vi.stubEnv('KODAX_HOME', home);
    fs.writeFileSync(path.join(home, 'config.json'), '{"key": position 123456789}');
    const output: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((value?: unknown) => { output.push(String(value)); });
    try {
      await runDoctor('test', true);
      // Older Node parsers may report the true syntax position instead of an excerpt.
      expect([undefined, 8]).toContain(JSON.parse(output[0]!).coreConfig.offset);
      expect(output[0]).not.toContain('123456789');
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
