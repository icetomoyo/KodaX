import type { LegacyWorktreeEvidence, LegacyWorktreeResult, RuntimeAdmittedSessionContext } from './internal-types.js';
import type { RuntimeSessionSettings } from './types.js';
import { isPathInsideDirectory } from '@kodax-ai/agent';
import type { KodaXSessionData, KodaXSessionRuntimeInfo, KodaXWorkspaceSandboxRootRegistry } from '@kodax-ai/coding';
import type { SessionManager } from '@kodax-ai/host/headless';
import * as fs from 'node:fs';
import path from 'node:path';

const WORKTREE_GIT_METADATA_MAX_BYTES = 4_096;

const GIT_CONFIG_MAX_BYTES = 65_536;

function readBoundedGitMetadata(
  filePath: string,
  maxBytes = WORKTREE_GIT_METADATA_MAX_BYTES,
): string {
  const descriptor = fs.openSync(filePath, "r");
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new Error(`Git worktree metadata is invalid: ${filePath}`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = fs.readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead > maxBytes) {
      throw new Error(`Git worktree metadata exceeds the byte limit: ${filePath}`);
    }
    const value = buffer.toString("utf8", 0, bytesRead);
    if (value.includes("\0")) {
      throw new Error(`Git worktree metadata contains NUL: ${filePath}`);
    }
    return value.trim();
  } finally {
    fs.closeSync(descriptor);
  }
}

const LEGACY_WORKTREE_RESULT_MAX_BYTES = 16_384;

function legacyWorktreeResult(content: string): LegacyWorktreeResult | undefined {
  if (Buffer.byteLength(content, "utf8") > LEGACY_WORKTREE_RESULT_MAX_BYTES) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(content);
    if (
      typeof parsed !== "object"
      || parsed === null
      || !("path" in parsed)
      || typeof parsed.path !== "string"
      || !path.isAbsolute(parsed.path)
      || !("branch" in parsed)
      || typeof parsed.branch !== "string"
      || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,62}[a-zA-Z0-9]$|^[a-zA-Z0-9]$/.test(
        parsed.branch,
      )
      || /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(parsed.branch)
    ) return undefined;
    const resolved = path.normalize(path.resolve(parsed.path));
    const expectedTail = path.normalize(`.kodax-worktree-${parsed.branch}`);
    const comparable = (value: string): string => (
      process.platform === "win32" ? value.toLowerCase() : value
    );
    if (!comparable(resolved).endsWith(comparable(`${path.sep}${expectedTail}`))) {
      return undefined;
    }
    return { root: parsed.path };
  } catch {
    return undefined;
  }
}

function legacyWorktreePathIdentities(requestedRoot: string): string[] {
  const candidates = [path.resolve(requestedRoot)];
  try {
    candidates.push(fs.realpathSync.native(requestedRoot));
  } catch {
    // A removed worktree normally no longer has a canonical filesystem path.
  }
  return candidates;
}

function deleteMatchingLegacyRoots(
  roots: Set<string>,
  identities: readonly string[],
): void {
  for (const root of roots) {
    if (identities.some((candidate) => sameHostPath(candidate, root))) roots.delete(root);
  }
}

function legacyMessageWorktreeEvidence(session: KodaXSessionData): LegacyWorktreeEvidence {
  const calls = new Map<string, {
    readonly input: Record<string, unknown>;
    readonly name: string;
  }>();
  const createdRoots = new Set<string>();
  const removedRoots = new Set<string>();
  let witnessedCreate = false;
  for (const message of session.messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (message.role === "assistant" && block.type === "tool_use") {
        calls.set(block.id, { input: block.input, name: block.name });
        continue;
      }
      if (
        message.role !== "user"
        || block.type !== "tool_result"
        || block.is_error === true
      ) continue;
      const call = calls.get(block.tool_use_id);
      if (call?.name === "worktree_create" && typeof block.content === "string") {
        const result = legacyWorktreeResult(block.content);
        if (result !== undefined) {
          witnessedCreate = true;
          deleteMatchingLegacyRoots(
            removedRoots,
            legacyWorktreePathIdentities(result.root),
          );
          createdRoots.add(result.root);
        }
      } else if (
        call?.name === "worktree_remove"
        && call.input.action === "remove"
        && typeof call.input.worktree_path === "string"
        && path.isAbsolute(call.input.worktree_path)
      ) {
        const identities = legacyWorktreePathIdentities(call.input.worktree_path);
        deleteMatchingLegacyRoots(createdRoots, identities);
        for (const root of identities) {
          removedRoots.add(root);
        }
      }
    }
  }
  return {
    createdRoots: [...createdRoots],
    removedRoots: [...removedRoots],
    witnessedCreate,
  };
}

