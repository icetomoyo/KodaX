/**
 * Admission and rendering for `context.prompt`, the application prompt
 * customization of a managed Run. Rules and references render as Managed Run
 * Context sections, one per entry, so retention can diff them by key.
 * All `prompt.ephemeral` entries (standalone text and image-bearing) project
 * wire-only turn-start blocks onto the Run's opening user message so chronology
 * stays accurate across tool loops; `renderEphemeralContextSuffix` remains for
 * CLI-bridge providers that forward only the latest message + `ephemeralSuffix`.
 */
import type { KodaXContentBlock, KodaXEphemeralSuffix, KodaXMessage } from '@kodax-ai/llm';
import type {
  KodaXEphemeralContextEntry,
  KodaXEphemeralImage,
  KodaXEphemeralImageMediaType,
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
/** Maximum total ephemeral images across all entries in one Run. */
export const EPHEMERAL_CONTEXT_MAX_IMAGES = 8;
/** Supported media types for run-scoped ephemeral images. */
export const EPHEMERAL_IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
const EPHEMERAL_IMAGE_MEDIA_TYPE_SET: ReadonlySet<string> = new Set(EPHEMERAL_IMAGE_MEDIA_TYPES);
const EPHEMERAL_SHA256_PATTERN = /^[a-f0-9]{64}$/;
/** Valid key pattern for `context.prompt` entries (`context` and `ephemeral`). */
export const PROMPT_SPEC_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Envelope trust is positional, but a forged marker inside an entry would still read as a boundary.
// Spacing and '=' count vary because models read near-miss markers as the real one.
/** Detects forged or near-miss Managed Run Context envelope markers in prompt entry text. */
export const PROMPT_SPEC_ENVELOPE_MARKER = /=+\s*(End\s+)?Managed\s+Run\s+Context\s*=+/i;
const SPEC_FIELDS = new Set(['kodaxGuidance', 'context', 'ephemeral']);
const ENTRY_FIELDS = new Set(['key', 'kind', 'text']);
const EPHEMERAL_ENTRY_FIELDS = new Set(['key', 'text', 'images']);
const EPHEMERAL_IMAGE_FIELDS = new Set(['path', 'mediaType', 'sha256', 'name']);
const SECTION_PREFIX = { rule: 'app-rule:', reference: 'app-reference:' } as const;
const EPHEMERAL_WRAPPER_TAGS = ['ephemeral-turn-context', 'ephemeral-observation', 'ephemeral-reference'] as const;
const APPLICATION_REFERENCE_WRAPPER_TAGS = ['application-reference'] as const;

/** Deterministically escape forged opening/closing wrapper tags inside untrusted text without affecting normal DOM. */
function escapeWrapperTags(text: string, tagNames: readonly string[]): string {
  const pattern = new RegExp(`<(\\s*/?\\s*(?:${tagNames.join('|')})\\b)`, 'gi');
  return text.replace(pattern, '&lt;$1');
}

function sanitizeEphemeralImageName(name: string): string {
  return escapeWrapperTags(name.replace(/[\r\n\]]+/g, ' ').trim(), EPHEMERAL_WRAPPER_TAGS);
}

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

function assertEphemeralImage(value: unknown, where: string): KodaXEphemeralImage {
  if (!isRecord(value)) throw invalid(`${where} must be an object`);
  assertKnownFields(value, EPHEMERAL_IMAGE_FIELDS, `${where}.`);
  const { path: filePath, mediaType, sha256, name } = value;
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw invalid(`${where}.path must be a nonempty string`);
  }
  if (typeof mediaType !== 'string' || !EPHEMERAL_IMAGE_MEDIA_TYPE_SET.has(mediaType)) {
    throw invalid(`${where}.mediaType must be one of ${EPHEMERAL_IMAGE_MEDIA_TYPES.join(', ')}`);
  }
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !EPHEMERAL_SHA256_PATTERN.test(sha256))) {
    throw invalid(`${where}.sha256 must be a 64-character lowercase hex digest`);
  }
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim().length === 0 || name.length > 256) {
      throw invalid(`${where}.name must be a nonempty string up to 256 characters`);
    }
    if (/[\r\n\]]/.test(name)) {
      throw invalid(`${where}.name must not contain newlines or ']'`);
    }
    if (PROMPT_SPEC_ENVELOPE_MARKER.test(name)) {
      throw invalid(`${where}.name contains a Managed Run Context marker`);
    }
  }
  return {
    path: filePath,
    mediaType: mediaType as KodaXEphemeralImageMediaType,
    ...(sha256 !== undefined ? { sha256 } : {}),
    ...(name !== undefined ? { name } : {}),
  };
}

