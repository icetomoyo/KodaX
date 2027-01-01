import { describe, expect, it } from "vitest";
import type { KodaXMessage, KodaXSessionUiHistoryItem } from "@kodax-ai/agent";
import {
  restoreHistoryItemsFromSession,
  trimPersistedUiHistorySnapshot,
} from "./restore-history.js";

// Minimal sidecar persisted items — icon slot carries encoded verdict/delivery.
function persistedSidecar(
  text: string,
  icon: string,
): Exclude<KodaXSessionUiHistoryItem, { type: "tool_group" }> {
  return { type: "sidecar", text, icon };
}

describe("restore-history / sidecar items", () => {
  it('preserves the live window while full history retains every canonical block and round', () => {
    const messages: KodaXMessage[] = [{ role: 'assistant', outputId: 'blocks', content:
      Array.from({ length: 80 }, (_, index) => [
        { type: 'thinking' as const, thinking: `thought-${index}` },
        { type: 'text' as const, text: `answer-${index}` },
      ]).flat(),
    }];
    const window = restoreHistoryItemsFromSession({ messages });
    const all = restoreHistoryItemsFromSession({ messages, historyScope: 'all' });
    expect(window).toHaveLength(150);
    expect(window[0]).toMatchObject({ type: 'thinking', text: 'thought-5' });
    expect(all).toHaveLength(160);
    expect(all[0]).toMatchObject({ type: 'thinking', text: 'thought-0' });
    const rounds: KodaXMessage[] = Array.from({ length: 60 }, (_, index) => [
      { role: 'user' as const, content: `question-${index}` },
      { role: 'assistant' as const, content: `answer-${index}` },
    ]).flat();
    expect(restoreHistoryItemsFromSession({ messages: rounds })).toHaveLength(100);
    expect(restoreHistoryItemsFromSession({ messages: rounds, historyScope: 'all' })).toHaveLength(120);
  });

  it('anchors retained output to any recorded input in a batch across a trimmed history window', () => {
    const messages = Array.from({ length: 60 }, (_, index) => [
      { role: 'user' as const, content: `Old ${index}`, inputId: `old-${index}` },
      { role: 'assistant' as const, content: `Answer ${index}` },
    ]).flat();
    const result = restoreHistoryItemsFromSession({
      messages: [...messages,
        { role: 'user', content: 'Same query', inputId: 'batch-first', inputIds: ['batch-first', 'batch-second'] },
        { role: 'user', content: 'Same query', inputId: 'next' },
        { role: 'assistant', content: 'Next answer' }],
      uiHistory: [
        { type: 'assistant', text: 'Answer 59' },
        { type: 'assistant', text: 'Partial', afterInputId: 'batch-second', presentationOnly: true },
        { type: 'assistant', text: 'Next answer' },
      ],
    });
    expect(result.slice(-4).map(item => item.type === 'tool_group' ? '' : item.text))
      .toEqual(['Same query', 'Partial', 'Same query', 'Next answer']);
    expect(result.filter(item => item.type === 'user').length).toBe(50);
  });

  it("restores a 'revise' sidecar item with verdict=revise", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [persistedSidecar("Please add error handling.", "revise")],
    });
    expect(result).toHaveLength(1);
    const item = result[0];
    expect(item?.type).toBe("sidecar");
    if (item?.type !== "sidecar") throw new Error("expected sidecar");
    expect(item.verdict).toBe("revise");
    expect(item.text).toBe("Please add error handling.");
    expect(item.delivery).toBeUndefined();
  });

  it("restores a 'blocked' sidecar item with verdict=blocked", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [persistedSidecar("Output was unsafe.", "blocked")],
    });
    expect(result).toHaveLength(1);
    const item = result[0];
    expect(item?.type).toBe("sidecar");
    if (item?.type !== "sidecar") throw new Error("expected sidecar");
    expect(item.verdict).toBe("blocked");
    expect(item.delivery).toBeUndefined();
  });

  it("restores a budget-exhausted sidecar item with delivery=budget-exhausted", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [persistedSidecar("Verifier ran out of budget.", "budget-exhausted")],
    });
    expect(result).toHaveLength(1);
    const item = result[0];
    expect(item?.type).toBe("sidecar");
    if (item?.type !== "sidecar") throw new Error("expected sidecar");
    expect(item.delivery).toBe("budget-exhausted");
    expect(item.verdict).toBeUndefined();
  });

  it("keeps unknown legacy sidecar classification unspecified", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [persistedSidecar("Some text.", "unknown-value")],
    });
    const item = result[0];
    expect(item?.type).toBe("sidecar");
    if (item?.type !== "sidecar") throw new Error("expected sidecar");
    expect(item.verdict).toBeUndefined();
  });

  it('preserves explicit verdict and delivery ahead of the legacy icon', () => {
    const [item] = restoreHistoryItemsFromSession({ messages: [], uiHistory: [{
      type: 'sidecar', text: 'Explicit result', icon: 'revise',
      sidecarVerdict: 'blocked', sidecarDelivery: 'budget-exhausted',
    }] });
    expect(item).toMatchObject({ type: 'sidecar', verdict: 'blocked', delivery: 'budget-exhausted' });
  });

  it("preserves sidecar items alongside other history item types after restore", () => {
    const uiHistory: KodaXSessionUiHistoryItem[] = [
      { type: "assistant", text: "Worker round 1" },
      persistedSidecar("Please fix the output.", "revise"),
      { type: "assistant", text: "Worker round 2" },
    ];
    const result = restoreHistoryItemsFromSession({ messages: [], uiHistory });
    expect(result.map((item) => item.type)).toEqual([
      "assistant",
      "sidecar",
      "assistant",
    ]);
    expect(result.map((item) => "text" in item ? item.text : "")).toEqual([
      "Worker round 1",
      "Please fix the output.",
      "Worker round 2",
    ]);
  });
});

