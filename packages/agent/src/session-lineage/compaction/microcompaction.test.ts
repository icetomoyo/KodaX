import { describe, expect, it } from 'vitest';
import { KODAX_INTERRUPTED_TOOL_RESULT_MARKER, type KodaXMessage } from '@kodax-ai/llm';
import { microcompact, DEFAULT_MICROCOMPACTION_CONFIG } from './microcompaction.js';

const ACTIVE_MICROCOMPACTION_CONFIG = {
  ...DEFAULT_MICROCOMPACTION_CONFIG,
  enabled: true,
};

function createTextMessage(role: KodaXMessage['role'], content: string): KodaXMessage {
  return { role, content };
}

function createToolUseMessage(
  toolName: string,
  toolId: string,
  input: Record<string, unknown> = {},
): KodaXMessage {
  return {
    role: 'assistant',
    content: [
      {
        type: 'tool_use',
        id: toolId,
        name: toolName,
        input,
      },
    ],
  };
}

function createToolResultMessage(
  toolUseId: string,
  content: string,
  metadata?: Record<string, unknown>,
): KodaXMessage {
  return {
    role: 'user',
    content: [
      {
        type: 'tool_result',
        tool_use_id: toolUseId,
        content,
        ...(metadata ? { metadata } : {}),
      },
    ],
  };
}

/** Generate N turns of filler to push earlier messages past maxAge. */
function filler(n: number): KodaXMessage[] {
  return Array(n).fill(null).flatMap((_, i) => [
    createTextMessage('user', `task ${i}`),
    createTextMessage('assistant', `response ${i}`),
  ]);
}

