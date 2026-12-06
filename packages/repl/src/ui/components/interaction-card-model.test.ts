import { describe, expect, it } from "vitest";
import { ASK_USER_CUSTOM_INPUT_SIGNAL } from "@kodax-ai/agent";
import {
  buildConfirmCardModel,
  buildMultiQuestionCardModel,
  buildSingleQuestionCardModel,
  createInteractionCardState,
  interactionCardHints,
  reduceInteractionCardKey,
  reduceInteractionCardPick,
  type InteractionCardKey,
} from "./interaction-card-model.js";

function key(overrides: Partial<InteractionCardKey> = {}): InteractionCardKey {
  return {
    name: "",
    sequence: "",
    ctrl: false,
    meta: false,
    shift: false,
    insertable: false,
    ...overrides,
  };
}

const charKey = (ch: string): InteractionCardKey => key({ name: ch, sequence: ch, insertable: true });
const enterKey = (): InteractionCardKey => key({ name: "return", sequence: "\r" });
const escKey = (): InteractionCardKey => key({ name: "escape", sequence: "\x1b" });
const upKey = (): InteractionCardKey => key({ name: "up" });
const downKey = (): InteractionCardKey => key({ name: "down" });
const leftKey = (): InteractionCardKey => key({ name: "left" });
const rightKey = (): InteractionCardKey => key({ name: "right" });
const tabKey = (shift = false): InteractionCardKey => key({ name: "tab", shift });
const spaceKey = (): InteractionCardKey => key({ name: "space", sequence: " ", insertable: true });
const backspaceKey = (): InteractionCardKey => key({ name: "backspace" });