describe("restore-history / timestamps", () => {
  it("preserves timestamps already stored in uiHistory", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [
        { type: "assistant", text: "first", timestamp: 1_000 },
        { type: "assistant", text: "second", timestamp: 2_000 },
      ],
    });

    expect(result.map((item) => item.timestamp)).toEqual([1_000, 2_000]);
  });

  it("recovers timestamps for legacy uiHistory from canonical messages", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "review", timestamp: "2026-07-18T03:00:13.337Z" },
        { role: "assistant", content: "first", timestamp: "2026-07-18T03:00:26.766Z" },
        { role: "assistant", content: "second", timestamp: "2026-07-18T03:00:47.838Z" },
      ],
      uiHistory: [
        { type: "user", text: "review" },
        { type: "assistant", text: "[Worker] first" },
        { type: "assistant", text: "[Worker] second" },
      ],
    });

    expect(result.map((item) => item.timestamp)).toEqual([
      Date.parse("2026-07-18T03:00:13.337Z"),
      Date.parse("2026-07-18T03:00:26.766Z"),
      Date.parse("2026-07-18T03:00:47.838Z"),
    ]);
  });

  it("drops unrelated persisted text instead of treating it as canonical", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "assistant", content: "foobar", timestamp: "2026-07-18T03:00:26.766Z" },
      ],
      uiHistory: [
        { type: "assistant", text: "bar" },
        { type: "assistant", text: "foobar" },
      ],
    });

    expect(result).toEqual([{
      type: "assistant",
      text: "foobar",
      timestamp: Date.parse("2026-07-18T03:00:26.766Z"),
    }]);
  });

  it("uses persisted display metadata without replacing canonical text", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "assistant", content: "canonical answer", timestamp: "2026-07-18T03:00:26.766Z" },
      ],
      uiHistory: [
        {
          type: "assistant",
          text: "[Worker] canonical answer",
          compactText: "short answer",
          timestamp: 9_000,
        },
      ],
    });

    expect(result).toEqual([{
      type: "assistant",
      text: "canonical answer",
      compactText: "short answer",
      timestamp: 9_000,
    }]);
  });
});

