import path from 'node:path';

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
 * Shared lexical/canonical policy for trusted main-process text mutations.
 * `approvedRequest` is the path the user approved for this one call. It admits
 * Host-loaded code and protected control files only when that spelling itself
 * names them, so an approval cannot travel through a link.
 */
export function assertTrustedTextMutationPolicy(
  filePath: string,
  executionCwd = process.cwd(),
  protectedPaths: readonly string[] = [],
  fullAccess = false,
  approvedRequest?: string,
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
