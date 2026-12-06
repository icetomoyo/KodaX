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
  createInteractionCardState,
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
});
