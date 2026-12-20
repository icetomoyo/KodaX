/**
 * Pure state machine and builders for the TUI v2 interaction card (FEATURE_324 U08).
 *
 * One card handles every user-facing decision: single questions, multi-question
 * batches (one tab per question plus a final Submit tab), permission approvals
 * (with optional denial reason), plan approvals (`exit_plan_mode`), and AMA
 * work-budget extensions.
 */
import {
  ASK_USER_CUSTOM_INPUT_SIGNAL,
  type AskUserAnswer,
  type AskUserMultiOptions,
  type AskUserQuestionOptions,
  type AskUserSelectionAnswer,
} from "@kodax-ai/agent";
import wrapAnsi from "wrap-ansi";
import { t } from "../../common/i18n.js";
import type { HintKey } from "../view-models/shell-chrome.js";
import { EMPTY_LINE_FIELD, editLineField, lineFieldFrom, type LineField } from "../utils/line-field.js";
import type { ConfirmResult } from "../../permission/types.js";
import {
  RUNTIME_PERMISSION_PENDING_NOTICE,
  type ReplRuntimePermissionGrantSuggestion,
} from "../../runtime-permission.js";

export interface InteractionCardKey {
  readonly name: string;
  readonly sequence: string;
  readonly ctrl: boolean;
  readonly meta: boolean;
  readonly shift: boolean;
  readonly insertable: boolean;
  readonly isPasted?: boolean;
}

export interface InteractionCardCustomInput {
  readonly placeholder?: string;
  readonly defaultValue?: string;
  /** When true (e.g. "Deny with reason…"), Enter on empty text submits without a reason. */
  readonly optional?: boolean;
}

export interface InteractionCardOption {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
  readonly recommended?: boolean;
  /** Display key in the left column (`1`–`9` or `z`); computed when omitted. */
  readonly keyLabel?: string;
  /** Optional single-letter accelerator (`y`, `s`, `a`, `z`). */
  readonly shortcut?: string;
  readonly customInput?: InteractionCardCustomInput;
}

export interface InteractionCardQuestion {
  readonly id: string;
  readonly tabLabel: string;
  readonly prompt: string;
  readonly subtitle?: string;
  readonly detailLines?: readonly string[];
  readonly planContent?: string;
  readonly options: readonly InteractionCardOption[];
  readonly multiSelect?: boolean;
  readonly minSelections?: number;
  readonly maxSelections?: number;
  readonly defaultValue?: string;
}

export type InteractionCardMode = "single" | "multi" | "confirm";

export interface InteractionCardModel {
  readonly mode: InteractionCardMode;
  readonly questions: readonly InteractionCardQuestion[];
  /** Multi-question cards end with a Submit confirmation tab. */
  readonly showSubmitTab: boolean;
}

export interface InteractionCardTabState {
  readonly focusedIndex: number;
  readonly selectedIndices: readonly number[];
  readonly answer?: AskUserAnswer;
  readonly customText: string;
}

export interface InteractionCardState {
  readonly activeTab: number;
  readonly tabs: readonly InteractionCardTabState[];
  readonly editingCustom: boolean;
  readonly customField: LineField;
  readonly error?: string;
}

export type InteractionCardOutcome =
  | { readonly kind: "submit_single"; readonly answer: AskUserAnswer }
  | { readonly kind: "submit_multi"; readonly answers: Record<string, AskUserAnswer> }
  | { readonly kind: "confirm"; readonly result: ConfirmResult }
  | { readonly kind: "cancel" };

export interface InteractionCardReduction {
  readonly state: InteractionCardState;
  readonly outcome?: InteractionCardOutcome;
  readonly consumed: boolean;
}

export interface BuildConfirmCardInput {
  readonly tool: string;
  readonly prompt: string;
  readonly planContent?: string;
  readonly runtimeGrantSuggestions?: readonly ReplRuntimePermissionGrantSuggestion[];
  readonly canAlways: boolean;
}

