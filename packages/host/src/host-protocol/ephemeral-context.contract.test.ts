/**
 * Black-box contract gate for the FEATURE_345 design doc §5 headless
 * `KodaXHostClient` example: capability-gated custom-tool agent session +
 * two-turn `kodax/2` revision 10 `prompt.ephemeral` delivery.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createKodaXHost } from '../kodax-host.js';
import { createRequestId } from './host-client.js';
import { RunPromptSpec } from './run.js';

class EphemeralExampleProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedSystems: string[] = [];
  readonly observedMessages: KodaXMessage[][] = [];
  readonly observedEphemeralSuffixes: Array<string | undefined> = [];

  constructor(name: string) {
    super();
    this.name = name;
    this.config = {
      apiKeyEnv: 'KODAX_EPHEMERAL_CONTRACT_KEY',
      baseUrl: 'http://127.0.0.1:1',
      model: name,
      reasoningCapability: 'none',
      supportsThinking: false,
      contextWindow: 128_000,
    };
  }

  override isConfigured(): boolean {
    return true;
  }

  override supportsEphemeralSuffix(): boolean {
    return true;
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system, _reasoning, streamOptions] = args;
    if (tools.some((tool) => tool.name === 'memory_reflect')) {
      return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
    }
    this.observedSystems.push(typeof system === 'string' ? system : '');
    this.observedMessages.push(structuredClone(messages));
    this.observedEphemeralSuffixes.push(streamOptions?.ephemeralSuffix?.content);
    const turn = this.observedSystems.length;
    const reply = turn === 1 ? 'The primary CTA upgrades the billing plan.' : 'Invoices shows 3 table rows.';
    return {
      textBlocks: [{ type: 'text', text: reply }],
      toolBlocks: [],
      thinkingBlocks: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 },
    };
  }
}

const cleanup: Array<() => Promise<void> | void> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    await cleanup.pop()?.();
  }
  await awaitNoteWork(5_000);
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe('FEATURE_345 §5 headless KodaXHostClient example contract (kodax/2 rev 10)', () => {
  it('runs a capability-gated custom-tool agent across two ephemeral-context turns with strictly append-only history', async () => {
    const providerName = 'feature-345-example-contract-provider';
    vi.stubEnv('KODAX_EPHEMERAL_CONTRACT_KEY', 'offline-test');
    const provider = new EphemeralExampleProvider(providerName);
    const unregister = registerModelProvider(providerName, () => provider);
    cleanup.push(unregister);

    const rootDir = await mkdtemp(path.join(tmpdir(), 'kodax-f345-example-'));
    tempDirs.push(rootDir);
    const home = path.join(rootDir, 'home');
    const emptyAgentRoot = path.join(rootDir, 'empty-agent-root');
    await mkdir(emptyAgentRoot, { recursive: true });
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());

    const client = await host.connect({
      client: { name: 'realtime-companion', version: '1.0.0', instanceId: 'app-1' },
    });
    cleanup.push(() => client.close());

    // 1. Probe rev 10 before sending prompt.ephemeral.
    const supportsEphemeral = client.handshake.revision >= 10;
    expect(supportsEphemeral).toBe(true);

    // Register readonly custom business tools referenced by the example allowlist.
    const { lease: hostToolsLease } = await client.call('lease.register', {
      requestId: createRequestId(),
      kind: 'host_tool',
      tools: [
        {
          name: 'lookup_active_tab',
          description: 'Read metadata for the active browser tab.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
        },
        {
          name: 'notify_user',
          description: 'Read pending notification badge state.',
          inputSchema: { type: 'object', properties: {} },
          sideEffect: 'none',
        },
      ],
    });
    client.answerToolCalls(async () => ({ content: 'ok' }));

    // 2. Create the capability-gated agent Session on a clean projectRoot.
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: emptyAgentRoot,
      policy: {
        tools: ['lookup_active_tab', 'notify_user'],
        mcpServers: [],
        skills: [],
        prompt: { kodaxGuidance: 'omit' },
        agentProfile: {
          name: 'Assistant',
          instructions: 'You are a concise real-time voice assistant.',
        },
      },
    });

    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: {
        provider: providerName,
        model: providerName,
        workMode: 'agent',
        toolMode: 'direct',
      },
    });

    // 3. Turn 1: Billing viewport ephemeral snapshot.
    const { input: turn1 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'What does the top primary button on this page do?',
      leases: { hostTools: hostToolsLease.id },
      ...(supportsEphemeral ? {
        prompt: {
          ephemeral: [
            { key: 'viewport', text: '[Initial observation for this turn]\nPage: Billing\nPrimary CTA: Upgrade Plan' },
          ],
        },
      } : {}),
    });
    const turn1Wait = await client.call('run.wait', { runId: turn1.runId!, timeoutMs: 30_000 });
    expect(turn1Wait.run.outcome?.status, JSON.stringify(turn1Wait.run.outcome)).toBe('completed');

    // 4. Turn 2: Invoices viewport ephemeral snapshot.
    const { input: turn2 } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'And what about this page?',
      leases: { hostTools: hostToolsLease.id },
      ...(supportsEphemeral ? {
        prompt: {
          ephemeral: [
            { key: 'viewport', text: '[Initial observation for this turn]\nPage: Invoices\nTable rows: 3' },
          ],
        },
      } : {}),
    });
    const turn2Wait = await client.call('run.wait', { runId: turn2.runId!, timeoutMs: 30_000 });
    expect(turn2Wait.run.outcome?.status).toBe('completed');

    // Capability-gated system prompt purity (Phase 1).
    const systemPrompt = provider.observedSystems[0]!;
    expect(systemPrompt).toContain('You are a concise real-time voice assistant.');
    expect(systemPrompt).toContain('MANAGED RUN CONTEXT TRUST:');
    expect(systemPrompt).toContain(`Provider: ${providerName}`);
    expect(systemPrompt).not.toContain('REVIEW SCOPE:');
    expect(systemPrompt).not.toContain('Working Directory:');
    expect(systemPrompt).not.toContain('Git Root:');
    expect(systemPrompt).not.toContain('Shell defaults');
    expect(systemPrompt).not.toContain('Workspace discipline');
    expect(systemPrompt).not.toContain('live descendants');
    expect(systemPrompt).not.toContain('Text edits use host write roots');
    expect(systemPrompt).not.toContain('Shell runs on the host without a sandbox');

    // Ephemeral delivery via unified Run-start projection and clean canonical history (Phase 2 / FEATURE_347 E03).
    const messageText = (msg: KodaXMessage | undefined): string => {
      if (!msg) return '';
      if (typeof msg.content === 'string') return msg.content;
      return msg.content
        .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
    };
    expect(provider.observedEphemeralSuffixes).toEqual([undefined, undefined]);

    const wirePrefix = (msgs: readonly KodaXMessage[]) => msgs.map(({ role, content }) => ({ role, content }));
    const turn1Messages = provider.observedMessages[0]!;
    const turn2Messages = provider.observedMessages[1]!;
    const turn1OpeningIdx = turn1Messages.length - 1;
    expect(messageText(turn1Messages[turn1OpeningIdx])).toContain('<ephemeral-reference key="viewport">');
    expect(messageText(turn1Messages[turn1OpeningIdx])).toContain('Primary CTA: Upgrade Plan');

    expect(turn2Messages.length).toBeGreaterThan(turn1Messages.length);
    expect(wirePrefix(turn2Messages.slice(0, turn1OpeningIdx))).toEqual(wirePrefix(turn1Messages.slice(0, turn1OpeningIdx)));
    expect(messageText(turn2Messages[turn1OpeningIdx])).toBe('What does the top primary button on this page do?');
    expect(messageText(turn2Messages.at(-1))).toContain('<ephemeral-reference key="viewport">');
    expect(messageText(turn2Messages.at(-1))).toContain('Table rows: 3');
    expect(JSON.stringify(turn2Messages)).not.toContain('Upgrade Plan');

    const turn2BetweenJson = JSON.stringify(turn2Messages.slice(turn1Messages.length, -1));
    expect(turn2BetweenJson).not.toContain('No longer available');
    expect(turn2BetweenJson).not.toContain('Runtime state refresh:');
    expect(turn2BetweenJson).not.toContain('Table rows: 3');

    const history = await client.call('history.read', { sessionId: session.id });
    const historyJson = JSON.stringify(history);
    expect(historyJson).not.toContain('Upgrade Plan');
    expect(historyJson).not.toContain('Table rows: 3');

    const storedPolicy = await client.call('session.policy.get', { sessionId: session.id });
    expect(storedPolicy.policy?.prompt).toEqual({ kodaxGuidance: 'omit' });
  }, 60_000);

  it('rejects CR, LF, and closing bracket characters in RunPromptSpec ephemeral image names at protocol schema boundary', () => {
    for (const badName of ['shot\ninjected', 'shot\rinjected', 'shot]injected']) {
      const parsed = RunPromptSpec.safeParse({
        ephemeral: [{
          key: 'screen',
          images: [{ blobId: 'blob_1', name: badName }],
        }],
      });
      expect(parsed.success, `expected "${JSON.stringify(badName)}" to be rejected`).toBe(false);
    }
    const ok = RunPromptSpec.safeParse({
      ephemeral: [{
        key: 'screen',
        images: [{ blobId: 'blob_1', name: 'desktop-top.png' }],
      }],
    });
    expect(ok.success).toBe(true);
  });
});
