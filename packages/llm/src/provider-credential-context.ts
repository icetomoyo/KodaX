import type { KodaXProviderCapabilityProfile } from './types.js';
import { inheritRejectedImage } from './providers/rejected-image.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { deserializeProviderCredentialGrant } from './credential-grant.js';
import { credentialFingerprint } from './credential-fingerprint.js';
import { isCallerCallbackError, KodaXProviderError, markCallerCallbackError } from './errors.js';
import { cloudCredentialSecrets, deserializeCloudCredential, isCloudCredentialCarrier, type KodaXCloudCredential } from './cloud/credentials.js';
import { observeProviderOperation, currentProviderRequestAbortSignal, currentProviderRequestAttribution, hasProviderOperationOwner } from './provider-request-observation.js';

export type ProviderCredentialPurpose =
  | 'primary'
  | 'fallback'
  | 'classifier'
  | 'sidecar'
  | 'compaction'
  | 'workflow'
  | 'utility'
  /** A one-token resend that keeps a prompt cache entry alive while a Run waits for a person. */
  | 'cache_refresh'
  /** A short post-Run request that reuses the prompt cache to suggest a next user prompt. */
  | 'next_step_suggestion';

export interface ProviderCredentialLeaseAccess {
  readonly allowedProviders: readonly string[];
  readonly signal?: AbortSignal;
  readonly isActive?: () => boolean;
  acquire(
    provider: string,
    purpose: ProviderCredentialPurpose,
    signal: AbortSignal,
    attribution?: ProviderCredentialAttribution,
    connectionFingerprint?: string,
  ): Promise<string>;
  /** A physical 401 may refresh subsequent requests; never retries the current operation. */
  recoverRejectedCredential?(
    provider: string, rejectedFingerprint: string, signal: AbortSignal,
    attribution?: ProviderCredentialAttribution, connectionFingerprint?: string,
  ): Promise<void>;
}

export type ProviderCredentialAttribution =
  | {
      readonly kind: 'actor_turn';
      readonly actorPath: string;
      readonly turnId: string;
    }
  | {
      readonly kind: 'workflow';
      readonly workflowRunId: string;
    };

export interface ProviderCredentialLeaseScope {
  readonly allowedProviders: readonly string[];
  close(reason?: string): void;
}

interface ExactProviderCredentialScope {
  readonly replayIdentity?: string;
  readonly connectionFingerprint?: string;
  readonly signal?: AbortSignal;
  readonly kind: 'exact';
  readonly provider: string;
  readonly credential: string;
  readonly isActive: () => boolean;
  readonly parentLease?: LeaseProviderCredentialScope;
}

interface LeaseProviderCredentialScope {
  readonly kind: 'lease';
  readonly allowedProviders: ReadonlySet<string>;
  readonly access: ProviderCredentialLeaseAccess;
  readonly controller: AbortController;
  readonly parent?: LeaseProviderCredentialScope;
  readonly attribution?: ProviderCredentialAttribution;
}

interface DenyProviderCredentialScope {
  readonly kind: 'deny';
}

type ProviderCredentialScope =
  | ExactProviderCredentialScope
  | LeaseProviderCredentialScope
  | DenyProviderCredentialScope;

const providerCredentialStorage = new AsyncLocalStorage<ProviderCredentialScope | undefined>();
const leaseScopeInternals = new WeakMap<ProviderCredentialLeaseScope, LeaseProviderCredentialScope>();

/** Run a provider operation with an in-memory, run-scoped credential override. */
export function runWithProviderCredential<T>(
  provider: string,
  credential: string,
  operation: () => T,
): T {
  if (!provider || !credential) throw new Error('Provider credential scope requires non-empty values.');
  const grant = deserializeProviderCredentialGrant(provider, credential);
  const wrapped = grant.credential !== credential;
  credential = grant.credential;
  let active = true;
  const scope: ExactProviderCredentialScope = {
    kind: 'exact',
    provider,
    credential,
    replayIdentity: grant.identity,
    isActive: () => active,
  };
  try {
    const result = providerCredentialStorage.run(scope, operation);
    if (isPromiseLike(result)) {
      return Promise.resolve(result).catch((error: unknown) => {
        throw wrapped || isCloudCredentialCarrier(credential) ? redactCredentialValue(error, redactionPattern(credential), new WeakMap()) : error;
      }).finally(() => {
        active = false;
      }) as T;
    }
    active = false;
    return result;
  } catch (error: unknown) {
    active = false;
    throw wrapped || isCloudCredentialCarrier(credential) ? redactCredentialValue(error, redactionPattern(credential), new WeakMap()) : error;
  }
}

