/**
 * FEATURE_192 v0.7.44 — goal-entry helpers for session lineage.
 *
 * Goals live in `lineage.entries` as `KodaXSessionGoalEntry` records
 * (non-navigable, like labels). Each lifecycle event appends a new
 * goal entry whose `parentId` references the message entry the goal
 * was attached AT — so a fork/rewind that abandons that message
 * also abandons the goal entry attached to it.
 *
 * **Active-branch resolution**: a goal entry counts as "on the active
 * branch" iff its `parentId` is the id of some entry on the active
 * lineage path, or it was given before the Session had a conversation
 * (`atSessionStart`), which puts it on every branch. Latest-on-branch
 * wins (largest timestamp).
 *
 * This module is intentionally tiny — it does NOT define goal
 * lifecycle policy (creation rules, completion gates, accounting).
 * Those live in `packages/coding/src/goal/` where the runtime
 * middleware composes them. The agent-layer concern is just "given a
 * lineage, what is the current goal?".
 */

import { randomUUID } from 'node:crypto';
import type {
  KodaXGoalEventType,
  KodaXGoalState,
  KodaXSessionEntry,
  KodaXSessionGoalEntry,
  KodaXSessionLineage,
} from '../types.js';
import { findLatestGoalOnPath, getSessionLineagePath } from './kodax-session-lineage.js';

/**
 * Walk the active branch (root → activeEntryId), collect every goal
 * entry on it, and return the latest one (largest timestamp string).
 * Returns `null` when no goal entry is on the active branch.
 *
 * "Cleared" goals are still returned — callers check `entry.event`
 * / `entry.goal === null` to detect the cleared state. This lets the
 * UI distinguish "never set a goal" (returns null) from "user
 * explicitly cleared the goal" (returns a cleared entry).
 */
export function readLatestGoalFromBranch(
  lineage: KodaXSessionLineage,
): KodaXSessionGoalEntry | null {
  return findLatestGoalOnPath(lineage, getSessionLineagePath(lineage));
}

/**
 * Convenience accessor: return just the goal STATE (or null) without
 * the wrapping entry. Callers that don't care which event produced
 * the state use this.
 */
export function readLatestGoalState(
  lineage: KodaXSessionLineage,
): KodaXGoalState | null {
  const entry = readLatestGoalFromBranch(lineage);
  return entry?.goal ?? null;
}

const GOAL_ENTRY_ID_LENGTH = 12;

function makeGoalEntryId(): string {
  return randomUUID().replace(/-/g, '').slice(0, GOAL_ENTRY_ID_LENGTH);
}

/**
 * Append a new goal entry to `lineage.entries`, attaching it to the
 * current activeEntryId, or to the start of the Session when it has no
 * conversation yet. Returns a fresh `KodaXSessionLineage` —
 * caller is responsible for persisting the updated lineage.
 *
 * `goal` may be `null` only when `event === 'cleared'`; the validator
 * enforces this invariant so callers can't accidentally append a
 * non-cleared entry without a state snapshot.
 */
export function appendGoalEntry(
  lineage: KodaXSessionLineage,
  goal: KodaXGoalState | null,
  event: KodaXGoalEventType,
  options: { timestamp?: string; id?: string } = {},
): KodaXSessionLineage {
  if (goal === null && event !== 'cleared') {
    throw new Error(
      `appendGoalEntry: goal=null is only valid when event='cleared', got event='${event}'`,
    );
  }
  if (goal !== null && event === 'cleared') {
    throw new Error(
      `appendGoalEntry: event='cleared' requires goal=null, got goal with id='${goal.id}'`,
    );
  }
  const entryId = options.id ?? makeGoalEntryId();
  const entry: KodaXSessionGoalEntry = {
    type: 'goal',
    id: entryId,
    parentId: lineage.activeEntryId,
    timestamp: options.timestamp ?? new Date().toISOString(),
    logicalId: entryId,
    goal,
    event,
    ...(lineage.activeEntryId === null ? { atSessionStart: true as const } : {}),
  };
  return {
    ...lineage,
    entries: [...lineage.entries, entry],
  };
}

/**
 * Visible for tests / debugging: predicate matching goal entries.
 */
export function isGoalEntry(
  entry: KodaXSessionEntry,
): entry is KodaXSessionGoalEntry {
  return entry.type === 'goal';
}
