/**
 * Admission and rendering for `context.prompt`, the application prompt
 * customization of a managed Run. Rules and references render as Managed Run
 * Context sections, one per entry, so retention can diff them by key.
 * Ephemeral entries render into the per-turn `ephemeralSuffix` only.
 */
import type { KodaXEphemeralSuffix } from '@kodax-ai/llm';
import type {
  KodaXEphemeralContextEntry,
  KodaXPromptContextEntry,
  KodaXPromptSpec,
} from '../execution-profile-contract.js';
import { staticText } from './static-text.js';

/** Total entry text a spec may carry, independently of the surrounding Managed Run Context. */
export const PROMPT_SPEC_TEXT_LIMIT = 32_000;
/** Total ephemeral reference text a Run may carry, independently of `context`. */
export const EPHEMERAL_CONTEXT_TEXT_LIMIT = 16_000;
/** Maximum number of ephemeral reference entries per Run. */
export const EPHEMERAL_CONTEXT_MAX_ENTRIES = 16;
/** Valid key pattern for `context.prompt` entries (`context` and `ephemeral`). */
export const PROMPT_SPEC_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Envelope trust is positional, but a forged marker inside an entry would still read as a boundary.
// Spacing and '=' count vary because models read near-miss markers as the real one.
/** Detects forged or near-miss Managed Run Context envelope markers in prompt entry text. */
export const PROMPT_SPEC_ENVELOPE_MARKER = /=+\s*(End\s+)?Managed\s+Run\s+Context\s*=+/i;
const SPEC_FIELDS = new Set(['kodaxGuidance', 'context', 'ephemeral']);
const ENTRY_FIELDS = new Set(['key', 'kind', 'text']);
const EPHEMERAL_ENTRY_FIELDS = new Set(['key', 'text']);
const SECTION_PREFIX = { rule: 'app-rule:', reference: 'app-reference:' } as const;

export interface AssertKodaXPromptSpecOptions {
  readonly allowEphemeral?: boolean;
}

function invalid(message: string): Error {
  return Object.assign(new Error(`Invalid context.prompt: ${message}`), { code: 'invalid_params' as const });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertKnownFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, where: string): void {
  const unknown = Object.keys(value).find(key => !allowed.has(key));
  if (unknown !== undefined) throw invalid(`unknown field ${where}${unknown}`);
}

function assertKeyedEntry(
  value: unknown,
  where: string,
  allowedFields: ReadonlySet<string>,
  keys: Set<string>,
  duplicateLabel: string,
): { readonly key: string; readonly text: string; readonly record: Record<string, unknown> } {
  if (!isRecord(value)) throw invalid(`${where} must be an object`);
  assertKnownFields(value, allowedFields, `${where}.`);
  const { key, text } = value;
  if (typeof key !== 'string' || !PROMPT_SPEC_KEY_PATTERN.test(key)) {
    throw invalid(`${where}.key must match ${PROMPT_SPEC_KEY_PATTERN.source}`);
  }
  if (keys.has(key)) throw invalid(`${duplicateLabel} ${key}`);
  keys.add(key);
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw invalid(`${where}.text must be a nonempty string`);
  }
  if (PROMPT_SPEC_ENVELOPE_MARKER.test(text)) {
    throw invalid(`${where}.text contains a Managed Run Context marker`);
  }
  return { key, text, record: value };
}

function assertEntry(value: unknown, index: number, keys: Set<string>): KodaXPromptContextEntry {
  const where = `context[${index}]`;
  const { key, text, record } = assertKeyedEntry(value, where, ENTRY_FIELDS, keys, 'duplicate key');
  const { kind } = record;
  if (kind !== 'rule' && kind !== 'reference') throw invalid(`${where}.kind must be rule or reference`);
  return { key, kind, text };
}

function assertEphemeralEntry(value: unknown, index: number, keys: Set<string>): KodaXEphemeralContextEntry {
  const { key, text } = assertKeyedEntry(
    value,
    `ephemeral[${index}]`,
    EPHEMERAL_ENTRY_FIELDS,
    keys,
    'duplicate ephemeral key',
  );
  return { key, text };
}