/** Create an operation-owned resolver scope. No credential material is retained here. */
export function createProviderCredentialLeaseScope(
  access: ProviderCredentialLeaseAccess,
): ProviderCredentialLeaseScope {
  const allowedProviders = normalizeAllowedProviders(access.allowedProviders);
  const internal: LeaseProviderCredentialScope = {
    kind: 'lease',
    allowedProviders: new Set(allowedProviders),
    access,
    controller: new AbortController(),
  };
  const scope: ProviderCredentialLeaseScope = {
    allowedProviders,
    close(reason = 'credential operation completed') {
      if (!internal.controller.signal.aborted) {
        internal.controller.abort(new Error(reason));
      }
    },
  };
  leaseScopeInternals.set(scope, internal);
  return scope;
}

/** Run an operation in a previously created lease scope. */
export function runWithProviderCredentialLeaseScope<T>(
  scope: ProviderCredentialLeaseScope,
  operation: () => T,
): T {
  const internal = leaseScopeInternals.get(scope);
  if (!internal) throw new Error('Unknown provider credential lease scope.');
  return providerCredentialStorage.run(internal, operation);
}

/** Run outside any Runtime Provider credential authority (for external executors). */
export function runWithoutProviderCredentialScope<T>(operation: () => T): T {
  return providerCredentialStorage.run({ kind: 'deny' }, operation);
}

/** Derive a short-lived child from the active lazy lease without exposing its resolver. */
export function deriveCurrentProviderCredentialLeaseScope(
  allowedProviders: readonly string[],
  attribution?: ProviderCredentialAttribution,
): ProviderCredentialLeaseScope | undefined {
  const current = providerCredentialStorage.getStore();
  const parent = current?.kind === 'lease'
    ? current
    : current?.kind === 'exact'
      ? current.parentLease
      : undefined;
  if (!parent) return undefined;
  assertLeaseActive(parent);
  const normalized = normalizeAllowedProviders(allowedProviders, true);
  for (const provider of normalized) {
    if (!parent.allowedProviders.has(provider)) {
      throw new Error(`Parent credential scope does not allow provider ${provider}.`);
    }
  }
  const internal: LeaseProviderCredentialScope = {
    kind: 'lease',
    allowedProviders: new Set(normalized),
    access: parent.access,
    controller: new AbortController(),
    parent,
    ...(attribution === undefined ? {} : { attribution }),
  };
  const scope: ProviderCredentialLeaseScope = {
    allowedProviders: normalized,
    close(reason = 'derived credential operation completed') {
      if (!internal.controller.signal.aborted) {
        internal.controller.abort(new Error(reason));
      }
    },
  };
  leaseScopeInternals.set(scope, internal);
  return scope;
}

/** Concrete Provider authority carried by the active lazy lease, never a wildcard. */
export function currentProviderCredentialLeaseProviders(): readonly string[] | undefined {
  const current = providerCredentialStorage.getStore();
  const lease = current?.kind === 'lease'
    ? current
    : current?.kind === 'exact'
      ? current.parentLease
      : undefined;
  if (!lease) return undefined;
  assertLeaseActive(lease);
  return Object.freeze([...lease.allowedProviders]);
}

/**
 * Resolve one Provider immediately before its wire call. The secret exists only
 * in the nested exact scope and is discarded when the call settles.
 */
