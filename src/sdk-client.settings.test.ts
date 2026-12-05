import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  KodaXBaseProvider, clearRuntimeModelProviders, registerModelProvider,
  type KodaXProviderConfig, type KodaXStreamResult,
} from '@kodax-ai/llm';
import { awaitLatestCodingMemoryReviewDrain } from '@kodax-ai/coding';
import { createRequestId, type HostCallParams, type KodaXHostClient } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';

class SettingsTestProvider extends KodaXBaseProvider {
  readonly name = 'product-settings-test';
  readonly supportsThinking = false;
  protected readonly config: KodaXProviderConfig = {
    apiKeyEnv: 'KODAX_PRODUCT_SETTINGS_TEST_KEY', model: 'initial-model', supportsThinking: false,
  };
  constructor(private readonly models: (string | undefined)[]) { super(); }
  async stream(...args: Parameters<KodaXBaseProvider['stream']>): Promise<KodaXStreamResult> {
    this.models.push(args[4]?.modelOverride);
    return {
      textBlocks: [{ type: 'text', text: 'Settings applied.' }],
      thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
    };
  }
}

/** The models the provider was asked for while one input of the Session ran. */
async function modelsOfOneRun(client: KodaXHostClient<'local'>, sessionId: string, requested: (string | undefined)[]) {
  requested.length = 0;
  const { input } = await client.call('input.submit', { requestId: createRequestId(), sessionId, text: 'Reply briefly.' });
  if (!input.runId) throw new Error('Expected an immediate Run.');
  expect((await client.call('run.wait', { runId: input.runId })).run.outcome?.status).toBe('completed');
  await awaitLatestCodingMemoryReviewDrain(5_000);
  expect(requested.length).toBeGreaterThan(0);
  return new Set(requested);
}

it('applies Session settings to the next actual request without changing another Session or saved defaults', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'kodax-product-settings-')));
  const requestedModels: (string | undefined)[] = [];
  registerModelProvider('product-settings-test', () => new SettingsTestProvider(requestedModels));
  vi.stubEnv('KODAX_PRODUCT_SETTINGS_TEST_KEY', 'test-only');
  const host = await createKodaXHost({ home: path.join(root, 'home') });
  try {
    const client = await host.connect({ client: { name: 'settings-test', version: '1.0.0' } });
    const update = (sessionId: string, patch: HostCallParams<'session.settings.update'>['patch'], ifRevision?: string) =>
      client.call('session.settings.update', {
        requestId: createRequestId(), sessionId, patch, ...(ifRevision !== undefined ? { ifRevision } : {}),
      });
    const settingsOf = async (sessionId: string) => (await client.call('session.settings.get', { sessionId })).settings;
    const { session: first } = await client.call('session.create', { requestId: createRequestId(), title: 'First', projectRoot: root });
    const { session: second } = await client.call('session.create', { requestId: createRequestId(), title: 'Second', projectRoot: root });
    const initial = {
      provider: 'product-settings-test', model: 'initial-model',
      permissionMode: 'full-access' as const,
    };
    await update(first.id, initial);
    await update(second.id, initial);
    // Work mode uses the same Session owner, including clearing an override.
    for (const workMode of ['agent', 'coding'] as const) {
      await update(first.id, { workMode });
      expect((await settingsOf(first.id)).workMode).toBe(workMode);
    }
    // FEATURE_330 C5: the retired script mode names no work surface, and the tool mode is its own selection.
    await expect(update(first.id, { workMode: 'script' } as never)).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
    await update(first.id, { toolMode: 'code_mode' });
    expect(await settingsOf(first.id)).toMatchObject({ workMode: 'coding', toolMode: 'code_mode' });
    await update(first.id, { toolMode: null });
    expect(await settingsOf(first.id)).not.toHaveProperty('toolMode');
    await update(first.id, { workMode: null });
    expect(await settingsOf(first.id)).not.toHaveProperty('workMode');
    const savedDefaults = await client.call('config.get', {});
    await Promise.all([
      update(first.id, { model: 'next-model' }),
      update(first.id, { effort: 'low' }),
    ]);
    expect(await settingsOf(first.id)).toMatchObject({ model: 'next-model', effort: 'low' });
    const snapshot = await client.call('session.settings.get', { sessionId: first.id });
    const updated = await update(first.id, { effort: 'high' }, snapshot.revision);
    expect(updated).toMatchObject({ settings: { model: 'next-model', effort: 'high' } });
    expect(updated.revision).not.toBe(snapshot.revision);
    await expect(update(first.id, { model: 'stale-model' }, snapshot.revision)).rejects.toMatchObject({ kodaxCode: 'conflict' });
    expect(await settingsOf(first.id)).toMatchObject({ model: 'next-model' });
    expect(await settingsOf(second.id)).toMatchObject({ model: 'initial-model' });

    expect(await modelsOfOneRun(client, first.id, requestedModels)).toEqual(new Set(['next-model']));
    expect(await modelsOfOneRun(client, second.id, requestedModels)).toEqual(new Set(['initial-model']));
    // Session settings never reach the saved defaults.
    expect(await client.call('config.get', {})).toEqual(savedDefaults);

    await client.call('config.update', { requestId: createRequestId(), patch: { ...initial, model: 'saved-model' } });
    expect((await client.call('config.get', {})).config).toMatchObject({ model: 'saved-model' });
    const { session: third } = await client.call('session.create', { requestId: createRequestId(), title: 'Uses defaults', projectRoot: root });
    expect(await modelsOfOneRun(client, third.id, requestedModels)).toEqual(new Set(['saved-model']));
    expect(await settingsOf(first.id)).toMatchObject({ model: 'next-model' });
  } finally {
    await host.close();
    await awaitLatestCodingMemoryReviewDrain(5_000);
    clearRuntimeModelProviders();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
