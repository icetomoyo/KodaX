import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
  type KodaXToolUseBlock,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

interface ObservedToolResult {
  readonly text: string;
  readonly isError: boolean;
}

function extractToolResults(messages: readonly KodaXMessage[]): Map<string, ObservedToolResult> {
  const results = new Map<string, ObservedToolResult>();
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const text = typeof block.content === 'string'
        ? block.content
        : block.content
          .filter((item): item is { type: 'text'; text: string } => item.type === 'text')
          .map((item) => item.text)
          .join('\n');
      results.set(block.tool_use_id, { text, isError: block.is_error === true });
    }
  }
  return results;
}

class ScriptedVisualSkillsProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedResults = new Map<string, ObservedToolResult>();
  readonly observedSystems: string[] = [];
  readonly observedUserTexts: string[] = [];
  lastTurnUserText = '';
  private scriptedCalls: KodaXToolUseBlock[] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_VISUAL_SKILLS_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  queueCalls(calls: readonly KodaXToolUseBlock[]): void {
    this.scriptedCalls = [...calls];
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [messages, tools, system] = args;
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }

    if (typeof system === 'string') {
      this.observedSystems.push(system);
    }
    const currentUserTexts: string[] = [];
    for (const message of messages) {
      if (message.role === 'user') {
        const parts: string[] = [];
        if (typeof message.content === 'string') {
          parts.push(message.content);
        } else if (Array.isArray(message.content)) {
          for (const block of message.content) {
            if (block.type === 'text') parts.push(block.text);
          }
        }
        const joined = parts.join('\n');
        if (joined) {
          this.observedUserTexts.push(joined);
          currentUserTexts.push(joined);
        }
      }
    }
    let lastEnvelopeIndex = -1;
    for (let index = currentUserTexts.length - 1; index >= 0; index -= 1) {
      if (currentUserTexts[index]?.includes('=== Managed Run Context ===')) {
        lastEnvelopeIndex = index;
        break;
      }
    }
    this.lastTurnUserText = lastEnvelopeIndex >= 0
      ? currentUserTexts.slice(lastEnvelopeIndex).join('\n')
      : (currentUserTexts.at(-1) ?? '');
    for (const [id, result] of extractToolResults(messages)) {
      this.observedResults.set(id, result);
    }

    const nextCall = this.scriptedCalls.shift();
    if (nextCall) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [nextCall],
      };
    }

    return {
      textBlocks: [{ type: 'text', text: 'done' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function setupHostWorkspace(providerName: string): Promise<{
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedVisualSkillsProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-visual-skills-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_VISUAL_SKILLS_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedVisualSkillsProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
    vi.unstubAllEnvs();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { home, workspace, provider };
}

describe('createKodaXHost visual dual-skill catalog and session.policy.skills (FEATURE_335 T06)', () => {
  it('exposes both built-in visual-review and visual-craft by default and loads their full bodies via skill tool', async () => {
    const providerName = 'visual-skills-default-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'visual-skills-default', version: '1.0.0' } });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    provider.queueCalls([
      { type: 'tool_use', id: 'load-review', name: 'skill', input: { skill: 'visual-review' } },
      { type: 'tool_use', id: 'load-craft', name: 'skill', input: { skill: 'visual-craft' } },
    ]);

    const submitted = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Load both built-in visual skills',
    });
    const completed = await client.call('run.wait', { runId: submitted.input.runId! });
    expect(completed.run.outcome?.status).toBe('completed');

    const context = [...provider.observedSystems, ...provider.observedUserTexts].join('\n');
    expect(context).toContain('- visual-review:');
    expect(context).toContain('- visual-craft:');

    const reviewBody = provider.observedResults.get('load-review')?.text ?? '';
    expect(reviewBody).toContain('Check 0');
    expect(reviewBody).toContain('0 error ≠ ship');
    expect(reviewBody).toContain('Do not invent pixels, constraints or aesthetic preferences');

    const craftBody = provider.observedResults.get('load-craft')?.text ?? '';
    expect(craftBody).toMatch(/defaults, not bans/i);
    expect(craftBody).toMatch(/Surface Ladder/i);
    expect(craftBody).toMatch(/de-anchoring/i);
  }, 60_000);

  it('independently disables visual-craft via session.policy.skills while keeping visual-review active, and vice versa', async () => {
    const providerName = 'visual-skills-policy-provider';
    const { home, workspace, provider } = await setupHostWorkspace(providerName);

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'visual-skills-policy', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // Strict-fidelity / automation session: allow visual-review only, omit visual-craft.
    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        skills: ['visual-review'],
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access', provider: providerName, model: providerName, toolMode: 'direct' },
    });

    provider.queueCalls([
      { type: 'tool_use', id: 'craft-denied', name: 'skill', input: { skill: 'visual-craft' } },
      { type: 'tool_use', id: 'review-allowed', name: 'skill', input: { skill: 'visual-review' } },
    ]);

    const run1Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Verify strict visual-review-only session policy',
    });
    const run1 = await client.call('run.wait', { runId: run1Input.input.runId! });
    expect(run1.run.outcome?.status).toBe('completed');

    const run1Context = [...provider.observedSystems, ...provider.observedUserTexts].join('\n');
    expect(run1Context).toContain('- visual-review:');
    expect(run1Context).not.toContain('- visual-craft:');

    const deniedCraft = provider.observedResults.get('craft-denied')?.text ?? '';
    expect(deniedCraft).toContain('[Tool Error] skill:');
    expect(deniedCraft).not.toMatch(/Surface Ladder/i);

    const allowedReview = provider.observedResults.get('review-allowed')?.text ?? '';
    expect(allowedReview).toContain('Check 0');
    expect(allowedReview).toContain('0 error ≠ ship');

    // Explicit /skill:visual-craft is also hard-denied by session.policy.skills.
    await expect(client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '/skill:visual-craft design a dashboard',
    })).rejects.toMatchObject({
      kodaxCode: 'forbidden',
      message: expect.stringContaining('visual-craft'),
    });

    // Flip policy to allow visual-craft only: visual-review disappears and is rejected, visual-craft loads cleanly.
    await client.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      policy: { skills: ['visual-craft'] },
    });

    provider.observedSystems.length = 0;
    provider.observedUserTexts.length = 0;
    provider.queueCalls([
      { type: 'tool_use', id: 'review-denied', name: 'skill', input: { skill: 'visual-review' } },
      { type: 'tool_use', id: 'craft-allowed', name: 'skill', input: { skill: 'visual-craft' } },
    ]);

    const run2Input = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'Verify visual-craft-only session policy',
    });
    const run2 = await client.call('run.wait', { runId: run2Input.input.runId! });
    expect(run2.run.outcome?.status).toBe('completed');

    const run2Context = [...provider.observedSystems, provider.lastTurnUserText].join('\n');
    expect(run2Context).toContain('- visual-craft:');
    expect(run2Context).not.toContain('- visual-review:');

    const deniedReview = provider.observedResults.get('review-denied')?.text ?? '';
    expect(deniedReview).toContain('[Tool Error] skill:');
    expect(deniedReview).not.toContain('Check 0');

    const allowedCraft = provider.observedResults.get('craft-allowed')?.text ?? '';
    expect(allowedCraft).toMatch(/defaults, not bans/i);
    expect(allowedCraft).toMatch(/Surface Ladder/i);
  }, 60_000);
});
