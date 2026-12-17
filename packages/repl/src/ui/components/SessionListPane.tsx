/**
 * Live Session List pane (`Ctrl+\` / `Ctrl+G`, FEATURE_324 U17).
 *
 * Renders in the shared overlay frame, inside the left main pane on fullscreen
 * terminals (leaving the right TaskPanel intact) or over the whole screen in
 * inline mode. The selected
 * session gets the band, the `❯` marker and its preview; direct approval/reply actions
 * activate only when the preview is displaying concrete pending details.
 */
import React from "react";
import { Box, ClickTarget, Text } from "../tui.js";
import { SYMBOLS, useTheme } from "../themes/index.js";
import { Spinner } from "./LoadingIndicator.js";
import { LineFieldText } from "./LineFieldText.js";
import { OverlayFrame, overlayBodyRows } from "./OverlayFrame.js";
import type { LineField } from "../utils/line-field.js";
import {
  canQuickReplyTo,
  estimateSessionRowHeight,
  isSessionPreviewFullyVisible,
  type SessionListItem,
  type SessionListModel,
} from "./session-list-model.js";

export interface SessionListPaneProps {
  readonly model: SessionListModel;
  readonly selectedIndex: number;
  readonly replyMode: boolean;
  readonly replyField: LineField;
  readonly filterMode?: boolean;
  readonly filterField?: LineField;
  readonly feedbackNotice?: string;
  readonly width: number;
  readonly height?: number;
  /** A click on a row opens it, as Enter does. */
  readonly onActivateRow?: (index: number) => void;
}

export interface SessionPaneBlock<T = React.ReactNode> {
  readonly key: string;
  readonly rowIndex?: number;
  /** Estimated visual row height of this block (used for viewport windowing). */
  readonly height: number;
  readonly node: T;
}

/**
 * Slices session blocks to fit `maxRows` while keeping the selected session row
 * inside the visible window, returning scroll metrics for `OverlayFrame`.
 */
export function windowSessionListBlocks<T>(
  blocks: readonly SessionPaneBlock<T>[],
  selectedIndex: number,
  maxRows: number | undefined,
): {
  readonly visible: readonly SessionPaneBlock<T>[];
  readonly offset: number;
  readonly total: number;
  readonly viewport: number;
} {
  const total = blocks.reduce((sum, b) => sum + b.height, 0);
  if (maxRows === undefined || total <= maxRows) {
    return { visible: blocks, offset: 0, total, viewport: maxRows ?? total };
  }
  const viewport = Math.max(2, maxRows);
  const blockTops: number[] = [];
  let cursor = 0;
  for (const block of blocks) {
    blockTops.push(cursor);
    cursor += block.height;
  }
  const selectedBlockIdx = blocks.findIndex((b) => b.rowIndex === selectedIndex);
  const selectedTop = selectedBlockIdx >= 0 ? blockTops[selectedBlockIdx]! : 0;
  const selectedHeight = selectedBlockIdx >= 0 ? blocks[selectedBlockIdx]!.height : 1;
  const centered = selectedTop - Math.floor((viewport - selectedHeight) / 2);
  const targetStart = Math.max(0, Math.min(centered, total - viewport));

  // Find the first block at or before targetStart, then include blocks until viewport is filled.
  let startIdx = 0;
  for (let i = 0; i < blocks.length; i += 1) {
    if (blockTops[i]! <= targetStart) startIdx = i;
    else break;
  }
  // Always ensure the selected block itself is included.
  if (selectedBlockIdx >= 0 && startIdx > selectedBlockIdx) startIdx = selectedBlockIdx;

  const visible: SessionPaneBlock<T>[] = [];
  let used = 0;
  for (let i = startIdx; i < blocks.length; i += 1) {
    const b = blocks[i]!;
    if (visible.length > 0 && used + b.height > viewport) break;
    visible.push(b);
    used += b.height;
  }
  // If selected block fell past the bottom, walk backwards from selectedBlockIdx to guarantee visibility.
  if (selectedBlockIdx >= 0 && !visible.some((b) => b.rowIndex === selectedIndex)) {
    visible.length = 0;
    used = 0;
    let firstIncluded = selectedBlockIdx;
    for (let i = selectedBlockIdx; i >= 0; i -= 1) {
      const b = blocks[i]!;
      if (visible.length > 0 && used + b.height > viewport) break;
      visible.unshift(b);
      used += b.height;
      firstIncluded = i;
    }
    return { visible, offset: blockTops[firstIncluded] ?? 0, total, viewport };
  }
  return { visible, offset: blockTops[startIdx] ?? 0, total, viewport };
}

