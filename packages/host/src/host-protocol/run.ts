/**
 * Inputs and Runs. An input is what a person or a service asks a Session to
 * work on; a Run is the work the Host does for it. Submitting an input is
 * accepted at once and answers with the input's state, not with its result:
 * the result is read from the Session view or from the Run.
 */
import { z } from 'zod/v4';
import {
  EPHEMERAL_CONTEXT_MAX_ENTRIES,
  EPHEMERAL_CONTEXT_MAX_IMAGES,
  EPHEMERAL_CONTEXT_TEXT_LIMIT,
  PROMPT_SPEC_ENVELOPE_MARKER,
  PROMPT_SPEC_KEY_PATTERN,
} from '@kodax-ai/coding';

import {
  HostPath, hostCommandParams, hostList, hostParams, hostResult, type HostMethodRegistry,
} from './schema.js';
import { BlobAttachment } from './blob.js';
import { SkillTarget } from './catalog.js';
import { RunLeases } from './lease.js';
import { PromptSpec, RunBudget, RunEndStatus, SessionRef } from './session.js';

/** Names a Run or an input that already exists. Looser than a new id, for the reason `SessionRef` is. */
const RunRef = z.string().min(1).max(256);
const InputRef = z.string().min(1).max(256);

/** An ephemeral image uploaded with `blob.begin({ ephemeral: true })` (`kodax/2` revision 12). */
export const EphemeralImageRef = z.strictObject({
  blobId: BlobAttachment.shape.blobId,
  name: z.string().regex(/\S/).max(256).optional(),
});

/** Untrusted per-turn reference data attached to one Run only; never persisted on a Session. */
export const EphemeralContextEntry = z.strictObject({
  key: z.string().regex(PROMPT_SPEC_KEY_PATTERN),
  /** Optional when `images` is provided; at least one of `text` or `images` is required. */
  text: z.string().regex(/\S/).max(EPHEMERAL_CONTEXT_TEXT_LIMIT).optional(),
  /** Run-scoped ephemeral images (`kodax/2` revision 12; <= 8 images total per Run). */
  images: z.array(EphemeralImageRef).min(1).max(EPHEMERAL_CONTEXT_MAX_IMAGES).optional(),
});

/** Per-Run application prompt customization (`kodax/2` rev 10 adds `ephemeral`, rev 12 adds `ephemeral[].images`). */
export const RunPromptSpec = z.strictObject({
  ...PromptSpec.shape,
  /** Per-turn untrusted reference snapshots (`{ key, text?, images? }`) for this Run only (<= 16 entries, <= 16,000 chars, <= 8 images total). */
  ephemeral: z.array(EphemeralContextEntry).max(EPHEMERAL_CONTEXT_MAX_ENTRIES).optional(),
}).superRefine((spec, ctx) => {
  if (!spec.ephemeral) return;
  const keys = new Set<string>();
  let totalText = 0;
  let totalImages = 0;
  for (let i = 0; i < spec.ephemeral.length; i += 1) {
    const entry = spec.ephemeral[i]!;
    if (keys.has(entry.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ephemeral', i, 'key'],
        message: `duplicate ephemeral key ${entry.key}`,
      });
    }
    keys.add(entry.key);
    if (entry.text === undefined && (entry.images === undefined || entry.images.length === 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ephemeral', i],
        message: 'ephemeral entry must include text, images, or both',
      });
    }
    if (entry.text !== undefined) {
      if (PROMPT_SPEC_ENVELOPE_MARKER.test(entry.text)) {
        ctx.addIssue({
          code: 'custom',
          path: ['ephemeral', i, 'text'],
          message: 'ephemeral text contains a Managed Run Context marker',
        });
      }
      totalText += entry.text.length;
    }
    if (entry.images !== undefined) {
      for (let j = 0; j < entry.images.length; j += 1) {
        const image = entry.images[j]!;
        if (image.name !== undefined && PROMPT_SPEC_ENVELOPE_MARKER.test(image.name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['ephemeral', i, 'images', j, 'name'],
            message: 'ephemeral image name contains a Managed Run Context marker',
          });
        }
        if (image.name !== undefined && /[\r\n\]]/.test(image.name)) {
          ctx.addIssue({
            code: 'custom',
            path: ['ephemeral', i, 'images', j, 'name'],
            message: 'ephemeral image name cannot contain line breaks or "]"',
          });
        }
      }
      totalImages += entry.images.length;
    }
  }
  if (totalText > EPHEMERAL_CONTEXT_TEXT_LIMIT) {
    ctx.addIssue({
      code: 'custom',
      path: ['ephemeral'],
      message: `ephemeral text totals ${totalText} characters; the limit is ${EPHEMERAL_CONTEXT_TEXT_LIMIT}`,
    });
  }
  if (totalImages > EPHEMERAL_CONTEXT_MAX_IMAGES) {
    ctx.addIssue({
      code: 'custom',
      path: ['ephemeral'],
      message: `ephemeral images total ${totalImages}; the limit is ${EPHEMERAL_CONTEXT_MAX_IMAGES}`,
    });
  }
});

