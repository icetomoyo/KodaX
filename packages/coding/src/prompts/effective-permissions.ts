import { staticText } from './static-text.js';
import type { KodaXContextOptions, KodaXShellPermissionMode } from '../types.js';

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

/** Request-only live authority: never persist a stale mode into conversation history. */
export function withEffectivePermissionContext(system: string, context: KodaXContextOptions | undefined): string {
  const mode = context?.resolveShellPermissionMode?.();
  const readOnly = context?.permissionIntent?.readOnly === true;
  if (mode === undefined && !readOnly) return system;
  const scope = readOnly
    ? staticText("permissions.read-only-scope")
    : MODE_GUIDANCE[mode!];
  return `${system}\n\n## Effective permissions (host authority)\n${mode === undefined ? '' : `Current permission mode: ${mode}\n`}${scope}\n`
    + 'This live host context is authoritative for this request. config.json contains defaults, not the current Session mode. '
    + 'The host may change the mode during a Run; use the fresh context on each request. '
    + 'Explicit forbids, protected Runtime/control files, and native file transaction integrity checks still apply. '
    + 'This description does not itself authorize an operation; respect tool refusals.';
}