describe('microcompaction', () => {
  it('preserves complete nested-image results while clearing eligible text-only arrays', () => {
    const imageResult: KodaXMessage = { role: 'user', content: [{ type: 'tool_result',
      tool_use_id: 'image', content: [{ type: 'text', text: 'Image context' },
        { type: 'image', path: '/image.png' }] }] };
    const textResult: KodaXMessage = { role: 'user', content: [{ type: 'tool_result',
      tool_use_id: 'text', content: [{ type: 'text', text: 'Old text' }] }] };
    const messages = [createToolUseMessage('read', 'image'), imageResult,
      createToolUseMessage('read', 'text'), textResult, ...filler(3)];
    const original = structuredClone(messages);
    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    expect(result[1]).toBe(imageResult);
    expect(result[3]).toMatchObject({ content: [{ content: '[Cleared: read]' }] });
    expect(messages).toEqual(original);
    expect(microcompact(messages)).toBe(messages);
  });

  it('clears aged tool_result blocks containing video items while preserving recent video results and image-only results', () => {
    const agedVideoResult: KodaXMessage = {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'old_vid',
        content: [
          { type: 'text', text: 'Video read successfully: demo.mp4 (2.0 MiB)' },
          { type: 'video', path: 'out/demo.mp4', mediaType: 'video/mp4' },
        ],
      }],
    };
    const recentVideoResult: KodaXMessage = {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'new_vid',
        content: [
          { type: 'text', text: 'Video read successfully: recent.mp4 (1.0 MiB)' },
          { type: 'video', path: 'out/recent.mp4', mediaType: 'video/mp4' },
        ],
      }],
    };
    const agedMixedResult: KodaXMessage = {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'mixed',
        content: [
          { type: 'image', path: '/keep.png', mediaType: 'image/png' },
          { type: 'video', path: 'out/drop.mp4', mediaType: 'video/mp4' },
        ],
      }],
    };
    const messages: KodaXMessage[] = [
      createToolUseMessage('read', 'old_vid', { path: 'out/demo.mp4' }),
      agedVideoResult,
      createToolUseMessage('read', 'mixed', { path: 'out/drop.mp4' }),
      agedMixedResult,
      ...filler(3),
      createToolUseMessage('read', 'new_vid', { path: 'out/recent.mp4' }),
      recentVideoResult,
    ];
    const original = structuredClone(messages);

    const result = microcompact(messages, { enabled: true, maxAge: 2, protectedTools: [] });

    // Aged video-only tool_result cleared to `[Cleared: <preview> (video)]`
    expect(result[1]).toMatchObject({
      content: [{ type: 'tool_result', tool_use_id: 'old_vid', content: '[Cleared: read demo.mp4 (video)]' }],
    });
    // Mixed image+video tool_result preserves image and clears aged video item
    expect(result[3]).toMatchObject({
      content: [{
        type: 'tool_result',
        tool_use_id: 'mixed',
        content: [
          { type: 'image', path: '/keep.png', mediaType: 'image/png' },
          { type: 'text', text: '[Cleared: read drop.mp4 (video)]' },
        ],
      }],
    });
    // Recent video tool_result preserved untouched
    expect(result[result.length - 1]).toBe(recentVideoResult);
    // Input never mutated
    expect(messages).toEqual(original);
  });

  it('returns the same array when disabled', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'hello'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      createToolResultMessage('tool_1', 'file content'),
      createTextMessage('user', 'follow-up'),
    ];

    const config = { enabled: false, maxAge: 20, protectedTools: [] as string[] };
    const result = microcompact(messages, config);

    expect(result).toBe(messages);
  });

  it('returns the same array for empty messages', () => {
    const messages: KodaXMessage[] = [];
    const result = microcompact(messages);

    expect(result).toBe(messages);
  });

  it('returns the same array when no compaction is needed', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'hello'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      createToolResultMessage('tool_1', 'file content'),
      createTextMessage('assistant', 'response'),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 20,
      protectedTools: [],
    });

    expect(result).toBe(messages);
  });

  it('clears tool result content older than maxAge turns', () => {
    const messages: KodaXMessage[] = [
      // Turn 0
      createTextMessage('user', 'task 1'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      createToolResultMessage('tool_1', 'original content 1'),
      // Turn 1
      createTextMessage('user', 'task 2'),
      createToolUseMessage('read', 'tool_2', { path: 'src/main.ts' }),
      createToolResultMessage('tool_2', 'original content 2'),
      createTextMessage('assistant', 'response'),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: [],
    });

    // Tool result at index 2 (turn 0) should be cleared with rich preview
    const resultBlock = (result[2]?.content as { content: string }[])[0];
    expect(resultBlock?.content).toContain('[Cleared:');
    expect(resultBlock?.content).toContain('read');
    expect(resultBlock?.content).toContain('auth.ts');

    // Tool result at index 5 (turn 1) should NOT be cleared (age < maxAge)
    const recentBlock = (result[5]?.content as { content: string }[])[0];
    expect(recentBlock?.content).toBe('original content 2');
  });

  it('keeps a structured recovery pointer visible when clearing an old result', () => {
    const outputPath = 'C:\\Users\\test\\.kodax\\tool-results\\full-output.txt';
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('grep', 'tool_recoverable', { path: 'src', pattern: 'token' }),
      createToolResultMessage('tool_recoverable', 'short preview', {
        outputPath,
        truncated: true,
        capacityFallback: true,
      }),
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toContain('[Cleared:');
    expect(block?.content).toContain('KODAX_RESULT_INCOMPLETE');
    expect(block?.content).toContain(outputPath);
  });

  it('generates rich preview for bash commands', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('bash', 'tool_1', { command: 'git status --porcelain' }),
      createToolResultMessage('tool_1', 'M src/auth.ts\nM src/main.ts'),
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toContain('[Cleared:');
    expect(block?.content).toContain('git');
  });

  it('generates rich preview for grep with pattern', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('grep', 'tool_1', { path: 'src/auth.ts', pattern: 'validateToken' }),
      createToolResultMessage('tool_1', 'line 42: export function validateToken'),
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toContain('[Cleared:');
    expect(block?.content).toContain('grep');
    expect(block?.content).toContain('auth.ts');
    expect(block?.content).toContain('validateToken');
  });

  it('does not clear protected tools', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'ask a question'),
      createToolUseMessage('ask_user_question', 'tool_1'),
      createToolResultMessage('tool_1', 'user response'),
      ...filler(40),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: ['ask_user_question'],
    });

    const protectedBlock = (result[2]?.content as { content: string }[])[0];
    expect(protectedBlock?.content).toBe('user response');
  });

  it('does not re-process already-cleared results', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      {
        role: 'user',
        content: [
          {
            type: 'tool_result' as const,
            tool_use_id: 'tool_1',
            content: '[Cleared: read auth.ts]',
          },
        ],
      },
      ...filler(30),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: [],
    });

    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toBe('[Cleared: read auth.ts]');
  });

  it('also skips already-pruned results', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      {
        role: 'user',
        content: [
          {
            type: 'tool_result' as const,
            tool_use_id: 'tool_1',
            content: '[Pruned: read auth.ts]',
          },
        ],
      },
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toBe('[Pruned: read auth.ts]');
  });

  it('does not mutate the input messages array', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      createToolResultMessage('tool_1', 'original content'),
      ...filler(30),
    ];

    const originalContent = JSON.stringify(messages[2]);

    microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: [],
    });

    expect(JSON.stringify(messages[2])).toBe(originalContent);
  });

  it('keeps complete results with the default configuration', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      createToolUseMessage('read', 'tool_1', { path: 'src/auth.ts' }),
      createToolResultMessage('tool_1', 'original content'),
      ...filler(50),
    ];

    const result = microcompact(messages);

    const block = (result[2]?.content as { content: string }[])[0];
    expect(result).toBe(messages);
    expect(block?.content).toBe('original content');
  });

  it('handles messages with string content (no tool results)', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'hello'),
      createTextMessage('assistant', 'hi'),
      createTextMessage('user', 'how are you'),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: [],
    });

    expect(result).toBe(messages);
  });

  it('clears multiple tool results in the same message', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tool_1', name: 'read', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 'tool_2', name: 'read', input: { path: 'b.ts' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tool_1', content: 'content 1' },
          { type: 'tool_result', tool_use_id: 'tool_2', content: 'content 2' },
        ],
      },
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const blocks = result[2]?.content as { content: string }[];
    expect(blocks[0]?.content).toContain('[Cleared:');
    expect(blocks[1]?.content).toContain('[Cleared:');
  });

  it('handles mixed content blocks (text + tool results)', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task 1'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me read the file:' },
          { type: 'tool_use', id: 'tool_1', name: 'read', input: { path: 'src/auth.ts' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Here is the result:' },
          { type: 'tool_result', tool_use_id: 'tool_1', content: 'file content' },
        ],
      },
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const blocks = result[2]?.content as { type: string; text?: string; content?: string }[];
    expect(blocks[0]?.type).toBe('text');
    expect(blocks[0]?.text).toBe('Here is the result:');
    expect(blocks[1]?.content).toContain('[Cleared:');
    expect(blocks[1]?.content).toContain('auth.ts');
  });

  it('correctly identifies tool names from preceding tool_use blocks', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task'),
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tool_1', name: 'custom_tool_name', input: {} },
        ],
      },
      createToolResultMessage('tool_1', 'result'),
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const block = (result[2]?.content as { content: string }[])[0];
    expect(block?.content).toContain('custom_tool_name');
  });

  it('preserves thinking blocks in old assistant messages (not cleared)', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task'),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'This is a long reasoning chain about the problem...', signature: 'sig123' },
          { type: 'text', text: 'Here is my answer.' },
        ],
      },
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const blocks = result[1]?.content as { type: string; thinking?: string; signature?: string; text?: string }[];
    // Thinking block: fully preserved — clearing breaks providers like Kimi
    // that require non-empty reasoning_content on assistant tool-call messages
    expect(blocks[0]?.type).toBe('thinking');
    expect(blocks[0]?.thinking).toBe('This is a long reasoning chain about the problem...');
    expect(blocks[0]?.signature).toBe('sig123');
    // Text block: untouched
    expect(blocks[1]?.type).toBe('text');
    expect(blocks[1]?.text).toBe('Here is my answer.');
  });

  it('does not clear thinking blocks from recent messages', () => {
    const messages: KodaXMessage[] = [
      createTextMessage('user', 'task'),
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Recent thinking text', signature: 'sig456' },
          { type: 'text', text: 'response' },
        ],
      },
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 20, protectedTools: [] });
    // Should be unchanged (same reference) since messages are recent
    expect(result).toBe(messages);
  });

  it('preserves image blocks past maxAge (no replacement)', () => {
    // Regression: image blocks must survive microcompact so Anthropic prompt-cache
    // prefixes stay valid and multimodal context is not dropped. Aligns with
    // claudecode / pi-mono / opencode — all preserve images at this layer.
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'image', path: '/tmp/screenshots/error-dialog.png', mediaType: 'image/png' },
          { type: 'text', text: 'What is this error?' },
        ],
      },
      createTextMessage('assistant', 'The error shows...'),
      ...filler(50),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    const blocks = result[0]?.content as { type: string; path?: string; text?: string }[];
    expect(blocks[0]?.type).toBe('image');
    expect(blocks[0]?.path).toBe('/tmp/screenshots/error-dialog.png');
    expect(blocks[1]?.type).toBe('text');
    expect(blocks[1]?.text).toBe('What is this error?');
  });

  it('handles mixed thinking + tool_result + image in single pass', () => {
    const messages: KodaXMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'image', path: '/tmp/screenshot.png' },
          { type: 'text', text: 'Fix this' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Analyzing the screenshot...', signature: 'abc' },
          { type: 'text', text: 'I see the issue.' },
          { type: 'tool_use', id: 'tool_mc', name: 'read', input: { path: 'src/bug.ts' } },
        ],
      },
      createToolResultMessage('tool_mc', 'const x = 1;'),
      ...filler(30),
    ];

    const result = microcompact(messages, { enabled: true, maxAge: 1, protectedTools: [] });
    // Image → preserved as-is
    const userBlocks = result[0]?.content as { type: string; path?: string }[];
    expect(userBlocks[0]?.type).toBe('image');
    expect(userBlocks[0]?.path).toBe('/tmp/screenshot.png');
    // Thinking → preserved (not cleared)
    const assistBlocks = result[1]?.content as { type: string; thinking?: string }[];
    expect(assistBlocks[0]?.type).toBe('thinking');
    expect(assistBlocks[0]?.thinking).toBe('Analyzing the screenshot...');
    // Tool result → cleared
    const toolBlock = (result[2]?.content as { content: string }[])[0];
    expect(toolBlock?.content).toContain('[Cleared:');
  });
});