const SessionRowCard: React.FC<{
  readonly item: SessionListItem;
  readonly selected: boolean;
  readonly previewFullyVisible?: boolean;
  readonly onActivate?: () => void;
}> = ({ item, selected, previewFullyVisible = true, onActivate }) => {
  const theme = useTheme();
  // Waiting for you is a blue `◆`, as on the card it opens.
  const icon = item.group === "needs_you" ? SYMBOLS.done : item.group === "running" ? null : "◇";
  const iconColor = item.group === "needs_you" ? theme.colors.focus : theme.colors.dim;

  const headerLine = (
    <Box flexDirection="row" backgroundColor={selected ? theme.colors.band : undefined}>
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          <Text color={theme.colors.focus}>{selected ? `${SYMBOLS.selected} ` : "  "}</Text>
          {icon ? (
            <Text color={iconColor}>{icon} </Text>
          ) : (
            <Text><Spinner color={theme.colors.text} /> </Text>
          )}
          <Text color={item.isCurrent || item.group === "needs_you" ? theme.colors.hi : theme.colors.text} bold={item.group === "needs_you"}>
            {item.title}
          </Text>
          {item.cwdLabel ? <Text color={theme.colors.dim}> · {item.cwdLabel}</Text> : null}
        </Text>
      </Box>
      {item.timeLabel ? (
        <Box flexShrink={0} marginLeft={1}>
          <Text color={item.isCurrent ? theme.colors.hi : theme.colors.dim}>{item.timeLabel}</Text>
        </Box>
      ) : null}
    </Box>
  );

  if (!selected) {
    return (
      <ClickTarget onActivate={onActivate} flexDirection="column" paddingX={1} marginBottom={0}>
        {headerLine}
        {item.summaryText ? (
          <Box paddingLeft={4}>
            <Text color={theme.colors.dim} wrap="truncate">{item.summaryText}</Text>
          </Box>
        ) : null}
      </ClickTarget>
    );
  }

  const preview = item.interactionPreview;
  return (
    <ClickTarget
      onActivate={onActivate}
      flexDirection="column"
      paddingX={1}
    >
      {headerLine}
      {preview ? (
        <Box flexDirection="column" marginTop={0}>
          {preview.detail ? (
            <Box paddingLeft={4}>
              <Text color={theme.colors.dim} wrap="truncate">│ {preview.detail}</Text>
            </Box>
          ) : null}
          <Box paddingLeft={4}>
            <Text color={theme.colors.hi} bold wrap="truncate">│ {preview.headline}</Text>
          </Box>
          {previewFullyVisible ? (
            <>
              {/* Wrapped, not truncated: approving from here needs the whole content in view. */}
              {preview.body?.map((line, index) => (
                <Box key={index} paddingLeft={6}>
                  <Text color={theme.colors.text} wrap="wrap">{line || " "}</Text>
                </Box>
              ))}
              {preview.actions.length > 0 ? (
                <Box paddingLeft={4}>
                  <Text wrap="wrap">
                    <Text color={theme.colors.dim}>› </Text>
                    {preview.actions.map((action, idx) => (
                      <React.Fragment key={action.key}>
                        {idx > 0 ? <Text color={theme.colors.dim}>   </Text> : null}
                        <Text color={theme.colors.hi} bold>{action.key} </Text>
                        <Text color={theme.colors.text}>{action.label}</Text>
                      </React.Fragment>
                    ))}
                  </Text>
                </Box>
              ) : null}
            </>
          ) : (
            <Box paddingLeft={4}>
              <Text color={theme.colors.warning} wrap="truncate">
                │ Preview exceeds viewport — press Enter to inspect full card.
              </Text>
            </Box>
          )}
        </Box>
      ) : item.summaryText ? (
        <Box paddingLeft={4}>
          <Text color={theme.colors.dim} wrap="truncate">{item.summaryText}</Text>
        </Box>
      ) : null}
    </ClickTarget>
  );
};

