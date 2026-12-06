import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { ClientSessionSummary } from '@kodax-ai/coding/client-contract';
import { Box, Text, render, useApp, useInput, useTerminalSize } from '../tui/renderer-runtime.js';
import { SYMBOLS, useTheme } from './themes/index.js';
import { resolveInteractiveSurfacePreference } from '../tui/runtime.js';
import { formatSessionTimestamp } from '../session/session-recency.js';

const SELECTION_TRANSITION_PAINT_MS = 40;

function SelectionLoadingIndicator(): React.ReactElement {
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const timer = setInterval(() => setFrame((current) => (current + 1) % frames.length), 120);
    return () => clearInterval(timer);
  }, []);
  return <Text>{frames[frame]} Loading selected session...</Text>;
}

export type SessionPickerItem = Pick<
  ClientSessionSummary,
  'id' | 'title' | 'msgCount' | 'createdAt' | 'lastMessageAt' | 'surface'
>;

export interface SessionPickerPage {
  readonly items: readonly SessionPickerItem[];
  readonly selectedIndex: number;
  readonly pageStart: number;
  readonly pageIndex: number;
  readonly pageCount: number;
}

export function filterSessionPickerItems(
  sessions: readonly SessionPickerItem[],
  query: string,
): SessionPickerItem[] {
  const tokens = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...sessions];
  return sessions.filter((session) => {
    const searchable = [
      session.title,
      session.id,
      session.surface ?? '',
      session.createdAt ?? '',
      session.lastMessageAt ?? '',
      String(session.msgCount),
    ].join(' ').toLocaleLowerCase();
    return tokens.every((token) => searchable.includes(token));
  });
}

export function buildSessionPickerPage(
  sessions: readonly SessionPickerItem[],
  selectedIndex: number,
  pageSize: number,
): SessionPickerPage {
  const safePageSize = Math.max(1, pageSize);
  const safeSelected = sessions.length === 0
    ? 0
    : Math.max(0, Math.min(selectedIndex, sessions.length - 1));
  const pageStart = Math.floor(safeSelected / safePageSize) * safePageSize;
  return {
    items: sessions.slice(pageStart, pageStart + safePageSize),
    selectedIndex: safeSelected,
    pageStart,
    pageIndex: Math.floor(pageStart / safePageSize),
    pageCount: Math.max(1, Math.ceil(sessions.length / safePageSize)),
  };
}

export function SessionPicker({
  sessions,
  onSelect,
  onSelectionError,
  onCancel,
  pageSize = 8,
}: {
  readonly sessions: readonly SessionPickerItem[];
  readonly onSelect: (session: SessionPickerItem) => void | Promise<void>;
  readonly onSelectionError: (error: unknown) => void;
  readonly onCancel: () => void;
  readonly pageSize?: number;
}): React.ReactElement {
  const { exit } = useApp();
  const [query, setQuery] = useState('');
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [selectionPending, setSelectionPending] = useState(false);
  const selectionPendingRef = useRef(false);
  const filtered = useMemo(() => filterSessionPickerItems(sessions, query), [sessions, query]);
  const page = buildSessionPickerPage(filtered, selectedIndex, pageSize);
  const selectedSession = filtered[page.selectedIndex];

  useInput((input, key) => {
    if (selectionPendingRef.current) return;
    if (key.escape || (key.ctrl && input === 'c')) {
      onCancel();
      exit();
      return;
    }
    if (key.return) {
      const selected = filtered[page.selectedIndex];
      if (selected) {
        selectionPendingRef.current = true;
        setSelectionPending(true);
        void (async () => {
          await new Promise((resolve) => setTimeout(resolve, SELECTION_TRANSITION_PAINT_MS));
          try {
            await onSelect(selected);
          } catch (error: unknown) {
            onSelectionError(error);
          } finally {
            exit();
          }
        })();
      }
      return;
    }
    if (key.upArrow) setSelectedIndex((current) => Math.max(0, current - 1));
    else if (key.downArrow) setSelectedIndex((current) => Math.min(Math.max(0, filtered.length - 1), current + 1));
    else if (key.pageUp) setSelectedIndex((current) => Math.max(0, current - pageSize));
    else if (key.pageDown) setSelectedIndex((current) => Math.min(Math.max(0, filtered.length - 1), current + pageSize));
    else if (key.home) setSelectedIndex(0);
    else if (key.end) setSelectedIndex(Math.max(0, filtered.length - 1));
    else if (key.tab) {
      const selected = filtered[page.selectedIndex];
      if (selected) {
        setQuery(selected.title);
        setSelectedIndex(0);
      }
    } else if (key.backspace || key.delete) {
      setQuery((current) => current.slice(0, -1));
      setSelectedIndex(0);
    } else if (input && !key.ctrl && !key.meta && !key.super) {
      setQuery((current) => current + input);
      setSelectedIndex(0);
    }
  });

  const theme = useTheme();
  const { columns } = useTerminalSize();
  const position = `${selectedSession ? page.selectedIndex + 1 : 0}/${filtered.length} · page ${page.pageIndex + 1}/${page.pageCount}`;

  // Same look as the in-REPL overlays (OverlayFrame); this picker runs before the REPL,
  // without key layers, so its hint row is written out here.
  return (
    <Box flexDirection="column">
      <Box flexDirection="row" paddingX={1}>
        <Box flexGrow={1}><Text color={theme.colors.hi} bold>{SYMBOLS.done} Resume a session</Text></Box>
        <Text color={theme.colors.dim}>{position}</Text>
      </Box>
      <Box paddingX={1}><Text color={theme.colors.faint}>{'─'.repeat(Math.max(1, columns - 2))}</Text></Box>
      <Box paddingX={1}>
        <Text>
          <Text color={theme.colors.focus} bold>/ </Text>
          {query ? <Text color={theme.colors.hi}>{query}</Text> : <Text color={theme.colors.dim}>search</Text>}
        </Text>
      </Box>
      <Box flexDirection="column" paddingX={1}>
        {page.items.length === 0 ? <Text color={theme.colors.dim}>No matching sessions.</Text> : null}
        {page.items.map((session, offset) => (
          <SessionPickerRow key={session.id} session={session} selected={page.pageStart + offset === page.selectedIndex} />
        ))}
      </Box>
      <Box paddingX={1}>
        {selectionPending ? <SelectionLoadingIndicator /> : (
          <Text wrap="truncate">
            {PICKER_HINTS.map(([key, label], index) => (
              <React.Fragment key={key}>
                {index > 0 ? <Text color={theme.colors.dim}>{SYMBOLS.separator}</Text> : null}
                <Text color={theme.colors.hi} bold>{key}</Text>
                <Text color={theme.colors.dim}>:{label}</Text>
              </React.Fragment>
            ))}
          </Text>
        )}
      </Box>
    </Box>
  );
}

