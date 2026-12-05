import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXMessage, type KodaXToolDefinition, type KodaXStreamResult } from '@kodax-ai/llm';
import { runManagedTask, type KodaXOptions } from '@kodax-ai/coding';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';

interface Capture { readonly names: string[]; readonly entry?: KodaXToolDefinition; readonly system: string }

async function captureFirstRequest(root: string, options: Partial<KodaXOptions>, sessionId: string): Promise<Capture> {
  let capture: Capture | undefined;
  const name = `tool-mode-offline-${sessionId}`;
  class Fixture extends KodaXBaseProvider {
    readonly name = name;
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_TOOL_MODE_KEY', model: 'fixture', supportsThinking: false };
    async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
      if (!tools.some(tool => tool.name === 'todo_update')) {
        const error = new Error('Auxiliary requests are outside this offline fixture'); error.name = 'AbortError'; throw error;
      }
      capture ??= { names: tools.map(tool => tool.name), entry: tools.find(tool => tool.name === 'script_exec'), system };
      return { textBlocks: [{ type: 'text', text: 'Offline capture complete.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider(name, () => new Fixture());
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  const result = await runManagedTask({ provider: name, agentMode: 'ama', reasoningMode: 'off', lsp: false, maxIter: 2,
    session: { id: sessionId, storage },
    ...options,
    context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'light', ...options.context },
  }, 'Report the assembled tool surface.');
  expect(result.success).toBe(true);
  if (!capture) throw new Error('Missing fixture request');
  return capture;
}

it.each(['agent', 'coding'] as const)('offers the same %s work surface natively, beside Script, and only through Script', async workMode => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-mode-'));
  vi.stubEnv('KODAX_TOOL_MODE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  try {
    const direct = await captureFirstRequest(root, { workMode }, `${workMode}-direct`);
    expect(direct.names).toContain('read');
    expect(direct.names).toContain('bash');
    expect(direct.names.some(name => name.startsWith('script_'))).toBe(false);
    expect(direct.system).not.toContain('\n\nSCRIPT MODE\n');
    // The work surface is the only thing workMode selects.
    expect(direct.names.includes('relationship_scan')).toBe(workMode === 'coding');

    const coexisting = await captureFirstRequest(root, { workMode, toolMode: 'code_mode' }, `${workMode}-code-mode`);
    expect(coexisting.names).toEqual(expect.arrayContaining(['read', 'bash', 'script_exec', 'script_wait']));
    expect(coexisting.names.includes('relationship_scan')).toBe(workMode === 'coding');
    expect(coexisting.system).toContain('\n\nSCRIPT MODE\n');
    const description = coexisting.entry!.description!;
    // Names only: the leaves keep their native schemas, so repeating them would double the menu.
    expect(description).toContain('read');
    expect(description).not.toContain('JSON Schema');
    expect(description).not.toContain('input_schema');
    expect(description).toContain('tool_search and tool_describe');
    // A deferred tool is reachable natively, not listed as a cell contract.
    expect(description).not.toContain('lsp_definition');

    const only = await captureFirstRequest(root, { workMode, toolMode: 'code_mode_only' }, `${workMode}-code-mode-only`);
    expect(only.names).toEqual(expect.arrayContaining(['bash', 'script_exec', 'script_wait']));
    expect(only.names).not.toContain('read');
    expect(only.names).not.toContain('relationship_scan');
    expect(only.system).toContain('\n\nSCRIPT MODE\n');
    expect(only.entry!.description).toContain('Callable contracts (JSON Schema)');
    expect(only.entry!.description).toContain('"read"');
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it.each(['code_mode', 'code_mode_only'] as const)('keeps the %s cell instructions when the caller omits KodaX guidance', async toolMode => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-mode-'));
  vi.stubEnv('KODAX_TOOL_MODE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  try {
    // Without it the model is handed Script tools and no account of what they reach.
    const capture = await captureFirstRequest(root, { toolMode, context: { prompt: { kodaxGuidance: 'omit' } } }, `omit-${toolMode}`);
    expect(capture.system).toContain('\n\nSCRIPT MODE\n');
    expect(capture.names).toContain('script_exec');
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it('gates the leaves a code_mode cell calls without asking again for the cell that holds them', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-mode-'));
  vi.stubEnv('KODAX_TOOL_MODE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  const gated: string[] = [];
  let requests = 0;
  class Fixture extends KodaXBaseProvider {
    readonly name = 'tool-mode-hooks-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_TOOL_MODE_KEY', model: 'fixture', supportsThinking: false };
    async stream(_messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      if (!tools.some(tool => tool.name === 'todo_update')) {
        const error = new Error('Auxiliary requests are outside this offline fixture'); error.name = 'AbortError'; throw error;
      }
      const step = requests++;
      if (step > 2) throw new Error('Unexpected model round');
      const call = step === 0
        ? { type: 'tool_use' as const, id: 'cell', name: 'script_exec', input: { code: "return await tools.read({path:'fixture.txt'});" } }
        : { type: 'tool_use' as const, id: 'native', name: 'read', input: { path: 'fixture.txt' } };
      return { textBlocks: step === 2 ? [{ type: 'text', text: 'Both paths observed.' }] : [], thinkingBlocks: [],
        toolBlocks: step === 2 ? [] : [call], stopReason: step === 2 ? 'end_turn' : 'tool_use' };
    }
  }
  registerModelProvider('tool-mode-hooks-offline', () => new Fixture());
  try {
    await writeFile(path.join(root, 'fixture.txt'), 'cell evidence');
    const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
    const result = await runManagedTask({ provider: 'tool-mode-hooks-offline', agentMode: 'ama', toolMode: 'code_mode',
      reasoningMode: 'off', lsp: false, maxIter: 4, session: { id: 'code-mode-hooks', storage },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async (name: string) => { gated.push(name); return true; } },
    }, 'Read the fixture inside a cell and again natively.');
    expect(result.success).toBe(true);
    expect(requests).toBe(3);
    // The cell is an entry, not work: its leaves carry the approval, once each.
    expect(gated).toEqual(['read', 'read']);
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