export const SessionListPane: React.FC<SessionListPaneProps> = ({
  model,
  selectedIndex,
  replyMode,
  replyField,
  filterMode = false,
  filterField,
  feedbackNotice,
  width,
  height,
  onActivateRow,
}) => {
  const theme = useTheme();
  const selectedItem = model.rows[selectedIndex];
  const needsYouStart = 0;
  const runningStart = model.needsYou.length;
  const idleStart = runningStart + model.running.length;

  const filterText = filterField?.text ?? "";
  const showFilterRow = filterMode || filterText.length > 0;
  const selectedPreviewVisible = isSessionPreviewFullyVisible({
    item: selectedItem,
    width,
    height,
    showFilterRow,
    hasFeedbackNotice: Boolean(feedbackNotice),
  });
  const canQuickReply = selectedPreviewVisible && canQuickReplyTo(selectedItem);
  const fixedRows = showFilterRow ? (
    <Box flexDirection="row">
      <Text color={filterMode ? theme.colors.focus : theme.colors.dim} bold>/ </Text>
      {filterMode && filterField ? (
        <LineFieldText field={filterField} placeholder="Filter sessions by title or path…" />
      ) : (
        <Text color={theme.colors.hi} wrap="truncate">{filterText}</Text>
      )}
    </Box>
  ) : undefined;

  const footerRows = (feedbackNotice ? 1 : 0) + (canQuickReply && selectedItem ? 3 : 0);
  const footer = feedbackNotice || (canQuickReply && selectedItem) ? (
    <>
      {feedbackNotice ? (
        <Text color={theme.colors.hi} wrap="truncate">◆ {feedbackNotice}</Text>
      ) : null}
      {canQuickReply && selectedItem ? (
        <Box
          borderStyle="round"
          borderColor={replyMode ? theme.colors.focus : theme.colors.dim}
          paddingX={1}
        >
          <Text wrap="truncate">
            <Text color={theme.colors.focus} bold>{SYMBOLS.prompt} </Text>
            {replyMode ? (
              <LineFieldText field={replyField} />
            ) : (
              <Text color={theme.colors.dim}>Reply to {selectedItem.title}… (press r)</Text>
            )}
          </Text>
        </Box>
      ) : null}
    </>
  ) : undefined;

  const blocks: SessionPaneBlock[] = [];
  const pushGroup = (
    key: string,
    header: React.ReactNode,
    items: readonly SessionListItem[],
    startIndex: number,
  ): void => {
    if (items.length === 0) return;
    if (blocks.length > 0) {
      blocks.push({ key: `${key}-gap`, height: 1, node: <Text> </Text> });
    }
    blocks.push({ key: `${key}-header`, height: 1, node: header });
    items.forEach((item, idx) => {
      const rowIndex = startIndex + idx;
      const selected = rowIndex === selectedIndex;
      const rowHeight = selected && item.interactionPreview && !selectedPreviewVisible
        ? 1 + (item.interactionPreview.detail ? 1 : 0) + 2
        : estimateSessionRowHeight(item, selected, width, height !== undefined);
      blocks.push({
        key: item.session.id,
        rowIndex,
        height: rowHeight,
        node: (
          <SessionRowCard
            item={item}
            selected={selected}
            previewFullyVisible={!selected || selectedPreviewVisible}
            onActivate={onActivateRow && (() => onActivateRow(rowIndex))}
          />
        ),
      });
    });
  };

  pushGroup(
    "needs",
    <Text color={theme.colors.focus} bold>▾ Needs you {model.needsYou.length}</Text>,
    model.needsYou,
    needsYouStart,
  );
  pushGroup(
    "running",
    <Text color={theme.colors.dim}>▾ Running <Text color={theme.colors.hi} bold>{model.running.length}</Text></Text>,
    model.running,
    runningStart,
  );
  pushGroup(
    "idle",
    <Text color={theme.colors.dim}>▾ Idle <Text color={theme.colors.hi} bold>{model.idle.length}</Text></Text>,
    model.idle,
    idleStart,
  );

  const maxBodyRows = height !== undefined ? overlayBodyRows(height, (showFilterRow ? 1 : 0) + footerRows) : undefined;
  const windowed = windowSessionListBlocks(blocks, selectedIndex, maxBodyRows);
  const statusText = model.unfilteredCount !== undefined
    ? `${model.totalCount}/${model.unfilteredCount}`
    : String(model.totalCount);

  return (
    <OverlayFrame
      title="Sessions"
      subject={model.showAllProjects ? "all projects" : "this project"}
      status={statusText}
      width={width}
      {...(height !== undefined ? { height } : {})}
      fixedRows={fixedRows}
      scroll={maxBodyRows !== undefined ? { offset: windowed.offset, viewport: windowed.viewport, total: windowed.total } : undefined}
      footer={footer}
    >
      {model.rows.length === 0 ? (
        <Text color={theme.colors.dim}>
          {filterText.trim()
            ? `No sessions match "${filterText.trim()}".`
            : `No active sessions found in ${model.showAllProjects ? "Host" : "this project"}.`}
        </Text>
      ) : (
        windowed.visible.map((block) => (
          <React.Fragment key={block.key}>{block.node}</React.Fragment>
        ))
      )}
    </OverlayFrame>
  );
};
