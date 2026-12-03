import { describe, expect, it } from 'vitest';
import type { KodaXToolExecutionContext } from '../types.js';
import { toolSchedule, toolSchedules, type KodaXSessionScheduleInfo, type KodaXSessionSchedules } from './schedules.js';

function fakeSchedules(): KodaXSessionSchedules & { readonly kept: KodaXSessionScheduleInfo[] } {
  const kept: KodaXSessionScheduleInfo[] = [];
  return {
    kept,
    create(input) {
      if (input.cron === 'bad') throw new Error('"bad" is not a five-field cron.');
      const created = { id: `sch_${kept.length + 1}`, prompt: input.prompt, next: Date.UTC(2026, 11, 3, 9),
        ...(input.cron === undefined ? {} : { cron: input.cron }) };
      kept.push(created);
      return created;
    },
    list: () => kept,
    delete(id) {
      const index = kept.findIndex(schedule => schedule.id === id);
      if (index < 0) return false;
      kept.splice(index, 1);
      return true;
    },
  };
}

const context = (schedules?: KodaXSessionSchedules) => ({ ...(schedules ? { schedules } : {}) }) as KodaXToolExecutionContext;

describe('schedule tools', () => {
  it('creates a schedule and says when it fires and whether it repeats', async () => {
    const schedules = fakeSchedules();
    expect(await toolSchedule({ prompt: 'check CI', cron: '0 9 * * *' }, context(schedules)))
      .toMatch(/^Scheduled sch_1, next at .*It repeats on "0 9 \* \* \*"\./);
    expect(await toolSchedule({ prompt: 'check the deploy', delay_seconds: 120 }, context(schedules))).toMatch(/It fires once\./);
    expect(schedules.kept.map(schedule => schedule.prompt)).toEqual(['check CI', 'check the deploy']);
  });

  it('returns why a schedule was refused as a tool error', async () => {
    const schedules = fakeSchedules();
    expect(await toolSchedule({ prompt: 'x', cron: 'bad' }, context(schedules))).toBe('[Tool Error] "bad" is not a five-field cron.');
    expect(await toolSchedule({ cron: '0 9 * * *' }, context(schedules))).toMatch(/^\[Tool Error\] prompt is required/);
    expect(await toolSchedule({ prompt: 'x', delay_seconds: '60' }, context(schedules))).toMatch(/delay_seconds must be a number/);
  });

  it('lists and deletes schedules', async () => {
    const schedules = fakeSchedules();
    expect(await toolSchedules({}, context(schedules))).toBe('This Session has no schedules.');
    await toolSchedule({ prompt: 'check CI', cron: '0 9 * * *' }, context(schedules));
    expect(await toolSchedules({}, context(schedules))).toMatch(/^sch_1 {2}cron "0 9 \* \* \*" {2}next at .*\n {2}prompt: check CI$/);
    expect(await toolSchedules({ delete: 'sch_9' }, context(schedules))).toMatch(/has no schedule with the id "sch_9"/);
    expect(await toolSchedules({ delete: 'sch_1' }, context(schedules))).toBe('Deleted sch_1.');
  });

  it('is a tool error where no Host keeps the Session', async () => {
    expect(await toolSchedule({ prompt: 'x', delay_seconds: 60 }, context())).toMatch(/^\[Tool Error\] Schedules are unavailable here/);
    expect(await toolSchedules({}, context())).toMatch(/^\[Tool Error\] Schedules are unavailable here/);
  });
});
