import type { KodaXMessage } from '../../../types.js';
import { staticText } from '../../../prompts/static-text.js';

export const MANAGED_RUN_CONTEXT_SOURCE = 'managed-run-context';
export const MANAGED_RUNTIME_CONTEXT_SOURCE = 'managed-runtime-context';

const MANAGED_RUNTIME_CONTEXT_MAX_CHARS = 4_000;
// Application entries have their own admission budget. Preserve the ordinary context budget alongside them.
export const MANAGED_RUN_CONTEXT_MAX_CHARS = 32_000;
const START_MARKER = '=== Managed Run Context ===';
const END_MARKER = '=== End Managed Run Context ===';

function boundManagedContext(
  content: string,
  maxChars: number,
  truncationNotice: string,
): string {
  if (content.length <= maxChars) return content;
  const trailer = `\n[${truncationNotice}]\n=== End Managed Run Context ===`;
  return `${content.slice(0, maxChars - trailer.length).trimEnd()}${trailer}`;
}

export function isManagedRunContextMessage(message: KodaXMessage): boolean {
  return message._source === MANAGED_RUN_CONTEXT_SOURCE
    || message._source === MANAGED_RUNTIME_CONTEXT_SOURCE;
}

export function createManagedRunContextMessage(
  content: string,
  metadata: Pick<KodaXMessage, 'turnId' | 'timestamp'> = {},
  applicationSections: readonly { readonly kind?: 'rule' | 'reference'; readonly content: string }[] = [],
): KodaXMessage {
  const bounded = boundManagedContext(content, MANAGED_RUN_CONTEXT_MAX_CHARS, 'Managed run context truncated');
  // Insert admitted entries inside the envelope after bounding potentially large repository evidence.
  const body = bounded.endsWith(END_MARKER) ? bounded.slice(0, -END_MARKER.length).trimEnd() : bounded;
  const header = body.length > 0 ? body : START_MARKER;
  if (applicationSections.length === 0) {
    return {
      role: 'user',
      content: bounded,
      _synthetic: true,
      _source: MANAGED_RUN_CONTEXT_SOURCE,
      ...metadata,
    };
  }
  const isReferenceSection = (section: { readonly kind?: 'rule' | 'reference'; readonly content: string }): boolean =>
    section.kind === 'reference'
    || (section.kind === undefined && section.content.trimStart().startsWith('<application-reference'));
  const nonReferenceSections = applicationSections
    .filter((section) => !isReferenceSection(section))
    .map((section) => section.content);
  const referenceSections = applicationSections
    .filter((section) => isReferenceSection(section))
    .map((section) => section.content);
  const emittedSections = referenceSections.length > 0
    ? [...nonReferenceSections, staticText('application-context.reference'), ...referenceSections]
    : nonReferenceSections;
  return {
    role: 'user',
    content: [header, ...emittedSections, END_MARKER].join('\n\n'),
    _synthetic: true,
    _source: MANAGED_RUN_CONTEXT_SOURCE,
    ...metadata,
  };
}

export function createManagedRuntimeContextMessage(
  content: string,
  metadata: Pick<KodaXMessage, 'turnId' | 'timestamp'> = {},
): KodaXMessage {
  const boundedContent = boundManagedContext(
    content,
    MANAGED_RUNTIME_CONTEXT_MAX_CHARS,
    'Runtime state delta truncated',
  );
  return {
    role: 'user',
    content: boundedContent,
    _synthetic: true,
    _source: MANAGED_RUNTIME_CONTEXT_SOURCE,
    ...metadata,
  };
}

export function stripManagedRunContextMessages(
  messages: readonly KodaXMessage[],
): KodaXMessage[] {
  return messages.filter((message) => !isManagedRunContextMessage(message));
}

function carriesToolResult(message: KodaXMessage): boolean {
  return Array.isArray(message.content)
    && message.content.some((block) => block.type === 'tool_result');
}

/**
 * Reinstall the canonical context immediately before the latest real user
 * instruction. A compacted history that has no retained real user instead
 * receives the context before its synthetic summary checkpoint.
 *
 * A user message that carries tool results is not an instruction: inserting
 * before it would separate those results from the assistant calls they
 * answer, and pairing repair would then discard both.
 */
export function installCanonicalManagedRunContext(
  messages: readonly KodaXMessage[],
  canonical: KodaXMessage,
): KodaXMessage[] {
  const withoutManagedContext = stripManagedRunContextMessages(messages);
  let anchorIndex = -1;
  for (let index = withoutManagedContext.length - 1; index >= 0; index -= 1) {
    const message = withoutManagedContext[index]!;
    if (message.role === 'user' && message._synthetic !== true && !carriesToolResult(message)) {
      anchorIndex = index;
      break;
    }
  }
  if (anchorIndex < 0) {
    anchorIndex = withoutManagedContext.findIndex((message) =>
      message._source === 'compaction-checkpoint');
  }
  const insertionIndex = anchorIndex < 0
    ? withoutManagedContext.length
    : anchorIndex;
  return [
    ...withoutManagedContext.slice(0, insertionIndex),
    canonical,
    ...withoutManagedContext.slice(insertionIndex),
  ];
}