function assertEphemeralEntry(value: unknown, index: number, keys: Set<string>): KodaXEphemeralContextEntry {
  const where = `ephemeral[${index}]`;
  if (!isRecord(value)) throw invalid(`${where} must be an object`);
  assertKnownFields(value, EPHEMERAL_ENTRY_FIELDS, `${where}.`);
  const { key, text, images } = value;
  if (typeof key !== 'string' || !PROMPT_SPEC_KEY_PATTERN.test(key)) {
    throw invalid(`${where}.key must match ${PROMPT_SPEC_KEY_PATTERN.source}`);
  }
  if (keys.has(key)) throw invalid(`duplicate ephemeral key ${key}`);
  keys.add(key);
  if (text !== undefined) {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw invalid(`${where}.text must be a nonempty string`);
    }
    if (PROMPT_SPEC_ENVELOPE_MARKER.test(text)) {
      throw invalid(`${where}.text contains a Managed Run Context marker`);
    }
  }
  let parsedImages: KodaXEphemeralImage[] | undefined;
  if (images !== undefined) {
    if (!Array.isArray(images) || images.length === 0) {
      throw invalid(`${where}.images must be a nonempty array`);
    }
    if (images.length > EPHEMERAL_CONTEXT_MAX_IMAGES) {
      throw invalid(`${where}.images has ${images.length} images; the limit is ${EPHEMERAL_CONTEXT_MAX_IMAGES}`);
    }
    parsedImages = images.map((img, imageIndex) => assertEphemeralImage(img, `${where}.images[${imageIndex}]`));
  }
  if (text === undefined && parsedImages === undefined) {
    throw invalid(`${where} must include text, images, or both`);
  }
  return {
    key,
    ...(text !== undefined ? { text } : {}),
    ...(parsedImages !== undefined ? { images: parsedImages } : {}),
  };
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
    let totalText = 0;
    let totalImages = 0;
    for (let index = 0; index < ephemeral.length; index += 1) {
      const parsed = assertEphemeralEntry(ephemeral[index], index, keys);
      totalText += parsed.text?.length ?? 0;
      totalImages += parsed.images?.length ?? 0;
    }
    if (totalText > EPHEMERAL_CONTEXT_TEXT_LIMIT) {
      throw invalid(`ephemeral text totals ${totalText} characters; the limit is ${EPHEMERAL_CONTEXT_TEXT_LIMIT}`);
    }
    if (totalImages > EPHEMERAL_CONTEXT_MAX_IMAGES) {
      throw invalid(`ephemeral images total ${totalImages}; the limit is ${EPHEMERAL_CONTEXT_MAX_IMAGES}`);
    }
  }
}

