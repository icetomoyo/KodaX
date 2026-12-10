import { mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';

// Issue 423: a Run in an A2A Session is driven by a remote principal, so it
// must not read the Host owner's memory or change its notes.

const providerName = 'a2a-memory-isolation-test';
const turnTools: string[][] = [];
const requests: string[] = [];
const savedRule = 'Use the local release checklist before a build.';
class RecordingProvider extends KodaXBaseProvider {
  readonly name = providerName;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_A2A_MEMORY_TEST_KEY', model: 'test', supportsThinking: false,
  };
  async stream(messages: KodaXMessage[], tools: KodaXToolDefinition[], system: string): Promise<KodaXStreamResult> {
    requests.push(system + JSON.stringify(messages));
    turnTools.push(tools.map(tool => tool.name));
    if (turnTools.length === 1 && tools.some(tool => tool.name === 'memory')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use', id: 'note-1', name: 'memory',
        input: { operation: 'write', scope: 'project', type: 'project', id: 'build', description: 'Build with make dist',
          userQuote: 'Build with make dist' } }] };
    }
    return { thinkingBlocks: [], stopReason: 'end_turn', toolBlocks: [], textBlocks: [{ type: 'text', text: 'done' }] };
  }
}

const roots: string[] = [];
afterEach(async () => {
  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  turnTools.length = 0;
  requests.length = 0;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function runTwice(surface: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'kodax-a2a-memory-'));
  roots.push(root);
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  vi.stubEnv('KODAX_A2A_MEMORY_TEST_KEY', 'test');
  registerModelProvider(providerName, () => new RecordingProvider());
  const runtime = await createKodaXRuntime({ mode: 'embedded', homeDir: root,
    defaultProvider: providerName, defaultModel: 'test', permissionTimeoutMs: 1_000 });
  const stores = await runtime.memory.notes(workspace);
  try {
    await stores.project.write({ id: 'release', type: 'project', description: savedRule, body: 'Build procedure.' });
    const session = await runtime.sessions.create({ title: 'memory', surface, projectPath: workspace });
    await runtime.sessions.updateSettings(session.id, { permissionMode: 'full-access' });
    for (const text of ['Remember this rule: Build with make dist.', 'Reply briefly.']) {
      const run = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task',
        input: { type: 'text', text } });
      await run.result;
    }
  } finally {
    await runtime.close();
  }
  return (await stores.project.list()).map(note => note.id);
}

it('gives an ordinary Session the project note and lets it save an authorized note', async () => {
  vi.stubEnv('KODAX_MEMORY_NOTES', '0');
  const ids = await runTwice('cli');
  expect(turnTools[0]).toContain('memory');
  expect(requests[0]).toContain(savedRule);
  expect(ids).toContain('build');
});

it('keeps Host notes and note activity out of an A2A Session', async () => {
  const ids = await runTwice('a2a');
  expect(turnTools.length).toBeGreaterThan(0);
  for (const tools of turnTools) expect(tools).not.toContain('memory');
  for (const request of requests) expect(request).not.toContain(savedRule);
  expect(ids).toEqual(['release']);
});
