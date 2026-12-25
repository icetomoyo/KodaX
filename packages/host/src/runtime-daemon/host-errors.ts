import { HostProtocolError, type HostErrorCode } from '../host-protocol/codec.js';

/** Internal error codes thrown by the Host engine and daemon services before mapping to v2 wire codes. */
export type RuntimeDaemonErrorCode =
  | 'invalid_frame'
  | 'invalid_request'
  | 'invalid_params'
  | 'not_initialized'
  | 'method_not_found'
  | 'client_upgrade_required'
  | 'unauthorized'
  | 'permission_denied'
  | 'execution_binding_rejected'
  | 'not_found'
  | 'host_tool_unknown'
  | 'default_skill_unavailable'
  | 'conflict'
  | 'execution_binding_changed'
  | 'execution_mode_mismatch'
  | 'session_not_admitted'
  | 'resync_required'
  | 'data_changed'
  | 'observation_invalidated'
  | 'runtime_changed'
  | 'overloaded'
  | 'credential_unavailable'
  | 'host_tool_unavailable'
  | 'execution_binding_unavailable'
  | 'read_timeout'
  | 'cancelled'
  | 'read_cancelled'
  | 'data_corrupt'
  | 'version_incompatible'
  | 'internal_error'
  | 'response_too_large';

export function daemonError(
  code: RuntimeDaemonErrorCode,
  message: string,
  data?: unknown,
): Error & { readonly code: RuntimeDaemonErrorCode; readonly data?: unknown } {
  const error = new Error(message) as Error & {
    code: RuntimeDaemonErrorCode;
    data?: unknown;
  };
  error.code = code;
  if (data !== undefined) error.data = data;
  return error;
}

/** What a v2 client should do about each daemon failure. The daemon code travels on as the `reason`. */
export const DAEMON_ERROR_CODES: Readonly<Record<RuntimeDaemonErrorCode, HostErrorCode>> = {
  invalid_frame: 'invalid_params',
  invalid_request: 'invalid_params',
  invalid_params: 'invalid_params',
  not_initialized: 'invalid_state',
  method_not_found: 'method_not_found',
  client_upgrade_required: 'method_not_found',
  unauthorized: 'unauthorized',
  permission_denied: 'forbidden',
  execution_binding_rejected: 'forbidden',
  not_found: 'not_found',
  host_tool_unknown: 'not_found',
  default_skill_unavailable: 'not_found',
  conflict: 'conflict',
  execution_binding_changed: 'conflict',
  execution_mode_mismatch: 'conflict',
  session_not_admitted: 'invalid_state',
  resync_required: 'resync_required',
  data_changed: 'resync_required',
  observation_invalidated: 'resync_required',
  runtime_changed: 'resync_required',
  overloaded: 'overloaded',
  credential_unavailable: 'unavailable',
  host_tool_unavailable: 'unavailable',
  execution_binding_unavailable: 'unavailable',
  read_timeout: 'timeout',
  cancelled: 'cancelled',
  read_cancelled: 'cancelled',
  data_corrupt: 'internal',
  version_incompatible: 'internal',
  internal_error: 'internal',
  response_too_large: 'internal',
};

/** Failures the engine names with codes of its own. The engine code travels on as the `reason`. */
const ENGINE_FAILURE_CODES: Readonly<Record<string, HostErrorCode>> = {
  actor_not_found: 'not_found',
  turn_not_found: 'not_found',
  actor_closed: 'conflict',
  actor_owner_conflict: 'conflict',
  actor_owner_unknown: 'conflict',
  name_collision: 'conflict',
  no_active_turn: 'conflict',
  session_archived: 'conflict',
  unsupported_operation: 'conflict',
  // The Session heals a settlement fence in the background; a retry after recovery is accepted.
  actor_settlement_retrying: 'conflict',
  actor_settlement_not_persisted: 'conflict',
  run_settlement_not_persisted: 'conflict',
  // The same quarantine past its time limit: repair still retries, but a person may need to look.
  recovery_stalled: 'conflict',
  revision_conflict: 'conflict',
  external_agent_registration_conflict: 'conflict',
  script_executor_unavailable: 'unavailable',
  invalid_actor_path: 'invalid_params',
  invalid_capabilities: 'invalid_params',
  invalid_fork_turns: 'invalid_params',
  invalid_forward_reference: 'invalid_params',
  invalid_message: 'invalid_params',
  invalid_task_name: 'invalid_params',
  message_cycle_detected: 'invalid_params',
  skill_unsupported_in_scope: 'invalid_state',
  skill_registry_unavailable: 'unavailable',
  skill_policy_blocked: 'forbidden',
  skill_not_found: 'not_found',
  skill_ambiguous: 'conflict',
  skill_evidence_expired: 'resync_required',
  skill_evidence_mismatch: 'resync_required',
  skill_revision_changed: 'resync_required',
  skill_registration_changed: 'resync_required',
  ephemeral_context_unsupported: 'invalid_state',
  ephemeral_media_unsupported: 'invalid_state',
};

/** Conflicts a client handles other than by refreshing and trying again. */
const NAMED_CONFLICTS: Readonly<Record<string, { readonly code: HostErrorCode; readonly reason: string }>> = {
  // The pages a cursor belonged to are gone, so the client reads again from the first.
  cursor_expired: { code: 'resync_required', reason: 'cursor_expired' },
  // A quarantined Session: `session.recovery` in the view says when it takes Runs again.
  actor_settlement_not_persisted: { code: 'invalid_state', reason: 'session_recovering' },
  recovery_stalled: { code: 'invalid_state', reason: 'recovery_stalled' },
  revision_conflict: { code: 'conflict', reason: 'revision_mismatch' },
};

/** Any failure the engine or the daemon throws, in v2 terms. */
export function hostErrorFromEngine(error: unknown): HostProtocolError {
  if (!(error instanceof Error)) return new HostProtocolError('internal', String(error), { reason: 'internal_error' });
  const { code, data } = error as Error & { readonly code?: unknown; readonly data?: unknown };
  if (typeof code === 'string' && Object.hasOwn(ENGINE_FAILURE_CODES, code)) {
    const named = ENGINE_FAILURE_CODES[code]!;
    return named === 'conflict' ? conflict(code, error.message) : new HostProtocolError(named, error.message, { reason: code });
  }
  const daemonCode: RuntimeDaemonErrorCode = typeof code === 'string' && Object.hasOwn(DAEMON_ERROR_CODES, code)
    ? code as RuntimeDaemonErrorCode : 'internal_error';
  const facts = typeof data === 'object' && data !== null
    ? data as { readonly conflict?: unknown; readonly reason?: unknown; readonly denialSource?: unknown } : {};
  // The daemon uses `conflict` for many things; its data says which.
  if (daemonCode === 'conflict' && typeof facts.conflict === 'string') return conflict(facts.conflict, error.message);
  // A Stop whose Run already ended: the client refreshes rather than retries. Other
  // refusals of a Stop are the Host's own bookkeeping and stay a plain conflict.
  const said = facts.denialSource === 'stale_run' ? 'stale_run' : facts.reason;
  return new HostProtocolError(DAEMON_ERROR_CODES[daemonCode], error.message, {
    reason: typeof said === 'string' ? said : daemonCode,
  });
}

function conflict(name: string, message: string): HostProtocolError {
  const named = Object.hasOwn(NAMED_CONFLICTS, name) ? NAMED_CONFLICTS[name]! : { code: 'conflict' as const, reason: name };
  return new HostProtocolError(named.code, message, { reason: named.reason });
}