function buildQuestionOptions(
  rawOptions: readonly { label: string; value: string; description?: string; recommended?: boolean }[],
  config: {
    defaultValue?: string;
    allowCustomInput?: boolean;
    customInputLabel?: string;
    customInputPrompt?: string;
    customInputDefault?: string;
  },
): InteractionCardOption[] {
  const options: InteractionCardOption[] = rawOptions.map((opt, index) => ({
    label: opt.label,
    value: opt.value,
    ...(opt.description !== undefined ? { description: opt.description } : {}),
    ...(opt.recommended === true || (config.defaultValue !== undefined && opt.value === config.defaultValue)
      ? { recommended: true }
      : {}),
    ...(index < 9 ? { keyLabel: String(index + 1) } : {}),
  }));
  if (config.allowCustomInput !== false && !options.some((o) => o.value === ASK_USER_CUSTOM_INPUT_SIGNAL)) {
    options.push({
      label: config.customInputLabel ?? "Other…",
      value: ASK_USER_CUSTOM_INPUT_SIGNAL,
      keyLabel: "z",
      shortcut: "z",
      customInput: {
        placeholder: config.customInputPrompt ?? "Type your answer…",
        ...(config.customInputDefault !== undefined ? { defaultValue: config.customInputDefault } : {}),
      },
    });
  }
  return options;
}

export function buildSingleQuestionCardModel(options: AskUserQuestionOptions): InteractionCardModel {
  const cardOptions = buildQuestionOptions(options.options ?? [], {
    defaultValue: options.default,
    allowCustomInput: options.allowCustomInput,
    customInputLabel: options.customInputLabel,
    customInputPrompt: options.customInputPrompt,
    customInputDefault: options.customInputDefault,
  });
  return {
    mode: "single",
    showSubmitTab: false,
    questions: [
      {
        id: options.question,
        tabLabel: "Question",
        prompt: options.question,
        options: cardOptions,
        multiSelect: options.multiSelect,
        minSelections: options.minSelections,
        maxSelections: options.maxSelections,
        defaultValue: options.default,
      },
    ],
  };
}

export function buildMultiQuestionCardModel(options: AskUserMultiOptions): InteractionCardModel {
  const questions: InteractionCardQuestion[] = options.questions.map((q, index) => ({
    id: q.question,
    tabLabel: q.header?.trim() || `Q${index + 1}`,
    prompt: q.question,
    options: buildQuestionOptions(q.options, {
      defaultValue: q.default,
      allowCustomInput: q.allowCustomInput,
      customInputLabel: q.customInputLabel,
      customInputPrompt: q.customInputPrompt,
      customInputDefault: q.customInputDefault,
    }),
    multiSelect: q.multiSelect,
    minSelections: q.minSelections,
    maxSelections: q.maxSelections,
    defaultValue: q.default,
  }));
  return {
    mode: "multi",
    showSubmitTab: questions.length > 1,
    questions,
  };
}

export function buildConfirmCardModel(input: BuildConfirmCardInput): InteractionCardModel {
  const lines = input.prompt.split(/\r?\n/);
  const firstLine = lines[0] ?? input.prompt;
  const detailLines = lines
    .slice(1)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && line.trim() !== RUNTIME_PERMISSION_PENDING_NOTICE);

  if (input.tool === "exit_plan_mode") {
    const options: InteractionCardOption[] = [
      {
        label: "Approve plan",
        value: "allow_once",
        description: "Switch to accept-edits and start implementing",
        keyLabel: "1",
        shortcut: "y",
      },
      {
        label: "Reject with feedback…",
        value: "deny_reason",
        description: "Stay in plan mode",
        keyLabel: "2",
        shortcut: "z",
        customInput: {
          placeholder: "Feedback (optional, Enter to reject)…",
          optional: true,
        },
      },
    ];
    return {
      mode: "confirm",
      showSubmitTab: false,
      questions: [
        {
          id: "exit_plan_mode",
          tabLabel: "Plan",
          prompt: firstLine,
          ...(input.planContent !== undefined ? { planContent: input.planContent } : {}),
          options,
        },
      ],
    };
  }

  const sessionGrant = input.runtimeGrantSuggestions?.find((s) => s.kind === "session");
  const persistentGrant = input.runtimeGrantSuggestions?.find((s) => s.kind === "persistent");

  const options: InteractionCardOption[] = [
    {
      label: "Allow once",
      value: "allow_once",
      shortcut: "y",
    },
  ];
  if (sessionGrant) {
    options.push({
      label: "Allow for this session",
      value: "allow_session",
      description: sessionGrant.label,
      shortcut: "s",
    });
  }
  if (input.canAlways) {
    options.push({
      label: "Always allow",
      value: "allow_always",
      description: persistentGrant?.label ?? "Remember for this tool",
      shortcut: "a",
    });
  }
  options.push({
    label: "Deny with reason…",
    value: "deny_reason",
    description: "Reject and tell the agent why",
    shortcut: "z",
    customInput: {
      placeholder: "Reason (optional, Enter to deny)…",
      optional: true,
    },
  });

  const numberedOptions = options.map((opt, index) => ({
    ...opt,
    keyLabel: String(index + 1),
  }));

  return {
    mode: "confirm",
    showSubmitTab: false,
    questions: [
      {
        id: input.tool,
        tabLabel: "Approve",
        prompt: firstLine,
        ...(detailLines.length > 0 ? { detailLines } : {}),
        options: numberedOptions,
      },
    ],
  };
}

