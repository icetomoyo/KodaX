import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SCHEDULES, MIN_SCHEDULE_DELAY_SECONDS, ScheduleRequestError, SessionSchedules, nextCronTime, parseCron,
  parseSessionSchedules, scheduleFiredText, type SessionSchedule,
} from './session-schedules.js';

const local = (year: number, month: number, day: number, hour = 0, minute = 0) =>
  new Date(year, month - 1, day, hour, minute).getTime();

describe('cron', () => {
  const next = (expression: string, after: number) => nextCronTime(parseCron(expression)!, after);

  it('fires at the next matching minute in local time', () => {
    expect(next('0 9 * * *', local(2026, 12, 3, 8, 30))).toBe(local(2026, 12, 3, 9, 0));
    expect(next('0 9 * * *', local(2026, 12, 3, 9, 0))).toBe(local(2026, 12, 4, 9, 0));
    expect(next('*/15 * * * *', local(2026, 12, 3, 10, 7))).toBe(local(2026, 12, 3, 10, 15));
    expect(next('30 8-10/2 1,15 * *', local(2026, 12, 3))).toBe(local(2026, 12, 15, 8, 30));
  });

  it('treats 7 as Sunday and, with both day fields set, fires on a day matching either', () => {
    // 2026-12-06 is a Sunday.
    expect(next('0 0 * * 7', local(2026, 12, 3))).toBe(local(2026, 12, 6));
    expect(next('0 0 25 * 0', local(2026, 12, 3))).toBe(local(2026, 12, 6));
  });

  it('refuses what is not five standard fields, and reports a cron that never fires', () => {
    for (const bad of ['* * * *', '60 * * * *', '* * 0 * *', '5-1 * * * *', '*/0 * * * *', '@daily', 'a b c d e']) {
      expect(parseCron(bad), bad).toBeUndefined();
    }
    expect(next('0 0 31 2 *', local(2026, 12, 3))).toBeUndefined();
  });
});

