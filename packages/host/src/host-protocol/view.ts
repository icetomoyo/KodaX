/**
 * The live view of a Session: what a client shows while it is attached. A
 * client subscribes under an id it chooses, is answered with the whole view,
 * and from then on receives only the changes (`view-sync.ts` computes and
 * applies them).
 *
 * How an item is represented depends on that item alone. Its text has a fixed
 * cap; a longer text is sent as its end together with the full length, and
 * `item.read` pages through all of it. So an item that did not change is never
 * sent again because another one grew.
 *
 * Values a client only shows, such as an item's `type` or a tool's `status`,
 * are open strings. A client that does not know an item type shows its text.
 *
 * The Host document is the other kind of view: what a client shows beside its
 * Sessions. It is subscribed, answered and patched the same way.
 */
import { z } from 'zod/v4';

import { FileChange, Interaction, LocalInteraction } from './interaction.js';
import { Delivery, RunWaiting } from './run.js';
import { HostId, hostParams, hostResult, type HostMethodRegistry } from './schema.js';
import { LocalSession, Session, SessionRef } from './session.js';
import { Settings } from './settings.js';
import type { ViewOp } from './view-sync.js';
import { WorkflowSummary } from './workflow.js';

/**
 * Item ids are opaque and longer than other ids: the Host builds them from the
 * ids of the Session, the output and the provider's tool call.
 */
export const ItemId = z.string().min(1).max(512);

const Attachment = z.object({
  kind: z.string(),
  /** Reads the bytes with `blob.read`. */
  blobId: z.string(),
  mediaType: z.string().optional(),
  width: z.int().optional(),
  height: z.int().optional(),
  sha256: z.string().optional(),
});

const ToolCall = z.object({
  callId: z.string(),
  name: z.string(),
  /** A client that does not know a status goes by the item's `state`. */
  status: z.string(),
  /** The start of the input when `inputTotal` is present, otherwise all of it. */
  inputText: z.string().optional(),
  /** UTF-16 units in the whole input. */
  inputTotal: z.int().optional(),
  /** The item's `text` is a shortened output and the Host kept the complete one; `item.read` returns it. */
  outputSaved: z.boolean().optional(),
  /** What a file tool changed, once it ran. A client that shows no diffs ignores it. */
  change: FileChange.optional(),
  progress: z.string().optional(),
  progressValue: z.number().optional(),
  progressTotal: z.number().positive().optional(),
  startedAt: z.int().optional(),
  endedAt: z.int().optional(),
});

export const ViewItem = z.object({
  id: z.string(),
  type: z.string(),
  /** A live item may still change. A settled one changes only when history is rewritten. */
  state: z.enum(['live', 'settled']),
  /** The end of the text when `textTotal` is present, otherwise all of it. */
  text: z.string(),
  /** UTF-16 units in the whole text. */
  textTotal: z.int().optional(),
  at: z.int().optional(),
  /**
   * Thinking only: when it ended, and `at` when it began. Absent while it goes on,
   * and on thinking the Host rebuilt from history after a restart.
   */
  endedAt: z.int().optional(),
  runId: z.string().optional(),
  /** The accepted inputs a user item stands for, the first one leading. */
  inputIds: z.array(z.string()).optional(),
  attachments: z.array(Attachment).optional(),
  tool: ToolCall.optional(),
  /**
   * What a notice the Host wrote is about, so a client can show it its own way:
   * `retry` (a rate limit, a wait or a stream recovery), `compaction`, or `output`.
   * `code` is an open structured identifier (such as `output_limit_continuing`, `output_limit_exhausted`, `rate_limit`,
   * `network`, `provider_declined`, `compaction`). A client that does not know a
   * kind or code shows the text. A `compaction` notice carries the context size
   * after it, and before it when the compaction reported that.
   */
  notice: z.object({
    kind: z.string(),
    code: z.string().min(1).max(64).optional(),
    tokensBefore: z.int().nonnegative().optional(),
    tokensAfter: z.int().nonnegative().optional(),
  }).optional(),
  /**
   * The report of a task the Session handed off, a child Agent (`child_task`)
   * or a workflow (`workflow`). The report is the item's `text`. `status` is
   * `completed`, `failed`, `cancelled`, or `unknown` for an old report that did
   * not say; a client that does not know a status shows the text.
   */
  task: z.object({
    source: z.string(),
    status: z.string(),
    taskId: z.string().optional(),
    /** The workflow Run the report came from. */
    runId: z.string().optional(),
    title: z.string().optional(),
  }).optional(),
});

