import type { KodaXMessage } from '@kodax-ai/llm';

/**
 * Pure `string[] -> string[]` transform applied to drained Agent mail
 * before it is joined into one synthetic user message. The coding layer
 * spills oversized fragments to disk and leaves a preview plus a path
 * (`createEnvelopeAggregateBudgetEnforcer`). No `@kodax-ai/coding` type
 * may appear here, or the agent package could not build standalone (ADR-021).
 */
export interface EnvelopeAggregateCapacityContext {
  /** Authoritative transcript immediately before the drained messages. */
  readonly transcript: readonly KodaXMessage[];
  /** Non-synthetic messages that will share the same next request. */
  readonly pendingMessages: readonly KodaXMessage[];
}

export type EnvelopeAggregateEnforcer = (
  fragments: readonly string[],
  context?: EnvelopeAggregateCapacityContext,
) => readonly string[] | Promise<readonly string[]>;
