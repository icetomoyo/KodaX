import { ExternalAgentRegistrationConflictError } from '@kodax-ai/agent';
import { describe, expect, it } from 'vitest';

import type { HostProtocolError } from '../host-protocol/codec.js';
import { hostErrorFromEngine } from './host-errors.js';

function failure(code: unknown, data?: unknown, message = 'refused'): Error {
  return Object.assign(new Error(message), { code }, data !== undefined ? { data } : {});
}

function seen(error: HostProtocolError): Readonly<Record<string, unknown>> {
  return { code: error.kodaxCode, message: error.message, reason: error.reason, retryable: error.retryable };
}

describe('engine failures in v2 terms', () => {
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
