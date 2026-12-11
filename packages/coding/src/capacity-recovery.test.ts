import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { KodaXMessage } from '@kodax-ai/llm';
import { estimateTokens } from './tokenizer.js';

import {
  applyContextCapacityReserveOverride,
  cleanupUserInputDegradationCache,
  createUserInputDegradationCache,
  degradeIrreducibleUserInputs,
  hasIrreducibleUserInput,
  guardPagedInputResponse,
  type ContextReserveOverrideProvider,
} from './capacity-recovery.js';
import { readTransientTextArtifact } from './transient-text-artifacts.js';
import { TOOL_OUTPUT_DIR_ENV } from './tools/truncate.js';
import { toolRead } from './tools/read.js';
import { retainUserInput } from './user-input-memory.js';
import { waitForContextRecovery } from './context-recovery-wait.js';
import { rebaseContextTokenSnapshot, resolveContextTokenCount } from './token-accounting.js';

function fakeProvider(base: number): ContextReserveOverrideProvider {
  return { getEffectiveMaxOutputTokens: (_model?: string) => base };
}

describe('capacity recovery rungs (FEATURE_296 T5/T6)', () => {
  let tempDir = '';

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodax-capacity-recovery-'));
    process.env[TOOL_OUTPUT_DIR_ENV] = tempDir;
  });

  afterEach(async () => {
    delete process.env[TOOL_OUTPUT_DIR_ENV];
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('identifies irreducible user text independently of its message encoding', () => {
    const text = 'binding requirements '.repeat(10_000);
    expect(hasIrreducibleUserInput([{ role: 'user', content: text }], 8192)).toBe(true);
    expect(hasIrreducibleUserInput([{ role: 'user', content: [
      { type: 'text', text }, { type: 'image', path: '/proof.png' },
    ] }], 8192)).toBe(true);
    expect(hasIrreducibleUserInput([{ role: 'assistant', content: text }], 8192)).toBe(false);
    expect(hasIrreducibleUserInput([{ role: 'user', content: [
      { type: 'text', text: 'Keep this image.' }, { type: 'image', path: '/proof.png' },
      { type: 'tool_result', tool_use_id: 'done', content: text },
    ] }], 8192)).toBe(false);
  });

  describe('degradeIrreducibleUserInputs', () => {
    it('retains verbatim obligations after measurement and repeated projection without rereading tools or resummarizing', async () => {
      const cache = createUserInputDegradationCache();
      const original = 'background '.repeat(12000) + '\nNever rerun EDIT-019. Return JSON only.';
      const messages: KodaXMessage[] = [{ role: 'user', content: original }];
      const request = { currentTokens: estimateTokens(messages) + 2000, reservedResponseTokens: 1000, canReadPagedContent: true };
      await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache, request);
      const retainInput = vi.fn(async () => ['Never rerun EDIT-019. Return JSON only.']);
      const wire = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache, { ...request, retainInput });
      const again = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache, { ...request, retainInput });
      expect(JSON.stringify(wire)).toContain('Never rerun EDIT-019. Return JSON only.');
      expect(again).toEqual(wire);
      expect(retainInput).toHaveBeenCalledTimes(1);
      expect(messages[0]?.content).toBe(original);
      const final = { textBlocks: [{ text: '{}' }], toolBlocks: [] };
      expect(guardPagedInputResponse(final, cache)).toBe(final);
      await cleanupUserInputDegradationCache(cache);
    });
    it('recovers unread original requirements before executing a proposed mutation or accepting a final answer', async () => {
      const cache = createUserInputDegradationCache();
      const messages: KodaXMessage[] = [{ role: 'user', content: Array.from({ length: 160 }, (_, i) => `${i}: keep all constraints ${'x'.repeat(150)}`).join('\n') }];
      await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache,
        { currentTokens: estimateTokens(messages) + 2000, reservedResponseTokens: 1500, canReadPagedContent: true });
      const proposed = { textBlocks: [], thinkingBlocks: [], toolBlocks: [{ type: 'tool_use' as const, id: 'mutation', name: 'bash', input: { command: 'redo-migration' } }] };
      let result = guardPagedInputResponse(proposed, cache);
      expect(result.toolBlocks[0]?.name).toBe('read');
      for (let page = 0; page < 20 && result !== proposed; page++) {
        await toolRead(result.toolBlocks[0]!.input, { backups: new Map() });
        result = guardPagedInputResponse(proposed, cache);
      }
      expect(result).toBe(proposed);
      expect(guardPagedInputResponse({ ...proposed, toolBlocks: [] }, cache).toolBlocks).toEqual([]);
      await cleanupUserInputDegradationCache(cache);
    });
    it('pages only oversized text blocks in multimodal user input and preserves images and receipts', async () => {
      const text = 'Constraint: never deploy.\n' + 'evidence\n'.repeat(12000);
      const messages: KodaXMessage[] = [{ role: 'user', content: [
        { type: 'text', text }, { type: 'image', path: '/proof.png' },
        { type: 'tool_result', tool_use_id: 'finished', content: 'already executed' },
        { type: 'text', text: 'Keep the screenshot and do not repeat completed work.' },
      ] }];
      const original = structuredClone(messages);
      const cache = createUserInputDegradationCache();
      const request = { currentTokens: estimateTokens(messages), reservedResponseTokens: 3000, canReadPagedContent: true };
      try {
        const wire = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache, request);
        expect(estimateTokens(wire)).toBeLessThan(5000);
        expect(wire[0]!.content).toEqual(expect.arrayContaining([
          { type: 'image', path: '/proof.png' },
          { type: 'tool_result', tool_use_id: 'finished', content: 'already executed' },
          { type: 'text', text: 'Keep the screenshot and do not repeat completed work.' },
        ]));
        expect([...cache.artifactPaths].map(readTransientTextArtifact)).toContain(text);
        expect(messages).toEqual(original);
        const restored = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 200000, cache, request);
        expect(restored).toEqual(original);
      } finally { await cleanupUserInputDegradationCache(cache); }
    });

    it('retains exact user input when the active tools cannot read paged content', async () => {
      const messages: KodaXMessage[] = [{ role: 'user', content: 'Binding requirements. '.repeat(8000) }];
      const cache = createUserInputDegradationCache();
      const result = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 8192, cache,
        { currentTokens: estimateTokens(messages), reservedResponseTokens: 3000, canReadPagedContent: false });
      expect(result).toEqual(messages);
      expect(cache.artifactPaths.size).toBe(0);
    });
    it('pages cumulative medium user inputs against the complete request budget without changing canonical constraints', async () => {
      const messages = Array.from({ length: 6 }, (_, index) => ({ role: 'user' as const,
        content: `Constraint ${index}: do not change API ${index}.\n` + 'evidence\n'.repeat(900) }));
      messages.push({ role: 'user', content: 'Continue the requested implementation.' });
      const original = structuredClone(messages);
      const cache = createUserInputDegradationCache();
      const wire = await degradeIrreducibleUserInputs(messages, { backups: new Map() }, 16_384, cache,
        { canReadPagedContent: true, currentTokens: estimateTokens(messages) + 8_000, reservedResponseTokens: 3_000 });
      expect(estimateTokens(wire)).toBeLessThan(5_000);
      expect(wire[messages.length - 1]).toBe(messages.at(-1));
      expect(messages).toEqual(original);
      const saved = [...cache.artifactPaths].map(readTransientTextArtifact);
      for (let index = 0; index < messages.length; index += 1) {
        if (wire[index] !== messages[index]) expect(saved).toContain(messages[index]!.content);
      }
      await cleanupUserInputDegradationCache(cache);
    });
    it('restores the complete request input after moving to a larger model window', async () => {
      const message = { role: 'user' as const, content: 'constraint and evidence '.repeat(4000) };
      const cache = createUserInputDegradationCache();
      const small = await degradeIrreducibleUserInputs([message], { backups: new Map() }, 8_192, cache, { currentTokens: estimateTokens([...[message]]), reservedResponseTokens: 3000, canReadPagedContent: true });
      expect(small[0]).not.toBe(message);
      const large = await degradeIrreducibleUserInputs([message], { backups: new Map() }, 200_000, cache, { currentTokens: estimateTokens([...[message]]), reservedResponseTokens: 3000, canReadPagedContent: true });
      expect(large[0]).toBe(message);
      await cleanupUserInputDegradationCache(cache);
    });
    it('restores original input instead of reusing a page after Skill recovery permission changes', async () => {
      const message: KodaXMessage = { role: 'user', content: 'original requirement and evidence '.repeat(4000) };
      const cache = createUserInputDegradationCache();
      let recoveryAllowed = true;
      const ctx = { backups: new Map(), isPagedContentRecoveryAllowed: () => recoveryAllowed };
      const request = { currentTokens: estimateTokens([message]), reservedResponseTokens: 3000, canReadPagedContent: true };
      try {
        const first = await degradeIrreducibleUserInputs([message], ctx, 8_192, cache, request);
        expect(first[0]).not.toBe(message);
        recoveryAllowed = false;
        const second = await degradeIrreducibleUserInputs([message], ctx, 8_192, cache, request);
        expect(second[0] === message).toBe(true);
        expect(cache.activePaths.size).toBe(0);
      } finally { await cleanupUserInputDegradationCache(cache); }
    });
    it('does not treat an ordinary message as degradable merely because the configured window is below the reserve floor', async () => {
      const message: KodaXMessage = { role: 'user', content: 'hello' };
      const cache = createUserInputDegradationCache();

      const degraded = await degradeIrreducibleUserInputs(
        [message],
        { backups: new Map() },
        1_000,
        cache, { currentTokens: estimateTokens([...[message]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );

      expect(degraded).toEqual([message]);
      expect(cache.artifactPaths.size).toBe(0);
    });

    it('degrades an irreducibly oversized user input to preview + pointer', async () => {
      const oversized = `huge log\n${'evidence '.repeat(200_000)}`;
      const messages = [
        { role: 'system' as const, content: 'sys' },
        { role: 'user' as const, content: oversized },
        { role: 'assistant' as const, content: 'ack' },
      ];

      const cache = createUserInputDegradationCache();
      const degraded = await degradeIrreducibleUserInputs(
        messages,
        { backups: new Map() },
        100_000,
        cache, { currentTokens: estimateTokens([...messages]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );

      // The request copy is degraded; the original transcript is untouched.
      expect(degraded[1]!.content).toContain('KODAX_RESULT_INCOMPLETE');
      expect(degraded[1]!.content).toContain('Full output saved to:');
      expect(degraded[1]!.content).toContain('read with offset/limit');
      expect(String(degraded[1]!.content).length).toBeLessThan(oversized.length / 10);
      expect(messages[1]!.content).toBe(oversized);
      expect(degraded.at(-1)).toMatchObject({ role: 'system', _source: 'capacity-input-context' });
      expect(messages.some(message => message.role === 'system' && message.content.includes('KodaX context recovery:'))).toBe(false);
      expect(degraded[0]!.content).toBe('sys');
      expect(degraded[2]!.content).toBe('ack');
      expect(cache.artifactPaths.size).toBe(1);
      const [artifactPath] = cache.artifactPaths;
      expect(artifactPath).toMatch(/^kodax-transient:\/\/text\/[0-9a-f]{64}$/);
      expect(readTransientTextArtifact(artifactPath!)).toBe(oversized);
      expect(await fs.readdir(tempDir)).toEqual([]);

      await cleanupUserInputDegradationCache(cache);
      expect(readTransientTextArtifact(artifactPath!)).toBeUndefined();
    });

    it('keeps ordinary large messages verbatim and reuses the cache', async () => {
      // Fits a legal request on its own (~under max input at floor reserve),
      // so no degradation even though it is large.
      const large = 'x '.repeat(10_000);
      const message = { role: 'user' as const, content: large };
      const cache = createUserInputDegradationCache();

      const first = await degradeIrreducibleUserInputs(
        [message],
        { backups: new Map() },
        100_000,
        cache, { currentTokens: estimateTokens([...[message]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );
      expect(first[0]!.content).toBe(large);
      expect(await fs.readdir(tempDir)).toEqual([]);

      // An irreducible message is degraded once and served from the cache on
      // the next request assembly.
      const oversized = { role: 'user' as const, content: 'y '.repeat(400_000) };
      const second = await degradeIrreducibleUserInputs(
        [oversized, message],
        { backups: new Map() },
        100_000,
        cache, { currentTokens: estimateTokens([...[oversized, message]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );
      expect(second[0]!.content).toContain('KODAX_RESULT_INCOMPLETE');
      const degradedContent = second[0]!.content;
      const third = await degradeIrreducibleUserInputs(
        [oversized],
        { backups: new Map() },
        100_000,
        cache, { currentTokens: estimateTokens([...[oversized]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );
      expect(third[0]!.content).toBe(degradedContent);
      expect(cache.artifactPaths.size).toBe(1);
      await cleanupUserInputDegradationCache(cache);
    });

    it('owns and removes every artifact for concurrent oversized messages', async () => {
      const first = { role: 'user' as const, content: `first\n${'a '.repeat(400_000)}` };
      const second = { role: 'user' as const, content: `second\n${'b '.repeat(400_000)}` };
      const cache = createUserInputDegradationCache();

      const degraded = await degradeIrreducibleUserInputs(
        [first, second],
        { backups: new Map() },
        100_000,
        cache, { currentTokens: estimateTokens([...[first, second]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );

      expect(degraded.filter(message => message.role === 'user')).toHaveLength(2);
      expect(cache.artifactPaths.size).toBe(2);
      const artifactPaths = [...cache.artifactPaths];
      expect(artifactPaths.map((value) => readTransientTextArtifact(value)))
        .toEqual(expect.arrayContaining([first.content, second.content]));
      expect(await fs.readdir(tempDir)).toEqual([]);

      await cleanupUserInputDegradationCache(cache);
      expect(artifactPaths.every((value) => readTransientTextArtifact(value) === undefined)).toBe(true);
    });

    it('skips tool_result-bearing user messages', async () => {
      const message: KodaXMessage = {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'x' }],
      };
      const degraded = await degradeIrreducibleUserInputs(
        [message],
        { backups: new Map() },
        1_000,
        createUserInputDegradationCache(), { currentTokens: estimateTokens([...[message]]), reservedResponseTokens: 3000, canReadPagedContent: true },
      );
      expect(degraded[0]).toBe(message);
    });

    it('trusts API-calibrated currentTokens below capacity even when non-replayed historical thinking inflates raw local estimates', async () => {
      const retainInput = vi.fn(async () => ['keep']);
      const messages: KodaXMessage[] = [
        {
          role: 'user',
          content: '[对话历史摘要]\n\n' + 'old summary checkpoint '.repeat(12_000),
          _synthetic: true,
          _source: 'compaction-checkpoint',
        },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'internal chain of thought '.repeat(40_000) },
            { type: 'text', text: 'Done inspecting.' },
          ],
        },
        {
          role: 'user',
          content: 'Keep checking the remaining module.',
        },
      ];
      // Raw estimateTokens(messages) exceeds 262,144 because of historical thinking,
      // but API-calibrated currentTokens is 215,356 (< maxInput at floor reserve).
      const degraded = await degradeIrreducibleUserInputs(
        messages,
        { backups: new Map() },
        262_144,
        createUserInputDegradationCache(),
        {
          currentTokens: 215_356,
          reservedResponseTokens: 32_768,
          includeThinking: false,
          canReadPagedContent: true,
          retainInput,
        },
      );
      expect(degraded).toEqual(messages);
      expect(retainInput).not.toHaveBeenCalled();
    });

    it('never selects synthetic compaction checkpoints for retainUserInput even when genuinely over capacity', async () => {
      const retainInput = vi.fn(async () => ['real requirement']);
      const checkpoint: KodaXMessage = {
        role: 'user',
        content: '[对话历史摘要]\n\n' + 'historical checkpoint '.repeat(25_000),
        _synthetic: true,
        _source: 'compaction-checkpoint',
      };
      const realUser: KodaXMessage = {
        role: 'user',
        content: 'real requirement\n' + 'user detail '.repeat(45_000),
      };
      const cache = createUserInputDegradationCache();
      const degraded = await degradeIrreducibleUserInputs(
        [checkpoint, realUser],
        { backups: new Map() },
        100_000,
        cache,
        {
          currentTokens: 150_000,
          reservedResponseTokens: 3_000,
          includeThinking: false,
          canReadPagedContent: true,
          retainInput,
        },
      );
      expect(degraded[0]).toBe(checkpoint);
      expect(retainInput).toHaveBeenCalledTimes(1);
      expect(retainInput).toHaveBeenCalledWith(realUser.content);
      await cleanupUserInputDegradationCache(cache);
    });

    it('reports reason="input_retention_failed" with requiredTokens > availableTokens when retention fails under true capacity overflow', async () => {
      const realUser: KodaXMessage = {
        role: 'user',
        content: 'important constraint\n' + 'payload '.repeat(60_000),
      };
      const cache = createUserInputDegradationCache();
      let caught: unknown;
      try {
        await degradeIrreducibleUserInputs(
          [realUser],
          { backups: new Map() },
          100_000,
          cache,
          {
            currentTokens: 120_000,
            reservedResponseTokens: 16_000,
            includeThinking: false,
            canReadPagedContent: true,
            retainInput: async () => { throw new Error('User input memory must be a JSON array.'); },
          },
        );
      } catch (error) {
        caught = error;
      } finally {
        await cleanupUserInputDegradationCache(cache);
      }
      expect(caught).toMatchObject({
        name: 'ContextCapacityError',
        reason: 'input_retention_failed',
      });
      const capError = caught as { requiredTokens: number; availableTokens: number; operation: string };
      expect(capError.requiredTokens).toBeGreaterThan(capError.availableTokens);
      expect(capError.operation).not.toContain('invalid JSON');

      const blockedPayloads: Array<Record<string, unknown>> = [];
      await waitForContextRecovery(caught, [realUser], {
        onContextCapacityBlocked: async (info) => {
          blockedPayloads.push(info as Record<string, unknown>);
        },
      });
      expect(blockedPayloads).toHaveLength(1);
      expect(blockedPayloads[0]).toMatchObject({
        reason: 'input_retention_failed',
        detail: 'Unable to safely retain oversized user input within context limits',
      });
      expect(String(blockedPayloads[0]?.detail)).not.toContain('invalid JSON');
    });

    it('projects internal retainUserInput chunk-budget overflow onto the outer request budget so requiredTokens > availableTokens always holds', async () => {
      const oversized: KodaXMessage = {
        role: 'user',
        content: 'Binding requirement line '.repeat(4_000),
      };
      const cache = createUserInputDegradationCache();
      let caught: unknown;
      try {
        await degradeIrreducibleUserInputs(
          [oversized],
          { backups: new Map() },
          16_384,
          cache,
          {
            currentTokens: 20_000,
            reservedResponseTokens: 4_096,
            canReadPagedContent: true,
            retainInput: (text) => retainUserInput(text, 16_384, async (chunk) => JSON.stringify([chunk])),
          },
        );
      } catch (err) {
        caught = err;
      } finally {
        await cleanupUserInputDegradationCache(cache);
      }
      expect(caught).toMatchObject({
        name: 'ContextCapacityError',
        reason: 'input_retention_failed',
      });
      const capError = caught as { requiredTokens: number; availableTokens: number };
      expect(capError.availableTokens).toBe(16_384);
      expect(capError.requiredTokens).toBeGreaterThan(capError.availableTokens);
    });

    it('keeps consistent thinking accounting across resolveContextTokenCount and rebaseContextTokenSnapshot', () => {
      const messages: KodaXMessage[] = [
        { role: 'user', content: 'Analyze the workspace.' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'long internal chain of thought '.repeat(2_000) },
            { type: 'text', text: 'Analysis complete.' },
          ],
        },
      ];
      const snapshot = {
        currentTokens: 1_530,
        baselineEstimatedTokens: estimateTokens(messages, { includeThinking: false }),
        includeThinking: false,
        source: 'api' as const,
      };
      // Callers omitting estimateOptions must NOT count historical thinking as a delta.
      expect(resolveContextTokenCount(messages, snapshot)).toBe(1_530);
      const rebased = rebaseContextTokenSnapshot(messages, snapshot);
      expect(rebased.currentTokens).toBe(1_530);
      expect(rebased.includeThinking).toBe(false);
    });
  });

  describe('applyContextCapacityReserveOverride', () => {
    it('keeps the reserve when the request already fits', () => {
      const provider = fakeProvider(32_000);
      const effective = applyContextCapacityReserveOverride(provider, {
        contextWindow: 200_000,
        currentTokens: 100_000,
      });
      expect(effective).toBe(32_000);
    });

    it('shrinks the wire reserve while over capacity and never below the floor', () => {
      const provider = fakeProvider(64_000);
      const effective = applyContextCapacityReserveOverride(provider, {
        contextWindow: 100_000,
        currentTokens: 50_000,
      });
      expect(effective).toBeLessThan(64_000);

      const floored = applyContextCapacityReserveOverride(fakeProvider(64_000), {
        contextWindow: 100_000,
        currentTokens: 97_000,
      });
      expect(floored).toBe(3_000);
    });

    it('does not raise an already-shrunk reserve', () => {
      const provider = fakeProvider(64_000);
      const effective = applyContextCapacityReserveOverride(provider, {
        maxOutputTokens: 8_000,
        contextWindow: 100_000,
        currentTokens: 90_000,
      });
      // 90k + 8k + margin > 100k → shrink applies.
      expect(effective).toBeLessThanOrEqual(8_000);
    });
  });
});
