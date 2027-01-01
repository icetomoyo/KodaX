import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it, vi } from 'vitest';
import type { CallHierarchyItem, Diagnostic } from 'vscode-languageserver-protocol';
import { LspService } from './service.js';
import type { LspClient } from './client.js';
import type { LspServerInfo } from './servers.js';

function err(line: number, message: string): Diagnostic {
  return {
    severity: 1,
    range: { start: { line, character: 0 }, end: { line, character: 1 } },
    message,
  };
}

function fakeClient(diagnostics: readonly Diagnostic[]): LspClient {
  return {
    serverId: 'fake',
    root: '/r',
    notifyOpenOrChange: vi.fn(async () => 0),
    waitForDiagnostics: vi.fn(async () => undefined),
    diagnostics: () => diagnostics,
    definition: vi.fn(async () => []),
    hover: vi.fn(async () => null),
    references: vi.fn(async () => []),
    documentSymbols: vi.fn(async () => []),
    workspaceSymbols: vi.fn(async () => []),
    implementation: vi.fn(async () => []),
    prepareCallHierarchy: vi.fn(async () => []),
    incomingCalls: vi.fn(async () => []),
    outgoingCalls: vi.fn(async () => []),
    shutdown: vi.fn(async () => undefined),
    killSync: vi.fn(() => undefined),
  };
}

function range(line: number, character = 0) {
  return { start: { line, character }, end: { line, character: character + 1 } };
}

function callItem(name: string, file: string, line: number): CallHierarchyItem {
  return {
    name,
    kind: 12,
    uri: pathToFileURL(file).href,
    range: range(line),
    selectionRange: range(line),
  };
}

function fakeServer(overrides: Partial<LspServerInfo> = {}): LspServerInfo {
  return {
    id: 'fake',
    languageIds: ['typescript'],
    rootMarkers: ['package.json', '.git'],
    discover: () => ({ command: 'noop', args: [] }),
    installGuidance: 'install fake-server',
    ...overrides,
  };
}

const ROOT = path.join(os.tmpdir(), 'kodax-lsp-svc');
const TS_FILE = path.join(ROOT, 'src', 'mod.ts');

