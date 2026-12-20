import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import { DialogSurface } from "./DialogSurface.js";
import { KeypressProvider } from "../contexts/KeypressContext.js";
import { HintLine } from "./ShellChrome.js";
import {
  buildConfirmCardModel,
  buildMultiQuestionCardModel,
  buildSingleQuestionCardModel,
  computeInteractionCardVisibleOptions,
  createInteractionCardState,
  measureInputCardRows,
  measureInteractionCardRows,
  reduceInteractionCardKey,
} from "./interaction-card-model.js";
import { setLocale } from "../../common/i18n.js";

describe("DialogSurface", () => {
  beforeEach(() => {
    setLocale("en");
  });
  afterEach(() => {
    setLocale("en");
  });

  it("masks secret input and suppresses its default value", () => {
    const { lastFrame } = render(
      <DialogSurface
        input={{
          prompt: "API key",
          secret: true,
          defaultValue: "old-secret",
          buffer: "new-secret",
        }}
      />,
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("API key");
    expect(frame).not.toContain("new-secret");
    expect(frame).not.toContain("old-secret");
    expect(frame).toContain("••••");
  });

  it("renders multi-question cards with tabs, Submit tab, numbered options, radio markers and custom z row", () => {
    const model = buildMultiQuestionCardModel({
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
    const state = createInteractionCardState(model);
    const { lastFrame } = render(<DialogSurface card={{ model, state }} />);
    const frame = lastFrame() ?? "";

    expect(frame).toContain("关卡难度");
    expect(frame).toContain("地图大小");
    expect(frame).toContain("Submit");
    expect(frame).toContain("敌人强度要怎么递增？");
    expect(frame).not.toContain("(○)");
    expect(frame).toMatch(/❯ +2 +加数量也加速度/);
    expect(frame).toContain("加数量也加速度");
    expect(frame).toContain("(Recommended)");
    expect(frame).toContain("z");
    expect(frame).toContain("Other…");
  });

  it("renders the Submit confirmation tab summarizing each answer", () => {
    const model = buildMultiQuestionCardModel({
      questions: [
        {
          header: "Difficulty",
          question: "How hard?",
          options: [{ label: "Hard", value: "hard" }],
        },
        {
          header: "Map",
          question: "Map size?",
          options: [{ label: "13x13", value: "13x13" }],
        },
      ],
    });
    let state = createInteractionCardState(model);
    state = reduceInteractionCardKey(model, state, {
      name: "return", sequence: "\r", ctrl: false, meta: false, shift: false, insertable: false,
    }).state;
    state = reduceInteractionCardKey(model, state, {
      name: "return", sequence: "\r", ctrl: false, meta: false, shift: false, insertable: false,
    }).state;

    const { lastFrame } = render(<DialogSurface card={{ model, state }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Review & submit");
    expect(frame).toContain("Difficulty");
    expect(frame).toContain("Hard");
    expect(frame).toContain("Map");
    expect(frame).toContain("13x13");
    expect(frame).toContain("Submit answers");
  });

  it("renders permission confirmation cards with numbered allow/deny options instead of legacy yellow confirm text", () => {
    const model = buildConfirmCardModel({
      tool: "bash",
      prompt: "Execute bash command?\nTarget: rm -rf dist\nRisk: Destructive change",
      runtimeGrantSuggestions: [
        { id: "g1", kind: "session", label: "Allow bash for this session" },
      ],
      canAlways: false,
    });
    const state = createInteractionCardState(model);
    const { lastFrame } = render(<DialogSurface card={{ model, state }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Execute bash command?");
    expect(frame).toContain("Target: rm -rf dist");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("Allow for this session");
    expect(frame).toContain("Deny with reason…");
    expect(frame).not.toContain("[Confirm]");
  });

  it("FEATURE_075: renders scrollable plan content inside the unified approval card", () => {
    const longPlan = Array.from({ length: 60 }, (_, i) => `step ${i + 1}`).join("\n");
    // The plan scrolls with PgUp/PgDn through the key layers, which name them on the hint line.
    const { lastFrame } = render(
      <KeypressProvider>
        <DialogSurface
          confirm={{
            prompt: "Approve plan?",
            instruction: "Press y to confirm",
            planContent: longPlan,
          }}
        />
        <HintLine />
      </KeypressProvider>,
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("Approve plan?");
    expect(frame).toContain("step 1");
    expect(frame).toContain("Approve plan");
    expect(frame).toContain("Reject with feedback…");
    expect(frame).toContain("PgUp/PgDn:scroll plan");
  });

  it("renders multiSelect with [✓] checkboxes", () => {
    const model = buildSingleQuestionCardModel({
      question: "Choose steps",
      multiSelect: true,
      allowCustomInput: false,
      options: [
        { label: "Step 1", value: "1" },
        { label: "Step 2", value: "2" },
        { label: "Step 3", value: "3" },
      ],
    });
    const base = createInteractionCardState(model);
    const state = {
      ...base,
      tabs: [{ ...base.tabs[0]!, selectedIndices: [0, 2] }],
    };
    const { lastFrame } = render(<DialogSurface card={{ model, state }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Step 1");
    expect(frame).toContain("[✓]");
    expect(frame).toContain("[ ]");
  });

  it("renders inline custom input editor inside the card when editingCustom is true", () => {
    const model = buildSingleQuestionCardModel({
      question: "Pick a color",
      options: [{ label: "Blue", value: "blue" }],
    });
    let state = createInteractionCardState(model);
    state = reduceInteractionCardKey(model, state, {
      name: "z", sequence: "z", ctrl: false, meta: false, shift: false, insertable: true,
    }).state;
    state = { ...state, customField: { text: "indigo", cursor: 6 } };

    const { lastFrame } = render(<DialogSurface card={{ model, state }} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("❯ ");
    expect(frame).toContain("indigo");
    // The keys live on the hint line, not inside the card.
    expect(frame).not.toContain("Esc");
  });

  it("renders free-text input requests", () => {
    const { lastFrame } = render(
      <DialogSurface
        input={{
          prompt: "Workspace name",
          defaultValue: "kodax",
          buffer: "workspace-a",
        }}
      />,
    );

    const frame = lastFrame() ?? "";
    expect(frame).toContain("Workspace name");
    expect(frame).toContain("workspace-a");
    expect(frame).toContain("Default: kodax");
  });

  it("renders nothing when no dialog state is active", () => {
    const { lastFrame } = render(<DialogSurface />);
    expect(lastFrame()).toBe("");
  });

  it("measures wrapped CJK + long-path question prompts accurately so bottom options and hints never clip", () => {
    const longPrompt =
      "固定点已钉住：v0.8.0-alpha.2 (862d3e92) → HEAD (ab58e6eed)，17 个提交、106 个文件、工作区干净。Spec 定位结果：FEATURE_345 系列提交有明确 spec (docs/features/v0.8.0.md#L4018-4167 + docs/designs/capability-gated-agent-prompt-and-ephemeral-context-2026-12-19.md)。但最新提交 ab58e6eed「provider-level model tiers + request-isolated sideQuery」以及 41f74ac9e 找不到对应 feature/spec。这部分改动的 Spec 轴怎么处理？";
    const model = buildSingleQuestionCardModel({
      question: longPrompt,
      options: [
        { label: "用 commit message 当 spec", value: "commit", description: "对无 feature 引用的提交，以 commit message 正文的声明作为需求来源做忠实度比对" },
        { label: "没有 spec，只评 FEATURE_345", value: "f345", description: "Spec 轴只比对 FEATURE_345 的 diff" },
        { label: "我来指定 spec 路径", value: "custom", description: "选此项并在自定义输入里给出 spec 文件路径或 feature ID" },
      ],
    });
    const state = createInteractionCardState(model);

    // Default ink-testing-library stdout width is 100 columns
    const { lastFrame } = render(<DialogSurface card={{ model, state }} containerWidth={100} />);
    const renderedRows = (lastFrame() ?? "").split("\n").length;
    const measuredRows = measureInteractionCardRows(model, state, 9, 100);

    expect(measuredRows).toBeGreaterThanOrEqual(renderedRows);
    expect(measuredRows - renderedRows).toBeLessThanOrEqual(1);
    // Regression guard: naive newline-only measurement (1 prompt row) used to undercount by 3+ rows
    expect(measuredRows).toBeGreaterThan(measureInteractionCardRows(model, state, 9));
  });

  it("clamps visibleOptions on short viewports and measures wrapped free-text input cards accurately", () => {
    const model = buildSingleQuestionCardModel({
      question: "请选择一个方案并确认接下来的执行步骤：".repeat(6),
      options: Array.from({ length: 8 }, (_, idx) => ({
        label: `Option ${idx + 1}`,
        value: `opt-${idx + 1}`,
      })),
    });
    const state = createInteractionCardState(model);
    const visible = computeInteractionCardVisibleOptions(model, state, 12, 80);
    expect(visible).toBeLessThan(8);
    expect(visible).toBeGreaterThanOrEqual(2);
    expect(measureInteractionCardRows(model, state, visible, 80)).toBeLessThanOrEqual(14);

    const longInput = {
      prompt: "Please enter a detailed deployment note explaining the rollout window and rollback plan for this release:",
      defaultValue: "default-value",
      buffer: "",
    };
    const { lastFrame } = render(<DialogSurface input={longInput} />);
    const renderedInputRows = (lastFrame() ?? "").split("\n").length;
    expect(measureInputCardRows(longInput, 100)).toBeGreaterThanOrEqual(renderedInputRows);
  });
});
