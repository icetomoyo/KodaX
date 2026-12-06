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

it.each(['agent', 'coding'] as const)('offers the same %s work surface through Script by default, and natively in direct mode', async workMode => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-mode-'));
  vi.stubEnv('KODAX_TOOL_MODE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  try {
    // Omitted toolMode defaults to `script` on both surfaces.
    const scripted = await captureFirstRequest(root, { workMode }, `${workMode}-default-script`);
    expect(scripted.names).toEqual(expect.arrayContaining(['bash', 'script_exec', 'script_wait']));
    expect(scripted.names).not.toContain('read');
    expect(scripted.names).not.toContain('relationship_scan');
    expect(scripted.system).toContain('\n\nSCRIPT MODE\n');
    expect(scripted.entry!.description).toContain('Callable tools (TypeScript signatures; each call resolves to a Leaf):');
    expect(scripted.entry!.description).toContain('tools["read"]');

    const direct = await captureFirstRequest(root, { workMode, toolMode: 'direct' }, `${workMode}-direct`);
    expect(direct.names).toContain('read');
    expect(direct.names).toContain('bash');
    expect(direct.names.some(name => name.startsWith('script_'))).toBe(false);
    expect(direct.system).not.toContain('\n\nSCRIPT MODE\n');
    // The work surface is the only thing workMode selects.
    expect(direct.names.includes('relationship_scan')).toBe(workMode === 'coding');
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it('keeps the script cell instructions when the caller omits KodaX guidance', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-tool-mode-'));
  vi.stubEnv('KODAX_TOOL_MODE_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  try {
    // Without it the model is handed Script tools and no account of what they reach.
    const capture = await captureFirstRequest(root, { toolMode: 'script', context: { prompt: { kodaxGuidance: 'omit' } } }, 'omit-script');
    expect(capture.system).toContain('\n\nSCRIPT MODE\n');
    expect(capture.names).toContain('script_exec');
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it('gates the leaves a script cell calls without asking again for the cell that holds them', async () => {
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
      if (step > 1) throw new Error('Unexpected model round');
      const call = { type: 'tool_use' as const, id: 'cell', name: 'script_exec', input: { code: "return (await tools.read({path:'fixture.txt'})).text();" } };
      return { textBlocks: step === 1 ? [{ type: 'text', text: 'Leaf gated once.' }] : [], thinkingBlocks: [],
        toolBlocks: step === 1 ? [] : [call], stopReason: step === 1 ? 'end_turn' : 'tool_use' };
    }
  }
  registerModelProvider('tool-mode-hooks-offline', () => new Fixture());
  try {
    await writeFile(path.join(root, 'fixture.txt'), 'cell evidence');
    const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
    const result = await runManagedTask({ provider: 'tool-mode-hooks-offline', agentMode: 'ama', toolMode: 'script',
      reasoningMode: 'off', lsp: false, maxIter: 4, session: { id: 'script-hooks', storage },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async (name: string) => { gated.push(name); return true; } },
    }, 'Read the fixture inside a cell.');
    expect(result.success).toBe(true);
    expect(requests).toBe(2);
    // The cell is an entry, not work: its leaf carries the approval, once.
    expect(gated).toEqual(['read']);
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-tool-mode-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);