export type ProviderCredentialRequestTarget = string | { readonly name: string; getCapabilityProfile?(): KodaXProviderCapabilityProfile; getCredentialConnectionFingerprint?(): string };
export async function withProviderRequestCredential<T>(
  target: ProviderCredentialRequestTarget,
  purpose: ProviderCredentialPurpose,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T> | T,
  logicalRequestId?: string,
): Promise<T> {
  const provider = typeof target === 'string' ? target : target.name;
  const ownerSignal = currentProviderRequestAbortSignal();
  if (ownerSignal) signal = signal === undefined ? ownerSignal : AbortSignal.any([signal, ownerSignal]);
  signal?.throwIfAborted();
  const scope = providerCredentialStorage.getStore();
  const lease = scope?.kind === 'lease' ? scope : scope?.kind === 'exact' ? scope.parentLease : undefined;
  return observeProviderOperation(provider, purpose, currentProviderRequestAttribution() ?? lease?.attribution,
    async () => {
      if (lease && typeof target !== 'string' && target.getCapabilityProfile?.().transport === 'cli-bridge') {
        assertLeaseActive(lease); if (!lease.allowedProviders.has(provider)) throw new Error(`Provider credential scope does not allow provider ${provider}.`);
        const active = leaseAbortSignal(lease, signal); active.throwIfAborted();
        const result = await operation(active); assertLeaseActive(lease); active.throwIfAborted(); return result;
      }
      return withProviderRequestCredentialInternal(provider, purpose, signal, operation, typeof target === 'string' ? undefined : target.getCredentialConnectionFingerprint?.());
    }, logicalRequestId, signal);
}
/** Adapter entry: retain an already authorized caller's operation purpose and observation owner. */
export async function withProviderInvocationCredential<T>(target: ProviderCredentialRequestTarget, signal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T> | T): Promise<T> {
  const provider = typeof target === 'string' ? target : target.name;
  const scope = providerCredentialStorage.getStore();
  if (hasProviderOperationOwner(provider) && (!scope || (scope.kind === 'exact' && scope.provider === provider))) {
    return withProviderRequestCredentialInternal(provider, 'primary', signal, operation, typeof target === 'string' ? undefined : target.getCredentialConnectionFingerprint?.());
  }
  return withProviderRequestCredential(target, 'primary', signal, operation);
}
async function withProviderRequestCredentialInternal<T>(
  provider: string,
  purpose: ProviderCredentialPurpose,
  signal: AbortSignal | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T> | T,
  connectionFingerprint?: string,
): Promise<T> {
  const current = providerCredentialStorage.getStore();
  if (!current) return operation(signal);
  if (current.kind === 'deny') {
    throw new Error(`Provider credential scope does not allow provider ${provider}.`);
  }
  if (current.kind === 'exact' && current.provider === provider) {
    if (connectionFingerprint && current.connectionFingerprint && connectionFingerprint !== current.connectionFingerprint) throw new Error('Provider credential connection does not match the acquired destination.');
    if (!current.isActive()) throw inactiveCredentialScopeError();
    signal = combineAbortSignals([signal, current.signal]);
    signal?.throwIfAborted();
    try { return await operation(signal); }
    catch (error: unknown) {
      throw isCloudCredentialCarrier(current.credential) ? redactCredentialValue(error, redactionPattern(current.credential), new WeakMap()) : error;
    }
  }
  const lease = current.kind === 'lease' ? current : current.parentLease;
  if (!lease) {
    throw new Error(`Provider credential scope does not allow provider ${provider}.`);
  }
  assertLeaseActive(lease);
  if (!lease.allowedProviders.has(provider)) {
    throw new Error(`Provider credential scope does not allow provider ${provider}.`);
  }
  const requestController = new AbortController();
  const requestSignal = combineAbortSignals([
    signal,
    requestController.signal,
    lease.controller.signal,
    lease.access.signal,
  ]);
  const supplied = await lease.access.acquire(
    provider,
    purpose,
    requestSignal,
    lease.attribution,
    connectionFingerprint,
  );
  assertLeaseActive(lease);
  if (!supplied) throw new Error('Provider credential broker returned no credential.');
  const grant = deserializeProviderCredentialGrant(provider, supplied);
  const credential = grant.credential;
  const exact: ExactProviderCredentialScope = {
    kind: 'exact',
    provider,
    credential,
    replayIdentity: grant.identity,
    connectionFingerprint,
    parentLease: lease,
    signal: requestSignal,
    isActive: () => !requestController.signal.aborted && isLeaseActive(lease),
  };
  try {
    return await providerCredentialStorage.run(exact, async () => {
      try {
        return await operation(requestSignal);
      } catch (error: unknown) {
        if (!isCallerCallbackError(error) && grant.recoverable && lease.access.recoverRejectedCredential && !requestSignal.aborted && rejectedAuthentication(error)) {
          try {
            await lease.access.recoverRejectedCredential(provider, credentialFingerprint(credential), requestSignal, lease.attribution, connectionFingerprint);
          } catch {
            requestSignal.throwIfAborted();
            throw new KodaXProviderError('Provider authentication was rejected and credential recovery failed.', provider,
              { httpStatus: 401, retryable: false });
          }
        }
        throw redactCredentialValue(error, redactionPattern(credential), new WeakMap());
      }
    });
  } finally {
    requestController.abort(new Error('provider request completed'));
  }
}