function legacyUiWorktreeEvidence(session: KodaXSessionData): LegacyWorktreeEvidence {
  const createdRoots = new Set<string>();
  const removedRoots = new Set<string>();
  let witnessedCreate = false;
  for (const item of session.uiHistory ?? []) {
    if (item.type !== "tool_group") continue;
    for (const tool of item.tools) {
      if (tool.status !== "success") continue;
      if (
        tool.name !== "worktree_create"
        || tool.output === undefined
      ) {
        if (
          tool.name === "worktree_remove"
          && tool.input?.action === "remove"
          && typeof tool.input.worktree_path === "string"
          && path.isAbsolute(tool.input.worktree_path)
        ) {
          const identities = legacyWorktreePathIdentities(tool.input.worktree_path);
          deleteMatchingLegacyRoots(createdRoots, identities);
          for (const root of identities) {
            removedRoots.add(root);
          }
        }
        continue;
      }
      const result = legacyWorktreeResult(tool.output);
      if (result !== undefined) {
        witnessedCreate = true;
        deleteMatchingLegacyRoots(
          removedRoots,
          legacyWorktreePathIdentities(result.root),
        );
        createdRoots.add(result.root);
      }
    }
  }
  return {
    createdRoots: [...createdRoots],
    removedRoots: [...removedRoots],
    witnessedCreate,
  };
}

function legacySessionWorktreeEvidence(session: KodaXSessionData): LegacyWorktreeEvidence {
  const messages = legacyMessageWorktreeEvidence(session);
  const ui = legacyUiWorktreeEvidence(session);
  const removedRoots = [...messages.removedRoots, ...ui.removedRoots];
  const createdRoots = [...messages.createdRoots, ...ui.createdRoots].filter(
    (root) => !removedRoots.some((removed) => sameHostPath(root, removed)),
  );
  return {
    createdRoots,
    removedRoots,
    witnessedCreate: messages.witnessedCreate || ui.witnessedCreate,
  };
}

function submoduleGitCommonDirectory(
  gitDirectory: string,
  workspaceRoot: string,
): string | undefined {
  if (!/[/\\]\.git[/\\]modules[/\\]/i.test(gitDirectory)) return undefined;
  const config = readBoundedGitMetadata(
    path.join(gitDirectory, "config"),
    GIT_CONFIG_MAX_BYTES,
  );
  let inCore = false;
  let worktree: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inCore = /^\[\s*core\s*\]$/i.test(trimmed);
      continue;
    }
    if (!inCore) continue;
    const match = /^worktree\s*=\s*(.+?)\s*$/i.exec(trimmed);
    if (match === null) continue;
    const candidate = match[1]!;
    if (
      worktree !== undefined
      || candidate.startsWith('"')
      || candidate.endsWith('"')
    ) return undefined;
    worktree = candidate;
  }
  if (worktree === undefined) return undefined;
  const boundWorktree = fs.realpathSync.native(path.resolve(gitDirectory, worktree));
  return sameHostPath(boundWorktree, workspaceRoot) ? gitDirectory : undefined;
}

