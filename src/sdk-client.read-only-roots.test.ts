import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolUseBlock,
} from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createRequestId, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost, type KodaXHost } from './kodax-host.js';
import * as sandboxRuntime from './sandbox-runtime.js';
import { MAX_READ_ONLY_ROOTS } from './session-writable-roots.js';

class ScriptedToolProvider extends KodaXBaseProvider {
  readonly name = 'read-only-roots-e2e-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_READ_ONLY_ROOTS_E2E_KEY',
    model: 'read-only-roots-e2e-test',
    supportsThinking: false,
  };
  constructor(
    private readonly script: () => KodaXToolUseBlock[],
    private readonly onResult: (id: string, text: string) => void,
  ) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools] = args;
    // Auto mode classifier has no tools; approve normal reviews so the test proves
    // readOnlyRoots hard-deny happens without relying on Auto LLM refusal.
    if (tools.length === 0) {
      return {
        textBlocks: [{ type: 'text', text: '<decision>allow</decision><hazard>none</hazard><reason>approved by auto reviewer</reason>' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
    if (tools.some(tool => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [{
          type: 'tool_use', id: 'review', name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }
    const planned = this.script();
    const callId = planned[0]?.id;
    let settledResult: string | undefined;
    if (callId !== undefined) {
      for (const message of messages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type === 'tool_result' && block.tool_use_id === callId) {
            settledResult = typeof block.content === 'string' ? block.content : JSON.stringify(block.content);
          }
        }
      }
    }
    if (settledResult !== undefined) {
      this.onResult(callId!, settledResult);
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
    return { textBlocks: [], thinkingBlocks: [], toolBlocks: planned, stopReason: 'tool_use' };
  }
}

let root: string;
let home: string;
let projectRoot: string;
let wikiDir: string;
let wikiLink: string;
let externalWikiRoot: string;
let externalRawDir: string;
let externalRefDir: string;
let scriptedCalls: () => KodaXToolUseBlock[] = () => [];
let toolResults: Map<string, string>;
let host: KodaXHost | undefined;
let client: KodaXHostClient<'local'>;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-ro-e2e-')));
  home = path.join(root, 'home');
  projectRoot = path.join(root, 'workspace', 'project');
  wikiDir = path.join(projectRoot, '.agent', 'wiki');
  wikiLink = path.join(projectRoot, 'wiki-link');
  externalWikiRoot = path.join(home, 'wikis', 'demo');
  externalRawDir = path.join(externalWikiRoot, 'raw');
  externalRefDir = await realpath(await mkdtemp(path.join(process.cwd(), '.kodax-ro-ext-')));

  await mkdir(wikiDir, { recursive: true });
  await mkdir(path.join(projectRoot, 'src'), { recursive: true });
  await mkdir(externalRawDir, { recursive: true });
  await writeFile(path.join(wikiDir, 'existing.md'), 'Original wiki entry: ALPHA_TOKEN\n', 'utf8');
  await writeFile(path.join(externalRefDir, 'ref.txt'), 'EXTERNAL_REF_TOKEN\n', 'utf8');
  await writeFile(path.join(projectRoot, 'src', 'ok.ts'), 'export const value = 1;\n', 'utf8');
  await symlink(wikiDir, wikiLink, process.platform === 'win32' ? 'junction' : 'dir');

  scriptedCalls = () => [];
  toolResults = new Map();
  registerModelProvider('read-only-roots-e2e-test', () => new ScriptedToolProvider(
    () => scriptedCalls(),
    (id, text) => { toolResults.set(id, text); },
  ));
  vi.stubEnv('KODAX_READ_ONLY_ROOTS_E2E_KEY', 'test-only');
  host = await createKodaXHost({
    home,
    defaultProvider: 'read-only-roots-e2e-test',
    defaultModel: 'read-only-roots-e2e-test',
  });
  client = await host.connect({ client: { name: 'read-only-roots-test', version: '1.0.0' } });
});

afterEach(async () => {
  await host?.close();
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  if (externalRefDir) {
    await rm(externalRefDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);

async function runTool(sessionId: string, block: KodaXToolUseBlock): Promise<string> {
  scriptedCalls = () => [block];
  const { input } = await client.call('input.submit', {
    requestId: createRequestId(),
    sessionId,
    text: `Run ${block.name} (${block.id}).`,
  });
  const waited = await client.call('run.wait', { runId: input.runId! });
  expect(waited.run.outcome?.status).toBe('completed');
  return toolResults.get(block.id) ?? '';
}

it('validates readOnlyRoots settings, rejects conflicts and over-cap lists, clears with null, and never persists to config.json', async () => {
  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot,
  });

  // Reverse nesting allowed: readOnlyRoot inside workspaceRoot & inside writableRoot
  const updated = await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      writableRoots: [externalWikiRoot],
      readOnlyRoots: [wikiDir, externalRawDir],
    },
  });
  expect(updated.settings).toMatchObject({
    writableRoots: [externalWikiRoot],
    readOnlyRoots: [wikiDir, externalRawDir],
  });
  expect((await client.call('session.settings.get', { sessionId: session.id })).settings).toMatchObject({
    writableRoots: [externalWikiRoot],
    readOnlyRoots: [wikiDir, externalRawDir],
  });

  // Never written to global config.json
  let configText = '';
  try {
    configText = await readFile(path.join(home, 'config.json'), 'utf8');
  } catch {
    configText = '';
  }
  expect(configText).not.toContain('readOnlyRoots');

  // Refuses readOnlyRoot equal to or ancestor of workspaceRoot
  await expect(client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { readOnlyRoots: [projectRoot] },
  })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

  await expect(client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { readOnlyRoots: [path.dirname(projectRoot)] },
  })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

  // Refuses writableRoot equal to or inside existing readOnlyRoot (cross-update)
  const nestedHole = path.join(externalRawDir, 'hole');
  await mkdir(nestedHole, { recursive: true });
  await expect(client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { writableRoots: [externalRawDir] },
  })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

  await expect(client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { writableRoots: [nestedHole] },
  })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

  // Refuses over-cap (> 16) readOnlyRoots
  const tooMany: string[] = [];
  for (let i = 0; i <= MAX_READ_ONLY_ROOTS; i++) {
    const entry = path.join(projectRoot, `.ro-${i}`);
    await mkdir(entry, { recursive: true });
    tooMany.push(entry);
  }
  await expect(client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { readOnlyRoots: tooMany },
  })).rejects.toMatchObject({ kodaxCode: 'invalid_params' });

  // Clearing with null removes readOnlyRoots
  const cleared = await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: { readOnlyRoots: null },
  });
  expect(cleared.settings).not.toHaveProperty('readOnlyRoots');
  expect((await client.call('session.settings.get', { sessionId: session.id })).settings)
    .not.toHaveProperty('readOnlyRoots');

  // Even if config.json contains readOnlyRoots, a Session does not inherit it
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ readOnlyRoots: [wikiDir] }), 'utf8');
  const { session: fresh } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot,
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: fresh.id,
    patch: { permissionMode: 'accept-edits' },
  });
  const allowedDoc = path.join(wikiDir, 'not-inherited.md');
  const writeResult = await runTool(fresh.id, {
    type: 'tool_use',
    id: 'write-not-inherited',
    name: 'write',
    input: { path: allowedDoc, content: 'allowed because config.json readOnlyRoots is ignored\n' },
  });
  expect(writeResult).toContain('File created:');
  await expect(readFile(allowedDoc, 'utf8')).resolves.toBe('allowed because config.json readOnlyRoots is ignored\n');
}, 90_000);

