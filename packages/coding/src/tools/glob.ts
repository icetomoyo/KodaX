/**
 * KodaX Glob Tool
 *
 * 文件搜索工具
 */

import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionPathOrCwd } from '../runtime-paths.js';
import { validateGlobPattern } from './glob-pattern.js';
import { search } from './guarded-glob.js';

export async function toolGlob(input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<string> {
  const patternError = validateGlobPattern(input.pattern);
  if (patternError !== null) return patternError;
  const pattern = input.pattern as string;
  const cwd = resolveExecutionPathOrCwd(input.path as string | undefined, ctx);
  const { entries: files, incomplete, more, skipped } = await search({ kind: 'glob', pattern, root: cwd,
    limit: 250, scanOffset: 0 }, ctx);
  const output = (files.length === 0 ? 'No files found' : files.join('\n'))
    + (incomplete || more || skipped ? `\n[SOURCE_INCOMPLETE: ${incomplete ?? 'Narrow the pattern or path'}. ${skipped} skipped.]` : '');
  if (ctx.toolCallId) {
    ctx.recordToolResultProjection?.(ctx.toolCallId, { content: output, data: { kind: 'json', value: { files } } });
  }
  return output;
}
