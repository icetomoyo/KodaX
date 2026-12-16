import { search } from './guarded-glob.js';
import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionPathOrCwd } from '../runtime-paths.js';
import { readOptionalString } from './internal.js';
import {
  convertProviderSearchResults,
  finalizeRetrievalResult,
} from './retrieval.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const SEARCHABLE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.md', '.yml', '.yaml',
  '.py', '.java', '.go', '.rs', '.c', '.cc', '.cpp', '.cxx', '.h', '.hpp',
]);

function readScanOffset(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error('scan_offset must be a non-negative finite number.');
  }
  return Math.floor(value);
}

function clampLimit(input: unknown): number {
  const value = typeof input === 'number' && Number.isFinite(input)
    ? Math.floor(input)
    : DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, value));
}

export async function toolCodeSearch(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<string> {
  try {
    const query = readOptionalString(input, 'query');
    if (!query) {
      throw new Error('query is required.');
    }
    const providerId = readOptionalString(input, 'provider_id');
    const limit = clampLimit(input.limit);
    if (providerId) {
      if (!ctx.extensionRuntime) {
        throw new Error('provider-backed code_search requires an active extension runtime.');
      }
      const probedResults = await ctx.extensionRuntime.searchCapabilities(providerId, query, {
        limit: limit + 1,
      });
      const hasMore = probedResults.length > limit;
      const providerResults = probedResults.slice(0, limit);
      const limitStatus = hasMore
        ? `[RESULT_LIMIT_REACHED: limit=${limit}; additional provider matches were omitted.] `
        : '';
      return finalizeRetrievalResult({
        tool: 'code_search',
        query,
        scope: 'workspace',
        trust: 'provider',
        freshness: 'unknown',
        provider: providerId,
        summary: `${limitStatus}${providerResults.length > 0
          ? `Provider ${providerId} returned ${providerResults.length} code search result(s).`
          : `Provider ${providerId} returned no code search results for "${query}".`}`,
        items: convertProviderSearchResults(providerResults, limit),
        metadata: {
          searchRoot: 'provider-search',
        },
      }, ctx);
    }

    const searchRoot = resolveExecutionPathOrCwd(readOptionalString(input, 'path'), ctx);
    const caseSensitive = input.case_sensitive === true;
    const scanOffset = readScanOffset(input.scan_offset);
    const page = await search({ kind: 'code', root: searchRoot, query, caseSensitive, extensions: [...SEARCHABLE_EXTENSIONS],
      scanOffset, limit }, ctx);
    const { items: probedItems, skipped: unreadableFiles, scanned: scannedFiles } = page;
    const hasMore = probedItems.length > limit;
    const items = probedItems.slice(0, limit);
    const limitStatus = hasMore
      ? `[RESULT_LIMIT_REACHED: limit=${limit}; additional matches were omitted. Narrow the query or path.] `
      : '';

    return finalizeRetrievalResult({
      tool: 'code_search',
      query,
      scope: 'workspace',
      trust: 'workspace',
      freshness: 'snapshot',
      summary: `${unreadableFiles > 0
        ? `[SOURCE_INCOMPLETE: ${unreadableFiles} candidate file(s) could not be read.] `
        : ''}${page.incomplete
        ? `[SOURCE_INCOMPLETE: ${page.incomplete}.] `
        : ''}${limitStatus}${items.length > 0
        ? `Found ${items.length} code search matches under ${searchRoot}.`
        : `No code search matches for "${query}" under ${searchRoot}.`}`,
      items,
      artifacts: items.map((item) => ({
        kind: 'path',
        label: item.title,
        value: item.locator ?? item.title,
      })),
      metadata: {
        searchRoot,
        scannedFiles,
        candidateFiles: page.candidates,
        scanOffset,
        unreadableFiles,
      },
    }, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `[Tool Error] code_search: ${message}`;
  }
}
