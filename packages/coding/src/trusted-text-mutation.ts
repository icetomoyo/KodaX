import path from 'node:path';

import { isPathInsideDirectory } from '@kodax-ai/agent';

import {
  agentHomeWriteRefusal,
  canonicalizeAgentHomePolicyPath,
  isAgentHomeHostLoadedTarget,
  namesAgentHomeHostLoadedTarget,
} from './permissions/agent-home-policy.js';
import type { KodaXTrustedTextFileSnapshot } from './types.js';

export type KodaXTrustedTextMutationErrorCode =
  | 'text_mutation_stale'
  | 'text_mutation_contended'
  | 'text_mutation_commit_uncertain'
  | 'text_mutation_unsafe_path'
  | 'text_mutation_policy_denied'
  | 'text_mutation_identity_changed'
  | 'text_mutation_unsupported_filesystem'
  | 'text_mutation_metadata_preservation_failed'
  | 'text_mutation_io_failed';

export interface KodaXTrustedTextCommitUncertainReceipt {
  readonly before: KodaXTrustedTextFileSnapshot;
  readonly after: KodaXTrustedTextFileSnapshot;
}

/** Stable structured failure surface for trusted main-process text tools. */
export class KodaXTrustedTextMutationError extends Error {
  readonly code: KodaXTrustedTextMutationErrorCode;
  readonly path: string;
  readonly expectedRevision?: string;
  readonly actualRevision?: string;
  readonly osCode?: number;
  readonly commitReceipt?: KodaXTrustedTextCommitUncertainReceipt;

  readonly denialSource?: 'builtin_fallback' | 'runtime_integrity';
  readonly matchedRule?: string;
  readonly remediation?: string;

  constructor(input: {
    readonly code: KodaXTrustedTextMutationErrorCode;
    readonly path: string;
    readonly message: string;
    readonly expectedRevision?: string;
    readonly actualRevision?: string;
    readonly osCode?: number;
    readonly commitReceipt?: KodaXTrustedTextCommitUncertainReceipt;
    readonly cause?: unknown;
    readonly denialSource?: 'builtin_fallback' | 'runtime_integrity';
    readonly matchedRule?: string;
    readonly remediation?: string;
  }) {
    super(input.message, input.cause === undefined ? undefined : { cause: input.cause });
    this.name = 'KodaXTrustedTextMutationError';
    this.code = input.code;
    this.path = input.path;
    this.expectedRevision = input.expectedRevision;
    this.actualRevision = input.actualRevision;
    this.osCode = input.osCode;
    this.commitReceipt = input.commitReceipt;
    this.denialSource = input.denialSource;
    this.matchedRule = input.matchedRule;
    this.remediation = input.remediation;
  }
}

const foldPathCase = (value: string): string => (
  process.platform === 'win32' ? value.toLowerCase() : value
);

/**
 * The lexical and resolved spellings of one location. Directory aliases
 * (junctions, symlinked ancestors, macOS `/var`, Windows short names) give a
 * location several spellings. Undefined when an existing ancestor cannot be resolved.
 */
function pathSpellings(candidate: string): string[] | undefined {
  const lexical = path.resolve(candidate);
  const resolved = canonicalizeAgentHomePolicyPath(lexical);
  return resolved === undefined ? undefined : [...new Set([lexical, resolved].map(foldPathCase))];
}

/** True when both paths name the same location, including through directory aliases. */
export function isSameFilesystemPath(left: string, right: string): boolean {
  const leftSpellings = pathSpellings(left) ?? [foldPathCase(path.resolve(left))];
  const rightSpellings = pathSpellings(right) ?? [foldPathCase(path.resolve(right))];
  return leftSpellings.some((spelling) => rightSpellings.includes(spelling));
}

/** A protected path that cannot be resolved protects everything, so an alias cannot slip past it. */
export function targetsProtectedPath(target: string, protectedPath: string): boolean {
  return pathSpellings(protectedPath) === undefined || isSameFilesystemPath(target, protectedPath);
}

/**
 * Why a text mutation target is refused by the Session's `readOnlyRoots`, or
 * undefined when it falls outside all configured read-only roots. Checks both
 * lexical and canonical spellings of target and roots, failing closed if a
 * configured root or target cannot be resolved while read-only roots are active.
 */
export function sessionReadOnlyRootRefusal(
  filePath: string,
  executionCwd = process.cwd(),
  readOnlyRoots: readonly string[] = [],
): string | undefined {
  if (readOnlyRoots.length === 0) return undefined;
  const lexicalTarget = path.resolve(executionCwd, filePath);
  const resolvedTarget = canonicalizeAgentHomePolicyPath(filePath, executionCwd);
  if (resolvedTarget === undefined) {
    return `Target path cannot be resolved while Session read-only roots are active, so writes are refused: ${filePath}`;
  }
  const targetSpellings = [...new Set([lexicalTarget, resolvedTarget])];
  for (const root of readOnlyRoots) {
    if (!root.trim() || !path.isAbsolute(root)) {
      return `A directory mounted read-only for this Session is invalid (${root}), so writes are refused: ${filePath}`;
    }
    const rootSpellings = pathSpellings(root);
    if (rootSpellings === undefined) {
      return `A directory mounted read-only for this Session cannot be resolved (${root}), so writes are refused: ${filePath}`;
    }
    if (targetSpellings.some((target) => rootSpellings.some((rootSpelling) => isPathInsideDirectory(target, rootSpelling)))) {
      return `Directory is mounted read-only for this Session (${root}); writes are refused: ${filePath}`;
    }
  }
  return undefined;
}

