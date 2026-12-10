import { MAX_RUNTIME_TIMEOUT_MS } from './limits.js';

export function resolvePermissionTimeoutMs(
  expiresAt: string | undefined,
  fallbackMs: number,
): number {
  if (expiresAt === undefined) return fallbackMs;
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) return 1;
  return Math.min(
    MAX_RUNTIME_TIMEOUT_MS,
    Math.max(1, expiresAtMs - Date.now()),
  );
}

export function assertRuntimePermissionExpiresAt(expiresAt: string | undefined): void {
  if (expiresAt === undefined) return;
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error("permission request expiresAt must be a valid date.");
  }
  if (expiresAtMs - Date.now() > MAX_RUNTIME_TIMEOUT_MS) {
    throw new Error(
      `permission request expiresAt must be no more than ${MAX_RUNTIME_TIMEOUT_MS}ms in the future.`,
    );
  }
}

export function runtimeDeadlineReached(expiresAt: string | undefined): boolean {
  if (expiresAt === undefined) return false;
  const expiresAtMs = Date.parse(expiresAt);
  return Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now();
}
