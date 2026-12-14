/** Keep the synchronous answer check available to the RPC handler without loading Zod at CLI startup. */
import type { z } from 'zod/v4';

import { HostProtocolError } from './codec.js';
import type { LEASE_METHODS } from './lease.js';

export function requireLeaseAnswer(params: z.output<(typeof LEASE_METHODS)['lease.complete']['params']>): void {
  const answer = params.kind === 'credential' ? params.credential
    : params.kind === 'host_tool' ? params.result : params.facts;
  if ((answer === undefined) === (params.error === undefined)) {
    throw new HostProtocolError('invalid_params', 'An answer carries the error or what was asked for, and not both.', {
      reason: 'answer_required',
    });
  }
}
