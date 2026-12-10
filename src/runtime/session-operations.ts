import type { RuntimeSessionOperationGate } from './internal-types.js';

export function createRuntimeSessionOperationGate(): RuntimeSessionOperationGate {
  const tails = new Map<string, Promise<void>>();
  let closed = false;
  return {
    run<T>(sessionId: string, operation: () => Promise<T>): Promise<T> {
      if (closed) return Promise.reject(new Error("KodaX runtime is closed"));
      const previous = tails.get(sessionId) ?? Promise.resolve();
      const result = previous.then(operation);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(sessionId, tail);
      void tail.then(() => {
        if (tails.get(sessionId) === tail) tails.delete(sessionId);
      });
      return result;
    },
    async close() {
      closed = true;
      await Promise.all([...tails.values()]);
    },
  };
}
