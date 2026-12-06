import path from 'node:path';

import type { KodaXEphemeralSuffix, KodaXToolResultContentItem } from '@kodax-ai/llm';

import { isMutationScopeSignificant } from '../../../agent-runtime/middleware/mutation-reflection.js';
import { staticText } from '../../../prompts/static-text.js';
import type {
  KodaXOptions,
  ManagedMutationTracker,
  ResearchEvidenceTracker,
} from '../../../types.js';

export interface CraftReflectionGateInput {
  readonly effort: KodaXOptions['effort'];
  readonly omitKodaxGuidance?: boolean;
}

export interface CodeCraftReflectionInput extends CraftReflectionGateInput {
  readonly tracker: ManagedMutationTracker | undefined;
}

export interface ResearchEvidenceReflectionInput extends CraftReflectionGateInput {
  readonly tracker: ResearchEvidenceTracker | undefined;
}

export interface ResearchToolObservation {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly content: string | readonly KodaXToolResultContentItem[];
  readonly isError?: boolean;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly data?: unknown;
  readonly cwd?: string;
  readonly viaScript?: boolean;
}

const DISABLED_CRAFT_REFLECTION_EFFORTS: ReadonlySet<string> = new Set([
  'none',
  'minimal',
  'low',
]);

const RESEARCH_EVIDENCE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.jsonl',
  '.ndjson',
  '.json',
  '.csv',
  '.tsv',
  '.log',
  '.txt',
  '.md',
  '.mdx',
  '.rst',
  '.yaml',
  '.yml',
  '.toml',
  '.xml',
  '.html',
  '.htm',
]);

const READ_CONTINUATION_PATTERN = /\[Showing lines \d+-\d+\. Use offset=\d+ limit=\d+ to continue\.\]/;
const READ_PARTIAL_LINE_PATTERN = /\[Line \d+ is partial:[^\]]*Continue with offset=\d+/;
const READ_EOF_PATTERN = /\[End of file(?:\s*-\s*\d+\s+lines total)?\]/;

/**
 * Shared L1 gate (ADR-042 + kodaxGuidance): disabled on low/minimal/none effort
 * or when caller explicitly omitted KodaX guidance. Enabled on medium+, auto,
 * or unset default. Reused by both code craft (T04) and research evidence-gap
 * (T05) ephemeral cues.
 */
export function isCraftReflectionEnabled(gate: CraftReflectionGateInput): boolean {
  if (gate.omitKodaxGuidance) return false;
  if (gate.effort !== undefined && DISABLED_CRAFT_REFLECTION_EFFORTS.has(gate.effort)) {
    return false;
  }
  return true;
}

/** Combine multiple optional ephemeral suffixes onto a single request tail. */
export function composeEphemeralSuffixes(
  ...suffixes: readonly (KodaXEphemeralSuffix | undefined)[]
): KodaXEphemeralSuffix | undefined {
  const parts = suffixes
    .map((suffix) => suffix?.content.trim())
    .filter((content): content is string => Boolean(content));
  if (parts.length === 0) return undefined;
  return { content: parts.join('\n\n') };
}

function formatCodeChangeFactHeader(tracker: ManagedMutationTracker): string {
  const fileCount = tracker.files.size;
  const totalLines = [...tracker.files.values()].reduce((sum, lines) => sum + lines, 0);
  const createdCount = Math.min(tracker.createdFiles?.size ?? 0, fileCount);
  const fileLabel = fileCount === 1 ? '1 file modified' : `${fileCount} files modified`;
  const createdPart = createdCount > 0 ? ` (${createdCount} created)` : '';
  const scriptPart = tracker.viaScript ? '; batch-edited in script_exec' : '';
  return `[Change Fact: ${fileLabel}${createdPart}, ~${totalLines} lines touched${scriptPart}]`;
}

/**
 * One-shot Fact-First L1 code craft suffix (ADR-083 / ADR-103).
 * Returns undefined on Turn 1, trivial edits, low/minimal/none effort,
 * omitted guidance, or once already injected.
 */
