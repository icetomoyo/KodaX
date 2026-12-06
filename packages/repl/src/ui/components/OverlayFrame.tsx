/**
 * The one frame every overlay uses (FEATURE_333 V14): a `◆ title · subject`
 * row, one rule, optional rows that stay put, the body with a scrollbar when
 * it overflows, optional footer rows, and the hint line. Rounded boxes stay
 * for the composer and the cards that wait for an answer.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { OVERLAY_CHROME_ROWS, useTheme } from "../themes/index.js";
import { HintLine } from "./ShellChrome.js";
import { scrollbarThumb } from "./list-scroll.js";

export interface OverlayScroll {
  readonly offset: number;
  readonly viewport: number;
  readonly total: number;
}

export interface OverlayFrameProps {
  readonly title: string;
  /** What the overlay shows, after ` · `. */
  readonly subject?: string;
  /** Dim words after the subject, such as a diff's +/- totals. */
  readonly detail?: string;
  /** Right end of the title row: a status or a position. */
  readonly status?: React.ReactNode;
  readonly width: number;
  /** Fixed height; without it the frame grows to fill its parent. */
  readonly height?: number;
  /** Rows under the rule that stay put while the body scrolls. */
  readonly fixedRows?: React.ReactNode;
  /** Where the body is scrolled to; a scrollbar appears when it overflows. */
  readonly scroll?: OverlayScroll;
  /** Rows between the body and the hint line, such as a reply box. */
  readonly footer?: React.ReactNode;
  readonly children?: React.ReactNode;
}

/** Body rows left in an overlay `height` rows tall that has `fixedRows` under its rule. */
export function overlayBodyRows(height: number, fixedRows = 0): number {
  return Math.max(4, height - OVERLAY_CHROME_ROWS - fixedRows);
}

const Scrollbar: React.FC<{ readonly scroll: OverlayScroll }> = ({ scroll }) => {
  const theme = useTheme();
  const thumb = scrollbarThumb(scroll);
  if (!thumb) return null;
  return (
    <Box flexDirection="column" width={1} flexShrink={0}>
      {Array.from({ length: scroll.viewport }, (_, row) => {
        const onThumb = row >= thumb.start && row < thumb.start + thumb.size;
        return <Text key={row} color={onThumb ? theme.colors.dim : theme.colors.faint}>{onThumb ? "┃" : "│"}</Text>;
      })}
    </Box>
  );
};

export const OverlayFrame: React.FC<OverlayFrameProps> = ({
  title,
  subject,
  detail,
  status,
  width,
  height,
  fixedRows,
  scroll,
  footer,
  children,
}) => {
  const theme = useTheme();
  return (
    <Box flexDirection="column" width={width} {...(height !== undefined ? { height } : { flexGrow: 1 })}>
      <Box flexDirection="row" flexShrink={0} paddingX={1}>
        <Box flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.hi} bold>◆ {title}</Text>
            {subject ? <Text color={theme.colors.faint}> · </Text> : null}
            {subject ? <Text color={theme.colors.hi}>{subject}</Text> : null}
            {detail ? <Text color={theme.colors.dim}>  {detail}</Text> : null}
          </Text>
        </Box>
        {status !== undefined && status !== null ? (
          <Box flexShrink={0} marginLeft={1}>
            {typeof status === "string" ? <Text color={theme.colors.dim}>{status}</Text> : status}
          </Box>
        ) : null}
      </Box>
      <Box flexShrink={0} paddingX={1}>
        <Text color={theme.colors.faint}>{"─".repeat(Math.max(1, width - 2))}</Text>
      </Box>
      {fixedRows ? <Box flexDirection="column" flexShrink={0} paddingX={1}>{fixedRows}</Box> : null}
      <Box flexDirection="row" flexGrow={1} flexShrink={1} overflow="hidden">
        <Box flexDirection="column" flexGrow={1} flexShrink={1} paddingX={1} overflow="hidden">
          {children}
        </Box>
        {scroll ? <Scrollbar scroll={scroll} /> : null}
      </Box>
      {footer ? <Box flexDirection="column" flexShrink={0} paddingX={1}>{footer}</Box> : null}
      <Box flexShrink={0}>
        <HintLine />
      </Box>
    </Box>
  );
};