/** The owner on the Host's machine also gets where each attachment is, and the file a tool changed. */
export const LocalViewItem = ViewItem.extend({
  attachments: z.array(Attachment.extend({ path: z.string() })).optional(),
  tool: ToolCall.extend({ change: FileChange.extend({ hostPath: z.string() }).optional() }).optional(),
});

const Run = z.object({
  stage: z.string().optional(),
  stageChangedAt: z.string().optional(),
  id: z.string(),
  phase: z.string(),
  provider: z.string(),
  model: z.string().optional(),
  error: z.string().optional(),
  /** What the Run waits for, as `run.get` says. */
  waiting: RunWaiting.optional(),
});

const BackgroundShell = z.object({
  id: z.string(),
  command: z.string(),
  startedAt: z.int(),
  /** Lifecycle status; absent in older snapshots reads as `running`. */
  status: z.enum(['running', 'done', 'failed', 'stopped']).optional(),
  exitCode: z.int().optional(),
  /** Epoch milliseconds when the command ended; absent while running. */
  endedAt: z.int().optional(),
  monitor: z.literal(true).optional(),
});

const QueuedInput = z.object({
  id: z.string(),
  /** A preview. Withdrawing the input returns its whole text. */
  text: z.string(),
  enqueuedAt: z.int(),
  /** As the input was submitted; `immediate` when it named none. */
  delivery: Delivery,
  admissionError: z.object({ code: z.string(), message: z.string() }).optional(),
});

const ContextBudget = z.object({
  scope: z.string(),
  provider: z.string(),
  model: z.string(),
  contextWindow: z.number(),
  reservedResponseTokens: z.number(),
  reservedMemoryTokens: z.number().optional(),
  contextId: z.string().optional(),
  compaction: z.object({
    enabled: z.boolean(),
    triggerPercent: z.number(),
    absoluteTriggerTokens: z.number().optional(),
    triggerTokens: z.number().optional(),
    physicalCapacityTokens: z.number().optional(),
  }),
});

