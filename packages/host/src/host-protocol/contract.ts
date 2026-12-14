/** Generates the language-neutral contract offline. Neither client entry point imports this module. */
import { z } from 'zod/v4';

import { IDLE_TIMEOUT_MS } from '../host-server/serve.js';
import { ROLE_PLANES, ROLE_REFUSALS } from '../runtime-daemon/access.js';
import { HOST_BLOB_LIMITS, UNUSED_BLOB_MS } from '../runtime-daemon/host-blobs.js';
import { RUNTIME_DAEMON_MAX_FRAME_BYTES, RUNTIME_DAEMON_MAX_OUTBOUND_BYTES } from '../runtime-daemon/transport.js';
import { ITEM_INPUT_UNITS, ITEM_TEXT_STEP, ITEM_TEXT_UNITS, SESSION_VIEW_ITEM_LIMIT } from '../session-view.js';
import { HOST_CLOSE_CODES, HOST_EVENTS_PATH, HOST_MESSAGES_PATH, HOST_WEBSOCKET_PATH, hostLinkEnd } from './close.js';
import {
  ERROR_CODES, HOST_ERROR_CODES, HOST_PROTOCOL, HOST_PROTOCOL_REVISION, MAX_HOST_TOOL_CONTENT_BLOCKS,
  MAX_HOST_TOOL_IMAGE_BLOCKS, MAX_HOST_TOOL_IMAGE_BYTES, MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
  MAX_HOST_TOOL_TIMEOUT_MS, MIN_HOST_TOOL_TIMEOUT_MS, RPC_INVALID_REQUEST, RPC_PARSE_ERROR, type HostErrorData,
} from './codec.js';
import { INITIALIZE_TIMEOUT_MS, PRE_INITIALIZE_FRAME_CHARS, PROBE_METHODS } from './connection.js';
import { ENDS_CLIENT } from './host-client.js';
import { HOST_NOTIFICATIONS } from './host.js';
import { LEASE_NOTIFICATIONS } from './lease.js';
import { hostMethodContract, RpcId } from './methods.js';
import { HOST_NO_RESEND } from './no-resend.js';
import { VIEW_RESYNC_REASONS } from './view-sync.js';
import { VIEW_NOTIFICATIONS } from './view.js';

const OUTPUT_COMMENT = 'Describes Host output. Clients must accept unknown fields at every depth.';

const ErrorData = z.object({
  kodaxCode: z.enum(HOST_ERROR_CODES),
  reason: z.string().optional(),
  retryable: z.boolean(),
  retryAfterMs: z.number().optional(),
  incidentId: z.string().optional(),
} satisfies { [K in keyof HostErrorData]-?: z.ZodType<HostErrorData[K]> });

function outputSchema(schema: z.ZodType) {
  return { ...z.toJSONSchema(schema), $comment: OUTPUT_COMMENT };
}

export function hostProtocolContract() {
  const methods = hostMethodContract();
  for (const { result, localResult } of Object.values(methods)) {
    if (result) result.$comment = OUTPUT_COMMENT;
    if (localResult) localResult.$comment = OUTPUT_COMMENT;
  }

  const notifications = { ...VIEW_NOTIFICATIONS, ...LEASE_NOTIFICATIONS, ...HOST_NOTIFICATIONS };
  const patch = VIEW_NOTIFICATIONS['view.patch'];
  const ops = [...patch.params.options, ...patch.localParams.options].map(schema => schema.shape.ops.element);

  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contractFormat: 1,
    protocol: HOST_PROTOCOL,
    revision: HOST_PROTOCOL_REVISION,
    envelope: {
      jsonrpc: '2.0', batches: false, positionalParams: false,
      rpcId: z.toJSONSchema(RpcId, { io: 'input' }),
      parseErrorCode: RPC_PARSE_ERROR, invalidRequestCode: RPC_INVALID_REQUEST,
    },
    limits: {
      maxFrameBytes: RUNTIME_DAEMON_MAX_FRAME_BYTES,
      maxOutboundBytes: RUNTIME_DAEMON_MAX_OUTBOUND_BYTES,
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
      preInitializeFrameChars: PRE_INITIALIZE_FRAME_CHARS,
      ...HOST_BLOB_LIMITS,
      unusedBlobMs: UNUSED_BLOB_MS,
      sessionViewItemLimit: SESSION_VIEW_ITEM_LIMIT,
      maxHostToolContentBlocks: MAX_HOST_TOOL_CONTENT_BLOCKS,
      maxHostToolImageBlocks: MAX_HOST_TOOL_IMAGE_BLOCKS,
      maxHostToolImageBytes: MAX_HOST_TOOL_IMAGE_BYTES,
      maxHostToolReviewFactsLength: MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
      minHostToolTimeoutMs: MIN_HOST_TOOL_TIMEOUT_MS,
      maxHostToolTimeoutMs: MAX_HOST_TOOL_TIMEOUT_MS,
    },
    transports: {
      websocketPath: HOST_WEBSOCKET_PATH,
      eventsPath: HOST_EVENTS_PATH,
      messagesPath: HOST_MESSAGES_PATH,
      stdio: { delimiter: '\n', encoding: 'utf8', authAllowed: false },
    },
    closeCodes: Object.fromEntries(Object.entries(HOST_CLOSE_CODES).map(([name, code]) => {
      const { action, error } = hostLinkEnd({ code, reason: '' });
      return [name, { code, action, kodaxCode: error.kodaxCode, retryable: error.retryable }];
    })),
    errorCodes: ERROR_CODES,
    errorDataSchema: outputSchema(ErrorData),
    access: {
      roles: Object.fromEntries(Object.entries(ROLE_PLANES).map(([role, planes]) => [role, [...planes]])),
      roleRefusals: Object.fromEntries(Object.entries(ROLE_REFUSALS).map(([role, refusals]) => [role, Object.keys(refusals)])),
      probeMethods: [...PROBE_METHODS],
    },
    clientSemantics: {
      noResendCommands: [...HOST_NO_RESEND],
      endsClientCommands: [...ENDS_CLIENT],
      outputObjectsOpenForClients: true,
      textOffsetsEncoding: 'utf16',
    },
    methods,
    notifications: Object.fromEntries(Object.entries(notifications).map(([name, spec]) => [name, {
      direction: 'server_to_client' as const,
      params: outputSchema(spec.params),
      ...('localParams' in spec ? { localParams: outputSchema(spec.localParams) } : {}),
    }])),
    viewSync: {
      opSchema: outputSchema(z.union(ops)),
      resyncReasons: VIEW_RESYNC_REASONS,
      itemTextUnits: ITEM_TEXT_UNITS,
      itemTextStep: ITEM_TEXT_STEP,
      itemInputUnits: ITEM_INPUT_UNITS,
    },
  } as const;
}
