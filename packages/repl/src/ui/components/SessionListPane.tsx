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
import { OverlayFrame } from "./OverlayFrame.js";
import type { LineField } from "../utils/line-field.js";
import { canQuickReplyTo, type SessionListItem, type SessionListModel } from "./session-list-model.js";

export interface SessionListPaneProps {
  readonly model: SessionListModel;
  readonly selectedIndex: number;
  readonly replyMode: boolean;
  readonly replyField: LineField;
  readonly feedbackNotice?: string;
  readonly width: number;
  readonly height?: number;
  /** A click on a row opens it, as Enter does. */
  readonly onActivateRow?: (index: number) => void;
}

const SessionRowCard: React.FC<{
  readonly item: SessionListItem;
  readonly selected: boolean;
  readonly onActivate?: () => void;
}> = ({ item, selected, onActivate }) => {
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
      <Box flexDirection="column" paddingX={1} marginBottom={0}>
        {headerLine}
        {item.summaryText ? (
          <Box paddingLeft={4}>
            <Text color={theme.colors.dim} wrap="truncate">{item.summaryText}</Text>
          </Box>
        ) : null}
      </Box>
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
          {/* Wrapped, not truncated: approving from here needs the whole content in view. */}
          {preview.body?.map((line, index) => (
            <Box key={index} paddingLeft={6}>
              <Text color={theme.colors.text} wrap="wrap">{line || " "}</Text>
            </Box>
          ))}
          {preview.actions.length > 0 ? (
            <Box paddingLeft={4}>
              <Text wrap="truncate">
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

  const canQuickReply = canQuickReplyTo(selectedItem);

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

  return (
    <OverlayFrame
      title="Sessions"
      subject={model.showAllProjects ? "all projects" : "this project"}
      status={String(model.totalCount)}
      width={width}
      {...(height !== undefined ? { height } : {})}
      footer={footer}
    >
      {model.rows.length === 0 ? (
        <Text color={theme.colors.dim}>No active sessions found in {model.showAllProjects ? "Host" : "this project"}.</Text>
      ) : (
        <>
          {model.needsYou.length > 0 ? (
            <Box flexDirection="column" marginBottom={1}>
              <Text color={theme.colors.focus} bold>▾ Needs you {model.needsYou.length}</Text>
              {model.needsYou.map((item, idx) => (
                <SessionRowCard
                  key={item.session.id}
                  item={item}
                  selected={needsYouStart + idx === selectedIndex}
                  onActivate={onActivateRow && (() => onActivateRow(needsYouStart + idx))}
                />
              ))}
            </Box>
          ) : null}

          {model.running.length > 0 ? (
            <Box flexDirection="column" marginBottom={1}>
              <Text color={theme.colors.dim}>▾ Running <Text color={theme.colors.hi} bold>{model.running.length}</Text></Text>
              {model.running.map((item, idx) => (
                <SessionRowCard
                  key={item.session.id}
                  item={item}
                  selected={runningStart + idx === selectedIndex}
                  onActivate={onActivateRow && (() => onActivateRow(runningStart + idx))}
                />
              ))}
            </Box>
          ) : null}

          {model.idle.length > 0 ? (
            <Box flexDirection="column">
              <Text color={theme.colors.dim}>▾ Idle <Text color={theme.colors.hi} bold>{model.idle.length}</Text></Text>
              {model.idle.map((item, idx) => (
                <SessionRowCard
                  key={item.session.id}
                  item={item}
                  selected={idleStart + idx === selectedIndex}
                  onActivate={onActivateRow && (() => onActivateRow(idleStart + idx))}
                />
              ))}
            </Box>
          ) : null}
        </>
      )}
    </OverlayFrame>
  );
};