describe('SessionSchedules', () => {
  let saved: Map<string, readonly SessionSchedule[]>;
  let fired: Array<{ sessionId: string; schedule: SessionSchedule }>;
  let schedules: SessionSchedules;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(local(2026, 12, 3, 8, 0));
    saved = new Map();
    fired = [];
    schedules = new SessionSchedules({
      persist: (sessionId, list) => saved.set(sessionId, list),
      fire: (sessionId, schedule) => fired.push({ sessionId, schedule }),
    });
    schedules.start();
  });

  afterEach(() => {
    schedules.close();
    vi.useRealTimers();
  });

  it('fires a one-time delay once, then forgets it', () => {
    const created = schedules.create('s1', { prompt: 'check the deploy', delaySeconds: 120, requester: { subject: 'owner' } });
    expect(created.id).toMatch(/^sch_/);
    expect(saved.get('s1')).toEqual([created]);
    vi.advanceTimersByTime(119_000);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect(fired).toEqual([{ sessionId: 's1', schedule: created }]);
    expect(schedules.list('s1')).toEqual([]);
    expect(saved.get('s1')).toEqual([]);
  });

  it('fires a cron schedule at each time it matches', () => {
    const created = schedules.create('s1', { prompt: 'check CI', cron: '0 9 * * *' });
    vi.advanceTimersByTime(60 * 60_000);
    vi.advanceTimersByTime(24 * 60 * 60_000);
    expect(fired.map(value => value.schedule.next)).toEqual([local(2026, 12, 3, 9), local(2026, 12, 4, 9)]);
    expect(schedules.list('s1')).toEqual([{ ...created, next: local(2026, 12, 5, 9) }]);
  });

  it('fires a schedule missed while no Host ran once when a Host starts', () => {
    const missed: SessionSchedule = { id: 'sch_missed', prompt: 'check CI', cron: '0 9 * * *', next: local(2026, 12, 1, 9), createdAt: 0 };
    schedules.close();
    schedules = new SessionSchedules({
      persist: (sessionId, list) => saved.set(sessionId, list),
      fire: (sessionId, schedule) => fired.push({ sessionId, schedule }),
    });
    schedules.restore('s1', [missed]);
    schedules.start();
    expect(fired).toEqual([{ sessionId: 's1', schedule: missed }]);
    expect(schedules.list('s1')).toEqual([{ ...missed, next: local(2026, 12, 3, 9) }]);
  });

  it('fires once within a minute when the wall clock passes a schedule the timer has not reached', () => {
    // A machine asleep keeps the wall clock moving while a Node timer stands still.
    const created = schedules.create('s1', { prompt: 'check CI', cron: '0 9 * * *' });
    vi.setSystemTime(local(2026, 12, 3, 14, 30));
    vi.advanceTimersByTime(60_000);
    expect(fired).toEqual([{ sessionId: 's1', schedule: created }]);
    expect(schedules.list('s1')).toEqual([{ ...created, next: local(2026, 12, 4, 9) }]);
    vi.advanceTimersByTime(60_000);
    expect(fired).toHaveLength(1);
  });

  it('refuses a request it cannot keep and says why', () => {
    const refused = (request: Parameters<SessionSchedules['create']>[1]) => {
      try { schedules.create('s1', request); } catch (error) {
        expect(error).toBeInstanceOf(ScheduleRequestError);
        return (error as Error).message;
      }
      return 'accepted';
    };
    expect(refused({ prompt: ' ', delaySeconds: 120 })).toMatch(/needs a prompt/);
    expect(refused({ prompt: 'x' })).toMatch(/either cron or delay_seconds/);
    expect(refused({ prompt: 'x', cron: '0 9 * * *', delaySeconds: 120 })).toMatch(/either cron or delay_seconds/);
    expect(refused({ prompt: 'x', delaySeconds: MIN_SCHEDULE_DELAY_SECONDS - 1 })).toMatch(/at least/);
    expect(refused({ prompt: 'x', cron: 'every day' })).toMatch(/not a five-field cron/);
    expect(refused({ prompt: 'x', cron: '0 0 31 2 *' })).toMatch(/never fires/);
    for (let index = 0; index < MAX_SCHEDULES; index += 1) schedules.create('s1', { prompt: 'x', delaySeconds: 600 });
    expect(refused({ prompt: 'x', delaySeconds: 600 })).toMatch(/Delete one first/);
    expect(schedules.list('s2')).toEqual([]);
  });

  it('deletes one schedule, or all of a deleted Session', () => {
    const first = schedules.create('s1', { prompt: 'a', delaySeconds: 600 });
    const second = schedules.create('s1', { prompt: 'b', delaySeconds: 600 });
    expect(schedules.delete('s1', 'sch_none')).toBe(false);
    expect(schedules.delete('s1', first.id)).toBe(true);
    expect(schedules.list('s1')).toEqual([second]);
    schedules.release('s1');
    vi.advanceTimersByTime(600_000);
    expect(fired).toEqual([]);
    expect(saved.get('s1')).toEqual([]);
  });

  it('fires nothing once closed', () => {
    schedules.create('s1', { prompt: 'a', delaySeconds: 60 });
    schedules.close();
    vi.advanceTimersByTime(120_000);
    expect(fired).toEqual([]);
  });
});

describe('persisted schedules', () => {
  it('reads what this Host wrote and refuses anything else', () => {
    const schedule = { id: 'sch_1', prompt: 'p', cron: '0 9 * * *', next: 1, createdAt: 0, requester: { subject: 'owner' } };
    expect(parseSessionSchedules([schedule])).toEqual([schedule]);
    expect(parseSessionSchedules([{ ...schedule, extra: true }])).toBeUndefined();
    expect(parseSessionSchedules({})).toBeUndefined();
  });

  it('tells the model which schedule fired and what it asked for', () => {
    const text = scheduleFiredText({ id: 'sch_1', prompt: 'check CI', cron: '0 9 * * *', next: Date.UTC(2026, 11, 3, 9), createdAt: 0 });
    expect(text).toBe('<schedule-fired id="sch_1" cron="0 9 * * *" due="2026-12-03T09:00:00.000Z">\ncheck CI\n</schedule-fired>');
  });
});