/**
 * Where an input stands.
 *   queued    — waits for its turn; can still be withdrawn
 *   submitted — in the conversation; `runId` names the Run that works on it
 *   withdrawn — taken back before it was delivered
 *   dropped   — the Run it was meant for ended first; it never entered the conversation
 */
const Input = z.object({
  id: z.string(),
  state: z.enum(['queued', 'submitted', 'withdrawn', 'dropped']),
  runId: z.string().optional(),
  /** Present on a queued input that cannot start as things are. `code` says what is missing. */
  admissionError: z.object({ code: z.string(), message: z.string() }).optional(),
});

/** `steer` and `redirect` act on a Run in progress, so they name it in `targetRunId`. */
export const Delivery = z.enum(['immediate', 'after_turn', 'steer', 'redirect']);

/** Exact Skill binding verified against short-lived `skill.resolve` evidence (`kodax/2` revision 9). */
const SubmitSkill = z.strictObject({
  target: SkillTarget,
  evidence: z.string().min(1).max(256),
});

/** A file on the Host's own machine that the input refers to. */
export const LocalAttachment = z.strictObject({
  kind: z.enum(['image', 'file', 'video']),
  path: HostPath,
  mediaType: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(256).optional(),
  source: z.enum(['user-inline', 'clipboard', 'drag-drop', 'file-picker']).optional(),
  description: z.string().max(1024).optional(),
});

/** What was submitted, given back so it can be edited and sent again under a new id. */
const WithdrawnInput = z.object({
  id: z.string(),
  text: z.string(),
  delivery: z.string().optional(),
  targetRunId: z.string().optional(),
});

/**
 * How a Run ended. `status` and `effects` are separate facts: a Run can be
 * known to have failed while what it changed is not known.
 *   cancelled   — stopped before it did anything
 *   interrupted — stopped part-way: by a Stop, at its time limit (`time_limit`),
 *                 at its token limit (`token_limit`), with an unfinished provider
 *                 answer (`output_limit`), or because the Host ended;
 *                 `code` says which
 * A status of `unknown` means the Host cannot tell yet whether the Run ended;
 * a later read may answer with what happened.
 */
const RunOutcome = z.object({
  status: RunEndStatus,
  /** Whether what the Run changed outside the conversation is known. */
  effects: z.enum(['none', 'known', 'unknown']),
  /** Stable, for programs. More codes may be added. */
  code: z.string(),
  message: z.string().optional(),
  /** Why a failed Run failed. `detail` is the underlying reason as the provider or the system gave it. */
  failure: z.object({
    kind: z.string(),
    stage: z.string(),
    code: z.string(),
    safeMessage: z.string(),
    detail: z.string().optional(),
    skillName: z.string().optional(),
    retryAfterMs: z.number().optional(),
    /**
     * The same provider content rejection also ended the Session's previous Run,
     * so its history is the likely cause. A client may offer `session.recover`;
     * nothing is changed automatically.
     */
    historyRejected: z.literal(true).optional(),
    /** The id the provider gave its failed request, for the provider's support to look up. */
    providerRequestId: z.string().optional(),
    /** The HTTP status the provider answered with. */
    httpStatus: z.int().optional(),
  }).optional(),
  /**
   * The model's joined answer, including partial text on `output_limit`. It is cut at 64,000
   * characters; `finalTextTruncated` says so, and the Session's history holds
   * all of it. `run.list` leaves both out: read the Run for them.
   */
  finalText: z.string().optional(),
  finalTextTruncated: z.boolean().optional(),
  /**
   * How the task ended: `complete`, `blocked` when something stopped it before
   * it was done (a hook can), or `decide` when a person must choose.
   * `signalReason` says why, when there is a reason.
   */
  signal: z.enum(['complete', 'blocked', 'decide']).optional(),
  signalReason: z.string().optional(),
  /** The Run ended because it used all its turns (`maxIter`). */
  limitReached: z.boolean().optional(),
  /** What the whole Run used. Absent when a model call did not report it. */
  usage: z.object({
    inputTokens: z.number(),
    outputTokens: z.number(),
    totalTokens: z.number(),
    cachedReadTokens: z.number().optional(),
    cachedWriteTokens: z.number().optional(),
  }).optional(),
});

