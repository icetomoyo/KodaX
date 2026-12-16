import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { KodaXCacheCapabilities, KodaXProviderRequestMetadata, KodaXProviderStreamOptions, KodaXTokenUsage } from '../types.js';
import { KodaXProviderError, markCallerCallbackError } from '../errors.js';
import { applyCachePolicy } from './cache-policy.js';
import { cacheWritePartition } from './cache-usage.js';
import { getRunScopedConfig, isWireSessionId } from '../run-scoped-config.js';

interface RequestExtensions { environment: Readonly<Record<string, string | undefined>>; options: KodaXProviderStreamOptions; liveOptions?: KodaXProviderStreamOptions; metadata: KodaXProviderRequestMetadata; cache?: KodaXCacheCapabilities; cacheDisabled: boolean; measuredCacheWrites?: Readonly<Record<string, unknown>>; }
const requests = new AsyncLocalStorage<RequestExtensions>();
const protectedFields = new Set(['model', 'modelId', 'messages', 'input', 'instructions', 'system', 'systemInstruction', 'contents', 'context',
  'tools', 'tool_choice', 'toolChoice', 'toolConfig', 'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxTokens', 'maxOutputTokens',
  'reasoning', 'reasoning_effort', 'thinking', 'thinkingConfig', 'prompt_mode', 'extra_body', 'metadata', 'include', 'stream', 'stream_options',
  'store', 'background', 'previous_response_id', 'cachedContent', 'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options',
  'apiKey', 'api_key', 'authorization', 'credentials', 'cache_control', 'cachePoint', 'caching', 'cacheRetention', 'sessionId', 'generationConfig', 'inferenceConfig', 'additionalModelRequestFields', 'options', 'type', 'stream_id', 'generate']);
const reservedHeader = /^(?:authorization|proxy-authorization|host|content-length|content-type|connection|upgrade|sec-websocket-.+|session-id|x-session-affinity|x-affinity|cookie|user-agent|origin|referer|api-key|x-api-key|x-goog-api-key|x-amz-.+|cf-aig-authorization|openai-organization|openai-project|chatgpt-account-id|x-initiator|openai-intent|copilot-.+)$/i;

