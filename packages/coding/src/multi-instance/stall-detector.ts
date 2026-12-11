/**
 * FEATURE_178 (v0.7.42) — L1 stall detector (anti-loop, rule-based).
 *
 * Two-tier classifier (L1 here, L2 in stall-sidecar): detects exact repeats,
 * alternating cycles (period 2-4), consecutive same-tool errors, and semantic
 * repository-inspection probe loops since the last progress boundary.
 * Envelope format is pinned by `benchmark/datasets/feature-178-stall-sidecar/cases.ts`.
 * Killswitch: `KODAX_STALL_DETECT=0` returns a no-op shim. Pure in-memory ring buffer.
 */

import { REPO_EXPLORER_TOOL_NAMES } from '../construction/builtin-agents.js';
import type { ToolSideEffect } from '../tools/side-effect.js';

/**
 * Killswitch: when this env var is exactly the string '0', the detector
 * is disabled entirely (factory returns a no-op shim). Any other value —
 * including unset — enables the detector. This convention is the inverse
 * of F177's `KODAX_READ_DEDUP_KILLSWITCH=1` (which disables on '1')
 * because the stall detector is opt-OUT (enabled by default).
 */
const KILLSWITCH_ENV = 'KODAX_STALL_DETECT';

export interface StallDetectorOptions {
  /**
   * How many recent tool-use events to keep in the ring buffer. Default
   * 20 — empirically large enough to catch a 3-repeat across a few
   * intervening tool calls, small enough to bound memory and prevent a
   * day-long task from carrying ancient history.
   */
  readonly windowSize?: number;

  /**
   * Override the killswitch decision (test-only escape from env-var
   * reading). When unset, reads `process.env.KODAX_STALL_DETECT`.
   */
  readonly disabled?: boolean;

  /**
   * Number of consecutive repository-inspection probes with varied inputs
   * that should ask the L2 sidecar to check for a semantic loop. Default 8.
   * Any non-probe tool starts a fresh family epoch.
   */
  readonly probeFamilyThreshold?: number;

  /**
   * Soft threshold for high-diversity unique read-only exploration
   * (`distinctRatio >= 0.75` and zero cache hits). Defaults to `20` when
   * `probeFamilyThreshold` is not explicitly overridden.
   */
  readonly highDiversityProbeFamilyThreshold?: number;

  /**
   * Whether the active run has external-mutation write tools available.
   * Accepts a boolean or lazy predicate; when `false`, `probe_family` envelopes
   * include `write_tools_available=false` so L2 sidecar has explicit read-only context.
   */
  readonly hasWriteTools?: boolean | (() => boolean);

  /**
   * Declared side effect of a tool by name. A tool that declares an effect
   * outside the session (files, shell, network) is a progress boundary, so
   * an embedder's own action tools count the same as the built-in edits.
   */
  readonly sideEffectOf?: (toolName: string) => ToolSideEffect | undefined;
}

export type StallReason =
  | 'exact_repeat'
  | 'probe_family'
  | 'cycle'
  | 'consecutive_errors';

export type StallDeterministicAction = 'block' | 'end_run';

export type StallSignal =
  | { readonly kind: 'no_stall' }
  | {
      readonly kind: 'stall';
      /** Tool name that triggered the rule (e.g. 'read'). */
      readonly toolName: string;
      /** Stringified input as-seen (same hash as comparison key). */
      readonly inputJson: string;
      /** How many times the (toolName, inputJson) pair appears in the window. */
      readonly occurrenceCount: number;
      /** How many of those occurrences carried `cacheHit=true`. */
      readonly cacheHitCount: number;
      /** Semantic family that fired even though exact inputs differed. */
      readonly probeFamily?: 'repository-inspection';
      /** Specific L1 rule that triggered the signal. */
      readonly stallReason?: StallReason;
      /**
       * When set, L1 deterministically enforces a hard block or immediate
       * run circuit-break without waiting for L2 sidecar approval.
       */
      readonly deterministicAction?: StallDeterministicAction;
      /** Distinct calls belonging to a detected period 2-4 cycle. */
      readonly cycleCalls?: readonly {
        readonly toolName: string;
        readonly inputJson: string;
      }[];
      /**
       * The 1-based turn indices (relative to detector creation) where
       * each occurrence was recorded. Stable for sidecar prompts.
       */
      readonly turns: readonly number[];
      /**
       * The pre-rendered signal envelope string the sidecar's user
       * message will prefix. Format pinned by the F178 eval contract:
       *   `[Stall detector signal]\ntool=<name> input=<json> ` +
       *   `occurrence_count=<n> cache_hit_count=<m> turns=[t1,t2,t3]`
       */
      readonly envelope: string;
    };

