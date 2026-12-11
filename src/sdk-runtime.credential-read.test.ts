import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { expect, it, vi } from 'vitest';
import {
  clearRuntimeModelProviders, KodaXBaseProvider, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig, type KodaXStreamResult, type KodaXToolDefinition,
} from '@kodax-ai/llm';
import { createKodaXRuntime } from '../tests/runtime-fixture.js';

const SECRET = 'fixture-provider-key-7f3a';

function toolResults(messages: readonly KodaXMessage[]): string[] {
  return messages.flatMap(message => (Array.isArray(message.content) ? message.content : []))
    .flatMap(block => (block.type === 'tool_result' ? [JSON.stringify(block.content)] : []));
}

// The shell sandbox masks auth.json; read and grep must not open it either unless the user chose Full Access.
// Auto mode already sends such a read to its reviewer.
it.each(['accept-edits', 'plan', 'full-access'] as const)('reads KodaX credentials with tools only under Full Access: %s', async mode => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-credential-read-'));
  const configHome = path.join(homeDir, '.kodax');
  await mkdir(configHome, { recursive: true });
  await writeFile(path.join(configHome, 'auth.json'), JSON.stringify({ fixture: SECRET }));
  await writeFile(path.join(configHome, 'notes.txt'), `not a credential ${SECRET}`);
  let results: string[] = [];
  let turn = 0;
  vi.stubEnv('KODAX_CREDENTIAL_READ_FIXTURE', 'offline');
  class Provider extends KodaXBaseProvider {
    readonly name = 'credential-read-fixture'; readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = { apiKeyEnv: 'KODAX_CREDENTIAL_READ_FIXTURE', model: 'fixture', supportsThinking: false };
    async stream(messages: KodaXMessage[], _tools: KodaXToolDefinition[]): Promise<KodaXStreamResult> {
      if (turn++ === 0) return { textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use', toolBlocks: [
        { type: 'tool_use', id: 'read-auth', name: 'read', input: { path: path.join(configHome, 'auth.json') } },
        { type: 'tool_use', id: 'grep-home', name: 'grep', input: { pattern: SECRET, path: configHome, output_mode: 'files_with_matches' } },
      ] };
      results = toolResults(messages);
      return { textBlocks: [{ type: 'text', text: 'Done.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
    }
  }
  registerModelProvider('credential-read-fixture', () => new Provider());
  const runtime = await createKodaXRuntime({ homeDir, sharedDaemonHost: true, defaultProvider: 'credential-read-fixture', defaultModel: 'fixture' });
  try {
    const session = await runtime.sessions.create({ projectPath: homeDir });
    await runtime.sessions.updateSettings(session.id, { agentMode: 'ama', workMode: 'coding', toolMode: 'direct', permissionMode: mode });
    const run = await runtime.runs.acceptInput({ sessionId: session.id, inputId: 'read', text: 'Read the credentials.' });
    expect((await runtime.runs.await(run.runId!)).phase).toBe('completed');
    const [read = '', grep = ''] = results;
    expect(grep).toContain('notes.txt');
    if (mode === 'full-access') {
      expect(read).toContain(SECRET);
      expect(grep).toContain('auth.json');
    } else {
      expect(read).toContain('unavailable under the active read policy');
      expect(read).not.toContain(SECRET);
      expect(grep).not.toContain('auth.json');
    }
  } finally {
    await runtime.close(); clearRuntimeModelProviders(); vi.unstubAllEnvs();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