describe("restore-history / canonical transcript authority", () => {
  it("keeps canonical conversation when the persisted projection only contains /quit", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "What changed?" },
        { role: "assistant", content: "The restore contract changed." },
      ],
      uiHistory: [{ type: "user", text: "/quit" }],
    });

    expect(result.map((item) => item.type === "tool_group"
      ? "tool_group"
      : `${item.type}:${item.text}`)).toEqual([
      "user:What changed?",
      "assistant:The restore contract changed.",
      "user:/quit",
    ]);
  });

  it("keeps the bounded canonical baseline when uiHistory is only a matching suffix", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "first question" },
        { role: "assistant", content: "first answer" },
        { role: "user", content: "second question" },
        { role: "assistant", content: "second answer" },
      ],
      uiHistory: [
        { type: "user", text: "second question" },
        { type: "assistant", text: "second answer" },
        { type: "user", text: "/quit" },
      ],
    });

    expect(result.map((item) => item.type === "tool_group"
      ? "tool_group"
      : `${item.type}:${item.text}`)).toEqual([
      "user:first question",
      "assistant:first answer",
      "user:second question",
      "assistant:second answer",
      "user:/quit",
    ]);
  });

  it("places an unmatched persisted tail after canonical items omitted from the cache", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "question" },
        { role: "assistant", content: "answer" },
      ],
      uiHistory: [
        { type: "user", text: "question" },
        { type: "user", text: "/quit" },
      ],
    });

    expect(result.map((item) => item.type === "tool_group"
      ? "tool_group"
      : `${item.type}:${item.text}`)).toEqual([
      "user:question",
      "assistant:answer",
      "user:/quit",
    ]);
  });

  it("trims the canonical baseline before appending a sparse UI-only tail", () => {
    const messages = Array.from({ length: 60 }, (_, index) => {
      const toolId = `tool-${index}`;
      return [
        { role: "user" as const, content: `question-${index}` },
        {
          role: "assistant" as const,
          content: [
            { type: "tool_use" as const, id: toolId, name: "read", input: {} },
            { type: "text" as const, text: `answer-${index}` },
          ],
        },
        {
          role: "user" as const,
          content: [{ type: "tool_result" as const, tool_use_id: toolId, content: `output-${index}` }],
        },
      ];
    }).flat();
    const uiHistory: KodaXSessionUiHistoryItem[] = Array.from(
      { length: 4 },
      () => ({ type: "user", text: "/quit" }),
    );

    const result = restoreHistoryItemsFromSession({ messages, uiHistory });

    expect(result).toHaveLength(154);
    expect(result[0]).toMatchObject({ type: "user", text: "question-10" });
    expect(result.slice(-4).map((item) => item.type === "tool_group" ? "tool" : item.text))
      .toEqual(["/quit", "/quit", "/quit", "/quit"]);
  });

  it("does not resurrect canonical text that is outside the bounded window", () => {
    const messages = Array.from({ length: 60 }, (_, index) => [
      { role: "user" as const, content: `question-${index}` },
      { role: "assistant" as const, content: `answer-${index}` },
    ]).flat();

    const result = restoreHistoryItemsFromSession({
      messages,
      uiHistory: [
        { type: "user", text: "question-0" },
        { type: "assistant", text: "answer-0" },
        { type: "user", text: "/quit" },
      ],
    });

    expect(result).toHaveLength(101);
    expect(result[0]).toMatchObject({ type: "user", text: "question-10" });
    expect(result.some((item) => item.type !== "tool_group" && item.text === "question-0"))
      .toBe(false);
    expect(result.at(-1)).toMatchObject({ type: "user", text: "/quit" });
  });

  it("drops unmatched ordinary text from a stale non-empty projection", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "question" },
        { role: "assistant", content: "canonical answer" },
      ],
      uiHistory: [{ type: "assistant", text: "stale answer" }],
    });

    expect(result.map((item) => item.type === "tool_group"
      ? "tool_group"
      : `${item.type}:${item.text}`)).toEqual([
      "user:question",
      "assistant:canonical answer",
    ]);
  });

  it("restores an explicitly presentation-only failed-turn tail in exact order", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [{ role: "user", content: "run the experiment" }],
      uiHistory: [
        {
          type: "assistant",
          text: "Complete experiment summary before verification.",
          presentationOnly: true,
        },
        {
          type: "sidecar",
          text: "The verifier blocked the run.",
          icon: "blocked",
          presentationOnly: true,
        },
        {
          type: "error",
          text: "The managed runtime failed after verification.",
          presentationOnly: true,
        },
      ],
    });

    expect(result).toEqual([
      { type: "user", text: "run the experiment" },
      {
        type: "assistant",
        text: "Complete experiment summary before verification.",
        isSessionUiOnly: true,
      },
      {
        type: "sidecar",
        text: "The verifier blocked the run.",
        verdict: "blocked",
        isSessionUiOnly: true,
      },
      {
        type: "error",
        text: "The managed runtime failed after verification.",
        isSessionUiOnly: true,
      },
    ]);
  });

  it("does not revive ordinary text when non-empty messages yield no visible seeds", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [{ role: "system", content: "internal scaffolding" }],
      uiHistory: [{ type: "assistant", text: "stale answer" }],
    });

    expect(result).toEqual([]);
  });
});