/** Progress of the latest Run. None of it is saved as conversation history. */
const Activity = z.object({
  state: z.string().optional(),
  retryAt: z.number().optional(),
  /** Active provider retry status; present only while a retry is actually scheduled (`1 <= attempt < maxAttempts`). */
  providerRetry: z.object({
    attempt: z.int(),
    maxAttempts: z.int(),
    delayMs: z.number(),
    errorClass: z.string(),
    httpStatus: z.int().optional(),
    retryAfterMs: z.number().optional(),
  }).optional(),
  toolNames: z.array(z.string()).optional(),
  parallelCount: z.number().optional(),
  startedAt: z.number().optional(),
  elapsedMs: z.number().optional(),
  runId: z.string(),
  reasoning: z.object({
    providerRequestId: z.string().optional(),
    provider: z.string(),
    model: z.string(),
    requestedEffort: z.string(),
    sentEffort: z.string().optional(),
    verified: z.boolean(),
    fallbacks: z.array(z.object({ effort: z.string().optional(), reason: z.string() })),
  }).optional(),
  /** What the provider is sending right now: `kind` is `thinking` or `tool-input`. */
  streaming: z.object({
    kind: z.string(),
    providerRequestId: z.string(),
    itemId: z.string().optional(),
    toolName: z.string().optional(),
    callId: z.string().optional(),
    charCount: z.number().optional(),
    estimatedTokenCount: z.number().optional(),
  }).optional(),
  contextBudget: ContextBudget.optional(),
  costReport: z.string().optional(),
  children: z.array(z.object({
    id: z.string(),
    label: z.string(),
    source: z.string(),
    kind: z.string(),
    detail: z.string(),
    status: z.string(),
    startedAt: z.int(),
  })).optional(),
  managedTask: z.object({
    childFanoutClass: z.string().optional(),
    harnessProfile: z.string().optional(),
    globalWorkBudget: z.number().optional(),
    budgetUsage: z.number().optional(),
    budgetApprovalRequired: z.boolean().optional(),
    phase: z.string().optional(),
    workerId: z.string().optional(),
    workerTitle: z.string().optional(),
    breadcrumb: z.string().optional(),
    expandedBreadcrumb: z.string().optional(),
    round: z.number().optional(),
    maximumRounds: z.number().optional(),
    fanoutCount: z.number().optional(),
  }).optional(),
  compacting: z.boolean().optional(),
  compactionFailure: z.object({
    count: z.int().nonnegative(),
    circuitOpen: z.boolean(),
    reason: z.string().optional(),
  }).optional(),
  iteration: z.object({ current: z.number(), maximum: z.number() }).optional(),
  context: z.object({ tokenCount: z.number(), tokenSource: z.string(), scope: z.string() }).optional(),
  parentContextTokens: z.number().optional(),
  usage: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    totalTokens: z.number(),
    cacheReadTokens: z.number().optional(),
    cacheWriteTokens: z.number().optional(),
    thoughtTokens: z.number().optional(),
  }).optional(),
  /** Output tokens the Run's model requests have returned so far, its workers' included. `usage` is the latest request's. */
  receivedTokens: z.number().optional(),
  todos: z.array(z.object({
    id: z.string(),
    subject: z.string(),
    status: z.string(),
    description: z.string().optional(),
    owner: z.string().optional(),
    note: z.string().optional(),
    activeForm: z.string().optional(),
  })).optional(),
});

/** Whether shell commands in this Session ran sandboxed the last time one ran. */
export const Sandbox = z.object({
  state: z.string(),
  backend: z.string().optional(),
  policyId: z.string().optional(),
  reason: z.string().optional(),
  execution: z.string().optional(),
});

/** The directories the sandbox lost read access to are paths on the Host. */
export const LocalSandbox = Sandbox.extend({ degradedReadRoots: z.array(z.string()).optional() });

/**
 * The top-level keys of a Session view. A `set` operation carries exactly one
 * of them, so this is also the list of what a patch may change besides items.
 * A later revision adds keys here; an older client keeps and ignores them.
 */
const SESSION_VIEW_KEYS = {
  /** The Session as `session.get` returns it, so a client sees it enter, stall in and leave quarantine. */
  session: Session,
  runs: z.array(Run),
  queue: z.array(QueuedInput),
  /**
   * Notices of background work, schedules or other Sessions that have not
   * reached a turn. `held.reason` says why none starts now: `stop` (the user
   * stopped a turn; the Session's own work waits for their next input),
   * `limit` (too many turns ran without the user; their next input releases
   * the rest) or `client` (`waitingFor` names what a client must lend). A
   * client that does not know a reason shows the notices as held.
   */
  wake: z.object({
    pending: z.int().nonnegative(),
    held: z.object({ reason: z.string(), waitingFor: z.string().optional() }).optional(),
  }).optional(),
  /**
   * Shell commands started in the background that are still running. They
   * outlive the turn that started them; `session.background.stop` stops them.
   */
  backgroundShells: z.array(BackgroundShell).optional(),
  /** What the Session waits for a person to answer. */
  interactions: z.array(Interaction),
  /** What is in effect for the Session: its own choices, and the Host's default where it made none. */
  settings: Settings,
  activity: Activity.optional(),
  contextBudget: ContextBudget.optional(),
  parentContextTokens: z.number().optional(),
  /** A short next-prompt suggestion for the input box after a completed Run. */
  suggestion: z.object({ text: z.string(), runId: z.string() }).optional(),
  sandbox: Sandbox.optional(),
  /** The workflows the Session started, newest first, at most 50. Older ones are read with `workflow.list`. */
  workflows: z.array(WorkflowSummary),
};

