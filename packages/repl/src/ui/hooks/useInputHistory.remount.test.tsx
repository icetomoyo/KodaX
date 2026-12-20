import React from "react";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "ink-testing-library";
import {
  extractUserInputHistoryTexts,
  hydrateSessionInputHistory,
  useInputHistory,
  type UseInputHistoryReturn,
  __resetInputHistoryForTesting,
} from "./useInputHistory.js";

/**
 * Regression tests for FEATURE_077 (docs/features/v0.7.21.md).
 *
 * Verifies that prompt history is session-scoped (survives PromptComposer
 * unmount+remount triggered by Ctrl+O transcript toggle in InkREPL), while
 * the navigation cursor and temp-input remain component-scoped.
 */

/** Test host that captures the hook API into a caller-provided ref. */
function HookHost({
  apiRef,
  sessionId,
}: {
  apiRef: { current: UseInputHistoryReturn | null };
  sessionId?: string;
}): React.ReactElement | null {
  apiRef.current = useInputHistory({ sessionId });
  return null;
}

describe("useInputHistory — session-scoped history across remount", () => {
  afterEach(() => {
    __resetInputHistoryForTesting();
  });

  it("preserves history when the consuming component unmounts and remounts", () => {
    const firstRef: { current: UseInputHistoryReturn | null } = { current: null };
    const first = render(<HookHost apiRef={firstRef} />);
    firstRef.current?.add("A");
    firstRef.current?.add("B");
    first.unmount();

    // Simulates Ctrl+O-driven PromptComposer unmount+remount.
    const secondRef: { current: UseInputHistoryReturn | null } = { current: null };
    const second = render(<HookHost apiRef={secondRef} />);

    expect(secondRef.current?.navigateUp()?.text).toBe("B");
    expect(secondRef.current?.navigateUp()?.text).toBe("A");
    second.unmount();
  });

  it("resets navigation cursor on remount (index is component-scoped)", () => {
    const firstRef: { current: UseInputHistoryReturn | null } = { current: null };
    const first = render(<HookHost apiRef={firstRef} />);
    firstRef.current?.add("A");
    firstRef.current?.add("B");
    // Move nav cursor away from -1 before unmount.
    expect(firstRef.current?.navigateUp()?.text).toBe("B");
    first.unmount();

    // On remount, the fresh useRef starts at -1, so the next Up should
    // return the most recent entry again (not skip to "A").
    const secondRef: { current: UseInputHistoryReturn | null } = { current: null };
    const second = render(<HookHost apiRef={secondRef} />);
    expect(secondRef.current?.navigateUp()?.text).toBe("B");
    second.unmount();
  });

  it("__resetInputHistoryForTesting clears the module store", () => {
    const apiRef: { current: UseInputHistoryReturn | null } = { current: null };
    const harness = render(<HookHost apiRef={apiRef} />);
    apiRef.current?.add("A");
    __resetInputHistoryForTesting();
    expect(apiRef.current?.navigateUp()).toBeNull();
    harness.unmount();
  });

  it("carries pastedContents snapshot on history entries (Issue 121)", () => {
    const apiRef: { current: UseInputHistoryReturn | null } = { current: null };
    const harness = render(<HookHost apiRef={apiRef} />);
    apiRef.current?.add("prompt with placeholder", {
      pastedContents: [{ id: 1, type: "text", content: "hidden content" }],
    });
    const entry = apiRef.current?.navigateUp();
    expect(entry?.text).toBe("prompt with placeholder");
    expect(entry?.pastedContents).toEqual([
      { id: 1, type: "text", content: "hidden content" },
    ]);
    harness.unmount();
  });

  it("hydrates resumed session user prompts so Up recalls prior session inputs immediately", () => {
    const apiRef: { current: UseInputHistoryReturn | null } = { current: null };
    const harness = render(<HookHost apiRef={apiRef} sessionId="session-resumed" />);

    const extracted = extractUserInputHistoryTexts([
      { type: "user", text: "first prompt" },
      { type: "assistant", text: "assistant reply" },
      { type: "user", text: "   " },
      { type: "user", text: "second prompt" },
      { type: "user", text: "second prompt" },
      { type: "tool_group", text: "ignored" },
      { type: "user", text: "third prompt" },
    ]);
    expect(extracted).toEqual(["first prompt", "second prompt", "third prompt"]);

    hydrateSessionInputHistory("session-resumed", extracted);

    expect(apiRef.current?.navigateUp()?.text).toBe("third prompt");
    expect(apiRef.current?.navigateUp()?.text).toBe("second prompt");
    expect(apiRef.current?.navigateUp()?.text).toBe("first prompt");
    expect(apiRef.current?.navigateUp()).toBeNull();
    harness.unmount();
  });

  it("isolates history when switching sessions and resets the navigation cursor", () => {
    const apiRef: { current: UseInputHistoryReturn | null } = { current: null };
    const harness = render(<HookHost apiRef={apiRef} sessionId="session-a" />);
    hydrateSessionInputHistory("session-a", ["alpha-1", "alpha-2"]);
    expect(apiRef.current?.navigateUp()?.text).toBe("alpha-2");

    // Switch to another resumed session
    hydrateSessionInputHistory("session-b", ["beta-1"]);
    harness.rerender(<HookHost apiRef={apiRef} sessionId="session-b" />);
    expect(apiRef.current?.navigateUp()?.text).toBe("beta-1");
    expect(apiRef.current?.navigateUp()).toBeNull();

    // Switch to a brand new empty session
    hydrateSessionInputHistory("session-new", []);
    harness.rerender(<HookHost apiRef={apiRef} sessionId="session-new" />);
    expect(apiRef.current?.navigateUp()).toBeNull();
    harness.unmount();
  });

  it("prepends deeper history without losing live pastedContents or shifting the active recall position", () => {
    const apiRef: { current: UseInputHistoryReturn | null } = { current: null };
    const harness = render(<HookHost apiRef={apiRef} sessionId="session-long" />);

    // Initial view window only carried the newest user turn
    hydrateSessionInputHistory("session-long", ["turn-3"]);
    // User submits a new prompt with pasted content before background history.read settles
    apiRef.current?.add("turn-4", {
      pastedContents: [{ id: 1, type: "text", content: "full paste" }],
    });
    // User starts browsing history (currently on "turn-4")
    const onTurn4 = apiRef.current?.navigateUp();
    expect(onTurn4?.text).toBe("turn-4");
    expect(onTurn4?.pastedContents).toEqual([{ id: 1, type: "text", content: "full paste" }]);

    // Background history.read returns earlier turns overlapping "turn-3"
    hydrateSessionInputHistory("session-long", ["turn-1", "turn-2", "turn-3"], { prepend: true });

    // Next Up should step cleanly to turn-3 -> turn-2 -> turn-1 without duplicating turn-3
    expect(apiRef.current?.navigateUp()?.text).toBe("turn-3");
    expect(apiRef.current?.navigateUp()?.text).toBe("turn-2");
    expect(apiRef.current?.navigateUp()?.text).toBe("turn-1");
    expect(apiRef.current?.navigateUp()).toBeNull();

    // Stepping back down still reaches turn-4 with its pastedContents intact
    expect(apiRef.current?.navigateDown()?.text).toBe("turn-2");
    expect(apiRef.current?.navigateDown()?.text).toBe("turn-3");
    const backToTurn4 = apiRef.current?.navigateDown();
    expect(backToTurn4?.text).toBe("turn-4");
    expect(backToTurn4?.pastedContents).toEqual([{ id: 1, type: "text", content: "full paste" }]);
    harness.unmount();
  });
});
