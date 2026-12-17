import React from "react";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientSessionView } from "@kodax-ai/coding/client-contract";
import { render as renderTui } from "../tui/index.js";
import { detectTerminalRenderHost, resolveFullscreenPolicy } from "./utils/terminal-host-profile.js";
import { bootstrapAutoMode } from "../interactive/auto-mode-bootstrap.js";
import type { InkClientPlane } from "./client-plane.js";
import { InkREPL } from "./InkREPL.js";
import type { InteractiveContext } from "../interactive/context.js";
import type { CurrentConfig, SessionCommandBinding } from "../interactive/commands.js";

function createSessionView(sessionId: string, activeRunId?: string): ClientSessionView {
  return {
    session: {
      id: sessionId,
      title: `Session ${sessionId}`,
      gitRoot: "/repo",
      executionCwd: "/repo",
      archived: false,
    },
    items: [
      {
        id: `${sessionId}-init`,
        type: "info",
        text: `Ready in ${sessionId}`,
        timestamp: 1,
      },
    ],
    runs: activeRunId ? [{ runId: activeRunId, phase: "running" }] : [],
    interactions: [],
    queue: [],
    workflows: [],
    backgroundShells: [],
    settings: {},
  } as unknown as ClientSessionView;
}

async function createHarness(options: {
  createSession: SessionCommandBinding["create"];
  executeToolDelayMs?: number;
}) {
  const submissions: Array<{ sessionId: string; text: string; inputId: string }> = [];
  const toolExecutions: Array<{ sessionId: string; name: string; input: Record<string, unknown> }> = [];
  const stops: string[] = [];
  const observers = new Map<string, (view: ClientSessionView) => void>();

  const plane: InkClientPlane = {
    submit: async (input) => {
      submissions.push({ sessionId: input.sessionId, text: input.text, inputId: input.inputId });
      const runId = `run-${submissions.length}`;
      observers.get(input.sessionId)?.(createSessionView(input.sessionId, runId));
      return { state: "submitted", runId };
    },
    executeTool: async (input) => {
      toolExecutions.push({ sessionId: input.sessionId, name: input.name, input: input.input });
      if (options.executeToolDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.executeToolDelayMs));
      }
      const runId = `tool-run-${toolExecutions.length}`;
      observers.get(input.sessionId)?.(createSessionView(input.sessionId, runId));
      return { runId, sessionId: input.sessionId };
    },
    withdraw: async () => undefined,
    awaitRun: async (_sessionId, _runId, signal) => await new Promise((_resolve, reject) => {
      if (signal?.aborted) {
        reject(new Error("detached"));
        return;
      }
      signal?.addEventListener("abort", () => reject(new Error("detached")), { once: true });
    }),
    stop: async (runId) => {
      stops.push(runId);
      return { runId, sessionId: "session-a", accepted: true, phase: "cancelling", state: "confirmed", outcome: "cancelled" };
    },
    cancelSession: async (input) => {
      if (input.expectedRunId) stops.push(input.expectedRunId);
      return {
        requestId: input.requestId,
        sessionId: input.sessionId,
        expectedRunId: input.expectedRunId,
        frontier: 0,
        receipts: input.expectedRunId ? [{
          runId: input.expectedRunId,
          sessionId: input.sessionId,
          accepted: true,
          phase: "cancelling",
          state: "confirmed",
          outcome: "cancelled",
        }] : [],
      };
    },
    activeRun: async () => undefined,
    observe: async (sessionId, onView) => {
      observers.set(sessionId, onView);
      onView(createSessionView(sessionId));
      return () => {
        if (observers.get(sessionId) === onView) observers.delete(sessionId);
      };
    },
    readItem: async () => null,
    respondInteraction: async () => true,
    updateSettings: async () => undefined,
  };

  const sessionCommands: SessionCommandBinding = {
    list: async () => [],
    read: async (id) => ({
      id,
      title: `Session ${id}`,
      gitRoot: "/repo",
      executionCwd: "/repo",
      archived: false,
    }),
    create: options.createSession,
    delete: async () => undefined,
    deleteAll: async () => undefined,
    setActiveEntry: async () => true,
    setLabel: async () => true,
    fork: async () => "forked",
    rewind: async () => true,
    recover: async () => "recovered",
  };

  const context: InteractiveContext = {
    sessionId: "session-a",
    messages: [],
    uiHistory: [],
    title: "Session A",
    gitRoot: "/repo",
    runtimeInfo: { workspaceRoot: "/repo", executionCwd: "/repo" },
    createdAt: new Date().toISOString(),
    lastAccessed: new Date().toISOString(),
  };

  const config: CurrentConfig = {
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    thinking: false,
    reasoningMode: "off",
    agentMode: "ama",
    permissionMode: "accept-edits",
  };

  const fullscreenPolicy = resolveFullscreenPolicy(detectTerminalRenderHost(), "owned", {
    env: { KODAX_FULLSCREEN: "0" },
  });

  const autoModeBootstrap = await bootstrapAutoMode({
    projectRoot: "/repo",
    executionCwd: "/repo",
    getCurrentProviderName: () => config.provider,
    getCurrentModel: () => config.model,
    getCurrentPermissionMode: () => config.permissionMode,
    autoModeSettings: {},
    log: () => undefined,
  });

  const stdout = Object.assign(new PassThrough(), { columns: 100, rows: 30, isTTY: true });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: false,
    setRawMode: (mode: boolean) => { stdin.isRaw = mode; },
    ref: () => stdin,
    unref: () => stdin,
  });
  stdin.setEncoding("utf8");
  const chunks: string[] = [];
  stdout.on("data", (chunk) => chunks.push(chunk.toString("utf8")));

  const instance = renderTui(
    <InkREPL
      options={{
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        clientPlane: plane,
        sessionCommands,
      }}
      config={config}
      context={context}
      startupRuntimeInfo={{ workspaceRoot: "/repo", executionCwd: "/repo" }}
      storage={{
        save: async () => undefined,
        load: async () => null,
        list: async () => [],
        delete: async () => undefined,
      }}
      autoModeSettings={{}}
      rendererMode="owned"
      fullscreenPolicy={fullscreenPolicy}
      onExit={vi.fn()}
      autoModeBootstrap={autoModeBootstrap}
      setCurrentConfigRef={() => undefined}
      teamModeHandle={null}
    />,
    {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: stdin as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      shellMode: "main-screen",
    },
  );

  return {
    instance,
    stdin,
    context,
    submissions,
    toolExecutions,
    stops,
    lastFrame: () => chunks.slice(-3).join(""),
    allOutput: () => chunks.join(""),
  };
}