function invalid(message: string): never {
  throw new KodaXProviderError(message, requests.getStore()?.metadata.provider ?? 'request', { failureCode: 'request_build_failed', retryable: false });
}
function hookFailure(name: string, cause: unknown): never {
  const error = new KodaXProviderError(`Provider ${name} hook failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    requests.getStore()?.metadata.provider ?? 'request', { failureCode: 'response_stream_error', retryable: false });
  error.cause = cause;
  markCallerCallbackError(cause);
  markCallerCallbackError(error);
  throw error;
}
export function withRequestExtensions<T>(provider: string, model: string, options: KodaXProviderStreamOptions | undefined, operation: () => T,
  cache?: KodaXCacheCapabilities, cacheDisabled = false): T {
  const snapshot = { ...options, ...(options?.env ? { env: { ...options.env } } : {}),
    ...(options?.headers ? { headers: { ...options.headers } } : {}), ...(options?.samplingParams ? { samplingParams: structuredClone(options.samplingParams) } : {}) };
  return requests.run({ environment: { ...(snapshot.env ?? process.env) }, options: snapshot, liveOptions: options, metadata: { provider, model }, cache, cacheDisabled }, () => {
    for (const key of Object.keys(snapshot.headers ?? {})) if (reservedHeader.test(key)) invalid(`Request header ${key} is controlled by the connection.`);
    return operation();
  });
}
export function requestEnvironment(key: string): string | undefined {
  const environment = requests.getStore()?.environment;
  return environment === undefined ? process.env[key] : environment[key];
}
export function requestIdentity(): string | undefined { return requests.getStore()?.options.identity; }
export function withCacheWritePartition(usage: KodaXTokenUsage | undefined): KodaXTokenUsage | undefined {
  const current = requests.getStore();
  if (usage?.cachedWriteTokens !== undefined && current?.measuredCacheWrites !== undefined) {
    return { ...usage, cachedWriteTokensByTtl: cacheWritePartition(usage.cachedWriteTokens, current.measuredCacheWrites) };
  }
  return usage?.cachedWriteTokens && !usage.cachedWriteTokensByTtl && (current?.options.cacheRetention === 'long' || current?.cache?.dialect === 'openai-options')
    ? { ...usage, cachedWriteTokensByTtl: { unknown: usage.cachedWriteTokens } } : usage;
}
export function hasRequestEnvironment(): boolean { return requests.getStore()?.options.env !== undefined; }
export function requestHeaders(base?: RequestInit['headers']): Headers {
  const headers = new Headers(base);
  for (const [key, value] of Object.entries(requests.getStore()?.options.headers ?? {})) {
    if (reservedHeader.test(key)) invalid(`Request header ${key} is controlled by the connection.`);
    headers.set(key, key.toLowerCase() === 'anthropic-beta' && headers.has(key)
      ? [...new Set([...headers.get(key)!.split(','), ...value.split(',')])].join(',') : value);
  }
  const current = requests.getStore();
  if (current?.cacheDisabled || current?.options.cacheRetention === 'none') { headers.delete('x-affinity'); headers.delete('x-session-affinity'); }
  const affinity = current?.cache?.affinityHeader;
  if (affinity) {
    headers.delete(affinity);
    if (!current.cacheDisabled && current.options.cacheRetention !== 'none' && current.options.promptCacheKey) headers.set(affinity, current.options.promptCacheKey);
  }
  // A Host-supplied X-Session-Id wins; an unsafe id is omitted rather than failing every request.
  const sessionId = getRunScopedConfig()?.sessionId;
  if (sessionId !== undefined && isWireSessionId(sessionId) && !headers.has('x-session-id')) headers.set('X-Session-Id', sessionId);
  return headers;
}
function extensions(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Request extensions must be an object.');
  if (Object.keys(value).some(key => protectedFields.has(key) || ['__proto__', 'constructor', 'prototype'].includes(key))) invalid('Request extensions cannot override protected protocol fields.');
  const options = value as Record<string, unknown>;
  if (Object.hasOwn(options, 'output_config') && (!options.output_config || typeof options.output_config !== 'object'
    || Array.isArray(options.output_config) || 'effort' in options.output_config)) {
    invalid('Request extensions cannot override reasoning effort.');
  }
  validateProviderOptions(options.providerOptions);
  return options;
}
function validateProviderOptions(value: unknown, depth = 0): void {
  if (depth > 32) invalid('Provider options exceed the processing depth.');
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:byok|api[_-]?key|credentials?|access[_-]?token|refresh[_-]?token|authorization)$/i.test(key)) invalid('Provider options cannot supply credentials; use the credential broker.');
    if (/^(?:caching|cache[_-]?control|cache[_-]?retention|prompt[_-]?cache[_-]?(?:key|options|retention))$/i.test(key)) invalid('Provider options cannot override the cache policy.');
    validateProviderOptions(child, depth + 1);
  }
}
type WellFormedString = string & {
  isWellFormed?: () => boolean;
  toWellFormed?: () => string;
};

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const LONE_SURROGATE_GLOBAL_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

function sanitizeLoneSurrogatesString(value: string): string {
  const str = value as WellFormedString;
  if (typeof str.isWellFormed === 'function' && typeof str.toWellFormed === 'function') {
    return str.isWellFormed() ? value : str.toWellFormed();
  }
  return LONE_SURROGATE_RE.test(value) ? value.replace(LONE_SURROGATE_GLOBAL_RE, '\uFFFD') : value;
}

/**
 * Replace unpaired UTF-16 surrogates with U+FFFD on wire payloads so strict UTF-8
 * provider endpoints (e.g. GLM Coding) never fail with HTTP 500 (Issue 389).
 * Zero-allocation fast path: returns the exact input reference when every string
 * is already well-formed, never mutates caller objects, and skips binary buffers.
 */
function sanitizeLoneSurrogatesValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') {
    return sanitizeLoneSurrogatesString(value);
  }
  if (value === null || typeof value !== 'object' || depth > 64) return value;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let i = 0; i < value.length; i++) {
      const item = value[i];
      const next = sanitizeLoneSurrogatesValue(item, depth + 1);
      if (next !== item) {
        copy ??= value.slice();
        copy[i] = next;
      }
    }
    return copy ?? value;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const record = value as Record<string, unknown>;
  let copy: Record<string, unknown> | undefined;
  for (const key of Object.keys(record)) {
    const entry = record[key];
    const next = sanitizeLoneSurrogatesValue(entry, depth + 1);
    if (next !== entry) {
      copy ??= { ...record };
      copy[key] = next;
    }
  }
  return copy ?? value;
}

/** Called on native objects before SDK serialization/signing. Auth and request targets never enter this hook. */
export async function prepareProviderPayload<T extends object>(payload: T, shape: 'root' | 'google' | 'bedrock' | 'pi' = 'root', observe = true): Promise<T> {
  const current = requests.getStore();
  if (!current) return sanitizeLoneSurrogatesValue(payload) as T;
  const { options, metadata } = current;
  payload = applyCachePolicy(payload, current.cache, options.cacheRetention, current.cacheDisabled, metadata.provider);
  if (options.temperature !== undefined && (!Number.isFinite(options.temperature) || options.temperature < 0)) invalid('Temperature must be a finite non-negative number.');
  const additions: Record<string, unknown> = { ...extensions(options.samplingParams ?? {}), ...(options.temperature !== undefined ? { temperature: options.temperature } : {}) };
  let patch: Record<string, unknown> | void;
  try {
    const onPayload = current.liveOptions?.onPayload;
    patch = await onPayload?.call(current.liveOptions, structuredClone(payload) as Record<string, unknown>, { ...metadata });
  }
  catch (error) { hookFailure('onPayload', error); }
  if (patch !== undefined) Object.assign(additions, extensions(patch));
  const container = shape === 'google' ? 'generationConfig' : shape === 'bedrock' ? 'inferenceConfig' : shape === 'pi' ? 'options' : undefined;
  const original = payload as Record<string, unknown>;
  if (additions.output_config && typeof additions.output_config === 'object') {
    additions.output_config = { ...(original.output_config as object | undefined), ...additions.output_config };
  }
  const prepared = sanitizeLoneSurrogatesValue(
    container ? { ...payload, [container]: { ...(original[container] as object), ...additions } } : { ...payload, ...additions },
  ) as T;
  if (observe) observePreparedProviderPayload(prepared);
  return prepared;
}
export function observePreparedProviderPayload(prepared: object): void {
  const current = requests.getStore();
  const onRequestPrepared = current?.liveOptions?.onRequestPrepared;
  if (current && onRequestPrepared) {
    const { options, metadata } = current, wire = prepared as Record<string, unknown>;
    const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex');
    try { onRequestPrepared.call(current.liveOptions, { ...metadata, stage: 'protocol-input', payloadHash: digest(wire),
      systemHash: digest(wire.system ?? wire.systemInstruction ?? wire.instructions), toolsHash: digest(wire.tools ?? wire.toolConfig),
      messagesHash: digest(wire.messages ?? wire.contents ?? wire.input ?? wire.context),
      cachePolicyHash: digest([current.cache, options.cacheRetention, current.cacheDisabled]) }); }
    catch (error) { hookFailure('onRequestPrepared', error); }
  }
}
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);
const bodySignalOwners = new WeakMap<ReadableStream<Uint8Array>, Request>();
const NATIVE_GLOBAL_FETCH = globalThis.fetch;
const DEFAULT_PROVIDER_TRANSPORT_CONFIG = Object.freeze({ headersTimeout: 0, bodyTimeout: 0 });

interface ResponseLike {
  readonly status: number;
  readonly statusText: string;
  readonly headers: Headers;
  readonly body: ReadableStream<Uint8Array> | null;
  readonly url: string;
}

interface UndiciLongTimeoutTransport {
  readonly fetch: (input: string | URL, init?: Record<string, unknown>) => Promise<ResponseLike>;
  readonly dispatcher: unknown;
}

let undiciTransportPromise: Promise<UndiciLongTimeoutTransport> | undefined;

export function getDefaultProviderTransportConfig(): Readonly<{ headersTimeout: number; bodyTimeout: number }> {
  return DEFAULT_PROVIDER_TRANSPORT_CONFIG;
}

function getUndiciLongTimeoutTransport(): Promise<UndiciLongTimeoutTransport> {
  if (!undiciTransportPromise) {
    undiciTransportPromise = import('undici').then((undici) => {
      const dispatcher = new undici.Agent({
        headersTimeout: DEFAULT_PROVIDER_TRANSPORT_CONFIG.headersTimeout,
        bodyTimeout: DEFAULT_PROVIDER_TRANSPORT_CONFIG.bodyTimeout,
      });
      return {
        fetch: undici.fetch as unknown as UndiciLongTimeoutTransport['fetch'],
        dispatcher,
      };
    });
  }
  return undiciTransportPromise;
}

function normalizeGlobalResponse(response: ResponseLike): Response {
  if (response instanceof Response) return response;
  const body = NULL_BODY_STATUSES.has(response.status) ? null : response.body;
  const wrapped = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  return Object.defineProperty(wrapped, 'url', { value: response.url });
}

async function fetchWithLongTimeout(
  input: Parameters<typeof globalThis.fetch>[0],
  init: RequestInit | undefined,
): Promise<Response> {
  const { fetch: undiciFetch, dispatcher } = await getUndiciLongTimeoutTransport();
  let url: string | URL;
  const merged: Record<string, unknown> = { ...(init ?? {}), dispatcher };
  if (input instanceof Request) {
    url = input.url;
    if (merged.method === undefined) merged.method = input.method;
    if (merged.headers === undefined) merged.headers = input.headers;
    if (merged.signal === undefined && input.signal) merged.signal = input.signal;
    if (merged.redirect === undefined) merged.redirect = input.redirect;
    if (merged.body === undefined && input.body !== null) {
      merged.body = input.body;
      merged.duplex = 'half';
    }
  } else {
    url = input;
    if (merged.body instanceof ReadableStream && merged.duplex === undefined) {
      merged.duplex = 'half';
    }
  }
  return normalizeGlobalResponse(await undiciFetch(url, merged));
}

function resolveDefaultTransport(fallback: typeof globalThis.fetch): typeof globalThis.fetch {
  if (
    fallback === NATIVE_GLOBAL_FETCH
    && globalThis.fetch === NATIVE_GLOBAL_FETCH
    && process.env.NODE_USE_ENV_PROXY !== '1'
  ) {
    return fetchWithLongTimeout;
  }
  return fallback;
}
/**
 * Node 20/22 bundle undici 6, which links a fetch to its caller's signal only
 * through a WeakRef to the internal Request. With `redirect: 'error'` nothing
 * else keeps that Request alive, so after a GC the caller's abort no longer
 * reaches the body and the connection stays open. Piping the body through a
 * stream that holds the signal makes an abort cancel the source and error the
 * reader with the abort reason, as fetch itself would.
 *
 * A caller's Request has the same weak link: its own signal follows the
 * caller's only while that Request is alive. So the bound body keeps the
 * Request alive for as long as the body is reachable.
 */
function bindBodyToSignal(response: Response, input: Parameters<typeof globalThis.fetch>[0], init: RequestInit | undefined): Response {
  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (!signal || !response.body || NULL_BODY_STATUSES.has(response.status)) return response;
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal });
  if (input instanceof Request && init?.signal == null) bodySignalOwners.set(body, input);
  const bound = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  return Object.defineProperty(bound, 'url', { value: response.url });
}
/** Invoked inside the physical observation wrapper; response hooks receive their own body stream. */
export function requestExtensionFetch(fallback: typeof globalThis.fetch): typeof globalThis.fetch {
  return async (input, init) => {
    const current = requests.getStore();
    if (!current) return bindBodyToSignal(await resolveDefaultTransport(fallback)(input, init), input, init);
    const headers = requestHeaders(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    current.measuredCacheWrites = undefined;
    const transport = current.options.fetch ?? resolveDefaultTransport(fallback);
    const response = bindBodyToSignal(await transport(input, { ...init, headers, redirect: 'error' }), input, init);
    const short = response.headers.get('Msh-Usage-Cache-Write-Tokens-5m');
    const long = response.headers.get('Msh-Usage-Cache-Write-Tokens-1h');
    if (short !== null || long !== null) {
      const tokens = (value: string | null) => value === null ? undefined : /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : NaN;
      current.measuredCacheWrites = { '5m': tokens(short), '1h': tokens(long) };
    }
    try {
      const onResponse = current.liveOptions?.onResponse;
      await onResponse?.call(current.liveOptions, response.clone(), { ...current.metadata });
    }
    catch (error) { hookFailure('onResponse', error); }
    init?.signal?.throwIfAborted();
    return response;
  };
}
export function providerStreamEvent(event: unknown): void {
  const current = requests.getStore();
  if (!current) return;
  try {
    const onProviderStreamEvent = current.liveOptions?.onProviderStreamEvent;
    onProviderStreamEvent?.call(current.liveOptions, structuredClone(event), { ...current.metadata });
  }
  catch (error) { hookFailure('onProviderStreamEvent', error); }
}