it.each(['accept-edits', 'auto', 'full-access'] as const)(
  'hard-refuses write/edit on readOnlyRoots (including symlinks) under %s while allowing read/glob/grep and sibling writes',
  async (permissionMode) => {
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot,
      policy: { interactions: 'reject' },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        permissionMode,
        writableRoots: [externalWikiRoot],
        readOnlyRoots: [wikiDir, externalRawDir],
      },
    });

    // 1. Direct write into readOnlyRoot -> hard-refused
    const newWikiFile = path.join(wikiDir, `blocked-${permissionMode}.md`);
    const writeBlocked = await runTool(session.id, {
      type: 'tool_use',
      id: `write-ro-${permissionMode}`,
      name: 'write',
      input: { path: newWikiFile, content: 'must not write' },
    });
    expect(writeBlocked).toMatch(/mounted read-only/i);
    await expect(readFile(newWikiFile, 'utf8')).rejects.toThrow();

    // 2. Direct edit inside readOnlyRoot -> hard-refused
    const existingWikiFile = path.join(wikiDir, 'existing.md');
    const editBlocked = await runTool(session.id, {
      type: 'tool_use',
      id: `edit-ro-${permissionMode}`,
      name: 'edit',
      input: { path: existingWikiFile, old_string: 'ALPHA_TOKEN', new_string: 'MUTATED' },
    });
    expect(editBlocked).toMatch(/mounted read-only/i);
    await expect(readFile(existingWikiFile, 'utf8')).resolves.toBe('Original wiki entry: ALPHA_TOKEN\n');

    // 3. Write and edit via symlink/junction into readOnlyRoot -> hard-refused
    const linkNewFile = path.join(wikiLink, `symlink-blocked-${permissionMode}.md`);
    const linkWriteBlocked = await runTool(session.id, {
      type: 'tool_use',
      id: `write-link-ro-${permissionMode}`,
      name: 'write',
      input: { path: linkNewFile, content: 'must not write via link' },
    });
    expect(linkWriteBlocked).toMatch(/mounted read-only/i);
    await expect(readFile(path.join(wikiDir, `symlink-blocked-${permissionMode}.md`), 'utf8')).rejects.toThrow();

    const linkExistingFile = path.join(wikiLink, 'existing.md');
    const linkEditBlocked = await runTool(session.id, {
      type: 'tool_use',
      id: `edit-link-ro-${permissionMode}`,
      name: 'edit',
      input: { path: linkExistingFile, old_string: 'ALPHA_TOKEN', new_string: 'LINK_MUTATED' },
    });
    expect(linkEditBlocked).toMatch(/mounted read-only/i);
    await expect(readFile(existingWikiFile, 'utf8')).resolves.toBe('Original wiki entry: ALPHA_TOKEN\n');

    // 4. Read-only hole inside writableRoot: write inside raw/ refused, write in parent wiki root allowed
    const rawBlockedPath = path.join(externalRawDir, `raw-blocked-${permissionMode}.md`);
    const rawBlocked = await runTool(session.id, {
      type: 'tool_use',
      id: `write-raw-ro-${permissionMode}`,
      name: 'write',
      input: { path: rawBlockedPath, content: 'must not mutate raw' },
    });
    expect(rawBlocked).toMatch(/mounted read-only/i);
    await expect(readFile(rawBlockedPath, 'utf8')).rejects.toThrow();

    const writableWikiNote = path.join(externalWikiRoot, `note-${permissionMode}.md`);
    const wikiNoteResult = await runTool(session.id, {
      type: 'tool_use',
      id: `write-wiki-ok-${permissionMode}`,
      name: 'write',
      input: { path: writableWikiNote, content: `# Writable Note (${permissionMode})\n` },
    });
    expect(wikiNoteResult).toContain('File created:');
    await expect(readFile(writableWikiNote, 'utf8')).resolves.toBe(`# Writable Note (${permissionMode})\n`);

    // 5. read, glob, grep on readOnlyRoot succeed normally
    const readResult = await runTool(session.id, {
      type: 'tool_use',
      id: `read-ro-${permissionMode}`,
      name: 'read',
      input: { path: existingWikiFile },
    });
    expect(readResult).toContain('ALPHA_TOKEN');

    const globResult = await runTool(session.id, {
      type: 'tool_use',
      id: `glob-ro-${permissionMode}`,
      name: 'glob',
      input: { path: wikiDir, pattern: '**/*.md' },
    });
    expect(globResult).toContain('existing.md');

    const grepResult = await runTool(session.id, {
      type: 'tool_use',
      id: `grep-ro-${permissionMode}`,
      name: 'grep',
      input: { path: wikiDir, pattern: 'ALPHA_TOKEN' },
    });
    expect(grepResult).toContain('ALPHA_TOKEN');

    // 6. Sibling workspace write & edit succeed normally
    const okFile = path.join(projectRoot, 'src', 'ok.ts');
    const writeOk = await runTool(session.id, {
      type: 'tool_use',
      id: `write-ok-${permissionMode}`,
      name: 'write',
      input: { path: okFile, content: `export const mode = '${permissionMode}';\n` },
    });
    expect(writeOk).not.toMatch(/mounted read-only|blocked/i);
    await expect(readFile(okFile, 'utf8')).resolves.toBe(`export const mode = '${permissionMode}';\n`);

    const editOk = await runTool(session.id, {
      type: 'tool_use',
      id: `edit-ok-${permissionMode}`,
      name: 'edit',
      input: { path: okFile, old_string: `mode = '${permissionMode}'`, new_string: `mode = '${permissionMode}-edited'` },
    });
    expect(editOk).not.toMatch(/mounted read-only|blocked/i);
    await expect(readFile(okFile, 'utf8')).resolves.toBe(`export const mode = '${permissionMode}-edited';\n`);
  },
  90_000,
);

