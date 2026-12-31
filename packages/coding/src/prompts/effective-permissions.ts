import { staticText } from './static-text.js';
import { FS_WRITE_OR_SHELL_TOOL_NAME_SET } from './tool-capabilities.js';
import type { ToolSideEffect } from '../tools/side-effect.js';
import type { KodaXContextOptions, KodaXShellPermissionMode } from '../types.js';

export interface PermissionContextToolSummary {
  readonly name: string;
  readonly sideEffect?: ToolSideEffect;
}

export function summarizePermissionContextTools(
  tools: readonly { readonly name: string }[],
  resolveSideEffect: (name: string) => ToolSideEffect | undefined,
): readonly PermissionContextToolSummary[] {
  return tools.map((tool) => {
    const sideEffect = resolveSideEffect(tool.name);
    return sideEffect === undefined ? { name: tool.name } : { name: tool.name, sideEffect };
  });
}

// ADR-092: Full Access asks only before deleting an important folder.
const FULL_ACCESS_GUIDANCE = 'Ordinary local text targets may be outside the workspace. '
  + 'Shell runs on the host without a sandbox. '
  + 'Routine commands run without a prompt. '
  + 'Deleting the project, the home directory or a top-level folder of a drive or of the home directory, or everything inside one of them, first waits for the user to approve it. '
  + 'Run such a command when the task calls for it, because the host asks the user for you. '
  + 'When the user declines such a command, that is their decision about the operation, so do not reach the same result another way.';

const MODE_GUIDANCE: Record<KodaXShellPermissionMode, string> = {
  plan: 'Read-only planning. Do not perform ordinary file mutations.',
  'accept-edits': 'Text edits use host write roots. External operations require explicit host authorization.',
  auto: 'Auto[LLM] reviews operations requiring host authorization. An allow applies only to that exact operation and target; it is not a directory-wide grant.',
  'full-access': FULL_ACCESS_GUIDANCE,
};

const COMPACT_MODE_GUIDANCE: Record<KodaXShellPermissionMode, string> = {
  plan: 'Read-only planning. Do not perform mutating operations.',
  'accept-edits': 'Operations with side effects require explicit host authorization.',
  auto: 'Auto[LLM] reviews operations requiring host authorization. An allow applies only to that exact operation and target.',
  'full-access': 'Routine operations run without a prompt unless host policy or explicit rules require approval.',
};

const FULL_AUTHORITY_FOOTER_PREFIX =
  'This live host context is authoritative for this request. config.json contains defaults, not the current Session mode. '
  + 'The host may change the mode during a Run; use the fresh context on each request. ';

const COMPACT_AUTHORITY_FOOTER_PREFIX =
  'This live host context is authoritative for this request. '
  + 'The host may change the mode during a Run; use the fresh context on each request. ';

const AUTHORITY_FOOTER_SUFFIX =
  'This description does not itself authorize an operation; respect tool refusals.';

const FULL_AUTHORITY_POLICY =
  'Explicit forbids, protected Runtime/control files, and native file transaction integrity checks still apply. ';

const COMPACT_AUTHORITY_POLICY =
  'Explicit forbids and host policy checks still apply. ';

/** Request-only live authority: never persist a stale mode into conversation history. */
export function withEffectivePermissionContext(
  system: string,
  context: KodaXContextOptions | undefined,
  tools?: readonly PermissionContextToolSummary[],
): string {
  const mode = context?.resolveShellPermissionMode?.();
  const readOnly = context?.permissionIntent?.readOnly === true;
  if (mode === undefined && !readOnly) return system;

  const useFull = tools === undefined
    || tools.some((tool) => FS_WRITE_OR_SHELL_TOOL_NAME_SET.has(tool.name));

  // Missing sideEffect is treated conservatively as non-readonly (fail-closed).
  if (!useFull && !readOnly && !tools.some((tool) => tool.sideEffect !== 'readonly')) {
    return system;
  }

  const modeLine = mode === undefined ? '' : `Current permission mode: ${mode}\n`;
  const scope = readOnly
    ? staticText("permissions.read-only-scope")
    : (useFull ? MODE_GUIDANCE : COMPACT_MODE_GUIDANCE)[mode!];
  const footer = `${useFull ? FULL_AUTHORITY_FOOTER_PREFIX : COMPACT_AUTHORITY_FOOTER_PREFIX}${useFull ? FULL_AUTHORITY_POLICY : COMPACT_AUTHORITY_POLICY}${AUTHORITY_FOOTER_SUFFIX}`;
  return `${system}\n\n## Effective permissions (host authority)\n${modeLine}${scope}\n${footer}`;
}
