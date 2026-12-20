/**
 * Session title prompt framing, sanitization, and model selection (FEATURE_324 U14).
 *
 * Pure helpers used by the Host runtime for parallel first-turn title
 * generation and explicit `/rename` regeneration.
 */
import { SESSION_TITLE_CONVERSATION_LEAD, SESSION_TITLE_FIRST_TURN_LEAD } from '@kodax-ai/coding';
import {
  normalizeProviderModelTiers,
  resolveModelTier,
  type KodaXMessage,
  type KodaXProviderModelTierConfig,
} from '@kodax-ai/llm';

export type SessionTitleSource = 'first_input' | 'generated' | 'custom';

/** Upper bound for text sent to the title model. */
export const MAX_TITLE_INPUT_CHARS = 1200;

/** Upper bound for stored session titles. */
export const MAX_TITLE_STORAGE_CHARS = 80;

/** A title request slower than this is abandoned; the first-input title stays. */
export const TITLE_TIMEOUT_MS = 20_000;

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const LEADING_LABEL_RE = /^(?:(?:session\s+)?title|subject|heading|标题|会话标题|主题)\s*[:：]\s*/i;
const TRAILING_PUNCTUATION_RE = /[.。!！;；:：]+$/;

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
  ['《', '》'],
];

function trimNonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function truncateTitleInput(text: string, maxChars = MAX_TITLE_INPUT_CHARS): string {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return normalized;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`;
}

export function buildFirstTurnTitlePrompt(userText: string): string {
  const excerpt = truncateTitleInput(userText, MAX_TITLE_INPUT_CHARS);
  return `${SESSION_TITLE_FIRST_TURN_LEAD}\n\n<message>\n${excerpt}\n</message>`;
}

function extractPlainMessageText(message: KodaXMessage): string {
  if (typeof message.content === 'string') return message.content.trim();
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return parts.join('\n').trim();
}

export function formatRecentConversationForTitle(
  messages: readonly KodaXMessage[],
  maxChars = MAX_TITLE_INPUT_CHARS,
): string {
  const turns: string[] = [];
  for (const message of messages) {
    if (message.role !== 'user' && message.role !== 'assistant') continue;
    const text = extractPlainMessageText(message);
    if (!text) continue;
    const speaker = message.role === 'user' ? 'User' : 'Assistant';
    turns.push(`${speaker}: ${truncateTitleInput(text, 400)}`);
  }
  if (turns.length === 0) return '';
  // Prefer the most recent turns within the character budget.
  const selected: string[] = [];
  let used = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const cost = turn.length + (selected.length > 0 ? 1 : 0);
    if (selected.length > 0 && used + cost > maxChars) break;
    selected.unshift(turn);
    used += cost;
  }
  return truncateTitleInput(selected.join('\n'), maxChars);
}

export function buildConversationTitlePrompt(messages: readonly KodaXMessage[]): string {
  const excerpt = formatRecentConversationForTitle(messages, MAX_TITLE_INPUT_CHARS);
  return `${SESSION_TITLE_CONVERSATION_LEAD}\n\n<conversation>\n${excerpt}\n</conversation>`;
}

function stripOuterDecorations(text: string): string {
  let value = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const before = value;
    value = value.replace(/^#{1,6}\s+/, '').replace(/^[-*•]\s+/, '').trim();
    value = value.replace(LEADING_LABEL_RE, '').trim();
    if (value.startsWith('**') && value.endsWith('**') && value.length > 4) {
      value = value.slice(2, -2).trim();
    } else if (value.startsWith('__') && value.endsWith('__') && value.length > 4) {
      value = value.slice(2, -2).trim();
    }
    for (const [open, close] of QUOTE_PAIRS) {
      if (value.startsWith(open) && value.endsWith(close) && value.length >= open.length + close.length) {
        value = value.slice(open.length, value.length - close.length).trim();
      }
    }
    if (value !== before) changed = true;
  }
  return value;
}

export function sanitizeSessionTitle(raw: string): string {
  const withoutThink = raw.replace(THINK_BLOCK_RE, '\n');
  const lines = withoutThink
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(ANSI_ESCAPE_RE, '').replace(/\t+/g, ' ').replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return '';

  let cleaned = '';
  for (const line of lines) {
    const candidate = stripOuterDecorations(line).replace(TRAILING_PUNCTUATION_RE, '').trim();
    if (candidate.length > 0) {
      cleaned = candidate;
      break;
    }
  }
  if (!cleaned) return '';

  // Strip quotes again in case a trailing period sat inside quotes like `"Title."`.
  cleaned = stripOuterDecorations(cleaned).replace(TRAILING_PUNCTUATION_RE, '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(cleaned);
  if (chars.length > MAX_TITLE_STORAGE_CHARS) {
    cleaned = chars.slice(0, MAX_TITLE_STORAGE_CHARS).join('').trim();
  }
  return cleaned;
}

export interface TitleModelSelectionInput {
  readonly currentProvider: string;
  readonly currentModel?: string;
  readonly providerDeclaredTiers?: KodaXProviderModelTierConfig;
  readonly configProviderModelTiers?: Readonly<Record<string, KodaXProviderModelTierConfig | undefined>>;
  readonly configFastProvider?: string;
  readonly configFastModel?: string;
  readonly sameProviderOnly?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>> | null;
}

export interface ResolvedTitleModelSelection {
  readonly provider: string;
  readonly model?: string;
}

export function resolveTitleModelSelection(input: TitleModelSelectionInput): ResolvedTitleModelSelection {
  const providers = normalizeProviderModelTiers(input.configProviderModelTiers);
  const fastProvider = trimNonEmpty(input.configFastProvider);
  const fastModel = trimNonEmpty(input.configFastModel);
  const resolved = resolveModelTier({
    currentProvider: input.currentProvider,
    currentModel: input.currentModel,
    tier: 'fast',
    providerDeclaredTiers: input.providerDeclaredTiers,
    modelTiers: {
      ...(providers !== undefined ? { providers } : {}),
      ...(fastProvider !== undefined || fastModel !== undefined
        ? { fast: { ...(fastProvider !== undefined ? { provider: fastProvider } : {}), ...(fastModel !== undefined ? { model: fastModel } : {}) } }
        : {}),
    },
    env: input.env,
    sameProviderOnly: input.sameProviderOnly,
  });
  return {
    provider: resolved.provider,
    ...(resolved.model !== undefined ? { model: resolved.model } : {}),
  };
}
