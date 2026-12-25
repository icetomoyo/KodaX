/** Generates the language-neutral contract offline. Neither client entry point imports this module. */
import { z } from 'zod/v4';

import { maxHttpMessagesBodyBytes } from '../host-server/listener.js';
import { IDLE_TIMEOUT_MS } from '../host-server/serve.js';
import { ROLE_PLANES, ROLE_REFUSALS } from '../runtime-daemon/access.js';
import { MAX_ITEM_TEXT_LEN as ACTOR_ITEM_TEXT_UNITS } from '../runtime-daemon/host-actor-view.js';
import { EPHEMERAL_CONTEXT_MAX_IMAGES } from '@kodax-ai/coding';
import { HOST_BLOB_LIMITS, UNUSED_BLOB_MS, UNUSED_EPHEMERAL_BLOB_MS } from '../runtime-daemon/host-blobs.js';
import {
  DEFAULT_HOST_TOOL_MAX_RESULT_BYTES, DEFAULT_REVERSE_CALL_TIMEOUT_MS, MAX_HOST_TOOL_INVOCATION_STATES,
} from '../runtime-daemon/reverse-bridge.js';
import { RUNTIME_DAEMON_MAX_FRAME_BYTES, RUNTIME_DAEMON_MAX_OUTBOUND_BYTES } from '../runtime-daemon/transport.js';
import { ITEM_INPUT_UNITS, ITEM_TEXT_STEP, ITEM_TEXT_UNITS, SESSION_VIEW_ITEM_LIMIT } from '../session-view.js';
import { HOST_CLOSE_CODES, HOST_EVENTS_PATH, HOST_MESSAGES_PATH, HOST_WEBSOCKET_PATH, hostLinkEnd } from './close.js';
import {
  ERROR_CODES, HOST_ERROR_CODES, HOST_PROTOCOL, HOST_PROTOCOL_REVISION, MAX_HOST_TOOL_CONTENT_BLOCKS,
  MAX_HOST_TOOL_IMAGE_BLOCKS, MAX_HOST_TOOL_IMAGE_BYTES, MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
  MAX_HOST_TOOL_TIMEOUT_MS, MAX_RPC_ID_UNITS, MIN_HOST_TOOL_TIMEOUT_MS, RPC_INVALID_REQUEST, RPC_PARSE_ERROR, type HostErrorData,
} from './codec.js';
import { INITIALIZE_TIMEOUT_MS, PRE_INITIALIZE_FRAME_CHARS, PROBE_METHODS } from './connection.js';
import { ENDS_CLIENT } from './host-client.js';
import { HOST_NOTIFICATIONS } from './host.js';
import { LEASE_NOTIFICATIONS } from './lease.js';
import { hostMethodContract, RpcId } from './methods.js';
import { HOST_NO_RESEND } from './no-resend.js';
import { VIEW_RESYNC_REASONS } from './view-sync.js';
import { VIEW_NOTIFICATIONS } from './view.js';

export const SERVER_NOTIFICATIONS = { ...VIEW_NOTIFICATIONS, ...LEASE_NOTIFICATIONS, ...HOST_NOTIFICATIONS };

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

function annotatedMethods() {
  return Object.fromEntries(Object.entries(hostMethodContract()).map(([name, method]) => [name, {
    ...method,
    ...(method.result && { result: { ...method.result, $comment: OUTPUT_COMMENT } }),
    ...(method.localResult && { localResult: { ...method.localResult, $comment: OUTPUT_COMMENT } }),
  }]));
}

function protocolLimits() {
  return {
    maxRpcIdUnits: MAX_RPC_ID_UNITS,
    maxFrameBytes: RUNTIME_DAEMON_MAX_FRAME_BYTES,
    maxHttpMessagesBodyBytes: maxHttpMessagesBodyBytes(RUNTIME_DAEMON_MAX_FRAME_BYTES),
    maxOutboundBytes: RUNTIME_DAEMON_MAX_OUTBOUND_BYTES,
    idleTimeoutMs: IDLE_TIMEOUT_MS,
    initializeTimeoutMs: INITIALIZE_TIMEOUT_MS,
    preInitializeFrameChars: PRE_INITIALIZE_FRAME_CHARS,
    ...HOST_BLOB_LIMITS,
    unusedBlobMs: UNUSED_BLOB_MS,
    unusedEphemeralBlobMs: UNUSED_EPHEMERAL_BLOB_MS,
    maxEphemeralImagesPerRun: EPHEMERAL_CONTEXT_MAX_IMAGES,
    sessionViewItemLimit: SESSION_VIEW_ITEM_LIMIT,
    defaultHostToolMaxResultBytes: DEFAULT_HOST_TOOL_MAX_RESULT_BYTES,
    defaultReverseCallTimeoutMs: DEFAULT_REVERSE_CALL_TIMEOUT_MS,
    maxHostToolInvocationStates: MAX_HOST_TOOL_INVOCATION_STATES,
    maxHostToolContentBlocks: MAX_HOST_TOOL_CONTENT_BLOCKS,
    maxHostToolImageBlocks: MAX_HOST_TOOL_IMAGE_BLOCKS,
    maxHostToolImageBytes: MAX_HOST_TOOL_IMAGE_BYTES,
    maxHostToolReviewFactsLength: MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
    minHostToolTimeoutMs: MIN_HOST_TOOL_TIMEOUT_MS,
    maxHostToolTimeoutMs: MAX_HOST_TOOL_TIMEOUT_MS,
  } as const;
}

function viewSyncContract() {
  const patch = SERVER_NOTIFICATIONS['view.patch'];
  const ops = [...patch.params.options, ...patch.localParams.options].map(schema => schema.shape.ops.element);
  return {
    opSchema: outputSchema(z.union(ops)),
    resyncReasons: VIEW_RESYNC_REASONS,
    itemTextUnits: ITEM_TEXT_UNITS,
    itemTextStep: ITEM_TEXT_STEP,
    itemInputUnits: ITEM_INPUT_UNITS,
    actorItemTextUnits: ACTOR_ITEM_TEXT_UNITS,
  } as const;
}

export function hostProtocolContract() {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contractFormat: 1,
    protocol: HOST_PROTOCOL,
    revision: HOST_PROTOCOL_REVISION,
    envelope: {
      jsonrpc: '2.0', batches: false, positionalParams: false,
      rpcId: {
        ...z.toJSONSchema(RpcId, { io: 'input' }),
        $comment: 'Also enforce limits.maxRpcIdUnits in UTF-16 code units. JSON Schema maxLength counts code points.',
      },
      parseErrorCode: RPC_PARSE_ERROR, invalidRequestCode: RPC_INVALID_REQUEST,
    },
    limits: protocolLimits(),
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
    methods: annotatedMethods(),
    notifications: Object.fromEntries(Object.entries(SERVER_NOTIFICATIONS).map(([name, spec]) => [name, {
      direction: 'server_to_client' as const,
      params: outputSchema(spec.params),
      ...('localParams' in spec ? { localParams: outputSchema(spec.localParams) } : {}),
    }])),
    viewSync: viewSyncContract(),
  } as const;
}
