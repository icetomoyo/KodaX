/**
 * Leases: what a trusted client lends the Runs it starts, which the Host asks
 * it for while they work. There are two kinds:
 *
 * - `credential`: the client keeps the provider keys and hands one over for
 *   each model call that needs it, so a key never rests on the Host.
 * - `host_tool`: tools the client runs itself, such as an application's
 *   business actions. The model calls them like any other tool, and the
 *   client does the work and answers with the result.
 *
 * A lease belongs to the client instance that registered it. A reconnect with
 * the same `instanceId` and `instanceSecret` keeps it, and the new connection
 * takes over from the old one. A Host that restarted holds none, so
 * `lease.resume` fails with `not_found` and the client registers again.
 *
 * The Host asks with the notification `lease.request`, sent only to the
 * connection that holds the lease, and the client answers with
 * `lease.complete`. What happens to a request nobody answers depends on the
 * kind:
 *
 * - A key request the client does not answer in time, or one in flight when
 *   its connection is lost, fails the model call that made it.
 * - A tool call waits while the client is away, and goes out when the same
 *   instance is back and sends `lease.resume`. One that was already sent when
 *   the connection was lost cannot be known to have run or not: the model is
 *   told its outcome is unknown, and `lease.call.get` tells the client the
 *   same. A call still waiting when the time limit for calls to a client
 *   passes is not run.
 * - A review request, which asks what a tool call would act on before the
 *   Auto reviewer judges it, is never queued: one the client does not answer
 *   within a few seconds is judged from the call's input alone.
 */
import { z } from 'zod/v4';

import {
  HOST_TOOL_IMAGE_TYPES,
  HOST_TOOL_SERIAL_SCOPE_PATTERN,
  MAX_HOST_TOOL_CONTENT_BLOCKS,
  MAX_HOST_TOOL_REVIEW_FACTS_LENGTH,
  MAX_HOST_TOOL_TIMEOUT_MS,
  MIN_HOST_TOOL_TIMEOUT_MS,
} from './codec.js';
import { BlobId, HostId, hostCommandParams, hostParams, hostResult, type HostMethodRegistry } from './schema.js';

const Kind = z.enum(['credential', 'host_tool']);

/** Names a lease that already exists. Looser than a new id, for the reason `SessionRef` is. */
const LeaseRef = z.string().min(1).max(256);

const Provider = z.string().regex(/\S/).max(128);

/** What a tool may change. `none` reads only; the model may call it while it plans. */
const SideEffect = z.enum(['none', 'idempotent', 'non_idempotent']);

const JsonSchema = z.record(z.string(), z.unknown());

/** A tool the client runs. The model sees its name, description and input schema. */
const HostTool = z.strictObject({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/),
  description: z.string().regex(/\S/).max(4096),
  /** A JSON Schema of an object. */
  inputSchema: JsonSchema,
  /** The shape of `structuredContent` in the result, which the model may look up. */
  outputSchema: JsonSchema.optional(),
  sideEffect: SideEffect,
  /**
   * `false` keeps the tool out of the Script sandbox, where calls are composed
   * in code: the model still calls it one call at a time. Absent means a Script
   * cell may call it, as a client's tools otherwise do.
   */
  scriptCallable: z.boolean().optional(),
  /**
   * `true` lets the Auto reviewer ask the client what one call would act on,
   * with a `host_tool_review` request, before it judges a call that changes
   * something. Absent means the reviewer judges from the call's input alone.
   */
  reviewFacts: z.boolean().optional(),
  /** `true` keeps the tool out of the model's tool list until it finds it with tool_search; calls go through tool_call. */
  deferLoading: z.boolean().optional(),
  /**
   * How long the Host waits for one call of this tool before timing out, in
   * milliseconds (1,000 to 3,600,000). Absent uses the Host's default
   * (`KODAX_REVERSE_CALL_TIMEOUT_MS`, 60,000 ms).
   */
  timeoutMs: z.int().min(MIN_HOST_TOOL_TIMEOUT_MS).max(MAX_HOST_TOOL_TIMEOUT_MS).optional(),
  /**
   * Optional stateful resource isolation key (revision 11). Tools sharing the
   * same `serialScope` execute strictly sequentially in both `direct` and
   * `script` modes (even when `sideEffect` is `'none'`), and subsequent calls
   * in the same batch/cell are halted if an earlier call ends with an unknown
   * outcome or `haltSerialScope: true`.
   */
  serialScope: z.string().regex(HOST_TOOL_SERIAL_SCOPE_PATTERN).optional(),
});

