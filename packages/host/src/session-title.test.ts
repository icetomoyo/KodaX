import { describe, expect, it } from 'vitest';
import type { KodaXMessage } from '@kodax-ai/llm';

import {
  MAX_TITLE_INPUT_CHARS,
  MAX_TITLE_STORAGE_CHARS,
  buildConversationTitlePrompt,
  buildFirstTurnTitlePrompt,
  formatRecentConversationForTitle,
  resolveTitleModelSelection,
  sanitizeSessionTitle,
  truncateTitleInput,
} from './session-title.js';

describe('session-title', () => {
  it('truncates long input around MAX_TITLE_INPUT_CHARS', () => {
    const long = 'a'.repeat(MAX_TITLE_INPUT_CHARS + 400);
    const result = truncateTitleInput(long);
    expect(result.length).toBeLessThanOrEqual(MAX_TITLE_INPUT_CHARS);
    expect(result.endsWith('…')).toBe(true);
  });

  it('builds a framed first-turn title prompt without leaking raw overlong text', () => {
    const prompt = buildFirstTurnTitlePrompt('帮我用 TypeScript + Vite 做一个坦克对战小游戏');
    expect(prompt).toContain('<message>');
    expect(prompt).toContain('帮我用 TypeScript + Vite 做一个坦克对战小游戏');
  });

  it('formats recent conversation turns while skipping tool results and thinking blocks', () => {
    const messages: KodaXMessage[] = [
      { role: 'user', content: 'Fix the failing auth token refresh test.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'internal thoughts' },
          { type: 'tool_use', id: 't1', name: 'read', input: { path: 'auth.ts' } },
          { type: 'text', text: 'I found the expiry skew bug in refreshToken().' },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 't1', content: 'raw file content' }],
      },
      { role: 'user', content: 'Also add a regression test for clock drift.' },
      { role: 'assistant', content: 'Added the clock drift test and verified all tests pass.' },
    ];
    const excerpt = formatRecentConversationForTitle(messages);
    expect(excerpt).toContain('User: Fix the failing auth token refresh test.');
    expect(excerpt).toContain('Assistant: I found the expiry skew bug in refreshToken().');
    expect(excerpt).toContain('User: Also add a regression test for clock drift.');
    expect(excerpt).not.toContain('internal thoughts');
    expect(excerpt).not.toContain('raw file content');

    const prompt = buildConversationTitlePrompt(messages);
    expect(prompt).toContain('<conversation>');
    expect(prompt).toContain('clock drift');
  });

  it('sanitizes multiline output, quotes, markdown, think tags, labels, bidi/control chars, and caps at 80 chars', () => {
    expect(sanitizeSessionTitle('"坦克对战：TypeScript + Vite"')).toBe('坦克对战：TypeScript + Vite');
    expect(sanitizeSessionTitle('「修复登录刷新 Bug。」')).toBe('修复登录刷新 Bug');
    expect(sanitizeSessionTitle('Title: **Auth Token Refresh Fix**\nExtra explanation line')).toBe('Auth Token Refresh Fix');
    expect(sanitizeSessionTitle('<think>reasoning</think>\n# Fix PTY capture layout.')).toBe('Fix PTY capture layout');
    expect(sanitizeSessionTitle('标题：  会话标题生成\t与重命名！')).toBe('会话标题生成 与重命名');
    expect(sanitizeSessionTitle('Safe\u0007\u202ETitle\x1b[31m')).toBe('SafeTitle');
    expect(sanitizeSessionTitle('   ""   ')).toBe('');

    const overlong = 'x'.repeat(120);
    expect(Array.from(sanitizeSessionTitle(overlong)).length).toBe(MAX_TITLE_STORAGE_CHARS);
  });

  it('prefers configured fastProvider/fastModel, then env KODAX_FAST_*, then current session provider/model', () => {
    expect(resolveTitleModelSelection({
      currentProvider: 'anthropic',
      currentModel: 'claude-sonnet',
      configFastProvider: 'ark-coding',
      configFastModel: 'deepseek-v4-flash',
      env: { KODAX_FAST_PROVIDER: 'zhipu-coding', KODAX_FAST_MODEL: 'glm-5.2' },
    })).toEqual({ provider: 'ark-coding', model: 'deepseek-v4-flash' });

    expect(resolveTitleModelSelection({
      currentProvider: 'anthropic',
      currentModel: 'claude-sonnet',
      configFastModel: 'claude-haiku',
      env: {},
    })).toEqual({ provider: 'anthropic', model: 'claude-haiku' });

    expect(resolveTitleModelSelection({
      currentProvider: 'anthropic',
      currentModel: 'claude-sonnet',
      env: { KODAX_FAST_PROVIDER: 'ark-coding', KODAX_FAST_MODEL: 'deepseek-v4-flash' },
    })).toEqual({ provider: 'ark-coding', model: 'deepseek-v4-flash' });

    expect(resolveTitleModelSelection({
      currentProvider: 'anthropic',
      currentModel: 'claude-sonnet',
      env: {},
    })).toEqual({ provider: 'anthropic', model: 'claude-sonnet' });
  });

  it('prefers providerModelTiers and provider-declared fastModel over global fastProvider/fastModel and honors sameProviderOnly', () => {
    expect(resolveTitleModelSelection({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      providerDeclaredTiers: { fast: 'deepseek-declared-flash' },
      configProviderModelTiers: { deepseek: { fast: 'deepseek-cfg-flash' } },
      configFastProvider: 'openai',
      configFastModel: 'gpt-5-mini',
      env: {},
    })).toEqual({ provider: 'deepseek', model: 'deepseek-cfg-flash' });

    expect(resolveTitleModelSelection({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      providerDeclaredTiers: { fast: 'deepseek-declared-flash' },
      configFastProvider: 'openai',
      configFastModel: 'gpt-5-mini',
      env: {},
    })).toEqual({ provider: 'deepseek', model: 'deepseek-declared-flash' });

    expect(resolveTitleModelSelection({
      currentProvider: 'deepseek',
      currentModel: 'deepseek-v4-pro',
      configFastProvider: 'openai',
      configFastModel: 'gpt-5-mini',
      sameProviderOnly: true,
      env: {},
    })).toEqual({ provider: 'deepseek', model: 'deepseek-v4-pro' });
  });
});