/**
 * Why a Run in progress does not go on:
 *   context — the context has no room for the next request (`run.recover` continues it)
 *   paused  — suspended at an atomic tool boundary by `run.pause` (`run.resume` continues it)
 *   handoff — suspended for human takeover (`interaction.respond` with `kind: "handoff"` continues it)
 * A client that does not know a kind shows the Run as waiting.
 */
export const RunWaiting = z.object({
  kind: z.string(),
  /** UTC milliseconds. */
  since: z.int().optional(),
  /** Why the Run was paused, requested human takeover, or blocked on context recovery. */
  reason: z.string().optional(),
  /** Sanitized diagnostic summary for context recovery waits. */
  detail: z.string().optional(),
  /** The pending `handoff` interaction id when `kind` is `"handoff"`. */
  interactionId: z.string().optional(),
  requiredTokens: z.int().nonnegative().optional(),
  availableTokens: z.int().nonnegative().optional(),
});

/** A Run is in progress until it has an `outcome`. Branch on that, not on `phase`. */
const Run = z.object({
  id: z.string(),
  sessionId: z.string(),
  /** What the Run is doing, for display. */
  phase: z.string(),
  /** The input the Run was started for, when it was started for one. */
  inputId: z.string().optional(),
  provider: z.string(),
  model: z.string().optional(),
  /** UTC milliseconds. */
  startedAt: z.int().optional(),
  endedAt: z.int().optional(),
  /**
   * Present once the Run was asked to stop, by a Stop or by the Host at the
   * Run's time limit. The Run has stopped when `outcome` says so.
   */
  stop: z.object({ requestedAt: z.int().optional(), confirmed: z.boolean() }).optional(),
  /** Present only while the Run has no `outcome` and is not asked to stop. */
  waiting: RunWaiting.optional(),
  outcome: RunOutcome.optional(),
});

const Done = hostResult({});

/** A schedule of a Session: at `next` it starts a turn of the Session with `prompt`. */
const Schedule = z.object({
  id: z.string(),
  prompt: z.string(),
  /** Five-field cron in the Host's local time; absent for a schedule that fires once. */
  cron: z.string().optional(),
  /** Epoch milliseconds of the next firing. */
  next: z.int(),
});

/** What a command answers: the Run it started, or what the Host did itself. */
const CommandAnswer = hostResult({
  /** The Run the command started. Absent when the Host finished the command itself. */
  run: Run.optional(),
  /** Whether a command the Host finished itself did what was asked. Absent with `run`: the outcome of the Run tells. */
  success: z.boolean().optional(),
  /** What the command says to the person. */
  message: z.string().optional(),
});

