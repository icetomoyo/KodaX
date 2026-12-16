import {
  computeSkillRevision,
  type NormalizedSkillTarget,
  type Skill,
  type SkillCandidate,
  type SkillRegistry,
} from '@kodax-ai/agent';

export interface LoadedExactSkillCandidate {
  readonly status: 'ready';
  readonly candidate: SkillCandidate;
  readonly skill: Skill;
  readonly revision: string;
  readonly target: NormalizedSkillTarget;
}

export type ExactSkillCandidateLookupOutcome =
  | LoadedExactSkillCandidate
  | { readonly status: 'not_found' }
  | { readonly status: 'ambiguous' }
  | { readonly status: 'unavailable'; readonly candidateKey?: string; readonly cause?: unknown };

/**
 * Shared exact-skill lookup, candidate load, and length-prefixed revision calculation
 * used by both `skill.resolve` and `input.submit({ skill })`.
 */
export async function loadExactSkillCandidate(
  registry: SkillRegistry,
  target: NormalizedSkillTarget,
): Promise<ExactSkillCandidateLookupOutcome> {
  const lookup = registry.findExact({
    origin: target.origin,
    ...(target.provider !== undefined ? { provider: target.provider } : {}),
    key: target.key,
  });

  if (lookup.status === 'ambiguous') {
    return { status: 'ambiguous' };
  }
  if (registry.isScopeIncomplete(target.origin, target.provider)) {
    return { status: 'unavailable' };
  }
  if (lookup.status === 'not_found') {
    return { status: 'not_found' };
  }

  const { candidate } = lookup;
  try {
    const skill = await registry.loadCandidate(candidate);
    const revision = await computeSkillRevision(skill, {
      origin: candidate.origin,
      ...(candidate.provider !== undefined ? { providerId: candidate.provider } : {}),
      key: candidate.key,
    });
    const resolvedTarget: NormalizedSkillTarget = {
      kind: 'skill',
      origin: candidate.origin,
      ...(candidate.provider !== undefined ? { provider: candidate.provider } : {}),
      key: candidate.key,
    };
    return { status: 'ready', candidate, skill, revision, target: resolvedTarget };
  } catch (cause: unknown) {
    return { status: 'unavailable', candidateKey: candidate.key, cause };
  }
}
