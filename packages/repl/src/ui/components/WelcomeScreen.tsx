/**
 * TUI v2 welcome screen (FEATURE_324 U10).
 *
 * Centered Logo, ↑↓/Enter action menu (Resume, New worktree, Changelog, Quit),
 * bordered composer with `model · mode` embedded in its bottom border, and
 * version bottom-right. No top bar, no hint line, no right panel.
 */

import React from "react";
import { Box, Text } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { KODAX_BANNER_LOGO_LINES } from "../constants/banner-logo.js";
import type { TranscriptSection } from "../utils/transcript-layout.js";
import { WELCOME_ACTIONS, type WelcomeAction } from "./welcome-screen-model.js";

export interface WelcomeScreenProps {
  readonly width: number;
  readonly height: number;
  readonly fullscreen: boolean;
  readonly version: string;
  /** Currently highlighted action row, or null when focus is in the composer. */
  readonly selectedActionIndex: number | null;
  readonly actions?: readonly WelcomeAction[];
  /** Bordered composer rendered directly inside the centered hero column. */
  readonly composer: React.ReactNode;
}

export function computeWelcomeContentWidth(terminalWidth: number): number {
  return Math.min(64, Math.max(36, terminalWidth - 6));
}

/**
 * Compact TUI v2 welcome section committed once into inline scrollback
 * (`KODAX_FULLSCREEN=0`), replacing the legacy multi-line metadata banner.
 */
export function buildInlineWelcomeTranscriptSection(
  options: {
    readonly version: string;
    readonly cwd?: string;
    readonly modelLabel?: string;
    readonly actions?: readonly WelcomeAction[];
  },
): TranscriptSection {
  const versionText = options.version.startsWith("v") ? options.version : `v${options.version}`;
  const actions = options.actions ?? WELCOME_ACTIONS;
  const metaParts = [versionText, options.cwd, options.modelLabel].filter(Boolean).join("  ·  ");
  const actionLine = actions
    .map((action) => `${action.shortcut ?? action.label} ${action.label.toLowerCase()}`)
    .join(" · ");
  return {
    key: "banner",
    rows: [
      ...KODAX_BANNER_LOGO_LINES.map((line, index) => ({
        key: `banner-logo-${index}`,
        text: line.trimEnd(),
        color: "primary" as const,
        bold: true,
      })),
      { key: "banner-meta", text: `  ${metaParts}`, color: "dim" as const },
      { key: "banner-actions", text: `  ${actionLine}`, color: "dim" as const },
      { key: "banner-blank", text: " " },
    ],
  };
}

/**
 * Compact TUI v2 welcome header for inline/scrollback mode (KODAX_FULLSCREEN=0).
 * Rendered once via `<Static>` so scrollback never flickers or double-paints.
 */
export const InlineWelcomeHeader: React.FC<{
  readonly version: string;
  readonly actions?: readonly WelcomeAction[];
}> = ({ version, actions = WELCOME_ACTIONS }) => {
  const theme = useTheme();
  const versionText = version.startsWith("v") ? version : `v${version}`;
  return (
    <Box flexDirection="column" marginBottom={1}>
      {KODAX_BANNER_LOGO_LINES.map((line, index) => (
        <Text key={index} color={theme.colors.accent} bold>
          {line.trimEnd()}
        </Text>
      ))}
      <Box marginTop={1} paddingLeft={2}>
        <Text color={theme.colors.faint}>{versionText}</Text>
        <Text color={theme.colors.faint}>  ·  </Text>
        {actions.map((action, index) => (
          <React.Fragment key={action.id}>
            {index > 0 && <Text color={theme.colors.faint}> · </Text>}
            <Text color={theme.colors.hi} bold>{action.shortcut ?? action.label}</Text>
            <Text color={theme.colors.dim}> {action.label.toLowerCase()}</Text>
          </React.Fragment>
        ))}
      </Box>
    </Box>
  );
};

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  width,
  height,
  fullscreen,
  version,
  selectedActionIndex,
  actions = WELCOME_ACTIONS,
  composer,
}) => {
  const theme = useTheme();
  const contentWidth = computeWelcomeContentWidth(width);
  const versionText = version.startsWith("v") ? version : `v${version}`;

  const hero = (
    <Box
      flexDirection="column"
      alignItems="center"
      width={width}
      flexGrow={fullscreen ? 1 : 0}
      justifyContent={fullscreen ? "center" : "flex-start"}
      paddingTop={fullscreen ? 0 : 1}
    >
      {/* Centered KODAX pixel-art Logo */}
      <Box flexDirection="column" alignItems="center" marginBottom={1}>
        {KODAX_BANNER_LOGO_LINES.map((line, index) => (
          <Text key={index} color={theme.colors.accent} bold>
            {line.trimEnd()}
          </Text>
        ))}
      </Box>

      {/* Action menu */}
      <Box flexDirection="column" width={contentWidth} marginBottom={1}>
        {actions.map((action, index) => {
          const isSelected = selectedActionIndex === index;
          return (
            <Box
              key={action.id}
              width={contentWidth}
              justifyContent="space-between"
              paddingX={1}
              backgroundColor={isSelected ? theme.colors.band : undefined}
            >
              <Text
                color={isSelected ? theme.colors.accent : theme.colors.hi}
                bold
              >
                {isSelected ? "› " : "  "}
                {action.label}
              </Text>
              {action.shortcut ? (
                <Text color={isSelected ? theme.colors.accent : theme.colors.dim}>
                  {action.shortcut}
                </Text>
              ) : null}
            </Box>
          );
        })}
      </Box>

      {/* Bordered composer aligned to the exact same width */}
      <Box width={contentWidth}>
        {composer}
      </Box>

      {!fullscreen && (
        <Box width={contentWidth} justifyContent="flex-end" paddingRight={1}>
          <Text color={theme.colors.faint}>{versionText}</Text>
        </Box>
      )}
    </Box>
  );

  if (!fullscreen) {
    return (
      <Box flexDirection="column" width={width}>
        {hero}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" width={width} height={height}>
      {hero}
      <Box width={width} height={1} justifyContent="flex-end" paddingRight={2}>
        <Text color={theme.colors.faint}>{versionText}</Text>
      </Box>
    </Box>
  );
};
