import { randomUUID } from 'node:crypto';
import type { RuntimeRequester } from './requester-identity.js';
import { arrayOf, isNumber, isRequester, isString, optional, shape } from './stored-json.js';

/**
 * Session schedules (FEATURE_323). A schedule starts a turn of its Session
 * when it comes due: on a five-field cron, or once after a delay. They fire
 * only while a Host runs; a Host that starts after one was due fires it once.
 */

/** Schedules one Session keeps; creating more is refused. */
export const MAX_SCHEDULES = 20;
/** The shortest delay, so a self-paced loop cannot spin through turns. */
export const MIN_SCHEDULE_DELAY_SECONDS = 60;
/** Longest prompt a schedule keeps: it is read again at every firing. */
export const MAX_SCHEDULE_PROMPT_CHARS = 10_000;
/**
 * Longest single wait. A Node timer counts only time the machine is awake, so
 * after sleep or a wall-clock jump it would fire late; each wake compares the
 * wall clock again, so a due schedule fires at most this long after it passes.
 */
const MAX_ARM_MS = 60_000;

export interface SessionSchedule {
  readonly id: string;
  /** What the model reads when it fires. */
  readonly prompt: string;
  /** Five-field cron in the Host's local time; absent for a one-time delay. */
  readonly cron?: string;
  /** Epoch milliseconds of the next firing. */
  readonly next: number;
  readonly createdAt: number;
  /** Who created it; the turn it starts acts for them. */
  readonly requester?: RuntimeRequester;
}

const isSchedules = arrayOf(shape({
  id: value => isString(value) && value !== '', prompt: isString, cron: optional(isString), next: isNumber, createdAt: isNumber,
  requester: optional(isRequester),
}));

/** Persisted schedules this Host can read, or undefined. */
export function parseSessionSchedules(value: unknown): readonly SessionSchedule[] | undefined {
  return isSchedules(value) ? value as readonly SessionSchedule[] : undefined;
}

interface Cron {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dayOfMonth: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly weekday: ReadonlySet<number>;
  /** Standard cron: when both day fields are restricted, a day matching either one fires. */
  readonly eitherDay: boolean;
}

const FIELD_RANGES = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

