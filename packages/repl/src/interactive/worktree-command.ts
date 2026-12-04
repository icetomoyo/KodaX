/**
 * Git worktree helpers for `/worktree` and the welcome screen (FEATURE_324 U10).
 *
 * Uses `execFile('git', ...)` without shell interpolation so branch and path
 * arguments cannot execute arbitrary shell syntax.
 */

import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitWorktreeEntry {
  readonly path: string;
  readonly head: string;
  readonly branch?: string;
  readonly detached: boolean;
}

export interface CreateGitWorktreeResult {
  readonly path: string;
  readonly branch: string;
  readonly createdBranch: boolean;
}

const VALID_BRANCH_REGEX = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** Return an error string when `name` is not a safe git worktree branch name, else null. */
export function validateWorktreeName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) {
    return "Please provide a worktree name (e.g. /worktree feat-login).";
  }
  if (
    trimmed.startsWith("-")
    || trimmed.includes("..")
    || trimmed.endsWith("/")
    || trimmed.endsWith(".lock")
    || !VALID_BRANCH_REGEX.test(trimmed)
  ) {
    return `Invalid worktree name "${trimmed}". Use letters, digits, "-", "_", "." or "/".`;
  }
  return null;
}

/** Sibling directory `<parent>/<repo>-<sanitizedName>` for a new git worktree. */
export function resolveWorktreeTargetPath(repoRoot: string, name: string): string {
  const sanitized = name.trim().replace(/[\\/]+/g, "-");
  return path.join(path.dirname(repoRoot), `${path.basename(repoRoot)}-${sanitized}`);
}

export function parseGitWorktreePorcelain(output: string): GitWorktreeEntry[] {
  const entries: GitWorktreeEntry[] = [];
  let currentPath: string | undefined;
  let currentHead = "";
  let currentBranch: string | undefined;
  let detached = false;

  const flush = () => {
    if (!currentPath) return;
    entries.push({
      path: currentPath,
      head: currentHead.slice(0, 7),
      branch: currentBranch,
      detached,
    });
    currentPath = undefined;
    currentHead = "";
    currentBranch = undefined;
    detached = false;
  };

  for (const raw of output.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith("worktree ")) {
      flush();
      currentPath = line.slice("worktree ".length).trim();
    } else if (line.startsWith("HEAD ")) {
      currentHead = line.slice("HEAD ".length).trim();
    } else if (line.startsWith("branch ")) {
      currentBranch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      detached = true;
    }
  }
  flush();
  return entries;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  return stdout;
}

export async function listGitWorktrees(cwd: string): Promise<GitWorktreeEntry[]> {
  const output = await runGit(cwd, ["worktree", "list", "--porcelain"]);
  return parseGitWorktreePorcelain(output);
}

export async function createGitWorktree(
  cwd: string,
  name: string,
  baseRef?: string,
): Promise<CreateGitWorktreeResult> {
  const validationError = validateWorktreeName(name);
  if (validationError) {
    throw new Error(validationError);
  }
  const branch = name.trim();
  const repoRoot = (await runGit(cwd, ["rev-parse", "--show-toplevel"])).trim();
  const targetDir = resolveWorktreeTargetPath(repoRoot, branch);
  if (fs.existsSync(targetDir)) {
    throw new Error(`Target directory already exists: ${targetDir}`);
  }

  let branchExists = false;
  try {
    await runGit(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    branchExists = true;
  } catch {
    branchExists = false;
  }

  if (branchExists) {
    await runGit(repoRoot, ["worktree", "add", targetDir, branch]);
  } else {
    const args = ["worktree", "add", "-b", branch, targetDir];
    if (baseRef?.trim()) {
      args.push(baseRef.trim());
    }
    await runGit(repoRoot, args);
  }

  return {
    path: targetDir,
    branch,
    createdBranch: !branchExists,
  };
}
