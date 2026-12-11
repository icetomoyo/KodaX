import { createHash } from 'node:crypto';

export interface MemoryContextIdentity {
  /** Explicit owner home for durable runtime state; never persisted in review envelopes. */
  readonly configHome?: string;
  readonly tenantId: string;
  readonly workspaceId?: string;
  readonly userId?: string;
  readonly agentId: string;
  readonly projectId?: string;
  readonly sessionId: string;
}

export function hashMemoryIdentityComponent(kind: string, canonicalId: string): string {
  if (canonicalId.length === 0) {
    throw new Error(`${kind} identity must not be empty`);
  }
  return createHash('sha256').update(`${kind}\0${canonicalId}`).digest('hex');
}
