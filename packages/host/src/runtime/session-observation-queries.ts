import { createRuntimeSessionDiagnosticsRecord } from './diagnostics.js';
import { createRuntimeResyncError, normalizeError } from './errors.js';
import { MAX_RUNTIME_OBSERVATION_HANDOFF_EVENTS } from './limits.js';
import type { RuntimeEvent, RuntimeObservationInvalidation, RuntimeSessionObservation, RuntimeSubscription } from './types.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';
import type { createSessionObservationSnapshot } from './session-observation-snapshot.js';
import type { RuntimeSessionOperations } from './session-service-deps.js';

interface ObservationsDependencies {
  readonly observation: ReturnType<typeof createSessionObservationSnapshot>;
}

export function createSessionObservationQueries(deps: Pick<RuntimeSessionServiceDeps,
  'bus' | 'ensureOpen' | 'identity'
>, owners: ObservationsDependencies): Pick<RuntimeSessionOperations,
  'observe' | 'diagnostics'
> {
  const { bus, ensureOpen, identity } = deps;
  const { captureDiagnosticBoundary, captureObservationSnapshot } = owners.observation;
  return {
    async observe(sessionId, listener, options) {
      ensureOpen();
      const pending: RuntimeEvent[] = [];
      let lastSeq: number | undefined;
      let closed = false;
      let live = false;
      let overflowed = false;
      let invalidated = false;
      let resolveInvalidated:
        | ((value: RuntimeObservationInvalidation) => void)
        | undefined;
      let runtimeCloseSubscription: RuntimeSubscription | undefined;
      let runtimeInvalidationSubscription: RuntimeSubscription | undefined;
      const invalidation = new Promise<RuntimeObservationInvalidation>(
        (resolve) => {
          resolveInvalidated = resolve;
        },
      );
      const invalidate = (
        reason: RuntimeObservationInvalidation["reason"],
        message: string,
      ): void => {
        if (closed || invalidated) return;
        invalidated = true;
        subscription.close();
        runtimeCloseSubscription?.close();
        runtimeInvalidationSubscription?.close();
        resolveInvalidated?.({
          code: "observation_invalidated",
          reason,
          runtimeId: identity.runtimeId,
          message,
        });
      };
      const deliver = (event: RuntimeEvent): void => {
        if (closed || invalidated) return;
        if (lastSeq !== undefined) {
          if (event.seq < lastSeq) {
            if (!live) return;
            invalidate(
              "event_order",
              `Session observation event order regressed from ${lastSeq} to ${event.seq}.`,
            );
            return;
          }
          if (event.seq === lastSeq) return;
        }
        lastSeq = event.seq;
        emit(event);
      };
      // Handoff events were published while the snapshot materialized, so the
      // snapshot's seq may already be at or past them. Snapshot consumers keep
      // the dedupe (the snapshot already reflects those events); event-stream
      // observers never read the snapshot and receive every handoff event.
      const deliverHandoff = (event: RuntimeEvent): void => {
        if (closed || invalidated) return;
        if (options?.deliverHandoffEvents !== true) {
          deliver(event);
          return;
        }
        if (lastSeq === undefined || event.seq > lastSeq) lastSeq = event.seq;
        emit(event);
      };
      const emit = (event: RuntimeEvent): void => {
        try {
          listener(event);
        } catch (error: unknown) {
          emitKodaXDiagnostic({
            source: "runtime.sessions.observe",
            level: "error",
            message: `Session observation listener failed for ${event.type}`,
            detail: normalizeError(error),
          });
          invalidate(
            "delivery_failed",
            `Session observation listener failed while delivering ${event.type}; discard local state and resync.`,
          );
        }
      };
      const subscription = bus.service.subscribe({ sessionId }, (event) => {
        if (!live) {
          if (pending.length >= MAX_RUNTIME_OBSERVATION_HANDOFF_EVENTS) {
            overflowed = true;
            invalidate(
              "event_overflow",
              "Session observation handoff overflowed; acquire a fresh snapshot.",
            );
            return;
          }
          pending.push(event);
        } else {
          deliver(event);
        }
      });
      runtimeCloseSubscription = bus.subscribeClose(() => {
        invalidate(
          "runtime_changed",
          "Runtime closed; discard the observation and resync after reconnecting.",
        );
      });
      runtimeInvalidationSubscription = bus.subscribeSessionInvalidation(
        sessionId,
        (message, reason) => invalidate(reason, message),
      );
      try {
        const snapshot = await captureObservationSnapshot(sessionId, options);
        if (overflowed) {
          throw createRuntimeResyncError(
            "Session observation handoff overflowed; acquire a fresh snapshot",
          );
        }
        lastSeq = snapshot.seq;
        const observation: RuntimeSessionObservation = {
          snapshot,
          invalidated: invalidation,
          close() {
            if (closed) return;
            closed = true;
            pending.length = 0;
            subscription.close();
            runtimeCloseSubscription?.close();
            runtimeInvalidationSubscription?.close();
          },
        };
        queueMicrotask(() => queueMicrotask(() => {
          if (closed || invalidated) return;
          while (pending.length > 0) {
            const batch = pending
              .splice(0)
              .sort((left, right) => left.seq - right.seq);
            for (const event of batch) deliverHandoff(event);
          }
          live = true;
        }));
        return observation;
      } catch (error: unknown) {
        closed = true;
        subscription.close();
        runtimeCloseSubscription?.close();
        runtimeInvalidationSubscription?.close();
        throw error;
      }
    },

    async diagnostics(input) {
      ensureOpen();
      const captureStartedAt = new Date().toISOString();
      const boundary = await captureDiagnosticBoundary(input);
      return createRuntimeSessionDiagnosticsRecord(
        identity,
        input,
        boundary,
        captureStartedAt,
      );
    },
  };
}
