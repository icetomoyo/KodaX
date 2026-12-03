import type { KodaXToolExecutionContext } from '../types.js';
import type { ToolResult } from './types.js';

/** A schedule of the Session, as the model and clients see it. */
export interface KodaXSessionScheduleInfo {
  readonly id: string;
  readonly prompt: string;
  /** Five-field cron in the Host's local time; absent for a one-time delay. */
  readonly cron?: string;
  /** Epoch milliseconds of the next firing. */
  readonly next: number;
}

/**
 * The Session's schedules, kept by the Host that runs it. `create` throws an
 * Error whose message says why when the request cannot be kept.
 */
export interface KodaXSessionSchedules {
  create(input: { readonly prompt: string; readonly cron?: string; readonly delaySeconds?: number }): KodaXSessionScheduleInfo;
  list(): readonly KodaXSessionScheduleInfo[];
  /** False when the Session has no schedule with that id. */
  delete(id: string): boolean;
}

const UNAVAILABLE = '[Tool Error] Schedules are unavailable here: no Host keeps this Session running to start a turn later.';

const when = (next: number): string => new Date(next).toString();

/** `schedule`: start a turn of this Session later, once or on a cron. */
export async function toolSchedule(input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<ToolResult> {
  if (ctx.schedules === undefined) return UNAVAILABLE;
  if (typeof input.prompt !== 'string') return '[Tool Error] prompt is required: what you will do when it fires.';
  if (input.cron !== undefined && typeof input.cron !== 'string') return '[Tool Error] cron must be a string.';
  if (input.delay_seconds !== undefined && typeof input.delay_seconds !== 'number') return '[Tool Error] delay_seconds must be a number.';
  let created: KodaXSessionScheduleInfo;
  try {
    created = ctx.schedules.create({ prompt: input.prompt,
      ...(input.cron === undefined ? {} : { cron: input.cron }),
      ...(input.delay_seconds === undefined ? {} : { delaySeconds: input.delay_seconds }) });
  } catch (error: unknown) {
    return `[Tool Error] ${error instanceof Error ? error.message : String(error)}`;
  }
  const repeat = created.cron === undefined ? 'It fires once.' : `It repeats on "${created.cron}".`;
  return `Scheduled ${created.id}, next at ${when(created.next)}. ${repeat} When it fires, a turn of this Session starts with its prompt. Delete it with schedules once it is no longer needed.`;
}

/** `schedules`: list this Session's schedules, or delete one. */
export async function toolSchedules(input: Record<string, unknown>, ctx: KodaXToolExecutionContext): Promise<ToolResult> {
  if (ctx.schedules === undefined) return UNAVAILABLE;
  if (input.delete !== undefined) {
    if (typeof input.delete !== 'string' || !ctx.schedules.delete(input.delete)) {
      return `[Tool Error] This Session has no schedule with the id ${JSON.stringify(input.delete)}. Call schedules without arguments to list them.`;
    }
    return `Deleted ${input.delete}.`;
  }
  const all = ctx.schedules.list();
  if (all.length === 0) return 'This Session has no schedules.';
  return all.map(schedule => [
    `${schedule.id}  ${schedule.cron === undefined ? 'once' : `cron "${schedule.cron}"`}  next at ${when(schedule.next)}`,
    `  prompt: ${schedule.prompt}`,
  ].join('\n')).join('\n');
}
