import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  buildStallSignalEnvelope,
  createStallDetector,
  stableStringify,
} from './stall-detector.js';

describe('FEATURE_178 (v0.7.42): L1 stall detector', () => {
  describe('stableStringify (key-order canonicalization)', () => {
    it('produces the same string regardless of object key order', () => {
      const a = stableStringify({ path: '/x', offset: 1, limit: 2000 });
      const b = stableStringify({ limit: 2000, path: '/x', offset: 1 });
      expect(a).toBe(b);
    });

    it('handles nested objects with stable ordering', () => {
      const a = stableStringify({ nested: { b: 2, a: 1 }, top: 'x' });
      const b = stableStringify({ top: 'x', nested: { a: 1, b: 2 } });
      expect(a).toBe(b);
    });

    it('preserves array element order (semantically meaningful)', () => {
      expect(stableStringify([3, 1, 2])).toBe('[3,1,2]');
      expect(stableStringify([1, 2, 3])).toBe('[1,2,3]');
    });

    it('normalizes non-serializable types to a stable sentinel', () => {
      expect(stableStringify(undefined)).toBe('"__non_serializable__"');
      expect(stableStringify(() => 1)).toBe('"__non_serializable__"');
    });

    it('handles null and primitives correctly', () => {
      expect(stableStringify(null)).toBe('null');
      expect(stableStringify(42)).toBe('42');
      expect(stableStringify('hello')).toBe('"hello"');
      expect(stableStringify(true)).toBe('true');
    });
  });

  describe('buildStallSignalEnvelope (eval contract)', () => {
    it('matches the exact format the F178 eval cases.ts pins', () => {
      const envelope = buildStallSignalEnvelope({
        toolName: 'read',
        inputJson: '{"path":"C:/proj/index.html","offset":1,"limit":2000}',
        occurrenceCount: 3,
        cacheHitCount: 2,
        turns: [12, 13, 14],
      });
      // Exact line shape from benchmark/datasets/feature-178-stall-sidecar/cases.ts P1_CASE.signalEnvelope.
      expect(envelope).toBe(
        '[Stall detector signal]\n'
          + 'tool=read input={"path":"C:/proj/index.html","offset":1,"limit":2000} '
          + 'occurrence_count=3 cache_hit_count=2 turns=[12,13,14]',
      );
    });

    it('handles single-turn cases without an extra trailing comma', () => {
      const envelope = buildStallSignalEnvelope({
        toolName: 'bash',
        inputJson: '{"command":"ls"}',
        occurrenceCount: 2,
        cacheHitCount: 0,
        turns: [5, 7],
      });
      expect(envelope).toContain('turns=[5,7]');
      expect(envelope).not.toContain('turns=[5,7,]');
    });
  });

  describe('Rule A: three identical (toolName, input) calls in window', () => {
    it('returns no_stall on the first two calls', () => {
      const d = createStallDetector({ disabled: false });
      const r1 = d.recordToolUse('read', { path: 'a.ts' });
      const r2 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r1.kind).toBe('no_stall');
      expect(r2.kind).toBe('no_stall');
    });

    it('fires stall on the third identical call', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('stall');
      if (r3.kind === 'stall') {
        expect(r3.toolName).toBe('read');
        expect(r3.occurrenceCount).toBe(3);
        expect(r3.cacheHitCount).toBe(0);
        expect(r3.turns).toEqual([1, 2, 3]);
        expect(r3.envelope).toContain('[Stall detector signal]');
        expect(r3.envelope).toContain('occurrence_count=3');
        expect(r3.envelope).toContain('turns=[1,2,3]');
      }
    });

    it('does not fire when 3 calls have different inputs', () => {
      const d = createStallDetector({ disabled: false });
      const r1 = d.recordToolUse('read', { path: 'a.ts' });
      const r2 = d.recordToolUse('read', { path: 'b.ts' });
      const r3 = d.recordToolUse('read', { path: 'c.ts' });
      expect(r1.kind).toBe('no_stall');
      expect(r2.kind).toBe('no_stall');
      expect(r3.kind).toBe('no_stall');
    });

    it('does not fire when 3 calls have same input but different tools', () => {
      const d = createStallDetector({ disabled: false });
      const r1 = d.recordToolUse('read', { path: 'a.ts' });
      const r2 = d.recordToolUse('grep', { path: 'a.ts' });
      const r3 = d.recordToolUse('glob', { path: 'a.ts' });
      expect(r3.kind).toBe('no_stall');
    });

    it('treats reordered keys in input as identical (stableStringify)', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts', offset: 1, limit: 2000 });
      d.recordToolUse('read', { offset: 1, limit: 2000, path: 'a.ts' });
      const r3 = d.recordToolUse('read', { limit: 2000, path: 'a.ts', offset: 1 });
      expect(r3.kind).toBe('stall');
    });
  });

  describe('Rule B: two identical calls AFTER a cache hit', () => {
    it('fires on the second call when first carried cacheHit=true', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' }, true);
      const r2 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r2.kind).toBe('stall');
      if (r2.kind === 'stall') {
        expect(r2.occurrenceCount).toBe(2);
        expect(r2.cacheHitCount).toBe(1);
        expect(r2.envelope).toContain('cache_hit_count=1');
      }
    });

    it('fires on the second call when second carries cacheHit=true', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' });
      const r2 = d.recordToolUse('read', { path: 'a.ts' }, true);
      expect(r2.kind).toBe('stall');
    });

    it('does NOT fire on a single call even with cacheHit=true', () => {
      const d = createStallDetector({ disabled: false });
      const r1 = d.recordToolUse('read', { path: 'a.ts' }, true);
      expect(r1.kind).toBe('no_stall');
    });

    it('combines cache_hit_count correctly when multiple cache hits accrue', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' }, true);
      const r2 = d.recordToolUse('read', { path: 'a.ts' }, true);
      expect(r2.kind).toBe('stall');
      if (r2.kind === 'stall') {
        expect(r2.cacheHitCount).toBe(2);
      }
    });
  });

  describe('Rule C: repeated repository-probe family without an evidence boundary', () => {
    it('raises soft threshold to 20 for high-diversity unique probes while keeping 8 for low-diversity probes', () => {
      const highDiv = createStallDetector({ disabled: false });
      for (let i = 0; i < 19; i += 1) {
        expect(highDiv.recordToolUse('read', { path: `src/file_${i}.ts` }).kind).toBe('no_stall');
      }
      const highSignal = highDiv.recordToolUse('grep', { pattern: 'final_check', path: 'src' });
      expect(highSignal.kind).toBe('stall');
      if (highSignal.kind === 'stall') {
        expect(highSignal.probeFamily).toBe('repository-inspection');
        expect(highSignal.occurrenceCount).toBe(20);
        expect(highSignal.envelope).toContain('probe_family=repository-inspection');
        expect(highSignal.envelope).toContain('distinct_call_count=20');
      }

      // Low-diversity probes (distinctRatio < 0.75) still trigger at 8.
      const lowDiv = createStallDetector({ disabled: false });
      const lowDivProbes = [
        ['read', { path: 'a.ts' }],
        ['grep', { pattern: 'creator', path: 'src' }],
        ['read', { path: 'a.ts' }],
        ['grep', { pattern: 'worker', path: 'packages' }],
        ['read', { path: 'b.ts' }],
        ['grep', { pattern: 'creator', path: 'src' }],
        ['glob', { pattern: '**/*.ts' }],
        ['read', { path: 'b.ts' }],
      ] as const;
      for (const [name, input] of lowDivProbes.slice(0, -1)) {
        expect(lowDiv.recordToolUse(name, input).kind).toBe('no_stall');
      }
      const lowSignal = lowDiv.recordToolUse(lowDivProbes[7]![0], lowDivProbes[7]![1]);
      expect(lowSignal.kind).toBe('stall');
      if (lowSignal.kind === 'stall') {
        expect(lowSignal.probeFamily).toBe('repository-inspection');
        expect(lowSignal.occurrenceCount).toBe(8);
        expect(lowSignal.envelope).toContain('probe_family=repository-inspection');
      }
    });

    it('treats a non-probe tool as a progress boundary for family counting', () => {
      const d = createStallDetector({ disabled: false });
      for (let i = 0; i < 7; i++) {
        d.recordToolUse('read', { path: `${i}.ts` });
      }
      d.recordToolUse('edit', { path: '0.ts', old_string: 'a', new_string: 'b' });
      for (let i = 0; i < 7; i++) {
        expect(d.recordToolUse('grep', { pattern: `p${i}` }).kind).toBe('no_stall');
      }
    });

    it('classifies read-only shell searches into the same probe family', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      expect(d.recordToolUse('bash', { command: 'rg "creator" packages' }).kind).toBe('no_stall');
      expect(d.recordToolUse('bash', { command: 'git grep worker' }).kind).toBe('no_stall');
      const signal = d.recordToolUse('bash', { command: 'Get-ChildItem -Recurse | Select-String isolation' });
      expect(signal.kind).toBe('stall');
      if (signal.kind === 'stall') {
        expect(signal.probeFamily).toBe('repository-inspection');
      }
    });

    it('covers the complete repo-explorer and LSP probe surface', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      expect(d.recordToolUse('repo_overview', {}).kind).toBe('no_stall');
      expect(d.recordToolUse('changed_diff_bundle', { paths: ['a.ts'] }).kind).toBe('no_stall');
      const signal = d.recordToolUse('lsp_definition', { path: 'a.ts', line: 1, character: 1 });
      expect(signal.kind).toBe('stall');
      if (signal.kind === 'stall') {
        expect(signal.probeFamily).toBe('repository-inspection');
      }
    });

    it('does not treat read-only git inventory commands as progress', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      expect(d.recordToolUse('bash', { command: 'git ls-files packages' }).kind).toBe('no_stall');
      expect(d.recordToolUse('bash', { command: 'git branch --list' }).kind).toBe('no_stall');
      const signal = d.recordToolUse('bash', { command: 'git rev-parse HEAD' });
      expect(signal.kind).toBe('stall');
    });

    it('does not let plan/list rituals erase repository-probe progress', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      expect(d.recordToolUse('read', { path: 'a.ts' }).kind).toBe('no_stall');
      expect(d.recordToolUse('todo_get', { id: 'todo-1' }).kind).toBe('no_stall');
      expect(d.recordToolUse('module_context', { path: 'packages/coding' }).kind).toBe('no_stall');
      expect(d.recordToolUse('list_agents', {}).kind).toBe('no_stall');
      const signal = d.recordToolUse('symbol_context', { symbol: 'runManagedTask' });
      expect(signal.kind).toBe('stall');
      if (signal.kind === 'stall') {
        expect(signal.probeFamily).toBe('repository-inspection');
      }
    });

    it('fires the semantic family at most once per progress epoch', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'b.ts' });
      expect(d.recordToolUse('read', { path: 'c.ts' }).kind).toBe('stall');
      expect(d.recordToolUse('read', { path: 'd.ts' }).kind).toBe('no_stall');

      d.recordToolUse('edit', { path: 'a.ts', old_string: 'a', new_string: 'b' });
      d.recordToolUse('grep', { pattern: 'one' });
      d.recordToolUse('grep', { pattern: 'two' });
      expect(d.recordToolUse('grep', { pattern: 'three' }).kind).toBe('stall');
    });

    it('starts a new probe epoch after a multi_edit mutation', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('grep', { pattern: 'before' });
      d.recordToolUse('multi_edit', {
        path: 'a.ts',
        edits: [{ old_string: 'a', new_string: 'b' }],
      });
      expect(d.recordToolUse('read', { path: 'b.ts' }).kind).toBe('no_stall');
      expect(d.recordToolUse('grep', { pattern: 'after' }).kind).toBe('no_stall');
      expect(d.recordToolUse('lsp_hover', { path: 'b.ts', line: 1, character: 1 }).kind).toBe('stall');
    });
  });

  describe('A different mutating call between repeats', () => {
    const sideEffectOf = (name: string) => ({ visual_act: 'mutates-network', deploy: 'mutates-network',
      todo_create: 'mutates-state', web_search: 'reads-network', visual_observe: 'readonly' } as const)[name];

    it('does not count an observe -> act -> observe cycle as a repeat', () => {
      const d = createStallDetector({ disabled: false, sideEffectOf });
      for (let i = 0; i < 4; i++) {
        expect(d.recordToolUse('visual_observe', { source: 'screen' }).kind).toBe('no_stall');
        d.recordToolUse('visual_act', { source: 'screen', action: `click(${i},1)` });
      }
    });

    it('still fires when the mutating call itself is identical each time', () => {
      const d = createStallDetector({ disabled: false, sideEffectOf });
      const results = [0, 1, 2].map(() => {
        d.recordToolUse('visual_observe', { source: 'screen' });
        return d.recordToolUse('deploy', { jobId: 'j-1' }).kind;
      });
      expect(results).toEqual(['no_stall', 'no_stall', 'stall']);
    });

    it('resets the repeat count after a built-in edit too', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('edit', { path: 'a.ts', edits: [1] });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('edit', { path: 'a.ts', edits: [2] });
      expect(d.recordToolUse('read', { path: 'a.ts' }).kind).toBe('no_stall');
    });

    it('treats read-only, network-read and session-bookkeeping tools as no progress', () => {
      const d = createStallDetector({ disabled: false, sideEffectOf });
      d.recordToolUse('visual_observe', { source: 'screen' });
      d.recordToolUse('web_search', { query: 'x' });
      d.recordToolUse('visual_observe', { source: 'screen' });
      d.recordToolUse('todo_create', { subject: 'plan' });
      expect(d.recordToolUse('visual_observe', { source: 'screen' }).kind).toBe('stall');
    });

    it('lets a declared mutating tool start a new probe epoch', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3, sideEffectOf });
      expect(d.isProgressBoundary('deploy', { jobId: 'j-1' })).toBe(true);
      expect(d.isProgressBoundary('web_search', { query: 'x' })).toBe(false);
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('grep', { pattern: 'before' });
      d.recordToolUse('deploy', { jobId: 'j-1' });
      expect(d.recordToolUse('read', { path: 'b.ts' }).kind).toBe('no_stall');
      expect(d.recordToolUse('grep', { pattern: 'after' }).kind).toBe('no_stall');
    });
  });

  describe('Window scope', () => {
    it('drops the oldest event when window overflows', () => {
      const d = createStallDetector({ disabled: false, windowSize: 4 });
      d.recordToolUse('read', { path: 'a.ts' });
      // Fill window past the read event with unrelated tools.
      d.recordToolUse('grep', { pattern: 'x' });
      d.recordToolUse('grep', { pattern: 'y' });
      d.recordToolUse('grep', { pattern: 'z' });
      // 5th event pushes the read out. Next two reads see only the
      // 5th + 6th entries in the window — no stall.
      d.recordToolUse('grep', { pattern: 'w' }); // pushes read out
      const r6 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r6.kind).toBe('no_stall');
    });

    it('still fires when 3 identical calls fit inside a small window', () => {
      const d = createStallDetector({ disabled: false, windowSize: 4 });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('stall');
    });
  });

  describe('reset()', () => {
    it('drops all state — no stall after reset', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      d.reset();
      const r1 = d.recordToolUse('read', { path: 'a.ts' });
      const r2 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r1.kind).toBe('no_stall');
      expect(r2.kind).toBe('no_stall');
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('stall');
      if (r3.kind === 'stall') {
        // Turn counter resets — turns start at 1 again, not 4.
        expect(r3.turns).toEqual([1, 2, 3]);
      }
    });

    it('size() reflects current window occupancy', () => {
      const d = createStallDetector({ disabled: false });
      expect(d.size()).toBe(0);
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'b.ts' });
      expect(d.size()).toBe(2);
      d.reset();
      expect(d.size()).toBe(0);
    });
  });

  describe('Killswitch (KODAX_STALL_DETECT=0)', () => {
    const originalEnv = process.env.KODAX_STALL_DETECT;

    beforeEach(() => {
      delete process.env.KODAX_STALL_DETECT;
    });

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.KODAX_STALL_DETECT;
      } else {
        process.env.KODAX_STALL_DETECT = originalEnv;
      }
    });

    it('disables the detector entirely when env var is exactly "0"', () => {
      process.env.KODAX_STALL_DETECT = '0';
      const d = createStallDetector();
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      // No-op shim — never fires.
      expect(r3.kind).toBe('no_stall');
      expect(d.size()).toBe(0);
    });

    it('enables the detector when env var is unset', () => {
      const d = createStallDetector();
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('stall');
    });

    it('enables the detector when env var is set to a non-"0" value', () => {
      // Avoid the trap where "false" or "off" silently disables — we
      // pin the disable token to exactly the string "0" so the rollback
      // hatch is unambiguous.
      process.env.KODAX_STALL_DETECT = 'false';
      const d = createStallDetector();
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('stall');
    });

    it('respects explicit options.disabled override of env var', () => {
      process.env.KODAX_STALL_DETECT = '1';
      const d = createStallDetector({ disabled: true });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'a.ts' });
      const r3 = d.recordToolUse('read', { path: 'a.ts' });
      expect(r3.kind).toBe('no_stall');
    });
  });

  describe('eval-contract envelope shape', () => {
    it('produces an envelope semantically equivalent to the F178 cases.ts P1 fixture', () => {
      // P1_CASE.signalEnvelope from benchmark/datasets/feature-178-stall-sidecar/cases.ts:
      //   '[Stall detector signal]\n'
      //   + 'tool=read input={"path":"C:/proj/index.html","offset":1,"limit":2000} '
      //   + 'occurrence_count=3 cache_hit_count=2 turns=[12,13,14]'
      //
      // Production stableStringify sorts JSON keys for hash stability, so
      // the envelope's input field renders keys in alphabetical order
      // (limit/offset/path) rather than the eval fixture's hand-authored
      // order (path/offset/limit). The LLM is JSON-key-order-invariant,
      // so this is semantically equivalent. Assert the structural pieces.
      //
      // We simulate prefix turns 1..11 with unrelated calls so the
      // matching reads land on turns 12, 13, 14.
      const d = createStallDetector({ disabled: false });
      for (let i = 0; i < 11; i++) {
        d.recordToolUse('noop', { i });
      }
      d.recordToolUse(
        'read',
        { path: 'C:/proj/index.html', offset: 1, limit: 2000 },
      );
      d.recordToolUse(
        'read',
        { path: 'C:/proj/index.html', offset: 1, limit: 2000 },
        true,
      );
      const r = d.recordToolUse(
        'read',
        { path: 'C:/proj/index.html', offset: 1, limit: 2000 },
        true,
      );
      expect(r.kind).toBe('stall');
      if (r.kind === 'stall') {
        // Header line — pinned verbatim.
        expect(r.envelope.startsWith('[Stall detector signal]\n')).toBe(true);
        // Tool, counts, turns — pinned verbatim.
        expect(r.envelope).toContain('tool=read');
        expect(r.envelope).toContain('occurrence_count=3');
        expect(r.envelope).toContain('cache_hit_count=2');
        expect(r.envelope).toContain('turns=[12,13,14]');
        // Input — pin the set of (key, value) pairs, not the order.
        // stableStringify produces sorted-key form.
        expect(r.envelope).toContain(
          'input={"limit":2000,"offset":1,"path":"C:/proj/index.html"}',
        );
      }
    });
  });

  describe('P0-2 deterministic L1 guardrails & progress-boundary hardening', () => {
    it('classifies dir/ls/type/cat/Get-ChildItem/Get-Content as read-only probes but never python or redirections', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3 });
      expect(d.isProgressBoundary('bash', { command: 'dir C:\\project' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'ls -la src' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'type README.md' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'cat package.json' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'Get-ChildItem .' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'Get-Content foo.txt' })).toBe(false);
      expect(d.isProgressBoundary('bash', { command: 'python script.py' })).toBe(true);
      expect(d.isProgressBoundary('bash', { command: 'python3 -c "print(1)"' })).toBe(true);
      expect(d.isProgressBoundary('bash', { command: 'type a.txt > b.txt' })).toBe(true);
    });

    it('never lets a failed mutating call (isError: true) reset the progress boundary', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('read', { path: 'a.ts' }, false, 'c1');
      d.recordToolResult('c1', false);
      d.recordToolUse('bash', { command: 'python fix.py' }, false, 'c2');
      d.recordToolResult('c2', true);
      d.recordToolUse('read', { path: 'a.ts' }, false, 'c3');
      d.recordToolResult('c3', false);
      d.recordToolUse('edit', { path: 'a.ts', old_string: 'x', new_string: 'y' }, false, 'c4');
      d.recordToolResult('c4', true);
      const signal = d.recordToolUse('read', { path: 'a.ts' }, false, 'c5');
      expect(signal.kind).toBe('stall');
    });

    it('strips volatile metadata keys before comparing repeated inputs', () => {
      const d = createStallDetector({ disabled: false });
      d.recordToolUse('bash', { command: 'dir', elapsedMs: 12, cellId: 'cell-1', seq: 1 });
      d.recordToolUse('bash', { command: 'dir', elapsedMs: 45, cellId: 'cell-2', seq: 2 });
      const r3 = d.recordToolUse('bash', { command: 'dir', elapsedMs: 99, cellId: 'cell-3', seq: 3 });
      expect(r3.kind).toBe('stall');
    });

    it('escalates exact repeat from warning at 3 to deterministic block at 5', () => {
      const d = createStallDetector({ disabled: false });
      expect(d.recordToolUse('bash', { command: 'dir' }).kind).toBe('no_stall');
      expect(d.recordToolUse('bash', { command: 'dir' }).kind).toBe('no_stall');
      const r3 = d.recordToolUse('bash', { command: 'dir' });
      expect(r3.kind).toBe('stall');
      if (r3.kind === 'stall') expect(r3.deterministicAction).toBeUndefined();
      d.recordToolUse('bash', { command: 'dir' });
      const r5 = d.recordToolUse('bash', { command: 'dir' });
      expect(r5.kind).toBe('stall');
      if (r5.kind === 'stall') expect(r5.deterministicAction).toBe('block');
    });

    it('detects alternating period 2-4 cycles (3 rounds warn, 5 rounds hard-block)', () => {
      const d = createStallDetector({ disabled: false });
      const callA = () => d.recordToolUse('read', { path: 'a.ts' });
      const callB = () => d.recordToolUse('read', { path: 'b.ts' });
      // Rounds 1-2: no cycle stall yet
      callA(); callB();
      callA(); callB();
      // Round 3: A hits exact repeat 3, then B completes 3 full A,B cycles
      callA();
      const round3 = callB();
      expect(round3.kind).toBe('stall');
      // Rounds 4-5: reaches 5 full cycles → deterministic block
      callA(); callB();
      callA();
      const round5 = callB();
      expect(round5.kind).toBe('stall');
      if (round5.kind === 'stall') {
        expect(round5.deterministicAction).toBe('block');
      }
    });

    it('detects same-tool consecutive errors with varying inputs (4 warn, 8 end_run)', () => {
      const d = createStallDetector({ disabled: false });
      for (let i = 1; i <= 3; i++) {
        const s = d.recordToolUse('bash', { command: `python try_${i}.py` }, false, `b${i}`);
        expect(s.kind).toBe('no_stall');
        d.recordToolResult(`b${i}`, true);
      }
      const s4 = d.recordToolUse('bash', { command: 'python try_4.py' }, false, 'b4');
      d.recordToolResult('b4', true);
      const s5 = d.recordToolUse('bash', { command: 'python try_5.py' }, false, 'b5');
      expect(s4.kind === 'no_stall' && s5.kind === 'stall').toBe(true);
      if (s5.kind === 'stall') {
        expect(s5.stallReason).toBe('consecutive_errors');
        expect(s5.deterministicAction).toBeUndefined();
      }
      d.recordToolResult('b5', true);
      for (let i = 6; i <= 8; i++) {
        d.recordToolUse('bash', { command: `python try_${i}.py` }, false, `b${i}`);
        d.recordToolResult(`b${i}`, true);
      }
      const s9 = d.recordToolUse('bash', { command: 'python try_9.py' }, false, 'b9');
      expect(s9.kind).toBe('stall');
      if (s9.kind === 'stall') {
        expect(s9.stallReason).toBe('consecutive_errors');
        expect(s9.deterministicAction).toBe('end_run');
      }
    });

    it('tracks isolated tool outcomes (e.g. script_exec) without polluting exact-repeat detection and resets on success', () => {
      const d = createStallDetector({ disabled: false });
      for (let i = 1; i <= 3; i++) {
        expect(d.recordIsolatedToolOutcome('script_exec', { code: `bad_${i}()` }, true).kind).toBe('no_stall');
      }
      const fourth = d.recordIsolatedToolOutcome('script_exec', { code: 'bad_4()' }, true);
      expect(fourth.kind).toBe('stall');
      if (fourth.kind === 'stall') {
        expect(fourth.toolName).toBe('script_exec');
        expect(fourth.stallReason).toBe('consecutive_errors');
        expect(fourth.deterministicAction).toBe('block');
      }
      // A single success resets the streak cleanly.
      expect(d.recordIsolatedToolOutcome('script_exec', { code: 'ok()' }, false).kind).toBe('no_stall');
      expect(d.recordIsolatedToolOutcome('script_exec', { code: 'bad_again()' }, true).kind).toBe('no_stall');
      // 8 consecutive failures escalate to immediate end_run.
      let last = d.recordIsolatedToolOutcome('script_exec', { code: 'f2()' }, true);
      for (let i = 3; i <= 8; i++) {
        last = d.recordIsolatedToolOutcome('script_exec', { code: `f${i}()` }, true);
      }
      expect(last.kind).toBe('stall');
      if (last.kind === 'stall') {
        expect(last.deterministicAction).toBe('end_run');
      }
      // Isolated outcomes never pollute the regular ring buffer.
      expect(d.size()).toBe(0);
    });

    it('classifies Windows PowerShell read-only pipeline cmdlets as read-only probes, not write boundaries', () => {
      const d = createStallDetector({ disabled: false });
      const psCommands = [
        'Get-ChildItem src | Select-Object -First 20',
        'Get-ChildItem src | Where-Object { $_.Length -gt 0 } | Format-Table Name, Length',
        'Get-Content README.md | Measure-Object -Line',
        'Get-ChildItem src | ? { $_.Extension -eq ".ts" } | Sort-Object Name | Format-List',
      ];
      for (const command of psCommands) {
        expect(d.isProgressBoundary('bash', { command })).toBe(false);
      }
      // Mutating pipeline (ForEach-Object) stays a progress boundary.
      expect(d.isProgressBoundary('bash', { command: 'Get-ChildItem src | ForEach-Object { Remove-Item $_ }' })).toBe(true);
    });

    it('does not false-trigger on pure read-only multi-file exploration with periodic todo_list checks', () => {
      const d = createStallDetector({
        disabled: false,
        hasWriteTools: false,
        sideEffectOf: () => 'readonly',
      });
      for (let round = 0; round < 5; round += 1) {
        expect(d.recordToolUse('todo_list', {}, false, `todo-${round}`).kind).toBe('no_stall');
        d.recordToolResult(`todo-${round}`, false);
        expect(d.recordToolUse('read', { path: `src/mod_${round}.ts` }, false, `r-${round}`).kind).toBe('no_stall');
        d.recordToolResult(`r-${round}`, false);
        expect(d.recordToolUse('grep', { pattern: `sym_${round}`, path: 'src' }, false, `g-${round}`).kind).toBe('no_stall');
        d.recordToolResult(`g-${round}`, false);
        expect(d.recordToolUse('glob', { pattern: `packages/pkg_${round}/**/*.ts` }, false, `gl-${round}`).kind).toBe('no_stall');
        d.recordToolResult(`gl-${round}`, false);
      }
    });

    it('resets exact_repeat for get_goal when settled todo_update makes progress, and ignores unsettled concurrent calls', () => {
      const d = createStallDetector({
        disabled: false,
        sideEffectOf: (name) => (name === 'todo_update' ? 'mutates-state' : 'readonly'),
      });
      for (let i = 1; i <= 6; i += 1) {
        expect(d.recordToolUse('get_goal', {}, false, `goal-${i}`).kind).toBe('no_stall');
        d.recordToolResult(`goal-${i}`, false);
        expect(d.recordToolUse('todo_update', { id: `item-${i}`, status: 'in_progress' }, false, `tu-${i}`).kind).toBe('no_stall');
        d.recordToolResult(`tu-${i}`, false);
      }

      // Unsettled calls in the same concurrent batch must NOT count as successful
      // intervening progress that exempts repeated todo_list calls.
      const d2 = createStallDetector({
        disabled: false,
        sideEffectOf: () => 'readonly',
      });
      expect(d2.recordToolUse('todo_list', {}, false, 't1').kind).toBe('no_stall');
      d2.recordToolResult('t1', false);
      expect(d2.recordToolUse('todo_list', {}, false, 't2').kind).toBe('no_stall');
      d2.recordToolResult('t2', false);
      // Same batch: two reads have not settled yet when the 3rd todo_list is evaluated.
      d2.recordToolUse('read', { path: 'a.ts' }, false, 'u1');
      d2.recordToolUse('read', { path: 'b.ts' }, false, 'u2');
      const third = d2.recordToolUse('todo_list', {}, false, 't3');
      expect(third.kind).toBe('stall');

      // An unsettled concurrent todo_update(completed) must NOT act as a progress
      // boundary that suppresses a repeated get_goal call before it actually succeeds.
      const d3 = createStallDetector({
        disabled: false,
        sideEffectOf: (name) => (name === 'todo_update' ? 'mutates-state' : 'readonly'),
      });
      expect(d3.recordToolUse('get_goal', {}, false, 'g1').kind).toBe('no_stall');
      d3.recordToolResult('g1', false);
      expect(d3.recordToolUse('get_goal', {}, false, 'g2').kind).toBe('no_stall');
      d3.recordToolResult('g2', false);
      // Concurrent batch: todo_update(completed) has not settled yet.
      d3.recordToolUse('todo_update', { id: 'item-1', status: 'completed' }, false, 'tu-pending');
      const thirdGoal = d3.recordToolUse('get_goal', {}, false, 'g3');
      expect(thirdGoal.kind).toBe('stall');
    });

    it('still catches a 3-step readonly alternating cycle despite the readonly polling exemption', () => {
      const d = createStallDetector({
        disabled: false,
        sideEffectOf: () => 'readonly',
      });
      let warned = false;
      let blocked = false;
      for (let round = 0; round < 5; round += 1) {
        const s1 = d.recordToolUse('todo_list', {});
        const s2 = d.recordToolUse('read', { path: 'A.ts' });
        const s3 = d.recordToolUse('grep', { pattern: 'B' });
        for (const sig of [s1, s2, s3]) {
          if (sig.kind === 'stall' && sig.stallReason === 'cycle') {
            warned = true;
            if (sig.deterministicAction === 'block') blocked = true;
          }
        }
      }
      expect(warned).toBe(true);
      expect(blocked).toBe(true);
    });

    it('includes write_tools_available=false in probe_family envelope when run is read-only', () => {
      const d = createStallDetector({ disabled: false, probeFamilyThreshold: 3, hasWriteTools: false });
      d.recordToolUse('read', { path: 'a.ts' });
      d.recordToolUse('read', { path: 'b.ts' });
      const sig = d.recordToolUse('read', { path: 'c.ts' });
      expect(sig.kind).toBe('stall');
      if (sig.kind === 'stall') {
        expect(sig.envelope).toContain('write_tools_available=false');
      }
    });
  });
});