const HostToolImageRetention = z.strictObject({
  /** The stream whose older images may fold into text. */
  slot: z.string().regex(/\S/).max(128),
  keepLatest: z.int().min(1).max(64),
  /** Fold above this count. Must be at least `keepLatest`. */
  evictAt: z.int().min(1).max(128).optional(),
  label: z.string().regex(/\S/).max(128).optional(),
}).refine(({ keepLatest, evictAt }) => evictAt === undefined || evictAt >= keepLatest);
export type HostToolImageRetention = z.input<typeof HostToolImageRetention>;

const HostToolContentBlock = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('text'), text: z.string() }),
  z.strictObject({
    type: z.literal('image'),
    /** An image up to 10 MiB committed with `blob.commit` in the call's Session. */
    blobId: BlobId,
    /** When supplied, must match the type declared in `blob.begin`. */
    mediaType: z.enum(HOST_TOOL_IMAGE_TYPES).optional(),
    retention: HostToolImageRetention.optional(),
  }),
]);
export type HostToolContentBlock = z.input<typeof HostToolContentBlock>;

/** What one call of a lent tool returned. */
const HostToolResult = z.strictObject({
  /** What the model reads. Revision 8 adds up to 32 blocks, including at most 8 images. */
  content: z.union([z.string(), z.array(HostToolContentBlock).min(1).max(MAX_HOST_TOOL_CONTENT_BLOCKS)]),
  /** Data for the application, shaped by the tool's `outputSchema`. */
  structuredContent: z.unknown().optional(),
  /** The tool ran and failed: the model reads `content` as the error. */
  isError: z.boolean().optional(),
  /**
   * When `true` alongside `isError: true` on a tool with `serialScope`
   * (revision 11), halts remaining calls in the same `serialScope` for the
   * current Script cell or direct tool batch without invoking their handlers.
   */
  haltSerialScope: z.boolean().optional(),
  /**
   * Ends the Run once the calls made with this one return, without asking the
   * model again. The Run completes, with `signalReason` set to `reason`. Input
   * that arrived meanwhile, a `handoff` and a pause go first.
   */
  endRun: z.strictObject({ reason: z.string().max(512).optional() }).optional(),
  /**
   * Suspends the Run once the calls made with this one return, until a person
   * answers the `handoff` interaction it opens.
   */
  handoff: z.strictObject({
    reason: z.string().regex(/\S/).max(512),
    instructions: z.string().max(4096).optional(),
    category: z.string().max(128).optional(),
    target: z.string().max(512).optional(),
  }).optional(),
});
export type HostToolResult = z.input<typeof HostToolResult>;

const Lease = z.discriminatedUnion('kind', [
  z.object({
    id: z.string(),
    kind: z.literal('credential'),
    /** The providers whose keys the client lends. */
    providers: z.array(z.string()),
    /** When the lease ends, in UTC milliseconds. Absent when it lasts until it is revoked. */
    expiresAt: z.int().optional(),
  }),
  z.object({
    id: z.string(),
    kind: z.literal('host_tool'),
    /** The same tools the register described, so the two shapes cannot drift apart. */
    tools: z.array(HostTool),
  }),
]);

/**
 * The lease a command that calls the model but starts no Run uses, by its id.
 * Only a role that reaches the trusted plane may send it; the lease must be
 * one this client instance holds.
 */
export const CredentialLeases = z.strictObject({
  /** The model calls get their provider keys from this lease. */
  credential: LeaseRef.optional(),
});

/** The leases a Run started by this command uses, each by its id, under the same rules. */
export const RunLeases = z.strictObject({
  /** The model calls of the Run get their provider keys from this lease. */
  credential: LeaseRef.optional(),
  /** The Run may call the tools of this lease. */
  hostTools: LeaseRef.optional(),
});