export interface StallDetector {
  /**
   * Record a tool_use observed in the current task. Returns the L1
   * verdict synchronously.
   */
  recordToolUse(
    toolName: string,
    input: unknown,
    cacheHit?: boolean,
    callId?: string,
  ): StallSignal;

  /**
   * Record the settled result of a previously recorded tool_use.
   * Failed calls (`isError: true`) never count as a progress boundary
   * (revoking any prospective boundary set at `recordToolUse` time).
   */
  recordToolResult(callId: string, isError: boolean): StallSignal;

  /**
   * Remove a previously recorded tool_use that was blocked by `beforeTool`
   * and never executed, preventing self-blocked attempts from inflating
   * `exact_repeat` or `consecutive_errors` windows.
   */
  retractToolUse(callId: string): void;

  /**
   * Record the settled outcome of an isolated entry tool (such as `script_exec`)
   * without adding it to the main ring buffer (avoids double-counting with its
   * leaf tool calls). Tracks consecutive failures only and resets on success.
   */
  recordIsolatedToolOutcome(
    toolName: string,
    input: unknown,
    isError: boolean,
  ): StallSignal;

  /**
   * Did this call change something outside the conversation (a repair, an
   * action)? Repeats are counted only since the last such call by a
   * different call, and a delayed nudge about earlier calls is dropped.
   */
  isProgressBoundary(toolName: string, input: unknown): boolean;

  /**
   * Drop all recorded history. Called by the compaction post-hook.
   */
  reset(): void;

  /** Test/diagnostic accessor. */
  size(): number;
}

interface RecordedEvent {
  readonly callId?: string;
  readonly toolName: string;
  readonly inputJson: string;
  readonly cacheHit: boolean;
  readonly turn: number;
  readonly probeFamily?: 'repository-inspection';
  boundary: boolean;
  isError: boolean;
  settled: boolean;
}

const VOLATILE_INPUT_KEYS = new Set([
  'elapsedMs',
  'durationMs',
  'timestamp',
  'cellId',
  'callId',
  'seq',
  'sequence',
  'requestId',
  'turnId',
]);

function stripVolatileMetadata(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripVolatileMetadata);
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (VOLATILE_INPUT_KEYS.has(key)) continue;
    out[key] = stripVolatileMetadata(val);
  }
  return out;
}

/**
 * Stable-key-order JSON.stringify so `{a:1,b:2}` and `{b:2,a:1}` produce
 * the same hash. Strings, numbers, booleans, null and arrays are
 * preserved as-is. Functions / undefined / symbols are normalized to the
 * literal string `'__non_serializable__'` so the hash is stable across
 * unusual inputs without crashing.
 */