describe('FEATURE_072 regression guard: microcompact must never mutate in place', () => {
  // Rationale: `/fork` deep-clones via structuredClone from lineage entries
  // that share references with context.messages (cloneMessage is identity).
  // If microcompact ever regresses to in-place mutation, the fork would
  // silently capture the post-microcompact state. These tests guard against
  // that regression by asserting reference-inequality on trimmed messages.
  it('returns a new array when at least one message is trimmed', () => {
    const input: KodaXMessage[] = [
      createToolUseMessage('bash', 'tool_1', { command: 'ls' }),
      createToolResultMessage('tool_1', 'large output'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];
    const output = microcompact(input, ACTIVE_MICROCOMPACTION_CONFIG);
    expect(output).not.toBe(input);
  });

  it('trimmed messages are new object references (no in-place mutation)', () => {
    const input: KodaXMessage[] = [
      createToolUseMessage('bash', 'tool_1', { command: 'ls' }),
      createToolResultMessage('tool_1', 'large output'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];
    const output = microcompact(input, ACTIVE_MICROCOMPACTION_CONFIG);

    // The tool_result message (input[1]) should have been trimmed; the output
    // at that index must NOT be the same reference.
    expect(output[1]).not.toBe(input[1]);

    // The input's original tool_result content must still be intact — proving
    // microcompact did not mutate the input message's content.
    const inputToolBlock = (input[1]!.content as { content: string }[])[0];
    expect(inputToolBlock?.content).toBe('large output');
  });

  it('untrimmed messages may share references (memory optimization is permitted)', () => {
    // Fresh messages within maxAge are not trimmed; microcompact is allowed
    // to keep the same reference for these (it currently does via early-return
    // of the original array when nothing changes, and via per-message early
    // return in the map when no block changed).
    const input: KodaXMessage[] = [
      createTextMessage('user', 'fresh'),
      createTextMessage('assistant', 'fresh response'),
    ];
    const output = microcompact(input);
    // Since nothing was trimmed, microcompact returns the original array as-is.
    expect(output).toBe(input);
  });
});

describe('FEATURE_183 (v0.7.42): microcompact respects PROTECTED_TOOL_NAMES via DEFAULT_MICROCOMPACTION_CONFIG', () => {
  // Sister coverage to the F183 prune tests in compaction.test.ts. F183
  // syncs DEFAULT_MICROCOMPACTION_CONFIG.protectedTools to read from the
  // canonical PROTECTED_TOOL_NAMES Set (was hardcoded `['ask_user_question']`
  // pre-F183). These tests verify the sync actually flowed through —
  // exercising microcompact's protectedTools branch end-to-end.

  it('does NOT clear an old todo_create tool_result (F183 todo state protection)', () => {
    // Place a todo_create call far past maxAge so without protection it
    // WOULD be cleared. Assert content survives because the default
    // config now includes 'todo_create'.
    const messages: KodaXMessage[] = [
      createToolUseMessage('todo_create', 'todo_t1', { content: 'Add edge-case test' }),
      createToolResultMessage('todo_t1', '{"ok":true,"id":"todo_1"}'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];

    const result = microcompact(messages, ACTIVE_MICROCOMPACTION_CONFIG);
    const toolResult = (result[1].content as { type: string; content: string }[])
      .find((b) => b.type === 'tool_result');
    expect(toolResult?.content).toBe('{"ok":true,"id":"todo_1"}');
    expect(toolResult?.content.startsWith('[Cleared:')).toBe(false);
  });

  it('does NOT clear an old mcp_call tool_result (F183 MCP protection)', () => {
    const messages: KodaXMessage[] = [
      createToolUseMessage('mcp_call', 'mcp_t1', { tool: 'database.query' }),
      createToolResultMessage('mcp_t1', '{"rows":[{"id":42,"name":"alice"}]}'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];

    const result = microcompact(messages, ACTIVE_MICROCOMPACTION_CONFIG);
    const toolResult = (result[1].content as { type: string; content: string }[])
      .find((b) => b.type === 'tool_result');
    expect(toolResult?.content).toBe('{"rows":[{"id":42,"name":"alice"}]}');
  });

  it('does NOT clear an old changed_scope tool_result (F183 repo-intelligence protection)', () => {
    const messages: KodaXMessage[] = [
      createToolUseMessage('changed_scope', 'ri_t1', {}),
      createToolResultMessage('ri_t1', 'capsule: 3 files changed across packages/coding/, ~80 lines'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];

    const result = microcompact(messages, ACTIVE_MICROCOMPACTION_CONFIG);
    const toolResult = (result[1].content as { type: string; content: string }[])
      .find((b) => b.type === 'tool_result');
    expect(toolResult?.content).toBe('capsule: 3 files changed across packages/coding/, ~80 lines');
  });

  it('STILL clears an old grep result — F183 doesn\'t accidentally promote exploration tools', () => {
    // No-regression check: grep is intentionally compactable. If F183
    // mistakenly added it to PROTECTED, this assertion would fail.
    const messages: KodaXMessage[] = [
      createToolUseMessage('grep', 'g_t1', { pattern: 'auth', path: 'src/' }),
      createToolResultMessage('g_t1', 'src/auth.ts:42\nsrc/user.ts:87\nsrc/db/login.ts:13'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 1),
    ];

    const result = microcompact(messages, ACTIVE_MICROCOMPACTION_CONFIG);
    const toolResult = (result[1].content as { type: string; content: string }[])
      .find((b) => b.type === 'tool_result');
    expect(toolResult?.content.startsWith('[Cleared:')).toBe(true);
    // Preview should include the path:pattern format from buildToolContextMap.
    expect(toolResult?.content).toContain('grep');
  });

  it('HC-12b: never clears aged tool_result blocks with outcomeUnknown, syntheticInterrupted, or interrupted marker', () => {
    const unknownText = 'Command: npm run deploy\n[Unknown] Shell cleanup could not be verified: EPERM';
    const syntheticMetaText = 'Synthetic placeholder with metadata only';
    const messages: KodaXMessage[] = [
      createToolUseMessage('bash', 'call_unknown_meta', { command: 'npm run deploy' }),
      createToolResultMessage('call_unknown_meta', unknownText, { outcomeUnknown: true }),
      createToolUseMessage('bash', 'call_synth_meta', { command: 'npm run migrate' }),
      createToolResultMessage('call_synth_meta', syntheticMetaText, { syntheticInterrupted: true }),
      createToolUseMessage('bash', 'call_marker_only', { command: 'npm run publish' }),
      createToolResultMessage('call_marker_only', KODAX_INTERRUPTED_TOOL_RESULT_MARKER),
      createToolUseMessage('bash', 'call_normal', { command: 'echo ok' }),
      createToolResultMessage('call_normal', 'Command: echo ok\nExit: 0\nok'),
      ...filler(DEFAULT_MICROCOMPACTION_CONFIG.maxAge + 2),
    ];

    const result = microcompact(messages, {
      enabled: true,
      maxAge: 1,
      protectedTools: [],
    });

    const getResultContent = (idx: number) =>
      (result[idx]?.content as { type: string; content: string }[])[0]?.content;

    expect(getResultContent(1)).toBe(unknownText);
    expect(getResultContent(3)).toBe(syntheticMetaText);
    expect(getResultContent(5)).toBe(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
    expect(getResultContent(7)?.startsWith('[Cleared:')).toBe(true);
  });
});
