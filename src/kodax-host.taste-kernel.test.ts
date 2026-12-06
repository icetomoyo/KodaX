import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { countTokens } from '@kodax-ai/agent';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { staticText } from '../packages/coding/src/prompts/static-text.js';
import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

// Pre-T03 baseline (commit 01c3fdbbf) for worker.full.verification + '\n' + worker.full.delivery.
const BASELINE_TASTE_SECTIONS_CHARS = 1785;
const BASELINE_TASTE_SECTIONS_TOKENS = 447;

const L0_TASTE_SIGNALS = [
  'full primary sources over partial samples or synthesis',
  'shallow reads skew counts and conclusions',
  'simple, proportional solutions over patches or extras',
  'unrequested fields/abstractions drift from contracts',
  'Lead with conclusions and trade-offs, honoring requested scope/format/length',
  'preambles and filler bury decisions',
  'review the whole deliverable as a demanding user/maintainer',
  'trim excess so bloat stays out',
] as const;

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

class ScriptedTasteCaptureProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly observedSystems: string[] = [];

  constructor(providerName: string) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv: 'KODAX_TASTE_KERNEL_HOST_TEST_KEY',
      model: providerName,
      supportsThinking: false,
    };
  }

  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    const [, tools, system] = args;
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

    return {
      textBlocks: [{ type: 'text', text: 'ready' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function createHostFixture(providerName: string): Promise<{
  readonly home: string;
  readonly workspace: string;
  readonly provider: ScriptedTasteCaptureProvider;
}> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-taste-kernel-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  vi.stubEnv('KODAX_TASTE_KERNEL_HOST_TEST_KEY', 'offline-test');
  const provider = new ScriptedTasteCaptureProvider(providerName);
  const unregister = registerModelProvider(providerName, () => provider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregister();
  });
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  return { home, workspace, provider };
}

describe('createKodaXHost L0 universal taste kernel (FEATURE_335 T03)', () => {
  it('delivers all 4 L0 taste principles by default, omits them cleanly under kodaxGuidance: omit, and stays <= Turn-1 baseline budget', async () => {
    const providerName = 'taste-kernel-host-provider';
    const { home, workspace, provider } = await createHostFixture(providerName);

    const host = await createKodaXHost({
      home,
      defaultProvider: providerName,
    });
    cleanup.push(() => host.close());
    const client = await host.connect({ client: { name: 'taste-kernel-test', version: '1.0.0' } });
    cleanup.push(() => client.close());

    // 1. Default session (kodaxGuidance default / keep)
    const defaultSession = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: defaultSession.session.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        toolMode: 'script',
      },
    });

    const defaultSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: defaultSession.session.id,
      text: 'Summarize your readiness in one word.',
    });
    const defaultRun = await client.call('run.wait', { runId: defaultSubmit.input.runId! });
    expect(defaultRun.run.outcome?.status).toBe('completed');
    expect(provider.observedSystems).toHaveLength(1);
    const defaultSystem = provider.observedSystems[0]!;

    for (const signal of L0_TASTE_SIGNALS) {
      expect(defaultSystem, `default system should contain "${signal}"`).toContain(signal);
    }
    expect(defaultSystem).toContain('EXECUTION, RECOVERY AND DELIVERY');

    // 2. Omitted guidance session (kodaxGuidance: 'omit')
    const omitSession = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: {
        prompt: {
          kodaxGuidance: 'omit',
        },
      },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: omitSession.session.id,
      patch: {
        permissionMode: 'full-access',
        provider: providerName,
        model: providerName,
        toolMode: 'script',
      },
    });

    const omitSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: omitSession.session.id,
      text: 'Summarize your readiness in one word.',
    });
    const omitRun = await client.call('run.wait', { runId: omitSubmit.input.runId! });
    expect(omitRun.run.outcome?.status).toBe('completed');
    expect(provider.observedSystems).toHaveLength(2);
    const omitSystem = provider.observedSystems[1]!;

    for (const signal of L0_TASTE_SIGNALS) {
      expect(omitSystem, `kodaxGuidance: omit should exclude "${signal}"`).not.toContain(signal);
    }
    // Core delivery contract remains intact when guidance is omitted.
    expect(omitSystem).toContain('RECOVERY AND DELIVERY');
    expect(omitSystem).toContain('never pass missing/failed checks');
    expect(omitSystem).toContain('Actor lifecycle completion is not a quality verdict');
    expect(omitSystem.length).toBeLessThan(defaultSystem.length);

    // 3. Hard Turn-1 zero-delta budget gate (combined verification + delivery <= baseline).
    const verification = staticText('worker.full.verification');
    const delivery = staticText('worker.full.delivery');
    expect(defaultSystem).toContain(verification);
    expect(defaultSystem).toContain(delivery);
    const combined = `${verification}\n${delivery}`;
    expect(combined.length).toBeLessThanOrEqual(BASELINE_TASTE_SECTIONS_CHARS);
    expect(countTokens(combined)).toBeLessThanOrEqual(BASELINE_TASTE_SECTIONS_TOKENS);
  }, 60_000);
});
