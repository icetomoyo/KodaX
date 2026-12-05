/**
 * Lightweight zero-dependency bridge for active `path:read` extension hooks.
 *
 * Kept separate from `extensions/runtime.ts` so file tools (`read.ts`,
 * `glob.ts`, `grep.ts`) can consult active `path:read` hooks without pulling
 * the full extension runtime or `@kodax-ai/agent` into bounded-heap paths or
 * creating static import cycles.
 */

export function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as { then?: unknown }).then === 'function'
  );
}

export interface PathReadBridgeContext {
  readonly sessionId?: string;
  readonly path: string;
  readonly kind: 'file' | 'directory';
}

export type PathReadBridgeVerdict = void | string | false;

export interface ActivePathReadBridge {
  readonly hasHandlers: () => boolean;
  readonly run: (
    payload: PathReadBridgeContext,
  ) => PathReadBridgeVerdict | Promise<PathReadBridgeVerdict>;
}

let activeBridge: ActivePathReadBridge | null = null;

export function registerActivePathReadBridge(bridge: ActivePathReadBridge | null): void {
  activeBridge = bridge;
}

export function hasActivePathReadHandlers(): boolean {
  return activeBridge !== null && activeBridge.hasHandlers();
}

export function invokeActivePathReadBridge(
  payload: PathReadBridgeContext,
): PathReadBridgeVerdict | Promise<PathReadBridgeVerdict> {
  return activeBridge ? activeBridge.run(payload) : undefined;
}
