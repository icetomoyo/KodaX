import fs from 'fs/promises';
import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionPathOrCwd } from '../runtime-paths.js';
import { validateGlobPattern } from './glob-pattern.js';
import { search } from './guarded-glob.js';

/* ---------- Constants ---------- */

const MAX_GREP_PATTERN_LENGTH = 256;
const VALID_OUTPUT_MODES = new Set(['content', 'files_with_matches', 'count']);
const DEFAULT_HEAD_LIMIT = 250;

const FILE_TYPE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  js: ['.js', '.mjs', '.cjs', '.jsx'],
  ts: ['.ts', '.mts', '.cts', '.tsx'],
  py: ['.py', '.pyi'],
  rust: ['.rs'],
  go: ['.go'],
  java: ['.java'],
  c: ['.c', '.h'],
  cpp: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'],
  css: ['.css', '.scss', '.sass', '.less'],
  html: ['.html', '.htm'],
  json: ['.json', '.jsonc'],
  yaml: ['.yml', '.yaml'],
  md: ['.md', '.markdown'],
  xml: ['.xml'],
  sql: ['.sql'],
  sh: ['.sh', '.bash', '.zsh'],
  ruby: ['.rb'],
  php: ['.php'],
  swift: ['.swift'],
  kotlin: ['.kt', '.kts'],
  scala: ['.scala'],
  vue: ['.vue'],
  svelte: ['.svelte'],
  toml: ['.toml'],
  ini: ['.ini', '.cfg'],
};

/* ---------- Safety ---------- */

function getUnsafeRegexReason(pattern: string): string | null {
  if (!pattern.trim()) return 'Pattern must not be empty';
  if (pattern.length > MAX_GREP_PATTERN_LENGTH) {
    return `Pattern exceeds the ${MAX_GREP_PATTERN_LENGTH}-character safety limit`;
  }
  if (pattern.includes('\0')) return 'Pattern must not contain null bytes';
  if (/\\[1-9]/.test(pattern)) return 'Backreferences are not allowed';
  if (/\(\?<([=!])/.test(pattern) || /\(\?[=!]/.test(pattern)) {
    return 'Lookaround assertions are not allowed';
  }
  if (/\((?:[^()\\]|\\.)*[+*{](?:[^()\\]|\\.)*\)[+*{]/.test(pattern)) {
    return 'Nested quantifiers are not allowed';
  }
  if (/\{(?:\d{4,}|\d+,\d{4,}|\d{4,},\d*)\}/.test(pattern)) {
    return 'Large repetition ranges are not allowed';
  }
  return null;
}

function createSafeRegex(pattern: string, flags: string, literal = false): RegExp {
  const unsafeReason = literal
    ? (!pattern.trim() ? 'Pattern must not be empty' : pattern.includes('\0') ? 'Pattern must not contain null bytes' : null)
    : getUnsafeRegexReason(pattern);
  if (unsafeReason) {
    throw new Error(`Pattern rejected as potentially unsafe. ${unsafeReason}.`);
  }
  try {
    // Escaped literal text cannot introduce quantifiers, groups or backreferences.
    return new RegExp(literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern, flags);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid regex pattern. ${message}`);
  }
}

async function getPathStat(
  targetPath: string,
): Promise<import('node:fs').Stats | null> {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/* ---------- File type helpers ---------- */

function getFileTypeExtensions(type: string): readonly string[] | null {
  return FILE_TYPE_EXTENSIONS[type.toLowerCase()] ?? null;
}

function buildPageMarker(offset: number, resultCount: number, hasMore: boolean): string {
  if (!hasMore) return '';
  return `\n\n[More matches available. Continue with offset=${offset + resultCount}.]`;
}

function readScanOffset(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

/* ---------- Main handler ---------- */

export async function toolGrep(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  const pattern = input.pattern as string;
  const searchPath = (input.path as string) ?? ctx.executionCwd ?? ctx.gitRoot;
  const ignoreCase =
    (input.ignore_case as boolean) ?? (input['-i'] as boolean) ?? false;
  const outputMode = (input.output_mode as string) ?? 'content';
  const multiline = (input.multiline as boolean) ?? false;
  const fileType = input.type as string | undefined;
  const fileGlob = input.glob as string | undefined;
  const offset = Math.max(0, Math.floor((input.offset as number) ?? 0));
  const scanOffset = readScanOffset(input.scan_offset);
  if (scanOffset === undefined) {
    return '[Tool Error] grep: scan_offset must be a non-negative finite number.';
  }
  const rawHeadLimit = input.head_limit;
  if (rawHeadLimit !== undefined && (
    typeof rawHeadLimit !== 'number'
    || !Number.isFinite(rawHeadLimit)
    || rawHeadLimit < 0
  )) {
    return '[Tool Error] grep: head_limit must be a non-negative finite number.';
  }
  const headLimit = Math.floor(rawHeadLimit ?? DEFAULT_HEAD_LIMIT);
  const contextValue =
    (input.context as number) ?? (input['-C'] as number) ?? 0;
  const beforeCtx = Math.max(
    0,
    (input['-B'] as number) ?? contextValue,
  );
  const afterCtx = Math.max(
    0,
    (input['-A'] as number) ?? contextValue,
  );

  const resolvedPath = resolveExecutionPathOrCwd(searchPath, ctx);

  if (!VALID_OUTPUT_MODES.has(outputMode)) {
    return `[Tool Error] grep: Unsupported output mode "${outputMode}"`;
  }
  if (fileGlob !== undefined) {
    const globError = validateGlobPattern(fileGlob);
    if (globError !== null) {
      return globError.replace('[Tool Error] glob:', '[Tool Error] grep:');
    }
  }

  let typeExtensions: readonly string[] | null = null;
  if (fileType) {
    typeExtensions = getFileTypeExtensions(fileType);
    if (!typeExtensions) {
      return `[Tool Error] grep: Unknown file type "${fileType}". Known types: ${Object.keys(FILE_TYPE_EXTENSIONS).join(', ')}`;
    }
  }

  let regex: RegExp;
  try {
    let flags = ignoreCase ? 'i' : '';
    if (multiline) flags += 's';
    regex = createSafeRegex(pattern, flags, input.literal === true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[Tool Error] grep: ${message}`;
  }

  let stat;
  try {
    stat = await getPathStat(resolvedPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[Tool Error] grep: Unable to access "${searchPath}". ${message}`;
  }
  if (!stat) return `[Tool Error] grep: Path not found: ${searchPath}`;

  try {
    const page = await search({ kind: 'grep', root: resolvedPath, pattern: fileGlob, extensions: typeExtensions ?? undefined,
      scanOffset, limit: headLimit, offset, mode: outputMode, before: beforeCtx, after: afterCtx, multiline,
      regex: multiline ? new RegExp(regex.source, regex.flags + 'g') : regex }, ctx);
    const warning = (page.skipped ? `\n\n[SOURCE_INCOMPLETE: ${page.skipped} file(s) skipped: ${page.errors.join('; ')}.]` : '')
      + (page.incomplete ? `\n\n[SOURCE_INCOMPLETE: ${page.incomplete}.]` : '');
    if (outputMode === 'count') return `${page.matches} matches${warning}`;
    if (!page.entries.length) return `No matches for "${pattern}"${offset ? ` (offset=${offset})` : ''}${warning}`;
    return page.entries.join('\n') + buildPageMarker(offset, page.entries.length, page.more) + warning;
  } catch (error) {
    return `[Tool Error] grep: ${String(error)}`;
  }
}
