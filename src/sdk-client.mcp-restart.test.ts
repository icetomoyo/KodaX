import { randomUUID } from 'node:crypto';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { createMcpTestServerFixture } from '@kodax-ai/agent';
import { awaitNoteWork } from '@kodax-ai/coding';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

class McpRestartProvider extends KodaXBaseProvider {
  readonly name = 'product-mcp-restart-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_MCP_RESTART_TEST_KEY', model: 'mcp-restart-test', supportsThinking: false,
  };
  constructor(private readonly toolId: string, private readonly results: string[]) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const last = args[0].at(-1);
    if (last?.role === 'user' && typeof last.content === 'string' && last.content.startsWith('Call the private MCP tool')) {
      return {
        textBlocks: [], thinkingBlocks: [], stopReason: 'tool_use',
        toolBlocks: [{ type: 'tool_use', id: randomUUID(), name: 'mcp_call', input: { id: this.toolId.replace(':demo:', ':private:'), args: { text: 'live Host' } } }],
      };
    }
    if (last?.role === 'user' && Array.isArray(last.content)) {
      for (const block of last.content) {
        if (block.type === 'tool_result') this.results.push(JSON.stringify(block.content));
      }
    }
    return { textBlocks: [{ type: 'text', text: 'MCP request finished.' }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' };
  }
}

it('rebuilds per-Session MCP resources across a Host restart and drops removed sessions', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-mcp-restart-'));
  const fixture = await createMcpTestServerFixture(homeDir);
  const results: string[] = [];
  registerModelProvider('product-mcp-restart-test', () => new McpRestartProvider(fixture.toolId, results));
  vi.stubEnv('KODAX_PRODUCT_MCP_RESTART_TEST_KEY', 'test-only');
  const privateConfig = { private: fixture.servers[fixture.serverId]! };

  const boot = () => createKodaXRuntime({ homeDir });

  const first = await boot();
  let survivorId = '';
  let removedId = '';
  try {
    const survivor = await first.sessions.create({ projectPath: homeDir, mcpServers: privateConfig });
    const removed = await first.sessions.create({ projectPath: homeDir, mcpServers: privateConfig });
    survivorId = survivor.id;
    removedId = removed.id;
    for (const session of [survivor, removed]) {
      await first.sessions.updateSettings(session.id, {
        provider: 'product-mcp-restart-test', permissionMode: 'full-access', toolMode: 'direct',
      });
    }
    const invoke = async (sessionId: string, inputId: string) => {
      results.length = 0;
      const run = await first.runs.acceptInput({ sessionId, inputId, text: `Call the private MCP tool (${inputId}).` });
      if (!run.runId) throw new Error('Expected an immediate Run.');
      await first.runs.await(run.runId);
      expect(results.join('\n')).toContain('echo:live Host');
    };
    await invoke(survivor.id, 'before-restart');
    await first.sessions.delete(removed.id);
    // A rebuild needs all saved identities, including ones older than the default list page.
    for (let i = 0; i < 51; i++) await first.sessions.create({ projectPath: homeDir });
  } finally {
    await first.close();
  }

  // Restart over the same storage root: the surviving Session's private MCP
  // resources are rebuilt from the persisted Host-side record, and the
  // deleted Session leaves no rebuildable state behind.
  // A temporary executable outage must not erase the saved connection intent.
  await rename(fixture.scriptPath, `${fixture.scriptPath}.offline`);
  const unavailable = await boot();
  try {
    await unavailable.sessions.load(survivorId);
  } finally {
    await unavailable.close();
    await rename(`${fixture.scriptPath}.offline`, fixture.scriptPath);
  }
  const second = await boot();
  try {
    const invoke = async (sessionId: string, inputId: string) => {
      results.length = 0;
      const run = await second.runs.acceptInput({ sessionId, inputId, text: `Call the private MCP tool (${inputId}).` });
      if (!run.runId) throw new Error('Expected an immediate Run.');
      await second.runs.await(run.runId);
      expect(results.join('\n')).toContain('echo:live Host');
    };
    await invoke(survivorId, 'after-restart');
    await expect(second.sessions.load(removedId)).rejects.toThrow();
    expect(Object.keys(await second.mcp.listServers())).toEqual([]);

    // Archiving releases the live resource; unarchiving rebuilds it from the
    // persisted record and the same private tool keeps working.
    await second.sessions.archive(survivorId);
    await second.sessions.unarchive(survivorId);
    await invoke(survivorId, 'after-unarchive');
  } finally {
    await second.close();
  }

  clearRuntimeModelProviders();
  vi.unstubAllEnvs();
  await awaitNoteWork(5_000);
  await rm(homeDir, { recursive: true, force: true, maxRetries: 3 });
}, 180_000);