it.each(['plan', 'accept-edits', 'auto'] as const)(
  'wires readOnlyRoots into shell sandbox and enforces read-only bash boundaries under %s',
  async (permissionMode) => {
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot,
      policy: { interactions: 'reject' },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        permissionMode,
        writableRoots: [externalWikiRoot],
        readOnlyRoots: [wikiDir, externalRawDir, externalRefDir],
      },
    });

    const capturedInputs: sandboxRuntime.CreateAsrtShellSandboxInput[] = [];
    const originalCreate = sandboxRuntime.createAsrtShellSandbox;
    const factory = vi.spyOn(sandboxRuntime, 'createAsrtShellSandbox').mockImplementation((input) => {
      capturedInputs.push(input);
      return originalCreate(input);
    });
    try {
      const readCommand = process.platform === 'win32'
        ? `type "${path.join(externalRefDir, 'ref.txt')}"`
        : `cat "${path.join(externalRefDir, 'ref.txt')}"`;
      const readOutput = await runTool(session.id, {
        type: 'tool_use',
        id: `bash-read-ext-${permissionMode}`,
        name: 'bash',
        input: { command: readCommand },
      });
      const sessionSandbox = capturedInputs.find((entry) => entry.workspaceRoot === projectRoot);
      expect(sessionSandbox).toBeDefined();
      const passedReadOnly = typeof sessionSandbox?.readOnlyRoots === 'function'
        ? sessionSandbox.readOnlyRoots()
        : sessionSandbox?.readOnlyRoots;
      expect(passedReadOnly).toEqual(expect.arrayContaining([wikiDir, externalRawDir, externalRefDir]));
      expect(sessionSandbox?.additionalWorkspaceRoots?.()).toContain(externalWikiRoot);

      // Mutations targeting readOnlyRoots stay inside the sandbox instead of escalating to host
      await expect(sessionSandbox?.shouldSandbox({
        id: `select-wiki-${permissionMode}`,
        name: 'bash',
        input: { command: `echo hack > "${path.join(wikiDir, 'pwned.md')}"` },
      })).resolves.toBe(true);
      await expect(sessionSandbox?.shouldSandbox({
        id: `select-raw-${permissionMode}`,
        name: 'bash',
        input: { command: `echo hack > "${path.join(externalRawDir, 'pwned.md')}"` },
      })).resolves.toBe(true);
      await expect(sessionSandbox?.shouldSandbox({
        id: `select-ext-${permissionMode}`,
        name: 'bash',
        input: { command: `echo hack > "${path.join(externalRefDir, 'pwned.md')}"` },
      })).resolves.toBe(true);

      const doctor = await sandboxRuntime.doctorSandboxRuntime({ refresh: true });
      if (doctor.ready) {
        // Real OS sandbox verification: external readOnlyRoot is readable
        expect(readOutput).toContain('EXTERNAL_REF_TOKEN');

        const wikiBlockedTarget = path.join(wikiDir, `bash-blocked-${permissionMode}.txt`);
        const rawBlockedTarget = path.join(externalRawDir, `bash-blocked-${permissionMode}.txt`);
        const extBlockedTarget = path.join(externalRefDir, `bash-blocked-${permissionMode}.txt`);
        const writeScript = (target: string) => (
          `node -e "require('node:fs').writeFileSync(process.argv[1], 'mutated')" "${target}"`
        );

        const wikiWriteOut = await runTool(session.id, {
          type: 'tool_use',
          id: `bash-write-wiki-${permissionMode}`,
          name: 'bash',
          input: { command: writeScript(wikiBlockedTarget) },
        });
        expect(wikiWriteOut).toMatch(/EACCES|EPERM|Access is denied|Permission denied|Plan mode|blocked/i);
        await expect(readFile(wikiBlockedTarget, 'utf8')).rejects.toThrow();

        const rawWriteOut = await runTool(session.id, {
          type: 'tool_use',
          id: `bash-write-raw-${permissionMode}`,
          name: 'bash',
          input: { command: writeScript(rawBlockedTarget) },
        });
        expect(rawWriteOut).toMatch(/EACCES|EPERM|Access is denied|Permission denied|Plan mode|blocked/i);
        await expect(readFile(rawBlockedTarget, 'utf8')).rejects.toThrow();

        const extWriteOut = await runTool(session.id, {
          type: 'tool_use',
          id: `bash-write-ext-${permissionMode}`,
          name: 'bash',
          input: { command: writeScript(extBlockedTarget) },
        });
        expect(extWriteOut).toMatch(/EACCES|EPERM|Access is denied|Permission denied|Plan mode|blocked/i);
        await expect(readFile(extBlockedTarget, 'utf8')).rejects.toThrow();

        if (permissionMode !== 'plan') {
          // Shell redirect targeting readOnlyRoots stays inside the OS sandbox (not escalated to host)
          const rawRedirectTarget = path.join(externalRawDir, `bash-redir-${permissionMode}.txt`);
          const rawRedirOut = await runTool(session.id, {
            type: 'tool_use',
            id: `bash-redir-raw-${permissionMode}`,
            name: 'bash',
            input: { command: `echo hack > "${rawRedirectTarget}"` },
          });
          expect(rawRedirOut).toMatch(/Exit:\s*[1-9]/);
          await expect(readFile(rawRedirectTarget, 'utf8')).rejects.toThrow();

          const workspaceOkTarget = path.join(projectRoot, 'src', `bash-ok-${permissionMode}.txt`);
          const wikiOkTarget = path.join(externalWikiRoot, `bash-ok-${permissionMode}.txt`);
          await runTool(session.id, {
            type: 'tool_use',
            id: `bash-write-ws-ok-${permissionMode}`,
            name: 'bash',
            input: { command: writeScript(workspaceOkTarget) },
          });
          await expect(readFile(workspaceOkTarget, 'utf8')).resolves.toBe('mutated');

          await runTool(session.id, {
            type: 'tool_use',
            id: `bash-write-wiki-ok-${permissionMode}`,
            name: 'bash',
            input: { command: writeScript(wikiOkTarget) },
          });
          await expect(readFile(wikiOkTarget, 'utf8')).resolves.toBe('mutated');
        }
      }
    } finally {
      factory.mockRestore();
    }
  },
  90_000,
);