function rejectedAuthentication(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error) && seen.size < 8) {
    seen.add(error);
    if (('status' in error && error.status === 401)
      || ('metadata' in error && error.metadata && typeof error.metadata === 'object'
        && 'httpStatus' in error.metadata && error.metadata.httpStatus === 401)) return true;
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

/** Non-secret scope only; old brokers without a trusted identity remain token-isolated. */
export function getScopedProviderReplayIdentity(provider: string): string | undefined {
  const scope = providerCredentialStorage.getStore();
  return scope?.kind === 'exact' && scope.provider === provider && scope.isActive() ? scope.replayIdentity : undefined;
}

/** Internal provider lookup. The credential is never copied to config or diagnostics. */
export function getScopedProviderCredential(provider: string): string | undefined {
  const scope = providerCredentialStorage.getStore();
  return scope?.kind === 'exact' && scope.provider === provider && scope.isActive()
    ? isCloudCredentialCarrier(scope.credential) ? undefined : scope.credential
    : undefined;
}
/** Idle transport ownership only. Every generation must still acquire fresh request authority. */
export function getProviderTransportLifetime(provider: string): { owner: AbortSignal; signal: AbortSignal; isActive(): boolean } | undefined {
  const scope = providerCredentialStorage.getStore();
  if (scope?.kind !== 'exact' || scope.provider !== provider || !scope.isActive() || !scope.parentLease) return undefined;
  const lease = scope.parentLease, signals: AbortSignal[] = [];
  for (let parent: LeaseProviderCredentialScope | undefined = lease; parent; parent = parent.parent) {
    signals.push(parent.controller.signal); if (parent.access.signal) signals.push(parent.access.signal);
  }
  return { owner: lease.controller.signal, signal: AbortSignal.any(signals), isActive: () => isLeaseActive(lease) };
}

/** Cloud providers are the only consumers allowed to unwrap a structured carrier. */
export function getScopedCloudCredential(provider: string): KodaXCloudCredential | undefined {
  const scope = providerCredentialStorage.getStore();
  return scope?.kind === 'exact' && scope.provider === provider && scope.isActive()
    ? deserializeCloudCredential(provider, scope.credential) : undefined;
}

/** Whether an active scope authorizes a Provider without triggering broker I/O. */
export function hasScopedProviderCredentialAuthority(provider: string): boolean | undefined {
  const scope = providerCredentialStorage.getStore();
  if (!scope) return undefined;
  if (scope.kind === 'deny') return false;
  if (scope.kind === 'exact') {
    if (scope.provider === provider) return scope.isActive();
    return scope.parentLease === undefined
      ? false
      : isLeaseActive(scope.parentLease) && scope.parentLease.allowedProviders.has(provider);
  }
  return isLeaseActive(scope) && scope.allowedProviders.has(provider);
}

/** True while either an exact or lazy credential authority is present. */
export function hasProviderCredentialContext(): boolean {
  return providerCredentialStorage.getStore() !== undefined;
}

/**
 * Resolve a provider credential without escaping an active scope.
 * A mismatched or lazy Provider deliberately receives no ambient fallback.
 */
export function resolveProviderCredential(
  provider: string,
  fallback: string | undefined,
): string | undefined {
  const scope = providerCredentialStorage.getStore();
  if (!scope) return fallback;
  if (scope.kind !== 'exact' || !scope.isActive()) return undefined;
  return scope.provider === provider ? getScopedProviderCredential(provider) : undefined;
}

/** Remove the active exact credential from DTOs before diagnostics or persistence. */
export function redactScopedProviderCredential<T>(value: T): T {
  const credential = activeExactCredential();
  if (!credential) return value;
  return redactCredentialValue(value, redactionPattern(credential), new WeakMap()) as T;
}

/**
 * Redact the active exact credential from plain display data. Schema keys and the named
 * generated identities are kept: a short credential can occur inside them by chance, and
 * rewriting them breaks every join a consumer makes by identity.
 */
export function redactScopedProviderCredentialContent<T>(value: T, identityKeys: ReadonlySet<string>): T {
  const credential = activeExactCredential();
  if (!credential) return value;
  return redactContentValue(value, redactionPattern(credential), identityKeys) as T;
}

function activeExactCredential(): string | undefined {
  const scope = providerCredentialStorage.getStore();
  return scope?.kind === 'exact' && scope.isActive() ? scope.credential : undefined;
}

function redactContentValue(value: unknown, credential: RegExp, identityKeys: ReadonlySet<string>): unknown {
  if (typeof value === 'string') return redactText(value, credential);
  if (Array.isArray(value)) return value.map(item => redactContentValue(item, credential, identityKeys));
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Error) return redactCredentialValue(value, credential, new WeakMap());
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, identityKeys.has(key) ? item : redactContentValue(item, credential, identityKeys)]));
}

function redactionPattern(credential: string): RegExp {
  const secrets = [credential, ...cloudCredentialSecrets(credential)].sort((a, b) => b.length - a.length);
  return new RegExp(secrets.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + '|\\[REDACTED_CREDENTIAL\\]', 'g');
}
function redactText(value: string, credentials: RegExp): string { return value.replace(credentials, '[REDACTED_CREDENTIAL]'); }

