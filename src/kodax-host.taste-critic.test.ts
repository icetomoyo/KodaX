import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import {
  clearRuntimeModelProviders,
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXProviderStreamOptions,
  type KodaXStreamResult,
  type KodaXToolDefinition,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

const PARENT_PRIVATE_SENTINEL = 'PARENT_PRIVATE_CONVERSATION_SENTINEL_9417';
const CRITIC_OBJECTIVE_MARKER = 'CRITIC_FRESH_CONTEXT_REVIEW_BRIEF_335';

const L2_CRITIC_GUIDANCE_SIGNALS = [
  'fresh-context child (read_only:true, model_hint:"deep")',
  'with only brief + final artifact/diff/evidence',
  '1-3 high-leverage cuts/fixes',
  'trivial tasks solo',
] as const;

interface ObservedCall {
  readonly provider: string;
  readonly modelOverride: string | undefined;
  readonly system: string;
  readonly messages: readonly KodaXMessage[];
  readonly toolNames: readonly string[];
}

type ProviderRole = 'parent' | 'critic' | 'unused';

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  await awaitLatestCodingMemoryReviewDrain(5_000);
  clearRuntimeModelProviders();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  delete process.env.KODAX_DEEP_PROVIDER;
  delete process.env.KODAX_DEEP_MODEL;
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

function isChildReviewRequest(messages: readonly KodaXMessage[]): boolean {
  const firstTurn = JSON.stringify(messages[0] ?? '');
  return firstTurn.includes(CRITIC_OBJECTIVE_MARKER) && !JSON.stringify(messages).includes(PARENT_PRIVATE_SENTINEL);
}

class ScriptedCriticHostProvider extends KodaXBaseProvider {
  readonly name: string;
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig;
  readonly calls: ObservedCall[] = [];
  private parentTurn = 0;

  constructor(
    providerName: string,
    defaultModel: string,
    apiKeyEnv: string,
    private readonly role: ProviderRole,
    private readonly mode: 'spawn-critic' | 'capture-only' = 'spawn-critic',
  ) {
    super();
    this.name = providerName;
    this.config = {
      apiKeyEnv,
      model: defaultModel,
      supportsThinking: false,
      contextWindow: 64_000,
      maxOutputTokens: 2_048,
    };
  }

  async stream(
    messages: KodaXMessage[],
    tools: KodaXToolDefinition[],
    system: string,
    _reasoning?: Parameters<KodaXBaseProvider['stream']>[3],
    streamOptions?: KodaXProviderStreamOptions,
  ): Promise<KodaXStreamResult> {
    if (tools.some((tool) => tool.name === 'commit_episode_learning_review')) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'memory-review',
          name: 'commit_episode_learning_review',
          input: { memoryPlan: { actions: [], warnings: [] } },
        }],
      };
    }

    this.calls.push({
      provider: this.name,
      modelOverride: streamOptions?.modelOverride,
      system,
      messages: structuredClone(messages),
      toolNames: tools.map((tool) => tool.name),
    });

    if (this.role === 'unused') {
      throw new Error(`Ambient unconfigured provider "${this.name}" must never be called.`);
    }

    if (this.mode === 'capture-only') {
      return {
        textBlocks: [{ type: 'text', text: 'ready' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }

    if (this.role === 'critic' || isChildReviewRequest(messages)) {
      return {
        textBlocks: [{ type: 'text', text: '1. Cut redundant helper wrapper in deliverable.md.' }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }

    this.parentTurn += 1;
    if (this.parentTurn === 1) {
      return {
        textBlocks: [],
        thinkingBlocks: [],
        stopReason: 'tool_use',
        toolBlocks: [{
          type: 'tool_use',
          id: 'spawn-critic-1',
          name: 'spawn_agent',
          input: {
            task_name: 'taste-critic',
            objective: `${CRITIC_OBJECTIVE_MARKER}: Inspect deliverable.md against the brief and list 1-3 high-leverage cuts or fixes.`,
            read_only: true,
            model_hint: 'deep',
            evidence_refs: ['deliverable.md'],
          },
        }],
      };
    }

    if (this.parentTurn === 2) {
      const mailboxAlreadyArrived = JSON.stringify(messages).includes('<agent-completed');
      if (!mailboxAlreadyArrived) {
        return {
          textBlocks: [],
          thinkingBlocks: [],
          stopReason: 'tool_use',
          toolBlocks: [{
            type: 'tool_use',
            id: 'wait-critic-1',
            name: 'wait_agent',
            input: { timeout_ms: 15_000 },
          }],
        };
      }
    }

    return {
      textBlocks: [{ type: 'text', text: 'Applied critic feedback and finalized deliverable.' }],
      thinkingBlocks: [],
      toolBlocks: [],
      stopReason: 'end_turn',
    };
  }
}

async function createHostFixture(input: {
  readonly parentProviderName: string;
  readonly parentModel: string;
  readonly deepProviderName?: string;
  readonly deepDefaultModel?: string;
  readonly ambientProviderName?: string;
  readonly mode?: 'spawn-critic' | 'capture-only';
  readonly kodaxGuidance?: 'keep' | 'omit';
  readonly configPatch?: {
    readonly deepProvider?: string | null;
    readonly deepModel?: string | null;
  };
}) {
  delete process.env.KODAX_DEEP_PROVIDER;
  delete process.env.KODAX_DEEP_MODEL;

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'kodax-host-taste-critic-')));
  cleanup.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

  vi.stubEnv('KODAX_TASTE_CRITIC_PARENT_KEY', 'offline-parent-key');
  const parentProvider = new ScriptedCriticHostProvider(
    input.parentProviderName,
    input.parentModel,
    'KODAX_TASTE_CRITIC_PARENT_KEY',
    'parent',
    input.mode ?? 'spawn-critic',
  );
  const unregisterParent = registerModelProvider(input.parentProviderName, () => parentProvider);
  cleanup.push(async () => {
    await awaitLatestCodingMemoryReviewDrain(5_000);
    unregisterParent();
  });

  let deepProvider: ScriptedCriticHostProvider | undefined;
  if (input.deepProviderName) {
    vi.stubEnv('KODAX_TASTE_CRITIC_DEEP_KEY', 'offline-deep-key');
    deepProvider = new ScriptedCriticHostProvider(
      input.deepProviderName,
      input.deepDefaultModel ?? 'deep-default-model',
      'KODAX_TASTE_CRITIC_DEEP_KEY',
      'critic',
      input.mode ?? 'spawn-critic',
    );
    const unregisterDeep = registerModelProvider(input.deepProviderName, () => deepProvider!);
    cleanup.push(async () => {
      await awaitLatestCodingMemoryReviewDrain(5_000);
      unregisterDeep();
    });
  }

  let ambientProvider: ScriptedCriticHostProvider | undefined;
  if (input.ambientProviderName) {
    vi.stubEnv('KODAX_TASTE_CRITIC_AMBIENT_KEY', 'offline-ambient-key');
    ambientProvider = new ScriptedCriticHostProvider(
      input.ambientProviderName,
      'ambient-default-model',
      'KODAX_TASTE_CRITIC_AMBIENT_KEY',
      'unused',
    );
    const unregisterAmbient = registerModelProvider(input.ambientProviderName, () => ambientProvider!);
    cleanup.push(async () => {
      await awaitLatestCodingMemoryReviewDrain(5_000);
      unregisterAmbient();
    });
  }

  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(path.join(workspace, 'deliverable.md'), '# Deliverable\nInitial draft.\n', 'utf8');

  const host = await createKodaXHost({
    home,
    defaultProvider: input.parentProviderName,
    defaultModel: input.parentModel,
  });
  cleanup.push(() => host.close());

  const client = await host.connect({ client: { name: 'taste-critic-test', version: '1.0.0' } });
  cleanup.push(() => client.close());

  if (input.configPatch) {
    await client.call('config.update', {
      requestId: createRequestId(),
      patch: input.configPatch,
    });
  }

  const { session } = await client.call('session.create', {
    requestId: createRequestId(),
    projectRoot: workspace,
    ...(input.kodaxGuidance ? { policy: { prompt: { kodaxGuidance: input.kodaxGuidance } } } : {}),
  });
  await client.call('session.settings.update', {
    requestId: createRequestId(),
    sessionId: session.id,
    patch: {
      permissionMode: 'full-access',
      provider: input.parentProviderName,
      model: input.parentModel,
      toolMode: 'script',
    },
  });

  return { workspace, client, sessionId: session.id, parentProvider, deepProvider, ambientProvider };
}

