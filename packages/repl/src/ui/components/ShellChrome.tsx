/**
 * Shell chrome (FEATURE_324 U06/U07): the fullscreen top bar, the activity line
 * and compaction note above the composer and the hint line under it. Content
 * comes from `view-models/shell-chrome.ts`.
 */
import React, { useContext, useRef } from "react";
import { Box, ClickTarget, Text } from "../tui.js";
import { KeypressManagerContext, useKeyLayerHints } from "../contexts/KeypressContext.js";
import { useTheme } from "../themes/index.js";
import { Spinner, useSharedSpinnerTick } from "./LoadingIndicator.js";
import {
  activityStepKey, formatActivityDuration, formatShellTokens, hintAtColumn, hintKeyEvent, HINT_SEPARATOR,
  truncateTopBarTitle, type ContextUsageView,
} from "../view-models/shell-chrome.js";

const SEPARATOR = HINT_SEPARATOR;

export const ContextUsage: React.FC<{ usage: ContextUsageView; compact?: boolean }> = ({
  usage,
  compact = false,
}) => {
  const theme = useTheme();
  const currentColor = usage.tone === "critical"
    ? (theme.colors.warningStrong ?? theme.colors.warning)
    : usage.tone === "warning"
      ? theme.colors.warning
      : theme.colors.hi;
  return (
    <Text wrap="truncate">
      {usage.worker ? <Text color={theme.colors.dim}>worker </Text> : null}
      <Text color={currentColor} bold>{usage.current}</Text>
      {usage.window ? <Text color={theme.colors.dim}> / {usage.window}</Text> : null}
      {!compact && usage.maxWindow ? <Text color={theme.colors.faint}> · {usage.maxWindow} max</Text> : null}
    </Text>
  );
};

export interface TopBarProps {
  title?: string;
  cwd: string;
  usage?: ContextUsageView;
  /** Compact task/background summary shown when the right Task Panel is hidden (FEATURE_324 U12). */
  summary?: string;
  /** Number of OTHER sessions waiting for user input (FEATURE_324 U12/U17). */
  otherPendingSessions?: number;
  /** Clicking "Sessions ◆ N" opens the session list. */
  onOpenSessions?: () => void;
  /** Clicking the compact task summary opens the tasks overlay. */
  onOpenTasks?: () => void;
}

