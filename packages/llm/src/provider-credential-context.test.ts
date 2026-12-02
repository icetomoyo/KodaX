import { describe, expect, it } from 'vitest';
import { types } from 'node:util';

import {
  createProviderCredentialLeaseScope,
  deriveCurrentProviderCredentialLeaseScope,
  getScopedProviderCredential,
  hasScopedProviderCredentialAuthority,
  redactScopedProviderCredential,
  redactScopedProviderCredentialContent,
  resolveProviderCredential,
  runWithProviderCredentialLeaseScope,
  runWithProviderCredential,
  runWithoutProviderCredentialScope,
  withProviderRequestCredential,
} from './provider-credential-context.js';
import {
  getProvider,
  isProviderConfigured,
  resetBuiltinProviderCache,
} from './providers/registry.js';
import { KodaXRateLimitError } from './errors.js';

describe('provider credential context', () => {
  it('redacts display content without rewriting schema keys or named identities', () => {
    const original = { id: 'item-a1', type: 'assistant', text: 'a1 b',
      tool: { callId: 'call-a1', inputText: '{"path":"a1"}' }, inputIds: ['input-a1'], items: [{ label: 'a1' }] };
    expect(runWithProviderCredential('openai', 'a1', () =>
      redactScopedProviderCredentialContent(original, new Set(['id', 'callId', 'inputIds'])))).toEqual({
      id: 'item-a1', type: 'assistant', text: '[REDACTED_CREDENTIAL] b',
      tool: { callId: 'call-a1', inputText: '{"path":"[REDACTED_CREDENTIAL]"}' }, inputIds: ['input-a1'],
      items: [{ label: '[REDACTED_CREDENTIAL]' }] });
    expect(redactScopedProviderCredentialContent(original, new Set())).toBe(original);
  });

  it('unwraps trusted grants at the legacy exact-scope adapter boundary', async () => {
    const credential = 'kodax-provider-grant-v1:' + Buffer.from(JSON.stringify({ provider: 'openai', credential: 'inner-fixture', identity: 'a'.repeat(64) })).toString('base64url');
    await runWithProviderCredential('openai', credential, async () => {
      expect(getScopedProviderCredential('openai')).toBe('inner-fixture');
      await withProviderRequestCredential('openai', 'primary', undefined, () => expect(getScopedProviderCredential('openai')).toBe('inner-fixture'));
    });
  });
  it('preserves cancellation while rejected-credential recovery is pending', async () => {
    const abort = new AbortController();
    const scope = createProviderCredentialLeaseScope({ allowedProviders: ['openai'],
      acquire: async () => 'kodax-provider-grant-v1:' + Buffer.from(JSON.stringify({ provider: 'openai', credential: 'fixture-token', recoverable: true })).toString('base64url'),
      recoverRejectedCredential: async () => { abort.abort(); throw new Error('private-backend-failure'); } });
    try {
      await expect(runWithProviderCredentialLeaseScope(scope, () => withProviderRequestCredential('openai', 'primary', abort.signal,
        () => { throw Object.assign(new Error('credential rejected'), { status: 401 }); }))).rejects.toMatchObject({ name: 'AbortError' });
    } finally { scope.close(); }
  });
  it('unwraps a negotiated trusted grant and recovers a rejected generation without replaying the operation', async () => {
    let identity = 'a'.repeat(64);
    let token = 'old-inference-token';
    let requests = 0;
    const recoveries: string[] = [];
    const replayScopes: (string | undefined)[] = [];
    const access = { allowedProviders: ['openai'],
      acquire: async () => 'kodax-provider-grant-v1:' + Buffer.from(JSON.stringify({ provider: 'openai', credential: token, identity, recoverable: true })).toString('base64url'),
      recoverRejectedCredential: async (_provider: string, fingerprint: string) => { recoveries.push(fingerprint); token = 'new-inference-token'; } };
    const scope = createProviderCredentialLeaseScope(access);
    try {
      await runWithProviderCredentialLeaseScope(scope, async () => {
        await expect(withProviderRequestCredential('openai', 'primary', undefined, () => {
          requests++;
          expect(getScopedProviderCredential('openai')).toBe('old-inference-token');
          replayScopes.push(getProvider('openai').getReasoningLearningScope());
          throw Object.assign(new Error('rejected old-inference-token'), { status: 401 });
        })).rejects.toThrow('rejected [REDACTED_CREDENTIAL]');
        expect(requests).toBe(1);
        expect(recoveries).toHaveLength(1);
        expect(recoveries[0]).toMatch(/^[a-f0-9]{64}$/);
        await withProviderRequestCredential('openai', 'primary', undefined, () => {
          requests++;
          expect(getScopedProviderCredential('openai')).toBe('new-inference-token');
          replayScopes.push(getProvider('openai').getReasoningLearningScope());
        });
        expect(requests).toBe(2);
        expect(replayScopes[0]).toBeDefined();
        expect(replayScopes[1]).toBe(replayScopes[0]);
        identity = 'b'.repeat(64);
        await withProviderRequestCredential('openai', 'primary', undefined, () => {
          expect(getProvider('openai').getReasoningLearningScope()).not.toBe(replayScopes[0]);
        });
      });
    } finally { scope.close(); }
  });
  it.each(['TimeoutError', 'AbortError'])('preserves native %s semantics during redaction', (name) => {
    const secret = 'fake-domexception-secret';
    const original = new DOMException(`request failed with ${secret}`, name);
    const redacted = runWithProviderCredential('openai', secret, () =>
      redactScopedProviderCredential(original));

    expect(redacted).not.toBe(original);
    expect(redacted).toBeInstanceOf(DOMException);
    expect(redacted.name).toBe(name);
    expect(redacted.message).toBe('request failed with [REDACTED_CREDENTIAL]');
    expect(redacted.code).toBe(original.code);
    expect(String(redacted)).toBe(`${name}: request failed with [REDACTED_CREDENTIAL]`);
    expect(redacted.stack).toBe(original.stack?.replaceAll(secret, '[REDACTED_CREDENTIAL]'));
    expect(original.message).toContain(secret);
  });

  it('preserves native Error identity and lazy stack diagnostics', () => {
    const original = new TypeError('failed with fake-stack-secret');
    const redacted = runWithProviderCredential('openai', 'fake-stack-secret', () =>
      redactScopedProviderCredential(original));

    expect(types.isNativeError(redacted)).toBe(true);
    expect(redacted).toBeInstanceOf(TypeError);
    expect(redacted.stack).toBe(original.stack?.replaceAll('fake-stack-secret', '[REDACTED_CREDENTIAL]'));
    expect(redacted.stack).toContain('provider-credential-context.test.ts');
  });

  it('does not execute custom diagnostic getters while cloning errors', () => {
    const original = new Error('failed with fake-getter-secret');
    Object.defineProperty(original, 'stack', {
      get() { throw new Error('custom stack getter must not run'); },
    });
    const redacted = runWithProviderCredential('openai', 'fake-getter-secret', () =>
      redactScopedProviderCredential(original));
    expect(redacted.message).toBe('failed with [REDACTED_CREDENTIAL]');
    expect(redacted.stack).toBeUndefined();
  });

  it('redacts repeated native causes, aggregate errors and cycles through a derived request lease', async () => {
    const secret = 'fake-nested-secret';
    const timeout = new DOMException(`deadline exceeded ${secret}`, 'TimeoutError');
    const abort = new DOMException(`cancelled ${secret}`, 'AbortError');
    const original = new AggregateError([timeout, abort], `failed ${secret}`, { cause: timeout });
    Object.defineProperty(timeout, 'cause', { value: abort, configurable: true });
    Object.defineProperty(abort, 'cause', { value: original, configurable: true });
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      acquire: async () => secret,
    });

    try {
      const failure = await runWithProviderCredentialLeaseScope(scope, async () => {
        const child = deriveCurrentProviderCredentialLeaseScope(['openai'])!;
        try {
          return await runWithProviderCredentialLeaseScope(child, () => withProviderRequestCredential(
            'openai', 'primary', undefined,
            () => { throw redactScopedProviderCredential(original); },
          ));
        } finally {
          child.close();
        }
      }).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(AggregateError);
      if (!(failure instanceof AggregateError)) throw new Error('Expected AggregateError');
      expect(types.isNativeError(failure)).toBe(true);
      const causes = failure.errors as DOMException[];
      expect(failure.cause).toBe(causes[0]);
      expect(causes.map((error) => [error.name, error.message, error.code])).toEqual([
        ['TimeoutError', 'deadline exceeded [REDACTED_CREDENTIAL]', 23],
        ['AbortError', 'cancelled [REDACTED_CREDENTIAL]', 20],
      ]);
      expect(Reflect.get(causes[0]!, 'cause')).toBe(causes[1]);
      expect(Reflect.get(causes[1]!, 'cause')).toBe(failure);
      expect(Object.getOwnPropertyDescriptor(failure, 'cause')?.enumerable).toBe(false);
      expect(failure.stack).not.toContain(secret);
      expect(causes[0]?.stack).not.toContain(secret);
      expect(timeout.message).toContain(secret);
    } finally {
      scope.close();
    }
  });

  it('isolates concurrent run credentials and clears them outside the scope', async () => {
    const [first, second] = await Promise.all([
      runWithProviderCredential('openai', 'first-secret', async () => {
        await Promise.resolve();
        return getScopedProviderCredential('openai');
      }),
      runWithProviderCredential('openai', 'second-secret', async () => {
        await Promise.resolve();
        return getScopedProviderCredential('openai');
      }),
    ]);

    expect(first).toBe('first-secret');
    expect(second).toBe('second-secret');
    expect(getScopedProviderCredential('openai')).toBeUndefined();
  });

  it('never falls back to an ambient credential inside a mismatched run scope', () => {
    expect(resolveProviderCredential('openai', 'ambient-secret')).toBe('ambient-secret');

    const resolved = runWithProviderCredential('anthropic', 'leased-secret', () => ({
      matching: resolveProviderCredential('anthropic', 'ambient-secret'),
      mismatched: resolveProviderCredential('openai', 'ambient-secret'),
    }));

    expect(resolved).toEqual({ matching: 'leased-secret', mismatched: undefined });
  });

  it('satisfies provider configuration checks only inside the matching run scope', () => {
    const previous = process.env.KODAX_OPENAI_API_KEY;
    delete process.env.KODAX_OPENAI_API_KEY;
    resetBuiltinProviderCache();
    try {
      expect(isProviderConfigured('openai')).toBe(false);
      expect(getProvider('openai').isConfigured()).toBe(false);

      runWithProviderCredential('openai', 'leased-secret', () => {
        expect(isProviderConfigured('openai')).toBe(true);
        expect(getProvider('openai').isConfigured()).toBe(true);
      });

      expect(isProviderConfigured('openai')).toBe(false);
      expect(getProvider('openai').isConfigured()).toBe(false);
    } finally {
      if (previous === undefined) {
        delete process.env.KODAX_OPENAI_API_KEY;
      } else {
        process.env.KODAX_OPENAI_API_KEY = previous;
      }
      resetBuiltinProviderCache();
    }
  });

  it('redacts nested, cyclic, error, key, and non-plain diagnostic values', () => {
    const credential = 'leased-secret';
    const detail: Record<string, unknown> = {
      [`token-${credential}`]: [credential, new Error(`failed with ${credential}`)],
      url: new URL(`https://example.test/?token=${credential}`),
    };
    detail.self = detail;

    const redacted = runWithProviderCredential('openai', credential, () =>
      redactScopedProviderCredential(detail));

    expect(redacted).not.toBe(detail);
    expect(redacted.self).toBe(redacted);
    const { self: _self, ...serializable } = redacted;
    expect(JSON.stringify(serializable)).not.toContain(credential);
    expect(Object.keys(redacted)).toContain('token-[REDACTED_CREDENTIAL]');
    const entries = redacted['token-[REDACTED_CREDENTIAL]'];
    expect(entries).toBeInstanceOf(Array);
    const error = (entries as unknown[])[1];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('failed with [REDACTED_CREDENTIAL]');
    expect(redacted.url).toEqual({});
    expect(redactScopedProviderCredential(detail)).toBe(detail);
  });

  it('rejects empty credential scopes', () => {
    expect(() => runWithProviderCredential('', 'secret', () => undefined)).toThrow(
      'requires non-empty values',
    );
    expect(() => runWithProviderCredential('openai', '', () => undefined)).toThrow(
      'requires non-empty values',
    );
  });

  it('resolves allowed providers lazily and never falls back to ambient credentials', async () => {
    const acquisitions: string[] = [];
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai', 'anthropic'],
      async acquire(provider) {
        acquisitions.push(provider);
        return `${provider}-leased-secret`;
      },
    });

    await runWithProviderCredentialLeaseScope(scope, async () => {
      expect(hasScopedProviderCredentialAuthority('openai')).toBe(true);
      expect(hasScopedProviderCredentialAuthority('deepseek')).toBe(false);
      expect(resolveProviderCredential('openai', 'ambient-secret')).toBeUndefined();

      await expect(withProviderRequestCredential(
        'openai',
        'primary',
        undefined,
        async () => getScopedProviderCredential('openai'),
      )).resolves.toBe('openai-leased-secret');
      await expect(withProviderRequestCredential(
        'anthropic',
        'fallback',
        undefined,
        async () => getScopedProviderCredential('anthropic'),
      )).resolves.toBe('anthropic-leased-secret');
      await expect(withProviderRequestCredential(
        'deepseek',
        'fallback',
        undefined,
        async () => 'must-not-run',
      )).rejects.toThrow('does not allow provider deepseek');
    });

    expect(acquisitions).toEqual(['openai', 'anthropic']);
  });

  it('invalidates inherited async resources when a lease scope closes', async () => {
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      async acquire() {
        return 'leased-secret';
      },
    });
    let resolveDelayed: (() => void) | undefined;
    const delayed = new Promise<void>((resolve) => {
      resolveDelayed = resolve;
    });
    const inherited = runWithProviderCredentialLeaseScope(scope, async () => {
      await delayed;
      return withProviderRequestCredential(
        'openai',
        'primary',
        undefined,
        async () => getScopedProviderCredential('openai'),
      );
    });

    scope.close('operation completed');
    resolveDelayed?.();

    await expect(inherited).rejects.toThrow('is no longer active');
  });

  it('preserves provider error taxonomy while redacting brokered credentials', async () => {
    const secret = 'brokered-provider-secret';
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      async acquire() {
        return secret;
      },
    });

    const failure = await runWithProviderCredentialLeaseScope(scope, () =>
      withProviderRequestCredential(
        'openai',
        'primary',
        undefined,
        async () => {
          throw Object.assign(new Error(`request failed with ${secret}`), {
            code: 'ETIMEDOUT',
            status: 504,
            metadata: { detail: `upstream echoed ${secret}` },
          });
        },
      ).catch((error: unknown) => error));

    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({
      code: 'ETIMEDOUT',
      status: 504,
      metadata: { detail: 'upstream echoed [REDACTED_CREDENTIAL]' },
    });
    expect(String((failure as Error).message)).not.toContain(secret);
  });

  it('preserves typed Provider errors and non-enumerable causes while redacting', async () => {
    const secret = 'typed-provider-secret';
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai'],
      async acquire() {
        return secret;
      },
    });
    const original = new KodaXRateLimitError(
      `rate limited with ${secret}`,
      250,
      { upstreamCode: `echo-${secret}` },
    );
    Object.defineProperty(original, 'cause', {
      configurable: true,
      value: new Error(`nested ${secret}`),
    });

    const failure = await runWithProviderCredentialLeaseScope(scope, () =>
      withProviderRequestCredential(
        'openai',
        'primary',
        undefined,
        async () => { throw original; },
      ).catch((error: unknown) => error));

    expect(failure).toBeInstanceOf(KodaXRateLimitError);
    expect(failure).not.toBe(original);
    expect(failure).toMatchObject({
      code: 'RATE_LIMIT_ERROR',
      retryAfter: 250,
      metadata: { upstreamCode: 'echo-[REDACTED_CREDENTIAL]' },
    });
    expect((failure as Error & { cause?: Error }).cause).toBeInstanceOf(Error);
    expect((failure as Error & { cause?: Error }).cause?.message)
      .toBe('nested [REDACTED_CREDENTIAL]');
  });

  it('derives only the concrete provider intersection from the active lease', async () => {
    const attributions: unknown[] = [];
    const scope = createProviderCredentialLeaseScope({
      allowedProviders: ['openai', 'anthropic'],
      async acquire(provider, _purpose, _signal, attribution) {
        attributions.push(attribution);
        return `${provider}-secret`;
      },
    });

    await runWithProviderCredentialLeaseScope(scope, async () => {
      const child = deriveCurrentProviderCredentialLeaseScope(['anthropic'], {
        kind: 'actor_turn',
        actorPath: '/root/reviewer',
        turnId: 'turn-1',
      });
      expect(child?.allowedProviders).toEqual(['anthropic']);
      await runWithProviderCredentialLeaseScope(child!, async () => {
        expect(hasScopedProviderCredentialAuthority('anthropic')).toBe(true);
        expect(hasScopedProviderCredentialAuthority('openai')).toBe(false);
        await withProviderRequestCredential(
          'anthropic',
          'primary',
          undefined,
          () => undefined,
        );
      });
      child?.close();
      expect(() => deriveCurrentProviderCredentialLeaseScope(['deepseek'])).toThrow(
        'does not allow provider deepseek',
      );
    });
    expect(attributions).toEqual([{
      kind: 'actor_turn',
      actorPath: '/root/reviewer',
      turnId: 'turn-1',
    }]);
  });

  it('does not retain scoped credentials in the built-in provider cache', () => {
    const ambientFirst = getProvider('openai');
    const ambientSecond = getProvider('openai');
    expect(ambientSecond).toBe(ambientFirst);

    const scoped = runWithProviderCredential('openai', 'leased-secret', () => [
      getProvider('openai'),
      getProvider('openai'),
    ] as const);

    expect(scoped[0]).not.toBe(ambientFirst);
    expect(scoped[1]).not.toBe(scoped[0]);
    expect(getProvider('openai')).toBe(ambientFirst);
  });

  it('suppresses ambient Provider credentials inside an explicit deny-all scope', () => {
    const previous = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'ambient-secret-must-not-cross';
    try {
      runWithoutProviderCredentialScope(() => {
        expect(resolveProviderCredential('openai', process.env.OPENAI_API_KEY)).toBeUndefined();
        expect(isProviderConfigured('openai')).toBe(false);
        expect(hasScopedProviderCredentialAuthority('openai')).toBe(false);
      });
      expect(isProviderConfigured('openai')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previous;
    }
  });
});

it('keeps bridge-owned authentication within an explicit revocable lease without inventing an API key', async () => {
  let acquired = 0;
  const scope = createProviderCredentialLeaseScope({ allowedProviders: ['external-cli'], acquire: async () => { acquired++; throw new Error('No API key belongs to this bridge.'); } });
  const bridge = { name: 'external-cli', getCapabilityProfile: () => ({ transport: 'cli-bridge' as const, conversationSemantics: 'full-history' as const, mcpSupport: 'none' as const }) };
  await runWithProviderCredentialLeaseScope(scope, async () => {
    expect(await withProviderRequestCredential(bridge, 'primary', undefined, async () => 'bridge-output')).toBe('bridge-output');
    expect(resolveProviderCredential(bridge.name, 'ambient')).toBeUndefined();
    await expect(withProviderRequestCredential({ ...bridge, name: 'not-approved' }, 'primary', undefined, async () => 'forbidden')).rejects.toThrow(/does not allow/);
    const pending = withProviderRequestCredential(bridge, 'utility', undefined, async signal => { scope.close(); expect(signal?.aborted).toBe(true); return 'late-output'; });
    await expect(pending).rejects.toThrow();
  });
  expect(acquired).toBe(0);
});
