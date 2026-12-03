import { ExternalAgentRegistrationConflictError } from '@kodax-ai/agent';
import { describe, expect, it } from 'vitest';

import type { HostProtocolError } from '../host-protocol/codec.js';
import { DAEMON_ERROR_CODES, hostErrorFromEngine } from './host-errors.js';
import { normalizeRuntimeDaemonError, RUNTIME_FAILURE_CODES } from './server.js';

function failure(code: unknown, data?: unknown, message = 'refused'): Error {
  return Object.assign(new Error(message), { code }, data !== undefined ? { data } : {});
}

function seen(error: HostProtocolError): Readonly<Record<string, unknown>> {
  return { code: error.kodaxCode, message: error.message, reason: error.reason, retryable: error.retryable };
}

const CONFLICT_DATA = [
  { conflict: 'cursor_expired' }, { conflict: 'actor_settlement_not_persisted' }, { conflict: 'recovery_stalled' },
  { conflict: 'revision_conflict' }, { conflict: 'entry_not_found' }, { conflict: 7 },
];
const OTHER_DATA = [undefined, { reason: 'workflow_declined' }, { denialSource: 'stale_run', reason: 'ignored' }, { issues: [] }];

/** Every kind of failure the engine throws today. */
const ENGINE_FAILURES: readonly unknown[] = [
  ...Object.keys(RUNTIME_FAILURE_CODES).map(code => failure(code)),
  Object.assign(failure('revision_conflict'), { expectedRevision: 1, currentRevision: 2 }),
  new ExternalAgentRegistrationConflictError('agent-1'),
  ...Object.keys(DAEMON_ERROR_CODES).flatMap(code => [...CONFLICT_DATA, ...OTHER_DATA].map(data => failure(code, data))),
  failure('not_a_code', { reason: 'said' }),
  failure(undefined),
  new Error('plain'),
  'not an error',
];

describe('engine failures in v2 terms', () => {
  it('gives each failure the answer it gets after first becoming a v1 failure', () => {
    for (const error of ENGINE_FAILURES) {
      const v1 = normalizeRuntimeDaemonError(error);
      const throughV1 = hostErrorFromEngine(failure(v1.code, v1.data, v1.message));
      expect({ error, ...seen(hostErrorFromEngine(error)) }).toEqual({ error, ...seen(throughV1) });
    }
  });

  it('names a Session that is recovering by the state its recovery reports', () => {
    expect(seen(hostErrorFromEngine(failure('actor_settlement_not_persisted'))))
      .toMatchObject({ code: 'invalid_state', reason: 'session_recovering' });
    expect(seen(hostErrorFromEngine(failure('conflict', { conflict: 'recovery_stalled' }))))
      .toMatchObject({ code: 'invalid_state', reason: 'recovery_stalled' });
  });

  it('tells a stale revision, an expired cursor and an ended Run from other refusals', () => {
    expect(seen(hostErrorFromEngine(failure('revision_conflict')))).toMatchObject({ code: 'conflict', reason: 'revision_mismatch' });
    expect(seen(hostErrorFromEngine(failure('conflict', { conflict: 'cursor_expired' }))))
      .toMatchObject({ code: 'resync_required', reason: 'cursor_expired' });
    expect(seen(hostErrorFromEngine(failure('conflict', { denialSource: 'stale_run' }))))
      .toMatchObject({ code: 'conflict', reason: 'stale_run' });
    expect(seen(hostErrorFromEngine(failure('conflict')))).toMatchObject({ code: 'conflict', reason: 'conflict' });
  });

  it('passes the engine name of a failure on as the reason', () => {
    expect(seen(hostErrorFromEngine(failure('actor_not_found')))).toMatchObject({ code: 'not_found', reason: 'actor_not_found' });
    expect(seen(hostErrorFromEngine(failure('no_active_turn')))).toMatchObject({ code: 'conflict', reason: 'no_active_turn' });
    expect(seen(hostErrorFromEngine(new ExternalAgentRegistrationConflictError('a'))))
      .toMatchObject({ code: 'conflict', reason: 'external_agent_registration_conflict' });
    expect(seen(hostErrorFromEngine(failure('credential_unavailable')))).toMatchObject({ code: 'unavailable' });
    expect(seen(hostErrorFromEngine(failure('script_executor_unavailable', undefined, 'Script executor unavailable: worker missing'))))
      .toMatchObject({ code: 'unavailable', reason: 'script_executor_unavailable', message: 'Script executor unavailable: worker missing' });
  });

  it('reports anything else as internal', () => {
    expect(seen(hostErrorFromEngine(new Error('boom')))).toMatchObject({ code: 'internal', message: 'boom', reason: 'internal_error' });
    expect(seen(hostErrorFromEngine('boom'))).toMatchObject({ code: 'internal', message: 'boom', reason: 'internal_error' });
  });
});