describe("interaction-card-model: single question", () => {
  it("focuses the recommended/default option initially and submits on 1-9 direct pick", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick a mode",
      default: "fast",
      options: [
        { label: "Safe", value: "safe", description: "Check everything" },
        { label: "Fast", value: "fast", description: "Skip extra checks", recommended: true },
      ],
    });
    const initial = createInteractionCardState(model);
    expect(initial.tabs[0]?.focusedIndex).toBe(1);
    expect(model.showSubmitTab).toBe(false);

    // Pressing '1' directly picks option 1 and resolves immediately.
    const next = reduceInteractionCardKey(model, initial, charKey("1"));
    expect(next.outcome).toEqual({ kind: "submit_single", answer: "safe" });
  });

  it("navigates with up/down and submits focused option on Enter", () => {
    const model = buildSingleQuestionCardModel({
      question: "Which acceptance option?",
      options: [
        { label: "Alpha", value: "alpha" },
        { label: "Beta", value: "beta" },
      ],
    });
    let state = createInteractionCardState(model);
    expect(state.tabs[0]?.focusedIndex).toBe(0);
    state = reduceInteractionCardKey(model, state, downKey()).state;
    expect(state.tabs[0]?.focusedIndex).toBe(1);
    const result = reduceInteractionCardKey(model, state, enterKey());
    expect(result.outcome).toEqual({ kind: "submit_single", answer: "beta" });
  });

  it("opens inline custom input on z, backs out on Esc, and submits typed text on Enter", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick a color",
      options: [
        { label: "Blue", value: "blue" },
        { label: "Green", value: "green" },
      ],
    });
    let state = createInteractionCardState(model);
    // 'z' jumps to custom option and enters inline editing
    state = reduceInteractionCardKey(model, state, charKey("z")).state;
    expect(state.editingCustom).toBe(true);
    // Esc inside custom editing exits back to option list without cancelling the card
    const backedOut = reduceInteractionCardKey(model, state, escKey());
    expect(backedOut.outcome).toBeUndefined();
    expect(backedOut.state.editingCustom).toBe(false);

    // Re-enter with Enter while focused on z, type text, backspace, submit
    state = reduceInteractionCardKey(model, backedOut.state, enterKey()).state;
    expect(state.editingCustom).toBe(true);
    state = reduceInteractionCardKey(model, state, charKey("c")).state;
    state = reduceInteractionCardKey(model, state, charKey("y")).state;
    state = reduceInteractionCardKey(model, state, charKey("x")).state;
    state = reduceInteractionCardKey(model, state, backspaceKey()).state;
    state = reduceInteractionCardKey(model, state, charKey("a")).state;
    state = reduceInteractionCardKey(model, state, charKey("n")).state;
    const done = reduceInteractionCardKey(model, state, enterKey());
    expect(done.outcome).toEqual({
      kind: "submit_single",
      answer: { kind: "customInput", value: "cyan" },
    });
  });

  it("keeps a whole chunk and edits at the cursor in the custom answer", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick a color",
      options: [{ label: "Blue", value: "blue" }],
    });
    let state = createInteractionCardState(model);
    state = reduceInteractionCardKey(model, state, charKey("z")).state;
    state = reduceInteractionCardKey(model, state, charKey("自定义答案")).state;
    expect(state.customField).toEqual({ text: "自定义答案", cursor: 5 });
    state = reduceInteractionCardKey(model, state, leftKey()).state;
    state = reduceInteractionCardKey(model, state, charKey("的")).state;
    const done = reduceInteractionCardKey(model, state, enterKey());
    expect(done.outcome).toEqual({
      kind: "submit_single",
      answer: { kind: "customInput", value: "自定义答的案" },
    });
  });

  it("omits custom option when allowCustomInput is false (e.g. AMA work budget)", () => {
    const model = buildSingleQuestionCardModel({
      question: "Add 40 more turns?",
      allowCustomInput: false,
      options: [
        { label: "Continue (+40 turns)", value: "continue" },
        { label: "Stop here", value: "stop" },
      ],
    });
    expect(model.questions[0]?.options.some((o) => o.value === ASK_USER_CUSTOM_INPUT_SIGNAL)).toBe(false);
    const state = createInteractionCardState(model);
    const zPress = reduceInteractionCardKey(model, state, charKey("z"));
    expect(zPress.state.editingCustom).toBe(false);
    expect(zPress.outcome).toBeUndefined();
  });

  it("enforces multiSelect min/max bounds and toggles via Space or 1-9", () => {
    const model = buildSingleQuestionCardModel({
      question: "Choose features",
      multiSelect: true,
      minSelections: 2,
      maxSelections: 2,
      allowCustomInput: false,
      options: [
        { label: "One", value: "1" },
        { label: "Two", value: "2" },
        { label: "Three", value: "3" },
      ],
    });
    let state = createInteractionCardState(model);
    // Enter with 0 selected shows error
    let step = reduceInteractionCardKey(model, state, enterKey());
    expect(step.outcome).toBeUndefined();
    expect(step.state.error).toBeTruthy();

    // Pick 1 and 3 with number keys, then submit
    state = reduceInteractionCardKey(model, step.state, charKey("1")).state;
    state = reduceInteractionCardKey(model, state, charKey("3")).state;
    expect(state.tabs[0]?.selectedIndices).toEqual([0, 2]);
    // Toggle option 2 with Space -> 3 selected -> Enter rejects with max error
    state = reduceInteractionCardKey(model, state, upKey()).state; // index 1
    state = reduceInteractionCardKey(model, state, spaceKey()).state;
    step = reduceInteractionCardKey(model, state, enterKey());
    expect(step.outcome).toBeUndefined();
    expect(step.state.error).toBeTruthy();

    // Untoggle option 2 -> 2 selected -> Enter submits sorted values
    state = reduceInteractionCardKey(model, step.state, spaceKey()).state;
    step = reduceInteractionCardKey(model, state, enterKey());
    expect(step.outcome).toEqual({ kind: "submit_single", answer: ["1", "3"] });
  });
});

