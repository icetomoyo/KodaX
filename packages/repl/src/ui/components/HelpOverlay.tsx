/**
 * The `?` page (FEATURE_333 V16): the keys of the current screen in columns,
 * one per place keys go to, in the overlay frame; the provider and the
 * session id close the page. Esc, q or ? closes it.
 */
import React, { useState } from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { useKeyLayer } from "../contexts/KeypressContext.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
import { reduceListScroll, resolveListKey } from "./list-scroll.js";
import { arrangeHelpLines, HELP_COLUMN_GAP, type HelpCell, type HelpColumn } from "./help-page-model.js";
import stringWidth from "string-width";

export interface HelpOverlaySession {
  readonly provider: string;
  readonly model?: string;
  readonly sessionId: string;
}

export interface HelpOverlayProps {
  readonly columns: readonly HelpColumn[];
  readonly session?: HelpOverlaySession;
  readonly width: number;
  readonly height: number;
  readonly onClose: () => void;
}

const pad = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - stringWidth(text)));

const HelpCellText: React.FC<{ readonly cell: HelpCell; readonly last: boolean }> = ({ cell, last }) => {
  const theme = useTheme();
  const gap = last ? "" : " ".repeat(HELP_COLUMN_GAP);
  if (cell.kind === "title") return <Text color={theme.colors.hi} bold>{pad(cell.text, cell.width)}{gap}</Text>;
  if (cell.kind === "blank") return <Text>{" ".repeat(cell.width)}{gap}</Text>;
  const label = pad(cell.label, cell.width - cell.keyWidth - 2);
  return (
    <Text>
      <Text color={theme.colors.text}>{pad(cell.key, cell.keyWidth)}  </Text>
      <Text color={theme.colors.dim}>{label}{gap}</Text>
    </Text>
  );
};

export const HelpOverlay: React.FC<HelpOverlayProps> = ({ columns, session, width, height, onClose }) => {
  const theme = useTheme();
  const [offset, setOffset] = useState(0);
  const lines = arrangeHelpLines(columns, Math.max(20, width - 3));
  const bodyRows = overlayBodyRows(height, session ? 1 : 0);
  const clamped = Math.max(0, Math.min(offset, lines.length - bodyRows));

  useKeyLayer({
    scope: "list",
    surface: "help",
    modal: true,
    hints: [{ key: "↑↓", label: "scroll" }, { key: "Esc", label: "back" }],
    otherwise: (key) => {
      const action = key.sequence === "?" && !key.ctrl && !key.meta ? { type: "close" as const } : resolveListKey(key);
      if (action?.type === "close") {
        onClose();
        return true;
      }
      if (!action) return false;
      setOffset((prev) => reduceListScroll({ count: lines.length, viewport: bodyRows, offset: prev }, action).offset);
      return true;
    },
  });

  const footer = session ? (
    <Text color={theme.colors.dim} wrap="truncate">
      {session.model ? `${session.provider}/${session.model}` : session.provider} · session {session.sessionId}
    </Text>
  ) : undefined;

  return (
    <OverlayFrame
      title="Shortcuts"
      width={width}
      height={height}
      scroll={{ offset: clamped, viewport: bodyRows, total: lines.length }}
      footer={footer}
    >
      {lines.slice(clamped, clamped + bodyRows).map((line, index) => (
        <Box key={clamped + index} height={1}>
          <Text wrap="truncate">
            {line.length === 0 ? " " : line.map((cell, column) => (
              <HelpCellText key={column} cell={cell} last={column === line.length - 1} />
            ))}
          </Text>
        </Box>
      ))}
    </OverlayFrame>
  );
};