export const RUN_METHODS = {
  /**
   * The input's id is the `requestId`, so a client that lost the answer reads
   * `input.get` under the id it sent. The Host deduplicates the same input
   * within its Session while the acceptance record is retained.
   *
   * `budget` and `prompt` are for the Run of this input alone. They narrow
   * what the Session allows and cannot widen it. An input that carries either
   * starts a Run of its own: it is not joined with other waiting inputs, and
   * it cannot `steer`, because a steer joins a Run that is already working.
   */
  'input.submit': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      /** Required non-empty text when `skill` is omitted; optional pure-data arguments when `skill` is set. */
      text: z.string().optional(),
      delivery: Delivery.optional(),
      targetRunId: RunRef.optional(),
      localAttachments: z.array(LocalAttachment).min(1).max(32).optional(),
      /** Images the Session holds, uploaded with `blob.*`. */
      attachments: z.array(BlobAttachment).min(1).max(32).optional(),
      budget: RunBudget.optional(),
      /**
       * Read by the model after the entries of the Session. An entry may not
       * reuse a key of the Session. `context` entries hold for this Run and the
       * next Run tells the model they are no longer available; `ephemeral`
       * entries (`kodax/2` revision 10; `images` in revision 12) use unified
       * Run-start projection onto the opening user turn (with ACP CLI-bridge
       * fallback to `ephemeralSuffix`) and are never persisted in history.
       */
      prompt: RunPromptSpec.optional(),
      leases: RunLeases.optional(),
      /** Exact Skill invocation bound to short-lived `skill.resolve` evidence (`kodax/2` revision 9). */
      skill: SubmitSkill.optional(),
    }).superRefine((params, ctx) => {
      if (params.skill === undefined) {
        if (typeof params.text !== 'string' || !/\S/.test(params.text)) {
          ctx.addIssue({
            code: 'custom',
            path: ['text'],
            message: 'text must be a non-empty string when skill is omitted.',
          });
        }
        return;
      }
      if (params.delivery !== undefined && params.delivery !== 'immediate') {
        ctx.addIssue({
          code: 'custom',
          path: ['delivery'],
          message: 'skill submissions only support immediate delivery (omit delivery or pass "immediate").',
        });
      }
      if (params.targetRunId !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['targetRunId'],
          message: 'skill submissions cannot specify targetRunId.',
        });
      }
    }),
    restricted: { localAttachments: 'local', budget: 'trusted', prompt: 'trusted', leases: 'trusted' },
    result: hostResult({ input: Input }),
  },
  /** One input, by the id its client chose, and what became of it. */
  'input.get': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ sessionId: SessionRef, inputId: InputRef }),
    result: hostResult({ input: Input }),
  },
  /** Takes back a queued input. Sent again, it answers the same. */
  'input.withdraw': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ sessionId: SessionRef, inputId: InputRef }),
    result: hostResult({ input: WithdrawnInput }),
    localResult: hostResult({
      input: WithdrawnInput.extend({ localAttachments: z.array(LocalAttachment).optional() }),
    }),
  },

  /** One Run and how it stands or ended. */
  'run.get': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ runId: RunRef }),
    result: hostResult({ run: Run }),
  },
  /** The Runs of a Session, the newest first. */
  'run.list': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({
      sessionId: SessionRef,
      limit: z.int().min(1).max(200).optional(),
      cursor: z.string().min(1).max(256).optional(),
    }),
    result: hostList(Run),
  },
  /**
   * Answers once the Run has an outcome. Fails with `timeout` when `timeoutMs`
   * passes first; the Run goes on, and asking again is safe.
   */
  'run.wait': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ runId: RunRef, timeoutMs: z.int().min(0).max(60_000).optional() }),
    result: hostResult({ run: Run }),
  },
  /** Asks the Run to stop. The answer says the request was recorded; the Run's `outcome` says how it ended. */
  'run.stop': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ runId: RunRef }),
    result: Done,
  },
  /**
   * Asks an active Run to suspend at the next atomic tool boundary without
   * aborting in-flight tool work. Once suspended, the Run reports
   * `waiting.kind = "paused"` and survives Host restarts until `run.resume` or
   * `run.stop`.
   */
  'run.pause': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      runId: RunRef,
      /** Optional human-readable pause reason shown in `run.waiting.reason`. */
      reason: z.string().max(1024).optional(),
    }),
    result: hostResult({ run: Run }),
  },
  /**
   * Resumes a Run suspended in `waiting.kind = "paused"`, optionally appending a
   * human note and latest image attachments into the next turn before continuing
   * from its durable checkpoint.
   */
  'run.resume': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      runId: RunRef,
      /** Optional note describing what the person did before handing control back. */
      note: z.string().max(16_384).optional(),
      /** Latest images uploaded with `blob.*`. */
      attachments: z.array(BlobAttachment).min(1).max(8).optional(),
      /** Latest files on the Host's own machine. Only owner may send it. */
      localAttachments: z.array(LocalAttachment).min(1).max(8).optional(),
      leases: RunLeases.optional(),
    }),
    restricted: { localAttachments: 'local', leases: 'trusted' },
    result: hostResult({ run: Run }),
  },
  /**
   * Runs one tool a person named, without asking the model. The tool passes
   * the permission checks a tool the model calls passes, and what it did
   * enters the conversation. The `requestId` is the id of the input, as for
   * `input.submit`: sent again, it answers with the Run it started. A tool the
   * Host does not have, or one that was refused, is a Run that failed. The
   * request itself fails with `conflict` while the Session is running.
   */
  'run.startTool': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      /** The tool, by the name the Host knows it under. */
      tool: z.string().regex(/\S/).max(256),
      input: z.record(z.string(), z.unknown()),
      /** What the person typed. It is their message in the conversation. */
      text: z.string().regex(/\S/),
      leases: RunLeases.optional(),
    }),
    restricted: { leases: 'trusted' },
    result: hostResult({ run: Run }),
  },
  /**
   * Runs a command under the name `command.list` gives it, as a person does
   * who types `/name args`. A command that works through the model or a tool
   * starts a Run and is answered with it. A command the Host finishes itself
   * is answered with `success`. The Session must not be at work, because the
   * command acts on it; `help` as the first of `args` only asks what the
   * command is for and is answered at any time. Fails with `not_found` when no
   * command a person may run has the name.
   */
  'command.execute': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      name: z.string().regex(/\S/).max(256),
      /** What the person typed after the name, word by word. */
      args: z.array(z.string()).optional(),
      leases: RunLeases.optional(),
    }),
    restricted: { leases: 'trusted' },
    result: CommandAnswer,
  },
  /**
   * Reviews the changes in the Session's project, as a person does who types
   * `/review args`. `args` choose what to compare, such as `--staged`,
   * `base` or a commit, and how: `--lean` for a short review, `--workflow`
   * for one split among several agents, and words after `--` for what to
   * look at. A review starts a Run. With no changes to review, or `args` it
   * cannot read, the Host answers with `success` and a `message` instead.
   * The Session must not be at work.
   */
  'review.start': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      /** What the person typed after `/review`, word by word. */
      args: z.array(z.string()).optional(),
      leases: RunLeases.optional(),
    }),
    restricted: { leases: 'trusted' },
    result: CommandAnswer,
  },
  /**
   * Has the model add KodaX's guidance for small, focused changes to the
   * project's AGENTS.md where it is missing, as a person does who types
   * `/agents lean`. The model may edit AGENTS.md. Starts a Run. Without an
   * AGENTS.md the Host answers with `success` false and a `message`. The
   * Session must not be at work.
   */
  'agent.reviewLean': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ sessionId: SessionRef, leases: RunLeases.optional() }),
    restricted: { leases: 'trusted' },
    result: CommandAnswer,
  },
  /**
   * Continues a Run that stopped part-way at a point it can go on from, which
   * is where a Host that shuts down leaves the Run it was working on. Such a
   * Run has the phase `recovering` and no outcome. Only who started the Run may
   * continue it. Safe to send for any Run: one that is not waiting to be
   * continued is answered as it stands. Fails with `conflict` while a waiting
   * Run cannot go on: the Host that runs it is still at work, or the
   * conversation moved on since it stopped.
   */
  'run.recover': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ runId: RunRef, leases: RunLeases.optional() }),
    restricted: { leases: 'trusted' },
    result: hostResult({ run: Run }),
  },
  /**
   * Stops everything the Session is doing, provided `ifRunId` is still its
   * current Run: a Stop that arrives late must not end work started after it.
   * A Stop that names a Run which already ended is refused with `conflict` and
   * reason `stale_run`; the client reads the Session again instead of retrying.
   */
  'session.cancel': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ sessionId: SessionRef, ifRunId: RunRef }),
    result: Done,
  },
  /**
   * Stops the Session's background work, which outlives a Stop of its turn.
   * With `shellId`, only that command from the view's `backgroundShells`;
   * without, every background command and every child Agent still at work.
   * What the stopped Agents report waits for the user's next input. Work that
   * already ended is left as it is, so sending this again is harmless;
   * `stopped` counts only what this request asked to stop.
   */
  'session.background.stop': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ sessionId: SessionRef, shellId: z.string().min(1).max(64).optional() }),
    result: hostResult({ stopped: z.int().nonnegative() }),
  },
  /**
   * Starts a turn of the Session later: on `cron`, or once after
   * `delaySeconds`. Give exactly one. A turn the schedule starts acts for the
   * caller. Schedules fire only while the Host runs; one missed while it was
   * down fires once when it starts. Refused with `schedule_invalid` and a
   * message saying why. Never resent: a second create is a second schedule.
   */
  'schedule.create': {
    primitive: 'command',
    resend: 'never',
    plane: 'data',
    params: hostCommandParams({
      sessionId: SessionRef,
      prompt: z.string().min(1).max(10_000),
      cron: z.string().min(1).max(256).optional(),
      delaySeconds: z.int().min(60).optional(),
    }),
    result: hostResult({ schedule: Schedule }),
  },
  'schedule.list': {
    primitive: 'query',
    plane: 'data',
    params: hostParams({ sessionId: SessionRef }),
    result: hostList(Schedule),
  },
  /** `deleted` is false when the Session has no such schedule. */
  'schedule.delete': {
    primitive: 'command',
    resend: 'auto',
    plane: 'data',
    params: hostCommandParams({ sessionId: SessionRef, scheduleId: z.string().min(1).max(64) }),
    result: hostResult({ deleted: z.boolean() }),
  },
} as const satisfies HostMethodRegistry;