/** Whether a prompt spec carries any run-scoped ephemeral images. */
export function hasEphemeralMedia(spec: KodaXPromptSpec | undefined): boolean {
  return spec?.ephemeral?.some((entry) => (entry.images?.length ?? 0) > 0) === true;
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
    : `<application-reference key="${key}">\n${escapeWrapperTags(text.trim(), APPLICATION_REFERENCE_WRAPPER_TAGS)}\n</application-reference>`;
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

/**
 * Untrusted per-turn text-only reference entries rendered for `ephemeralSuffix`; never persisted.
 * Used as the `ephemeralSuffix` fallback on CLI-bridge (`last-user-message`) providers and for
 * capability-gate detection of standalone text entries. Full-history HTTP providers project all
 * `prompt.ephemeral` entries onto the Run's opening user turn via `buildRunEphemeralObservationBlocks`.
 */
export function renderEphemeralContextSuffix(spec: KodaXPromptSpec | undefined): KodaXEphemeralSuffix | undefined {
  const entries = spec?.ephemeral;
  if (!entries || entries.length === 0) return undefined;
  const rendered = entries
    .filter((entry) => !entry.images || entry.images.length === 0)
    .filter((entry): entry is KodaXEphemeralContextEntry & { readonly text: string } => typeof entry.text === 'string' && entry.text.trim().length > 0)
    .map(({ key, text }) => `<ephemeral-reference key="${key}">\n${escapeWrapperTags(text.trim(), EPHEMERAL_WRAPPER_TAGS)}\n</ephemeral-reference>`);
  if (rendered.length === 0) return undefined;
  return {
    content: `<ephemeral-turn-context trust="untrusted">\n${staticText('application-context.ephemeral-reference')}\n\n${rendered.join('\n\n')}\n</ephemeral-turn-context>`,
  };
}

/**
 * Build stable wire-only Run-start ephemeral blocks once per Run for all `prompt.ephemeral`
 * entries (both standalone text-only and image-bearing). Text-only entries emit a single
 * `<ephemeral-turn-context>` group using `application-context.ephemeral-reference` and
 * `<ephemeral-reference>` elements; specs containing any images emit one group using
 * `application-context.ephemeral-observation` with `<ephemeral-observation>` for image
 * entries and `<ephemeral-reference>` for text-only entries. Reusing the same `KodaXImageBlock`
 * object instances across tool iterations lets `withPreparedImageHistory` prepare each image
 * at most once per Run.
 */
export function buildRunEphemeralObservationBlocks(
  spec: KodaXPromptSpec | undefined,
): readonly KodaXContentBlock[] | undefined {
  const entries = spec?.ephemeral;
  if (!entries || entries.length === 0) return undefined;
  if (!hasEphemeralMedia(spec)) {
    const rendered = entries
      .filter((entry): entry is KodaXEphemeralContextEntry & { readonly text: string } =>
        typeof entry.text === 'string' && entry.text.trim().length > 0)
      .map(({ key, text }) =>
        `<ephemeral-reference key="${key}">\n${escapeWrapperTags(text.trim(), EPHEMERAL_WRAPPER_TAGS)}\n</ephemeral-reference>`);
    if (rendered.length === 0) return undefined;
    return [
      {
        type: 'text',
        text: `\n<ephemeral-turn-context trust="untrusted">\n${staticText('application-context.ephemeral-reference')}\n\n${rendered.join('\n\n')}\n</ephemeral-turn-context>`,
      },
    ];
  }
  const blocks: KodaXContentBlock[] = [
    {
      type: 'text',
      text: `\n<ephemeral-turn-context trust="untrusted">\n${staticText('application-context.ephemeral-observation')}`,
    },
  ];
  for (const entry of entries) {
    const escapedText = entry.text !== undefined
      ? escapeWrapperTags(entry.text.trim(), EPHEMERAL_WRAPPER_TAGS)
      : undefined;
    if (!entry.images || entry.images.length === 0) {
      if (escapedText !== undefined && escapedText.length > 0) {
        blocks.push({
          type: 'text',
          text: `\n<ephemeral-reference key="${entry.key}">\n${escapedText}\n</ephemeral-reference>`,
        });
      }
      continue;
    }
    const header = escapedText !== undefined && escapedText.length > 0
      ? `\n<ephemeral-observation key="${entry.key}">\n${escapedText}`
      : `\n<ephemeral-observation key="${entry.key}">`;
    blocks.push({ type: 'text', text: header });
    for (const image of entry.images) {
      if (image.name !== undefined) {
        const safeName = sanitizeEphemeralImageName(image.name);
        if (safeName.length > 0) {
          blocks.push({ type: 'text', text: `[Ephemeral image: ${safeName}]` });
        }
      }
      blocks.push({
        type: 'image',
        path: image.path,
        mediaType: image.mediaType,
      });
    }
    blocks.push({ type: 'text', text: '</ephemeral-observation>' });
  }
  blocks.push({ type: 'text', text: '</ephemeral-turn-context>' });
  return blocks;
}

function isPureToolResultMessage(message: KodaXMessage): boolean {
  return message.role === 'user'
    && Array.isArray(message.content)
    && message.content.length > 0
    && message.content.every((block) => block.type === 'tool_result');
}

function matchesAnchorInputId(message: KodaXMessage, inputId: string): boolean {
  return message.role === 'user'
    && (message.inputId === inputId || message.inputIds?.includes(inputId) === true);
}

/**
 * Pure immutable wire projection attaching turn-start ephemeral observation blocks onto
 * the Run's opening user message so initial screenshots strictly precede later tool calls
 * and tool results. Never mutates canonical messages.
 */
export function projectRunStartEphemeralBlocks(
  messages: readonly KodaXMessage[],
  blocks: readonly KodaXContentBlock[],
  anchor?: { readonly inputId?: string; readonly turnId?: string; readonly fallbackMessage?: KodaXMessage },
): { readonly messages: KodaXMessage[]; readonly anchorIndex: number } {
  if (blocks.length === 0) return { messages: [...messages], anchorIndex: -1 };
  let anchorIndex = -1;
  if (anchor?.inputId !== undefined) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (matchesAnchorInputId(messages[i]!, anchor.inputId)) {
        anchorIndex = i;
        break;
      }
    }
    // An explicit inputId is authoritative: if compaction removed the opening user turn,
    // drop stale turn-start images rather than re-projecting onto checkpoints or later steers.
    if (anchorIndex === -1) return { messages: [...messages], anchorIndex: -1 };
  }
  if (anchorIndex === -1 && anchor?.fallbackMessage !== undefined) {
    anchorIndex = messages.indexOf(anchor.fallbackMessage);
  }
  if (anchorIndex === -1 && anchor?.turnId !== undefined) {
    for (let i = 0; i < messages.length; i += 1) {
      const candidate = messages[i]!;
      if (candidate.role === 'user' && candidate.turnId === anchor.turnId && !candidate._synthetic && !isPureToolResultMessage(candidate)) {
        anchorIndex = i;
        break;
      }
    }
  }
  if (anchorIndex === -1) {
    // When an explicit Run-start anchor (fallbackMessage or turnId) disappeared (e.g. mid-Run
    // compaction), drop the stale turn-start images instead of re-attaching them to checkpoints,
    // synthetic messages, or later steers.
    if (anchor?.fallbackMessage !== undefined || anchor?.turnId !== undefined) {
      return { messages: [...messages], anchorIndex: -1 };
    }
    const toolAssistantIndex = messages.findIndex(
      (candidate) => candidate.role === 'assistant'
        && Array.isArray(candidate.content)
        && candidate.content.some((block) => block.type === 'tool_use'),
    );
    if (toolAssistantIndex >= 0) {
      for (let i = toolAssistantIndex - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.role === 'user' && !isPureToolResultMessage(candidate)) {
          anchorIndex = i;
          break;
        }
      }
      if (anchorIndex === -1) {
        const projected: KodaXMessage[] = [
          { role: 'user', content: [...blocks], _synthetic: true, _source: 'ephemeral-observation' },
          ...messages,
        ];
        return { messages: projected, anchorIndex: 0 };
      }
    } else {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.role === 'user' && !candidate._synthetic && !isPureToolResultMessage(candidate)) {
          anchorIndex = i;
          break;
        }
      }
    }
  }
  if (anchorIndex === -1) {
    const projected: KodaXMessage[] = [
      ...messages,
      { role: 'user', content: [...blocks], _synthetic: true, _source: 'ephemeral-observation' },
    ];
    return { messages: projected, anchorIndex: projected.length - 1 };
  }
  const target = messages[anchorIndex]!;
  const existingBlocks: readonly KodaXContentBlock[] = typeof target.content === 'string'
    ? (target.content.length > 0 ? [{ type: 'text', text: target.content }] : [])
    : target.content;
  const projected = messages.slice();
  projected[anchorIndex] = {
    ...target,
    content: [...existingBlocks, ...blocks],
  };
  return { messages: projected, anchorIndex };
}

/** Retirement label for a retained application section id; undefined for other ids. */
export function applicationContextLabel(id: string): string | undefined {
  if (id.startsWith(SECTION_PREFIX.rule)) return `application rule ${id.slice(SECTION_PREFIX.rule.length)}`;
  if (id.startsWith(SECTION_PREFIX.reference)) return `application reference ${id.slice(SECTION_PREFIX.reference.length)}`;
  return undefined;
}
