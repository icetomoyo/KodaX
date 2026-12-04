/**
 * Next-step prompt suggestion helpers, cache gate, and ignore backoff (FEATURE_324 U16).
 */
import type { KodaXTokenUsage } from '@kodax-ai/llm';

export interface SessionSuggestion {
  readonly text: string;
  readonly runId: string;
}

/** Skip suggestion requests when the previous model turn's cached prefix ratio is below this threshold. */
export const MIN_SUGGESTION_CACHE_HIT_RATE = 0.5;

/** Enter backoff after this many consecutive ignored suggestions in one Session. */
export const SUGGESTION_BACKOFF_AFTER_IGNORED = 3;

/** While in backoff, generate a suggestion once every N eligible Runs. */
export const SUGGESTION_BACKOFF_INTERVAL = 3;

/** Maximum stored character length of a single-line suggestion. */
export const MAX_SUGGESTION_CHARS = 120;

/**
 * Short instruction appended after the last completed turn to reuse its prompt cache.
 * Follows ADR-033: concise, qualitative, single-concept sentences with explicit rationale.
 */
export const NEXT_STEP_SUGGESTION_PROMPT = [
  'Predict the single most likely next prompt the user will type in this coding session.',
  'Only suggest a prompt when there is a clear, actionable follow-up to the work just done; for greetings, trivial Q&A, or finished conversations with no obvious next action, reply NONE so the input box stays quiet.',
  'Write from the user\'s perspective in the user\'s language, concise (about 4-12 words, or 6-20 characters in Chinese or Japanese).',
  'Output only the plain suggested prompt on one line with no prefix, quotes, or explanation, because it is shown directly as ghost text in the input box.',
].join('\n');

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const THINK_BLOCK_RE = /<think>[\s\S]*?<\/think>/gi;
const LEADING_PREFIX_RE = /^(?:(?:next(?:\s+step)?|suggestion|suggested\s+prompt|prompt)\s*[:：]\s*|(?:下一步|建议|推荐下一步)\s*[:：]\s*|[-*•]\s+|\d+[.)]\s+)/i;
const NONE_REPLY_RE = /^(?:none|n\/a|nothing|no\s+next\s+step|no\s+suggestion|无|没有|暂无|无需下一步)[.。!！]?$/i;

const QUOTE_PAIRS: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ['`', '`'],
  ['“', '”'],
  ['‘', '’'],
  ['「', '」'],
  ['『', '』'],
];

function stripDecorations(text: string): string {
  let value = text.trim();
  let changed = true;
  while (changed) {
    changed = false;
    const before = value;
    value = value.replace(LEADING_PREFIX_RE, '').trim();
    if (value.startsWith('**') && value.endsWith('**') && value.length > 4) {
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

export function sanitizeNextStepSuggestion(raw: string): string | undefined {
  const withoutThink = raw.replace(THINK_BLOCK_RE, '\n');
  const lines = withoutThink
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(ANSI_ESCAPE_RE, '').replace(/\t+/g, ' ').replace(CONTROL_AND_BIDI_RE, '').replace(/\s+/g, ' ').trim())
    .filter(line => line.length > 0);
  if (lines.length === 0) return undefined;

  let cleaned = '';
  for (const line of lines) {
    const candidate = stripDecorations(line);
    if (candidate.length > 0) {
      cleaned = candidate;
      break;
    }
  }
  if (!cleaned || NONE_REPLY_RE.test(cleaned)) return undefined;
  const chars = Array.from(cleaned);
  if (chars.length > MAX_SUGGESTION_CHARS) {
    cleaned = chars.slice(0, MAX_SUGGESTION_CHARS).join('').trim();
  }
  return cleaned.length > 0 && !NONE_REPLY_RE.test(cleaned) ? cleaned : undefined;
}

/**
 * Returns true when the previous request's prompt cache coverage (read hit or
 * just-written cache entry) meets `MIN_SUGGESTION_CACHE_HIT_RATE`.
 */
export function isSuggestionCacheHitSufficient(
  usage: KodaXTokenUsage | undefined,
  minHitRate = MIN_SUGGESTION_CACHE_HIT_RATE,
): boolean {
  if (!usage || usage.inputTokens <= 0) return false;
  const cached = (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
  if (cached <= 0) return false;
  return cached / usage.inputTokens >= minHitRate;
}

function normalizeForMatch(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** True when the user's submitted input matches or extends the shown suggestion. */
export function isSuggestionAccepted(suggestionText: string, submittedText: string): boolean {
  const suggested = normalizeForMatch(suggestionText);
  const submitted = normalizeForMatch(submittedText);
  if (!suggested || !submitted) return false;
  if (submitted === suggested) return true;
  return submitted.startsWith(suggested);
}

interface BackoffEntry {
  consecutiveIgnored: number;
  backoffCounter: number;
  active?: SessionSuggestion;
}

export interface SuggestionBackoffTracker {
  get(sessionId: string): SessionSuggestion | undefined;
  set(sessionId: string, suggestion: SessionSuggestion): void;
  clear(sessionId: string): boolean;
  delete(sessionId: string): void;
  onUserInput(sessionId: string, submittedText: string): boolean;
  shouldGenerate(sessionId: string): boolean;
}

export function createSuggestionBackoffTracker(): SuggestionBackoffTracker {
  const states = new Map<string, BackoffEntry>();
  const entryOf = (sessionId: string): BackoffEntry => {
    let entry = states.get(sessionId);
    if (!entry) {
      entry = { consecutiveIgnored: 0, backoffCounter: 0 };
      states.set(sessionId, entry);
    }
    return entry;
  };

  return {
    get: (sessionId) => states.get(sessionId)?.active,
    set(sessionId, suggestion) {
      entryOf(sessionId).active = suggestion;
    },
    clear(sessionId) {
      const entry = states.get(sessionId);
      if (!entry || entry.active === undefined) return false;
      entry.active = undefined;
      return true;
    },
    delete(sessionId) {
      states.delete(sessionId);
    },
    onUserInput(sessionId, submittedText) {
      const entry = states.get(sessionId);
      if (!entry || entry.active === undefined) return false;
      const accepted = isSuggestionAccepted(entry.active.text, submittedText);
      entry.active = undefined;
      if (accepted) {
        entry.consecutiveIgnored = 0;
        entry.backoffCounter = 0;
      } else {
        entry.consecutiveIgnored += 1;
      }
      return true;
    },
    shouldGenerate(sessionId) {
      const entry = entryOf(sessionId);
      if (entry.consecutiveIgnored < SUGGESTION_BACKOFF_AFTER_IGNORED) return true;
      entry.backoffCounter += 1;
      return entry.backoffCounter % SUGGESTION_BACKOFF_INTERVAL === 0;
    },
  };
}