export function consumeCodeCraftReflectionSuffix(
  input: CodeCraftReflectionInput,
): KodaXEphemeralSuffix | undefined {
  if (!isCraftReflectionEnabled(input)) return undefined;
  const { tracker } = input;
  if (!tracker || tracker.reflectionInjected) return undefined;
  if (!isMutationScopeSignificant(tracker)) return undefined;

  tracker.reflectionInjected = true;
  const header = formatCodeChangeFactHeader(tracker);
  const question = tracker.viaScript
    ? staticText('craft-reflection.code-question-script')
    : staticText('craft-reflection.code-question');
  return { content: `${header}\n${question}` };
}

export function createResearchEvidenceTracker(): ResearchEvidenceTracker {
  return {
    webSearchCount: 0,
    webFetchFullCount: 0,
    totalReads: 0,
    incompleteSources: new Set<string>(),
    incompleteWebFetches: new Set<string>(),
  };
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function extractTextContent(content: string | readonly KodaXToolResultContentItem[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((item): item is Extract<KodaXToolResultContentItem, { type: 'text' }> => item.type === 'text')
    .map((item) => item.text)
    .join('\n');
}

interface ReadTextProjectionData {
  readonly complete: boolean;
  readonly next?: unknown;
}

function isReadTextProjectionData(value: unknown): value is ReadTextProjectionData {
  return typeof value === 'object'
    && value !== null
    && 'complete' in value
    && typeof (value as { readonly complete?: unknown }).complete === 'boolean';
}

function isResearchEvidenceFilePath(rawPath: string): boolean {
  return RESEARCH_EVIDENCE_FILE_EXTENSIONS.has(path.extname(rawPath).toLowerCase());
}

/**
 * Record objective post-tool research evidence signals across direct and script modes.
 * Ignores errors and `[Read Cache]` dedup stubs. Only data/log/doc file reads populate
 * `incompleteSources` so routine partial code reads (`src/*.ts` with offset/limit) never
 * trigger false-positive evidence-gap cues.
 */
export function recordResearchEvidenceForTool(
  tracker: ResearchEvidenceTracker | undefined,
  obs: ResearchToolObservation,
): void {
  if (!tracker || obs.isError) return;
  const normalized = obs.toolName.toLowerCase();

  if (normalized === 'web_search') {
    tracker.webSearchCount += 1;
    const query = readNonEmptyString(obs.input.query);
    const target = query ? `web_search:${query}` : `web_search:${tracker.webSearchCount}`;
    const text = extractTextContent(obs.content);
    if (text.includes('[SOURCE_INCOMPLETE')) {
      tracker.incompleteSources.add(target);
    } else if (query) {
      tracker.incompleteSources.delete(target);
    }
    return;
  }

  if (normalized === 'web_fetch') {
    const statusCode = typeof obs.metadata?.statusCode === 'number' ? obs.metadata.statusCode : undefined;
    if (statusCode !== undefined && (statusCode < 200 || statusCode >= 300)) {
      return;
    }
    const metaUrl = readNonEmptyString(obs.metadata?.url);
    const inputUrl = readNonEmptyString(obs.input.url);
    const providerId = readNonEmptyString(obs.input.provider_id);
    const capabilityId = readNonEmptyString(obs.input.capability_id);
    const target = metaUrl
      ?? inputUrl
      ?? (providerId && capabilityId ? `${providerId}:${capabilityId}` : 'web_fetch');
    const text = extractTextContent(obs.content);
    const truncated = text.includes('[SOURCE_INCOMPLETE')
      || (!obs.viaScript && obs.metadata?.truncated === true);

    if (truncated) {
      tracker.incompleteSources.add(target);
      (tracker.incompleteWebFetches ??= new Set<string>()).add(target);
      return;
    }

    tracker.webFetchFullCount += 1;
    tracker.incompleteSources.delete(target);
    tracker.incompleteWebFetches?.delete(target);
    if (inputUrl && inputUrl !== target) {
      tracker.incompleteSources.delete(inputUrl);
      tracker.incompleteWebFetches?.delete(inputUrl);
    }
    return;
  }

  if (normalized === 'read') {
    const text = extractTextContent(obs.content);
    if (typeof obs.content === 'string' && text.startsWith('[Read Cache] ')) {
      return;
    }
    tracker.totalReads += 1;
    if (Array.isArray(obs.content)) {
      return;
    }
    const rawPath = readNonEmptyString(obs.input.path);
    if (!rawPath || !isResearchEvidenceFilePath(rawPath)) {
      return;
    }
    const target = obs.cwd ? path.resolve(obs.cwd, rawPath) : path.normalize(rawPath);
    const readData = isReadTextProjectionData(obs.data) ? obs.data : undefined;
    const displayTruncated = !obs.viaScript && obs.metadata?.truncated === true;
    const hasContinuation = readData?.next !== undefined
      || READ_CONTINUATION_PATTERN.test(text)
      || READ_PARTIAL_LINE_PATTERN.test(text)
      || displayTruncated;
    const hasEndOfFileMarker = READ_EOF_PATTERN.test(text);

    if (readData?.complete === true && !displayTruncated) {
      tracker.incompleteSources.delete(target);
    } else if (hasContinuation) {
      tracker.incompleteSources.add(target);
    } else if (hasEndOfFileMarker) {
      tracker.incompleteSources.delete(target);
    } else if (readData?.complete === false) {
      tracker.incompleteSources.add(target);
    }
  }
}

function hasIncompleteWebFetch(tracker: ResearchEvidenceTracker): boolean {
  if ((tracker.incompleteWebFetches?.size ?? 0) >= 1) return true;
  for (const source of tracker.incompleteSources) {
    if (/^https?:\/\//i.test(source)) return true;
  }
  return false;
}

/**
 * Conservative research evidence-gap predicate:
 * 1. `webSearchCount >= 2 && webFetchFullCount === 0`, OR
 * 2. `incompleteSources.size >= 1` when either a truncated `web_fetch` occurred
 *    or multi-source evidence gathering (`webSearchCount + totalReads >= 2`) has
 *    left an uncompleted data/log/doc read open.
 */
export function hasResearchEvidenceGap(tracker: ResearchEvidenceTracker): boolean {
  if (tracker.webSearchCount >= 2 && tracker.webFetchFullCount === 0) {
    return true;
  }
  if (tracker.incompleteSources.size >= 1) {
    if (hasIncompleteWebFetch(tracker)) return true;
    if (tracker.webSearchCount + tracker.totalReads >= 2) return true;
  }
  return false;
}

function formatResearchEvidenceFactHeader(tracker: ResearchEvidenceTracker): string {
  const parts: string[] = [];
  if (tracker.webSearchCount >= 2 && tracker.webFetchFullCount === 0) {
    parts.push(`${tracker.webSearchCount} web searches, 0 full primary fetches`);
  }
  if (tracker.incompleteSources.size >= 1) {
    const count = tracker.incompleteSources.size;
    parts.push(
      count === 1
        ? '1 source truncated/partially read'
        : `${count} sources truncated/partially read`,
    );
  }
  return `[Evidence Fact: ${parts.join('; ')}]`;
}

/**
 * One-shot Fact-First L1 research evidence-gap suffix (FEATURE_335 T05).
 * Shares identical T04 gates (effort, omitKodaxGuidance, one-shot latch, non-persisted).
 */
export function consumeResearchEvidenceReflectionSuffix(
  input: ResearchEvidenceReflectionInput,
): KodaXEphemeralSuffix | undefined {
  if (!isCraftReflectionEnabled(input)) return undefined;
  const { tracker } = input;
  if (!tracker || tracker.reflectionInjected) return undefined;
  if (!hasResearchEvidenceGap(tracker)) return undefined;

  tracker.reflectionInjected = true;
  const header = formatResearchEvidenceFactHeader(tracker);
  const question = staticText('craft-reflection.research-question');
  return { content: `${header}\n${question}` };
}