function initialFocusForQuestion(question: InteractionCardQuestion): number {
  const recommendedIdx = question.options.findIndex((opt) => opt.recommended === true);
  if (recommendedIdx >= 0) return recommendedIdx;
  if (question.defaultValue !== undefined) {
    const defaultIdx = question.options.findIndex((opt) => opt.value === question.defaultValue);
    if (defaultIdx >= 0) return defaultIdx;
  }
  return 0;
}

export function createInteractionCardState(model: InteractionCardModel): InteractionCardState {
  const tabs: InteractionCardTabState[] = model.questions.map((question) => {
    const focusedIndex = initialFocusForQuestion(question);
    const defaultIndex = question.defaultValue !== undefined
      ? question.options.findIndex((opt) => opt.value === question.defaultValue)
      : -1;
    return {
      focusedIndex,
      selectedIndices: question.multiSelect === true && defaultIndex >= 0 ? [defaultIndex] : [],
      customText: "",
    };
  });
  return {
    activeTab: 0,
    tabs,
    editingCustom: false,
    customField: EMPTY_LINE_FIELD,
  };
}

function updateTab(
  state: InteractionCardState,
  tabIndex: number,
  patch: Partial<InteractionCardTabState>,
): InteractionCardState {
  const tabs = state.tabs.map((tab, idx) => (idx === tabIndex ? { ...tab, ...patch } : tab));
  return { ...state, tabs };
}

function confirmResultForValue(value: string, reason?: string): ConfirmResult {
  if (value === "allow_once") return { confirmed: true };
  if (value === "allow_session") return { confirmed: true, runtimeGrantKind: "session" };
  if (value === "allow_always") return { confirmed: true, always: true, runtimeGrantKind: "persistent" };
  const trimmed = reason?.trim();
  return trimmed ? { confirmed: false, reason: trimmed } : { confirmed: false };
}

function completeCurrentTabAnswer(
  model: InteractionCardModel,
  state: InteractionCardState,
  answer: AskUserAnswer,
  extraTabPatch: Partial<InteractionCardTabState> = {},
): InteractionCardReduction {
  const nextState = updateTab(
    { ...state, editingCustom: false, customField: EMPTY_LINE_FIELD, error: undefined },
    state.activeTab,
    { ...extraTabPatch, answer },
  );

  if (model.mode === "confirm") {
    const value = typeof answer === "string"
      ? answer
      : typeof answer === "object" && !Array.isArray(answer) && answer.kind === "customInput"
        ? "deny_reason"
        : "deny_reason";
    const reason = typeof answer === "object" && !Array.isArray(answer) && answer.kind === "customInput"
      ? answer.value
      : undefined;
    return {
      state: nextState,
      outcome: { kind: "confirm", result: confirmResultForValue(value, reason) },
      consumed: true,
    };
  }

  if (!model.showSubmitTab) {
    if (model.mode === "multi") {
      const q = model.questions[0]!;
      return {
        state: nextState,
        outcome: { kind: "submit_multi", answers: { [q.id]: answer } },
        consumed: true,
      };
    }
    return {
      state: nextState,
      outcome: { kind: "submit_single", answer },
      consumed: true,
    };
  }

  // Multi-question tabbed card: advance to next question or Submit tab.
  const maxTab = model.questions.length; // Submit tab index
  const nextTab = Math.min(maxTab, state.activeTab + 1);
  return {
    state: { ...nextState, activeTab: nextTab },
    consumed: true,
  };
}