export function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') {
    if (
      typeof value === 'function'
      || typeof value === 'undefined'
      || typeof value === 'symbol'
    ) {
      return JSON.stringify('__non_serializable__');
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts = keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`);
  return `{${parts.join(',')}}`;
}

/**
 * Build the signal envelope string the sidecar sees as the prefix of its
 * user message. Format pinned by the FEATURE_178 eval `cases.ts`
 * `signalEnvelope` field — production must produce the same shape so
 * the eval's 149/150 PASS verdict transfers.
 */
export function buildStallSignalEnvelope(params: {
  readonly toolName: string;
  readonly inputJson: string;
  readonly occurrenceCount: number;
  readonly cacheHitCount: number;
  readonly turns: readonly number[];
}): string {
  return (
    `[Stall detector signal]\n`
    + `tool=${params.toolName} `
    + `input=${params.inputJson} `
    + `occurrence_count=${params.occurrenceCount} `
    + `cache_hit_count=${params.cacheHitCount} `
    + `turns=[${params.turns.join(',')}]`
  );
}

const DEFAULT_WINDOW_SIZE = 32;
const DEFAULT_PROBE_FAMILY_THRESHOLD = 8;
const DEFAULT_HIGH_DIVERSITY_PROBE_FAMILY_THRESHOLD = 20;
const HIGH_DIVERSITY_DISTINCT_RATIO = 0.75;
const READONLY_POLL_MIN_INTERVENING_DISTINCT_CALLS = 2;
const EXACT_REPEAT_BLOCK_THRESHOLD = 5;
const CYCLE_WARN_ROUNDS = 3;
const CYCLE_BLOCK_ROUNDS = 5;
const CONSECUTIVE_ERRORS_WARN_THRESHOLD = 4;
const CONSECUTIVE_ERRORS_END_RUN_THRESHOLD = 8;
const REPOSITORY_PROBE_TOOLS = new Set(REPO_EXPLORER_TOOL_NAMES);
const BUILTIN_READONLY_STATUS_TOOLS = new Set([
  'todo_list',
  'todo_get',
  'get_goal',
  'list_agents',
]);
const TODO_STATE_MUTATION_TOOLS = new Set([
  'todo_create',
  'todo_update',
]);
const PROGRESS_BOUNDARY_TOOLS = new Set([
  'edit',
  'write',
  'multi_edit',
  'insert_after_anchor',
  'undo',
  'delete',
  'remove',
  'rename',
  'apply_patch',
  'spawn_agent',
  'followup_task',
]);

/** Declared effects that reach outside the session; session bookkeeping (`mutates-state`) is not progress. */
const EXTERNAL_EFFECTS: ReadonlySet<ToolSideEffect> = new Set(['mutates-fs', 'mutates-shell', 'mutates-network']);

const WRITE_REDIRECTION_RE = /(?:^|[^0-9])>>?(?!\s*(?:&1|&2|nul\b|\/dev\/null\b))/i;
const PIPE_WRITE_RE = /\|\s*(?:tee|out-file|set-content|add-content)\b/i;
const INTERPRETER_OR_MUTATOR_RE =
  /(?:^|[\s|;&(])(?:"[^"]*\b(?:python3?|node|ruby|perl|npm|npx|pnpm|yarn|vitest|jest|pytest|pip|cargo|go|rustc|javac|gcc|clang)(?:\.exe)?"|\b(?:python3?|node|ruby|perl|npm|npx|pnpm|yarn|vitest|jest|pytest|pip|cargo|go|rustc|javac|gcc|clang)(?:\.exe)?)(?:\s|$)/i;
const READ_ONLY_SEGMENT_HEAD_RE =
  /^(?:\?|(?:dir|ls|type|cat|head|tail|wc|pwd|where|which|tree|stat|file|rg|grep|findstr|sort|uniq|cut|tr|find|get-childitem|gci|get-content|gc|get-item|gi|select-string|sls|test-path|get-location|gl|select-object|select|where-object|format-table|ft|format-list|fl|measure-object|measure|sort-object|group-object|convertto-json|out-string)(?:\.exe)?)(?:\s|$)/i;
const READ_ONLY_GIT_SEGMENT_RE =
  /^git(?:\.exe)?\s+(?:grep|log|show|status|diff|ls-files|rev-parse)\b/i;

function isReadOnlySegment(segment: string): boolean {
  const trimmed = segment.trim();
  if (trimmed.length === 0) return true;
  if (READ_ONLY_SEGMENT_HEAD_RE.test(trimmed) || READ_ONLY_GIT_SEGMENT_RE.test(trimmed)) {
    return true;
  }
  if (/^git(?:\.exe)?\s+branch\b/i.test(trimmed)) {
    return !/^git(?:\.exe)?\s+branch\s+(?:-[dDmMcC]\b|--(?:delete|move|copy)\b)/i.test(trimmed);
  }
  return false;
}

function isReadOnlyShellProbe(command: string): boolean {
  const trimmed = command.trim();
  if (trimmed.length === 0) return false;
  if (WRITE_REDIRECTION_RE.test(trimmed) || PIPE_WRITE_RE.test(trimmed) || INTERPRETER_OR_MUTATOR_RE.test(trimmed)) {
    return false;
  }
  const segments = trimmed.split(/\s*(?:&&|\|\||[;|])\s*/);
  const nonEmpty = segments.filter((segment) => segment.trim().length > 0);
  if (nonEmpty.length === 0) return false;
  return nonEmpty.every(isReadOnlySegment);
}

function repositoryProbeFamily(
  toolName: string,
  input: unknown,
): 'repository-inspection' | undefined {
  if (REPOSITORY_PROBE_TOOLS.has(toolName)) {
    return 'repository-inspection';
  }
  if (toolName !== 'bash' || input === null || typeof input !== 'object') {
    return undefined;
  }
  const command = (input as Record<string, unknown>).command;
  if (typeof command !== 'string') return undefined;
  return isReadOnlyShellProbe(command)
    ? 'repository-inspection'
    : undefined;
}

export function isProbeProgressBoundary(toolName: string, input: unknown): boolean {
  if (PROGRESS_BOUNDARY_TOOLS.has(toolName)) return true;
  if (toolName === 'bash') return repositoryProbeFamily(toolName, input) === undefined;
  if (toolName !== 'todo_update' || input === null || typeof input !== 'object') {
    return false;
  }
  const status = (input as Record<string, unknown>).status;
  return status === 'completed' || status === 'cancelled' || status === 'deleted';
}

/** Bind a delayed intervention to the same exact call, cycle, error tool, or probe family. */
export function matchesStallSignal(signal: Extract<StallSignal, { kind: 'stall' }>, toolName: string, input: unknown): boolean {
  if (signal.probeFamily !== undefined) {
    return repositoryProbeFamily(toolName, input) === signal.probeFamily;
  }
  if (signal.stallReason === 'consecutive_errors') {
    return signal.toolName === toolName;
  }
  const inputJson = stableStringify(stripVolatileMetadata(input));
  if (signal.stallReason === 'cycle' && signal.cycleCalls) {
    return signal.cycleCalls.some((entry) => entry.toolName === toolName && entry.inputJson === inputJson);
  }
  return signal.toolName === toolName && signal.inputJson === inputJson;
}

function detectAlternatingCycle(
  slice: readonly RecordedEvent[],
): {
  readonly period: number;
  readonly rounds: number;
  readonly turns: readonly number[];
  readonly cycleCalls: readonly { readonly toolName: string; readonly inputJson: string }[];
} | undefined {
  let best:
    | {
        readonly period: number;
        readonly rounds: number;
        readonly turns: readonly number[];
        readonly cycleCalls: readonly { readonly toolName: string; readonly inputJson: string }[];
      }
    | undefined;
  for (const period of [2, 3, 4] as const) {
    if (slice.length < period * CYCLE_WARN_ROUNDS) continue;
    const template = slice.slice(slice.length - period);
    const distinctKeys = new Set(template.map((e) => `${e.toolName}:${e.inputJson}`));
    if (distinctKeys.size < 2) continue;
    let rounds = 1;
    while (slice.length >= (rounds + 1) * period) {
      const start = slice.length - (rounds + 1) * period;
      let matches = true;
      for (let offset = 0; offset < period; offset += 1) {
        const candidate = slice[start + offset]!;
        const expected = template[offset]!;
        if (candidate.toolName !== expected.toolName || candidate.inputJson !== expected.inputJson) {
          matches = false;
          break;
        }
      }
      if (!matches) break;
      rounds += 1;
    }
    if (rounds >= CYCLE_WARN_ROUNDS && (!best || rounds > best.rounds)) {
      const matched = slice.slice(slice.length - rounds * period);
      best = {
        period,
        rounds,
        turns: matched.map((e) => e.turn),
        cycleCalls: template.map((e) => ({ toolName: e.toolName, inputJson: e.inputJson })),
      };
    }
  }
  return best;
}

/**
 * Build a fresh per-task stall detector. Cheap — call once at managed
 * task entry; pass the same instance to every tool execution path that
 * needs to record.
 */
export function createStallDetector(
  options: StallDetectorOptions = {},
): StallDetector {
  const disabled =
    options.disabled ?? process.env[KILLSWITCH_ENV] === '0';

  if (disabled) {
    return {
      recordToolUse: () => ({ kind: 'no_stall' }),
      recordToolResult: () => ({ kind: 'no_stall' }),
      retractToolUse: () => {},
      recordIsolatedToolOutcome: () => ({ kind: 'no_stall' }),
      isProgressBoundary: () => false,
      reset: () => {},
      size: () => 0,
    };
  }
  const isProgressBoundary = (toolName: string, input: unknown): boolean => {
    if (isProbeProgressBoundary(toolName, input)) return true;
    if (toolName === 'bash') return false;
    const sideEffect = options.sideEffectOf?.(toolName);
    return sideEffect !== undefined && EXTERNAL_EFFECTS.has(sideEffect);
  };
  const isReadOnlyPollTool = (toolName: string, input: unknown): boolean => {
    if (BUILTIN_READONLY_STATUS_TOOLS.has(toolName)) return true;
    if (options.sideEffectOf?.(toolName) === 'readonly') return true;
    return repositoryProbeFamily(toolName, input) !== undefined;
  };

  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
  const probeFamilyThreshold = Math.max(
    3,
    options.probeFamilyThreshold ?? DEFAULT_PROBE_FAMILY_THRESHOLD,
  );
  const highDiversityProbeFamilyThreshold = Math.max(
    probeFamilyThreshold,
    options.highDiversityProbeFamilyThreshold
      ?? (options.probeFamilyThreshold !== undefined
        ? probeFamilyThreshold
        : DEFAULT_HIGH_DIVERSITY_PROBE_FAMILY_THRESHOLD),
  );
  const events: RecordedEvent[] = [];
  const isolatedErrorStreaks = new Map<string, number[]>();
  let nextTurn = 1;
  let firedProbeFamilyBoundaryTurn = -1;

  function trailingConsecutiveErrors(
    toolName: string,
    endExclusive: number,
  ): readonly RecordedEvent[] {
    const matched: RecordedEvent[] = [];
    for (let i = endExclusive - 1; i >= 0; i -= 1) {
      const e = events[i]!;
      if (e.boundary && !e.isError) break;
      if (e.toolName === toolName && e.isError) {
        matched.push(e);
      } else {
        break;
      }
    }
    return matched.reverse();
  }

  return {
    recordToolUse(toolName, input, cacheHit = false, callId) {
      const inputJson = stableStringify(stripVolatileMetadata(input));
      const turn = nextTurn++;
      const probeFamily = repositoryProbeFamily(toolName, input);
      const boundary = probeFamily === undefined && isProgressBoundary(toolName, input);
      events.push({
        callId,
        toolName,
        inputJson,
        cacheHit,
        turn,
        probeFamily,
        boundary,
        isError: false,
        settled: callId === undefined,
      });
      if (events.length > windowSize) {
        events.splice(0, events.length - windowSize);
      }

      // 1. Consecutive same-tool errors (even with varying arguments).
      const priorErrors = trailingConsecutiveErrors(toolName, events.length - 1);
      if (priorErrors.length >= CONSECUTIVE_ERRORS_WARN_THRESHOLD) {
        const turns = [...priorErrors.map((e) => e.turn), turn];
        const deterministicAction: StallDeterministicAction | undefined =
          priorErrors.length >= CONSECUTIVE_ERRORS_END_RUN_THRESHOLD ? 'end_run' : undefined;
        const envelope = `${buildStallSignalEnvelope({
          toolName,
          inputJson,
          occurrenceCount: priorErrors.length,
          cacheHitCount: 0,
          turns,
        })} stall_reason=consecutive_errors consecutive_errors=${priorErrors.length}`;
        return {
          kind: 'stall',
          toolName,
          inputJson,
          occurrenceCount: priorErrors.length,
          cacheHitCount: 0,
          stallReason: 'consecutive_errors',
          ...(deterministicAction ? { deterministicAction } : {}),
          turns,
          envelope,
        };
      }

      // 2. Exact repeat since last non-error progress boundary by a different call.
      const sameCall = (e: RecordedEvent) => e.toolName === toolName && e.inputJson === inputJson;
      const isStatusPoll = BUILTIN_READONLY_STATUS_TOOLS.has(toolName);
      let sinceSame = events.length - 1;
      while (sinceSame >= 0) {
        const candidate = events[sinceSame]!;
        const isRegularBoundary = candidate.boundary && candidate.settled && !candidate.isError && !sameCall(candidate);
        const isTodoStateBoundary = isStatusPoll
          && candidate.settled
          && !candidate.isError
          && TODO_STATE_MUTATION_TOOLS.has(candidate.toolName);
        if (isRegularBoundary || isTodoStateBoundary) break;
        sinceSame -= 1;
      }
      const sameWindow = events.slice(sinceSame + 1);
      const matches = sameWindow.filter(sameCall);
      const cacheHitCount = matches.filter((e) => e.cacheHit).length;

      // Also check trailing alternating cycle (period 2-4) since last non-error boundary.
      let sinceBoundary = events.length - 1;
      while (
        sinceBoundary >= 0
        && !(events[sinceBoundary]!.boundary && events[sinceBoundary]!.settled && !events[sinceBoundary]!.isError)
      ) {
        sinceBoundary -= 1;
      }
      const postBoundary = events.slice(sinceBoundary + 1);
      const cycle = detectAlternatingCycle(postBoundary);

      // Exempt interleaved readonly status polls from single-tool exact_repeat
      // escalation when >= 2 distinct successful calls occurred between the last
      // two occurrences — but NEVER bypass alternating_cycle detection above.
      let interleavedReadOnlyPoll = false;
      if (isReadOnlyPollTool(toolName, input) && cacheHitCount === 0 && matches.length >= 2) {
        let currentIdx = -1;
        let previousIdx = -1;
        for (let i = sameWindow.length - 1; i >= 0; i -= 1) {
          if (sameCall(sameWindow[i]!)) {
            if (currentIdx === -1) currentIdx = i;
            else { previousIdx = i; break; }
          }
        }
        if (previousIdx >= 0 && currentIdx > previousIdx) {
          const interveningDistinct = new Set(
            sameWindow
              .slice(previousIdx + 1, currentIdx)
              .filter((e) => e.settled && !e.isError && !sameCall(e))
              .map((e) => `${e.toolName}:${e.inputJson}`),
          );
          if (interveningDistinct.size >= READONLY_POLL_MIN_INTERVENING_DISTINCT_CALLS) {
            interleavedReadOnlyPoll = true;
          }
        }
      }

      const ruleA = matches.length >= 3;
      const ruleB = matches.length >= 2 && cacheHitCount >= 1;
      // When a multi-step cycle is detected alongside an exempted readonly poll,
      // let the cycle branch handle it so 3-step readonly loops still break.
      if ((ruleA || ruleB) && !(interleavedReadOnlyPoll && cycle !== undefined)) {
        if (!interleavedReadOnlyPoll) {
          const turns = matches.map((e) => e.turn);
          const deterministicAction: StallDeterministicAction | undefined =
            matches.length >= EXACT_REPEAT_BLOCK_THRESHOLD
            || (cycle !== undefined && cycle.rounds >= CYCLE_BLOCK_ROUNDS)
              ? 'block'
              : undefined;
          const envelope = buildStallSignalEnvelope({
            toolName,
            inputJson,
            occurrenceCount: matches.length,
            cacheHitCount,
            turns,
          });
          return {
            kind: 'stall',
            toolName,
            inputJson,
            occurrenceCount: matches.length,
            cacheHitCount,
            stallReason: 'exact_repeat',
            ...(deterministicAction ? { deterministicAction } : {}),
            turns,
            envelope,
          };
        }
      }

      if (cycle !== undefined) {
        const deterministicAction: StallDeterministicAction | undefined =
          cycle.rounds >= CYCLE_BLOCK_ROUNDS ? 'block' : undefined;
        const envelope = `${buildStallSignalEnvelope({
          toolName,
          inputJson,
          occurrenceCount: cycle.rounds,
          cacheHitCount: 0,
          turns: cycle.turns,
        })} stall_reason=cycle cycle_period=${cycle.period} cycle_rounds=${cycle.rounds}`;
        return {
          kind: 'stall',
          toolName,
          inputJson,
          occurrenceCount: cycle.rounds,
          cacheHitCount: 0,
          stallReason: 'cycle',
          ...(deterministicAction ? { deterministicAction } : {}),
          cycleCalls: cycle.cycleCalls,
          turns: cycle.turns,
          envelope,
        };
      }

      if (probeFamily !== undefined) {
        const boundaryTurn = sinceBoundary >= 0 ? events[sinceBoundary]!.turn : 0;
        const familyMatches = postBoundary.filter(
          (event) => event.probeFamily === probeFamily,
        );
        const familyCacheHits = familyMatches.filter((event) => event.cacheHit).length;
        const distinctCalls = new Set(
          familyMatches.map((event) => `${event.toolName}:${event.inputJson}`),
        ).size;
        const distinctRatio = familyMatches.length > 0
          ? distinctCalls / familyMatches.length
          : 1;
        const effectiveThreshold =
          distinctRatio >= HIGH_DIVERSITY_DISTINCT_RATIO && familyCacheHits === 0
            ? highDiversityProbeFamilyThreshold
            : probeFamilyThreshold;
        if (
          familyMatches.length >= effectiveThreshold
          && firedProbeFamilyBoundaryTurn !== boundaryTurn
        ) {
          firedProbeFamilyBoundaryTurn = boundaryTurn;
          const familyTurns = familyMatches.map((event) => event.turn);
          const hasWriteTools = typeof options.hasWriteTools === 'function'
            ? options.hasWriteTools()
            : options.hasWriteTools;
          const readOnlyFlag = hasWriteTools === false ? ' write_tools_available=false' : '';
          const envelope = `${buildStallSignalEnvelope({
            toolName,
            inputJson,
            occurrenceCount: familyMatches.length,
            cacheHitCount: familyCacheHits,
            turns: familyTurns,
          })} probe_family=${probeFamily} family_occurrence_count=${familyMatches.length} distinct_call_count=${distinctCalls}${readOnlyFlag}`;
          return {
            kind: 'stall',
            toolName,
            inputJson,
            occurrenceCount: familyMatches.length,
            cacheHitCount: familyCacheHits,
            probeFamily,
            stallReason: 'probe_family',
            turns: familyTurns,
            envelope,
          };
        }
      }

      return { kind: 'no_stall' };
    },

    recordToolResult(callId, isError) {
      let target: RecordedEvent | undefined;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]!.callId === callId) {
          target = events[i]!;
          break;
        }
      }
      if (!target) return { kind: 'no_stall' };
      target.settled = true;
      if (!isError) return { kind: 'no_stall' };
      target.isError = true;
      target.boundary = false;

      const errors = trailingConsecutiveErrors(target.toolName, events.length);
      if (errors.length >= CONSECUTIVE_ERRORS_END_RUN_THRESHOLD) {
        const turns = errors.map((e) => e.turn);
        const envelope = `${buildStallSignalEnvelope({
          toolName: target.toolName,
          inputJson: target.inputJson,
          occurrenceCount: errors.length,
          cacheHitCount: 0,
          turns,
        })} stall_reason=consecutive_errors consecutive_errors=${errors.length}`;
        return {
          kind: 'stall',
          toolName: target.toolName,
          inputJson: target.inputJson,
          occurrenceCount: errors.length,
          cacheHitCount: 0,
          stallReason: 'consecutive_errors',
          deterministicAction: 'end_run',
          turns,
          envelope,
        };
      }
      return { kind: 'no_stall' };
    },

    retractToolUse(callId) {
      if (!callId) return;
      for (let i = events.length - 1; i >= 0; i -= 1) {
        if (events[i]!.callId === callId) {
          events.splice(i, 1);
          return;
        }
      }
    },

    recordIsolatedToolOutcome(toolName, input, isError) {
      if (!isError) {
        isolatedErrorStreaks.delete(toolName);
        return { kind: 'no_stall' };
      }
      const turns = isolatedErrorStreaks.get(toolName) ?? [];
      turns.push(nextTurn++);
      isolatedErrorStreaks.set(toolName, turns);
      if (turns.length < CONSECUTIVE_ERRORS_WARN_THRESHOLD) {
        return { kind: 'no_stall' };
      }
      const inputJson = stableStringify(stripVolatileMetadata(input));
      const deterministicAction: StallDeterministicAction =
        turns.length >= CONSECUTIVE_ERRORS_END_RUN_THRESHOLD ? 'end_run' : 'block';
      const snapshotTurns = [...turns];
      const envelope = `${buildStallSignalEnvelope({
        toolName,
        inputJson,
        occurrenceCount: turns.length,
        cacheHitCount: 0,
        turns: snapshotTurns,
      })} stall_reason=consecutive_errors consecutive_errors=${turns.length}`;
      return {
        kind: 'stall',
        toolName,
        inputJson,
        occurrenceCount: turns.length,
        cacheHitCount: 0,
        stallReason: 'consecutive_errors',
        deterministicAction,
        turns: snapshotTurns,
        envelope,
      };
    },

    isProgressBoundary,

    reset() {
      events.length = 0;
      isolatedErrorStreaks.clear();
      nextTurn = 1;
      firedProbeFamilyBoundaryTurn = -1;
    },

    size() {
      return events.length;
    },
  };
}