it('preserves direct-host bash execution under full-access while write/edit remain hard-denied on readOnlyRoots', async () => {
  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot,
    policy: { interactions: 'reject' },
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      permissionMode: 'full-access',
      writableRoots: [externalWikiRoot],
      readOnlyRoots: [wikiDir, externalRawDir],
    },
  });

  // write tool remains hard-denied under full-access
  const deniedWriteTarget = path.join(wikiDir, 'full-access-write-denied.md');
  const writeDenied = await runTool(session.id, {
    type: 'tool_use',
    id: 'full-access-write-denied',
    name: 'write',
    input: { path: deniedWriteTarget, content: 'must not write' },
  });
  expect(writeDenied).toMatch(/mounted read-only/i);
  await expect(readFile(deniedWriteTarget, 'utf8')).rejects.toThrow();

  // bash keeps direct-host semantics under full-access (does not force OS sandbox)
  const directBashTarget = path.join(wikiDir, 'full-access-direct-bash.txt');
  const bashResult = await runTool(session.id, {
    type: 'tool_use',
    id: 'full-access-direct-bash',
    name: 'bash',
    input: {
      command: `node -e "require('node:fs').writeFileSync(process.argv[1], 'direct-host-ok')" "${directBashTarget}"`,
    },
  });
  expect(bashResult).not.toMatch(/Sandbox boundary|Denied|Blocked/i);
  await expect(readFile(directBashTarget, 'utf8')).resolves.toBe('direct-host-ok');
}, 90_000);
