import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider, clearRuntimeModelProviders,
  type KodaXMessage, type KodaXToolDefinition, type KodaXStreamResult } from '@kodax-ai/llm';
import { runManagedTask, runToolInvocation } from '@kodax-ai/coding';
import { FileSessionStorage } from '../packages/repl/src/interactive/storage.js';
import type { ScriptCellResult } from '../packages/coding/src/agent-runtime/script/cell.js';
import type { ExtensionRuntimeContract } from '../packages/coding/src/extensions/runtime-contract.js';

it('preserves the original VM error and settled effects when reporting an unavailable host global', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-error-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  const executed: string[] = [];
  let requests = 0;
  let failure: ScriptCellResult | undefined;
  vi.stubEnv('KODAX_SCRIPT_TEST_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  class ErrorFixture extends KodaXBaseProvider {
    readonly name = 'script-error-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_SCRIPT_TEST_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[]): Promise<KodaXStreamResult> {
      const step = requests++;
      if (step > 2) throw new Error('Unexpected model round');
      if (step === 1) {
        const block = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(item => item.type === 'tool_result' && item.tool_use_id === 'failed-cell');
        if (block?.type !== 'tool_result') throw new Error('Missing failed cell');
        expect(block.is_error).toBe(true);
        failure = JSON.parse(String(block.content)) as ScriptCellResult;
        expect(failure).toMatchObject({ status: 'failed', hadToolErrors: false });
        const original = JSON.parse(failure.error!.split('\nScript environment:')[0]!.slice('Error: '.length)) as Record<string, unknown>;
        expect(original).toMatchObject({ name: 'ReferenceError', message: "'require' is not defined", stack: expect.stringContaining('eval.js:') });
        expect(failure.error).toContain('Script environment: QuickJS, not Node.js.');
        expect(failure.error).toContain('inspect calls and pendingCalls');
        expect(failure.error).toContain('earlier tool effects are not rolled back');
        expect((failure as unknown as { calls: unknown }).calls).toEqual([{
          id: 1, name: 'write', chars: expect.any(Number),
          input: { path: 'retained.txt', content: 'effect retained' },
          preview: expect.stringContaining('retained.txt'),
        }]);
        expect((failure as unknown as { settledCallsNote?: string }).settledCallsNote).toContain('do not replay');
      }
      return { textBlocks: step === 2 ? [{ type: 'text', text: 'Read the preserved result.' }] : [], thinkingBlocks: [],
        toolBlocks: step === 2 ? [] : [{ type: 'tool_use', id: step ? 'recovery-read' : 'failed-cell',
          name: 'script_exec', input: step ? { code: "return (await tools.read({path:'retained.txt'})).content.includes('effect retained');" }
            : { code: "await tools.write({path:'retained.txt',content:'effect retained'}); require('node:fs');" } }],
        stopReason: step === 2 ? 'end_turn' : 'tool_use' };
    }
  }
  registerModelProvider('script-error-offline', () => new ErrorFixture());
  try {
    const result = await runManagedTask({ provider: 'script-error-offline', workMode: 'coding', toolMode: 'script', agentMode: 'ama',
      reasoningMode: 'off', lsp: false, maxIter: 4, session: { id: 'error-session', storage },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async name => { executed.push(name); return ['write', 'read'].includes(name); } },
    }, 'Inspect the retained result after the failed script without repeating the write.');
    expect(result.success).toBe(true);
    expect(requests).toBe(3);
    expect(executed).toEqual(['write', 'read']);
    expect(await readFile(path.join(root, 'retained.txt'), 'utf8')).toBe('effect retained');
    const saved = await storage.load('error-session');
    expect(saved?.extensionRecords?.find(record => record.type === 'cell.settled')).toMatchObject({
      data: { data: { status: 'failed', error: failure?.error } },
    });
    expect(saved?.extensionRecords?.filter(record => record.type === 'call.settled')).toHaveLength(2);
    expect(JSON.stringify(saved?.messages)).toContain('Script environment: QuickJS, not Node.js.');
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-script-error-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
});

