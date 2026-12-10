import { isDeepStrictEqual } from 'node:util';
import { resolveToolTargetPath, type KodaXTrustedTextToolCall } from '@kodax-ai/coding';

export const TEXT_TARGET_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'multi_edit', 'insert_after_anchor']);
interface ApprovedTextCall {
  readonly call: KodaXTrustedTextToolCall;
  /** Unset for undo until its snapshot names the file. */
  target?: string;
  phase: 'snapshot' | 'commit';
}

/**
 * Per-Run receipts: one approved call can snapshot and commit exactly its target once.
 * The caller grants only calls its permission policy admitted; Plan admits
 * only its plan doc and system temp.
 */
export function createTrustedTextApprovals(executionCwd: string, issuesReceipts: () => boolean) {
  const approvals = new Map<string, ApprovedTextCall>();
  const normalize = (target: string) => {
    const resolved = resolveToolTargetPath(target, { executionCwd });
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return {
    grant(call: KodaXTrustedTextToolCall) {
      if (!issuesReceipts()) return;
      // Undo takes no path: it restores the last file this Run changed, which the
      // Run's own backups pick, not the model. Its snapshot fixes the target.
      if (call.name === 'undo') {
        approvals.set(call.id, { call: structuredClone(call), phase: 'snapshot' });
        return;
      }
      if (!TEXT_TARGET_TOOLS.has(call.name) || typeof call.input.path !== 'string') return;
      approvals.set(call.id, { call: structuredClone(call), target: normalize(call.input.path), phase: 'snapshot' });
    },
    authorize(call: KodaXTrustedTextToolCall | undefined, target: string, phase: 'snapshot' | 'commit'): boolean {
      if (!issuesReceipts()) { approvals.clear(); return false; }
      const approval = call === undefined ? undefined : approvals.get(call.id);
      if (!approval || approval.phase !== phase || !isDeepStrictEqual(call, approval.call)) return false;
      if ((approval.target ?? normalize(target)) !== normalize(target)) return false;
      if (phase === 'snapshot') { approval.phase = 'commit'; approval.target = normalize(target); }
      else approvals.delete(approval.call.id);
      return true;
    },
    revoke(id: string) { approvals.delete(id); },
    clear() { approvals.clear(); },
  };
}
