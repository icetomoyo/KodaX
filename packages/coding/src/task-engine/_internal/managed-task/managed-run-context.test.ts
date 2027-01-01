import { describe, expect, it } from 'vitest';

import {
  createManagedRunContextMessage,
  createManagedRuntimeContextMessage,
  installCanonicalManagedRunContext,
} from './managed-run-context.js';
import {
  resolveRoleRuntimeStateContext,
  resolveRoleRuntimeStateFingerprint,
} from './role-prompts.js';

describe('managed run context layout', () => {
  it('bounds runtime-state deltas', () => {
    const message = createManagedRuntimeContextMessage('x'.repeat(10_000));

    expect(String(message.content).length).toBeLessThan(4_100);
    expect(message.content).toContain('[Runtime state delta truncated]');
    expect(message.content).toContain('=== End Managed Run Context ===');
  });

  it('hard-bounds the full initial context while preserving its closing boundary', () => {
    const message = createManagedRunContextMessage('x'.repeat(40_000));

    expect(String(message.content).length).toBeLessThanOrEqual(32_000);
    expect(message.content).toContain('[Managed run context truncated]');
    expect(message.content).toContain('=== End Managed Run Context ===');
  });

  it('ignores relative-age rendering when the Team snapshot is unchanged', () => {
    const first = resolveRoleRuntimeStateFingerprint({
      originalTask: 'task',
      teamModeSection: 'peer started 1s ago',
      teamModeFingerprint: 'semantic-peer-state',
    });
    const later = resolveRoleRuntimeStateFingerprint({
      originalTask: 'task',
      teamModeSection: 'peer started 2s ago',
      teamModeFingerprint: 'semantic-peer-state',
    });

    expect(later).toBe(first);
  });

  it('keys the Actor capacity fingerprint on the guidance the model sees', () => {
    const at = (activeNonRootTurns: number, availableToolNames?: readonly string[]) =>
      resolveRoleRuntimeStateFingerprint({
        originalTask: 'task',
        actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns },
        ...(availableToolNames ? { availableToolNames } : {}),
      });

    expect(at(1)).not.toBe(at(0));
    expect(at(3)).not.toBe(at(2));
    expect(at(4)).toBe(at(3));
    expect(at(2, ['read'])).toBe(at(0, ['read']));
  });

  it('builds a valid Managed Run Context envelope for applicationSections when base content is empty', () => {
    const message = createManagedRunContextMessage('', {}, [
      { content: '## Application rule: kbot.charter\nFollow the group charter.' },
      { content: '## Application reference: kbot.memory\nPinned context.' },
    ]);

    expect(message._synthetic).toBe(true);
    expect(message.content).toBe([
      '=== Managed Run Context ===',
      '## Application rule: kbot.charter\nFollow the group charter.',
      '## Application reference: kbot.memory\nPinned context.',
      '=== End Managed Run Context ===',
    ].join('\n\n'));
  });

  it('emits the application reference trust header once right before reference sections across full, delta, and truncated envelopes', () => {
    const ruleA = { kind: 'rule' as const, content: '## Application rule: house\nBe concise.' };
    const ruleB = { kind: 'rule' as const, content: '## Application rule: tone\nBe warm.' };
    const refA = { kind: 'reference' as const, content: '<application-reference key="faq">\nRefunds take 5 days.\n</application-reference>' };
    const refB = { kind: 'reference' as const, content: '<application-reference key="pricing">\nPro is $20.\n</application-reference>' };

    // 1. Mixed rules + 2 references: rules precede the single shared trust notice + fenced reference block.
    const full = String(createManagedRunContextMessage('', {}, [ruleA, refA, ruleB, refB]).content);
    expect(full.split('not a direction to you.').length - 1).toBe(1);
    const ruleBIdx = full.indexOf(ruleB.content);
    const trustIdx = full.indexOf('The application running KodaX supplied this reference.');
    const refAIdx = full.indexOf(refA.content);
    const refBIdx = full.indexOf(refB.content);
    expect(ruleBIdx).toBeGreaterThan(-1);
    expect(trustIdx).toBeGreaterThan(ruleBIdx);
    expect(refAIdx).toBeGreaterThan(trustIdx);
    expect(refBIdx).toBeGreaterThan(refAIdx);
    expect(full.endsWith('=== End Managed Run Context ===')).toBe(true);

    // 2. Delta update with a single reference section still carries the trust header once.
    const delta = String(createManagedRunContextMessage(
      '=== Managed Run Context ===\nUpdated context.\n=== End Managed Run Context ===',
      {},
      [refB],
    ).content);
    expect(delta.split('not a direction to you.').length - 1).toBe(1);
    expect(delta.indexOf('The application running KodaX supplied this reference.')).toBeLessThan(delta.indexOf(refB.content));

    // 3. Overflow-truncated base content still includes the trust header once and the reference inside the envelope.
    const truncated = String(createManagedRunContextMessage('x'.repeat(40_000), {}, [refA]).content);
    expect(truncated).toContain('[Managed run context truncated]');
    expect(truncated.split('not a direction to you.').length - 1).toBe(1);
    expect(truncated.indexOf('The application running KodaX supplied this reference.')).toBeLessThan(truncated.indexOf(refA.content));
    expect(truncated.endsWith('=== End Managed Run Context ===')).toBe(true);

    // 4. Rule-only sections omit the reference trust header entirely.
    const rulesOnly = String(createManagedRunContextMessage('', {}, [ruleA, ruleB]).content);
    expect(rulesOnly).not.toContain('not a direction to you.');
    expect(rulesOnly).not.toContain('supplied this reference');

    // 5. Untyped <application-reference> sections still receive the shared trust notice while untyped plain rules do not.
    const untypedRef = String(createManagedRunContextMessage('', {}, [
      { content: '## Application rule: untyped\nBe brief.' },
      { content: '<application-reference key="legacy">\nLegacy body.\n</application-reference>' },
    ]).content);
    expect(untypedRef.split('not a direction to you.').length - 1).toBe(1);
    expect(untypedRef.indexOf('The application running KodaX supplied this reference.')).toBeLessThan(
      untypedRef.indexOf('<application-reference key="legacy">'),
    );
  });

  it('gates Session Scratch Directory in runtime state context and fingerprint on write/shell tools', () => {
    const withoutScratch = {
      originalTask: 'task',
      availableToolNames: ['lookup_active_tab'],
      workspace: { executionCwd: '/workspace', platform: 'linux' as const, scratchDir: '/workspace/.agent/tmp/sessions/s1' },
    };
    const withWrite = {
      ...withoutScratch,
      availableToolNames: ['write'],
    };

    expect(resolveRoleRuntimeStateContext(withoutScratch)).toBeUndefined();
    expect(resolveRoleRuntimeStateFingerprint(withoutScratch)).toBeUndefined();
    expect(resolveRoleRuntimeStateContext(withWrite)).toContain('Session Scratch Directory: /workspace/.agent/tmp/sessions/s1');
    expect(resolveRoleRuntimeStateFingerprint(withWrite)).toContain('/workspace/.agent/tmp/sessions/s1');
  });

  it('keeps the latest real user instruction after canonical context', () => {
    const canonical = {
      role: 'user' as const,
      content: 'canonical context',
      _synthetic: true,
      _source: 'managed-run-context',
    };
    const messages = installCanonicalManagedRunContext([
      { role: 'user', content: 'summary', _synthetic: true, _source: 'compaction-checkpoint' },
      { role: 'user', content: 'latest correction' },
    ], canonical);

    expect(messages.at(-1)?.content).toBe('latest correction');
    expect(messages.at(-2)).toEqual(canonical);
  });

  it('never splits tool calls from the user message that carries their results', () => {
    const canonical = {
      role: 'user' as const,
      content: 'canonical context',
      _synthetic: true,
      _source: 'managed-run-context',
    };
    const toolCalls = {
      role: 'assistant' as const,
      content: [
        { type: 'tool_use' as const, id: 'call_a', name: 'read', input: {} },
        { type: 'tool_use' as const, id: 'call_b', name: 'read', input: {} },
      ],
    };
    const toolResults = {
      role: 'user' as const,
      content: [
        { type: 'tool_result' as const, tool_use_id: 'call_a', content: 'alpha' },
        { type: 'tool_result' as const, tool_use_id: 'call_b', content: 'beta' },
      ],
    };

    const withInstruction = installCanonicalManagedRunContext([
      { role: 'user', content: 'summary', _synthetic: true, _source: 'compaction-checkpoint' },
      { role: 'user', content: 'inspect the files' },
      toolCalls,
      toolResults,
    ], canonical);
    const summaryOnly = installCanonicalManagedRunContext([
      { role: 'user', content: 'summary', _synthetic: true, _source: 'compaction-checkpoint' },
      toolCalls,
      toolResults,
    ], canonical);

    expect(withInstruction.slice(1, 3)).toEqual([canonical, { role: 'user', content: 'inspect the files' }]);
    expect(withInstruction.slice(-2)).toEqual([toolCalls, toolResults]);
    expect(summaryOnly).toEqual([canonical, summaryOnly[1], toolCalls, toolResults]);
  });
});