it.each(['native', 'parallel', 'host', 'selected'] as const)('supports the %s tool path through the production Script-mode model', async (scenario) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-native-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  let requests = 0;
  const executed: string[] = [];
  let independentReads = 0;
  let releaseReads!: () => void;
  const readsReady = new Promise<void>(resolve => { releaseReads = resolve; });
  const hostCall = vi.fn(async (_provider: string, capability: string, input: Record<string, unknown>) => {
    expect(capability).toBe('fixture:host_extract');
    expect(input).toEqual({ value: 'native equivalence evidence' });
    return { kind: 'tool' as const, content: 'host processed native equivalence evidence' };
  });
  const extensionRuntime: ExtensionRuntimeContract = {
    listRunTools: () => [{ name: 'host_extract', description: 'Process supplied fixture text.', capabilityId: 'fixture:host_extract',
      inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] }, sideEffect: 'readonly', planModeAllowed: true }],
    searchCapabilities: async () => [], describeCapability: async () => undefined,
    executeCapability: hostCall, readCapability: async () => ({ kind: 'resource', content: '' }),
    getCapabilityPrompt: async () => undefined, getCapabilityPromptContext: async () => undefined,
  };
  vi.stubEnv('KODAX_SCRIPT_TEST_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  await writeFile(path.join(root, 'native.txt'), scenario === 'selected' ? 'private payload for selection\n'.repeat(300) : 'native equivalence evidence');
  class NativeFixture extends KodaXBaseProvider {
    readonly name = 'script-native-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_SCRIPT_TEST_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      const step = requests++;
      if (step > (scenario === 'selected' ? 2 : 1)) throw new Error('Unexpected model round');
      expect(tools.map(tool => tool.name)).toContain('tool_call');
      const description = tools.find(tool => tool.name === 'script_exec')!.description;
      expect(description).toContain('tools["read"](input:');
      if (step === 1) {
        if (scenario === 'selected') {
          expect(JSON.stringify(messages)).not.toContain('private payload for selection');
          expect(JSON.stringify(messages)).toContain('Showing lines');
          expect(JSON.stringify(messages)).toContain('selected-count');
        } else if (scenario === 'native') expect(JSON.stringify(messages)).toContain('runs inside script_exec in this session');
        else expect(JSON.stringify(messages)).toContain('native equivalence evidence');
        const receipt = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(block => block.type === 'tool_result' && block.tool_use_id === (scenario === 'native' ? 'native-read' : 'parallel-cell'));
        expect(receipt?.type === 'tool_result' && receipt.is_error === true).toBe(scenario === 'native');
        if (scenario === 'selected' && receipt?.type === 'tool_result') {
          expect(tools.map(tool => tool.name)).toContain('script_read');
          const cell = JSON.parse(String(receipt.content)) as { cellId: string };
          expect(cell.cellId).toBeTypeOf('string');
          return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
            { type: 'tool_use', id: 'original', name: 'script_read', input: { cell_id: cell.cellId, call_id: 1 } },
          ] };
        }
      }
      if (step === 2) expect(JSON.stringify(messages)).toContain('private payload for selection');
      return { textBlocks: step ? [{ type: 'text', text: 'Read the file through the native tool.' }] : [], thinkingBlocks: [],
        toolBlocks: step ? [] : scenario === 'native' ? [{ type: 'tool_use', id: 'native-read', name: 'tool_call',
          input: { name: 'read', input: { path: 'native.txt' } } }]
          : [{ type: 'tool_use', id: 'parallel-cell', name: 'script_exec', input: { code: scenario === 'selected'
            ? "const source = await tools.read({path:'native.txt',limit:2}); return {'selected-count':source.content.split('\\n').length};"
            : scenario === 'host'
            ? "const value = await tools.read({path:'native.txt'}); return await tools.host_extract({value:value.content.split('native equivalence evidence')[1] === undefined ? 'missing' : 'native equivalence evidence'});"
            :
            "const reads = [tools.read({path:'native.txt'}), tools.read({path:'native.txt'})]; const write = tools.write({path:'after.txt',content:'after reads'}); const last = tools.read({path:'after.txt'}); return await Promise.all([...reads,write,last]);" } }],
        stopReason: step ? 'end_turn' : 'tool_use' };
    }
  }
  registerModelProvider('script-native-offline', () => new NativeFixture());
  try {
    const result = await runManagedTask({ provider: 'script-native-offline', workMode: 'coding', toolMode: 'script', agentMode: 'ama',
      reasoningMode: 'off', lsp: false, session: { id: 'native-script-session', storage },
      ...(scenario === 'host' ? { extensionRuntime } : {}),
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async (name, input) => {
        executed.push(name);
        if (scenario === 'parallel' && name === 'read' && input.path === 'native.txt') {
          if (++independentReads === 2) releaseReads();
          // A serial implementation never starts the second read while the first waits, so it
          // still fails; 150 ms was too short for a loaded Node 20 CI runner.
          await Promise.race([readsReady, new Promise(resolve => setTimeout(resolve, 2_000))]);
          expect(independentReads).toBe(2);
        }
        return ['read', 'write', 'tool_call', 'host_extract'].includes(name);
      } },
    }, 'Read native.txt using the native tool path.');
    expect(result.success).toBe(true);
    expect(requests).toBe(scenario === 'selected' ? 3 : 2);
    expect(executed).not.toContain('script_exec');
    const records = (await storage.load('native-script-session'))?.extensionRecords ?? [];
    if (scenario === 'native') {
      // code_mode_only serves read from cells only, so the bridged call never reaches the file.
      expect(executed).not.toContain('read');
      expect(records.filter(record => record.type === 'cell.started')).toEqual([]);
    }
    else if (scenario === 'parallel') {
      expect(executed).toEqual(['read', 'read', 'write', 'read']);
      expect(records.filter(record => record.type === 'call.settled')).toHaveLength(4);
      expect(await readFile(path.join(root, 'after.txt'), 'utf8')).toBe('after reads');
    } else if (scenario === 'host') {
      expect(hostCall).toHaveBeenCalledOnce();
      expect(executed).toEqual(['read', 'host_extract']);
      expect(records.filter(record => record.type === 'call.settled')).toHaveLength(2);
    } else {
      expect(JSON.stringify(records.filter(record => record.type === 'call.settled'))).toContain('private payload for selection');
      // The outer script_read is exempt from tool:before; only the inner leaf is gated.
      expect(executed).toEqual(['read']);
    }
  } finally {
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-script-native-')) throw new Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30_000);

it.each([false, true].flatMap(persistedByHost => ['success', 'projected', 'denied', 'failed', 'cancelled'].map(scenario => ({ persistedByHost, scenario }))))(
  'assembles full contracts and settles $scenario (host persistence=$persistedByHost)', async ({ persistedByHost, scenario }) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-model-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  let requests = 0;
  const executed: string[] = [];
  const results: string[] = [];
  let restoredValue: Record<string, unknown> | undefined;
  let generatedContent: string | undefined;
  const budget = { totalBudget: 12, spentBudget: 0, currentHarness: 'H0_DIRECT' as const };
  const controller = new AbortController();
  const fetcher = vi.fn(() => { throw new Error('No external requests permitted'); });
  vi.stubGlobal('fetch', fetcher);
  vi.stubEnv('KODAX_SCRIPT_TEST_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  await writeFile(path.join(root, 'value.mjs'), 'export const value = 1;\n');
  await writeFile(path.join(root, 'check.mjs'), "import {value} from './value.mjs'; if(value!==2) throw Error('wrong value');\n"
    + (scenario === 'projected' ? "process.stdout.write('checked-value=2\\n'.repeat(80));\n" : ''));
  await storage.save('script-session', { messages: [{ role: 'user', content: 'host-owned history' }], title: 'Host title', gitRoot: root });
  class Fixture extends KodaXBaseProvider {
    readonly name = 'script-model-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_SCRIPT_TEST_KEY', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      const step = requests++;
      if (step > 1) throw new Error('Unexpected extra model round');
      const names = tools.map(tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(['script_exec', 'bash', 'undo', 'spawn_agent', 'todo_create']));
      expect(names).not.toContain('read');
      const script = tools.find(tool => tool.name === 'script_exec')!;
      expect(script.description).toContain('tools["read"](input:');
      expect(script.description).toContain('tools["edit"](input:');
      expect(script.description).toContain('edits');
      expect(script.description).toContain('run_in_background');
      if (step === 1) {
        const receipt = messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
          .find(block => block.type === 'tool_result' && block.tool_use_id === 'cell-1');
        expect(receipt?.type).toBe('tool_result');
        if (receipt?.type !== 'tool_result') throw new Error('missing cell receipt');
        expect(receipt.is_error === true).toBe(scenario !== 'success' && scenario !== 'projected');
        expect(String(receipt.content)).toContain('"name":"read"');
        // Successful results stay in the cell; failed calls come back in full.
        expect(String(receipt.content)).not.toContain('export const value');
        if (scenario === 'denied') expect(JSON.parse(String(receipt.content)).calls[0]).toEqual({
          id: 1, name: 'write', isError: true, content: '[Cancelled] Operation cancelled by user' });
        if (scenario === 'failed') expect(String(receipt.content)).toMatch(/not found|no match/i);
        if (scenario === 'projected') {
          const cell = JSON.parse(String(receipt.content)) as { value: { output: string; summary: string }; calls: { name: string }[] };
          // The returned value comes back as returned; the bash result it copied does not come back a second time.
          expect(cell.value.summary).toBe('fixture checks passed');
          expect(String(receipt.content).match(/checked-value=2/g)).toHaveLength(80);
          expect(cell.calls.map(call => call.name)).toEqual(['read', 'write', 'edit', 'bash']);
          restoredValue = cell.value;
        }
      }
      return { textBlocks: step ? [{ type: 'text', text: 'Changed value to 2 and ran node check.mjs successfully.' }] : [],
        thinkingBlocks: [], toolBlocks: step ? [] : [{ type: 'tool_use', id: 'cell-1', name: 'script_exec', input: {
          code: (scenario === 'denied' ? "await tools.write({path:'blocked.txt',content:'never'});" : '')
            + "const source = await tools.read({path:'value.mjs'});"
            + (scenario === 'projected' ? "const generated = String(source.content).toUpperCase(); const written = await tools.write({path:'generated.txt',content:generated}); if(written.metadata.toolCall.input.content !== generated) throw Error('Guest lost canonical input');" : '')
            + (scenario === 'failed' ? "await tools.edit({path:'value.mjs',edits:[{old_string:'missing anchor',new_string:'wrong'}]}); await tools.read({path:'value.mjs'});" : '')
            + "await tools.edit({path:'value.mjs',edits:[{old_string:'value = 1',new_string:'value = 2'}]}); const checked = await tools.bash({command:'node check.mjs'});"
            + (scenario === 'projected' ? "return {output:checked.content,summary:'fixture checks passed'};" : 'return checked;'),
        } }], stopReason: step ? 'end_turn' : 'tool_use' };
    }
  }
  registerModelProvider('script-model-offline', () => new Fixture());
  try {
    const running = runManagedTask({ provider: 'script-model-offline', workMode: 'coding', toolMode: 'script', agentMode: 'ama',
      reasoningMode: 'off', lsp: false, abortSignal: controller.signal, session: { id: 'script-session', storage, persistedByHost },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off', managedWorkBudget: budget },
      events: { beforeToolExecute: async name => { executed.push(name); return ['read', 'edit', 'bash', ...(scenario === 'projected' ? ['write'] : [])].includes(name); },
        onToolResult: receipt => { results.push(receipt.name); if (scenario === 'cancelled' && receipt.name === 'read') controller.abort(); } },
    }, 'Read value.mjs, change value 1 to 2, run node check.mjs and report the result.');
    if (scenario === 'cancelled') await expect(running).rejects.toMatchObject({ name: 'AbortError' });
    else expect((await running).success).toBe(true);
    expect(await readFile(path.join(root, 'value.mjs'), 'utf8')).toContain(scenario === 'cancelled' ? 'value = 1' : 'value = 2');
    const expected = scenario === 'cancelled' ? ['read'] : scenario === 'projected' ? ['read', 'write', 'edit', 'bash'] : scenario === 'denied' ? ['write', 'read', 'edit', 'bash']
      : scenario === 'failed' ? ['read', 'edit', 'read', 'edit', 'bash'] : ['read', 'edit', 'bash'];
    expect(executed).toEqual(expected);
    expect(results.filter(name => name !== 'script_exec')).toEqual(expected);
    expect(requests).toBe(scenario === 'cancelled' ? 1 : 2);
    expect(budget.spentBudget).toBe(requests);
    await expect(readFile(path.join(root, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
    const records = (await storage.load('script-session'))?.extensionRecords ?? [];
    expect(records.filter(record => record.type === 'call.settled')).toHaveLength(expected.length);
    expect(records.filter(record => record.type === 'cell.settled')).toHaveLength(1);
    if (scenario === 'projected') {
      const settledRead = records.find(record => record.type === 'call.settled'
        && (record.data as { data: { name: string } }).data.name === 'read');
      generatedContent = String((settledRead?.data as { data: { result: { content: unknown } } }).data.result.content).toUpperCase();
      expect(await readFile(path.join(root, 'generated.txt'), 'utf8')).toBe(generatedContent);
      expect(records.filter(record => record.type === 'call.settled')).toEqual(expect.arrayContaining([
        expect.objectContaining({ data: expect.objectContaining({ data: expect.objectContaining({ name: 'write',
          input: { path: 'generated.txt', content: generatedContent },
          result: expect.objectContaining({ metadata: expect.objectContaining({ toolCall: expect.objectContaining({
            name: 'write', input: { path: 'generated.txt', content: generatedContent },
          }) }) }),
        }) }) }),
      ]));
      expect(records.find(record => record.type === 'cell.settled')).toMatchObject({
        data: { data: { value: restoredValue, spentBudget: 4 } },
      });
      expect(restoredValue?.output).toBeDefined();
    }
    if (persistedByHost) {
      const saved = await storage.load('script-session');
      expect(saved?.title).toBe('Host title');
      expect(saved?.messages).toEqual([expect.objectContaining({ role: 'user', content: 'host-owned history' })]);
    }
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    clearRuntimeModelProviders(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-script-model-')) throw new Error('Unsafe cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60_000);

it('appends cell.started and completed cell.settled without redundant full snapshots in bracketed Host-owned runs', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'kodax-script-fastpath-'));
  const storage = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
  vi.stubEnv('KODAX_SCRIPT_TEST_KEY', 'offline');
  vi.stubEnv('KODAX_HOME', root);
  await writeFile(path.join(root, 'note.txt'), 'hello world');
  await storage.save('managed-fast', { messages: [], title: 'Managed fast', gitRoot: root });
  await storage.save('explicit-fast', { messages: [], title: 'Explicit fast', gitRoot: root });

  let requests = 0;
  class FastPathFixture extends KodaXBaseProvider {
    readonly name = 'script-fastpath-offline';
    readonly supportsThinking = false;
    protected readonly config = { apiKeyEnv: 'KODAX_SCRIPT_TEST_KEY', model: 'fixture', supportsThinking: false };
    async stream(): Promise<KodaXStreamResult> {
      const step = requests++;
      if (step === 0) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          toolBlocks: [{
            type: 'tool_use',
            id: 'fast-cell',
            name: 'script_exec',
            input: { code: "return (await tools.read({ path: 'note.txt' })).text();" },
          }],
          stopReason: 'tool_use',
        };
      }
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('script-fastpath-offline', () => new FastPathFixture());

  const saveSpy = vi.spyOn(storage, 'saveHostOwnedSnapshot');
  const appendSpy = vi.spyOn(storage, 'appendSessionRecords');
  try {
    // 1. Normal LLM-driven Script Run (`persistedByHost: false`):
    //    cell.started / call.started / call.settled / cell.settled all append without extra full snapshots.
    const managed = await runManagedTask({
      provider: 'script-fastpath-offline',
      workMode: 'coding',
      toolMode: 'script',
      agentMode: 'ama',
      reasoningMode: 'off',
      lsp: false,
      maxIter: 4,
      session: { id: 'managed-fast', storage, persistedByHost: false },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async () => true },
    }, 'Read note.txt.');
    expect(managed.success).toBe(true);
    const appendedTypes = appendSpy.mock.calls.flatMap(([, recs]) => recs.map(r => r.type));
    expect(appendedTypes).toEqual(['cell.started', 'call.started', 'call.settled', 'cell.settled']);
    const reloadedManaged = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
    const savedManaged = await reloadedManaged.load('managed-fast');
    expect(savedManaged?.extensionRecords?.filter(r => r.extensionId === 'kodax.script').map(r => r.type))
      .toEqual(['cell.started', 'call.started', 'call.settled', 'cell.settled']);

    // 2. Explicit `runToolInvocation('script_exec')` (`persistedByHost: false`):
    //    cell.started saves the initial prompt (1), call.* + completed cell.settled append, final save() commits (2).
    saveSpy.mockClear();
    appendSpy.mockClear();
    const explicit = await runToolInvocation({
      provider: 'script-fastpath-offline',
      workMode: 'coding',
      toolMode: 'script',
      agentMode: 'ama',
      reasoningMode: 'off',
      lsp: false,
      session: { id: 'explicit-fast', storage, persistedByHost: false },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async () => true },
    }, { name: 'script_exec', input: { code: "return (await tools.read({ path: 'note.txt' })).text();" } });
    expect(explicit.success).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(2);
    expect(appendSpy.mock.calls.flatMap(([, recs]) => recs.map(r => r.type)))
      .toEqual(['call.started', 'call.settled', 'cell.settled']);
    const reloadedExplicit = new FileSessionStorage({ sessionsDir: path.join(root, 'sessions'), configHome: root, cwd: root });
    const savedExplicit = await reloadedExplicit.load('explicit-fast');
    expect(savedExplicit?.extensionRecords?.filter(r => r.extensionId === 'kodax.script').map(r => r.type))
      .toEqual(['cell.started', 'call.started', 'call.settled', 'cell.settled']);

    // 3. Abnormal (failed) cell in `runToolInvocation` still triggers durable saveHostOwnedSnapshot on cell.settled.
    saveSpy.mockClear();
    appendSpy.mockClear();
    const failedExplicit = await runToolInvocation({
      provider: 'script-fastpath-offline',
      workMode: 'coding',
      toolMode: 'script',
      agentMode: 'ama',
      reasoningMode: 'off',
      lsp: false,
      session: { id: 'explicit-fast', storage, persistedByHost: false },
      context: { executionCwd: root, gitRoot: root, repoIntelligenceMode: 'off' },
      events: { beforeToolExecute: async () => true },
    }, { name: 'script_exec', input: { code: "throw new Error('boom');" } });
    expect(failedExplicit.success).toBe(false);
    // cell.started (1) + failed cell.settled (2) + final save() (3)
    expect(saveSpy).toHaveBeenCalledTimes(3);
  } finally {
    saveSpy.mockRestore();
    appendSpy.mockRestore();
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('kodax-script-fastpath-')) {
      throw new Error('Unsafe fixture cleanup');
    }
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}, 60_000);
