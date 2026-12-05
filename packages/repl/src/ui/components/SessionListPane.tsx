/**
 * Live Session List pane (`Ctrl+\` / `Ctrl+G`, FEATURE_324 U17).
 *
 * Renders inside the left main pane on fullscreen terminals (leaving the right
 * TaskPanel intact) or as a full-screen overlay in inline mode. Highlights the
 * selected session with an inline preview box; direct approval/reply actions
 * activate only when the preview is displaying concrete pending details.
 */
import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { Spinner } from "./LoadingIndicator.js";
import { canQuickReplyTo, type SessionListItem, type SessionListModel } from "./session-list-model.js";

export interface SessionListPaneProps {
  readonly model: SessionListModel;
  readonly selectedIndex: number;
  readonly currentSessionTitle?: string;
  readonly replyMode: boolean;
  readonly replyDraft: string;
  readonly feedbackNotice?: string;
  readonly width: number;
  readonly height?: number;
  /** True when rendered as an inline full-screen overlay rather than inside the fullscreen left pane. */
  readonly framedOverlay?: boolean;
}

const SessionRowCard: React.FC<{
  readonly item: SessionListItem;
  readonly selected: boolean;
}> = ({ item, selected }) => {
  const theme = useTheme();
  const icon = item.group === "needs_you" ? "●" : item.group === "running" ? null : "◇";
  const iconColor = item.group === "needs_you" ? theme.colors.accent : theme.colors.dim;

  const headerLine = (
    <Box flexDirection="row">
      <Box flexGrow={1} flexShrink={1} overflow="hidden">
        <Text wrap="truncate">
          {icon ? (
            <Text color={iconColor}>{icon} </Text>
          ) : (
            <Text><Spinner color={theme.colors.accent} /> </Text>
          )}
          <Text color={selected || item.isCurrent || item.group === "needs_you" ? theme.colors.hi : theme.colors.text} bold={selected || item.group === "needs_you"}>
            {item.title}
          </Text>
          {item.cwdLabel ? <Text color={theme.colors.dim}> · {item.cwdLabel}</Text> : null}
        </Text>
      </Box>
      {item.timeLabel ? (
        <Box flexShrink={0} marginLeft={1}>
          <Text color={item.isCurrent ? theme.colors.accent : theme.colors.dim}>{item.timeLabel}</Text>
        </Box>
      ) : null}
    </Box>
  );

  if (!selected) {
    return (
      <Box flexDirection="column" paddingX={1} marginBottom={0}>
        {headerLine}
        {item.summaryText ? (
          <Box paddingLeft={2}>
            <Text color={theme.colors.dim} wrap="truncate">{item.summaryText}</Text>
          </Box>
        ) : null}
      </Box>
    );
  }

  const preview = item.interactionPreview;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.colors.accent}
      paddingX={1}
    >
      {headerLine}
      {preview ? (
        <Box flexDirection="column" marginTop={0}>
          {preview.detail ? (
            <Box paddingLeft={2}>
              <Text color={theme.colors.dim} wrap="truncate">│ {preview.detail}</Text>
            </Box>
          ) : null}
          <Box paddingLeft={2}>
            <Text color={theme.colors.hi} bold wrap="truncate">│ {preview.headline}</Text>
          </Box>
          {/* Wrapped, not truncated: approving from here needs the whole content in view. */}
          {preview.body?.map((line, index) => (
            <Box key={index} paddingLeft={4}>
              <Text color={theme.colors.text} wrap="wrap">{line || " "}</Text>
            </Box>
          ))}
          {preview.actions.length > 0 ? (
            <Box paddingLeft={2}>
              <Text wrap="truncate">
                <Text color={theme.colors.accent}>› </Text>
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
        <Box paddingLeft={2}>
          <Text color={theme.colors.dim} wrap="truncate">{item.summaryText}</Text>
        </Box>
      ) : null}
    </Box>
  );
};