describe("interaction-card-model: multi-question tabs and submit page", () => {
  const multiModel = () => buildMultiQuestionCardModel({
    questions: [
      {
        header: "关卡难度",
        question: "敌人强度要怎么递增？",
        options: [
          { label: "每关加数量", value: "count", description: "第 1 关 6 辆" },
          { label: "加数量也加速度", value: "both", description: "更有压迫感", recommended: true },
        ],
      },
      {
        header: "地图大小",
        question: "地图多大？",
        options: [
          { label: "13×13", value: "13x13" },
          { label: "26×26", value: "26x26" },
        ],
      },
    ],
  });

  it("advances through each question tab to a final Submit confirmation tab", () => {
    const model = multiModel();
    expect(model.showSubmitTab).toBe(true);
    expect(model.questions.map((q) => q.tabLabel)).toEqual(["关卡难度", "地图大小"]);

    let state = createInteractionCardState(model);
    expect(state.activeTab).toBe(0);
    // Recommended option is focused on Q1
    expect(state.tabs[0]?.focusedIndex).toBe(1);

    // Direct pick '2' on Q1 -> records answer and moves to Q2
    let step = reduceInteractionCardKey(model, state, charKey("2"));
    expect(step.outcome).toBeUndefined();
    expect(step.state.activeTab).toBe(1);
    expect(step.state.tabs[0]?.answer).toBe("both");

    // Enter on Q2 -> records focused option ('13x13') and moves to Submit tab (index 2)
    step = reduceInteractionCardKey(model, step.state, enterKey());
    expect(step.outcome).toBeUndefined();
    expect(step.state.activeTab).toBe(2);
    expect(step.state.tabs[1]?.answer).toBe("13x13");

    // Enter on Submit tab submits all answers keyed by question text
    step = reduceInteractionCardKey(model, step.state, enterKey());
    expect(step.outcome).toEqual({
      kind: "submit_multi",
      answers: {
        "敌人强度要怎么递增？": "both",
        "地图多大？": "13x13",
      },
    });
  });

  it("supports left/right and Tab/Shift+Tab switching and blocks submit until all questions are answered", () => {
    const model = multiModel();
    let state = createInteractionCardState(model);

    // Switch straight to Submit tab via right arrow twice
    state = reduceInteractionCardKey(model, state, rightKey()).state;
    expect(state.activeTab).toBe(1);
    state = reduceInteractionCardKey(model, state, tabKey()).state;
    expect(state.activeTab).toBe(2);

    // Submit with unanswered questions shows an error and does not resolve
    const blocked = reduceInteractionCardKey(model, state, enterKey());
    expect(blocked.outcome).toBeUndefined();
    expect(blocked.state.error).toContain("关卡难度");

    // Shift+Tab and left arrow go back
    state = reduceInteractionCardKey(model, blocked.state, tabKey(true)).state;
    expect(state.activeTab).toBe(1);
    state = reduceInteractionCardKey(model, state, leftKey()).state;
    expect(state.activeTab).toBe(0);

    // Esc cancels the whole interaction
    const cancelled = reduceInteractionCardKey(model, state, escKey());
    expect(cancelled.outcome).toEqual({ kind: "cancel" });
  });
});

describe("interaction-card-model: hint line", () => {
  it("names the keys a single question takes", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick a mode",
      options: [{ label: "Safe", value: "safe" }, { label: "Fast", value: "fast" }],
    });
    expect(interactionCardHints(model, createInteractionCardState(model))).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "select" },
      { key: "1–2", label: "pick" },
      { key: "z", label: "custom" },
      { key: "Esc", label: "cancel" },
    ]);
  });

  it("names the toggle key of a multi-select question", () => {
    const model = buildSingleQuestionCardModel({
      question: "Choose steps",
      multiSelect: true,
      allowCustomInput: false,
      options: [{ label: "Step 1", value: "1" }, { label: "Step 2", value: "2" }],
    });
    expect(interactionCardHints(model, createInteractionCardState(model))).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Space", label: "toggle" },
      { key: "Enter", label: "confirm" },
      { key: "Esc", label: "cancel" },
    ]);
  });

  it("names the confirmation keys of a permission card", () => {
    const model = buildConfirmCardModel({ tool: "bash", prompt: "Execute bash command?", canAlways: false });
    expect(interactionCardHints(model, createInteractionCardState(model))).toEqual([
      { key: "↑↓", label: "select" },
      { key: "Enter", label: "confirm" },
      { key: "1–2", label: "pick" },
      { key: "y", label: "allow" },
      { key: "n", label: "deny" },
      { key: "Esc", label: "cancel" },
    ]);
  });

  it("follows the card into its text field and onto the submit tab", () => {
    const model = buildMultiQuestionCardModel({
      questions: [
        { header: "A", question: "First?", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
        { header: "B", question: "Second?", options: [{ label: "x", value: "x" }, { label: "y", value: "y" }] },
      ],
    });
    const state = createInteractionCardState(model);
    expect(interactionCardHints(model, state)).toContainEqual({ key: "←→", label: "switch" });
    expect(interactionCardHints(model, { ...state, activeTab: 2 })).toEqual([
      { key: "Enter", label: "submit" },
      { key: "←→", label: "review" },
      { key: "Esc", label: "cancel" },
    ]);
    expect(interactionCardHints(model, { ...state, editingCustom: true })).toEqual([
      { key: "Enter", label: "confirm" },
      { key: "Esc", label: "back" },
    ]);
  });
});