function gitCommonDirectoryForWorkspace(
  workspaceRoot: string,
  requireLinkedWorktree: boolean,
): string {
  const root = fs.realpathSync.native(path.resolve(workspaceRoot));
  if (!fs.statSync(root).isDirectory()) {
    throw new Error(`Workspace root is not a directory: ${workspaceRoot}`);
  }
  const gitEntry = path.join(root, ".git");
  const gitEntryStat = fs.lstatSync(gitEntry);
  if (gitEntryStat.isDirectory()) {
    if (requireLinkedWorktree) {
      throw new Error(`Workspace is not a linked worktree: ${workspaceRoot}`);
    }
    return fs.realpathSync.native(gitEntry);
  }
  if (!gitEntryStat.isFile()) {
    throw new Error(`Workspace .git entry is not a file: ${workspaceRoot}`);
  }
  const match = /^gitdir:\s*(.+?)\s*$/i.exec(readBoundedGitMetadata(gitEntry));
  if (match === null) {
    throw new Error(`Workspace .git file is invalid: ${workspaceRoot}`);
  }
  const gitDirectory = fs.realpathSync.native(path.resolve(root, match[1]!));
  if (!fs.statSync(path.join(gitDirectory, "HEAD")).isFile()) {
    throw new Error(`Linked worktree HEAD is unavailable: ${workspaceRoot}`);
  }
  if (!requireLinkedWorktree) {
    const submoduleCommonDirectory = submoduleGitCommonDirectory(gitDirectory, root);
    if (submoduleCommonDirectory !== undefined) return submoduleCommonDirectory;
  }
  const gitEntryBacklink = path.resolve(
    gitDirectory,
    readBoundedGitMetadata(path.join(gitDirectory, "gitdir")),
  );
  if (!sameHostPath(gitEntryBacklink, gitEntry)) {
    throw new Error(`Linked worktree backlink does not match its workspace: ${workspaceRoot}`);
  }
  const commonDirectory = fs.realpathSync.native(path.resolve(
    gitDirectory,
    readBoundedGitMetadata(path.join(gitDirectory, "commondir")),
  ));
  if (!fs.statSync(path.join(commonDirectory, "HEAD")).isFile()) {
    throw new Error(`Common Git HEAD is unavailable: ${workspaceRoot}`);
  }
  if (!isPathInsideDirectory(gitDirectory, path.join(commonDirectory, "worktrees"))) {
    throw new Error(`Workspace is not structurally linked to its common Git directory: ${workspaceRoot}`);
  }
  return commonDirectory;
}

/** Preparation shares the execution directory of legacy pathless Sessions. */
export function resolveSessionPreparationRoot(session: KodaXSessionData, settings: RuntimeSessionSettings): string {
  const root = session.runtimeInfo?.workspaceRoot
    || session.runtimeInfo?.canonicalRepoRoot
    || session.gitRoot || settings.executionCwd || session.runtimeInfo?.executionCwd;
  if (!root) {
    throw Object.assign(new Error('Skill and review preparation require a Session workspace or execution directory.'), {
      code: 'session_not_admitted' as const,
    });
  }
  return path.resolve(root);
}