describe('LspService.getDiagnosticsBlock', () => {
  it('returns empty for a language with no server', async () => {
    const service = new LspService({ servers: [fakeServer()] });
    expect(await service.getDiagnosticsBlock(path.join(ROOT, 'note.txt'), { gitRoot: ROOT })).toBe('');
  });

  it('refluxes an error block when the server reports errors', async () => {
    const service = new LspService({
      servers: [fakeServer()],
      createClient: async () => fakeClient([err(2, "Type 'string' is not assignable to 'number'")]),
    });
    const block = await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(block).toContain('LSP errors detected in this file');
    expect(block).toContain("ERROR [3:1] Type 'string' is not assignable to 'number'");
  });

  it('returns empty when the server reports no errors', async () => {
    const service = new LspService({
      servers: [fakeServer()],
      createClient: async () => fakeClient([]),
    });
    expect(await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT })).toBe('');
  });

  it('blacklists an uninstalled server and never re-probes it', async () => {
    const discover = vi.fn(() => undefined);
    const service = new LspService({ servers: [fakeServer({ discover })] });
    expect(await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT })).toBe('');
    expect(await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT })).toBe('');
    expect(discover).toHaveBeenCalledTimes(1);
  });

  it('spawns a client once and reuses it across edits', async () => {
    const createClient = vi.fn(async () => fakeClient([err(0, 'boom')]));
    const service = new LspService({ servers: [fakeServer()], createClient });
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('does not double-spawn under concurrent edits (spawning dedup)', async () => {
    const createClient = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return fakeClient([err(0, 'boom')]);
    });
    const service = new LspService({ servers: [fakeServer()], createClient });
    await Promise.all([
      service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT }),
      service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT }),
    ]);
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('short-circuits on an aborted signal', async () => {
    const createClient = vi.fn(async () => fakeClient([err(0, 'boom')]));
    const service = new LspService({ servers: [fakeServer()], createClient });
    const block = await service.getDiagnosticsBlock(TS_FILE, {
      gitRoot: ROOT,
      signal: AbortSignal.abort(),
    });
    expect(block).toBe('');
    expect(createClient).not.toHaveBeenCalled();
  });

  it('HC-07a: aborts waitForDiagnostics immediately without poisoning broken blacklist', async () => {
    const waitSignals: Array<AbortSignal | undefined> = [];
    const client = fakeClient([err(0, 'late error')]);
    let calls = 0;
    client.waitForDiagnostics = vi.fn((_file, options) => {
      calls += 1;
      waitSignals.push(options.signal);
      if (calls > 1) return Promise.resolve();
      return new Promise<void>((resolve) => {
        if (options.signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, options.timeoutMs);
        options.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
    });
    const service = new LspService({
      servers: [fakeServer()],
      createClient: async () => client,
      documentTimeoutMs: 5_000,
    });

    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT, signal: controller.signal });
    await vi.waitFor(() => expect(client.waitForDiagnostics).toHaveBeenCalledTimes(1));
    controller.abort();
    const block = await pending;
    expect(block).toBe('');
    expect(Date.now() - startedAt).toBeLessThan(200);
    expect(waitSignals[0]).toBe(controller.signal);

    // Subsequent non-aborted edit still receives diagnostics (server not blacklisted).
    const nextBlock = await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(nextBlock).toContain('late error');
  });

  it('HC-07a: caller abort during shared cold spawn leaves sibling caller and server cache intact', async () => {
    let resolveSpawn!: (client: LspClient) => void;
    const spawnedClient = fakeClient([err(0, 'shared error')]);
    const createClient = vi.fn(() => new Promise<LspClient>((resolve) => {
      resolveSpawn = resolve;
    }));
    const service = new LspService({ servers: [fakeServer()], createClient });

    const callerA = new AbortController();
    const promiseA = service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT, signal: callerA.signal });
    const promiseB = service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    await vi.waitFor(() => expect(createClient).toHaveBeenCalledTimes(1));

    const abortAt = Date.now();
    callerA.abort();
    expect(await promiseA).toBe('');
    expect(Date.now() - abortAt).toBeLessThan(150);

    resolveSpawn(spawnedClient);
    const blockB = await promiseB;
    expect(blockB).toContain('shared error');
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it('HC-07a: does not blacklist server when spawn fails after caller signal aborted', async () => {
    const controller = new AbortController();
    let attempt = 0;
    const createClient = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        controller.abort();
        throw new Error('aborted during startup');
      }
      return fakeClient([err(0, 'recovered error')]);
    });
    const service = new LspService({ servers: [fakeServer()], createClient });

    expect(await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT, signal: controller.signal })).toBe('');
    const second = await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(second).toContain('recovered error');
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it('shutdownAll disposes spawned clients', async () => {
    const client = fakeClient([err(0, 'boom')]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    await service.shutdownAll();
    expect(client.shutdown).toHaveBeenCalledTimes(1);
  });

  it('resetBroken lets a previously-uninstalled server be retried', async () => {
    const discover = vi.fn(() => undefined);
    const service = new LspService({ servers: [fakeServer({ discover })] });
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(discover).toHaveBeenCalledTimes(1);
    service.resetBroken();
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    expect(discover).toHaveBeenCalledTimes(2);
  });

  it('killAllSync kills every spawned client', async () => {
    const client = fakeClient([err(0, 'boom')]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });
    await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    service.killAllSync();
    expect(client.killSync).toHaveBeenCalledTimes(1);
  });

  it('shuts down a client that finishes spawning DURING teardown (no zombie)', async () => {
    let resolveCreate!: (c: LspClient) => void;
    const client = fakeClient([err(0, 'x')]);
    const createClient = vi.fn(
      () => new Promise<LspClient>((res) => {
        resolveCreate = res;
      }),
    );
    const service = new LspService({ servers: [fakeServer()], createClient });
    const pending = service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
    await Promise.resolve(); // let the spawn task start awaiting createClient
    const teardown = service.shutdownAll(); // sets shuttingDown, drains spawning
    resolveCreate(client); // createClient resolves → spawnClient sees teardown
    await Promise.all([pending, teardown]);
    expect(client.shutdown).toHaveBeenCalledTimes(1);
  });

  it('does NOT auto-install when KODAX_LSP_DOWNLOAD is unset', async () => {
    const acquire = vi.fn(async () => ({ command: 'noop', args: [] as string[] }));
    const service = new LspService({
      servers: [fakeServer({ discover: () => undefined, acquire })],
      createClient: async () => fakeClient([err(0, 'x')]),
    });
    expect(await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT })).toBe('');
    expect(acquire).not.toHaveBeenCalled();
  });

  it('navigation returns install guidance when no server is available', async () => {
    const service = new LspService({ servers: [fakeServer({ discover: () => undefined })] });
    const out = await service.getDefinition(TS_FILE, { line: 0, character: 0 }, { gitRoot: ROOT });
    expect(out).toBe('install fake-server');
  });

  it('navigation returns an unsupported message for non-LSP file types', async () => {
    const service = new LspService({ servers: [fakeServer()] });
    const out = await service.getHover(path.join(ROOT, 'note.txt'), { line: 0, character: 0 }, { gitRoot: ROOT });
    expect(out).toContain('No language server is configured');
  });

  it('getDocumentSymbols formats the server outline', async () => {
    const client = fakeClient([]);
    client.documentSymbols = vi.fn<LspClient['documentSymbols']>(async () => [
      { name: 'Foo', kind: 5, range: { start: { line: 4, character: 0 }, end: { line: 9, character: 0 } }, selectionRange: { start: { line: 4, character: 6 }, end: { line: 4, character: 9 } } },
    ]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });
    const out = await service.getDocumentSymbols(TS_FILE, { gitRoot: ROOT });
    expect(out).toBe('Class Foo (5)');
  });

  it('getWorkspaceSymbols formats project-wide symbols', async () => {
    const client = fakeClient([]);
    client.workspaceSymbols = vi.fn<LspClient['workspaceSymbols']>(async () => [
      { name: 'run', kind: 12, location: { uri: pathToFileURL(TS_FILE).href, range: range(0, 2) } },
    ]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });
    const out = await service.getWorkspaceSymbols('run', { gitRoot: ROOT });
    expect(out).toContain('Function run');
    expect(out).toContain(`${TS_FILE}:1:3`);
  });

  it('getImplementation formats implementation locations', async () => {
    const client = fakeClient([]);
    client.implementation = vi.fn(async () => [
      { uri: pathToFileURL(TS_FILE).href, range: range(6, 4) },
    ]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });
    const out = await service.getImplementation(TS_FILE, { line: 0, character: 0 }, { gitRoot: ROOT });
    expect(out).toBe(`${TS_FILE}:7:5`);
  });

  it('formats call hierarchy prepare, incoming, and outgoing calls', async () => {
    const client = fakeClient([]);
    const rootItem = callItem('run', TS_FILE, 0);
    const caller = callItem('main', path.join(ROOT, 'src', 'main.ts'), 2);
    const callee = callItem('save', path.join(ROOT, 'src', 'store.ts'), 4);
    client.prepareCallHierarchy = vi.fn(async () => [rootItem]);
    client.incomingCalls = vi.fn(async () => [{ from: caller, fromRanges: [range(7, 2)] }]);
    client.outgoingCalls = vi.fn(async () => [{ to: callee, fromRanges: [range(1, 8)] }]);
    const service = new LspService({ servers: [fakeServer()], createClient: async () => client });

    const prepared = await service.getPrepareCallHierarchy(TS_FILE, { line: 0, character: 0 }, { gitRoot: ROOT });
    const incoming = await service.getIncomingCalls(TS_FILE, { line: 0, character: 0 }, { gitRoot: ROOT });
    const outgoing = await service.getOutgoingCalls(TS_FILE, { line: 0, character: 0 }, { gitRoot: ROOT });

    expect(prepared).toContain('Function run');
    expect(incoming).toContain('Function main');
    expect(incoming).toContain('calls at 8:3');
    expect(outgoing).toContain('Function save');
    expect(outgoing).toContain('called at 2:9');
  });

  it('auto-installs (opt-in) when KODAX_LSP_DOWNLOAD=1 and discovery fails', async () => {
    const prev = process.env.KODAX_LSP_DOWNLOAD;
    process.env.KODAX_LSP_DOWNLOAD = '1';
    try {
      const acquire = vi.fn(async () => ({ command: 'noop', args: [] as string[] }));
      const service = new LspService({
        servers: [fakeServer({ discover: () => undefined, acquire })],
        createClient: async () => fakeClient([err(0, 'boom')]),
      });
      const block = await service.getDiagnosticsBlock(TS_FILE, { gitRoot: ROOT });
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(block).toContain('boom');
    } finally {
      if (prev === undefined) delete process.env.KODAX_LSP_DOWNLOAD;
      else process.env.KODAX_LSP_DOWNLOAD = prev;
    }
  });
});