function trySubmitMulti(model: InteractionCardModel, state: InteractionCardState): InteractionCardReduction {
  for (let i = 0; i < model.questions.length; i += 1) {
    if (state.tabs[i]?.answer === undefined) {
      const label = model.questions[i]!.tabLabel;
      return {
        state: { ...state, error: `Answer "${label}" before submitting.` },
        consumed: true,
      };
    }
  }
  const answers: Record<string, AskUserAnswer> = {};
  for (let i = 0; i < model.questions.length; i += 1) {
    answers[model.questions[i]!.id] = state.tabs[i]!.answer!;
  }
  return {
    state: { ...state, error: undefined },
    outcome: { kind: "submit_multi", answers },
    consumed: true,
  };
}

function validateMultiSelect(
  question: InteractionCardQuestion,
  selectedIndices: readonly number[],
): string | undefined {
  const count = selectedIndices.length;
  const { minSelections, maxSelections } = question;
  if (count === 0 && minSelections !== 0) return t("select.multiselect_empty");
  if (minSelections !== undefined && count < minSelections) {
    return t("select.multiselect_min", { min: String(minSelections) });
  }
  if (maxSelections !== undefined && count > maxSelections) {
    return t("select.multiselect_max", { max: String(maxSelections) });
  }
  return undefined;
}

function startCustomEditing(
  state: InteractionCardState,
  optionIndex: number,
  option: InteractionCardOption,
): InteractionCardReduction {
  const tab = state.tabs[state.activeTab]!;
  const initialBuffer = tab.customText || option.customInput?.defaultValue || "";
  return {
    state: updateTab(
      { ...state, editingCustom: true, customField: lineFieldFrom(initialBuffer), error: undefined },
      state.activeTab,
      { focusedIndex: optionIndex },
    ),
    consumed: true,
  };
}

