import { describe, expect, it } from "vitest";
import { buildShellStatus, type BuildShellStatusOptions } from "./surface-status.js";
import { buildContextUsageView, buildRunMeter } from "./shell-chrome.js";

const workerActivity = {
  runId: "run", parentContextTokens: 12000,
  context: { tokenCount: 900, tokenSource: "api" as const, scope: "worker" as const },
  iteration: { current: 3, maximum: 7 }, compacting: true,
  usage: { inputTokens: 11000, outputTokens: 1000, totalTokens: 12000 }, receivedTokens: 4200,
  managedTask: { phase: "worker", workerTitle: "Scout", round: 2, maximumRounds: 4 },
};

const workerBudget = {
  scope: "worker" as const, provider: "worker-provider", model: "worker-model",
  contextWindow: 32_000, reservedResponseTokens: 4000, reservedMemoryTokens: 0,
  compaction: { enabled: true as const, triggerPercent: 75, triggerTokens: 24_000, physicalCapacityTokens: 27_000 },
};

const running = (overrides: Partial<BuildShellStatusOptions> = {}): BuildShellStatusOptions => ({
  permissionMode: "accept-edits", model: "glm-5.3-flash", isTranscriptMode: false, isLoading: true,
  parentContextTokens: 700, contextUsage: { currentTokens: 0, contextWindow: 1_000_000, triggerPercent: 75 },
  clientActivity: workerActivity,
  ...overrides,
});

describe("buildShellStatus", () => {
  it("shows a live worker's tokens without the parent window", () => {
    const status = buildShellStatus(running());
    expect(status.contextUsage).toBeUndefined();
    expect(status.contextTokens).toEqual({ currentTokens: 900, scope: "worker" });
    expect(buildContextUsageView(status)).toEqual({ current: "900", worker: true });
  });

  it("measures a live worker against its own budget", () => {
    const status = buildShellStatus(running({ clientActivity: { ...workerActivity, contextBudget: workerBudget } }));
    expect(status.contextUsage).toMatchObject({
      scope: "worker", currentTokens: 900, contextWindow: 32_000, effectiveTriggerTokens: 24_000,
    });
  });

  it("measures parent tokens against a parent budget", () => {
    const status = buildShellStatus(running({ clientActivity: {
      ...workerActivity, context: { tokenCount: 600, tokenSource: "estimate", scope: "parent" },
      contextBudget: { ...workerBudget, scope: "parent" },
    } }));
    expect(status.contextUsage).toMatchObject({ scope: "parent", currentTokens: 600 });
  });

  it("falls back to the local parent window when the worker sent no context", () => {
    expect(buildShellStatus(running({ clientActivity: { runId: "run", context: workerActivity.context } })).contextUsage)
      .toBeUndefined();
    const parentOnly = buildShellStatus(running({ clientActivity: {
      runId: "run", context: { tokenCount: 600, tokenSource: "estimate", scope: "parent" },
    } }));
    expect(parentOnly.contextUsage?.currentTokens).toBe(600);
  });

  it("carries managed round and work budget only while running", () => {
    const budget = buildShellStatus(running({ clientActivity: { ...workerActivity, managedTask: {
      ...workerActivity.managedTask, harnessProfile: "H0_DIRECT", globalWorkBudget: 12, budgetUsage: 4,
    } } }));
    expect(budget).toMatchObject({ managedPhase: "worker", managedRound: 2, managedMaxRounds: 4,
      managedHarnessProfile: "H0_DIRECT", managedGlobalWorkBudget: 12, managedBudgetUsage: 4 });
    expect(buildRunMeter(budget)).toBe("Round 2/4 · Work 4/12");
    expect(budget.receivedTokens).toBe(4200);
    const finished = buildShellStatus(running({ isLoading: false }));
    expect(finished.managedPhase).toBeUndefined();
    expect(finished.contextUsage?.currentTokens).toBe(12000);
  });

  it("leaves managed progress out of the transcript view", () => {
    expect(buildShellStatus(running({ isTranscriptMode: true })).managedRound).toBeUndefined();
  });

  it("keeps the dialog estimate for a fresh session", () => {
    expect(buildShellStatus(running({ clientActivity: undefined })).contextUsage?.currentTokens).toBe(700);
  });
});

// FEATURE_298 idle context truth: Host-driven AMA sessions never publish
// parentContextTokens (worker-scoped iteration ends), so the idle cell used
// to fall through to the dialog-only estimate and understate the real
// LLM-facing context. The last API-known reading must win at idle.
describe("idle context", () => {
  const idle = (overrides: Partial<BuildShellStatusOptions> = {}): BuildShellStatusOptions => ({
    permissionMode: "accept-edits", model: "deepseek-flash", isTranscriptMode: false, isLoading: false,
    contextUsage: { currentTokens: 10200, contextWindow: 1_000_000, triggerPercent: 75 },
    clientActivity: { runId: "run",
      context: { tokenCount: 40867, tokenSource: "api", scope: "worker" },
      usage: { inputTokens: 39530, outputTokens: 1337, totalTokens: 40867 } },
    ...overrides,
  });

  it("shows the last API-known context when the parent dialog has no token truth", () => {
    const status = buildShellStatus(idle());
    expect(status.contextUsage?.currentTokens).toBe(40867);
    // Nothing is running at idle, so the cell carries no scope label.
    expect(status.contextUsage?.scope).toBeUndefined();
  });

  it("prefers usage-only truth over the dialog estimate", () => {
    const status = buildShellStatus(idle({ clientActivity: { runId: "run",
      usage: { inputTokens: 39530, outputTokens: 1337, totalTokens: 40867 } } }));
    expect(status.contextUsage?.currentTokens).toBe(40867);
  });

  it("keeps parent truth ahead of a later worker reading", () => {
    const status = buildShellStatus(idle({ clientActivity: { runId: "run", parentContextTokens: 50000,
      context: { tokenCount: 40867, tokenSource: "api", scope: "worker" } } }));
    expect(status.contextUsage?.currentTokens).toBe(50000);
  });

  // The Host view always carries a dialog-only estimate (no system prompt or
  // tools), so preferring it made the cell drop from 42k to 876 at Run end.
  it("keeps the Run's reading at idle instead of the view's dialog estimate", () => {
    const status = buildShellStatus(idle({ parentContextTokens: 876 }));
    expect(status.contextUsage?.currentTokens).toBe(40867);
  });

  it("falls back to the dialog estimate only when no Run reading exists", () => {
    const status = buildShellStatus(idle({ parentContextTokens: 876, clientActivity: undefined }));
    expect(status.contextUsage?.currentTokens).toBe(876);
  });
});