async function waitFor(predicate: () => boolean, onTimeout?: () => string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for condition${onTimeout ? `: ${onTimeout()}` : ""}`);
}

describe("InkREPL mid-run session switching races", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  it("keeps the active session stoppable via Ctrl+C when mid-run Ctrl+N session creation fails", async () => {
    const harness = await createHarness({
      createSession: async () => {
        throw new Error("Host unavailable");
      },
    });
    cleanups.push(() => harness.instance.unmount());

    await new Promise((resolve) => setTimeout(resolve, 60));
    // Type a prompt and submit in session-a (text then Enter, matching terminal input).
    harness.stdin.write("RUN_IN_A");
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.stdin.write("\r");
    await waitFor(
      () => harness.submissions.length === 1,
      () => `submissions=${JSON.stringify(harness.submissions)} frame=${harness.lastFrame()}`,
    );
    expect(harness.submissions[0]!.sessionId).toBe("session-a");

    // Trigger Ctrl+N while running — session creation fails.
    harness.stdin.write("\x0e");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(harness.context.sessionId).toBe("session-a");

    // Pressing Ctrl+C must still stop the active run in session-a.
    harness.stdin.write("\x03");
    await waitFor(() => harness.stops.length === 1);
    expect(harness.stops).toEqual(["run-1"]);
  });

  it("delivers MESSAGE_FOR_A to session-a even when Ctrl+N switches to session-b during the 50ms submit settle window", async () => {
    const harness = await createHarness({
      createSession: async () => "session-b",
    });
    cleanups.push(() => harness.instance.unmount());

    await new Promise((resolve) => setTimeout(resolve, 60));
    // Submit MESSAGE_FOR_A in session-a, then immediately press Ctrl+N before the 50ms delay completes.
    harness.stdin.write("MESSAGE_FOR_A");
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 10));
    harness.stdin.write("\x0e");

    await waitFor(() => harness.context.sessionId === "session-b" && harness.submissions.length === 1);
    expect(harness.submissions).toEqual([
      expect.objectContaining({ sessionId: "session-a", text: "MESSAGE_FOR_A" }),
    ]);
    // Ensure nothing leaked into session-b.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(harness.submissions.some((s) => s.sessionId === "session-b")).toBe(false);
  });

  it("delivers !shell commands to session-a when Ctrl+N switches to session-b during the 50ms submit settle window", async () => {
    const harness = await createHarness({
      createSession: async () => "session-b",
    });
    cleanups.push(() => harness.instance.unmount());

    await new Promise((resolve) => setTimeout(resolve, 60));
    harness.stdin.write("!echo probe");
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.stdin.write("\r");
    await new Promise((resolve) => setTimeout(resolve, 10));
    harness.stdin.write("\x0e");

    await waitFor(() => harness.context.sessionId === "session-b" && harness.toolExecutions.length === 1);
    expect(harness.toolExecutions).toEqual([
      { sessionId: "session-a", name: "bash", input: { command: "echo probe" } },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(harness.toolExecutions.some((t) => t.sessionId === "session-b")).toBe(false);
  });

  it("does not leak a detached !shell error into session-b when executeTool resolves after Ctrl+N switch", async () => {
    const harness = await createHarness({
      createSession: async () => "session-b",
      executeToolDelayMs: 200,
    });
    cleanups.push(() => harness.instance.unmount());

    await new Promise((resolve) => setTimeout(resolve, 60));
    harness.stdin.write("!echo testlater");
    await new Promise((resolve) => setTimeout(resolve, 30));
    harness.stdin.write("\r");

    // Wait until executeTool has started for session-a, then switch to session-b before the 200ms receipt returns.
    await waitFor(() => harness.toolExecutions.length === 1);
    harness.stdin.write("\x0e");
    await waitFor(() => harness.context.sessionId === "session-b");

    // Wait past the 200ms executeTool delay so the detached followClientPlaneRun unwinds.
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(harness.toolExecutions).toEqual([
      { sessionId: "session-a", name: "bash", input: { command: "echo testlater" } },
    ]);
    const plainOutput = harness.allOutput().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    expect(plainOutput).not.toContain("Shell command failed");
    expect(plainOutput).not.toContain("Detached from running Host session");
  });
});
