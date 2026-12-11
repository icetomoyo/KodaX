import type { CompactionDetails } from './types.js';
import type { KodaXCompactMemorySeed } from '../../index.js';

function parseListSection(section: string): string[] {
  return section
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- ') || /^\d+\.\s/.test(line))
    .map((line) => line.replace(/^-\s+/, '').replace(/^\d+\.\s+/, '').trim())
    .filter((line) => line.length > 0 && line.toLowerCase() !== 'none');
}

function parseTaggedLines(summary: string, tagName: string): string[] {
  const match = summary.match(new RegExp(`<${tagName}>\\s*([\\s\\S]*?)\\s*<\\/${tagName}>`, 'i'));
  if (!match?.[1]) {
    return [];
  }
  return match[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function readSection(summary: string, heading: string, nextHeadings: string[]): string {
  const headingPattern = heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const nextHeadingPattern = nextHeadings
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const regex = new RegExp(
    `${headingPattern}\\s*([\\s\\S]*?)(?=\\n(?:${nextHeadingPattern})\\b|\\n---|$)`,
    'i',
  );
  return summary.match(regex)?.[1]?.trim() ?? '';
}

function readSingleParagraph(section: string): string | undefined {
  const cleaned = section
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .trim();
  return cleaned || undefined;
}

export const COMPACT_MEMORY_SEED_MAX_ITEMS = 32;
export const COMPACT_MEMORY_SEED_MAX_ITEM_CHARS = 500;
export const COMPACT_MEMORY_SEED_MAX_OBJECTIVE_CHARS = 1_000;

function boundSeedText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars);
}

function boundSeedList(items: readonly string[]): string[] {
  return items
    .slice(0, COMPACT_MEMORY_SEED_MAX_ITEMS)
    .map((item) => boundSeedText(item, COMPACT_MEMORY_SEED_MAX_ITEM_CHARS));
}

/** Bound a compact memory seed so RPC responses and event buses stay size-capped. */
export function boundCompactMemorySeed(
  seed: KodaXCompactMemorySeed,
): KodaXCompactMemorySeed {
  return {
    ...(seed.objective !== undefined
      ? { objective: boundSeedText(seed.objective, COMPACT_MEMORY_SEED_MAX_OBJECTIVE_CHARS) }
      : {}),
    constraints: boundSeedList(seed.constraints),
    progress: {
      completed: boundSeedList(seed.progress.completed),
      inProgress: boundSeedList(seed.progress.inProgress),
      blockers: boundSeedList(seed.progress.blockers),
    },
    keyDecisions: boundSeedList(seed.keyDecisions),
    nextSteps: boundSeedList(seed.nextSteps),
    keyContext: boundSeedList(seed.keyContext),
    importantTargets: boundSeedList(seed.importantTargets),
    tombstones: boundSeedList(seed.tombstones),
  };
}

export function extractCompactMemorySeed(
  summary: string,
  details: CompactionDetails,
): KodaXCompactMemorySeed {
  const constraints = parseListSection(
    readSection(summary, '## Constraints & Preferences', ['## Progress']),
  );
  const completed = parseListSection(
    readSection(summary, '### Completed', ['### In Progress', '### Blockers']),
  );
  const inProgress = parseListSection(
    readSection(summary, '### In Progress', ['### Blockers', '## Key Decisions']),
  );
  const blockers = parseListSection(
    readSection(summary, '### Blockers', ['## Key Decisions']),
  );
  const keyDecisions = parseListSection(
    readSection(summary, '## Key Decisions', ['## Next Steps']),
  );
  const nextSteps = parseListSection(
    readSection(summary, '## Next Steps', ['## Key Context']),
  );
  const keyContext = parseListSection(
    readSection(summary, '## Key Context', ['<read-files>', '<modified-files>']),
  );
  const importantTargets = Array.from(new Set([
    ...parseTaggedLines(summary, 'read-files'),
    ...parseTaggedLines(summary, 'modified-files'),
    ...details.readFiles,
    ...details.modifiedFiles,
  ]));

  return {
    objective: readSingleParagraph(readSection(summary, '## Goal', ['## Constraints & Preferences'])),
    constraints,
    progress: {
      completed,
      inProgress,
      blockers,
    },
    keyDecisions,
    nextSteps,
    keyContext,
    importantTargets,
    tombstones: blockers.filter((entry) => /skip|avoid|won't|wont|abandon|failed/i.test(entry)),
  };
}
