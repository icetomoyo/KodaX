import { RUNTIME_LEGACY_LINEAGE_FALLBACK_TIMESTAMP } from './limits.js';
import type { createSessionLineage } from '@kodax-ai/agent';
import type { KodaXMessage } from '@kodax-ai/coding';
import { createHash } from 'node:crypto';

export function createDeterministicRuntimeLegacyLineage(
  sessionId: string,
  sourceRevision: string,
  messages: readonly KodaXMessage[],
): ReturnType<typeof createSessionLineage> {
  let parentId: string | null = null;
  const entries: ReturnType<typeof createSessionLineage>["entries"] = messages.map(
    (message, index) => {
      const identity = createHash("sha256")
        .update("kodax-runtime-legacy-lineage-v1\0")
        .update(`${sessionId}\0${sourceRevision}\0${index}:`)
        .update(JSON.stringify(message))
        .digest("hex")
        .slice(0, 12);
      const id = `entry_${identity}`;
      const entry = {
        type: "message" as const,
        id,
        parentId,
        logicalId: id,
        timestamp: message.timestamp ?? RUNTIME_LEGACY_LINEAGE_FALLBACK_TIMESTAMP,
        message: structuredClone(message),
      };
      parentId = id;
      return entry;
    },
  );
  return { version: 2, activeEntryId: parentId, entries };
}
