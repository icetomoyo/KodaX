/**
 * Unified TUI v2 interaction card (FEATURE_324 U08).
 *
 * Replaces the composer while the Host or REPL waits for a user decision:
 * single/multi-question prompts (with tabs + Submit confirmation), permission
 * approvals (with optional denial reason), `exit_plan_mode` plan approvals,
 * AMA work-budget extensions, and free-text / secret input prompts.
 */
import React, { useEffect, useMemo, useState } from "react";
import stringWidth from "string-width";
import { Box, Text, useInput, useTerminalSize } from "../tui.js";
import { useTheme } from "../themes/index.js";
import { t } from "../../common/i18n.js";
import {
  buildConfirmCardModel,
  buildSingleQuestionCardModel,
  createInteractionCardState,
  formatSubmittedAnswer,
  type InteractionCardModel,
  type InteractionCardOption,
  type InteractionCardState,
} from "./interaction-card-model.js";

export interface DialogSelectOption {
  value: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface DialogSurfaceConfirmState {
  prompt: string;
  instruction?: string;
  /**
   * FEATURE_075: full plan content rendered in a scrollable panel for
   * `exit_plan_mode` approval. PgUp/PgDn scrolls the plan while the
   * approval options stay pinned below it.
   */
  planContent?: string;
}

const PLAN_VIEWPORT_LINES = 15;
const PLAN_PAGE_STEP = Math.max(1, PLAN_VIEWPORT_LINES - 2);
const DEFAULT_MAX_VISIBLE_OPTIONS = 9;
const RECOMMENDED_PATTERN = /recommended|推荐/i;

export interface DialogSurfaceInputState {
  prompt: string;
  defaultValue?: string;
  secret?: boolean;
  buffer: string;
  error?: string;
}

export interface DialogSurfaceUIRequestState {
  kind: "select" | "input";
  title?: string;
  prompt?: string;
  options?: DialogSelectOption[];
  defaultValue?: string;
  secret?: boolean;
  buffer: string;
  error?: string;
  visibleSelectOptions?: number;
  focusedIndex?: number;
  selectedIndices?: number[];
  multiSelect?: boolean;
}

export interface DialogSurfaceCardState {
  readonly model: InteractionCardModel;
  readonly state: InteractionCardState;
  readonly visibleOptions?: number;
}

export interface DialogSurfaceProps {
  card?: DialogSurfaceCardState | null;
  input?: DialogSurfaceInputState | null;
  /** Legacy convenience prop; mapped onto the same interaction card. */
  confirm?: DialogSurfaceConfirmState | null;
  /** Legacy convenience prop; mapped onto the same interaction card. */
  request?: DialogSurfaceUIRequestState | null;
}

function optionDescription(opt: InteractionCardOption): string | undefined {
  const desc = opt.description?.trim();
  const alreadyMarked = RECOMMENDED_PATTERN.test(opt.label) || (desc !== undefined && RECOMMENDED_PATTERN.test(desc));
  if (opt.recommended && !alreadyMarked) {
    return desc ? `${desc} (Recommended)` : "(Recommended)";
  }
  return desc;
}

function computeLabelColumnWidth(
  options: readonly InteractionCardOption[],
  terminalWidth: number,
): number {
  const maxWidth = options.reduce((max, opt) => Math.max(max, stringWidth(opt.label)), 0);
  const innerWidth = Math.max(24, terminalWidth - 6);
  const cap = Math.max(12, Math.min(28, Math.floor((innerWidth - 8) * 0.44)));
  return Math.min(cap, Math.max(10, maxWidth + 2));
}

function cardFooterText(
  model: InteractionCardModel,
  state: InteractionCardState,
  regularCount: number,
  hasCustom: boolean,
): string {
  if (state.editingCustom) {
    return "Type your answer · Enter confirm · Esc back";
  }
  if (model.showSubmitTab && state.activeTab === model.questions.length) {
    return "[Submit]  Enter submit · ←/Shift+Tab review · Esc cancel";
  }
  const question = model.questions[state.activeTab]!;
  if (model.mode === "confirm") {
    const pick = question.options.length > 1 ? `1–${question.options.length} pick · ` : "";
    return `↑↓ select · ${pick}y allow · n deny`;
  }
  const prefix = model.showSubmitTab
    ? `[${state.activeTab + 1}/${model.questions.length}]  `
    : "";
  const switchHint = model.showSubmitTab ? " · ←→/Tab switch" : "";
  if (question.multiSelect) {
    const customHint = hasCustom ? " · z custom" : "";
    return `${prefix}↑↓ select · Space toggle${switchHint}${customHint} · Enter confirm`;
  }
  const pickRange = regularCount > 1 ? ` · 1–${Math.min(9, regularCount)} pick` : regularCount === 1 ? " · 1 pick" : "";
  const customHint = hasCustom ? " · z custom" : "";
  return `${prefix}↑↓ select${switchHint}${pickRange}${customHint}`;
}

const InteractionCardView: React.FC<{
  model: InteractionCardModel;
  state: InteractionCardState;
  visibleOptions?: number;
}> = ({ model, state, visibleOptions }) => {
  const theme = useTheme();
  const { columns } = useTerminalSize();
  const terminalWidth = columns || 80;
  const isSubmitTab = model.showSubmitTab && state.activeTab === model.questions.length;
  const question = isSubmitTab ? undefined : model.questions[state.activeTab];
  const tabState = isSubmitTab ? undefined : state.tabs[state.activeTab];

  const tabBar = model.showSubmitTab ? (
    <Box flexDirection="row" marginBottom={1}>
      {model.questions.map((q, index) => {
        const active = index === state.activeTab;
        const answered = state.tabs[index]?.answer !== undefined;
        return (
          <React.Fragment key={`${q.id}-${index}`}>
            {index > 0 ? <Text>  </Text> : null}
            <Text color={active ? theme.colors.hi : theme.colors.dim} bold={active}>
              {q.tabLabel}
              {!active && answered ? " ✓" : ""}
            </Text>
          </React.Fragment>
        );
      })}
      <Text>  </Text>
      <Text color={isSubmitTab ? theme.colors.hi : theme.colors.dim} bold={isSubmitTab}>
        Submit
      </Text>
    </Box>
  ) : null;

  if (isSubmitTab) {
    const maxTabWidth = Math.min(
      24,
      Math.max(10, ...model.questions.map((q) => stringWidth(q.tabLabel) + 2)),
    );
    return (
      <Box
        flexDirection="column"
        borderStyle="round"
        borderColor={theme.colors.accent}
        paddingX={1}
        width="100%"
      >
        {tabBar}
        <Text color={theme.colors.hi} bold>
          Review &amp; submit
        </Text>
        <Box flexDirection="column" marginTop={1}>
          {model.questions.map((q, index) => {
            const formatted = formatSubmittedAnswer(q, state.tabs[index]?.answer);
            return (
              <Box key={`${q.id}-${index}`} flexDirection="row" width="100%">
                <Box width={maxTabWidth} flexShrink={0}>
                  <Text color={theme.colors.dim} wrap="truncate">{q.tabLabel}</Text>
                </Box>
                <Box flexGrow={1} flexShrink={1}>
                  {formatted !== undefined ? (
                    <Text color={theme.colors.hi} wrap="truncate">{formatted}</Text>
                  ) : (
                    <Text color={theme.colors.warning}>(unanswered)</Text>
                  )}
                </Box>
              </Box>
            );
          })}
        </Box>
        <Box marginTop={1} width="100%" backgroundColor={theme.colors.band} flexDirection="row">
          <Box width={3} flexShrink={0}><Text color={theme.colors.dim}>1</Text></Box>
          <Box width={4} flexShrink={0}><Text color={theme.colors.accent}>(●)</Text></Box>
          <Text color={theme.colors.hi} bold>Submit answers</Text>
        </Box>
        {state.error ? (
          <Box marginTop={1}>
            <Text color={theme.colors.error}>{state.error}</Text>
          </Box>
        ) : null}
        <Box marginTop={1}>
          <Text color={theme.colors.dim} wrap="truncate">
            {cardFooterText(model, state, 0, false)}
          </Text>
        </Box>
      </Box>
    );
  }

  if (!question || !tabState) return null;

  const allOptions = question.options;
  const maxVisible = Math.max(1, visibleOptions ?? DEFAULT_MAX_VISIBLE_OPTIONS);
  const focused = tabState.focusedIndex;
  const total = allOptions.length;
  let scrollOffset = 0;
  if (total > maxVisible) {
    const half = Math.floor(maxVisible / 2);
    scrollOffset = Math.max(0, Math.min(focused - half, total - maxVisible));
  }
  const hiddenAbove = scrollOffset;
  const hiddenBelow = Math.max(0, total - scrollOffset - maxVisible);
  const visibleSlice = allOptions.slice(scrollOffset, scrollOffset + maxVisible);
  const labelColWidth = computeLabelColumnWidth(allOptions, terminalWidth);
  const hasDescriptions = allOptions.some((opt) => optionDescription(opt) !== undefined);
  const hasCustom = allOptions.some((opt) => opt.customInput !== undefined);
  const regularCount = allOptions.filter((opt) => opt.customInput === undefined).length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.colors.accent}
      paddingX={1}
      width="100%"
    >
      {tabBar}
      <Text color={theme.colors.hi} bold>
        {question.prompt}
      </Text>
      {question.detailLines && question.detailLines.length > 0 ? (
        <Box flexDirection="column" marginTop={0}>
          {question.detailLines.map((line, index) => {
            const isDanger = /risk\s*:.*destructive|风险\s*：.*破坏/i.test(line);
            return (
              <Text
                key={`detail-${index}`}
                color={isDanger ? theme.colors.error : theme.colors.dim}
                wrap="truncate"
              >
                {line}
              </Text>
            );
          })}
        </Box>
      ) : null}
      {question.planContent ? (
        <PlanScrollPanel content={question.planContent} />
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {hiddenAbove > 0 ? (
          <Text color={theme.colors.dim}>{t("select.more_above", { count: hiddenAbove })}</Text>
        ) : null}
        {visibleSlice.map((opt, localIndex) => {
          const globalIndex = scrollOffset + localIndex;
          const isFocused = globalIndex === focused;
          const isSelected = tabState.selectedIndices.includes(globalIndex);
          const isCustom = opt.customInput !== undefined;
          const desc = optionDescription(opt);
          const indicator = question.multiSelect
            ? (isSelected ? "[✓]" : "[ ]")
            : (isFocused ? "(●)" : "(○)");
          const indicatorColor = (question.multiSelect ? isSelected : isFocused)
            ? theme.colors.accent
            : theme.colors.dim;
          const keyText = opt.keyLabel ?? " ";
          const displayLabel = isCustom && tabState.customText && !state.editingCustom
            ? `${opt.label} (${tabState.customText})`
            : opt.label;
          const labelColor = isCustom && !isFocused && !tabState.customText
            ? theme.colors.dim
            : theme.colors.hi;
          const labelBold = !isCustom || isFocused || Boolean(tabState.customText);

          return (
            <React.Fragment key={`${opt.value}-${globalIndex}`}>
              <Box
                flexDirection="row"
                width="100%"
                backgroundColor={isFocused ? theme.colors.band : undefined}
              >
                <Box width={3} flexShrink={0}>
                  <Text color={theme.colors.dim}>{keyText}</Text>
                </Box>
                <Box width={4} flexShrink={0}>
                  <Text color={indicatorColor}>{indicator}</Text>
                </Box>
                <Box width={hasDescriptions ? labelColWidth : undefined} flexShrink={hasDescriptions ? 0 : 1} flexGrow={hasDescriptions ? 0 : 1}>
                  <Text color={labelColor} bold={labelBold} wrap="truncate">
                    {displayLabel}
                  </Text>
                </Box>
                {hasDescriptions ? (
                  <Box flexGrow={1} flexShrink={1}>
                    <Text color={theme.colors.dim} wrap="truncate">
                      {desc ?? ""}
                    </Text>
                  </Box>
                ) : null}
              </Box>
              {isFocused && state.editingCustom ? (
                <Box flexDirection="row" paddingLeft={3} marginTop={0}>
                  <Text color={theme.colors.primary} bold>❯ </Text>
                  {state.customBuffer ? (
                    <>
                      <Text color={theme.colors.hi}>{state.customBuffer}</Text>
                      <Text backgroundColor={theme.colors.primary} color="#000000"> </Text>
                    </>
                  ) : (
                    <>
                      <Text backgroundColor={theme.colors.primary} color="#000000"> </Text>
                      <Text color={theme.colors.dim}>
                        {opt.customInput?.placeholder ?? "Type your answer…"}
                      </Text>
                    </>
                  )}
                </Box>
              ) : null}
            </React.Fragment>
          );
        })}
        {hiddenBelow > 0 ? (
          <Text color={theme.colors.dim}>{t("select.more_below", { count: hiddenBelow })}</Text>
        ) : null}
      </Box>
      {state.error ? (
        <Box marginTop={1}>
          <Text color={theme.colors.error}>{state.error}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.colors.dim} wrap="truncate">
          {cardFooterText(model, state, regularCount, hasCustom)}
        </Text>
      </Box>
    </Box>
  );
};

const InputCardView: React.FC<{ input: DialogSurfaceInputState }> = ({ input }) => {
  const theme = useTheme();
  const displayValue = input.secret && input.buffer ? "••••" : input.buffer;
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={theme.colors.accent}
      paddingX={1}
      width="100%"
    >
      <Text color={theme.colors.hi} bold>
        {input.prompt}
      </Text>
      {input.defaultValue !== undefined && !input.secret ? (
        <Text color={theme.colors.dim}>{`${t("input.default")} ${input.defaultValue}`}</Text>
      ) : null}
      <Box marginTop={1} flexDirection="row">
        <Text color={theme.colors.primary} bold>❯ </Text>
        {displayValue ? (
          <>
            <Text color={theme.colors.hi}>{displayValue}</Text>
            <Text backgroundColor={theme.colors.primary} color="#000000"> </Text>
          </>
        ) : (
          <>
            <Text backgroundColor={theme.colors.primary} color="#000000"> </Text>
            <Text color={theme.colors.dim}>{t("input.type_response")}</Text>
          </>
        )}
      </Box>
      {input.error ? (
        <Box marginTop={1}>
          <Text color={theme.colors.error}>{input.error}</Text>
        </Box>
      ) : null}
      <Box marginTop={1}>
        <Text color={theme.colors.dim}>Enter confirm · Esc cancel</Text>
      </Box>
    </Box>
  );
};

export const DialogSurface: React.FC<DialogSurfaceProps> = ({
  card,
  input,
  confirm,
  request,
}) => {
  const legacyCard = useMemo<DialogSurfaceCardState | null>(() => {
    if (card) return null;
    if (confirm) {
      const model = buildConfirmCardModel({
        tool: confirm.planContent ? "exit_plan_mode" : "confirm",
        prompt: confirm.prompt,
        planContent: confirm.planContent,
        canAlways: false,
      });
      return { model, state: createInteractionCardState(model) };
    }
    if (request && request.kind === "select") {
      const model = buildSingleQuestionCardModel({
        question: request.title ?? "",
        options: (request.options ?? []).map((opt) => ({
          label: opt.label,
          value: opt.value,
          description: opt.description,
          recommended: opt.recommended,
        })),
        multiSelect: request.multiSelect,
        allowCustomInput: false,
      });
      const baseState = createInteractionCardState(model);
      const state: InteractionCardState = {
        ...baseState,
        error: request.error,
        tabs: [
          {
            focusedIndex: request.focusedIndex ?? 0,
            selectedIndices: request.selectedIndices ?? [],
            customText: "",
          },
        ],
      };
      return { model, state, visibleOptions: request.visibleSelectOptions };
    }
    return null;
  }, [card, confirm, request]);

  const activeCard = card ?? legacyCard;
  if (activeCard) {
    return (
      <InteractionCardView
        model={activeCard.model}
        state={activeCard.state}
        visibleOptions={activeCard.visibleOptions}
      />
    );
  }

  const activeInput: DialogSurfaceInputState | null = input
    ?? (request && request.kind === "input"
      ? {
          prompt: request.prompt ?? "",
          defaultValue: request.defaultValue,
          secret: request.secret,
          buffer: request.buffer,
          error: request.error,
        }
      : null);

  if (activeInput) {
    return <InputCardView input={activeInput} />;
  }

  return null;
};

/**
 * FEATURE_075: scrollable plan panel rendered inside the exit_plan_mode
 * approval card. PgUp/PgDn scrolls the plan while ↑↓ stays free for the
 * approval options below.
 */
const PlanScrollPanel: React.FC<{ content: string }> = ({ content }) => {
  const theme = useTheme();
  const lines = useMemo(() => content.split("\n"), [content]);
  const total = lines.length;
  const overflows = total > PLAN_VIEWPORT_LINES;
  const [scrollOffset, setScrollOffset] = useState(0);

  useEffect(() => {
    setScrollOffset((prev) => {
      const maxOffset = Math.max(0, total - PLAN_VIEWPORT_LINES);
      return prev > maxOffset ? maxOffset : prev;
    });
  }, [total]);

  useInput(
    (_input, key) => {
      if (!overflows) return;
      const maxOffset = Math.max(0, total - PLAN_VIEWPORT_LINES);
      if (key.pageUp) {
        setScrollOffset((prev) => Math.max(0, prev - PLAN_PAGE_STEP));
      } else if (key.pageDown) {
        setScrollOffset((prev) => Math.min(maxOffset, prev + PLAN_PAGE_STEP));
      }
    },
    { isActive: true },
  );

  const visible = lines.slice(scrollOffset, scrollOffset + PLAN_VIEWPORT_LINES);
  const hiddenAbove = scrollOffset;
  const hiddenBelow = Math.max(0, total - scrollOffset - PLAN_VIEWPORT_LINES);

  return (
    <Box flexDirection="column" marginTop={1}>
      {overflows && hiddenAbove > 0 ? (
        <Text color={theme.colors.dim}>… {hiddenAbove} more line{hiddenAbove === 1 ? "" : "s"} above</Text>
      ) : null}
      {visible.map((line, idx) => (
        <Text key={`plan-line-${scrollOffset + idx}`} color={theme.colors.text}>{line}</Text>
      ))}
      {overflows && hiddenBelow > 0 ? (
        <Text color={theme.colors.dim}>… {hiddenBelow} more line{hiddenBelow === 1 ? "" : "s"} below</Text>
      ) : null}
      {overflows ? (
        <Text color={theme.colors.dim}>PgUp/PgDn to scroll</Text>
      ) : null}
    </Box>
  );
};
