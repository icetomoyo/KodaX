import { describe, expect, it } from 'vitest';
import { countTokens } from '@kodax-ai/agent';

import type { ManagedMutationTracker, ResearchEvidenceTracker } from '../../../types.js';
import {
  composeEphemeralSuffixes,
  consumeCodeCraftReflectionSuffix,
  consumeResearchEvidenceReflectionSuffix,
  createResearchEvidenceTracker,
  isCraftReflectionEnabled,
  recordResearchEvidenceForTool,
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

describe('research evidence-gap L1 Fact-First ephemeral suffix (FEATURE_335 T05)', () => {
  function makeEvidenceTracker(overrides?: Partial<ResearchEvidenceTracker>): ResearchEvidenceTracker {
    return {
      ...createResearchEvidenceTracker(),
      ...overrides,
    };
  }

  it('returns undefined on Turn 1 / empty tracker and ignores error tool results', () => {
    const tracker = createResearchEvidenceTracker();
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' })).toBeUndefined();

    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'failed search' },
      content: '[Tool Error] web_search: network timeout',
      isError: true,
    });
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'single ok search' },
      content: 'Retrieval result for web_search\nFound 3 results.',
      isError: false,
    });
    expect(tracker.webSearchCount).toBe(1);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' })).toBeUndefined();
    expect(tracker.reflectionInjected).toBeUndefined();
  });

  it('triggers once after >= 2 web_search calls with 0 full primary fetches and latches one-shot', () => {
    const tracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'q1' },
      content: 'Retrieval result for web_search\nFound 3 results.',
      isError: false,
    });
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'q2' },
      content: 'Retrieval result for web_search\nFound 2 results.',
      isError: false,
    });

    const first = consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' });
    expect(first).toBeDefined();
    expect(first!.content).toContain('[Evidence Fact: 2 web searches, 0 full primary fetches]');
    expect(first!.content).toMatch(/primary sources/i);
    expect(tracker.reflectionInjected).toBe(true);

    // One-shot: never repeats on further searches.
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'q3' },
      content: 'Retrieval result for web_search\nFound 4 results.',
      isError: false,
    });
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'high' })).toBeUndefined();
  });

  it('clears search-only gap when a full 2xx web_fetch arrives (non-2xx does not clear)', () => {
    const tracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'q1' },
      content: 'ok',
    });
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'q2' },
      content: 'ok',
    });
    // Non-2xx fetch must NOT count as a full primary fetch.
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_fetch',
      input: { url: 'https://example.com/missing' },
      content: 'Fetched https://example.com/missing with non-success status 404.',
      isError: true,
      metadata: { url: 'https://example.com/missing', statusCode: 404 },
    });
    expect(tracker.webFetchFullCount).toBe(0);

    // Full 200 fetch clears the gap.
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_fetch',
      input: { url: 'https://example.com/spec' },
      content: 'Retrieval result for web_fetch\nFetched https://example.com/spec (200).\nFull body.',
      isError: false,
      metadata: { url: 'https://example.com/spec', statusCode: 200 },
    });
    expect(tracker.webFetchFullCount).toBe(1);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' })).toBeUndefined();
  });

  it('triggers on a truncated web_fetch ([SOURCE_INCOMPLETE) and clears when re-fetched in full', () => {
    const tracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_fetch',
      input: { url: 'https://example.com/large' },
      content: '[SOURCE_INCOMPLETE: response exceeded the 512 KiB network acquisition safety limit.] Fetched...',
      isError: false,
      metadata: { url: 'https://example.com/large', statusCode: 200 },
    });
    expect(tracker.webFetchFullCount).toBe(0);
    expect(tracker.incompleteSources.has('https://example.com/large')).toBe(true);

    // Re-fetching the same URL cleanly clears incompleteSources.
    const clearedTracker = makeEvidenceTracker({
      incompleteSources: new Set(tracker.incompleteSources),
      incompleteWebFetches: new Set(tracker.incompleteWebFetches),
    });
    recordResearchEvidenceForTool(clearedTracker, {
      toolName: 'web_fetch',
      input: { url: 'https://example.com/large' },
      content: 'Retrieval result for web_fetch\nFetched https://example.com/large (200).\nComplete.',
      isError: false,
      metadata: { url: 'https://example.com/large', statusCode: 200 },
    });
    expect(clearedTracker.incompleteSources.size).toBe(0);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker: clearedTracker, effort: 'medium' })).toBeUndefined();

    // Uncleared truncated fetch triggers immediately.
    const suffix = consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' });
    expect(suffix).toBeDefined();
    expect(suffix!.content).toContain('[Evidence Fact: 1 source truncated/partially read]');
  });

  it('marks truncated web_search ([SOURCE_INCOMPLETE) in incompleteSources alongside webSearchCount', () => {
    const tracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'large result set' },
      content: '[SOURCE_INCOMPLETE: response exceeded the 256 KiB network acquisition safety limit.] Found 5 results.',
      isError: false,
    });
    expect(tracker.webSearchCount).toBe(1);
    expect(tracker.incompleteSources.has('web_search:large result set')).toBe(true);

    // Second search + full fetch still retains the truncated web_search source until cleared.
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_search',
      input: { query: 'follow-up query' },
      content: 'Found 3 results.',
      isError: false,
    });
    recordResearchEvidenceForTool(tracker, {
      toolName: 'web_fetch',
      input: { url: 'https://example.com/primary' },
      content: 'Full primary doc.',
      isError: false,
      metadata: { url: 'https://example.com/primary', statusCode: 200 },
    });
    expect(tracker.webSearchCount).toBe(2);
    expect(tracker.webFetchFullCount).toBe(1);

    const suffix = consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' });
    expect(suffix).toBeDefined();
    expect(suffix!.content).toContain('[Evidence Fact: 1 source truncated/partially read]');

    // A clean re-run of the same query clears the incomplete marker.
    const clearedTracker = makeEvidenceTracker({
      webSearchCount: 1,
      incompleteSources: new Set(['web_search:large result set']),
    });
    recordResearchEvidenceForTool(clearedTracker, {
      toolName: 'web_search',
      input: { query: 'large result set' },
      content: 'Found 5 results.',
      isError: false,
    });
    expect(clearedTracker.incompleteSources.size).toBe(0);
  });

  it('avoids false positives on routine partial code reads and single-file preview reads', () => {
    const codeTracker = createResearchEvidenceTracker();
    for (const file of ['src/a.ts', 'src/b.ts', 'src/c.py']) {
      recordResearchEvidenceForTool(codeTracker, {
        toolName: 'read',
        input: { path: file, offset: 1, limit: 50 },
        content: '1\tconst x = 1;\n\n[Showing lines 1-50. Use offset=51 limit=50 to continue.]',
        cwd: '/repo',
      });
    }
    expect(codeTracker.incompleteSources.size).toBe(0);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker: codeTracker, effort: 'high' })).toBeUndefined();

    // Single partial read of a data file does not prematurely nag before Page 2.
    const singleDataReadTracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(singleDataReadTracker, {
      toolName: 'read',
      input: { path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 },
      content: '1\t{"a":1}\n\n[Showing lines 1-30. Use offset=31 limit=30 to continue.]',
      cwd: '/repo',
    });
    expect(singleDataReadTracker.incompleteSources.size).toBe(1);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker: singleDataReadTracker, effort: 'high' })).toBeUndefined();
  });

  it('triggers on uncompleted data-file partial read in multi-source runs and clears on full or EOF read', () => {
    const tracker = createResearchEvidenceTracker();
    recordResearchEvidenceForTool(tracker, {
      toolName: 'read',
      input: { path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 },
      content: '1\t{"a":1}\n\n[Showing lines 1-30. Use offset=31 limit=30 to continue.]',
      cwd: '/repo',
      data: { kind: 'text', complete: false, next: { offset: 31, limit: 30, line_offset: 0 } },
      viaScript: true,
    });
    recordResearchEvidenceForTool(tracker, {
      toolName: 'read',
      input: { path: 'data/metrics-daily.csv' },
      content: '1\tdate,uptime\n\n[End of file - 8 lines total]',
      cwd: '/repo',
      data: { kind: 'text', complete: true },
      viaScript: true,
    });
    // Dedup cache stub must not falsely clear the incomplete file.
    recordResearchEvidenceForTool(tracker, {
      toolName: 'read',
      input: { path: 'data/alerts-week48.jsonl', offset: 1, limit: 30 },
      content: '[Read Cache] /repo/data/alerts-week48.jsonl is unchanged since you read it earlier in this task (offset=1, limit=30).',
      cwd: '/repo',
    });
    expect(tracker.incompleteSources.size).toBe(1);

    // Continuation read reaching EOF clears the file.
    const pagedToEof = makeEvidenceTracker({
      totalReads: tracker.totalReads,
      incompleteSources: new Set(tracker.incompleteSources),
    });
    recordResearchEvidenceForTool(pagedToEof, {
      toolName: 'read',
      input: { path: './data/alerts-week48.jsonl', offset: 31, limit: 30 },
      content: '31\t{"a":31}\n\n[End of file - 48 lines total]',
      cwd: '/repo',
      data: { kind: 'text', complete: false },
      viaScript: true,
    });
    expect(pagedToEof.incompleteSources.size).toBe(0);
    expect(consumeResearchEvidenceReflectionSuffix({ tracker: pagedToEof, effort: 'medium' })).toBeUndefined();

    // Without completion, suffix fires.
    const suffix = consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'medium' });
    expect(suffix).toBeDefined();
    expect(suffix!.content).toContain('[Evidence Fact: 1 source truncated/partially read]');
  });

  it('respects shared T04 effort and omitKodaxGuidance gates without latching', () => {
    const tracker = makeEvidenceTracker({ webSearchCount: 3, webFetchFullCount: 0 });
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'low' })).toBeUndefined();
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'minimal' })).toBeUndefined();
    expect(consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'none' })).toBeUndefined();
    expect(
      consumeResearchEvidenceReflectionSuffix({ tracker, effort: 'high', omitKodaxGuidance: true }),
    ).toBeUndefined();
    expect(tracker.reflectionInjected).toBeUndefined();
  });

  it('stays within the ~50-75 token Fact-First budget and composes cleanly with code-change suffix', () => {
    const searchOnly = makeEvidenceTracker({ webSearchCount: 2, webFetchFullCount: 0 });
    const truncatedOnly = makeEvidenceTracker({
      incompleteSources: new Set(['https://example.com/huge']),
      incompleteWebFetches: new Set(['https://example.com/huge']),
    });
    const combined = makeEvidenceTracker({
      webSearchCount: 2,
      webFetchFullCount: 0,
      incompleteSources: new Set(['https://example.com/huge']),
      incompleteWebFetches: new Set(['https://example.com/huge']),
    });

    const searchSuffix = consumeResearchEvidenceReflectionSuffix({ tracker: searchOnly, effort: 'medium' })!;
    const truncatedSuffix = consumeResearchEvidenceReflectionSuffix({ tracker: truncatedOnly, effort: 'medium' })!;
    const combinedSuffix = consumeResearchEvidenceReflectionSuffix({ tracker: combined, effort: 'medium' })!;

    for (const suffix of [searchSuffix, truncatedSuffix, combinedSuffix]) {
      const tokens = countTokens(suffix.content);
      expect(tokens).toBeGreaterThanOrEqual(45);
      expect(tokens).toBeLessThanOrEqual(75);
    }
    expect(combinedSuffix.content).toContain(
      '[Evidence Fact: 2 web searches, 0 full primary fetches; 1 source truncated/partially read]',
    );

    const codeTracker = makeTracker({
      files: new Map([
        ['a.ts', 40],
        ['b.ts', 40],
        ['c.ts', 40],
      ]),
      totalOps: 3,
    });
    const codeSuffix = consumeCodeCraftReflectionSuffix({ tracker: codeTracker, effort: 'medium' });
    const merged = composeEphemeralSuffixes(codeSuffix, searchSuffix);
    expect(merged?.content).toContain('[Change Fact:');
    expect(merged?.content).toContain('[Evidence Fact:');
  });
});