export function reduceInteractionCardKey(
  model: InteractionCardModel,
  state: InteractionCardState,
  key: InteractionCardKey,
): InteractionCardReduction {
  const totalTabs = model.showSubmitTab ? model.questions.length + 1 : model.questions.length;
  const isSubmitTab = model.showSubmitTab && state.activeTab === model.questions.length;
  const question = isSubmitTab ? undefined : model.questions[state.activeTab];
  const tabState = isSubmitTab ? undefined : state.tabs[state.activeTab];

  // 1. Inline custom text editing mode
  if (state.editingCustom && question && tabState) {
    const focusedOpt = question.options[tabState.focusedIndex];
    if (key.name === "escape") {
      return {
        state: { ...state, editingCustom: false, error: undefined },
        consumed: true,
      };
    }
    if (key.name === "return") {
      const trimmed = state.customField.text.trim();
      const optional = focusedOpt?.customInput?.optional === true;
      const fallback = focusedOpt?.customInput?.defaultValue?.trim();
      const resolvedText = trimmed || fallback || "";

      if (!resolvedText && !optional) {
        return {
          state: { ...state, error: "Type an answer or press Esc to go back." },
          consumed: true,
        };
      }

      if (question.multiSelect) {
        const idx = tabState.focusedIndex;
        const selected = tabState.selectedIndices.includes(idx)
          ? tabState.selectedIndices
          : [...tabState.selectedIndices, idx];
        return {
          state: updateTab(
            { ...state, editingCustom: false, customField: EMPTY_LINE_FIELD, error: undefined },
            state.activeTab,
            { customText: resolvedText, selectedIndices: selected },
          ),
          consumed: true,
        };
      }

      return completeCurrentTabAnswer(
        model,
        state,
        { kind: "customInput", value: resolvedText },
        { customText: resolvedText },
      );
    }
    const edited = editLineField(state.customField, key);
    if (edited) {
      return {
        state: { ...state, customField: edited, error: undefined },
        consumed: true,
      };
    }
    return { state, consumed: false };
  }

  // 2. Escape cancels the interaction
  if (key.name === "escape") {
    return {
      state,
      outcome: model.mode === "confirm"
        ? { kind: "confirm", result: { confirmed: false } }
        : { kind: "cancel" },
      consumed: true,
    };
  }

  // 3. Tab / arrow tab switching (multi-question)
  if (model.showSubmitTab) {
    if (key.name === "tab") {
      const nextTab = key.shift
        ? (state.activeTab - 1 + totalTabs) % totalTabs
        : (state.activeTab + 1) % totalTabs;
      return { state: { ...state, activeTab: nextTab, error: undefined }, consumed: true };
    }
    if (key.name === "left") {
      const nextTab = Math.max(0, state.activeTab - 1);
      return { state: { ...state, activeTab: nextTab, error: undefined }, consumed: true };
    }
    if (key.name === "right") {
      const nextTab = Math.min(totalTabs - 1, state.activeTab + 1);
      return { state: { ...state, activeTab: nextTab, error: undefined }, consumed: true };
    }
  }

  // 4. Submit tab
  if (isSubmitTab) {
    if (key.name === "return" || key.sequence === "1") {
      return trySubmitMulti(model, state);
    }
    return { state, consumed: false };
  }

  if (!question || !tabState) return { state, consumed: false };
  const optionCount = question.options.length;
  if (optionCount === 0) return { state, consumed: false };

  // 5. Up / down navigation
  if (key.name === "up" || key.sequence === "k") {
    const nextIdx = (tabState.focusedIndex - 1 + optionCount) % optionCount;
    return {
      state: updateTab({ ...state, error: undefined }, state.activeTab, { focusedIndex: nextIdx }),
      consumed: true,
    };
  }
  if (key.name === "down" || key.sequence === "j") {
    const nextIdx = (tabState.focusedIndex + 1) % optionCount;
    return {
      state: updateTab({ ...state, error: undefined }, state.activeTab, { focusedIndex: nextIdx }),
      consumed: true,
    };
  }

  // 6. Confirm muscle-memory hotkeys (y / s / a / n)
  const lower = key.sequence.trim().toLowerCase();
  if (model.mode === "confirm" && !key.ctrl && !key.meta) {
    if (lower === "n") {
      return { state, outcome: { kind: "confirm", result: { confirmed: false } }, consumed: true };
    }
    if (lower === "y" || lower === "s" || lower === "a") {
      const matchIdx = question.options.findIndex((opt) => opt.shortcut === lower);
      if (matchIdx >= 0) {
        const opt = question.options[matchIdx]!;
        return completeCurrentTabAnswer(model, state, opt.value, { focusedIndex: matchIdx });
      }
    }
  }

  // 7. Custom input shortcut 'z'
  if (lower === "z" && !key.ctrl && !key.meta) {
    const customIdx = question.options.findIndex((opt) => opt.customInput !== undefined);
    if (customIdx >= 0) {
      return startCustomEditing(state, customIdx, question.options[customIdx]!);
    }
  }

  // 8. Number keys 1-9 direct select (or toggle in multiSelect)
  if (/^[1-9]$/.test(key.sequence) && !key.ctrl && !key.meta) {
    const matchIdx = question.options.findIndex((opt) => opt.keyLabel === key.sequence);
    if (matchIdx >= 0) return reduceInteractionCardPick(model, state, matchIdx);
  }

  // 9. Space toggles selection in multiSelect
  if (key.sequence === " " && question.multiSelect) {
    const idx = tabState.focusedIndex;
    const opt = question.options[idx]!;
    const alreadySelected = tabState.selectedIndices.includes(idx);
    if (!alreadySelected && opt.customInput && !tabState.customText) {
      return startCustomEditing(state, idx, opt);
    }
    const selected = alreadySelected
      ? tabState.selectedIndices.filter((i) => i !== idx)
      : [...tabState.selectedIndices, idx];
    return {
      state: updateTab({ ...state, error: undefined }, state.activeTab, { selectedIndices: selected }),
      consumed: true,
    };
  }

  // 10. Enter confirms focused option or multiSelect batch
  if (key.name === "return") {
    const focusedOpt = question.options[tabState.focusedIndex]!;
    if (question.multiSelect) {
      if (focusedOpt.customInput && !tabState.selectedIndices.includes(tabState.focusedIndex) && tabState.selectedIndices.length === 0) {
        return startCustomEditing(state, tabState.focusedIndex, focusedOpt);
      }
      const rangeError = validateMultiSelect(question, tabState.selectedIndices);
      if (rangeError !== undefined) {
        return { state: { ...state, error: rangeError }, consumed: true };
      }
      const values: AskUserSelectionAnswer[] = tabState.selectedIndices
        .slice()
        .sort((a, b) => a - b)
        .map((i): AskUserSelectionAnswer => {
          const opt = question.options[i]!;
          if (opt.value === ASK_USER_CUSTOM_INPUT_SIGNAL) {
            return { kind: "customInput", value: tabState.customText };
          }
          return opt.value;
        });
      return completeCurrentTabAnswer(model, state, values);
    }

    if (focusedOpt.customInput) {
      return startCustomEditing(state, tabState.focusedIndex, focusedOpt);
    }
    return completeCurrentTabAnswer(model, state, focusedOpt.value);
  }

  return { state, consumed: false };
}

