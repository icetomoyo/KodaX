import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('runtime config patch validation', () => {
  let tempRoot: string;
  let previousKodaxHome: string | undefined;

  beforeEach(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-runtime-config-'));
    previousKodaxHome = process.env.KODAX_HOME;
    process.env.KODAX_HOME = path.join(tempRoot, '.kodax');
    vi.resetModules();
  });

  afterEach(async () => {
    vi.restoreAllMocks(); syncBuiltinESMExports();
    if (previousKodaxHome === undefined) {
      delete process.env.KODAX_HOME;
    } else {
      process.env.KODAX_HOME = previousKodaxHome;
    }
    vi.resetModules();
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it('keeps the committed file and execution defaults when a Runtime patch disk write fails', async () => {
    const configFile = path.join(tempRoot, '.kodax', 'config.json');
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    await fs.writeFile(configFile, JSON.stringify({ model: 'before', unknown: { retain: true },
      apiKeys: { deepseek: 'fixture-runtime-preserve-account' } }));
    const { createKodaXRuntime } = await import('../tests/runtime-fixture.js');
    const runtime = await createKodaXRuntime({ homeDir: tempRoot });
    const original = await fs.readFile(configFile, 'utf8');
    const previousTokens = process.env.KODAX_MAX_OUTPUT_TOKENS;
    const write = syncFs.writeFileSync;
    const fault = vi.spyOn(syncFs, 'writeFileSync').mockImplementation((target, data, options) => {
      if (typeof data === 'string' && data.includes('fixture-runtime-preserve-account')) {
        write(target, data.slice(0, 17), options);
        throw Object.assign(new Error('Fixture disk full'), { code: 'ENOSPC' });
      }
      write(target, data, options);
    });
    syncBuiltinESMExports();
    try {
      await expect(runtime.config.patch({ model: 'after', maxOutputTokens: 1234 })).rejects.toThrow('Fixture disk full');
      expect(await fs.readFile(configFile, 'utf8')).toBe(original);
      expect(process.env.KODAX_MAX_OUTPUT_TOKENS).toBe(previousTokens);
      expect(await runtime.config.read()).toMatchObject({ model: 'before', unknown: { retain: true } });
      fault.mockRestore(); syncBuiltinESMExports();
      await runtime.config.patch({ model: 'after' });
      expect(JSON.parse(await fs.readFile(configFile, 'utf8'))).toMatchObject({ model: 'after', unknown: { retain: true },
        apiKeys: { deepseek: 'fixture-runtime-preserve-account' } });
    } finally { fault.mockRestore(); syncBuiltinESMExports(); await runtime.close(); }
  });

  it.each([{ broken: 'fixture-saved-account' }, [
    { name: 'duplicate', protocol: 'openai', baseUrl: 'https://example.local/v1', apiKeyEnv: 'FIXTURE_UNUSED_KEY', model: 'fixture' },
    { name: 'duplicate', protocol: 'openai', baseUrl: 'https://example.local/v1', apiKeyEnv: 'FIXTURE_UNUSED_KEY', model: 'fixture' },
  ]])('retains malformed saved provider bindings before accepting a catalog mutation (%#)', async customProviders => {
    const { createKodaXRuntime } = await import('../tests/runtime-fixture.js');
    const runtime = await createKodaXRuntime({ homeDir: tempRoot });
    const file = path.join(tempRoot, '.kodax', 'config.json');
    const original = JSON.stringify({ customProviders });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, original);
    try {
      await expect(runtime.catalog.upsertCustomProvider({ name: 'new', protocol: 'openai', baseUrl: 'https://example.local/v1',
        apiKeyEnv: 'FIXTURE_UNUSED_KEY', model: 'fixture' })).rejects.toThrow(/core configuration/i);
      expect(await fs.readFile(file, 'utf8')).toBe(original);
    } finally { await runtime.close(); }
  });

  it('allows explicit public keys and rejects admin-plane keys that have dedicated APIs', async () => {
    const { createKodaXRuntime } = await import("../tests/runtime-fixture.js");
    const runtime = await createKodaXRuntime({
      homeDir: tempRoot,
      sessionsDir: path.join(tempRoot, 'sessions'),
    });
    const configFile = path.join(process.env.KODAX_HOME ?? '', 'config.json');

    try {
      await expect(runtime.config.patch({
        provider: 'openai',
        model: 'gpt-test',
        repoIntelligenceMode: 'light',
      })).resolves.toMatchObject({
        provider: 'openai',
        model: 'gpt-test',
        repoIntelligenceMode: 'light',
      });

      await expect(runtime.config.patch({
        mcpServers: {},
      } as unknown as Parameters<typeof runtime.config.patch>[0]))
        .rejects.toThrow('runtime.config.patch does not support config key: mcpServers');
      await expect(runtime.config.patch({
        customProviders: [],
      } as unknown as Parameters<typeof runtime.config.patch>[0]))
        .rejects.toThrow('runtime.config.patch does not support config key: customProviders');
      await expect(runtime.config.patch({
        arbitrary: 'value',
      } as unknown as Parameters<typeof runtime.config.patch>[0]))
        .rejects.toThrow('runtime.config.patch does not support config key: arbitrary');

      const persisted = JSON.parse(await fs.readFile(configFile, 'utf8')) as Record<string, unknown>;
      expect(persisted).toMatchObject({
        provider: 'openai',
        model: 'gpt-test',
        repoIntelligenceMode: 'light',
      });
      expect(persisted.mcpServers).toBeUndefined();
      expect(persisted.customProviders).toBeUndefined();
      expect(persisted.arbitrary).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it('reads and writes the extensions of integrations/extensions.json once that file exists, since the Host then ignores config.json\'s', async () => {
    const home = path.join(tempRoot, '.kodax');
    const configFile = path.join(home, 'config.json');
    const extensionsFile = path.join(home, 'integrations', 'extensions.json');
    await fs.mkdir(path.dirname(extensionsFile), { recursive: true });
    await fs.writeFile(configFile, JSON.stringify({ model: 'before', extensions: ['legacy.mjs'] }));
    const { createKodaXRuntime } = await import('../tests/runtime-fixture.js');
    const { runtimeConfigRevision } = await import('@kodax-ai/host/internal/runtime-config-revision');
    const runtime = await createKodaXRuntime({ homeDir: tempRoot });
    const readFile = async (file: string): Promise<unknown> => JSON.parse(await fs.readFile(file, 'utf8'));

    try {
      // Without the file, config.json holds them.
      await expect(runtime.config.read()).resolves.toMatchObject({ extensions: ['legacy.mjs'] });

      await fs.writeFile(extensionsFile, JSON.stringify({ version: 1, paths: ['managed.mjs'] }));
      const managed = await runtime.config.read();
      expect(managed).toMatchObject({ model: 'before', extensions: ['managed.mjs'] });

      await runtime.config.patch({ model: 'after', extensions: ['next.mjs'] }, { expectedRevision: runtimeConfigRevision(managed) });
      await expect(readFile(extensionsFile)).resolves.toEqual({ version: 1, paths: ['next.mjs'] });
      await expect(readFile(configFile)).resolves.toEqual({ model: 'after', extensions: ['legacy.mjs'] });
      await expect(runtime.config.read()).resolves.toMatchObject({ model: 'after', extensions: ['next.mjs'] });

      // A change to that file alone is a change to what a client read.
      const seen = await runtime.config.read();
      await fs.writeFile(extensionsFile, JSON.stringify({ version: 1, paths: ['other.mjs'] }));
      await expect(runtime.config.patch({ model: 'later' }, { expectedRevision: runtimeConfigRevision(seen) }))
        .rejects.toMatchObject({ data: { conflict: 'revision_conflict' } });

      // Clearing them empties the file: removing it would bring config.json's copy back.
      await runtime.config.patch({ extensions: null });
      await expect(readFile(extensionsFile)).resolves.toEqual({ version: 1, paths: [] });
      await expect(runtime.config.read()).resolves.toMatchObject({ extensions: [] });

      // A broken file leaves the rest readable, with no extensions to show.
      await fs.writeFile(extensionsFile, '{ broken');
      const broken = await runtime.config.read() as Record<string, unknown>;
      expect(broken).toMatchObject({ model: 'after' });
      expect(broken.extensions).toBeUndefined();
    } finally {
      await runtime.close();
    }
  });

  it('uses the runtime homeDir for config, custom providers, and MCP servers', async () => {
    const runtimeHome = path.join(tempRoot, 'runtime-home');
    const envHome = path.join(tempRoot, 'env-home');
    process.env.KODAX_HOME = envHome;
    vi.resetModules();
    const { createKodaXRuntime } = await import("../tests/runtime-fixture.js");
    const runtime = await createKodaXRuntime({
      homeDir: runtimeHome,
      sessionsDir: path.join(runtimeHome, '.kodax', 'sessions'),
    });

    try {
      await runtime.config.patch({
        provider: 'openai',
        model: 'home-model',
      });
      await expect(runtime.catalog.upsertCustomProvider({
        name: 'home-custom',
        protocol: 'openai',
        baseUrl: 'https://example.invalid/v1',
        apiKeyEnv: 'HOME_CUSTOM_KEY',
        model: 'home-custom-model',
      })).resolves.toMatchObject({
        name: 'home-custom',
      });
      await expect(runtime.mcp.upsertServer('home-mcp', {
        type: 'stdio',
        command: 'echo',
      })).resolves.toEqual({
        type: 'stdio',
        command: 'echo',
      });
      await expect(runtime.catalog.customProviders()).resolves.toEqual([
        expect.objectContaining({ name: 'home-custom' }),
      ]);
      await expect(runtime.mcp.listServers()).resolves.toEqual({
        'home-mcp': { type: 'stdio', command: 'echo' },
      });

      const runtimeConfigFile = path.join(runtimeHome, '.kodax', 'config.json');
      const runtimeConfig = JSON.parse(await fs.readFile(runtimeConfigFile, 'utf8')) as Record<string, unknown>;
      expect(runtimeConfig).toMatchObject({
        provider: 'openai',
        model: 'home-model',
        customProviders: [expect.objectContaining({ name: 'home-custom' })],
      });
      expect(runtimeConfig.mcpServers).toBeUndefined();
      const mcpConfig = JSON.parse(await fs.readFile(path.join(runtimeHome, '.kodax', 'integrations', 'mcp.json'), 'utf8')) as Record<string, unknown>;
      expect(mcpConfig).toMatchObject({ servers: { 'home-mcp': { type: 'stdio', command: 'echo' } } });
      await expect(fs.access(path.join(envHome, 'config.json'))).rejects.toThrow();
    } finally {
      await runtime.close();
    }
  });

  it('keeps a Host home config, lock and read failure behind v2 config.update and config.get', async () => {
    const home = path.join(tempRoot, 'host-home', '.kodax');
    const envHome = path.join(tempRoot, 'host-env-home');
    process.env.KODAX_HOME = envHome;
    vi.resetModules();
    const { createKodaXHost } = await import('@kodax-ai/host');
    const { createRequestId } = await import('@kodax-ai/host/host-client');
    const host = await createKodaXHost({ home });
    try {
      const client = await host.connect({ client: { name: 'config-home-test', version: '1.0.0' } });
      const update = (patch: { model: string; provider?: string }) =>
        client.call('config.update', { requestId: createRequestId(), patch });
      await expect(update({ provider: 'openai', model: 'host-home-model' })).resolves.toMatchObject({
        config: { provider: 'openai', model: 'host-home-model' },
      });
      const file = path.join(home, 'config.json');
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({ provider: 'openai', model: 'host-home-model' });
      const original = await fs.readFile(file, 'utf8');
      const lock = `${file}.write.lock`;
      await fs.writeFile(lock, JSON.stringify({ version: 1, pid: process.pid, nonce: 'fixture-live-writer' }));
      try {
        await expect(update({ model: 'must-not-write' })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'lock_busy' });
        expect(await fs.readFile(file, 'utf8')).toBe(original);
      } finally { await fs.rm(lock); }
      await fs.writeFile(file, 'PRIVATE_CONFIG_FRAGMENT');
      try {
        await expect(client.call('config.get', {})).rejects.toMatchObject({ kodaxCode: 'internal', reason: 'read_failed' });
        await expect(update({ model: 'must-not-clear' })).rejects.not.toThrow('PRIVATE_CONFIG_FRAGMENT');
        expect(await fs.readFile(file, 'utf8')).toBe('PRIVATE_CONFIG_FRAGMENT');
      } finally { await fs.writeFile(file, original); }
      await expect(fs.access(path.join(envHome, 'config.json'))).rejects.toThrow();
    } finally {
      await host.close();
    }
  });

  it('uses low effort and +1024 thinking budget reserve when generating titles on an always-thinking custom OpenAI provider', async () => {
    const home = path.join(tempRoot, 'host-title-budget', '.kodax');
    const capturedBodies: Array<Record<string, unknown>> = [];
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        capturedBodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: 'Compact Local Title' }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('no port');
    const baseUrl = `http://127.0.0.1:${addr.port}/v1`;

    process.env.ALWAYS_THINK_KEY = 'test-key';
    const prevFastProvider = process.env.KODAX_FAST_PROVIDER;
    const prevFastModel = process.env.KODAX_FAST_MODEL;
    delete process.env.KODAX_FAST_PROVIDER;
    delete process.env.KODAX_FAST_MODEL;
    vi.resetModules();
    const { createKodaXHost } = await import('@kodax-ai/host');
    const { createRequestId } = await import('@kodax-ai/host/host-client');
    const host = await createKodaXHost({ home });
    try {
      const client = await host.connect({ client: { name: 'title-budget-test', version: '1.0.0' } });
      await client.call('provider.custom.upsert', {
        requestId: createRequestId(),
        provider: {
          name: 'local-always-think',
          protocol: 'openai',
          baseUrl,
          apiKeyEnv: 'ALWAYS_THINK_KEY',
          model: 'qwen4-local',
          requestTimeoutMs: 900_000,
          reasoning: { efforts: ['low', 'high'], default: 'high' },
        },
      });
      await client.call('config.update', {
        requestId: createRequestId(),
        patch: { provider: 'local-always-think', model: 'qwen4-local', autoTitle: false },
      });
      const { session } = await client.call('session.create', {
        requestId: createRequestId(),
        projectRoot: tempRoot,
        draft: true,
      });
      const started = await client.call('input.submit', {
        requestId: createRequestId(),
        sessionId: session.id,
        text: 'Explain slow local model prefill',
      });
      expect(started.input.runId).toBeTruthy();
      // Wait for the run to settle; autoTitle: false must skip background title call.
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('run timeout')), 10_000);
        const poll = async () => {
          const got = await client.call('run.get', { runId: started.input.runId! });
          if (got.run.phase === 'completed' || got.run.phase === 'failed') {
            clearTimeout(timer);
            resolve();
            return;
          }
          setTimeout(() => void poll(), 30);
        };
        void poll();
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(capturedBodies).toHaveLength(1); // Only main run; no auto-title call.

      const renamed = await client.call('session.rename', {
        requestId: createRequestId(),
        sessionId: session.id,
      });
      expect(renamed.session.title).toBe('Compact Local Title');
      expect(capturedBodies).toHaveLength(2);
      expect(capturedBodies[1]?.reasoning_effort).toBe('low');
      expect(capturedBodies[1]?.max_completion_tokens).toBe(1152);
    } finally {
      await host.close();
      delete process.env.ALWAYS_THINK_KEY;
      if (prevFastProvider !== undefined) process.env.KODAX_FAST_PROVIDER = prevFastProvider;
      if (prevFastModel !== undefined) process.env.KODAX_FAST_MODEL = prevFastModel;
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
