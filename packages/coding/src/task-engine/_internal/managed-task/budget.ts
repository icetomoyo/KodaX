/**
 * FEATURE_079 — Task Engine Phase 1 Pure Extraction (Slice 6)
 *
 * Managed-task budget controller extracted from task-engine.ts. Zero-behavior-change
 * move. The single state shape `ManagedTaskBudgetController` is exported so
 * task-engine.ts can continue to declare parameters of that type.
 *
 * The controller is intentionally a plain mutable object (not a class): FEATURE_062
 * simplified the budget model to `totalBudget + spentBudget + harness state` and
 * 4 pure functions (`create`, `increment`, `extend`, `remaining`). Keeping the
 * shape as data rather than a class is consistent with the rest of the code base
 * and lets the controller be passed around as a record.
 */

import { asSingleSelection, attachRunnerRecoveryTranscript } from '@kodax-ai/agent';
import {
  GLOBAL_WORK_BUDGET_APPROVAL_THRESHOLD,
  GLOBAL_WORK_BUDGET_INCREMENT,
} from '../constants.js';
import type {
  KodaXBudgetDisclosureZone,
  KodaXEvents,
  KodaXManagedBudgetSnapshot,
  KodaXManagedTask,
  KodaXManagedTaskStatusEvent,
  KodaXManagedWorkBudget,
  KodaXMessage,
  KodaXTaskRole,
  KodaXTaskRoutingDecision,
} from '../../../types.js';

/**
 * FEATURE_062 simplified budget state. Four fields: the total cap, the amount
 * spent, the currently-active harness, and an optional upgrade ceiling. Plus a
 * last-approval stamp used by `needsMoreWorkBudget` to avoid
 * re-prompting when the controller state hasn't changed.
 */
export type ManagedTaskBudgetController = KodaXManagedWorkBudget;

// Reasoning single-tracking: the dead `createManagedBudgetController` +
// per-harness `MANAGED_TASK_BUDGET_BASE` table were removed. The runner
// constructs the controller inline with the single `MANAGED_WORK_BUDGET_CAP`
// constant (observer-bridge.ts); nothing called this factory in production.

// FEATURE_062: Simplified snapshot — zone derived from used/cap ratio, no per-role iter limits.
export function createBudgetSnapshot(
  controller: ManagedTaskBudgetController,
  harness: KodaXTaskRoutingDecision['harnessProfile'],
  round: number,
  role: KodaXTaskRole | undefined,
  workerId?: string,
): KodaXManagedBudgetSnapshot {
  const remaining = Math.max(0, controller.totalBudget - controller.spentBudget);
  const pct = controller.totalBudget > 0 ? controller.spentBudget / controller.totalBudget : 0;
  const zone: KodaXBudgetDisclosureZone = pct < 0.7 ? 'green' : pct < 0.85 ? 'yellow' : pct < 0.95 ? 'orange' : 'red';
  return {
    totalBudget: controller.totalBudget,
    reserveBudget: 0,
    reserveRemaining: 0,
    upgradeReserveBudget: 0,
    upgradeReserveRemaining: 0,
    plannedRounds: 1,
    currentRound: round,
    spentBudget: controller.spentBudget,
    remainingBudget: remaining,
    workerId,
    role,
    currentHarness: controller.currentHarness || harness,
    upgradeCeiling: controller.upgradeCeiling,
    zone,
    showExactRoundCounter: zone === 'orange' || zone === 'red',
    allowExtensionRequest: zone === 'orange' || zone === 'red',
    mustConverge: zone === 'red',
    softMaxIter: remaining,
    hardMaxIter: remaining,
  };
}

export function applyManagedBudgetRuntimeState(
  runtime: KodaXManagedTask['runtime'] | undefined,
  controller: ManagedTaskBudgetController,
  budgetApprovalRequired = false,
): NonNullable<KodaXManagedTask['runtime']> {
  return {
    ...(runtime ?? {}),
    currentHarness: controller.currentHarness,
    upgradeCeiling: controller.upgradeCeiling,
    globalWorkBudget: controller.totalBudget,
    budgetUsage: controller.spentBudget,
    budgetApprovalRequired,
  };
}