describe("restore-history / tool identity", () => {
  const canonicalMessages = [
    { role: "user" as const, content: "review" },
    {
      role: "assistant" as const,
      content: [
        { type: "tool_use" as const, id: "tool-1", name: "read", input: { path: "README.md" } },
        { type: "text" as const, text: "first answer" },
      ],
    },
    {
      role: "user" as const,
      content: [{ type: "tool_result" as const, tool_use_id: "tool-1", content: "one" }],
    },
    { role: "user" as const, content: "continue" },
    {
      role: "assistant" as const,
      content: [
        { type: "tool_use" as const, id: "tool-2", name: "grep", input: { pattern: "TODO" } },
        { type: "text" as const, text: "second answer" },
      ],
    },
    {
      role: "user" as const,
      content: [{ type: "tool_result" as const, tool_use_id: "tool-2", content: "two" }],
    },
  ];

  it("repairs tool groups duplicated after a UI-only quit round and stays idempotent", () => {
    const uiHistory: KodaXSessionUiHistoryItem[] = [
      { type: "user", text: "review" },
      {
        type: "tool_group",
        tools: [{ id: "tool-1", name: "read", status: "success", output: "one" }],
      },
      { type: "assistant", text: "first answer" },
      { type: "user", text: "continue" },
      {
        type: "tool_group",
        tools: [{ id: "tool-2", name: "grep", status: "success", output: "two" }],
      },
      { type: "assistant", text: "second answer" },
      { type: "user", text: "/quit" },
      {
        type: "tool_group",
        tools: [{ id: "tool-1", name: "read", status: "success", output: "one" }],
      },
      {
        type: "tool_group",
        tools: [{ id: "tool-2", name: "grep", status: "success", output: "two" }],
      },
    ];

    const restored = restoreHistoryItemsFromSession({ messages: canonicalMessages, uiHistory });
    const toolIds = restored.flatMap((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id)
      : []);
    expect(toolIds).toEqual(["tool-1", "tool-2"]);
    expect(restored.at(-1)).toMatchObject({ type: "user", text: "/quit" });

    const repairedUiHistory: KodaXSessionUiHistoryItem[] = restored.map((item) => {
      if (item.type === "tool_group") {
        return {
          type: "tool_group",
          tools: item.tools.map((tool) => ({
            id: tool.id,
            name: tool.name,
            status: tool.status,
            input: tool.input,
            output: tool.output,
            error: tool.error,
          })),
        };
      }
      return { type: item.type, text: item.text } as KodaXSessionUiHistoryItem;
    });
    const restoredAgain = restoreHistoryItemsFromSession({
      messages: canonicalMessages,
      uiHistory: repairedUiHistory,
    });
    expect(restoredAgain.flatMap((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id)
      : [])).toEqual(["tool-1", "tool-2"]);
    expect(restoredAgain.map((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id).join(",")
      : `${item.type}:${item.text}`)).toEqual(restored.map((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id).join(",")
      : `${item.type}:${item.text}`));
  });

  it("anchors a persisted suffix to the latest repeated canonical round without dropping older rounds", () => {
    const messages = [
      { role: "user" as const, content: "continue" },
      {
        role: "assistant" as const,
        content: [
          { type: "tool_use" as const, id: "old-tool", name: "read", input: {} },
          { type: "text" as const, text: "same answer" },
        ],
      },
      {
        role: "user" as const,
        content: [{ type: "tool_result" as const, tool_use_id: "old-tool", content: "old" }],
      },
      { role: "user" as const, content: "continue" },
      {
        role: "assistant" as const,
        content: [
          { type: "tool_use" as const, id: "new-tool", name: "grep", input: {} },
          { type: "text" as const, text: "same answer" },
        ],
      },
      {
        role: "user" as const,
        content: [{ type: "tool_result" as const, tool_use_id: "new-tool", content: "new" }],
      },
    ];
    const uiHistory: KodaXSessionUiHistoryItem[] = [
      { type: "user", text: "continue" },
      {
        type: "tool_group",
        tools: [{ id: "new-tool", name: "grep", status: "success", output: "new" }],
      },
      { type: "assistant", text: "same answer" },
    ];

    const restored = restoreHistoryItemsFromSession({ messages, uiHistory });

    expect(restored.map((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id).join(",")
      : `${item.type}:${item.text}`)).toEqual([
      "user:continue",
      "old-tool",
      "assistant:same answer",
      "user:continue",
      "new-tool",
      "assistant:same answer",
    ]);
  });

  it("moves a uniquely persisted canonical tool group out of a polluted quit suffix", () => {
    const restored = restoreHistoryItemsFromSession({
      messages: canonicalMessages,
      uiHistory: [
        { type: "user", text: "review" },
        {
          type: "tool_group",
          tools: [{ id: "tool-1", name: "read", status: "success", output: "one" }],
        },
        { type: "assistant", text: "first answer" },
        { type: "user", text: "continue" },
        { type: "assistant", text: "second answer" },
        { type: "user", text: "/quit" },
        {
          type: "tool_group",
          tools: [{ id: "tool-2", name: "grep", status: "success", output: "two" }],
        },
      ],
    });

    expect(restored.at(-1)).toMatchObject({ type: "user", text: "/quit" });
    expect(restored.map((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id).join(",")
      : `${item.type}:${item.text}`)).toEqual([
      "user:review",
      "tool-1",
      "assistant:first answer",
      "user:continue",
      "tool-2",
      "assistant:second answer",
      "user:/quit",
    ]);
  });

  it("replaces an unanchored legacy tool summary with the canonical tool group", () => {
    const restored = restoreHistoryItemsFromSession({
      messages: canonicalMessages.slice(0, 3),
      uiHistory: [
        { type: "user", text: "review" },
        { type: "event", text: "⚙ read(README.md)", icon: "tool" },
        { type: "assistant", text: "first answer" },
      ],
    });

    expect(restored.map((item) => item.type)).toEqual(["user", "tool_group", "assistant"]);
  });

  it("filters duplicate members inside a mixed tool group without dropping new tools", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [],
      uiHistory: [
        {
          type: "tool_group",
          tools: [{ id: "tool-1", name: "read", status: "success" }],
        },
        {
          type: "tool_group",
          tools: [
            { id: "tool-1", name: "read", status: "success" },
            { id: "tool-2", name: "grep", status: "success" },
          ],
        },
      ],
    });

    expect(result.flatMap((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id)
      : [])).toEqual(["tool-1", "tool-2"]);
  });

  it("preserves repeated canonical tool ids across turns without assistantOutputId while applying persisted overlays to the matched turn", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "first" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "same-tool", name: "read", input: { path: "a" } },
            { type: "text", text: "first answer" },
          ],
        },
        { role: "user", content: "second" },
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "same-tool", name: "read", input: { path: "b" } },
            { type: "text", text: "second answer" },
          ],
        },
      ],
      uiHistory: [{
        type: "tool_group",
        tools: [{ id: "same-tool", name: "read", status: "success", output: "persisted", preview: "b" }],
      }],
    });

    const tools = result.flatMap((item) => item.type === "tool_group" ? item.tools : []);
    expect(tools.map((tool) => tool.id)).toEqual(["same-tool", "same-tool"]);
    expect(tools[0]?.preview).toBeUndefined();
    expect(tools[1]?.preview).toBe("b");
    expect(result.filter((item) => item.type === "assistant")).toHaveLength(2);
  });

  it("keeps repeated canonical tool ids inside the bounded window while trimming rounds before it", () => {
    const messages = Array.from({ length: 60 }, (_, index) => [
      { role: "user" as const, content: `question-${index}` },
      {
        role: "assistant" as const,
        content: [
          { type: "tool_use" as const, id: "same-tool", name: "read", input: { index } },
          { type: "text" as const, text: `answer-${index}` },
        ],
      },
    ]).flat();

    const result = restoreHistoryItemsFromSession({ messages });

    expect(result[0]).toMatchObject({ type: "user", text: "question-10" });
    const tools = result.flatMap((item) => item.type === "tool_group" ? item.tools : []);
    expect(tools).toHaveLength(50);
    expect(tools[0]?.input).toEqual({ index: 10 });
    expect(tools.at(-1)?.input).toEqual({ index: 59 });
  });

  it("keeps an unmatched legacy-looking event that does not name a canonical tool", () => {
    const result = restoreHistoryItemsFromSession({
      messages: canonicalMessages.slice(0, 3),
      uiHistory: [
        { type: "user", text: "review" },
        { type: "event", text: "⚙ background status", icon: "tool" },
        { type: "assistant", text: "first answer" },
      ],
    });

    expect(result.map((item) => item.type)).toEqual([
      "user",
      "event",
      "tool_group",
      "assistant",
    ]);
  });

  it("keeps a same-name legacy-looking event outside the canonical tool's round", () => {
    const result = restoreHistoryItemsFromSession({
      messages: canonicalMessages,
      uiHistory: [
        { type: "user", text: "review" },
        { type: "assistant", text: "first answer" },
        { type: "user", text: "continue" },
        { type: "event", text: "⚙ read(background status)", icon: "tool" },
        { type: "assistant", text: "second answer" },
      ],
    });

    expect(result.filter((item) => item.type === "event"
      && item.text === "⚙ read(background status)")).toHaveLength(1);
  });

  it("keeps a same-name legacy-looking event when no text anchors establish its round", () => {
    const result = restoreHistoryItemsFromSession({
      messages: canonicalMessages.slice(0, 3),
      uiHistory: [{ type: "event", text: "⚙ read(background status)", icon: "tool" }],
    });

    expect(result.filter((item) => item.type === "event"
      && item.text === "⚙ read(background status)")).toHaveLength(1);
  });

  it("keeps canonical tool groups outside a trimmed persisted window", () => {
    const result = restoreHistoryItemsFromSession({
      messages: canonicalMessages,
      uiHistory: [
        { type: "user", text: "continue" },
        { type: "assistant", text: "second answer" },
      ],
    });

    expect(result.flatMap((item) => item.type === "tool_group"
      ? item.tools.map((tool) => tool.id)
      : [])).toEqual(["tool-1", "tool-2"]);
  });
});