const PICKER_HINTS: readonly (readonly [string, string])[] = [
  ['↑↓', 'select'],
  ['PgUp/PgDn', 'page'],
  ['Tab', 'complete'],
  ['Enter', 'resume'],
  ['Esc', 'cancel'],
];

function SessionPickerRow({ session, selected }: {
  readonly session: SessionPickerItem;
  readonly selected: boolean;
}): React.ReactElement {
  const theme = useTheme();
  const title = session.title.trim() || 'Untitled session';
  const surface = session.surface ? `${SYMBOLS.attribute}${session.surface}` : '';
  const details = `${SYMBOLS.attribute}${session.msgCount} msgs${surface}${SYMBOLS.attribute}${session.id.slice(-8)}`;
  return (
    <Box flexDirection="row" {...(selected ? { backgroundColor: theme.colors.band } : {})}>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          <Text color={theme.colors.focus}>{selected ? SYMBOLS.selected : ' '} </Text>
          <Text color={selected ? theme.colors.hi : theme.colors.text} bold={selected}>{title}</Text>
          <Text color={theme.colors.dim}>{details}</Text>
        </Text>
      </Box>
      <Box flexShrink={0} marginLeft={1}>
        <Text color={theme.colors.dim}>{formatSessionTimestamp(session.lastMessageAt ?? session.createdAt)}</Text>
      </Box>
    </Box>
  );
}

export interface SessionPickerRunOptions {
  readonly prepareSelection?: (session: SessionPickerItem) => Promise<void>;
}

export async function runSessionPicker(
  sessions: readonly SessionPickerItem[],
  options: SessionPickerRunOptions = {},
): Promise<SessionPickerItem | undefined> {
  if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    throw new Error(
      'Searchable session resume requires an interactive terminal. '
      + 'Pass an exact session ID or title to -r/--resume instead.',
    );
  }

  let selected: SessionPickerItem | undefined;
  let cancelled = false;
  let selectionFailed = false;
  let selectionPrepared = false;
  let selectionError: unknown;
  const preserveRawModeOnSelect = resolveInteractiveSurfacePreference() === 'ink';
  const pageSize = Math.max(4, Math.min(12, (process.stdout.rows ?? 24) - 8));
  const instance = render(
    <SessionPicker
      sessions={sessions}
      pageSize={pageSize}
      onSelect={async (session) => {
        selected = session;
        await options.prepareSelection?.(session);
        selectionPrepared = true;
      }}
      onSelectionError={(error) => {
        selectionFailed = true;
        selectionError = error;
      }}
      onCancel={() => { cancelled = true; }}
    />,
    {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      exitOnCtrlC: false,
      patchConsole: false,
      preserveRawModeOnUnmount: () => preserveRawModeOnSelect && selectionPrepared,
    },
  );
  try {
    await instance.waitUntilExit();
  } finally {
    instance.unmount();
    instance.cleanup();
  }
  if (selectionFailed) throw selectionError;
  if (!selected && !cancelled) {
    throw new Error('Session picker exited unexpectedly before selection or cancellation.');
  }
  return selected;
}