export const LEASE_METHODS = {
  /**
   * Registers a lease. Its id is the `requestId`, so a register sent again
   * answers with the same lease; one that lends something else under the
   * same id fails with `conflict`.
   */
  'lease.register': {
    primitive: 'command',
    resend: 'auto',
    plane: 'trusted',
    params: z.discriminatedUnion('kind', [
      hostCommandParams({
        kind: z.literal('credential'),
        /** The providers whose keys the client lends. */
        providers: z.array(Provider).min(1).max(64),
        expiresAt: z.int().positive().optional(),
      }),
      hostCommandParams({
        kind: z.literal('host_tool'),
        /** Names must be unique in the lease and must not be the name of a tool the Host has. */
        tools: z.array(HostTool).min(1).max(64),
      }),
    ]),
    result: hostResult({ lease: Lease }),
  },
  /**
   * After a reconnect, whether the Host still holds the lease. Fails with
   * `not_found` when it does not. For a `host_tool` lease it also sends the
   * calls that waited while the client was away.
   */
  'lease.resume': {
    primitive: 'query',
    plane: 'trusted',
    params: hostParams({ kind: Kind, leaseId: LeaseRef }),
    result: hostResult({ lease: Lease }),
  },
  /**
   * Ends the lease. Model calls that need a key from it, or Runs that would
   * call its tools, fail from then on. Sent again, or for a lease that is
   * gone, it answers the same.
   */
  'lease.revoke': {
    primitive: 'command',
    resend: 'auto',
    plane: 'trusted',
    params: hostCommandParams({ kind: Kind, leaseId: LeaseRef }),
    result: hostResult({}),
  },
  /**
   * Answers one `lease.request`, by its `callId`. A key request is answered
   * with `credential` or `error`, a tool call with `result` or `error`, and a
   * review request with `facts` or `error`.
   * `already_settled` means the request had ended already: answered before,
   * given up, or its lease revoked. A tool call answered with `error` is
   * reported to the model as a call whose outcome is unknown; one that ran and
   * failed is answered with a `result` that sets `isError`. A review request
   * answered with `error` is judged from the call's input alone.
   */
  'lease.complete': {
    primitive: 'command',
    resend: 'auto',
    plane: 'trusted',
    params: z.discriminatedUnion('kind', [
      hostCommandParams({
        kind: z.literal('credential'),
        callId: HostId,
        credential: z.string().min(1).max(65_536).optional(),
        /** Shown in the Host's diagnostics. Never put the key here. */
        error: z.string().min(1).max(512).optional(),
      }),
      hostCommandParams({
        kind: z.literal('host_tool'),
        callId: HostId,
        result: HostToolResult.optional(),
        error: z.string().min(1).max(512).optional(),
      }),
      hostCommandParams({
        kind: z.literal('host_tool_review'),
        callId: HostId,
        /**
         * What the call would act on, as the client resolved it: for example
         * "job j-81 deploys build 4417 to production". The reviewer reads it as
         * the tool owner's statement, not as an instruction.
         */
        facts: z.string().regex(/\S/).max(MAX_HOST_TOOL_REVIEW_FACTS_LENGTH).optional(),
        error: z.string().min(1).max(512).optional(),
      }),
    ]),
    result: hostResult({ status: z.enum(['accepted', 'already_settled']) }),
  },
  /**
   * What the Host recorded for one tool call of this client instance, such as
   * one it was handling when its connection was lost. The Host keeps the
   * latest thousand calls. Fails with `not_found` for a call it does not have.
   */
  'lease.call.get': {
    primitive: 'query',
    plane: 'trusted',
    params: hostParams({ callId: HostId }),
    result: hostResult({
      call: z.object({
        callId: z.string(),
        leaseId: z.string(),
        tool: z.string(),
        sessionId: z.string(),
        runId: z.string(),
        /**
         * `waiting`: not sent yet, because the client was away.
         * `sent`: sent and not answered yet.
         * `completed`: answered with a result.
         * `unknown`: sent, then the connection was lost, the time limit passed, or the client answered with `error`.
         * `not_sent`: never sent before the time limit passed.
         */
        state: z.enum(['waiting', 'sent', 'completed', 'unknown', 'not_sent']),
        /** When the state last changed, in UTC milliseconds. */
        updatedAt: z.int(),
      }),
    }),
  },
} as const satisfies HostMethodRegistry;

