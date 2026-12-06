import { describe, expect, it } from 'vitest';
import { countTokens } from '@kodax-ai/agent';

import type { ManagedMutationTracker } from '../../../types.js';
import {
  composeEphemeralSuffixes,
  consumeCodeCraftReflectionSuffix,
  isCraftReflectionEnabled,
} from './craft-reflection.js';

function makeTracker(overrides?: Partial<ManagedMutationTracker>): ManagedMutationTracker {
  return {
    files: new Map<string, number>(),
    totalOps: 0,
    riskyShellOps: 0,
    ...overrides,
  };
}

describe('craft-reflection L1 Fact-First ephemeral suffix (FEATURE_335 T04)', () => {
  describe('isCraftReflectionEnabled', () => {
    it.each(['none', 'minimal', 'low'] as const)(
      'disables reflection when effort is %s (ADR-042)',
      (effort) => {
        expect(isCraftReflectionEnabled({ effort })).toBe(false);
      },
    );

    it.each(['medium', 'high', 'xhigh', 'max', 'auto', undefined] as const)(
      'enables reflection when effort is %s',
      (effort) => {
        expect(isCraftReflectionEnabled({ effort })).toBe(true);
      },
    );

    it('disables reflection when kodaxGuidance is omitted regardless of effort', () => {
      expect(isCraftReflectionEnabled({ effort: 'high', omitKodaxGuidance: true })).toBe(false);
      expect(isCraftReflectionEnabled({ effort: undefined, omitKodaxGuidance: true })).toBe(false);
    });
  });

  describe('consumeCodeCraftReflectionSuffix', () => {
    it('returns undefined on Turn 1 / empty tracker (zero Turn-1 cost)', () => {
      const tracker = makeTracker();
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'medium' })).toBeUndefined();
      expect(tracker.reflectionInjected).toBeUndefined();
    });

    it('returns undefined for trivial edits below both thresholds (< 3 files and < 100 lines)', () => {
      const tracker = makeTracker({
        files: new Map([
          ['src/a.ts', 20],
          ['src/b.ts', 30],
        ]),
        totalOps: 2,
      });
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'high' })).toBeUndefined();
      expect(tracker.reflectionInjected).toBeUndefined();
    });

    it('fires once when >= 3 files are modified and latches reflectionInjected', () => {
      const tracker = makeTracker({
        files: new Map([
          ['src/a.ts', 10],
          ['src/b.ts', 12],
          ['src/c.ts', 8],
        ]),
        totalOps: 3,
      });

      const first = consumeCodeCraftReflectionSuffix({ tracker, effort: 'medium' });
      expect(first).toBeDefined();
      expect(first!.content).toContain('[Change Fact: 3 files modified, ~30 lines touched]');
      expect(first!.content).not.toContain('script_exec');
      expect(first!.content).not.toContain('created');
      expect(first!.content).toMatch(/contract/i);
      expect(tracker.reflectionInjected).toBe(true);

      // One-shot idempotency: subsequent calls never repeat even after additional mutations.
      tracker.files.set('src/d.ts', 90);
      tracker.totalOps += 1;
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'medium' })).toBeUndefined();
    });

    it('fires on a single file when >= 100 lines are touched and uses singular file wording', () => {
      const tracker = makeTracker({
        files: new Map([['src/large.ts', 120]]),
        totalOps: 1,
      });

      const suffix = consumeCodeCraftReflectionSuffix({ tracker, effort: undefined });
      expect(suffix).toBeDefined();
      expect(suffix!.content).toContain('[Change Fact: 1 file modified, ~120 lines touched]');
      expect(tracker.reflectionInjected).toBe(true);
    });

    it('includes created file count when newly created files are tracked', () => {
      const tracker = makeTracker({
        files: new Map([
          ['src/a.ts', 15],
          ['src/b.ts', 20],
          ['src/c.ts', 25],
        ]),
        createdFiles: new Set(['/repo/src/b.ts', '/repo/src/c.ts']),
        totalOps: 3,
      });

      const suffix = consumeCodeCraftReflectionSuffix({ tracker, effort: 'auto' });
      expect(suffix).toBeDefined();
      expect(suffix!.content).toContain('[Change Fact: 3 files modified (2 created), ~60 lines touched]');
    });

    it('uses script_exec holistic diff wording when mutations occurred via script_exec', () => {
      const tracker = makeTracker({
        files: new Map([
          ['src/a.ts', 10],
          ['src/b.ts', 10],
          ['src/c.ts', 10],
        ]),
        createdFiles: new Set(['/repo/src/a.ts']),
        viaScript: true,
        totalOps: 3,
      });

      const suffix = consumeCodeCraftReflectionSuffix({ tracker, effort: 'medium' });
      expect(suffix).toBeDefined();
      expect(suffix!.content).toContain('[Change Fact: 3 files modified (1 created), ~30 lines touched; batch-edited in script_exec]');
      expect(suffix!.content).toMatch(/full diff/i);
    });

    it('stays within the ~60-90 token Fact-First budget for both direct and script variants', () => {
      const directTracker = makeTracker({
        files: new Map([
          ['a.ts', 40],
          ['b.ts', 50],
          ['c.ts', 50],
        ]),
        createdFiles: new Set(['/repo/c.ts']),
        totalOps: 3,
      });
      const scriptTracker = makeTracker({
        files: new Map([
          ['a.ts', 40],
          ['b.ts', 50],
          ['c.ts', 50],
        ]),
        createdFiles: new Set(['/repo/c.ts']),
        viaScript: true,
        totalOps: 3,
      });

      const directSuffix = consumeCodeCraftReflectionSuffix({ tracker: directTracker, effort: 'medium' })!;
      const scriptSuffix = consumeCodeCraftReflectionSuffix({ tracker: scriptTracker, effort: 'medium' })!;
      const directTokens = countTokens(directSuffix.content);
      const scriptTokens = countTokens(scriptSuffix.content);

      expect(directTokens).toBeGreaterThanOrEqual(50);
      expect(directTokens).toBeLessThanOrEqual(95);
      expect(scriptTokens).toBeGreaterThanOrEqual(60);
      expect(scriptTokens).toBeLessThanOrEqual(95);
    });

    it('does not fire or latch when effort is low/minimal/none or kodaxGuidance is omitted', () => {
      const tracker = makeTracker({
        files: new Map([
          ['a.ts', 40],
          ['b.ts', 40],
          ['c.ts', 40],
        ]),
        totalOps: 3,
      });

      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'low' })).toBeUndefined();
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'minimal' })).toBeUndefined();
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'none' })).toBeUndefined();
      expect(consumeCodeCraftReflectionSuffix({ tracker, effort: 'high', omitKodaxGuidance: true })).toBeUndefined();
      expect(tracker.reflectionInjected).toBeUndefined();
    });
  });

  describe('composeEphemeralSuffixes', () => {
    it('returns undefined when no non-empty suffixes are present', () => {
      expect(composeEphemeralSuffixes(undefined, { content: '   ' }, undefined)).toBeUndefined();
    });

    it('joins multiple non-empty ephemeral suffixes cleanly', () => {
      expect(
        composeEphemeralSuffixes(
          { content: '[Memory cue]' },
          undefined,
          { content: '[Change Fact: 3 files modified, ~120 lines touched]' },
        ),
      ).toEqual({
        content: '[Memory cue]\n\n[Change Fact: 3 files modified, ~120 lines touched]',
      });
    });
  });
});
