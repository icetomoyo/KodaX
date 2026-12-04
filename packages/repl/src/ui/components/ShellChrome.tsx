/**
 * Shell chrome (FEATURE_324 U06/U07): the fullscreen top bar, the activity line
 * and compaction note above the composer and the hint line under it. Content
 * comes from `view-models/shell-chrome.ts`.
 */
import React, { useRef } from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner, useSharedSpinnerTick } from "./LoadingIndicator.js";
import {
  activityStepKey, formatActivityDuration, formatShellTokens, truncateTopBarTitle,
  type ContextUsageView, type HintKey,
} from "../view-models/shell-chrome.js";

const SEPARATOR = " │ ";

export const ContextUsage: React.FC<{ usage: ContextUsageView }> = ({ usage }) => {
  const theme = useTheme();
  return (
    <Text wrap="truncate">
      {usage.worker ? <Text color={theme.colors.dim}>worker </Text> : null}
      <Text color={theme.colors.hi} bold>{usage.current}</Text>
      {usage.window ? <Text color={theme.colors.dim}> / {usage.window}</Text> : null}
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
}

/** `title │ ~/x/tank ……… Sessions ● 1 │ Tasks 3/6 │ 41k / 1.0M`; fullscreen only. */
export const TopBar: React.FC<TopBarProps> = ({ title, cwd, usage, summary, otherPendingSessions = 0 }) => {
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
        <Box flexShrink={0} marginLeft={1}>
          <Text wrap="truncate">
            <Text color={theme.colors.hi}>Sessions</Text>
            <Text color={theme.colors.accent} bold> ● {otherPendingSessions}</Text>
          </Text>
        </Box>
      ) : null}
      {summary ? (
        <Box flexShrink={0} marginLeft={1}>
          <Text color={theme.colors.dim} wrap="truncate">
            {otherPendingSessions > 0 ? SEPARATOR : ""}
            {summary}
          </Text>
        </Box>
      ) : null}
      {usage ? (
        <Box flexShrink={0} marginLeft={1}>
          {otherPendingSessions > 0 || summary ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
          <ContextUsage usage={usage} />
        </Box>
      ) : null}
    </Box>
  );
};

export interface HintLineProps {
  keys: readonly HintKey[];
  /** Something the user has to act on, ahead of the keys. */
  notice?: string;
  /** Context usage at the right end where there is no top bar. */
  usage?: ContextUsageView;
}

/** `Enter:send │ Ctrl+O:transcript │ ?:shortcuts` — keys bold, labels dim; a notice leads in warning color. */
export const HintLine: React.FC<HintLineProps> = ({ keys, notice, usage }) => {
  const theme = useTheme();
  return (
    <Box paddingX={1} flexDirection="row">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {notice ? <Text color={theme.colors.warning}>{notice}</Text> : null}
          {keys.map((hint, index) => (
            <React.Fragment key={hint.label}>
              {index > 0 || notice ? <Text color={theme.colors.dim}>{SEPARATOR}</Text> : null}
              <Text color={theme.colors.hi} bold>{hint.key}</Text>
              <Text color={theme.colors.dim}>:{hint.label}</Text>
            </React.Fragment>
          ))}
        </Text>
      </Box>
      {usage ? <Box flexShrink={0} marginLeft={1}><ContextUsage usage={usage} /></Box> : null}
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

/** A running command's last lines under a blue left border, after `…` for what scrolled away. */
const CommandOutput: React.FC<{ lines: readonly string[] }> = ({ lines }) => {
  const theme = useTheme();
  return (
    <Box flexDirection="column" paddingLeft={3} paddingRight={1}>
      {["…", ...lines].map((line, index) => (
        <Text key={index} wrap="truncate">
          <Text color={theme.colors.accent}>│ </Text>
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
        {waiting ? <Text color={theme.colors.faint}>◆ </Text> : <Text><Spinner color={theme.colors.accent} /> </Text>}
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