/** `title │ ~/x/tank ……… Sessions ◆ 1 │ Tasks 3/6 │ 41k / 1.0M`; fullscreen only. */
export const TopBar: React.FC<TopBarProps> = ({
  title,
  cwd,
  usage,
  summary,
  otherPendingSessions = 0,
  onOpenSessions,
  onOpenTasks,
}) => {
  const theme = useTheme();
  const displayTitle = title ? truncateTopBarTitle(title, 40) : undefined;
  return (
    <Box paddingX={1} flexDirection="row" flexShrink={0}>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {displayTitle ? <Text color={theme.colors.hi} bold>{displayTitle}</Text> : null}
          {displayTitle ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          <Text color={theme.colors.dim}>{cwd}</Text>
        </Text>
      </Box>
      {otherPendingSessions > 0 ? (
        <ClickTarget onActivate={onOpenSessions} flexShrink={0} marginLeft={1}>
          <Text wrap="truncate">
            <Text color={theme.colors.hi}>Sessions</Text>
            <Text color={theme.colors.focus} bold> ◆ {otherPendingSessions}</Text>
          </Text>
        </ClickTarget>
      ) : null}
      {summary ? (
        <Box flexShrink={0} marginLeft={1} flexDirection="row">
          {otherPendingSessions > 0 ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          <ClickTarget onActivate={onOpenTasks}>
            <Text color={theme.colors.dim} wrap="truncate">{summary}</Text>
          </ClickTarget>
        </Box>
      ) : null}
      {usage ? (
        <Box flexShrink={0} marginLeft={1}>
          {otherPendingSessions > 0 || summary ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          <ContextUsage usage={usage} compact={Boolean(summary)} />
        </Box>
      ) : null}
    </Box>
  );
};

export interface HintLineProps {
  /** The screen the keys belong to, such as the detail view; first and dim. */
  label?: string;
  /** Something the user has to act on, ahead of the keys. */
  notice?: string;
  /** Context usage at the right end where there is no top bar. */
  usage?: ContextUsageView;
  /** A one-frame band, raised when a key such as Ctrl+C asks to be pressed again. */
  flash?: boolean;
}

/**
 * `Enter:send │ Ctrl+O:transcript │ ?:shortcuts` — keys bold, labels dim; a notice leads in warning color.
 * The keys are the live key layers' hints, so the line names only keys that work now.
 * A click on a hint sends its key, so it does what pressing the key does.
 */
export const HintLine: React.FC<HintLineProps> = ({ label, notice, usage, flash = false }) => {
  const keys = useKeyLayerHints();
  const theme = useTheme();
  const keypress = useContext(KeypressManagerContext);
  const pressHint = (at: { column: number }): void => {
    const lead = [label, notice].filter(Boolean).join(SEPARATOR);
    const hint = hintAtColumn(keys, lead || undefined, at.column);
    const event = hint && hintKeyEvent(hint.key);
    if (event) keypress?.dispatch(event);
  };
  return (
    <Box paddingX={1} flexDirection="row" backgroundColor={flash ? theme.colors.band : undefined}>
      <ClickTarget onActivate={keypress ? pressHint : undefined} flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {label ? <Text color={theme.colors.dim} bold>{label}</Text> : null}
          {label && notice ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          {notice ? <Text color={theme.colors.warning}>{notice}</Text> : null}
          {keys.map((hint, index) => (
            // Labels repeat (Enter:collapse beside Ctrl+E:collapse); a repeated key leaves stale text behind.
            <React.Fragment key={`${hint.key}:${hint.label}`}>
              {index > 0 || label || notice ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
              <Text color={theme.colors.hi} bold>{hint.key}</Text>
              <Text color={theme.colors.dim}>:{hint.label}</Text>
            </React.Fragment>
          ))}
        </Text>
      </ClickTarget>
      {usage ? <Box flexShrink={0} marginLeft={1}><ContextUsage usage={usage} compact /></Box> : null}
    </Box>
  );
};

export interface ActivityLineProps {
  /** Waiting on the user rather than working. */
  waiting: boolean;
  text: string;
  /** When the Run began. */
  startedAt?: number;
  /** Managed round and work budget, workflow or plan progress. */
  meter?: string;
  receivedTokens?: number;
  /** The last lines a running command printed, shown under the line. */
  output?: readonly string[];
}

/** A running command's last lines under a faint left border, after `…` for what scrolled away. */
const CommandOutput: React.FC<{ lines: readonly string[] }> = ({ lines }) => {
  const theme = useTheme();
  return (
    <Box flexDirection="column" paddingLeft={3} paddingRight={1}>
      {["…", ...lines].map((line, index) => (
        <Text key={index} wrap="truncate">
          <Text color={theme.colors.faint}>│ </Text>
          <Text color={theme.colors.dim}>{line}</Text>
        </Text>
      ))}
    </Box>
  );
};

/** `⠼ Writing src/a.ts… 3.2s ……… Round 2/4 · 2m 15s · ↓41k`; waiting shows `◆` and no clocks. */
export const ActivityLine: React.FC<ActivityLineProps> = ({ waiting, text, startedAt, meter, receivedTokens, output }) => {
  const theme = useTheme();
  useSharedSpinnerTick(!waiting);
  const now = Date.now();
  const key = activityStepKey(text);
  const step = useRef({ key, since: now });
  if (step.current.key !== key) step.current = { key, since: now };
  const right = [
    meter,
    !waiting && startedAt !== undefined ? formatActivityDuration(now - startedAt) : undefined,
    receivedTokens ? `↓${formatShellTokens(receivedTokens)}` : undefined,
  ].filter(Boolean).join(" · ");
  // A long step (a whole command line) truncates to one `…`; the step clock stays whole.
  const line = (
    <Box paddingX={1} flexDirection="row">
      <Box flexShrink={0}>
        {waiting ? <Text color={theme.colors.faint}>◆ </Text> : <Text><Spinner color={theme.colors.text} /> </Text>}
      </Box>
      <Box flexShrink={1} overflow="hidden">
        <Text color={theme.colors.hi} wrap="truncate">{waiting ? text : `${text.replace(/…$/, "")}…`}</Text>
      </Box>
      {waiting ? null : (
        <Box flexShrink={0}><Text color={theme.colors.dim}> {formatActivityDuration(now - step.current.since)}</Text></Box>
      )}
      <Box flexGrow={1} />
      {right ? <Box flexShrink={0} marginLeft={1}><Text color={theme.colors.dim} wrap="truncate">{right}</Text></Box> : null}
    </Box>
  );
  if (waiting || !output?.length) return line;
  return <Box flexDirection="column">{line}<CommandOutput lines={output} /></Box>;
};

/** Right-aligned above the composer once compaction is near. */
export const CompactionNote: React.FC<{ text: string }> = ({ text }) => {
  const theme = useTheme();
  return (
    <Box paddingX={1} justifyContent="flex-end">
      <Text color={text.startsWith("0%") ? theme.colors.warning : theme.colors.dim} wrap="truncate">{text}</Text>
    </Box>
  );
};
