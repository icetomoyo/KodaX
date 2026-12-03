import { expect, it } from 'vitest';
import { MAX_AUTOMATIC_WAKES, parseSessionWakeState, SessionWakeInbox, sessionWakeText, type SessionWakeState } from './session-wake.js';

function inbox(states = new Map<string, SessionWakeState | undefined>()) {
  const changed: string[] = [];
  const value = new SessionWakeInbox((sessionId, state) => states.set(sessionId, state), sessionId => changed.push(sessionId));
  return { inbox: value, states, changed };
}

const wake = (id: string, source: 'agent' | 'schedule' | 'background_shell' = 'agent') =>
  ({ id, source, text: `event ${id}`, createdAt: 1 });

it('delivers each wake once, even when its producer publishes it again after delivery', () => {
  const { inbox: subject, changed } = inbox();
  expect(subject.add('s1', wake('a'))).toBe(true);
  expect(subject.add('s1', wake('a'))).toBe(false);
  expect(subject.ready('s1').map(value => value.id)).toEqual(['a']);
  subject.delivered('s1', ['a'], true);
  expect(subject.add('s1', wake('a'))).toBe(false);
  expect(subject.ready('s1')).toEqual([]);
  expect(changed).toContain('s1');
});

it('holds the Session own background work after a Stop but lets schedules through, until the user speaks', () => {
  const { inbox: subject } = inbox();
  subject.hold('s1', { reason: 'stop' });
  subject.add('s1', wake('shell', 'background_shell'));
  subject.add('s1', wake('tick', 'schedule'));
  expect(subject.ready('s1').map(value => value.id)).toEqual(['tick']);
  expect(subject.summary('s1')).toEqual({ pending: 2, held: { reason: 'stop' } });
  subject.userInput('s1');
  expect(subject.ready('s1').map(value => value.id)).toEqual(['shell', 'tick']);
  expect(subject.summary('s1')).toEqual({ pending: 2 });
});

it('stops starting turns after the automatic limit and lets the next user input release them', () => {
  const { inbox: subject } = inbox();
  for (let index = 0; index < MAX_AUTOMATIC_WAKES; index += 1) {
    subject.add('s1', wake(`w${index}`));
    subject.delivered('s1', subject.ready('s1').map(value => value.id), true);
  }
  subject.add('s1', wake('over'));
  expect(subject.ready('s1')).toEqual([]);
  expect(subject.summary('s1')).toEqual({ pending: 1, held: { reason: 'limit' } });
  subject.userInput('s1');
  expect(subject.ready('s1').map(value => value.id)).toEqual(['over']);
});

it('reports a client hold without blocking the next attempt', () => {
  const { inbox: subject } = inbox();
  subject.add('s1', wake('a'));
  subject.hold('s1', { reason: 'client', waitingFor: 'the credential lent by Space' });
  expect(subject.summary('s1')).toEqual({ pending: 1, held: { reason: 'client', waitingFor: 'the credential lent by Space' } });
  expect(subject.ready('s1').map(value => value.id)).toEqual(['a']);
});

it('keeps the newest wakes when too many pile up and says how many it dropped', () => {
  const { inbox: subject } = inbox();
  subject.hold('s1', { reason: 'stop' });
  for (let index = 0; index < 60; index += 1) subject.add('s1', wake(`w${index}`));
  subject.userInput('s1');
  const ready = subject.ready('s1');
  expect(ready).toHaveLength(50);
  expect(ready[0]!.id).toBe('w10');
  expect(subject.dropped('s1')).toBe(10);
  subject.delivered('s1', ready.map(value => value.id), false);
  expect(subject.dropped('s1')).toBe(0);
});

it('restores what it persisted, and drops a Session state that holds nothing', () => {
  const { inbox: first, states } = inbox();
  first.add('s1', wake('a', 'schedule'));
  first.hold('s1', { reason: 'stop' });
  const persisted = JSON.parse(JSON.stringify(states.get('s1'))) as unknown;
  const parsed = parseSessionWakeState(persisted);
  expect(parsed).toBeDefined();
  const { inbox: second } = inbox();
  second.restore('s1', parsed!);
  expect(second.summary('s1')).toEqual({ pending: 1, held: { reason: 'stop' } });
  expect(second.ready('s1').map(value => value.id)).toEqual(['a']);
  expect(parseSessionWakeState({ wakes: [{ id: 1 }] })).toBeUndefined();
  second.release('s1');
  expect(second.summary('s1')).toBeUndefined();
});

it('lists the Sessions that have wakes to deliver', () => {
  const { inbox: subject } = inbox();
  subject.add('s1', wake('a'));
  subject.add('s2', wake('b'));
  subject.delivered('s2', ['b'], true);
  expect(subject.sessions()).toEqual(['s1']);
});

it('lets a running turn take wakes past the automatic limit, but not what a Stop holds', () => {
  const { inbox: subject } = inbox();
  for (let index = 0; index < MAX_AUTOMATIC_WAKES; index += 1) subject.delivered('s1', [`w${index}`], true);
  subject.add('s1', wake('late'));
  expect(subject.ready('s1')).toEqual([]);
  expect(subject.ready('s1', true).map(value => value.id)).toEqual(['late']);
  subject.hold('s1', { reason: 'stop' });
  expect(subject.ready('s1', true)).toEqual([]);
});

it('tells the model how many older notices it lost', () => {
  expect(sessionWakeText([wake('a'), wake('b')], 0)).toBe('event a\n\nevent b');
  expect(sessionWakeText([wake('a')], 3)).toContain('3 older notices were dropped');
});