const LOCAL_SESSION_VIEW_KEYS = {
  ...SESSION_VIEW_KEYS,
  session: LocalSession,
  interactions: z.array(LocalInteraction),
  sandbox: LocalSandbox.optional(),
  /** The owner also gets the file each command writes its output to. */
  backgroundShells: z.array(BackgroundShell.extend({ outputFile: z.string() })).optional(),
};

/**
 * Everything the Host sends about one kind of view, built from its item and
 * its keys. The Host passes what it sends through these, so a field the
 * contract does not name never leaves, inside a snapshot or inside a patch.
 */
function viewDocument<Item extends z.ZodType, Keys extends Readonly<Record<string, z.ZodType>>>(item: Item, keys: Keys) {
  const view = z.object({ items: z.array(item), ...keys });
  const op = z.union([
    z.object({ op: z.literal('item.put'), item, before: z.string().optional() }),
    z.object({ op: z.literal('item.remove'), id: z.string() }),
    z.object({ op: z.literal('item.append'), id: z.string(), field: z.literal('text'), text: z.string() }),
    ...Object.entries(keys).map(([key, value]) => z.object({
      op: z.literal('set'),
      key: z.literal(key),
      value: value.optional(),
    })),
  ]);
  /** Where the copy stands: a patch applies only to the snapshot or patch numbered right before it. */
  const position = { subscriptionId: HostId, epoch: z.string().min(1), seq: z.int().min(0) };
  return {
    view,
    snapshot: hostResult({ ...position, snapshot: view }),
    patch: hostResult({ ...position, ops: z.array(op) }),
  };
}

/** `incidentId` names an `internal` end in the Host log, as on an `internal` error. */
const ViewClosed = hostResult({ subscriptionId: HostId, reason: z.string(), incidentId: z.string().optional() });

const shared = viewDocument(ViewItem, SESSION_VIEW_KEYS);
const local = viewDocument(LocalViewItem, LOCAL_SESSION_VIEW_KEYS);

/**
 * The keys of the Host document. It has no items. The Host reads it again when
 * a Session is created, archived, restored or deleted, when a Run starts,
 * changes phase or ends, and when an interaction opens or settles, at most
 * once a second.
 */
const HOST_DOCUMENT_KEYS = {
  /** The newest Sessions that are not archived, at most 50, as `session.list` returns them. It reads the rest. */
  sessions: z.array(Session),
  /** The Runs that have not ended, in every Session, and the phase each is in. */
  runs: z.array(z.object({ id: z.string(), sessionId: z.string(), phase: z.string() })),
  /** What any Session waits for a person to answer. */
  interactions: z.array(Interaction),
};

const LOCAL_HOST_DOCUMENT_KEYS = {
  ...HOST_DOCUMENT_KEYS,
  sessions: z.array(LocalSession),
  interactions: z.array(LocalInteraction),
};

const hostShared = viewDocument(z.never(), HOST_DOCUMENT_KEYS);
const hostLocal = viewDocument(z.never(), LOCAL_HOST_DOCUMENT_KEYS);

export const HostDocument = hostShared.view;
export const LocalHostDocument = hostLocal.view;
export type HostDocument = z.output<typeof HostDocument>;
export type LocalHostDocument = z.output<typeof LocalHostDocument>;

const ACTOR_VIEW_KEYS = {
  actor: z.object({
    path: z.string(),
    taskName: z.string(),
    kind: z.string(),
    state: z.string(),
    parentPath: z.string().optional(),
    createdAt: z.int(),
    updatedAt: z.int(),
  }),
  status: z.enum(['running', 'done', 'failed', 'stopped']),
  activeTurnId: z.string().optional(),
};