function normalizeAllowedProviders(
  providers: readonly string[],
  allowEmpty = false,
): readonly string[] {
  const normalized = providers.map((provider) => provider.trim());
  if (
    (!allowEmpty && normalized.length === 0)
    || normalized.some((provider) => provider.length === 0)
    || new Set(normalized).size !== normalized.length
  ) {
    throw new Error('Provider credential lease scope requires non-empty, unique Providers.');
  }
  return Object.freeze(normalized);
}

function isLeaseActive(scope: LeaseProviderCredentialScope): boolean {
  return !scope.controller.signal.aborted
    && (scope.access.signal?.aborted !== true)
    && (scope.access.isActive?.() ?? true)
    && (scope.parent === undefined || isLeaseActive(scope.parent));
}

function assertLeaseActive(scope: LeaseProviderCredentialScope): void {
  if (!isLeaseActive(scope)) throw inactiveCredentialScopeError();
}

function inactiveCredentialScopeError(): Error {
  return new Error('Provider credential lease scope is no longer active.');
}

function leaseAbortSignal(lease: LeaseProviderCredentialScope, signal?: AbortSignal): AbortSignal {
  const signals = [signal];
  let cursor: LeaseProviderCredentialScope | undefined = lease;
  while (cursor) { signals.push(cursor.controller.signal, cursor.access.signal); cursor = cursor.parent; }
  return combineAbortSignals(signals);
}
function combineAbortSignals(
  signals: readonly (AbortSignal | undefined)[],
): AbortSignal {
  const present = signals.filter((candidate): candidate is AbortSignal => candidate !== undefined);
  return present.length === 1 ? present[0]! : AbortSignal.any(present);
}

function isPromiseLike<T>(value: T): value is T & PromiseLike<unknown> {
  return typeof value === 'object'
    && value !== null
    && 'then' in value
    && typeof value.then === 'function';
}

function redactCredentialError(
  value: Error,
  credential: RegExp,
  seen: WeakMap<object, unknown>,
): Error {
  // DOMException accessors require constructor-created internal state.
  const redacted = value instanceof DOMException
    ? new DOMException(
      redactText(value.message, credential),
      redactText(value.name, credential),
    )
    : new Error();
  Object.setPrototypeOf(redacted, Object.getPrototypeOf(value));
  const nativeStackGetter = Object.getOwnPropertyDescriptor(redacted, 'stack')?.get;
  delete redacted.stack;
  seen.set(value, redacted);
  for (const key of Reflect.ownKeys(value)) {
    let descriptor = Object.getOwnPropertyDescriptor(value, key);
    // Materialize V8's lazy stack, but never execute custom diagnostic getters.
    if (key === 'stack' && descriptor?.get && descriptor.get === nativeStackGetter) {
      descriptor = {
        configurable: descriptor.configurable,
        enumerable: descriptor.enumerable,
        writable: true,
        value: value.stack,
      };
    }
    if (descriptor === undefined || !('value' in descriptor)) continue;
    const safeKey = typeof key === 'string'
      ? redactText(key, credential)
      : key;
    if (Object.prototype.hasOwnProperty.call(redacted, safeKey)) continue;
    Object.defineProperty(redacted, safeKey, {
      ...descriptor,
      value: redactCredentialValue(descriptor.value, credential, seen),
    });
  }
  if (isCallerCallbackError(value)) markCallerCallbackError(redacted);
  return inheritRejectedImage(value, redacted);
}

function redactCredentialValue(
  value: unknown,
  credential: RegExp,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === 'string') return redactText(value, credential);
  if (value === null || typeof value !== 'object') return value;
  const previous = seen.get(value);
  if (previous !== undefined) return previous;
  if (value instanceof Error) return redactCredentialError(value, credential, seen);
  if (Array.isArray(value)) {
    const redacted: unknown[] = [];
    seen.set(value, redacted);
    for (const item of value) redacted.push(redactCredentialValue(item, credential, seen));
    if (isCallerCallbackError(value)) markCallerCallbackError(redacted);
    return redacted;
  }
  const redacted: Record<string, unknown> = {};
  seen.set(value, redacted);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!descriptor.enumerable || !('value' in descriptor)) continue;
    const safeKey = redactText(key, credential);
    redacted[safeKey] = redactCredentialValue(descriptor.value, credential, seen);
  }
  if (isCallerCallbackError(value)) markCallerCallbackError(redacted);
  return redacted;
}
