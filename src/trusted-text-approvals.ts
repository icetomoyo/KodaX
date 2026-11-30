import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { KodaXTrustedTextToolCall } from '@kodax-ai/coding';

export const TEXT_TARGET_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'multi_edit', 'insert_after_anchor']);
interface ApprovedTextCall {
  readonly call: KodaXTrustedTextToolCall;
  readonly target: string;
  phase: 'snapshot' | 'commit';
}

/**
 * Per-Run receipts: one approved call can snapshot and commit exactly its target once.
 * `issuesReceipts` is true only in modes whose permission decision authorizes a
 * write outside the Runtime write roots (Auto and Edits); Plan never does.
 */
export function createTrustedTextApprovals(executionCwd: string, issuesReceipts: () => boolean) {
  const approvals = new Map<string, ApprovedTextCall>();
  const normalize = (target: string) => {
    const resolved = path.resolve(executionCwd, target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return {
    grant(call: KodaXTrustedTextToolCall) {
      if (!issuesReceipts() || !TEXT_TARGET_TOOLS.has(call.name) || typeof call.input.path !== 'string') return;
      approvals.set(call.id, { call: structuredClone(call), target: normalize(call.input.path), phase: 'snapshot' });
    },
    authorize(call: KodaXTrustedTextToolCall | undefined, target: string, phase: 'snapshot' | 'commit'): boolean {
      if (!issuesReceipts()) { approvals.clear(); return false; }
      const approval = call === undefined ? undefined : approvals.get(call.id);
      if (!approval || approval.phase !== phase || normalize(target) !== approval.target
        || !isDeepStrictEqual(call, approval.call)) return false;
      if (phase === 'snapshot') approval.phase = 'commit';
      else approvals.delete(approval.call.id);
      return true;
    },
    revoke(id: string) { approvals.delete(id); },
    clear() { approvals.clear(); },
  };
}