describe("restore-history / task-completed recovery (GOAL 1)", () => {
  const taskCompletedMsg = {
    role: "user" as const,
    _synthetic: true,
    _source: "task-completed",
    content: '<task-completed task_id="run-x">report body</task-completed>',
  };
  const hasReportBody = (i: { type: string; text?: string }): boolean =>
    i.type === "event" && typeof i.text === "string" && i.text.includes("report body");

  it("headless (no uiHistory): recovers the task-completed banner as one event item at its transcript position", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "please review" },
        { role: "assistant", content: "running workflow…" },
        taskCompletedMsg,
      ],
    });
    // Recovered exactly once, as an event (NOT a user bubble — that would corrupt
    // splitCreatableHistoryRounds round boundaries), at its transcript position.
    expect(result.map((i) => i.type)).toEqual(["user", "assistant", "event"]);
    expect(result.filter((i) => hasReportBody(i))).toHaveLength(1);
  });

  it("CLI does not synthesize an agent-completed presentation event missing from uiHistory", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "please review" },
        { role: "assistant", content: "review complete" },
        {
          role: "user",
          _synthetic: true,
          _source: "agent-completed",
          content: '<agent-completed id="child">large child report</agent-completed>',
        },
      ],
      uiHistory: [{ type: "user", text: "/quit" }],
    });

    expect(result.map((item) => item.type === "tool_group"
      ? "tool_group"
      : `${item.type}:${item.text}`)).toEqual([
      "user:please review",
      "assistant:review complete",
      "user:/quit",
    ]);
  });

  it("CLI (uiHistory present): leaves task-completed presentation ownership to uiHistory", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "please review" },
        taskCompletedMsg,
      ],
      uiHistory: [
        { type: "user", text: "please review" },
        { type: "assistant", text: "workflow result already shown via uiHistory" },
      ],
    });
    // Canonical messages own ordinary conversation. Presentation-only task
    // completion events are reconstructed only for headless/no-cache hosts.
    expect(result.filter((i) => hasReportBody(i))).toHaveLength(0);
    expect(result.map((i) => i.type)).toEqual(["user"]);
  });

  it("CLI retains a task-completed event explicitly recorded in uiHistory", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "please review" },
        taskCompletedMsg,
      ],
      uiHistory: [
        { type: "user", text: "please review" },
        { type: "event", text: taskCompletedMsg.content, icon: "tool" },
      ],
    });

    expect(result.filter((i) => hasReportBody(i))).toHaveLength(1);
    expect(result.at(-1)).toMatchObject({
      type: "event",
      text: taskCompletedMsg.content,
      isSessionUiOnly: true,
    });
  });

  it("other synthetic messages stay dropped on the headless path (only _source:'task-completed' is recovered)", () => {
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "hi" },
        { role: "user", _synthetic: true, content: "please continue" },
      ],
    });
    expect(result.map((i) => i.type)).toEqual(["user"]);
  });

  it("headless: shows a Session wake notice as an event, not a user bubble", () => {
    const notice = '<agent-completed id="w1" path="/root/qa" state="completed">\nchild result\n</agent-completed>';
    const result = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "start a worker" },
        { role: "assistant", content: "started" },
        { role: "user", _synthetic: true, _source: "session-wake", content: notice },
      ],
    });
    expect(result.map((i) => i.type)).toEqual(["user", "assistant", "event"]);
    expect(result.at(-1)).toMatchObject({ type: "event", text: notice });
  });
});

