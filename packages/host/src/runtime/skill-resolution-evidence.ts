/**
 * Bounded in-memory Skill resolution evidence store (FEATURE_344 S02).
 *
 * Tokens are opaque 256-bit random values (`skv1_<base64url>`), never persisted
 * across Host restarts, and confer zero authorization on their own.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  BUILTIN_SKILL_PROVIDER_ID,
  isValidExtensionProviderId,
  type SkillOrigin,
} from '@kodax-ai/agent';

export const DEFAULT_SKILL_EVIDENCE_MAX_ENTRIES = 1_024;
export const DEFAULT_SKILL_EVIDENCE_TTL_MS = 5 * 60 * 1_000;

const SKILL_KEY_PATTERN = /^[^\s\x00-\x1f\x7f-\x9f]{1,128}$/;

export interface SkillTargetInput {
  readonly kind: 'skill';
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export interface NormalizedSkillTarget {
  readonly kind: 'skill';
  readonly origin: SkillOrigin;
  readonly provider?: string;
  readonly key: string;
}

export interface SkillResolutionEvidenceRecord {
  readonly token: string;
  readonly hostId: string;
  readonly sessionId: string;
  readonly principalId: string;
  readonly subject?: string;
  readonly target: NormalizedSkillTarget;
  readonly canonicalSkillRoot: string;
  readonly revision: string;
  readonly registrationGeneration?: number;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface SkillEvidenceIssueInput {
  readonly sessionId: string;
  readonly principalId: string;
  readonly subject?: string;
  readonly target: SkillTargetInput;
  readonly canonicalSkillRoot: string;
  readonly revision: string;
  readonly registrationGeneration?: number;
}

export interface SkillEvidenceIssued {
  readonly evidence: string;
  readonly expiresAt: number;
  readonly record: SkillResolutionEvidenceRecord;
}

export interface SkillEvidenceLiveCheck {
  readonly canonicalSkillRoot: string;
  readonly revision: string;
  readonly registrationGeneration?: number;
}

export interface SkillEvidenceVerifyInput {
  readonly evidence: string;
  readonly sessionId: string;
  readonly principalId: string;
  readonly subject?: string;
  readonly target: SkillTargetInput;
  readonly live?: SkillEvidenceLiveCheck;
}

export type SkillEvidenceVerifyFailureReason =
  | 'skill_evidence_expired'
  | 'skill_evidence_mismatch'
  | 'skill_revision_changed'
  | 'skill_registration_changed';

export type SkillEvidenceVerifyResult =
  | { readonly ok: true; readonly record: SkillResolutionEvidenceRecord }
  | { readonly ok: false; readonly reason: SkillEvidenceVerifyFailureReason };

export interface SkillResolutionEvidenceStore {
  issue(input: SkillEvidenceIssueInput): SkillEvidenceIssued;
  lookup(token: string): SkillResolutionEvidenceRecord | undefined;
  verify(input: SkillEvidenceVerifyInput): SkillEvidenceVerifyResult;
  releaseSession(sessionId: string): void;
  clear(): void;
  readonly size: number;
}

export interface SkillResolutionEvidenceStoreOptions {
  readonly hostId: string;
  readonly maxEntries?: number;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

function invalidTargetError(message: string): Error & { readonly code: 'invalid_params' } {
  return Object.assign(new Error(message), { code: 'invalid_params' as const });
}

/**
 * Validates and normalizes a Skill target (`builtin` normalizes omitted `provider`
 * to `'kodax.builtin'`; `extension` requires a non-reserved valid `provider`;
 * `user` / `project` / `session` forbid `provider`).
 */
export function normalizeSkillTarget(target: SkillTargetInput): NormalizedSkillTarget {
  if (target.kind !== 'skill') {
    throw invalidTargetError('Skill target kind must be "skill".');
  }
  if (!SKILL_KEY_PATTERN.test(target.key)) {
    throw invalidTargetError('Skill target key must be 1..128 characters with no whitespace or control characters.');
  }
  if (target.origin === 'builtin') {
    if (target.provider !== undefined && target.provider !== BUILTIN_SKILL_PROVIDER_ID) {
      throw invalidTargetError(`builtin skill targets must omit provider or use "${BUILTIN_SKILL_PROVIDER_ID}".`);
    }
    return {
      kind: 'skill',
      origin: 'builtin',
      provider: BUILTIN_SKILL_PROVIDER_ID,
      key: target.key,
    };
  }
  if (target.origin === 'extension') {
    if (!isValidExtensionProviderId(target.provider)) {
      throw invalidTargetError(`extension skill targets require a valid non-reserved provider (not "${BUILTIN_SKILL_PROVIDER_ID}").`);
    }
    return {
      kind: 'skill',
      origin: 'extension',
      provider: target.provider,
      key: target.key,
    };
  }
  if (target.origin === 'user' || target.origin === 'project' || target.origin === 'session') {
    if (target.provider !== undefined) {
      throw invalidTargetError(`${target.origin} skill targets must not specify provider.`);
    }
    return {
      kind: 'skill',
      origin: target.origin,
      key: target.key,
    };
  }
  throw invalidTargetError(`Unsupported skill origin: ${String(target.origin)}.`);
}