describe("interaction-card-model: permission and plan approval", () => {
  it("builds permission options with 1-N, y/s/a/n shortcuts, and deny with optional reason", () => {
    const model = buildConfirmCardModel({
      tool: "bash",
      prompt: "Execute bash command?\nTarget: rm -rf dist\nRisk: Destructive change",
      runtimeGrantSuggestions: [
        { id: "g1", kind: "session", label: "Allow bash for this session" },
      ],
      canAlways: false,
    });
    const options = model.questions[0]!.options;
    expect(options.map((o) => o.value)).toEqual(["allow_once", "allow_session", "deny_reason"]);

    const initial = createInteractionCardState(model);
    // 'y' approves once immediately
    expect(reduceInteractionCardKey(model, initial, charKey("y")).outcome)
      .toEqual({ kind: "confirm", result: { confirmed: true } });
    // 's' approves session grant
    expect(reduceInteractionCardKey(model, initial, charKey("s")).outcome)
      .toEqual({ kind: "confirm", result: { confirmed: true, runtimeGrantKind: "session" } });
    // 'n' denies immediately
    expect(reduceInteractionCardKey(model, initial, charKey("n")).outcome)
      .toEqual({ kind: "confirm", result: { confirmed: false } });
    // '3' opens optional reason input; typing reason + Enter resolves with reason
    let state = reduceInteractionCardKey(model, initial, charKey("3")).state;
    expect(state.editingCustom).toBe(true);
    state = reduceInteractionCardKey(model, state, charKey("n")).state;
    state = reduceInteractionCardKey(model, state, charKey("o")).state;
    const deniedWithReason = reduceInteractionCardKey(model, state, enterKey());
    expect(deniedWithReason.outcome).toEqual({
      kind: "confirm",
      result: { confirmed: false, reason: "no" },
    });
    // Empty Enter on optional reason still denies without error
    const emptyReason = reduceInteractionCardKey(
      model,
      reduceInteractionCardKey(model, initial, charKey("3")).state,
      enterKey(),
    );
    expect(emptyReason.outcome).toEqual({
      kind: "confirm",
      result: { confirmed: false },
    });
  });

  it("builds plan approval card with planContent and approve/reject options", () => {
    const model = buildConfirmCardModel({
      tool: "exit_plan_mode",
      prompt: "Approve plan? (exits plan mode → accept-edits)",
      planContent: "1. Build card\n2. Test card",
      canAlways: false,
    });
    expect(model.questions[0]?.planContent).toBe("1. Build card\n2. Test card");
    expect(model.questions[0]?.options.map((o) => o.value)).toEqual(["allow_once", "deny_reason"]);
  });
});

describe("interaction-card-model: clicked option", () => {
  it("picks a clicked option as its number key does, including options past 9", () => {
    const options = Array.from({ length: 11 }, (_, index) => ({ label: `Option ${index + 1}`, value: `v${index + 1}` }));
    const model = buildSingleQuestionCardModel({ question: "Pick one", options, allowCustomInput: false });
    const state = createInteractionCardState(model);
    expect(reduceInteractionCardPick(model, state, 1)).toEqual(reduceInteractionCardKey(model, state, charKey("2")));
    expect(reduceInteractionCardPick(model, state, 10).outcome).toEqual({ kind: "submit_single", answer: "v11" });
  });

  it("toggles a clicked option in a multi-select question and opens a clicked custom option", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick some",
      multiSelect: true,
      allowCustomInput: true,
      options: [{ label: "A", value: "a" }, { label: "B", value: "b" }],
    });
    const state = createInteractionCardState(model);
    const toggled = reduceInteractionCardPick(model, state, 1);
    expect(toggled.outcome).toBeUndefined();
    expect(toggled.state.tabs[0]?.selectedIndices).toEqual([1]);
    const customIndex = model.questions[0]!.options.findIndex((opt) => opt.customInput !== undefined);
    expect(reduceInteractionCardPick(model, state, customIndex).state.editingCustom).toBe(true);
  });

  it("ignores a click outside the options or while typing a custom answer", () => {
    const model = buildSingleQuestionCardModel({ question: "Pick", options: [{ label: "A", value: "a" }] });
    const state = createInteractionCardState(model);
    expect(reduceInteractionCardPick(model, state, 5)).toEqual({ state, consumed: false });
    const editing = { ...state, editingCustom: true };
    expect(reduceInteractionCardPick(model, editing, 0)).toEqual({ state: editing, consumed: false });
  });
});
