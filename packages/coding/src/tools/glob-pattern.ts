/**
 * Glob pattern boundary validation.
 *
 * Rejects absolute paths (POSIX, Windows drive, UNC, home-relative) and
 * parent-traversal (`..`) patterns that can escape above the target `cwd`.
 */

const MAX_BRACE_ALTERNATIVES = 256;
const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:/;

function findFirstCommaBrace(pattern: string): {
  readonly start: number;
  readonly end: number;
  readonly parts: string[];
} | null {
  for (let i = 0; i < pattern.length; i += 1) {
    if (pattern[i] === '\\') {
      i += 1;
      continue;
    }
    if (pattern[i] !== '{') continue;

    let depth = 1;
    const parts: string[] = [];
    let partStart = i + 1;
    for (let j = i + 1; j < pattern.length; j += 1) {
      if (pattern[j] === '\\') {
        j += 1;
        continue;
      }
      const ch = pattern[j];
      if (ch === '{') {
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          if (parts.length > 0) {
            parts.push(pattern.slice(partStart, j));
            return { start: i, end: j, parts };
          }
          break;
        }
      } else if (ch === ',' && depth === 1) {
        parts.push(pattern.slice(partStart, j));
        partStart = j + 1;
      }
    }
  }
  return null;
}

function expandCommaBraces(pattern: string): readonly string[] | null {
  let branches: string[] = [pattern];
  while (true) {
    const next: string[] = [];
    let expandedAny = false;
    for (const branch of branches) {
      const brace = findFirstCommaBrace(branch);
      if (!brace) {
        next.push(branch);
        continue;
      }
      expandedAny = true;
      const prefix = branch.slice(0, brace.start);
      const suffix = branch.slice(brace.end + 1);
      for (const part of brace.parts) {
        next.push(`${prefix}${part}${suffix}`);
        if (next.length > MAX_BRACE_ALTERNATIVES) {
          return null;
        }
      }
    }
    branches = next;
    if (!expandedAny) return branches;
  }
}

function validateSingleGlobBranch(branch: string, originalPattern: string): string | null {
  if (branch.startsWith('/') || branch.startsWith('\\') || WINDOWS_DRIVE_PREFIX.test(branch)) {
    return `[Tool Error] glob: Absolute path patterns are not allowed ("${originalPattern}"). Use a relative pattern within the target directory.`;
  }
  if (branch === '~' || branch.startsWith('~/') || branch.startsWith('~\\')) {
    return `[Tool Error] glob: Home-relative path patterns are not allowed ("${originalPattern}"). Use a relative pattern within the target directory.`;
  }

  // Evaluate both the raw segment list (treating `\` as separator for Windows-style
  // patterns) and the POSIX-unescaped segment list (catching `\.\./**`).
  const candidates = [branch, branch.replace(/\\([^/\\])/g, '$1')];
  for (const candidate of candidates) {
    const segments = candidate.split(/[/\\]+/);
    let minDepth = 0;
    for (const segment of segments) {
      if (segment === '' || segment === '.' || segment === '**') {
        continue;
      }
      if (segment === '..') {
        minDepth -= 1;
        if (minDepth < 0) {
          return `[Tool Error] glob: Pattern must not escape the target directory ("${originalPattern}").`;
        }
        continue;
      }
      minDepth += 1;
    }
  }

  return null;
}

/**
 * Validate a glob pattern before filesystem traversal.
 * Returns `null` if safe, or a `[Tool Error]` message if the pattern attempts
 * to escape the target base directory.
 */
export function validateGlobPattern(pattern: unknown): string | null {
  if (typeof pattern !== 'string' || !pattern.trim()) {
    return '[Tool Error] glob: Pattern must be a non-empty string.';
  }
  if (pattern.includes('\0')) {
    return '[Tool Error] glob: Pattern must not contain null bytes.';
  }

  const expanded = expandCommaBraces(pattern);
  if (expanded === null) {
    // Fail-closed when brace expansion exceeds the safe bound and any escape token appears.
    if (
      pattern.startsWith('/')
      || pattern.startsWith('\\')
      || pattern.startsWith('~')
      || WINDOWS_DRIVE_PREFIX.test(pattern)
      || /(?:^|[/\\{,])\.\.(?:$|[/\\},])/.test(pattern)
      || /[{,]\s*(?:[/\\~]|[A-Za-z]:)/.test(pattern)
    ) {
      return `[Tool Error] glob: Pattern must not escape the target directory ("${pattern}").`;
    }
    return null;
  }

  for (const branch of expanded) {
    const error = validateSingleGlobBranch(branch, pattern);
    if (error !== null) return error;
  }

  return null;
}
