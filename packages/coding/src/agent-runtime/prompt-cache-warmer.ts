import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  KodaXBaseProvider,
  KodaXContentBlock,
  KodaXMessage,
  KodaXProviderStreamOptions,
  KodaXReasoningRequest,
  KodaXStreamResult,
  KodaXTokenUsage,
  KodaXToolDefinition,
} from '@kodax-ai/llm';
import type { KodaXOptions } from '../types.js';

type RecordedProvider = Pick<
  KodaXBaseProvider,
  | 'name'
  | 'stream'
  | 'getModel'
  | 'getCacheCapabilities'
  | 'getReasoningCapability'
  | 'getReasoningProfile'
> & {
  readonly getBaseProvider?: () => string | undefined;
};

/** Last completed root model request for a Session, reused by shared-prefix compaction. */
export interface RecordedSessionModelRequest {
  readonly provider: RecordedProvider;
  readonly messages: readonly KodaXMessage[];
  readonly tools: readonly KodaXToolDefinition[];
  readonly system: string;
  readonly reasoning: boolean | KodaXReasoningRequest | undefined;
  readonly options: KodaXProviderStreamOptions;
  readonly usage?: KodaXTokenUsage;
  readonly sentAt: number;
  readonly completedAt: number;
  readonly assistantContent: readonly KodaXContentBlock[];
}

const sessionScopeStorage = new AsyncLocalStorage<{ readonly sessionId?: string }>();
const lastSessionRequests = new Map<string, RecordedSessionModelRequest>();
export const MAX_RECORDED_SESSION_REQUESTS = 16;

function replayOptions(options: KodaXProviderStreamOptions): KodaXProviderStreamOptions {
  const { signal: _signal, maxOutputTokensOverride: _cap, singleAttempt: _single, ...rest } = options;
  return Object.fromEntries(
    Object.entries(rest).filter(([key, value]) => !(key.startsWith('on') && typeof value === 'function')),
  ) as KodaXProviderStreamOptions;
}

/** Remember the last completed root model request for a Session (bounded LRU). */
export function recordLastSessionModelRequest(
  sessionId: string,
  request: RecordedSessionModelRequest,
): void {
  lastSessionRequests.delete(sessionId);
  lastSessionRequests.set(sessionId, {
    ...request,
    messages: [...request.messages],
    tools: [...request.tools],
    options: replayOptions(request.options),
    assistantContent: [...request.assistantContent],
  });
  for (const oldest of lastSessionRequests.keys()) {
    if (lastSessionRequests.size <= MAX_RECORDED_SESSION_REQUESTS) break;
    lastSessionRequests.delete(oldest);
  }
}

/** Read the last completed root model request of a Session without clearing it. */
export function peekLastSessionModelRequest(sessionId: string): RecordedSessionModelRequest | undefined {
  return lastSessionRequests.get(sessionId);
}

/** Forget the recorded last model request for a Session (e.g., after compaction rewrites history). */
export function clearLastSessionModelRequest(sessionId: string): void {
  lastSessionRequests.delete(sessionId);
}

/** Hand over the last completed root model request of a Session and forget it. */
export function takeLastSessionModelRequest(sessionId: string): RecordedSessionModelRequest | undefined {
  const request = lastSessionRequests.get(sessionId);
  lastSessionRequests.delete(sessionId);
  return request;
}

/** Clear recorded warm-prefix state for a Session, or every Session when omitted. */
export function cancelPromptCacheWarming(sessionId?: string): void {
  if (sessionId === undefined) {
    lastSessionRequests.clear();
  } else {
    lastSessionRequests.delete(sessionId);
  }
}

/** Bind a root Session scope so `streamKeepingCacheWarm` records its latest completed request. */
export async function runWithPromptCacheWarming<T extends Pick<KodaXOptions, 'session'>, R>(
  options: T,
  run: (options: T) => Promise<R>,
): Promise<R> {
  const sessionId = sessionScopeStorage.getStore() ? undefined : options.session?.id;
  return sessionScopeStorage.run({ sessionId }, () => run(options));
}

/** Stream a root model turn and record its exact wire request for shared-prefix compaction reuse. */
export async function streamKeepingCacheWarm(
  provider: RecordedProvider,
  messages: KodaXMessage[],
  tools: KodaXToolDefinition[],
  system: string,
  reasoning: boolean | KodaXReasoningRequest | undefined,
  options: KodaXProviderStreamOptions,
  signal: AbortSignal | undefined,
): Promise<KodaXStreamResult> {
  const scope = sessionScopeStorage.getStore();
  const sentAt = Date.now();
  const result = await provider.stream(messages, tools, system, reasoning, options, signal);
  if (scope?.sessionId !== undefined) {
    const assistantContent: KodaXContentBlock[] = result.contentBlocks
      ? [...result.contentBlocks]
      : [...result.thinkingBlocks, ...result.textBlocks, ...result.toolBlocks];
    recordLastSessionModelRequest(scope.sessionId, {
      provider,
      messages,
      tools,
      system,
      reasoning,
      options,
      usage: result.usage,
      sentAt,
      completedAt: Date.now(),
      assistantContent,
    });
  }
  return result;
}