/** Reject malformed specs at admission, so errors surface as request errors rather than at prompt build. */
export function assertKodaXPromptSpec(
  value: unknown,
  options?: AssertKodaXPromptSpecOptions,
): asserts value is KodaXPromptSpec {
  if (!isRecord(value)) throw invalid('must be an object');
  assertKnownFields(value, SPEC_FIELDS, '');
  const { kodaxGuidance, context, ephemeral } = value;
  if (kodaxGuidance !== undefined && kodaxGuidance !== 'keep' && kodaxGuidance !== 'omit') {
    throw invalid('kodaxGuidance must be keep or omit');
  }
  if (context !== undefined) {
    if (!Array.isArray(context)) throw invalid('context must be an array');
    const keys = new Set<string>();
    const total = context.reduce<number>((sum, entry, index) => sum + assertEntry(entry, index, keys).text.length, 0);
    if (total > PROMPT_SPEC_TEXT_LIMIT) throw invalid(`entry text totals ${total} characters; the limit is ${PROMPT_SPEC_TEXT_LIMIT}`);
  }
  if (ephemeral !== undefined) {
    if (options?.allowEphemeral === false) {
      throw invalid('ephemeral is allowed on per-Run prompts only, not on SessionPolicy');
    }
    if (!Array.isArray(ephemeral)) throw invalid('ephemeral must be an array');
    if (ephemeral.length > EPHEMERAL_CONTEXT_MAX_ENTRIES) {
      throw invalid(`ephemeral has ${ephemeral.length} entries; the limit is ${EPHEMERAL_CONTEXT_MAX_ENTRIES}`);
    }
    const keys = new Set<string>();
    const total = ephemeral.reduce<number>((sum, entry, index) => sum + assertEphemeralEntry(entry, index, keys).text.length, 0);
    if (total > EPHEMERAL_CONTEXT_TEXT_LIMIT) {
      throw invalid(`ephemeral text totals ${total} characters; the limit is ${EPHEMERAL_CONTEXT_TEXT_LIMIT}`);
    }
  }
}

/** The leaf executor has no Managed Run Context or tagged Worker sections to apply a spec to. */
export function assertPromptSpecOnManagedRun(spec: KodaXPromptSpec | undefined): void {
  if (spec === undefined) return;
  throw Object.assign(new Error(
    'context.prompt applies to root Runs only (runKodaX, runManagedTask or runs.start), not to a leaf Agent.',
  ), { code: 'prompt_spec_requires_managed_run' as const });
}

export function omitsKodaXGuidance(spec: KodaXPromptSpec | undefined): boolean {
  return spec?.kodaxGuidance === 'omit';
}

/** One rendered entry, keyed for retention. */
export interface ApplicationContextSection {
  readonly id: string;
  readonly kind: KodaXPromptContextEntry['kind'];
  readonly content: string;
}

function renderEntry({ key, kind, text }: KodaXPromptContextEntry): string {
  return kind === 'rule'
    ? `## Application rule: ${key}\n${staticText('application-context.rule')}\n${text.trim()}`
    : `## Application reference: ${key}\n${staticText('application-context.reference')}\n${text.trim()}`;
}

export function renderApplicationContextSections(spec: KodaXPromptSpec | undefined): readonly ApplicationContextSection[] {
  return (spec?.context ?? []).map(entry => ({
    id: `${SECTION_PREFIX[entry.kind]}${entry.key}`,
    kind: entry.kind,
    content: renderEntry(entry),
  }));
}

/** Rule entries for a write child's system prompt; references stay with the root. */
export function renderApplicationRules(spec: KodaXPromptSpec | undefined): string | undefined {
  const rules = renderApplicationContextSections(spec).filter(section => section.kind === 'rule');
  return rules.length > 0 ? rules.map(section => section.content).join('\n\n') : undefined;
}

/** Untrusted per-turn reference entries rendered for `ephemeralSuffix`; never persisted. */
export function renderEphemeralContextSuffix(spec: KodaXPromptSpec | undefined): KodaXEphemeralSuffix | undefined {
  const entries = spec?.ephemeral;
  if (!entries || entries.length === 0) return undefined;
  return {
    content: entries
      .map(({ key, text }) => `## Ephemeral reference: ${key}\n${staticText('application-context.ephemeral-reference')}\n${text.trim()}`)
      .join('\n\n'),
  };
}

/** Retirement label for a retained application section id; undefined for other ids. */
export function applicationContextLabel(id: string): string | undefined {
  if (id.startsWith(SECTION_PREFIX.rule)) return `application rule ${id.slice(SECTION_PREFIX.rule.length)}`;
  if (id.startsWith(SECTION_PREFIX.reference)) return `application reference ${id.slice(SECTION_PREFIX.reference.length)}`;
  return undefined;
}
