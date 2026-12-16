import { describe, expect, it } from 'vitest';

import {
  createSkillResolutionEvidenceStore,
  DEFAULT_SKILL_EVIDENCE_MAX_ENTRIES,
  DEFAULT_SKILL_EVIDENCE_TTL_MS,
  normalizeSkillTarget,
  type NormalizedSkillTarget,
} from './skill-resolution-evidence.js';

describe('SkillResolutionEvidenceStore (FEATURE_344 S02)', () => {
  const extensionTarget: NormalizedSkillTarget = {
    kind: 'skill',
    origin: 'extension',
    provider: 'org.example.finance',
    key: 'expense-query',
  };

  it('issues opaque skv1_ 256-bit tokens bound to host, session, requester, target, root, revision, and generation', () => {
    let now = 1_700_000_000_000;
    const store = createSkillResolutionEvidenceStore({
      hostId: 'host-1',
      now: () => now,
    });

    const first = store.issue({
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'owner',
      target: extensionTarget,
      canonicalSkillRoot: '/skills/finance/expense-query',
      revision: 'sha256:' + 'a'.repeat(64),
      registrationGeneration: 3,
    });
    const second = store.issue({
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'owner',
      target: extensionTarget,
      canonicalSkillRoot: '/skills/finance/expense-query',
      revision: 'sha256:' + 'a'.repeat(64),
      registrationGeneration: 3,
    });

    expect(first.evidence).toMatch(/^skv1_[A-Za-z0-9_-]{43}$/);
    expect(second.evidence).toMatch(/^skv1_[A-Za-z0-9_-]{43}$/);
    expect(first.evidence).not.toBe(second.evidence);
    expect(first.expiresAt).toBe(now + DEFAULT_SKILL_EVIDENCE_TTL_MS);
    expect(first.record).toEqual({
      token: first.evidence,
      hostId: 'host-1',
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'owner',
      target: extensionTarget,
      canonicalSkillRoot: '/skills/finance/expense-query',
      revision: 'sha256:' + 'a'.repeat(64),
      registrationGeneration: 3,
      createdAt: now,
      expiresAt: now + DEFAULT_SKILL_EVIDENCE_TTL_MS,
    });
    expect(store.lookup(first.evidence)).toEqual(first.record);
  });

  it('normalizes omitted builtin provider to kodax.builtin', () => {
    const store = createSkillResolutionEvidenceStore({ hostId: 'host-1', now: () => 10_000 });
    expect(normalizeSkillTarget({ kind: 'skill', origin: 'builtin', key: 'code-review' })).toEqual({
      kind: 'skill',
      origin: 'builtin',
      provider: 'kodax.builtin',
      key: 'code-review',
    });

    const issued = store.issue({
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'owner',
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
      canonicalSkillRoot: '/builtin/code-review',
      revision: 'sha256:' + 'b'.repeat(64),
    });

    expect(issued.record.target.provider).toBe('kodax.builtin');
    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'owner',
      target: { kind: 'skill', origin: 'builtin', key: 'code-review' },
    })).toEqual({ ok: true, record: issued.record });
  });

  it('rejects expired, unknown, cross-session, cross-principal, cross-subject, and drifted evidence', () => {
    let now = 50_000;
    const store = createSkillResolutionEvidenceStore({
      hostId: 'host-1',
      ttlMs: 1_000,
      now: () => now,
    });

    const issued = store.issue({
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
      canonicalSkillRoot: '/ext/a/expense-query',
      revision: 'sha256:' + '1'.repeat(64),
      registrationGeneration: 5,
    });

    expect(store.verify({
      evidence: 'skv1_does_not_exist',
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
    })).toEqual({ ok: false, reason: 'skill_evidence_expired' });

    // Cross-session / cross-principal / cross-subject / different target
    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-2',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
    })).toEqual({ ok: false, reason: 'skill_evidence_mismatch' });

    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-b',
      subject: 'user-1',
      target: extensionTarget,
    })).toEqual({ ok: false, reason: 'skill_evidence_mismatch' });

    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-2',
      target: extensionTarget,
    })).toEqual({ ok: false, reason: 'skill_evidence_mismatch' });

    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: { ...extensionTarget, key: 'other-skill' },
    })).toEqual({ ok: false, reason: 'skill_evidence_mismatch' });

    // Live drift checks: generation, canonical root, revision
    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
      live: {
        canonicalSkillRoot: '/ext/a/expense-query',
        revision: 'sha256:' + '1'.repeat(64),
        registrationGeneration: 6,
      },
    })).toEqual({ ok: false, reason: 'skill_registration_changed' });

    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
      live: {
        canonicalSkillRoot: '/ext/b/expense-query',
        revision: 'sha256:' + '1'.repeat(64),
        registrationGeneration: 5,
      },
    })).toEqual({ ok: false, reason: 'skill_registration_changed' });

    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
      live: {
        canonicalSkillRoot: '/ext/a/expense-query',
        revision: 'sha256:' + '2'.repeat(64),
        registrationGeneration: 5,
      },
    })).toEqual({ ok: false, reason: 'skill_revision_changed' });

    // Exact live match succeeds
    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
      live: {
        canonicalSkillRoot: '/ext/a/expense-query',
        revision: 'sha256:' + '1'.repeat(64),
        registrationGeneration: 5,
      },
    })).toEqual({ ok: true, record: issued.record });

    // Expires at exact TTL boundary
    now += 1_000;
    expect(store.lookup(issued.evidence)).toBeUndefined();
    expect(store.verify({
      evidence: issued.evidence,
      sessionId: 'sess-1',
      principalId: 'client-a',
      subject: 'user-1',
      target: extensionTarget,
    })).toEqual({ ok: false, reason: 'skill_evidence_expired' });
  });

  it('enforces bounded capacity by purging expired entries first and evicting oldest entries FIFO', () => {
    expect(DEFAULT_SKILL_EVIDENCE_MAX_ENTRIES).toBe(1_024);
    expect(DEFAULT_SKILL_EVIDENCE_TTL_MS).toBe(5 * 60 * 1_000);

    let now = 1_000;
    const store = createSkillResolutionEvidenceStore({
      hostId: 'host-1',
      maxEntries: 3,
      ttlMs: 10_000,
      now: () => now,
    });

    const e1 = store.issue({
      sessionId: 'sess-1', principalId: 'p1', subject: 'owner',
      target: extensionTarget, canonicalSkillRoot: '/s1', revision: 'sha256:' + '1'.repeat(64),
    });
    now += 1;
    const e2 = store.issue({
      sessionId: 'sess-1', principalId: 'p1', subject: 'owner',
      target: extensionTarget, canonicalSkillRoot: '/s2', revision: 'sha256:' + '2'.repeat(64),
    });
    now += 1;
    const e3 = store.issue({
      sessionId: 'sess-2', principalId: 'p1', subject: 'owner',
      target: extensionTarget, canonicalSkillRoot: '/s3', revision: 'sha256:' + '3'.repeat(64),
    });
    now += 1;
    const e4 = store.issue({
      sessionId: 'sess-2', principalId: 'p1', subject: 'owner',
      target: extensionTarget, canonicalSkillRoot: '/s4', revision: 'sha256:' + '4'.repeat(64),
    });

    expect(store.size).toBe(3);
    expect(store.lookup(e1.evidence)).toBeUndefined();
    expect(store.lookup(e2.evidence)).toBeDefined();
    expect(store.lookup(e3.evidence)).toBeDefined();
    expect(store.lookup(e4.evidence)).toBeDefined();

    // Release one session removes only that session's records
    store.releaseSession('sess-2');
    expect(store.size).toBe(1);
    expect(store.lookup(e2.evidence)).toBeDefined();
    expect(store.lookup(e3.evidence)).toBeUndefined();
    expect(store.lookup(e4.evidence)).toBeUndefined();

    // Clear removes everything (Host shutdown)
    store.clear();
    expect(store.size).toBe(0);
    expect(store.lookup(e2.evidence)).toBeUndefined();
  });
});