export function buildManagedStatusBudgetFields(
  controller: ManagedTaskBudgetController | undefined,
  budgetApprovalRequired = false,
): Pick<KodaXManagedTaskStatusEvent, 'globalWorkBudget' | 'budgetUsage' | 'budgetApprovalRequired'> {
  return {
    globalWorkBudget: controller?.totalBudget,
    budgetUsage: controller?.spentBudget,
    budgetApprovalRequired,
  };
}

export function incrementManagedBudgetUsage(
  controller: ManagedTaskBudgetController,
  amount = 1,
): void {
  controller.spentBudget = Math.max(0, controller.spentBudget + amount);
}

export function resolveRemainingManagedWorkBudget(controller: ManagedTaskBudgetController): number {
  return Math.max(1, controller.totalBudget - controller.spentBudget);
}

// FEATURE_062: Simplified — just add iterations to the cap.
export function extendManagedWorkBudget(
  controller: ManagedTaskBudgetController,
  additionalUnits = GLOBAL_WORK_BUDGET_INCREMENT,
): void {
  controller.totalBudget += additionalUnits;
}

/** True once the run has used 90% of its turn budget and has not asked at this total yet. */
export function needsMoreWorkBudget(controller: ManagedTaskBudgetController): boolean {
  const threshold = Math.ceil(controller.totalBudget * GLOBAL_WORK_BUDGET_APPROVAL_THRESHOLD);
  return controller.spentBudget >= threshold
    && controller.lastApprovalBudgetTotal !== controller.totalBudget;
}

/**
 * Asks the user for more model turns. A host without `askUser` extends
 * silently: nobody could answer, and a headless run must not stall.
 */
export async function requestMoreWorkBudget(
  events: KodaXEvents | undefined,
  controller: ManagedTaskBudgetController,
  originalTask: string,
): Promise<'approved' | 'denied'> {
  const increment = GLOBAL_WORK_BUDGET_INCREMENT;
  const promptedBudgetTotal = controller.totalBudget;
  controller.lastApprovalBudgetTotal = promptedBudgetTotal;
  const askUser = events?.askUser;
  if (!askUser) {
    extendManagedWorkBudget(controller, increment);
    return 'approved';
  }
  const used = `${controller.spentBudget}/${controller.totalBudget}`;
  const useChinese = /[\u4e00-\u9fff]/.test(originalTask);
  const choice = asSingleSelection(await askUser({
    question: useChinese
      ? `本次 AMA 运行已用 ${used} 轮（含子代理），是否再追加 ${increment} 轮？`
      : `This AMA run has used ${used} model turns, including subagents. Add ${increment} more turns?`,
    allowCustomInput: false,
    options: [
      {
        label: useChinese ? `继续 (+${increment} 轮)` : `Continue (+${increment} turns)`,
        value: 'continue',
        description: useChinese ? `追加 ${increment} 轮后继续运行。` : `Add ${increment} turns and keep going.`,
      },
      {
        label: useChinese ? '停止' : 'Stop',
        value: 'stop',
        description: useChinese ? '结束本次运行，保留当前结果。' : 'End this run and keep the current result.',
      },
    ],
    default: 'continue',
  }));
  if (choice !== 'continue') return 'denied';
  extendManagedWorkBudget(controller, increment);
  return 'approved';
}

/** Ends a managed Run when the user declines more turns; carries the transcript so far. */
export class WorkBudgetStop extends Error {
  readonly code = 'MANAGED_WORK_BUDGET_STOP';

  constructor(transcript: readonly KodaXMessage[]) {
    super('The user stopped the run at its work budget.');
    this.name = 'WorkBudgetStop';
    attachRunnerRecoveryTranscript(this, transcript[0]?.role === 'system' ? transcript.slice(1) : transcript);
  }
}

export function isWorkBudgetStop(error: unknown): error is WorkBudgetStop {
  return error instanceof WorkBudgetStop;
}

// FEATURE_062: Simplified budget hint based on used/cap ratio.
export function formatBudgetHint(snapshot: KodaXManagedBudgetSnapshot | undefined): string | undefined {
  if (!snapshot || snapshot.totalBudget <= 0) {
    return undefined;
  }
  const pct = snapshot.spentBudget / snapshot.totalBudget;
  if (pct >= 0.85) {
    return `[Budget] ${snapshot.remainingBudget} iterations remaining. Produce a complete result now.`;
  }
  if (pct >= 0.7) {
    return '[Budget] Begin converging. Reduce exploration, organize completion path.';
  }
  return undefined;
}