/**
 * Shared lexical/canonical policy for trusted main-process text mutations.
 * `approvedRequest` is the path the user approved for this one call. It admits
 * Host-loaded code and protected control files only when that spelling itself
 * names them, so an approval cannot travel through a link. Session `readOnlyRoots`
 * are enforced unconditionally and cannot be bypassed by `fullAccess` or `approvedRequest`.
 */
export function assertTrustedTextMutationPolicy(
  filePath: string,
  executionCwd = process.cwd(),
  protectedPaths: readonly string[] = [],
  fullAccess = false,
  approvedRequest?: string,
  readOnlyRoots: readonly string[] = [],
): void {
  const windowsPath = filePath.replaceAll('/', '\\');
  if (
    filePath.includes('\0')
    || windowsPath.startsWith('\\\\')
    || /^\\(?:\?\?|device|global\?\?|\?\?|\.)\\/i.test(windowsPath)
    || (process.platform === 'win32' && /^[A-Za-z]:[^\\]/.test(windowsPath))
    || (process.platform === 'win32' && /^[A-Za-z]:\\/.test(windowsPath)
      && windowsPath.slice(2).includes(':'))
  ) {
    throw new KodaXTrustedTextMutationError({
      code: 'text_mutation_unsafe_path',
      path: filePath,
      message: `Trusted text mutation denied a UNC, device, drive-relative, or ADS path: ${filePath}`,
    });
  }
  // After the UNC/device check: classification touches the filesystem.
  const refusal = agentHomeWriteRefusal(filePath, executionCwd);
  if (refusal !== undefined) {
    throw new KodaXTrustedTextMutationError({
      code: 'text_mutation_policy_denied',
      path: filePath,
      message: refusal,
      denialSource: 'runtime_integrity',
      matchedRule: 'protected_agent_home_state',
      remediation: 'No approval applies to this path, and Shell or a link to it is refused too.',
    });
  }
  const readOnlyRefusal = sessionReadOnlyRootRefusal(filePath, executionCwd, readOnlyRoots);
  if (readOnlyRefusal !== undefined) {
    throw new KodaXTrustedTextMutationError({
      code: 'text_mutation_policy_denied',
      path: filePath,
      message: readOnlyRefusal,
      denialSource: 'runtime_integrity',
      matchedRule: 'session_read_only_root',
      remediation: 'This directory is mounted read-only for this Session. Read operations remain allowed; remove the directory from session readOnlyRoots if writes should be permitted.',
    });
  }
  const approvedHostLoaded = approvedRequest !== undefined
    && namesAgentHomeHostLoadedTarget(approvedRequest, executionCwd);
  // Full Access writes Host-loaded code directly; other modes need the user's approval.
  if (!fullAccess && !approvedHostLoaded && isAgentHomeHostLoadedTarget(filePath, executionCwd)) {
    throw new KodaXTrustedTextMutationError({
      code: 'text_mutation_policy_denied',
      path: filePath,
      message: `Trusted text mutation targets KodaX extensions or integrations the Host loads as trusted: ${filePath}`,
      denialSource: 'runtime_integrity',
      matchedRule: 'protected_agent_home_state',
      remediation: 'The Host runs this code as trusted, so a write needs the user\'s approval of this exact path. Request it with the file tool directly; Shell or a link to it is refused.',
    });
  }
  const components = path.resolve(filePath).split(/[\\/]+/);
  const protectedControl = !fullAccess && protectedPaths.some((candidate) => targetsProtectedPath(filePath, candidate)
    && (approvedRequest === undefined
      || foldPathCase(path.resolve(executionCwd, approvedRequest)) !== foldPathCase(path.resolve(candidate))));
  if (
    (!fullAccess && components.some((component) => component.toLowerCase() === '.git'))
    || protectedControl
  ) {
    throw new KodaXTrustedTextMutationError({
      code: 'text_mutation_policy_denied',
      path: filePath,
      message: protectedControl ? `Trusted text mutation targets protected KodaX state: ${filePath}`
        : `Current permission mode protects Git metadata: ${filePath}`,
      denialSource: protectedControl ? 'runtime_integrity' : 'builtin_fallback',
      matchedRule: protectedControl ? 'protected_control_path' : 'protected_git_metadata',
      remediation: protectedControl ? 'This file decides which commands run without approval, so a write needs the user\'s approval of this exact path. Shell or a link to it is refused.'
        : 'Ask the user to grant Full Access for the intended Git metadata edit; do not rewrite the command to evade this decision.',
    });
  }
}