function parseCronField(text: string, min: number, max: number): Set<number> | undefined {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return undefined;
    const step = match[4] === undefined ? 1 : Number(match[4]);
    const start = match[1] ? min : Number(match[2]);
    const end = match[1] ? max : match[3] !== undefined ? Number(match[3]) : match[4] !== undefined ? max : start;
    if (step < 1 || start < min || end > max || start > end) return undefined;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/** A five-field cron (`minute hour day-of-month month day-of-week`), or undefined when it is not one. */
export function parseCron(expression: string): Cron | undefined {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const fields = parts.map((part, index) => parseCronField(part, FIELD_RANGES[index]![0], FIELD_RANGES[index]![1]));
  if (fields.some(field => field === undefined)) return undefined;
  const [minute, hour, dayOfMonth, month, weekday] = fields as Set<number>[];
  if (weekday!.has(7)) weekday!.add(0);
  return { minute: minute!, hour: hour!, dayOfMonth: dayOfMonth!, month: month!, weekday: weekday!,
    eitherDay: parts[2] !== '*' && parts[4] !== '*' };
}

const dayMatches = (cron: Cron, time: Date): boolean => {
  const day = cron.dayOfMonth.has(time.getDate());
  const weekday = cron.weekday.has(time.getDay());
  return cron.eitherDay ? day || weekday : day && weekday;
};

/** The first minute after `after` the cron matches, within five years; undefined when it never does. */
export function nextCronTime(cron: Cron, after: number): number | undefined {
  const time = new Date(after);
  time.setSeconds(0, 0);
  time.setMinutes(time.getMinutes() + 1);
  const limit = after + 5 * 366 * 86_400_000;
  while (time.getTime() <= limit) {
    if (!cron.month.has(time.getMonth() + 1) || !dayMatches(cron, time)) {
      time.setDate(time.getDate() + 1);
      time.setHours(0, 0, 0, 0);
    } else if (!cron.hour.has(time.getHours())) {
      time.setHours(time.getHours() + 1, 0, 0, 0);
    } else if (!cron.minute.has(time.getMinutes())) {
      time.setMinutes(time.getMinutes() + 1, 0, 0);
    } else {
      return time.getTime();
    }
  }
  return undefined;
}

/** A request the model or a client cannot have: the message says why, and a Host answers it as `invalid_params`. */
export class ScheduleRequestError extends Error {
  readonly code = 'invalid_params';
  readonly data = { reason: 'schedule_invalid' };
}

export interface SessionScheduleRequest {
  readonly prompt: string;
  readonly cron?: string;
  readonly delaySeconds?: number;
  readonly requester?: RuntimeRequester;
}

/**
 * The schedules of every Session on this Host, with one timer set for the
 * soonest. A schedule that comes due is handed to `fire`; a cron schedule
 * then moves to its next time after now, so a Host that was down fires a
 * missed one once.
 */
export class SessionSchedules {
  private readonly bySession = new Map<string, readonly SessionSchedule[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private closed = false;

  constructor(private readonly events: {
    readonly persist: (sessionId: string, schedules: readonly SessionSchedule[]) => void;
    readonly fire: (sessionId: string, schedule: SessionSchedule) => void;
  }) {}

  restore(sessionId: string, schedules: readonly SessionSchedule[]): void {
    if (schedules.length > 0) this.bySession.set(sessionId, schedules);
  }

  create(sessionId: string, request: SessionScheduleRequest): SessionSchedule {
    const prompt = request.prompt.trim();
    if (prompt === '') throw new ScheduleRequestError('A schedule needs a prompt: what to do when it fires.');
    if (prompt.length > MAX_SCHEDULE_PROMPT_CHARS) {
      throw new ScheduleRequestError(`A schedule prompt is at most ${MAX_SCHEDULE_PROMPT_CHARS} characters.`);
    }
    if ((request.cron === undefined) === (request.delaySeconds === undefined)) {
      throw new ScheduleRequestError('Give either cron or delay_seconds.');
    }
    const existing = this.list(sessionId);
    if (existing.length >= MAX_SCHEDULES) {
      throw new ScheduleRequestError(`This Session already has ${MAX_SCHEDULES} schedules. Delete one first.`);
    }
    const now = Date.now();
    const next = request.cron === undefined ? now + this.delayMs(request.delaySeconds!) : this.firstCronTime(request.cron, now);
    const schedule: SessionSchedule = {
      id: `sch_${randomUUID().replace(/-/g, '').slice(0, 12)}`, prompt, next, createdAt: now,
      ...(request.cron === undefined ? {} : { cron: request.cron.trim() }),
      ...(request.requester === undefined ? {} : { requester: request.requester }),
    };
    this.write(sessionId, [...existing, schedule]);
    return schedule;
  }

  list(sessionId: string): readonly SessionSchedule[] {
    return this.bySession.get(sessionId) ?? [];
  }

  /** False when the Session has no schedule with that id. */
  delete(sessionId: string, id: string): boolean {
    const existing = this.list(sessionId);
    if (!existing.some(schedule => schedule.id === id)) return false;
    this.write(sessionId, existing.filter(schedule => schedule.id !== id));
    return true;
  }

  /** The Session was deleted. */
  release(sessionId: string): void {
    if (!this.bySession.has(sessionId)) return;
    this.write(sessionId, []);
  }

  /** Fires what is due now and sets the timer for the rest. */
  start(): void {
    this.closed = false;
    this.fireDue();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private delayMs(seconds: number): number {
    if (!Number.isFinite(seconds) || seconds < MIN_SCHEDULE_DELAY_SECONDS) {
      throw new ScheduleRequestError(`delay_seconds must be at least ${MIN_SCHEDULE_DELAY_SECONDS}.`);
    }
    return Math.round(seconds * 1000);
  }

  private firstCronTime(expression: string, now: number): number {
    const cron = parseCron(expression);
    if (cron === undefined) {
      throw new ScheduleRequestError(`${JSON.stringify(expression)} is not a five-field cron (minute hour day-of-month month day-of-week).`);
    }
    const next = nextCronTime(cron, now);
    if (next === undefined) throw new ScheduleRequestError(`${JSON.stringify(expression)} never fires.`);
    return next;
  }

  private fireDue(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const [sessionId, schedules] of [...this.bySession]) {
      if (!schedules.some(schedule => schedule.next <= now)) continue;
      const kept: SessionSchedule[] = [];
      for (const schedule of schedules) {
        if (schedule.next > now) { kept.push(schedule); continue; }
        this.events.fire(sessionId, schedule);
        const cron = schedule.cron === undefined ? undefined : parseCron(schedule.cron);
        const next = cron === undefined ? undefined : nextCronTime(cron, now);
        if (next !== undefined) kept.push({ ...schedule, next });
      }
      this.write(sessionId, kept);
    }
    this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed) return;
    const soonest = Math.min(...[...this.bySession.values()].flat().map(schedule => schedule.next));
    if (!Number.isFinite(soonest)) return;
    this.timer = setTimeout(() => this.fireDue(), Math.min(MAX_ARM_MS, Math.max(0, soonest - Date.now())));
    this.timer.unref?.();
  }

  private write(sessionId: string, schedules: readonly SessionSchedule[]): void {
    if (schedules.length === 0) this.bySession.delete(sessionId);
    else this.bySession.set(sessionId, schedules);
    this.events.persist(sessionId, schedules);
    this.arm();
  }
}

/** What the model reads when a schedule fires. */
export function scheduleFiredText(schedule: SessionSchedule): string {
  const kind = schedule.cron === undefined ? '' : ` cron="${schedule.cron}"`;
  return [
    `<schedule-fired id="${schedule.id}"${kind} due="${new Date(schedule.next).toISOString()}">`,
    schedule.prompt,
    '</schedule-fired>',
  ].join('\n');
}