function assertFreshReadOnlyDirectChild(childCall: ObservedCall): void {
  // Fresh context: must NOT inherit parent's private conversation turns.
  const serializedMessages = JSON.stringify(childCall.messages);
  expect(serializedMessages).toContain(CRITIC_OBJECTIVE_MARKER);
  expect(serializedMessages).not.toContain(PARENT_PRIVATE_SENTINEL);
  expect(childCall.messages).toHaveLength(1);

  // ADR-101: child agents stay in direct tool mode (no script_exec schema burden).
  expect(childCall.toolNames).not.toContain('script_exec');
  expect(childCall.toolNames).toContain('read');

  // Read-only enforcement: no file-mutation tools exposed to the critic child.
  for (const forbidden of ['write', 'edit', 'multi_edit', 'insert_after_anchor', 'undo']) {
    expect(childCall.toolNames).not.toContain(forbidden);
  }
}

describe('createKodaXHost L2 single-turn read-only fresh-context deep review (FEATURE_335 T07)', () => {
  it('unconfigured deep tier: routes critic child to parent provider/model, never touches ambient providers, uses fresh context + direct + read-only tools', async () => {
    const { client, sessionId, parentProvider, ambientProvider } = await createHostFixture({
      parentProviderName: 'taste-critic-parent-solo',
      parentModel: 'parent-primary-v1',
      ambientProviderName: 'taste-critic-ambient-unused',
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: `Context note: ${PARENT_PRIVATE_SENTINEL}. Run a final independent critique of deliverable.md.`,
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 25_000 });
    expect(run.outcome?.status).toBe('completed');

    // Never touches any ambient unconfigured provider.
    expect(ambientProvider!.calls).toHaveLength(0);

    const parentCalls = parentProvider.calls.filter((call) => !isChildReviewRequest(call.messages));
    const childCalls = parentProvider.calls.filter((call) => isChildReviewRequest(call.messages));

    expect(parentCalls.length).toBeGreaterThanOrEqual(2);
    expect(childCalls).toHaveLength(1);

    // Parent uses script mode.
    expect(parentCalls[0]!.toolNames).toContain('script_exec');
    expect(parentCalls[0]!.modelOverride).toBe('parent-primary-v1');

    // Unconfigured deep tier inherits parent provider + parent model cleanly.
    const childCall = childCalls[0]!;
    expect(childCall.provider).toBe('taste-critic-parent-solo');
    expect(childCall.modelOverride).toBe('parent-primary-v1');
    assertFreshReadOnlyDirectChild(childCall);
  }, 60_000);

  it('configured deep tier (provider + model): routes critic child to configured deep (provider, model) while parent stays on parent route', async () => {
    const { client, sessionId, parentProvider, deepProvider } = await createHostFixture({
      parentProviderName: 'taste-critic-parent-pair',
      parentModel: 'parent-primary-v1',
      deepProviderName: 'taste-critic-deep-pair',
      deepDefaultModel: 'deep-provider-default',
      configPatch: {
        deepProvider: 'taste-critic-deep-pair',
        deepModel: 'deep-critic-model-v2',
      },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: `Context note: ${PARENT_PRIVATE_SENTINEL}. Run a final independent critique of deliverable.md.`,
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 25_000 });
    expect(run.outcome?.status).toBe('completed');

    // Parent stayed strictly on parent provider/model and never ran the child.
    expect(parentProvider.calls.every((call) => !isChildReviewRequest(call.messages))).toBe(true);
    expect(parentProvider.calls[0]!.toolNames).toContain('script_exec');
    for (const call of parentProvider.calls) {
      expect(call.modelOverride).toBe('parent-primary-v1');
    }

    // Critic child routed cleanly to configured deep provider + configured deep model
    // via run-scoped modelTiers (no process.env mutation).
    expect(process.env.KODAX_DEEP_PROVIDER).toBeUndefined();
    expect(process.env.KODAX_DEEP_MODEL).toBeUndefined();
    expect(deepProvider!.calls).toHaveLength(1);
    const childCall = deepProvider!.calls[0]!;
    expect(childCall.provider).toBe('taste-critic-deep-pair');
    expect(childCall.modelOverride).toBe('deep-critic-model-v2');
    assertFreshReadOnlyDirectChild(childCall);
  }, 60_000);

  it('configured provider-only deep tier (no deepModel): routes critic child to deep provider with model === undefined (no cross-provider parent model leak)', async () => {
    const { client, sessionId, parentProvider, deepProvider } = await createHostFixture({
      parentProviderName: 'taste-critic-parent-provider-only',
      parentModel: 'parent-primary-v1',
      deepProviderName: 'taste-critic-deep-provider-only',
      deepDefaultModel: 'deep-provider-default',
      configPatch: {
        deepProvider: 'taste-critic-deep-provider-only',
      },
    });

    const { input } = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: `Context note: ${PARENT_PRIVATE_SENTINEL}. Run a final independent critique of deliverable.md.`,
    });
    const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 25_000 });
    expect(run.outcome?.status).toBe('completed');

    // Parent stayed on parent provider/model.
    expect(parentProvider.calls.every((call) => !isChildReviewRequest(call.messages))).toBe(true);
    for (const call of parentProvider.calls) {
      expect(call.modelOverride).toBe('parent-primary-v1');
    }

    // Critic child routed to deep provider with NO leaked parent model!
    expect(process.env.KODAX_DEEP_PROVIDER).toBeUndefined();
    expect(process.env.KODAX_DEEP_MODEL).toBeUndefined();
    expect(deepProvider!.calls).toHaveLength(1);
    const childCall = deepProvider!.calls[0]!;
    expect(childCall.provider).toBe('taste-critic-deep-provider-only');
    expect(childCall.modelOverride).toBeUndefined();
    assertFreshReadOnlyDirectChild(childCall);
  }, 60_000);

  it('includes L2 fresh-context deep review guidance by default and omits it cleanly under kodaxGuidance: omit', async () => {
    const { workspace, client, sessionId, parentProvider } = await createHostFixture({
      parentProviderName: 'taste-critic-guidance-check',
      parentModel: 'parent-primary-v1',
      mode: 'capture-only',
    });
    const defaultSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId,
      text: 'Acknowledge readiness.',
    });
    const defaultRun = await client.call('run.wait', {
      runId: defaultSubmit.input.runId!,
      timeoutMs: 20_000,
    });
    expect(defaultRun.run.outcome?.status).toBe('completed');
    expect(parentProvider.calls).toHaveLength(1);
    const defaultSystem = parentProvider.calls[0]!.system;
    for (const signal of L2_CRITIC_GUIDANCE_SIGNALS) {
      expect(defaultSystem, `default system should contain "${signal}"`).toContain(signal);
    }

    const { session: omitSession } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
      policy: { prompt: { kodaxGuidance: 'omit' } },
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: omitSession.id,
      patch: {
        permissionMode: 'full-access',
        provider: 'taste-critic-guidance-check',
        model: 'parent-primary-v1',
        toolMode: 'script',
      },
    });
    const omitSubmit = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: omitSession.id,
      text: 'Acknowledge readiness.',
    });
    const omitRun = await client.call('run.wait', {
      runId: omitSubmit.input.runId!,
      timeoutMs: 20_000,
    });
    expect(omitRun.run.outcome?.status).toBe('completed');
    expect(parentProvider.calls).toHaveLength(2);
    const omitSystem = parentProvider.calls[1]!.system;
    for (const signal of L2_CRITIC_GUIDANCE_SIGNALS) {
      expect(omitSystem, `kodaxGuidance: omit should exclude "${signal}"`).not.toContain(signal);
    }
  }, 60_000);
});