/**
 * Picks one option of the active question: a number key and a click on the
 * option both land here. Single-select answers, multi-select toggles, a custom
 * option opens its text field.
 */
export function reduceInteractionCardPick(
  model: InteractionCardModel,
  state: InteractionCardState,
  optionIndex: number,
): InteractionCardReduction {
  const question = model.questions[state.activeTab];
  const tabState = state.tabs[state.activeTab];
  const opt = question?.options[optionIndex];
  if (!question || !tabState || !opt || state.editingCustom) return { state, consumed: false };
  if (opt.customInput) {
    return startCustomEditing(state, optionIndex, opt);
  }
  if (question.multiSelect) {
    const selected = tabState.selectedIndices.includes(optionIndex)
      ? tabState.selectedIndices.filter((i) => i !== optionIndex)
      : [...tabState.selectedIndices, optionIndex];
    return {
      state: updateTab({ ...state, error: undefined }, state.activeTab, {
        focusedIndex: optionIndex,
        selectedIndices: selected,
      }),
      consumed: true,
    };
  }
  return completeCurrentTabAnswer(model, state, opt.value, { focusedIndex: optionIndex });
}

/** Human-readable answer label for the Submit review tab. */
/** The hint line's keys for the card as it stands: the keys `reduceInteractionCardKey` takes there. */
export function interactionCardHints(model: InteractionCardModel, state: InteractionCardState): HintKey[] {
  if (state.editingCustom) return [{ key: "Enter", label: "confirm" }, { key: "Esc", label: "back" }];
  if (model.showSubmitTab && state.activeTab === model.questions.length) {
    return [{ key: "Enter", label: "submit" }, { key: "←→", label: "review" }, { key: "Esc", label: "cancel" }];
  }
  const options = model.questions[state.activeTab]?.options ?? [];
  const numbered = options.filter((opt) => /^[1-9]$/.test(opt.keyLabel ?? "")).length;
  const pick: HintKey[] = numbered > 1 ? [{ key: `1–${numbered}`, label: "pick" }] : numbered === 1 ? [{ key: "1", label: "pick" }] : [];
  const select: HintKey = { key: "↑↓", label: "select" };
  const cancel: HintKey = { key: "Esc", label: "cancel" };
  if (model.mode === "confirm") {
    const allow: HintKey[] = options.some((opt) => opt.shortcut === "y") ? [{ key: "y", label: "allow" }] : [];
    return [select, { key: "Enter", label: "confirm" }, ...pick, ...allow, { key: "n", label: "deny" }, cancel];
  }
  const switchTabs: HintKey[] = model.showSubmitTab ? [{ key: "←→", label: "switch" }] : [];
  const custom: HintKey[] = options.some((opt) => opt.customInput) ? [{ key: "z", label: "custom" }] : [];
  if (model.questions[state.activeTab]?.multiSelect) {
    return [select, { key: "Space", label: "toggle" }, ...switchTabs, ...custom, { key: "Enter", label: "confirm" }, cancel];
  }
  return [select, { key: "Enter", label: "select" }, ...pick, ...switchTabs, ...custom, cancel];
}

export function formatSubmittedAnswer(
  question: InteractionCardQuestion,
  answer: AskUserAnswer | undefined,
): string | undefined {
  if (answer === undefined) return undefined;
  const labelFor = (item: AskUserSelectionAnswer): string => {
    if (typeof item !== "string") return item.value;
    return question.options.find((opt) => opt.value === item)?.label ?? item;
  };
  return Array.isArray(answer) ? answer.map(labelFor).join(", ") : labelFor(answer);
}

/**
 * Exact row height of an interaction card (including top/bottom borders) so
 * viewport budgeting reserves its height in place of the composer.
 */
function measureWrappedTextRows(text: string, width: number | undefined): number {
  if (width === undefined) {
    return Math.max(1, text.split(/\r?\n/).length);
  }
  const safeWidth = Math.max(1, Math.floor(width));
  // Matches Ink's wrap-text.js (`wrapAnsi(text, maxWidth, { trim: false, hard: true })`)
  // so soft-wrapped CJK text and long unbreakable tokens match rendered height exactly.
  return Math.max(
    1,
    wrapAnsi(text.replace(/\r\n/g, "\n"), safeWidth, { trim: false, hard: true }).split("\n").length,
  );
}

