import { parseRuntimePermissionMatcher } from '../runtime-permission-scope.js';
import type { RuntimePermissionGrant } from './types.js';
import { isRecord } from './validation.js';

export function parseRuntimePermissionGrant(value: unknown): RuntimePermissionGrant {
  if (!isRecord(value) || !isRecord(value.scope)) {
    throw new Error("invalid permission grant");
  }
  const toolName = value.scope.toolName;
  const sessionId = value.scope.sessionId;
  const matcher = value.scope.matcher;
  const persistence = value.persistence;
  const label = value.label;
  const sourcePermissionId = value.sourcePermissionId;
  if (
    typeof value.id !== "string" ||
    typeof value.createdAt !== "string" ||
    (toolName !== undefined && typeof toolName !== "string") ||
    (sessionId !== undefined && typeof sessionId !== "string") ||
    (persistence !== undefined &&
      persistence !== "session" &&
      persistence !== "persistent") ||
    (label !== undefined && typeof label !== "string") ||
    (sourcePermissionId !== undefined && typeof sourcePermissionId !== "string")
  ) {
    throw new Error("invalid permission grant");
  }
  return {
    id: value.id,
    createdAt: value.createdAt,
    persistence: persistence ?? "persistent",
    ...(label !== undefined ? { label } : {}),
    ...(sourcePermissionId !== undefined ? { sourcePermissionId } : {}),
    scope: {
      ...(toolName !== undefined ? { toolName } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(matcher !== undefined
        ? { matcher: parseRuntimePermissionMatcher(matcher) }
        : {}),
    },
  };
}
