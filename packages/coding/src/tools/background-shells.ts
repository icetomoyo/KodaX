import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export type BackgroundShellStatus = 'running' | 'done' | 'failed' | 'stopped';

/** Maximum number of finished background commands retained in one Session. */
export const MAX_FINISHED_BACKGROUND_SHELLS = 50;

/** A background shell command of the Session (running or finished). */
export interface BackgroundShell {
  readonly id: string;
  readonly command: string;
  readonly outputFile: string;
  readonly startedAt: number;
  /** Current lifecycle status; absent in older snapshots reads as `running`. */
  readonly status?: BackgroundShellStatus;
  readonly exitCode?: number;
  readonly endedAt?: number;
  /** A monitor: each line it prints reaches the Session as an event. */
  readonly monitor?: true;
}

/**
 * How a background command ended. `stopped` is true when someone stopped it;
 * `timedOut` when a monitor ran past the time it was given.
 */
export interface BackgroundShellEnd {
  readonly shell: BackgroundShell;
  readonly exitCode?: number;
  readonly error?: string;
  readonly stopped: boolean;
  readonly timedOut?: true;
}

/** Lines a monitor printed, batched; `dropped` counts lines over its rate limit since the last batch. */
export interface MonitorLines {
  readonly shell: BackgroundShell;
  readonly lines: readonly string[];
  readonly dropped: number;
}

/** Lines printed close together reach the Session as one event. */
export const MONITOR_BATCH_MS = 1_000;
/** A monitor delivers at most this many lines a minute, so a noisy command cannot flood the context. */
export const MONITOR_LINES_PER_MINUTE = 30;
/** A longer line is cut to this many characters. */
export const MONITOR_LINE_CHARS = 1_000;

interface RunningShell {
  readonly shell: BackgroundShell;
  readonly stop: () => void;
  stopping: boolean;
  timedOut: boolean;
  readonly batch?: MonitorBatch;
}

/** Batches a monitor's lines and keeps its rate limit. */
class MonitorBatch {
  private lines: string[] = [];
  private dropped = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private windowStart = 0;
  private inWindow = 0;

  constructor(private readonly deliver: (lines: readonly string[], dropped: number) => void) {}

  add(line: string): void {
    const now = Date.now();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.inWindow = 0;
    }
    if (this.inWindow >= MONITOR_LINES_PER_MINUTE) {
      this.dropped += 1;
      return;
    }
    this.inWindow += 1;
    this.lines.push(line.length > MONITOR_LINE_CHARS ? `${line.slice(0, MONITOR_LINE_CHARS)}…` : line);
    this.timer ??= setTimeout(() => this.flush(), MONITOR_BATCH_MS);
  }

  flush(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    if (this.lines.length === 0 && this.dropped === 0) return;
    const lines = this.lines;
    this.lines = [];
    const dropped = this.dropped;
    this.dropped = 0;
    this.deliver(lines, dropped);
  }
}

/**
 * The background shell commands of one Session. A Host that keeps the Session
 * owns one, so a command outlives the turn that started it and its end reaches
 * the Session. Without one, a background command ends with its Run.
 */
export class SessionBackgroundShells {
  private readonly running = new Map<string, RunningShell>();
  private readonly finished: BackgroundShell[] = [];

  constructor(private readonly events: {
    readonly onEnd: (end: BackgroundShellEnd) => void;
    readonly onMonitorLines?: (batch: MonitorLines) => void;
    readonly onChange?: () => void;
  }) {}