export function sameSkillTarget(left: NormalizedSkillTarget, right: NormalizedSkillTarget): boolean {
  return (
    left.kind === right.kind
    && left.origin === right.origin
    && left.provider === right.provider
    && left.key === right.key
  );
}

function comparableCanonicalPath(value: string): string {
  const normalized = path.resolve(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function createSkillResolutionEvidenceStore(
  options: SkillResolutionEvidenceStoreOptions,
): SkillResolutionEvidenceStore {
  const hostId = options.hostId;
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? DEFAULT_SKILL_EVIDENCE_MAX_ENTRIES));
  const ttlMs = Math.max(1, Math.floor(options.ttlMs ?? DEFAULT_SKILL_EVIDENCE_TTL_MS));
  const now = options.now ?? (() => Date.now());
  const entries = new Map<string, SkillResolutionEvidenceRecord>();

  const purgeExpired = (currentTime: number): void => {
    for (const [token, record] of entries) {
      if (currentTime >= record.expiresAt) {
        entries.delete(token);
      }
    }
  };

  const evictIfFull = (): void => {
    while (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };

  const getActive = (token: string, currentTime: number): SkillResolutionEvidenceRecord | undefined => {
    const record = entries.get(token);
    if (record === undefined) return undefined;
    if (currentTime >= record.expiresAt) {
      entries.delete(token);
      return undefined;
    }
    return record;
  };

  return {
    issue(input) {
      const currentTime = now();
      purgeExpired(currentTime);
      evictIfFull();

      const target = normalizeSkillTarget(input.target);
      const token = `skv1_${randomBytes(32).toString('base64url')}`;
      const expiresAt = currentTime + ttlMs;
      const record: SkillResolutionEvidenceRecord = {
        token,
        hostId,
        sessionId: input.sessionId,
        principalId: input.principalId,
        ...(input.subject !== undefined ? { subject: input.subject } : {}),
        target,
        canonicalSkillRoot: input.canonicalSkillRoot,
        revision: input.revision,
        ...(input.registrationGeneration !== undefined
          ? { registrationGeneration: input.registrationGeneration }
          : {}),
        createdAt: currentTime,
        expiresAt,
      };
      entries.set(token, record);
      return { evidence: token, expiresAt, record };
    },

    lookup(token) {
      return getActive(token, now());
    },

    verify(input) {
      const record = getActive(input.evidence, now());
      if (record === undefined) {
        return { ok: false, reason: 'skill_evidence_expired' };
      }

      let normalizedTarget: NormalizedSkillTarget;
      try {
        normalizedTarget = normalizeSkillTarget(input.target);
      } catch {
        return { ok: false, reason: 'skill_evidence_mismatch' };
      }

      if (
        record.hostId !== hostId
        || record.sessionId !== input.sessionId
        || record.principalId !== input.principalId
        || record.subject !== input.subject
        || !sameSkillTarget(record.target, normalizedTarget)
      ) {
        return { ok: false, reason: 'skill_evidence_mismatch' };
      }

      if (input.live !== undefined) {
        if (record.registrationGeneration !== input.live.registrationGeneration) {
          return { ok: false, reason: 'skill_registration_changed' };
        }
        if (comparableCanonicalPath(record.canonicalSkillRoot) !== comparableCanonicalPath(input.live.canonicalSkillRoot)) {
          return { ok: false, reason: 'skill_registration_changed' };
        }
        if (record.revision !== input.live.revision) {
          return { ok: false, reason: 'skill_revision_changed' };
        }
      }

      return { ok: true, record };
    },

    releaseSession(sessionId) {
      for (const [token, record] of entries) {
        if (record.sessionId === sessionId) {
          entries.delete(token);
        }
      }
    },

    clear() {
      entries.clear();
    },

    get size() {
      return entries.size;
    },
  };
}
