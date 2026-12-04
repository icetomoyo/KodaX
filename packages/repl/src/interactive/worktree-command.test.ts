import { describe, expect, it } from "vitest";
import {
  parseGitWorktreePorcelain,
  resolveWorktreeTargetPath,
  validateWorktreeName,
} from "./worktree-command.js";

describe("worktree-command", () => {
  it("validates worktree branch names and rejects unsafe values", () => {
    expect(validateWorktreeName("feat-login")).toBeNull();
    expect(validateWorktreeName("fix/issue-123")).toBeNull();
    expect(validateWorktreeName("")).toMatch(/name/i);
    expect(validateWorktreeName("   ")).toMatch(/name/i);
    expect(validateWorktreeName("-leading-dash")).toMatch(/invalid/i);
    expect(validateWorktreeName("../escape")).toMatch(/invalid/i);
    expect(validateWorktreeName("has space")).toMatch(/invalid/i);
  });

  it("computes a sibling directory path sanitizing branch slashes", () => {
    const target = resolveWorktreeTargetPath("/work/repo", "feat/tui-v2");
    expect(target.replace(/\\/g, "/")).toMatch(/\/work\/repo-feat-tui-v2$/);
  });

  it("parses git worktree list --porcelain output", () => {
    const output = [
      "worktree /work/repo",
      "HEAD abcdef1234567890",
      "branch refs/heads/main",
      "",
      "worktree /work/repo-feat-login",
      "HEAD 1234567890abcdef",
      "branch refs/heads/feat-login",
      "",
      "worktree /work/repo-detached",
      "HEAD 0000000000000000",
      "detached",
      "",
    ].join("\n");

    expect(parseGitWorktreePorcelain(output)).toEqual([
      { path: "/work/repo", head: "abcdef1", branch: "main", detached: false },
      { path: "/work/repo-feat-login", head: "1234567", branch: "feat-login", detached: false },
      { path: "/work/repo-detached", head: "0000000", branch: undefined, detached: true },
    ]);
  });
});
