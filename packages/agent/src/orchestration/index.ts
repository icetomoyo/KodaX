/**
 * Orchestration primitives for the agent runtime — generic fan-out
 * and steering surfaces.
 *
 * FEATURE_120 v0.7.39 Step 0 lifts the previously coding-private
 * orchestration utilities here so the `@kodax-ai/agent` package can be
 * consumed standalone for agent-framework workloads outside KodaX's
 * coding flavor (ADR-021).
 *
 * Module set (each module owns one concern):
 *   - `task-registry.ts` — in-flight child-task tracking + cleanup
 *   - `envelope-aggregate.ts` — size budget for drained Agent mail
 *   - `fan-out.ts` — generic fan-out helper
 */

export type {
  EnvelopeAggregateEnforcer,
  EnvelopeAggregateCapacityContext,
} from './envelope-aggregate.js';

export type {
  FanOutOutcome,
  FanOutProgressEvent,
  RunFanOutOptions,
  RunFanOutResult,
} from './fan-out.js';
export { runFanOut } from './fan-out.js';
