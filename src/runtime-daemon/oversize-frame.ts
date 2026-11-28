import { emitKodaXDiagnostic } from '@kodax-ai/agent';

import {
  createRuntimeDaemonErrorResponse,
  createRuntimeDaemonNotification,
  type RuntimeDaemonFrame,
} from './protocol.js';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/**
 * What to send instead of a frame the client could not read. A response becomes an error for its own
 * request. A dropped notification tells its subscription to read the state again; others are only logged.
 */
export function replaceOversizedFrame(
  frame: RuntimeDaemonFrame,
  requestMethod: string | undefined,
  bytes: number,
  limit: number,
): RuntimeDaemonFrame | undefined {
  const method = frame.kind === 'notification' ? frame.method : requestMethod;
  const message = `Runtime daemon ${frame.kind === 'notification' ? 'notification' : 'response'} for ${method} is ${bytes} bytes, over the ${limit}-byte frame limit.`;
  const fields = largestFieldBytes(frame.kind === 'notification' ? frame.params : frame.kind === 'response' ? frame.result : undefined);
  emitKodaXDiagnostic({ source: 'runtime.daemon.transport', level: 'warn', message, detail: { method, bytes, limit, fields } });
  if (frame.kind === 'response' || frame.kind === 'error') {
    return createRuntimeDaemonErrorResponse({ code: 'response_too_large', message, data: { method, bytes, limit, fields } }, frame.id);
  }
  if (frame.kind !== 'notification') return undefined;
  const subscriptionId = asRecord(frame.params)?.subscriptionId;
  if (typeof subscriptionId !== 'string') return undefined;
  // A view is a full replacement, so the next one restores the subscription.
  if (frame.method === 'session.view') {
    return createRuntimeDaemonNotification('session.view', { subscriptionId, status: { state: 'interrupted' } });
  }
  return createRuntimeDaemonNotification('subscription.error', { subscriptionId, message });
}

/** Byte sizes of the largest fields up to three levels deep, largest first, so a report names what was oversized. */
function largestFieldBytes(value: unknown): Record<string, number> {
  const sizes: [string, number][] = [];
  const visit = (node: unknown, prefix: string, depth: number): void => {
    for (const [key, child] of Object.entries(asRecord(node) ?? {})) {
      const name = prefix + key;
      sizes.push([name, Buffer.byteLength(JSON.stringify(child) ?? '', 'utf8')]);
      if (depth > 1) visit(child, `${name}.`, depth - 1);
    }
  };
  visit(value, '', 3);
  return Object.fromEntries(sizes.sort((a, b) => b[1] - a[1]).slice(0, 8));
}