describe("trimPersistedUiHistorySnapshot / sidecar items are retained in trim window", () => {
  it("retains sidecar items within the normal item count window", () => {
    const items: KodaXSessionUiHistoryItem[] = [
      { type: "user", text: "q" },
      persistedSidecar("feedback text", "revise"),
      { type: "assistant", text: "a" },
    ];
    const trimmed = trimPersistedUiHistorySnapshot(items);
    expect(trimmed.some((item) => item.type === "sidecar")).toBe(true);
  });
});

describe("restore-history / intra-turn notice ordering", () => {
  it.each([true, false])(
    "keeps retry and recovery notices before thinking and assistant after commit (withDrafts: %s)",
    (withDrafts) => {
      const messages: KodaXMessage[] = [
        { role: "user", content: "你好", inputId: "in-1", timestamp: "2026-12-08T07:43:10.000Z" },
        {
          role: "assistant",
          outputId: "out-1",
          timestamp: "2026-12-08T07:43:20.000Z",
          content: [
            { type: "thinking", thinking: "思考中..." },
            { type: "text", text: "你好！我是 KodaX 的 Worker，已就位。" },
          ],
        },
      ];
      const uiHistory: KodaXSessionUiHistoryItem[] = [
        {
          id: "run1:rec1",
          type: "info",
          icon: "⏳",
          text: "Provider request timed out · retrying 1/4 in 2s",
          afterInputId: "in-1",
          timestamp: Date.parse("2026-12-08T07:43:12.000Z"),
          presentationOnly: true,
        },
        {
          id: "run1:rec2",
          type: "info",
          icon: "⏳",
          text: "Stream unstable, switching to non-streaming mode",
          afterInputId: "in-1",
          timestamp: Date.parse("2026-12-08T07:43:14.000Z"),
          presentationOnly: true,
        },
        ...(withDrafts
          ? ([
              {
                id: "s1:output:out-1:thinking:0",
                type: "thinking",
                outputId: "out-1",
                text: "思考中...",
                afterInputId: "in-1",
                timestamp: Date.parse("2026-12-08T07:43:18.000Z"),
              },
              {
                id: "s1:output:out-1:assistant:0",
                type: "assistant",
                outputId: "out-1",
                text: "你好！我是 KodaX 的 Worker，已就位。",
                afterInputId: "in-1",
                timestamp: Date.parse("2026-12-08T07:43:20.000Z"),
              },
            ] satisfies KodaXSessionUiHistoryItem[])
          : []),
      ];

      const restored = restoreHistoryItemsFromSession({
        messages,
        uiHistory,
        historyScope: "all",
        structuredTaskResults: true,
      });

      expect(restored.map((item) => (item.type === "tool_group" ? "tool_group" : `${item.type}:${item.text}`))).toEqual([
        "user:你好",
        "info:Provider request timed out · retrying 1/4 in 2s",
        "info:Stream unstable, switching to non-streaming mode",
        "thinking:思考中...",
        "assistant:你好！我是 KodaX 的 Worker，已就位。",
      ]);
      // Canonical committed output keeps its immutable canonical timestamp rather than draft timestamps.
      expect(restored[3]?.timestamp).toBe(Date.parse("2026-12-08T07:43:20.000Z"));
      expect(restored[4]?.timestamp).toBe(Date.parse("2026-12-08T07:43:20.000Z"));
    },
  );

  it("anchors notices before committed output via draft outputId even when timestamps are absent", () => {
    const restored = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "hi", inputId: "in-1" },
        {
          role: "assistant",
          outputId: "out-1",
          content: [
            { type: "thinking", thinking: "plan" },
            { type: "text", text: "done" },
          ],
        },
      ],
      uiHistory: [
        { id: "r1", type: "info", text: "Retrying 1/4", afterInputId: "in-1", presentationOnly: true },
        { id: "d1", type: "thinking", outputId: "out-1", text: "plan", afterInputId: "in-1" },
        { id: "d2", type: "assistant", outputId: "out-1", text: "done", afterInputId: "in-1" },
      ],
      historyScope: "all",
    });

    expect(restored.map((item) => (item.type === "tool_group" ? "tool_group" : `${item.type}:${item.text}`))).toEqual([
      "user:hi",
      "info:Retrying 1/4",
      "thinking:plan",
      "assistant:done",
    ]);
  });

  it("orders multi-turn and multi-iteration notices around tools, thinking, assistant, and verifier", () => {
    const messages: KodaXMessage[] = [
      { role: "user", content: "turn 1", inputId: "in-1", timestamp: "2026-12-08T07:00:00.000Z" },
      {
        role: "assistant",
        outputId: "out-1a",
        timestamp: "2026-12-08T07:00:05.000Z",
        content: [
          { type: "thinking", thinking: "t1" },
          { type: "tool_use", id: "call-1", name: "read", input: {} },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "file body" }],
      },
      {
        role: "assistant",
        outputId: "out-1b",
        timestamp: "2026-12-08T07:00:12.000Z",
        content: [
          { type: "thinking", thinking: "t2" },
          { type: "text", text: "answer 1" },
        ],
      },
      { role: "user", content: "turn 2", inputId: "in-2", timestamp: "2026-12-08T07:01:00.000Z" },
      {
        role: "assistant",
        outputId: "out-2",
        timestamp: "2026-12-08T07:01:10.000Z",
        content: [{ type: "text", text: "answer 2" }],
      },
    ];
    const uiHistory: KodaXSessionUiHistoryItem[] = [
      {
        id: "retry-1",
        type: "info",
        text: "[Rate Limit] Retrying in 2s (1/4)...",
        afterInputId: "in-1",
        timestamp: Date.parse("2026-12-08T07:00:02.000Z"),
        presentationOnly: true,
      },
      {
        id: "tool-1",
        type: "tool_group",
        afterInputId: "in-1",
        timestamp: Date.parse("2026-12-08T07:00:06.000Z"),
        tools: [{ id: "call-1", assistantOutputId: "out-1a", name: "read", status: "success", output: "file body" }],
      },
      {
        id: "compact-1",
        type: "info",
        text: "Context auto-compacted (was ~80k tokens, now ~20k)",
        afterInputId: "in-1",
        timestamp: Date.parse("2026-12-08T07:00:08.000Z"),
        presentationOnly: true,
      },
      {
        id: "verifier-1",
        type: "event",
        text: "Verifier accepted",
        afterInputId: "in-1",
        presentationOnly: true,
      },
      {
        id: "retry-2",
        type: "info",
        text: "Provider request timed out · retrying 1/4 in 2s",
        afterInputId: "in-2",
        timestamp: Date.parse("2026-12-08T07:01:04.000Z"),
        presentationOnly: true,
      },
    ];

    const restored = restoreHistoryItemsFromSession({ messages, uiHistory, historyScope: "all" });

    expect(restored.map((item) => (item.type === "tool_group" ? "tool:call-1" : `${item.type}:${item.text}`))).toEqual([
      "user:turn 1",
      "info:[Rate Limit] Retrying in 2s (1/4)...",
      "thinking:t1",
      "tool:call-1",
      "info:Context auto-compacted (was ~80k tokens, now ~20k)",
      "thinking:t2",
      "assistant:answer 1",
      "event:Verifier accepted",
      "user:turn 2",
      "info:Provider request timed out · retrying 1/4 in 2s",
      "assistant:answer 2",
    ]);
  });

  it("honors explicit beforeOutputId and afterOutputId even under same-ms timestamps or commit-time skew", () => {
    const sameTs = Date.parse("2026-12-08T07:43:20.000Z");
    const restored = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "hi", inputId: "in-1", timestamp: "2026-12-08T07:43:20.000Z" },
        {
          role: "assistant",
          outputId: "out-1",
          timestamp: "2026-12-08T07:43:20.000Z",
          content: [
            { type: "thinking", thinking: "thought" },
            { type: "text", text: "partial reply" },
          ],
        },
      ],
      uiHistory: [
        {
          id: "pre",
          type: "info",
          text: "Retrying 1/4",
          afterInputId: "in-1",
          beforeOutputId: "out-1",
          timestamp: sameTs,
          presentationOnly: true,
        },
        {
          id: "post",
          type: "info",
          text: "[Model] The provider declined to answer.",
          afterInputId: "in-1",
          afterOutputId: "out-1",
          timestamp: sameTs - 10,
          presentationOnly: true,
        },
      ],
      historyScope: "all",
    });

    expect(restored.map((item) => (item.type === "tool_group" ? "tool_group" : `${item.type}:${item.text}`))).toEqual([
      "user:hi",
      "info:Retrying 1/4",
      "thinking:thought",
      "assistant:partial reply",
      "info:[Model] The provider declined to answer.",
    ]);
  });

  it("never resurrects an out-of-page committed output draft supplied via committedOutputIds", () => {
    const restored = restoreHistoryItemsFromSession({
      messages: [{ role: "user", content: "latest", inputId: "in-2" }],
      committedOutputIds: new Set(["old-out"]),
      uiHistory: [
        { id: "stale", type: "assistant", outputId: "old-out", text: "old draft" },
      ],
      historyScope: "all",
    });

    expect(restored.map((item) => (item.type === "tool_group" ? "tool_group" : `${item.type}:${item.text}`))).toEqual([
      "user:latest",
    ]);
  });

  it("keeps canonical tool status and settled output/error authoritative over stale uiHistory while retaining display enrichments", () => {
    const stateARestored = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "run sleep" },
        {
          role: "assistant",
          outputId: "out-a",
          content: [{ type: "tool_use", id: "call-a", name: "bash", input: { command: "sleep 10" } }],
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "call-a",
            content: "[Cancelled] Command cancelled by user",
            is_error: true,
            metadata: { cancelled: true },
          }],
        },
      ],
      uiHistory: [{
        type: "tool_group",
        timestamp: 5_000,
        tools: [{
          id: "call-a",
          assistantOutputId: "out-a",
          name: "bash",
          status: "error",
          preview: "sleep 10",
          output: "stale-output",
          error: "stale-mid-checkpoint-error",
          startTime: 4_000,
          endTime: 4_500,
        }],
      }],
    });
    const stateATool = stateARestored.find((item) => item.type === "tool_group")?.tools[0];
    expect(stateATool).toMatchObject({
      id: "call-a",
      status: "cancelled",
      error: "[Cancelled] Command cancelled by user",
      preview: "sleep 10",
      startTime: 4_000,
      endTime: 4_500,
    });
    expect(stateATool?.output).toBeUndefined();

    const stateCRestored = restoreHistoryItemsFromSession({
      messages: [
        { role: "user", content: "deploy" },
        {
          role: "assistant",
          outputId: "out-c",
          content: [{ type: "tool_use", id: "call-c", name: "bash", input: { command: "deploy.sh" } }],
        },
        {
          role: "user",
          content: [{
            type: "tool_result",
            tool_use_id: "call-c",
            content: "[Tool Error] bash: outcome unknown after abort",
            is_error: true,
            metadata: { cancelled: true, outcomeUnknown: true },
          }],
        },
      ],
      uiHistory: [{
        type: "tool_group",
        timestamp: 6_000,
        tools: [{
          id: "call-c",
          assistantOutputId: "out-c",
          name: "bash",
          status: "cancelled",
          preview: "deploy.sh",
          output: "",
        }],
      }],
    });
    const stateCTool = stateCRestored.find((item) => item.type === "tool_group")?.tools[0];
    expect(stateCTool).toMatchObject({
      id: "call-c",
      status: "error",
      error: "[Tool Error] bash: outcome unknown after abort",
      preview: "deploy.sh",
    });
    expect(stateCTool?.output).toBeUndefined();
  });

  it("preserves duplicate tool_use_id across two turns without assistantOutputId with distinct display metadata", () => {
    const messages = [
      { role: "user" as const, content: "turn 1" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "call_1", name: "bash", input: { command: "echo 1" } }] },
      { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "call_1", content: "TURN1_OUT" }] },
      { role: "user" as const, content: "turn 2" },
      { role: "assistant" as const, content: [{ type: "tool_use" as const, id: "call_1", name: "bash", input: { command: "echo 2" } }] },
      {
        role: "user" as const,
        content: [{
          type: "tool_result" as const,
          tool_use_id: "call_1",
          content: "[Tool Error] interrupted",
          is_error: true,
          metadata: { outcomeUnknown: true, syntheticInterrupted: true },
        }],
      },
    ];
    const uiHistory: KodaXSessionUiHistoryItem[] = [
      { type: "user", text: "turn 1", timestamp: 900 },
      {
        type: "tool_group",
        timestamp: 1000,
        tools: [{ id: "call_1", name: "bash", status: "success", output: "TURN1_OUT", startTime: 1000, endTime: 1100, preview: "echo 1" }],
      },
      { type: "user", text: "turn 2", timestamp: 1900 },
      {
        type: "tool_group",
        timestamp: 2000,
        tools: [{ id: "call_1", name: "bash", status: "error", error: "interrupted", startTime: 2000, endTime: 2500, preview: "echo 2" }],
      },
    ];

    const restoredWithUi = restoreHistoryItemsFromSession({ messages, uiHistory });
    const groupsWithUi = restoredWithUi.filter((item) => item.type === "tool_group");
    expect(groupsWithUi).toHaveLength(2);
    expect(groupsWithUi[0]?.tools[0]).toMatchObject({
      id: "call_1",
      status: "success",
      output: "TURN1_OUT",
      preview: "echo 1",
      startTime: 1000,
      endTime: 1100,
    });
    expect(groupsWithUi[1]?.tools[0]).toMatchObject({
      id: "call_1",
      status: "error",
      error: "[Tool Error] interrupted",
      preview: "echo 2",
      startTime: 2000,
      endTime: 2500,
    });

    const restoredWithoutUi = restoreHistoryItemsFromSession({ messages });
    const groupsWithoutUi = restoredWithoutUi.filter((item) => item.type === "tool_group");
    expect(groupsWithoutUi).toHaveLength(2);
    expect(groupsWithoutUi.map((group) => [group.tools[0]?.id, group.tools[0]?.status])).toEqual([
      ["call_1", "success"],
      ["call_1", "error"],
    ]);
  });
});
