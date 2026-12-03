import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { KodaXBaseProvider, registerModelProvider,
  type KodaXMessage, type KodaXProviderConfig } from '@kodax-ai/llm';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it('hands a restored child completion to the next input once, and never again after a restart', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  vi.stubEnv('KODAX_TERMINAL_MAILBOX_KEY', 'offline-only');
  const fetcher = vi.fn(async () => { throw new Error('Offline regression forbids network'); });
  vi.stubGlobal('fetch', fetcher);
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-terminal-mailbox-'));
  const providerName = `terminal-mailbox-${randomUUID()}`;
  const requests: KodaXMessage[][] = [];
  class Offline extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_TERMINAL_MAILBOX_KEY', model: 'offline', supportsThinking: false,
    };
    async stream(messages: KodaXMessage[]) {
      requests.push(structuredClone(messages));
      return { textBlocks: [{ type: 'text' as const, text: 'Acknowledged failed QA.' }],
        thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn' as const };
    }
  }
  const unregister = registerModelProvider(providerName, () => new Offline());
  let runtime: Awaited<ReturnType<typeof createKodaXRuntime>> | undefined;
  try {
    runtime = await createKodaXRuntime({ mode: 'embedded', homeDir, defaultProvider: providerName });
    const session = await runtime.sessions.create({ projectPath: homeDir });
    const child = await runtime.agents.spawn(session.id, { taskName: 'qa', objective: 'Review without an attached run.' });
    await expect(runtime.agents.wait(session.id, 2, 1000)).resolves.toMatchObject({
      kind: 'turn_failed', actorPath: '/root/qa', turnId: child.turnId,
    });
    await runtime.close();
    runtime = await createKodaXRuntime({ mode: 'embedded', homeDir, defaultProvider: providerName });
    await runtime.sessions.load(session.id);
    const options = { provider: providerName, agentMode: 'ama' as const, reasoningMode: 'off' as const,
      maxIter: 4, lsp: false,
      learningReviewer: async () => ({ memoryPlan: { actions: [], warnings: [] } }),
    };
    const handle = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: 'Report the work and unfinished QA.', options });
    expect((await handle.result).phase).toBe('completed');
    expect(requests).toHaveLength(1);
    const own = requests[0]!.filter(message => message._source !== 'managed-run-context');
    expect(own[0]?.content).toBe('Report the work and unfinished QA.');
    expect(own[1]).toMatchObject({ _source: 'session-wake' });
    expect(own[1]?.content).toContain(`turn_id="${child.turnId}" state="failed"`);
    await runtime.close();
    runtime = await createKodaXRuntime({ mode: 'embedded', homeDir, defaultProvider: providerName });
    await runtime.sessions.load(session.id);
    requests.length = 0;
    const next = await runtime.runs.start({ sessionId: session.id, mode: 'managed_task', prompt: 'A new independent turn.', options });
    expect((await next.result).phase).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.at(-1)?.content).toBe('A new independent turn.');
    expect(fetcher).not.toHaveBeenCalled();
  } finally {
    await runtime?.close();
    unregister();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 20_000);