export const SessionListPane: React.FC<SessionListPaneProps> = ({
  model,
  selectedIndex,
  currentSessionTitle,
  replyMode,
  replyDraft,
  feedbackNotice,
  width,
  height,
  framedOverlay = false,
}) => {
  const theme = useTheme();
  const selectedItem = model.rows[selectedIndex];
  const needsYouStart = 0;
  const runningStart = model.needsYou.length;
  const idleStart = runningStart + model.running.length;

  const canDirectApprove = Boolean(selectedItem?.interactionPreview && selectedItem.interactionPreview.actions.length > 0);
  const canQuickReply = canQuickReplyTo(selectedItem);
  const backLabel = currentSessionTitle ? `back to ${currentSessionTitle}` : "back";

  return (
    <Box
      flexDirection="column"
      width={width}
      {...(height !== undefined ? { height } : { flexGrow: 1 })}
      {...(framedOverlay ? { borderStyle: "round" as const, borderColor: theme.colors.accent } : {})}
      paddingX={1}
    >
      {/* Header */}
      <Box flexDirection="row" flexShrink={0}>
        <Box flexGrow={1} flexShrink={1} overflow="hidden">
          <Text wrap="truncate">
            <Text color={theme.colors.hi} bold>Sessions</Text>
            <Text color={theme.colors.dim}> {model.totalCount} · {model.showAllProjects ? "all projects" : "this project"}</Text>
          </Text>
        </Box>
        <Box flexShrink={0} marginLeft={1}>
          <Text color={theme.colors.dim}>
            <Text color={theme.colors.hi} bold>a</Text>:{model.showAllProjects ? "this project" : "all"} │ <Text color={theme.colors.hi} bold>Esc</Text> back
          </Text>
        </Box>
      </Box>

      {/* Grouped session list */}
      <Box flexDirection="column" flexGrow={1} overflowY="hidden" marginTop={1}>
        {model.rows.length === 0 ? (
          <Text color={theme.colors.dim}>No active sessions found in {model.showAllProjects ? "Host" : "this project"}.</Text>
        ) : (
          <>
            {model.needsYou.length > 0 ? (
              <Box flexDirection="column" marginBottom={1}>
                <Text color={theme.colors.accent} bold>▾ Needs you {model.needsYou.length}</Text>
                {model.needsYou.map((item, idx) => (
                  <SessionRowCard
                    key={item.session.id}
                    item={item}
                    selected={needsYouStart + idx === selectedIndex}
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
                  />
                ))}
              </Box>
            ) : null}
          </>
        )}
      </Box>

      {/* Optional feedback or quick-reply box */}
      {feedbackNotice ? (
        <Box flexShrink={0}>
          <Text color={theme.colors.accent} wrap="truncate">◆ {feedbackNotice}</Text>
        </Box>
      ) : null}

      {canQuickReply && selectedItem ? (
        <Box
          flexShrink={0}
          borderStyle="round"
          borderColor={replyMode ? theme.colors.accent : theme.colors.dim}
          paddingX={1}
        >
          <Text wrap="truncate">
            <Text color={theme.colors.accent} bold>&gt; </Text>
            {replyMode ? (
              <Text color={theme.colors.hi}>{replyDraft}█</Text>
            ) : (
              <Text color={theme.colors.dim}>Reply to {selectedItem.title}… (press r)</Text>
            )}
          </Text>
        </Box>
      ) : null}

      {/* Footer hints */}
      <Box flexShrink={0}>
        <Text color={theme.colors.dim} wrap="truncate">
          {replyMode ? (
            <>
              <Text color={theme.colors.hi} bold>Enter</Text>:send │ <Text color={theme.colors.hi} bold>Esc</Text>:cancel reply
            </>
          ) : (
            <>
              <Text color={theme.colors.hi} bold>↑↓</Text>:preview
              {" │ "}
              <Text color={theme.colors.hi} bold>Enter</Text>:open
              {canDirectApprove && selectedItem?.interactionPreview ? (
                <> │ <Text color={theme.colors.hi} bold>1-{selectedItem.interactionPreview.actions.length}</Text>:approve</>
              ) : null}
              {canQuickReply ? <> │ <Text color={theme.colors.hi} bold>r</Text>:reply</> : null}
              {" │ "}
              <Text color={theme.colors.hi} bold>n</Text>:new
              {" │ "}
              <Text color={theme.colors.hi} bold>Esc</Text>:{backLabel}
            </>
          )}
        </Text>
      </Box>
    </Box>
  );
};
