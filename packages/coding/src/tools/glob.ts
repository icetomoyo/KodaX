/**
 * KodaX Glob Tool
 *
 * 文件搜索工具
 */

import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionPathOrCwd } from '../runtime-paths.js';
import { validateGlobPattern } from './glob-pattern.js';
import { globGuardedFiles } from './guarded-glob.js';

export async function toolGlob(input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<string> {
  const patternError = validateGlobPattern(input.pattern);
  if (patternError !== null) return patternError;
  const pattern = input.pattern as string;
  const cwd = resolveExecutionPathOrCwd(input.path as string | undefined, ctx);
  const { files } = await globGuardedFiles({
    pattern,
    cwd,
    ignore: ['**/node_modules/**', '**/dist/**', '**/.*'],
    ctx,
    admitFiles: true,
  });
  if (files.length === 0) return 'No files found';
  return files.join('\n');
}