  /**
   * Registers a started command. A monitor's lines go to `line`; with
   * `timeoutMs` it is stopped once that time has passed.
   */
  start(input: {
    readonly command: string;
    readonly outputFile: string;
    readonly stop: () => void;
    readonly monitor?: { readonly timeoutMs?: number };
  }): {
    readonly id: string;
    readonly line: (text: string) => void;
    readonly settle: (outcome: { readonly exitCode?: number; readonly error?: string }) => void;
  } {
    const shell: BackgroundShell = {
      id: `${input.monitor ? 'mon' : 'sh'}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      command: input.command,
      outputFile: input.outputFile,
      startedAt: Date.now(),
      status: 'running',
      ...(input.monitor ? { monitor: true as const } : {}),
    };
    const batch = input.monitor === undefined ? undefined : new MonitorBatch((lines, dropped) => {
      if (this.running.get(shell.id) === entry && !entry.stopping) this.events.onMonitorLines?.({ shell, lines, dropped });
    });
    const entry: RunningShell = { shell, stop: input.stop, stopping: false, timedOut: false, ...(batch ? { batch } : {}) };
    this.running.set(shell.id, entry);
    this.events.onChange?.();
    const timeoutMs = input.monitor?.timeoutMs;
    const timeout = timeoutMs === undefined ? undefined : setTimeout(() => {
      entry.batch?.flush();
      entry.timedOut = true;
      this.stop(shell.id);
    }, timeoutMs);
    timeout?.unref?.();
    return {
      id: shell.id,
      line: (text) => { if (text.trim() !== '') entry.batch?.add(text); },
      settle: (outcome) => {
        if (this.running.get(shell.id) !== entry) return;
        clearTimeout(timeout);
        entry.batch?.flush();
        this.running.delete(shell.id);
        const stopped = entry.stopping && !entry.timedOut;
        const failed = outcome.error !== undefined || (outcome.exitCode !== undefined && outcome.exitCode !== 0);
        const status: BackgroundShellStatus = stopped ? 'stopped' : failed ? 'failed' : 'done';
        const settledShell: BackgroundShell = {
          ...shell,
          status,
          endedAt: Date.now(),
          ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
        };
        this.finished.unshift(settledShell);
        if (this.finished.length > MAX_FINISHED_BACKGROUND_SHELLS) {
          this.finished.length = MAX_FINISHED_BACKGROUND_SHELLS;
        }
        this.events.onChange?.();
        this.events.onEnd({ shell: settledShell, ...outcome, stopped, ...(entry.timedOut ? { timedOut: true as const } : {}) });
      },
    };
  }

  /** Running commands first, followed by up to 50 finished commands (newest first). */
  list(): readonly BackgroundShell[] {
    return [...[...this.running.values()].map(entry => entry.shell), ...this.finished];
  }

  /** Commands still running right now. */
  listRunning(): readonly BackgroundShell[] {
    return [...this.running.values()].map(entry => entry.shell);
  }

  /** Stops one running command; false when no running command has that id. */
  stop(id: string): boolean {
    const entry = this.running.get(id);
    if (entry === undefined) return false;
    if (!entry.stopping) {
      entry.stopping = true;
      entry.stop();
    }
    return true;
  }

  /** Stops every running command and returns how many it had not already been asked to stop. */
  stopAll(): number {
    const pending = [...this.running.values()].filter(entry => !entry.stopping);
    for (const entry of pending) this.stop(entry.shell.id);
    return pending.length;
  }
}

/** How much of the end of a command's output its notice carries. */
const NOTICE_OUTPUT_CHARS = 4_000;

/** What the model reads when a monitor printed lines. */
export function monitorLinesNotice({ shell, lines, dropped }: MonitorLines): string {
  return [
    `<monitor-event id="${shell.id}">`,
    ...lines,
    ...(dropped > 0 ? [`(${dropped} more lines were dropped: over ${MONITOR_LINES_PER_MINUTE} a minute. The output file has them all.)`] : []),
    '</monitor-event>',
  ].join('\n');
}

/** What the model reads when a background command ended on its own: how, and the end of what it wrote. */
export async function backgroundShellEndNotice(end: BackgroundShellEnd): Promise<string> {
  const outcome = end.timedOut ? 'timed_out="true"'
    : end.error !== undefined ? `error=${JSON.stringify(end.error)}`
    : end.exitCode !== undefined ? `exit_code="${end.exitCode}"` : 'exit_code="unknown"';
  const tag = end.shell.monitor ? 'monitor-ended' : 'background-shell-ended';
  const output = await readFile(end.shell.outputFile, 'utf8').then(
    text => text.length > NOTICE_OUTPUT_CHARS ? `…${text.slice(-NOTICE_OUTPUT_CHARS)}` : text,
    (error: unknown) => `(the output file could not be read: ${error instanceof Error ? error.message : String(error)})`,
  );
  return [
    `<${tag} id="${end.shell.id}" ${outcome}>`,
    `Command: ${end.shell.command}`,
    `Output file: ${end.shell.outputFile}`,
    'Last output:',
    output.trimEnd(),
    `</${tag}>`,
  ].join('\n');
}

const MAX_RECENT_FINISHED_DISPLAY = 5;

function formatFinishedShell(shell: BackgroundShell): string {
  const status = shell.status ?? 'done';
  const exit = shell.exitCode !== undefined ? ` (exit ${shell.exitCode})` : '';
  return [
    `${shell.id}  ${shell.monitor ? 'monitor ' : ''}${status}${exit}`,
    `  command: ${shell.command}`,
    `  output: ${shell.outputFile}`,
  ].join('\n');
}

/** `background_shells`: list this Session's background commands, or stop one. */
export async function toolBackgroundShells(
  input: Record<string, unknown>,
  ctx: { backgroundShells?: SessionBackgroundShells },
): Promise<string> {
  const shells = ctx.backgroundShells;
  if (shells === undefined) {
    return '[Tool Error] background_shells is unavailable: background commands here end with the turn, so read their output files instead.';
  }
  if (input.stop !== undefined) {
    if (typeof input.stop !== 'string' || !shells.stop(input.stop)) {
      return `[Tool Error] No running background command has the id ${JSON.stringify(input.stop)}. Call background_shells without arguments to list them.`;
    }
    return `Stopping ${input.stop}. Its output file keeps what it wrote.`;
  }
  const all = shells.list();
  const running = all.filter(shell => (shell.status ?? 'running') === 'running');
  const recentFinished = all
    .filter(shell => shell.status !== undefined && shell.status !== 'running')
    .slice(0, MAX_RECENT_FINISHED_DISPLAY);
  const now = Date.now();
  const sections: string[] = [];
  if (running.length === 0) {
    sections.push(
      'No Session-tracked background commands (run_in_background / monitor) are currently running. This registry does not track pre-restart processes or interrupted/orphaned foreground commands.',
    );
  } else {
    sections.push(running.map(shell => [
      `${shell.id}  ${shell.monitor ? 'monitor ' : ''}running for ${Math.max(0, Math.round((now - shell.startedAt) / 1000))}s`,
      `  command: ${shell.command}`,
      `  output: ${shell.outputFile}`,
    ].join('\n')).join('\n'));
  }
  if (recentFinished.length > 0) {
    sections.push([
      'Recently finished Session-tracked background commands:',
      ...recentFinished.map(formatFinishedShell),
    ].join('\n'));
  }
  return sections.join('\n\n');
}