/**
 * Measure the terminal rows an active interaction card occupies when rendered
 * inside `containerWidth` columns (including its 2-column round border and
 * `paddingX={1}`). When `containerWidth` is omitted, falls back to explicit
 * newline counting for backward compatibility.
 */
export function measureInteractionCardRows(
  model: InteractionCardModel,
  state: InteractionCardState,
  visibleOptions = 9,
  containerWidth?: number,
): number {
  const innerWidth = containerWidth !== undefined ? Math.max(1, Math.floor(containerWidth) - 4) : undefined;
  const borderRows = 2;
  const tabRows = model.showSubmitTab ? 2 : 0; // tab bar + marginBottom
  const errorRows = state.error ? 1 + measureWrappedTextRows(state.error, innerWidth) : 0; // marginTop + wrapped error

  if (model.showSubmitTab && state.activeTab === model.questions.length) {
    // title (1) + marginTop (1) + questions list + marginTop (1) + submit row (1)
    return borderRows + tabRows + 1 + 1 + model.questions.length + 2 + errorRows;
  }

  const question = model.questions[state.activeTab];
  if (!question) return borderRows;

  const promptRows = measureWrappedTextRows(question.prompt, innerWidth);
  const detailRows = question.detailLines?.length ?? 0;
  const planLines = question.planContent ? question.planContent.split("\n").length : 0;
  const planRows = planLines === 0
    ? 0
    : planLines > 15
      ? 1 + 15 + 2 // marginTop + viewport + above/below
      : 1 + planLines;
  const shownOptions = Math.min(Math.max(1, visibleOptions), question.options.length);
  const overflowRows = question.options.length > shownOptions ? 2 : 0;
  const customEditRows = state.editingCustom
    ? measureWrappedTextRows(
        `❯ ${state.customField.text || "Type your answer…"}`,
        innerWidth !== undefined ? Math.max(1, innerWidth - 5) : undefined,
      )
    : 0;

  return borderRows + tabRows + promptRows + detailRows + planRows + 1 + shownOptions + overflowRows + customEditRows + errorRows;
}

/**
 * Clamp visible options on short viewports so the interaction card and footer
 * hint line never overflow the terminal height while keeping at least 2 options
 * visible whenever the question has 2+ options.
 */
export function computeInteractionCardVisibleOptions(
  model: InteractionCardModel,
  state: InteractionCardState,
  maxCardRows: number,
  containerWidth?: number,
  maxVisibleOptions = 9,
): number {
  const question = model.showSubmitTab && state.activeTab === model.questions.length
    ? undefined
    : model.questions[state.activeTab];
  if (!question || question.options.length === 0) return maxVisibleOptions;

  const cap = Math.min(Math.max(1, maxVisibleOptions), question.options.length);
  if (measureInteractionCardRows(model, state, cap, containerWidth) <= maxCardRows) {
    return cap;
  }

  const minOptions = Math.min(2, question.options.length);
  for (let candidate = cap - 1; candidate >= minOptions; candidate -= 1) {
    if (measureInteractionCardRows(model, state, candidate, containerWidth) <= maxCardRows) {
      return candidate;
    }
  }
  return minOptions;
}

export interface MeasureInputCardRowsInput {
  readonly prompt: string;
  readonly defaultValue?: string;
  readonly secret?: boolean;
  readonly buffer: string;
  readonly error?: string;
}

/** Measure the terminal rows an InputCardView occupies inside `containerWidth` columns. */
export function measureInputCardRows(
  input: MeasureInputCardRowsInput,
  containerWidth?: number,
): number {
  const innerWidth = containerWidth !== undefined ? Math.max(1, Math.floor(containerWidth) - 4) : undefined;
  const borderRows = 2;
  const promptRows = measureWrappedTextRows(input.prompt, innerWidth);
  const defaultRows = input.defaultValue !== undefined && !input.secret
    ? measureWrappedTextRows(`Default: ${input.defaultValue}`, innerWidth)
    : 0;
  const displayedBuffer = input.secret ? "•".repeat(input.buffer.length) : input.buffer;
  const inputFieldRows = 1 + measureWrappedTextRows(`❯ ${displayedBuffer || "Type your response…"}`, innerWidth);
  const errorRows = input.error ? 1 + measureWrappedTextRows(input.error, innerWidth) : 0;
  const hintRows = 2; // marginTop (1) + "Enter confirm · Esc cancel"
  return borderRows + promptRows + defaultRows + inputFieldRows + errorRows + hintRows;
}

