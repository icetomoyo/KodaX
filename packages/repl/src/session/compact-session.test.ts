/**
 * FEATURE_247 (R6) — imperative compactSession.
 *
 * Covers the non-LLM paths (never-throws + no-op + manager exposure). The full
 * summarize-and-rewrite path calls the provider LLM and is exercised by the
 * REPL /compact command's own coverage; here we lock the SDK contract shape.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kodax-ai/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/agent')>();
  return { ...actual, compact: vi.fn() };
});

import {
  COMPACTED_HISTORY_RECOVERY_GUIDANCE,
  COMPACTION_SUMMARY_PREFIX,
  compact as mockedCompact,
  createSessionLineage,
  estimateTokens,
  getSessionMessagesFromLineage,
  type CompactionResult,
} from '@kodax-ai/agent';
import { KodaXBaseProvider, registerModelProvider, type KodaXProviderConfig } from '@kodax-ai/llm';

import {
  cancelPromptCacheWarming,
  resolveProvider,
} from '@kodax-ai/coding';
import {
  runWithPromptCacheWarming,
  streamKeepingCacheWarm,
} from '../../../coding/src/agent-runtime/prompt-cache-warmer.js';
import { FileSessionStorage } from '../interactive/storage.js';
import { compactSession } from './compact-session.js';
import { createSessionManager } from './public-api.js';

const compactMock = mockedCompact as unknown as ReturnType<typeof vi.fn>;

function tmpDir(label: string): string {
  const dir = path.join(os.tmpdir(), `kodax-compact-${label}-${process.pid}-${Date.now()}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

beforeEach(() => {
  compactMock.mockReset();
});

describe('FEATURE_247 R6: compactSession', () => {
  it('restores modified-file context with the same bounded attachments as automatic compaction', async () => {
    const file = path.join(os.tmpdir(), `compact-file-${randomUUID()}.txt`);
    fs.writeFileSync(file, 'EXACT_MODIFIED_FILE_CONTENT');
    const storage = new FileSessionStorage();
    vi.spyOn(storage, 'load').mockResolvedValue({ messages: [{ role: 'user', content: 'Continue' }],
      title: 'Attachments', gitRoot: '' });
    vi.spyOn(storage, 'save').mockResolvedValue(undefined);
    compactMock.mockResolvedValue({ compacted: true,
      messages: [{ role: 'user', _source: 'compaction-checkpoint', _synthetic: true,
        content: `${COMPACTION_SUMMARY_PREFIX}Summary` }], summary: 'Summary',
      tokensBefore: 4_000, tokensAfter: 100, entriesRemoved: 1,
      artifactLedger: [{ id: 'modified', kind: 'file_modified', target: file,
        timestamp: '2026-09-08T00:00:00.000Z', action: 'edit' }],
    } satisfies CompactionResult);
    try {
      const result = await compactSession('attachments', { storage, provider: 'anthropic',
        contextWindow: 200_000 });
      expect(JSON.stringify(result.messages)).toContain('EXACT_MODIFIED_FILE_CONTENT');
    } finally { fs.unlinkSync(file); }
  });

  it('passes through and persists memorySeed when compaction produces one', async () => {
    const storage = new FileSessionStorage({ sessionsDir: tmpDir('memory-seed') });
    await storage.save('seed-session', {
      messages: [
        { role: 'user', content: 'Keep API strict' },
        { role: 'assistant', content: 'Acknowledged.' },
      ],
      title: 'Seed',
      gitRoot: '/tmp/x',
    });
    const memorySeed = {
      objective: 'Ship cache hardening',
      constraints: ['No any types'],
      progress: { completed: ['Warmer cap'], inProgress: ['Memory seed'], blockers: [] },
      keyDecisions: ['Split into two batches'],
      nextSteps: ['Verify host protocol snapshots'],
      keyContext: ['KBot uses toolMode: script'],
      importantTargets: ['packages/llm/src/cache-warming.ts'],
      tombstones: [],
    };
    compactMock.mockResolvedValue({
      compacted: true,
      messages: [{ role: 'user', _source: 'compaction-checkpoint', _synthetic: true,
        content: `${COMPACTION_SUMMARY_PREFIX}Summary` }],
      summary: 'Summary',
      tokensBefore: 12_000,
      tokensAfter: 1_200,
      entriesRemoved: 2,
      memorySeed,
    } satisfies CompactionResult);

    const result = await compactSession('seed-session', {
      storage,
      provider: 'anthropic',
      contextWindow: 200_000,
    });

    expect(result.compacted).toBe(true);
    expect(result.memorySeed).toEqual(memorySeed);
    const persisted = await storage.load('seed-session');
    const compactionEntry = persisted?.lineage?.entries.find((entry) => entry.type === 'compaction');
    expect(compactionEntry?.type === 'compaction' ? compactionEntry.memorySeed : undefined).toEqual(memorySeed);
  });
  it('returns compacted:false with a reason for a missing session (never throws)', async () => {
    const r = await compactSession('does-not-exist', { sessionsDir: tmpDir('missing') });
    expect(r.compacted).toBe(false);
    expect(r.reason).toContain('not found');
    expect(r.failed).toBe(true);
    expect(r.messages).toEqual([]);
  });

  it('is a no-op (no rewrite) for a session too small to compact', async () => {
    const storage = new FileSessionStorage({ sessionsDir: tmpDir('tiny') });
    await storage.save('tiny', {
      messages: [{ role: 'user', content: 'hi' }],
      title: 'Tiny',
      gitRoot: '/tmp/x',
    });

    compactMock.mockResolvedValue({
      compacted: false,
      messages: [{ role: 'user', content: 'hi' }],
      tokensBefore: 1,
      tokensAfter: 1,
      entriesRemoved: 0,
    } satisfies CompactionResult);

    const r = await compactSession('tiny', { storage, provider: 'anthropic' });

    expect(r.compacted).toBe(false);
    expect(r.reason).toBe('no compaction needed');
    // Nothing to compact is an answer, not a failure.
    expect(r.failed).toBeUndefined();
    // The session is left untouched.
    const after = await storage.load('tiny');
    expect(after?.messages.length).toBe(1);
  });

  it('createSessionManager exposes a compactSession method', () => {
    const mgr = createSessionManager({ sessionsDir: tmpDir('mgr') });
    expect(typeof mgr.compactSession).toBe('function');
  });

  it('captures the exact flat history before compacting a stale lineage', async () => {
    const storage = new FileSessionStorage({ sessionsDir: tmpDir('exact-base') });
    const exactMessages = [
      { role: 'user' as const, content: 'exact request' },
      { role: 'assistant' as const, content: 'EXACT_RESPONSE_MISSING_FROM_LINEAGE' },
    ];
    const load = vi.spyOn(storage, 'load').mockResolvedValue({
      messages: exactMessages,
      title: 'Exact base',
      gitRoot: '/tmp/x',
      lineage: createSessionLineage([exactMessages[0]!]),
    });
    const save = vi.spyOn(storage, 'save').mockResolvedValue(undefined);
    const summary = 'Exact-base summary.';
    compactMock.mockResolvedValue({
      compacted: true,
      messages: [{
        role: 'user',
        content: `${COMPACTION_SUMMARY_PREFIX}${summary}${COMPACTED_HISTORY_RECOVERY_GUIDANCE}`,
        _source: 'compaction-checkpoint',
        _synthetic: true,
      }],
      summary,
      tokensBefore: 1_000,
      tokensAfter: 20,
      entriesRemoved: 2,
      anchor: { summary, reason: 'manual', tokensBefore: 1_000, tokensAfter: 20, entriesRemoved: 2 },
    } satisfies CompactionResult);

    await compactSession('exact-base', { storage, provider: 'anthropic' });

    expect(load).toHaveBeenCalledWith('exact-base');
    const saved = save.mock.calls[0]?.[1];
    expect(saved?.lineage?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'message',
        message: expect.objectContaining({
          content: 'EXACT_RESPONSE_MISSING_FROM_LINEAGE',
        }),
      }),
    ]));
  });

  it('includes post-compact attachments in returned and persisted token counts', async () => {
    const storage = new FileSessionStorage({ sessionsDir: tmpDir('attachments') });
    await storage.save('attachments', {
      messages: [{ role: 'user', content: 'original history' }],
      title: 'Attachments',
      gitRoot: '/tmp/x',
    });
    const summaryMessage = {
      role: 'user' as const,
      content: '[对话历史摘要]\n\nComplete summary.',
      _source: 'compaction-checkpoint' as const,
      _synthetic: true,
    };
    const result: CompactionResult = {
      compacted: true,
      messages: [summaryMessage],
      summary: 'Complete summary.',
      tokensBefore: 1_000,
      tokensAfter: estimateTokens([summaryMessage]),
      entriesRemoved: 1,
      artifactLedger: [{
        id: 'artifact-1',
        kind: 'file_read',
        sourceTool: 'read',
        action: 'read',
        target: 'src/example.ts',
        displayTarget: 'src/example.ts',
        summary: 'Read src/example.ts',
        timestamp: '2026-07-21T00:00:00.000Z',
      }],
      anchor: {
        summary: 'Complete summary.',
        tokensBefore: 1_000,
        tokensAfter: estimateTokens([summaryMessage]),
        entriesRemoved: 1,
        reason: 'manual',
      },
    };
    compactMock.mockResolvedValue(result);

    const compacted = await compactSession('attachments', {
      storage,
      provider: 'anthropic',
      requestId: 'request-1',
    });
    const persisted = await storage.load('attachments');
    const lineageMessages = getSessionMessagesFromLineage(persisted!.lineage!);
    const activeCompaction = [...persisted!.lineage!.entries]
      .reverse()
      .find((entry) => entry.type === 'compaction');

    // The compaction says which request asked for it, so the same request sent again can be recognised.
    expect(activeCompaction).toMatchObject({ requestId: 'request-1' });
    expect(compacted.tokensAfter).toBe(estimateTokens(lineageMessages));
    expect(compacted.messages).toEqual(lineageMessages);
    expect(persisted?.messages).toEqual(lineageMessages);
    expect(activeCompaction?.tokensAfter).toBe(compacted.tokensAfter);
    expect(compacted.tokensAfter).toBeGreaterThan(result.tokensAfter);
  });

  it('reuses warm recorded prefix on manual /compact only when it matches stored transcript, and rejects stale snapshots', async () => {
    const sessionsDir = tmpDir('warm-match');
    const storage = new FileSessionStorage({ sessionsDir });
    const sessionId = `warm-${randomUUID()}`;
    const provider = resolveProvider('anthropic');
    const model = provider.getModel();

    const baseMessages = [
      { role: 'user' as const, content: 'first prompt' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'first reply' }] },
    ];
    await storage.save(sessionId, {
      id: sessionId,
      title: 'warm session',
      messages: baseMessages,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      runtimeInfo: { provider: 'anthropic', model },
    });

    // Record a matching completed root request in prompt-cache-warmer.
    const fakeWarmProvider = {
      name: 'anthropic',
      getModel: () => model,
      getCacheCapabilities: () => undefined,
      getReasoningCapability: () => 'none' as const,
      getReasoningProfile: () => undefined,
      stream: async () => ({
        textBlocks: [{ type: 'text' as const, text: 'first reply' }],
        toolBlocks: [],
        thinkingBlocks: [],
      }),
    };
    const recordWarm = async () => {
      await runWithPromptCacheWarming({ session: { id: sessionId } }, () =>
        streamKeepingCacheWarm(
          fakeWarmProvider,
          [
            { role: 'user', content: '=== Managed Run Context ===', _synthetic: true, _source: 'managed-run-context' },
            { role: 'user', content: 'first prompt' },
          ],
          [{ name: 'read', description: 'Read file', input_schema: { type: 'object', properties: {} } }],
          'WARM SYSTEM PROMPT',
          { enabled: true, effort: 'high' },
          { modelOverride: model, promptCacheKey: 'affinity-123' },
          undefined,
        ),
      );
    };

    try {
      await recordWarm();
      compactMock.mockResolvedValue({
        compacted: false,
        messages: baseMessages,
        tokensBefore: 100,
        tokensAfter: 100,
        entriesRemoved: 0,
      } satisfies CompactionResult);

      await compactSession(sessionId, { storage, provider: 'anthropic', model });
      expect(compactMock).toHaveBeenCalledTimes(1);
      // Matching warm snapshot is reused with system, tools, reasoning, cacheMessages, breakpoint, and promptCacheKey.
      expect(compactMock.mock.calls[0]?.[5]).toBe('WARM SYSTEM PROMPT');
      expect(compactMock.mock.calls[0]?.[12]).toMatchObject({
        tools: [{ name: 'read' }],
        reasoning: { enabled: true, effort: 'high' },
        messageCacheBreakpoint: 2,
      });
      expect(compactMock.mock.calls[0]?.[14]).toEqual({ promptCacheKey: 'affinity-123' });

      // Now diverge the stored transcript on disk (simulating an extra turn or rewind).
      const divergedMessages = [
        ...baseMessages,
        { role: 'user' as const, content: 'newer turn not in recorded snapshot' },
      ];
      await storage.save(sessionId, {
        id: sessionId,
        title: 'warm session',
        messages: divergedMessages,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        runtimeInfo: { provider: 'anthropic', model },
      });

      compactMock.mockClear();
      await compactSession(sessionId, { storage, provider: 'anthropic', model });
      expect(compactMock).toHaveBeenCalledTimes(1);
      // Stale snapshot must be rejected so newer stored messages are never dropped.
      expect(compactMock.mock.calls[0]?.[5]).toBeUndefined();
      expect(compactMock.mock.calls[0]?.[12]).toBeUndefined();
      expect(compactMock.mock.calls[0]?.[14]).toBeUndefined();
    } finally {
      cancelPromptCacheWarming(sessionId);
    }
  });

  it('keeps the plain summary request for a Provider that does not lower the ephemeral suffix', async () => {
    const sessionsDir = tmpDir('no-ephemeral-suffix');
    const storage = new FileSessionStorage({ sessionsDir });
    const sessionId = `plain-${randomUUID()}`;
    // Extends the base class without `supportsEphemeralSuffix()`, so it reports that it
    // does not put `streamOptions.ephemeralSuffix` onto the wire.
    class PlainProvider extends KodaXBaseProvider {
      readonly name = 'compact-plain-provider';
      readonly supportsThinking = false;
      protected readonly config: KodaXProviderConfig = {
        apiKeyEnv: 'KODAX_COMPACT_PLAIN_TEST_KEY', model: 'plain-model', supportsThinking: false,
      };
    }
    const unregister = registerModelProvider('compact-plain-provider', () => new PlainProvider());
    vi.stubEnv('KODAX_COMPACT_PLAIN_TEST_KEY', 'test-only');
    const messages = [
      { role: 'user' as const, content: 'first prompt' },
      { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'first reply' }] },
    ];
    await storage.save(sessionId, {
      id: sessionId,
      title: 'plain session',
      messages,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      runtimeInfo: { provider: 'compact-plain-provider', model: 'plain-model' },
    });
    try {
      // A warm snapshot that matches the stored transcript.
      await runWithPromptCacheWarming({ session: { id: sessionId } }, () =>
        streamKeepingCacheWarm(
          {
            name: 'compact-plain-provider',
            getModel: () => 'plain-model',
            getCacheCapabilities: () => undefined,
            getReasoningCapability: () => 'none',
            getReasoningProfile: () => undefined,
            stream: async () => ({
              textBlocks: [{ type: 'text', text: 'first reply' }],
              toolBlocks: [],
              thinkingBlocks: [],
            }),
          },
          [{ role: 'user', content: 'first prompt' }],
          [],
          'WARM SYSTEM PROMPT',
          undefined,
          { modelOverride: 'plain-model' },
          undefined,
        ),
      );
      compactMock.mockResolvedValue({
        compacted: false,
        messages,
        tokensBefore: 100,
        tokensAfter: 100,
        entriesRemoved: 0,
      } satisfies CompactionResult);

      await compactSession(sessionId, { storage, provider: 'compact-plain-provider', model: 'plain-model' });
      expect(compactMock).toHaveBeenCalledTimes(1);
      // The summary instruction rides the ephemeral suffix. Reusing the warm prefix here
      // would ask for a summary without any instruction, so the plain request is kept.
      expect(compactMock.mock.calls[0]?.[5]).toBeUndefined();
      expect(compactMock.mock.calls[0]?.[12]).toBeUndefined();
    } finally {
      cancelPromptCacheWarming(sessionId);
      vi.unstubAllEnvs();
      unregister();
    }
  });
});