const actorShared = viewDocument(ViewItem, ACTOR_VIEW_KEYS);
const actorLocal = viewDocument(LocalViewItem, ACTOR_VIEW_KEYS);

export const ActorView = actorShared.view;
export const LocalActorView = actorLocal.view;
export type ActorView = z.output<typeof ActorView>;
export type LocalActorView = z.output<typeof LocalActorView>;

export const SessionView = shared.view;
export const LocalSessionView = local.view;

export type ViewItem = z.output<typeof ViewItem>;
export type SessionView = z.output<typeof SessionView>;
/** What the owner on the Host's own machine holds: the view, plus Host paths. */
export type LocalViewItem = z.output<typeof LocalViewItem>;
export type LocalSessionView = z.output<typeof LocalSessionView>;

/** The whole view at one position: the answer to subscribing, and the body of `view.reset`. */
export type ViewSnapshot = z.output<typeof shared.snapshot>;

/** A patch as a client reads it: a key or an operation it does not know is not an error. */
export interface ViewPatch {
  readonly subscriptionId: string;
  readonly epoch: string;
  readonly seq: number;
  readonly ops: readonly ViewOp<ViewItem>[];
}

export const VIEW_METHODS = {
  /**
   * Returns the current view and streams changes through `view.patch`. In a Session view, a running tool's
   * `tool.progress` is its latest progress message. Optional `tool.progressValue` and `tool.progressTotal`
   * give the reported amount and positive total in the same units. All three disappear when the tool settles.
   */
  'view.subscribe': {
    primitive: 'subscription',
    plane: 'data',
    params: hostParams({
      /** Chosen by the client, so it can end a subscription whose answer it never received. */
      subscriptionId: HostId,
      target: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('session'), sessionId: SessionRef }),
        z.strictObject({ kind: z.literal('host') }),
        z.strictObject({ kind: z.literal('actor'), sessionId: SessionRef, actorPath: z.string().min(1).max(1024) }),
      ]),
    }),
    result: z.union([shared.snapshot, hostShared.snapshot, actorShared.snapshot]),
    localResult: z.union([local.snapshot, hostLocal.snapshot, actorLocal.snapshot]),
  },
  /** Succeeds whether or not the subscription still exists. */
  'view.unsubscribe': {
    primitive: 'subscription',
    plane: 'data',
    params: hostParams({ subscriptionId: HostId }),
    result: hostResult({}),
  },
  /** The whole of one item of a Session's view, a page at a time. */
  'item.read': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({
      sessionId: SessionRef,
      itemId: ItemId,
      /** `text` when absent. `output` is the complete output a tool item's `outputSaved` announces. */
      part: z.enum(['text', 'input', 'output']).optional(),
      /** From a previous page of the same part. Absent for the first page. */
      cursor: z.string().min(1).max(512).optional(),
    }),
    result: hostResult({
      text: z.string(),
      /** UTF-16 units in the whole part. */
      total: z.int(),
      nextCursor: z.string().optional(),
    }),
  },
} as const satisfies HostMethodRegistry;

/**
 * What the Host sends on its own after a subscription. A client never calls
 * these, so they are not in the method table. `localParams` is what a role
 * that reaches the local plane is sent instead.
 */
export const VIEW_NOTIFICATIONS = {
  /** The changes since the previous position. */
  'view.patch': {
    params: z.union([shared.patch, hostShared.patch, actorShared.patch]),
    localParams: z.union([local.patch, hostLocal.patch, actorLocal.patch]),
  },
  /** The whole view again, in a new epoch: the Host restarted, or the Session was rewound or moved to another branch. */
  'view.reset': {
    params: z.union([shared.snapshot, hostShared.snapshot, actorShared.snapshot]),
    localParams: z.union([local.snapshot, hostLocal.snapshot, actorLocal.snapshot]),
  },
  /** The Host ended the subscription, for example because the Session is gone. The client may subscribe again. */
  'view.closed': { params: ViewClosed, localParams: ViewClosed },
} as const;