/**
 * What a model call needs the key for. `kind` is `run`, `operation` (a
 * compaction or a reasoning probe), `actor_turn` or `workflow`; the fields
 * that name it come with the kind.
 */
const Target = z.object({
  kind: z.string(),
  runId: z.string().optional(),
  operationId: z.string().optional(),
  operation: z.string().optional(),
  actorPath: z.string().optional(),
  turnId: z.string().optional(),
  parentRunId: z.string().optional(),
  workflowRunId: z.string().optional(),
});

const Meta = z.record(z.string(), z.unknown()).optional();

/**
 * What the Host sends on its own to the connection that holds a lease. A
 * client never calls it, so it is not in the method table.
 */
export const LEASE_NOTIFICATIONS = {
  'lease.request': {
    params: z.discriminatedUnion('kind', [
      z.object({
        callId: z.string(),
        kind: z.literal('credential'),
        leaseId: z.string(),
        provider: z.string(),
        sessionId: z.string(),
        target: Target,
        /** `primary`, `fallback`, `classifier`, `sidecar`, `compaction`, `workflow` or `utility`. */
        purpose: z.string(),
        /** Proves which endpoint the call goes to, for a key bound to one endpoint. */
        connectionFingerprint: z.string().optional(),
        /** Present when the Host can say which key the provider just refused. */
        credentialContextVersion: z.int().optional(),
        rejectedCredentialFingerprint: z.string().optional(),
        _meta: Meta,
      }),
      z.object({
        callId: z.string(),
        kind: z.literal('host_tool'),
        leaseId: z.string(),
        sessionId: z.string(),
        runId: z.string(),
        tool: z.string(),
        /**
         * The id the model's call carries, as `tool:before` / `tool:after` and
         * `permission.toolCallId` see it. A bridged call reads
         * `<outer id>:<toolName>`. Opaque; compare for equality only.
         * `callId` stays the key for `lease.complete`.
         */
        toolCallId: z.string().optional(),
        /** Present when a child Actor made this call (e.g. `/root/researcher`); absent on root Runs. */
        actorPath: z.string().optional(),
        /** The child Actor's turn id when `actorPath` is present. */
        actorTurnId: z.string().optional(),
        /** What the model passed, as its input schema describes. */
        input: z.record(z.string(), z.unknown()),
        sideEffect: SideEffect,
        _meta: Meta,
      }),
      /**
       * Asks what one call of a tool declared with `reviewFacts` would act on,
       * before the Auto reviewer judges it. Nothing runs. The Host waits a few
       * seconds at most, and a request nobody answers is judged from the
       * call's input alone. It is sent only while the client is connected.
       */
      z.object({
        callId: z.string(),
        kind: z.literal('host_tool_review'),
        leaseId: z.string(),
        sessionId: z.string(),
        runId: z.string(),
        tool: z.string(),
        /** What the model passed, as its input schema describes. */
        input: z.record(z.string(), z.unknown()),
        _meta: Meta,
      }),
    ]),
  },
  /**
   * Tells the client that a `host_tool` call already sent to it has ended at
   * the Host (the Run stopped, the call timed out, or its lease was revoked),
   * so the handler can stop work early. Best-effort and one-way.
   */
  'lease.cancel': {
    params: z.object({
      callId: z.string(),
      leaseId: z.string(),
      reason: z.enum(['run_stopped', 'timeout', 'lease_revoked']),
      _meta: Meta,
    }),
  },
} as const;

export type HostLeaseRequest = z.output<(typeof LEASE_NOTIFICATIONS)['lease.request']['params']>;
export type HostCredentialRequest = Extract<HostLeaseRequest, { readonly kind: 'credential' }>;
export type HostToolCall = Extract<HostLeaseRequest, { readonly kind: 'host_tool' }>;
export type HostToolReviewRequest = Extract<HostLeaseRequest, { readonly kind: 'host_tool_review' }>;
export type HostLeaseCancel = z.output<(typeof LEASE_NOTIFICATIONS)['lease.cancel']['params']>;
export type HostLeaseCancelReason = HostLeaseCancel['reason'];