export function sameHostPath(left: string, right: string): boolean {
  const comparable = (value: string): string => {
    const resolved = path.normalize(path.resolve(value));
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return comparable(left) === comparable(right);
}

function canonicalLinkedWorktreeOfWorkspace(
  candidate: string,
  workspaceRoot: string,
): string | undefined {
  try {
    const canonicalCandidate = fs.realpathSync.native(path.resolve(candidate));
    if (!sameHostPath(
      gitCommonDirectoryForWorkspace(canonicalCandidate, true),
      gitCommonDirectoryForWorkspace(workspaceRoot, false),
    )) return undefined;
    return canonicalCandidate;
  } catch {
    return undefined;
  }
}

function normalizedWorkspaceSandboxRoots(
  roots: readonly string[] | undefined,
  workspaceRoot: string,
): string[] {
  const normalized = new Map<string, string>();
  for (const root of roots ?? []) {
    if (typeof root !== "string" || !path.isAbsolute(root)) continue;
    const canonical = canonicalLinkedWorktreeOfWorkspace(root, workspaceRoot);
    if (canonical === undefined) continue;
    const key = process.platform === "win32" ? canonical.toLowerCase() : canonical;
    normalized.set(key, canonical);
  }
  return [...normalized.values()].sort((left, right) => left.localeCompare(right));
}

export async function migrateLegacyWorkspaceSandboxRoots(input: {
  readonly session: KodaXSessionData;
  readonly sessionId: string;
  readonly sessionManager: SessionManager;
}): Promise<void> {
  if (input.session.runtimeInfo?.sandboxWorktreeRoots !== undefined) return;
  const evidence = legacySessionWorktreeEvidence(input.session);
  if (!evidence.witnessedCreate) return;
  const roots = normalizedWorkspaceSandboxRoots(
    evidence.createdRoots,
    input.session.gitRoot,
  );
  const mutateRuntimeInfo = input.sessionManager.storage.mutateRuntimeInfo;
  if (mutateRuntimeInfo === undefined) {
    throw new Error("Session storage cannot migrate workspace sandbox roots.");
  }
  let persistedRuntimeInfo: KodaXSessionRuntimeInfo | undefined;
  const found = await mutateRuntimeInfo.call(
    input.sessionManager.storage,
    input.sessionId,
    (current) => {
      const runtimeInfo = current?.sandboxWorktreeRoots !== undefined
        ? current
        : { ...(current ?? {}), sandboxWorktreeRoots: roots };
      persistedRuntimeInfo = runtimeInfo;
      return runtimeInfo;
    },
  );
  if (!found || persistedRuntimeInfo === undefined) {
    throw new Error(
      `Session not found while migrating workspace sandbox roots: ${input.sessionId}`,
    );
  }
  input.session.runtimeInfo = persistedRuntimeInfo;
}

export function createWorkspaceSandboxRootRegistry(input: {
  readonly admittedSessionContext: RuntimeAdmittedSessionContext | undefined;
  readonly sessionId: string;
  readonly sessionManager: SessionManager;
  readonly workspaceRoot: string;
}): KodaXWorkspaceSandboxRootRegistry {
  let roots = normalizedWorkspaceSandboxRoots(
    input.admittedSessionContext?.runtimeInfo?.sandboxWorktreeRoots,
    input.workspaceRoot,
  );
  let previousUpdate = Promise.resolve();

  const runtimeInfoWithRoots = (
    current: KodaXSessionRuntimeInfo | undefined,
    next: readonly string[],
  ): KodaXSessionRuntimeInfo => {
    const runtimeInfo: KodaXSessionRuntimeInfo = { ...(current ?? {}) };
    runtimeInfo.sandboxWorktreeRoots = [...next];
    return runtimeInfo;
  };

  const update = async (
    mutation: (current: readonly string[]) => readonly string[],
    revokeLocallyOnFailure = false,
  ): Promise<void> => {
    const waitForPrevious = previousUpdate;
    let releaseUpdate: (() => void) | undefined;
    previousUpdate = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    await waitForPrevious;
    try {
      const next = [...mutation(roots)].sort((left, right) => left.localeCompare(right));
      if (revokeLocallyOnFailure) {
        roots = next;
        if (input.admittedSessionContext !== undefined) {
          input.admittedSessionContext.runtimeInfo = runtimeInfoWithRoots(
            input.admittedSessionContext.runtimeInfo,
            next,
          );
        }
      }
      const mutateRuntimeInfo = input.sessionManager.storage.mutateRuntimeInfo;
      if (mutateRuntimeInfo === undefined) {
        throw new Error("Session storage cannot persist workspace sandbox roots.");
      }
      let persistedRuntimeInfo: KodaXSessionRuntimeInfo | undefined;
      const found = await mutateRuntimeInfo.call(
        input.sessionManager.storage,
        input.sessionId,
        (current) => {
          const runtimeInfo = runtimeInfoWithRoots(current, next);
          persistedRuntimeInfo = runtimeInfo;
          return runtimeInfo;
        },
      );
      if (!found || persistedRuntimeInfo === undefined) {
        throw new Error(`Session not found while updating workspace sandbox roots: ${input.sessionId}`);
      }
      roots = next;
      if (input.admittedSessionContext !== undefined) {
        input.admittedSessionContext.runtimeInfo = persistedRuntimeInfo;
      }
    } finally {
      releaseUpdate?.();
    }
  };

  return {
    list: () => normalizedWorkspaceSandboxRoots(roots, input.workspaceRoot),
    async register(root) {
      const canonical = canonicalLinkedWorktreeOfWorkspace(root, input.workspaceRoot);
      if (canonical === undefined) {
        throw new Error(
          `Workspace sandbox root must be a linked worktree of the Session repository: ${path.resolve(root)}`,
        );
      }
      await update((current) => {
        if (current.some((candidate) => sameHostPath(candidate, canonical))) return current;
        return [...current, canonical];
      });
    },
    async unregister(root) {
      const resolved = canonicalLinkedWorktreeOfWorkspace(root, input.workspaceRoot)
        ?? path.resolve(root);
      await update((current) => current.filter(
        (candidate) => !sameHostPath(candidate, resolved),
      ), true);
    },
  };
}
