import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { windowsSandboxAclExclusions, windowsSandboxAclRoots } from '../windows-sandbox-read-policy.js';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { emitKodaXDiagnostic, getActiveAgentHomes, getAgentConfigHome } from '@kodax-ai/agent';
import { resolveWindowsSandboxV2Executable } from '../windows-sandbox-v2.js';
import { assertTrustedTextNativeStateNotDirectlyReadable, canonicalExistingPath, trustedTextNativeArtifactStateRoots } from '../windows-native-artifacts.js';
import {
  type AsrtShellAgentHomeAccess,
  type AsrtShellSandboxSelection,
  isInside,
  type KodaXSandboxNetworkPolicy,
  type SandboxEndpoint,
  WORKSPACE_SHELL_INTERNAL_AGENT_HOME_DIRECTORIES,
  WORKSPACE_SHELL_LEGACY_AGENT_HOME_DENY_PATHS,
  WORKSPACE_SHELL_LEGACY_HOME_DENY_PATHS,
} from './common.js';
import {
  errorText,
  existingMinimalWindowsAclGuardRoots,
  isFileSystemError,
  requirePreparedWindowsRunner,
  sandboxJavaScriptCommand,
  WINDOWS_LEGACY_ACL_MIGRATION_VERSION,
  WINDOWS_SANDBOX_V2_CUTOVER_MARKER_MAX_BYTES,
  windowsSandboxAclCoordinationDirectory,
} from './windows-artifacts.js';

export function withPreparedWindowsRunner(
  config: SandboxRuntimeConfig,
): SandboxRuntimeConfig {
  if (process.platform !== 'win32') return config;
  const runner = requirePreparedWindowsRunner();
  return {
    ...config,
    windows: {
      ...config.windows,
      srtWin: { path: runner.path },
    },
    filesystem: {
      ...config.filesystem,
      // srt-win is launched by the trusted host, not by the restricted target.
      // Adding its protected cache directory to target policy caused native ACL
      // transactions to mutate an otherwise immutable bootstrap artifact.
      allowRead: config.filesystem.allowRead,
      denyWrite: process.platform === 'win32'
        ? config.filesystem.denyWrite
        : [...new Set([...(config.filesystem.denyWrite ?? []), runner.directory])],
    },
  };
}

export function sandboxConfig(
  stage: string,
  snapshotRoot: string,
  endpoints: readonly SandboxEndpoint[],
  interpreter: string,
): SandboxRuntimeConfig {
  const home = process.platform === 'win32'
    ? process.env.USERPROFILE ?? os.homedir()
    : os.homedir();
  const homeDenies = [home];
  const executableReadScopes = (command: string): string[] => (
    path.isAbsolute(command)
      ? process.platform === 'win32'
        ? [command, path.dirname(command)]
        : [command]
      : []
  );
  return withPreparedWindowsRunner({
    network: {
      allowedDomains: [], deniedDomains: [], strictAllowlist: endpoints.length === 0,
      allowUnixSockets: [], allowAllUnixSockets: false, allowLocalBinding: false,
    },
    filesystem: {
      denyRead: homeDenies,
      allowRead: [
        stage,
        snapshotRoot,
        ...new Set([
          ...executableReadScopes(process.execPath),
          ...executableReadScopes(interpreter),
        ]),
      ],
      allowWrite: [stage],
      denyWrite: homeDenies,
    },
  });
}

function canonicalTempDirectories(): string[] {
  const candidates = [
    os.tmpdir(),
    process.env.TEMP,
    process.env.TMP,
    process.env.TMPDIR,
    ...(process.platform === 'win32' ? [] : ['/tmp', '/var/tmp']),
  ];
  return [...new Set(candidates
    .filter((candidate): candidate is string => (
      typeof candidate === 'string' && path.isAbsolute(candidate)
    ))
    .map((candidate) => path.resolve(candidate)))];
}

function existingWorkspaceDenyWrites(workspaceRoot: string): string[] {
  const candidates = [
    path.join(workspaceRoot, '.kodax', 'runtime'),
    path.join(workspaceRoot, '.git', 'config'),
    path.join(workspaceRoot, '.git', 'hooks'),
  ];
  return candidates.filter((candidate) => {
    try {
      statSync(candidate);
      return true;
    } catch {
      return false;
    }
  });
}

function trustedProjectExecPolicyDenyWrite(
  trustedProjectExecPolicyPath: string | undefined,
): string[] {
  if (trustedProjectExecPolicyPath === undefined) return [];
  if (statSync(trustedProjectExecPolicyPath, { throwIfNoEntry: false }) === undefined) {
    throw new Error(
      `Trusted project Exec Policy snapshot disappeared before sandbox admission: ${trustedProjectExecPolicyPath}`,
    );
  }
  return [trustedProjectExecPolicyPath];
}

function windowsLegacyPersistentAclGuardRoots(): string[] {
  const home = path.resolve(process.env.USERPROFILE ?? os.homedir());
  const agentHome = path.resolve(getAgentConfigHome());
  const legacyHomeRoots = WORKSPACE_SHELL_LEGACY_HOME_DENY_PATHS
    .map((relative) => path.join(home, relative))
    .filter((candidate) => !sameWindowsPath(candidate, agentHome));
  return existingMinimalWindowsAclGuardRoots([
    ...legacyHomeRoots,
    ...WORKSPACE_SHELL_LEGACY_AGENT_HOME_DENY_PATHS.map(
      (relative) => path.join(agentHome, relative),
    ),
    windowsSandboxAclCoordinationDirectory(),
  ]);
}

function removeWindowsLegacyAclGuards(
  candidates: readonly string[],
  sandboxUserSid: string,
  sandboxGroupSid: string | undefined,
): void {
  if (sandboxGroupSid === undefined) {
    throw new Error('Windows sandbox group SID is unavailable for persistent denyRead.');
  }
  const roots = existingMinimalWindowsAclGuardRoots(candidates);
  if (roots.length === 0) return;
  const executable = resolveWindowsSandboxV2Executable({
    sandboxReadSid: sandboxGroupSid,
    untrustedWriteRoots: [],
  }).path;
  const result = spawnSync(
    executable,
    [
      '__persistent-deny-read',
      'remove',
      sandboxUserSid,
      sandboxGroupSid,
    ],
    {
      input: JSON.stringify(roots),
      encoding: 'utf8',
      timeout: 15 * 60_000,
      windowsHide: true,
    },
  );
  if (result.error || result.status !== 0) {
    const detail = (result.error?.message || result.stderr || result.stdout || 'no diagnostics')
      .trim()
      .slice(-4_096);
    throw new Error(`Windows sandbox ACL guard failed: ${detail}`);
  }
  try {
    const output: unknown = JSON.parse(result.stdout.trim());
    if (!Array.isArray(output) || output.length !== 0) {
      throw new Error('legacy ACL removal returned a non-empty result');
    }
  } catch (error: unknown) {
    throw new Error(`Windows sandbox ACL guard returned invalid output: ${errorText(error)}`);
  }
}

function windowsLegacyAclReconciliationMarkerFile(): string {
  return path.join(
    path.resolve(process.env.ProgramData ?? path.join(os.homedir(), 'AppData', 'Local')),
    'KodaX',
    'sandbox-runtime',
    'read-policy-v2.json',
  );
}

export function windowsLegacyAclMigrationIsCurrent(sandboxGroupSid: string): boolean {
  const file = windowsLegacyAclReconciliationMarkerFile();
  let metadata: ReturnType<typeof lstatSync>;
  try {
    metadata = lstatSync(file);
  } catch (error: unknown) {
    if (isFileSystemError(error, 'ENOENT')) return false;
    throw error;
  }
  if (
    !metadata.isFile()
    || metadata.isSymbolicLink()
    || metadata.nlink !== 1
    || metadata.size > WINDOWS_SANDBOX_V2_CUTOVER_MARKER_MAX_BYTES
  ) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const marker = parsed as Readonly<Record<string, unknown>>;
  return Object.keys(marker).sort().join(',') === 'sandboxGroupSid,setupVersion,version'
    && marker.version === 2
    && marker.setupVersion === WINDOWS_LEGACY_ACL_MIGRATION_VERSION
    && marker.sandboxGroupSid === sandboxGroupSid;
}

export function migrateWindowsLegacyAclGuardsForSetup(
  sandboxUserSid: string,
  sandboxGroupSid: string,
): void {
  // Machine-wide ACL migration belongs to the versioned setup cutover. Ordinary
  // command admission must remain read-only with respect to shared ACL state so
  // independent Runtime processes can prepare and execute concurrently.
  const legacyRoots = windowsLegacyPersistentAclGuardRoots();
  removeWindowsLegacyAclGuards(legacyRoots, sandboxUserSid, sandboxGroupSid);
  writeFileSync(
    windowsLegacyAclReconciliationMarkerFile(),
    JSON.stringify({
      version: 2,
      setupVersion: WINDOWS_LEGACY_ACL_MIGRATION_VERSION,
      sandboxGroupSid,
    }),
    { encoding: 'utf8', mode: 0o600 },
  );
}

function windowsSandboxProfileReadRoots(home: string): string[] {
  return windowsSandboxAclRoots([home], home, windowsSandboxAclExclusions(home));
}

export function windowsSandboxSetupReadRoots(): string[] {
  const home = path.resolve(process.env.USERPROFILE ?? os.homedir());
  return existingMinimalWindowsAclGuardRoots(windowsSandboxAclRoots([
    ...windowsSandboxProfileReadRoots(home),
    ...windowsNativeRuntimeReadScopes(workspaceShellRuntimeReadScopes(process.env)),
  ], home, windowsSandboxAclExclusions(home)));
}

function workspaceShellWriteRoots(
  candidateRoots: readonly string[],
  _agentHome: string,
): string[] {
  const roots: string[] = [];
  for (const candidateRoot of candidateRoots) {
    try {
      roots.push(realpathSync.native(candidateRoot));
    } catch {
      continue;
    }
  }
  return process.platform === 'win32'
    ? existingMinimalWindowsAclGuardRoots(roots)
    : [...new Set(roots)];
}

function workspaceShellTempRoot(workspaceRoot: string, policyKey: string): string {
  const identity = process.platform === 'win32'
    ? policyKey
    : path.resolve(workspaceRoot);
  return path.join(
    process.platform === 'win32' ? canonicalExistingPath(os.tmpdir()) : os.tmpdir(),
    'kodax-sandbox',
    createHash('sha256').update(identity).digest('hex').slice(0, 16),
  );
}

export function createWorkspaceShellTempDirectory(
  workspaceRoot: string,
  policyKey: string,
): string {
  return path.join(
    workspaceShellTempRoot(workspaceRoot, policyKey),
    `${process.pid}-${randomUUID()}`,
  );
}

export async function removeWorkspaceShellTempDirectory(tempDirectory: string): Promise<void> {
  await rm(tempDirectory, {
    recursive: true,
    force: true,
    maxRetries: process.platform === 'win32' ? 2 : 0,
    retryDelay: 50,
  });
}

let lastReportedDegradedReadRoots = '';

// Concurrent sessions share one daemon log; record each degraded-root set once.
export function reportWindowsDegradedReadRoots(roots: readonly string[]): void {
  const key = roots.join('\0');
  if (key === lastReportedDegradedReadRoots) return;
  lastReportedDegradedReadRoots = key;
  emitKodaXDiagnostic({
    source: 'sandbox:windows-v2',
    level: roots.length === 0 ? 'info' : 'warn',
    message: roots.length === 0
      ? 'Windows sandbox setup read roots are complete again.'
      : 'Windows sandbox setup read roots lost their ACLs; commands cannot read them until "kodax sandbox setup" runs.',
    detail: { degradedReadRoots: roots },
  });
}

export function windowsSandboxPreinstalledReadRoots(
  allowRead: readonly string[],
  setupRoots: readonly string[],
): string[] {
  return allowRead.filter((candidate) => (
    setupRoots.some((root) => sameWindowsPath(root, candidate))
  ));
}

function workspaceShellTempWriteRoots(shellTempDirectory?: string): string[] {
  return process.platform === 'win32'
    ? shellTempDirectory === undefined ? [] : [shellTempDirectory]
    : canonicalTempDirectories();
}

function windowsAgentHomeAccessRoot(
  candidate: string,
  agentHome: string,
  write: boolean,
): string | undefined {
  try {
    const canonicalHome = realpathSync.native(agentHome);
    const lexicalHome = path.resolve(agentHome);
    let current = path.resolve(candidate);
    if (!isInside(lexicalHome, current) || current === lexicalHome) return undefined;
    while (current !== lexicalHome) {
      try {
        const canonicalCandidate = realpathSync.native(current);
        if (
          canonicalCandidate === canonicalHome
          || !isInside(canonicalHome, canonicalCandidate)
        ) return undefined;
        const topLevel = path.relative(canonicalHome, canonicalCandidate)
          .split(path.sep)[0]?.toLowerCase();
        if (/^\.?auth\.json(?:[.-].*)?$/.test(topLevel ?? '')) return undefined;
        if (topLevel === 'sandbox-runtime') return undefined;
        if (
          write
          && WORKSPACE_SHELL_INTERNAL_AGENT_HOME_DIRECTORIES.some(
            (directory) => directory === topLevel,
          )
        ) return undefined;
        return canonicalCandidate;
      } catch (error: unknown) {
        if (!write) return undefined;
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        try {
          lstatSync(current);
          return undefined;
        } catch (lstatError: unknown) {
          if ((lstatError as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
        }
        const parent = path.dirname(current);
        if (parent === current) return undefined;
        current = parent;
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function windowsAgentHomeAccessRoots(
  agentHome: string,
  access: AsrtShellAgentHomeAccess | undefined,
): AsrtShellAgentHomeAccess {
  if (!access) return { read: [], write: [] };
  const roots = (
    candidates: readonly string[],
    write: boolean,
  ): string[] => [...new Set(candidates.flatMap((candidate) => {
    const root = windowsAgentHomeAccessRoot(candidate, agentHome, write);
    return root ? [root] : [];
  }))];
  return {
    read: roots(access.read, false),
    write: roots(access.write, true),
    ...(access.ephemeral === true ? { ephemeral: true } : {}),
  };
}

export function workspaceShellExecutable(executable?: string): string {
  return executable ?? (process.platform === 'win32'
    ? process.env.COMSPEC ?? path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'cmd.exe',
    )
    : '/bin/sh');
}

function shellEnvironmentValue(
  environment: Readonly<NodeJS.ProcessEnv>,
  name: string,
): string | undefined {
  return Object.entries(environment).find(([candidate, value]) => (
    candidate.toUpperCase() === name && value !== undefined
  ))?.[1];
}

function workspaceShellUserDataBoundaries(home: string): string[] {
  const localAppData = process.env.LOCALAPPDATA;
  const candidates = [
    localAppData === undefined ? undefined : path.join(localAppData, 'Programs'),
    localAppData,
    process.env.APPDATA,
    path.join(home, 'AppData', 'Local', 'Programs'),
    path.join(home, 'AppData', 'Local'),
    path.join(home, 'AppData', 'Roaming'),
    home,
  ];
  return [...new Set(candidates.flatMap((candidate) => (
    candidate === undefined ? [] : [path.resolve(candidate)]
  )))]
    .filter((candidate) => isInside(home, candidate))
    .sort((left, right) => right.length - left.length);
}

function workspaceShellLinkedTargetAncestors(
  lexical: string,
  canonical: string,
  boundaries: readonly string[],
): string[] {
  if (process.platform !== 'win32' || lexical.toLowerCase() === canonical.toLowerCase()) {
    return [];
  }
  try {
    if (!lstatSync(lexical).isSymbolicLink()) return [];
  } catch {
    return [];
  }
  const boundary = boundaries.find((current) => (
    current.toLowerCase() !== canonical.toLowerCase() && isInside(current, canonical)
  ));
  if (boundary === undefined) return [];
  const [applicationDirectory] = path.relative(boundary, canonical).split(path.sep);
  if (!applicationDirectory) return [];
  const applicationRoot = path.join(boundary, applicationDirectory);
  const ancestors: string[] = [];
  for (
    let current = path.dirname(canonical);
    current.toLowerCase() !== applicationRoot.toLowerCase()
      && isInside(applicationRoot, current);
    current = path.dirname(current)
  ) {
    ancestors.push(current);
  }
  return ancestors;
}

export function workspaceShellRuntimeReadScopes(
  environment: Readonly<NodeJS.ProcessEnv>,
  executable?: string,
): string[] {
  const home = path.resolve(
    process.platform === 'win32' ? process.env.USERPROFILE ?? os.homedir() : os.homedir(),
  );
  const boundaries = workspaceShellUserDataBoundaries(home);
  const scopes = new Map<string, string>();
  const safe = (candidate: string): string | undefined => {
    const resolved = path.resolve(candidate);
    if (
      resolved === path.parse(resolved).root
      || resolved.toLowerCase() === home.toLowerCase()
    ) return undefined;
    return resolved;
  };
  const remember = (candidate: string, requireUserHome: boolean): void => {
    const lexical = safe(candidate);
    if (lexical === undefined) return;
    let canonical: string;
    try {
      canonical = realpathSync(lexical);
    } catch {
      return;
    }
    if (safe(canonical) === undefined) return;
    const directories = requireUserHome
      ? [lexical, canonical].filter((current) => isInside(home, current))
      : [lexical, canonical];
    for (const directory of directories) {
      scopes.set(process.platform === 'win32' ? directory.toLowerCase() : directory, directory);
    }
    if (requireUserHome && directories.includes(canonical)) {
      for (const ancestor of workspaceShellLinkedTargetAncestors(
        lexical,
        canonical,
        boundaries,
      )) {
        const trusted = safe(ancestor);
        if (trusted !== undefined && isInside(home, trusted)) {
          scopes.set(trusted.toLowerCase(), trusted);
        }
      }
    }
  };
  for (const entry of (shellEnvironmentValue(environment, 'PATH') ?? '').split(path.delimiter)) {
    const unquoted = entry.trim().replace(/^"(.*)"$/, '$1');
    if (unquoted && path.isAbsolute(unquoted)) remember(unquoted, true);
  }
  const resolvedExecutable = workspaceShellExecutable(executable);
  if (path.isAbsolute(resolvedExecutable)) remember(path.dirname(resolvedExecutable), true);
  const bootstrap = sandboxJavaScriptCommand();
  if (path.isAbsolute(bootstrap)) {
    const trusted = safe(bootstrap);
    if (trusted !== undefined) {
      scopes.set(process.platform === 'win32' ? trusted.toLowerCase() : trusted, trusted);
    }
    remember(path.dirname(bootstrap), false);
  }
  return [...scopes.values()].sort((left, right) => (
    left.toLowerCase().localeCompare(right.toLowerCase())
  ));
}

export function windowsNativeRuntimeReadScopes(scopes: readonly string[]): string[] {
  const canonical = new Map<string, string>();
  for (const scope of scopes) {
    try {
      const resolved = realpathSync.native(scope);
      canonical.set(resolved.toLowerCase(), resolved);
    } catch {
      // A concurrent removal must not fall back to a lexical grant that the
      // native runner would correctly reject for containing a reparse point.
    }
  }
  return [...canonical.values()].sort((left, right) => (
    left.toLowerCase().localeCompare(right.toLowerCase())
  ));
}

function sameWindowsPath(left: string, right: string): boolean {
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function readBoundedUtf8File(filePath: string, maxBytes: number): string | undefined {
  const descriptor = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(
        descriptor,
        buffer,
        bytesRead,
        buffer.length - bytesRead,
        bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    return bytesRead > maxBytes ? undefined : buffer.toString('utf8', 0, bytesRead);
  } finally {
    closeSync(descriptor);
  }
}

function linkedWorktreeMainGitDirectory(gitdir: string, gitLink: string): string | undefined {
  const match = /^(.*)[/\\]worktrees[/\\][^/\\]+$/.exec(gitdir);
  if (match === null) return undefined;
  const commonDirectoryLink = readBoundedUtf8File(path.join(gitdir, 'commondir'), 4_096);
  const worktreeBacklink = readBoundedUtf8File(path.join(gitdir, 'gitdir'), 4_096);
  if (commonDirectoryLink === undefined || worktreeBacklink === undefined) return undefined;
  const mainGit = realpathSync(match[1]!);
  const commonDirectory = realpathSync(path.resolve(
    gitdir,
    commonDirectoryLink.trim(),
  ));
  const backlink = realpathSync(path.resolve(
    gitdir,
    worktreeBacklink.trim(),
  ));
  return sameWindowsPath(commonDirectory, mainGit) && sameWindowsPath(backlink, gitLink)
    ? mainGit
    : undefined;
}

function submoduleGitWorktree(gitdir: string): string | undefined {
  const config = readBoundedUtf8File(path.join(gitdir, 'config'), 65_536);
  if (config === undefined) return undefined;
  let inCore = false;
  let worktree: string | undefined;
  for (const line of config.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[')) {
      inCore = /^\[\s*core\s*\]$/i.test(trimmed);
      continue;
    }
    if (!inCore) continue;
    const match = /^worktree\s*=\s*(.+?)\s*$/i.exec(trimmed);
    if (match === null) continue;
    if (worktree !== undefined) return undefined;
    const candidate = match[1]!;
    if (candidate.includes('\0') || candidate.startsWith('"') || candidate.endsWith('"')) {
      return undefined;
    }
    worktree = candidate;
  }
  return worktree === undefined
    ? undefined
    : realpathSync(path.resolve(gitdir, worktree));
}

function isStructurallyBoundSubmoduleGitDirectory(gitdir: string, workspaceRoot: string): boolean {
  if (!/[/\\]\.git[/\\]modules[/\\]/i.test(gitdir)) return false;
  const linkedWorktree = submoduleGitWorktree(gitdir);
  return linkedWorktree !== undefined && sameWindowsPath(linkedWorktree, workspaceRoot);
}

/** Grant only gitfile targets whose external metadata proves its workspace relationship. */
function windowsLinkedWorktreeGitAccess(
  workspaceRoot: string,
): { readonly mainGitDirectory?: string; readonly gitfile?: string } {
  if (process.platform !== 'win32') return {};
  const gitLink = path.join(workspaceRoot, '.git');
  try {
    if (!lstatSync(gitLink).isFile()) return {};
    const content = readBoundedUtf8File(gitLink, 4_096);
    if (content === undefined) return {};
    const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);
    if (match === null) return {};
    const gitdir = realpathSync(path.resolve(workspaceRoot, match[1]!));
    const linkedMainGit = linkedWorktreeMainGitDirectory(gitdir, gitLink);
    const submodule = isStructurallyBoundSubmoduleGitDirectory(gitdir, workspaceRoot);
    if (linkedMainGit === undefined && !submodule) return {};
    const mainGitDirectory = linkedMainGit ?? gitdir;
    if (!statSync(mainGitDirectory).isDirectory()) return {};
    if (!statSync(path.join(mainGitDirectory, 'HEAD')).isFile()) return {};
    return { mainGitDirectory, gitfile: gitLink };
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return {};
    throw error;
  }
}

function workspaceShellSandboxConfig(
  workspaceRoot: string,
  shellTempDirectory: string | undefined,
  agentHomeAccess?: AsrtShellAgentHomeAccess,
  filesystemAccess?: AsrtShellSandboxSelection['filesystemAccess'],
  runtimeReadScopes: readonly string[] = workspaceShellRuntimeReadScopes(
    process.env,
    workspaceShellExecutable(),
  ),
  trustedProjectExecPolicyPath?: string,
  readOnlyRoots: readonly string[] = [],
): SandboxRuntimeConfig {
  const agentHome = process.platform === 'win32'
    ? canonicalExistingPath(getAgentConfigHome()) : path.resolve(getAgentConfigHome());
  const controlDirectory = path.join(agentHome, 'sandbox-runtime');
  const home = path.resolve(
    process.platform === 'win32' ? process.env.USERPROFILE ?? os.homedir() : os.homedir(),
  );
  const credentialFile = path.join(agentHome, 'auth.json');
  const credentialRoots = [credentialFile, `${credentialFile}.staging`];
  // Windows plaintext files remove inherited sandbox grants before their first byte is written,
  // and MCP OAuth directories carry an owner-only DACL.
  // POSIX sandboxes run as the same user, so explicit namespace masks are also required.
  const denyRead: string[] = process.platform === 'win32' ? [] : [
    ...credentialRoots, path.join(agentHome, 'mcp-tokens'), path.join(agentHome, 'mcp-clients'),
  ];
  const scopedAgentHomeAccess = process.platform === 'win32'
    ? windowsAgentHomeAccessRoots(agentHome, agentHomeAccess)
    : { read: [], write: [] };
  const writeRoots = workspaceShellWriteRoots(
    [
      workspaceRoot,
      ...workspaceShellTempWriteRoots(shellTempDirectory),
      ...scopedAgentHomeAccess.write,
      ...(filesystemAccess?.write ?? []),
    ],
    agentHome,
  );
  const legacyProjects = path.join(agentHome, 'projects');
  // Legacy memories and project note stores: shell commands may read them; only
  // the memory tool and reflection write them.
  const projectMemoryRoots = existsSync(legacyProjects)
    && writeRoots.some(root => isInside(root, legacyProjects) || isInside(legacyProjects, root))
    ? readdirSync(legacyProjects, { withFileTypes: true }).flatMap(entry => (
      (entry.isDirectory() || entry.isSymbolicLink())
        ? ['memory', 'notes'].flatMap((store) => {
          const directory = path.join(legacyProjects, entry.name, store);
          return existsSync(directory) ? [directory] : [];
        })
        : []
    )) : [];
  // Inline Runtimes may load from their own agent home; its internal state needs the same mask.
  const runtimeAgentHomes = getActiveAgentHomes().slice(1).map((home) => (
    process.platform === 'win32' ? canonicalExistingPath(home) : home
  ));
  const protectedAgentHomeWriteRoots = [
    controlDirectory,
    // On Windows the credential files' own DACL keeps the sandbox out. A deny-write
    // root also gets the sandbox group's grant, and that grant would let it read them.
    ...(process.platform === 'win32' ? [] : credentialRoots),
    ...projectMemoryRoots,
    ...[agentHome, ...runtimeAgentHomes].flatMap((home) => (
      WORKSPACE_SHELL_INTERNAL_AGENT_HOME_DIRECTORIES.map((directory) => path.join(home, directory))
    )),
  ];
  if (process.platform === 'win32') {
    for (const protectedRoot of protectedAgentHomeWriteRoots) {
      if (!existsSync(protectedRoot) && writeRoots.some((granted) => isInside(granted, protectedRoot))) {
        mkdirSync(protectedRoot, { recursive: true });
      }
    }
  }
  const linkedGit = windowsLinkedWorktreeGitAccess(workspaceRoot);
  const normalizedReadOnlyRoots = process.platform === 'win32'
    ? [...new Set(
        readOnlyRoots
          .filter((root) => statSync(root, { throwIfNoEntry: false }) !== undefined)
          .map(canonicalExistingPath),
      )]
    : [...new Set(
        readOnlyRoots.flatMap((root) => [path.resolve(root), canonicalExistingPath(root)]),
      )];
  const allowReadCandidates = [
      ...(process.platform === 'win32'
        ? [...windowsSandboxProfileReadRoots(home), agentHome, ...normalizedReadOnlyRoots]
        : []),
      ...runtimeReadScopes,
      ...scopedAgentHomeAccess.read,
      ...(filesystemAccess?.read ?? []),
      ...(linkedGit.mainGitDirectory !== undefined
        ? [linkedGit.mainGitDirectory]
        : []),
  ];
  const allowRead = process.platform === 'win32'
    ? existingMinimalWindowsAclGuardRoots(windowsSandboxAclRoots(
      allowReadCandidates, home, windowsSandboxAclExclusions(home),
    ))
    : [...new Set(allowReadCandidates)];
  if (process.platform !== 'win32') {
    assertTrustedTextNativeStateNotDirectlyReadable(allowRead);
  }
  return {
    network: {
      allowedDomains: [],
      deniedDomains: [],
      strictAllowlist: false,
      allowUnixSockets: [],
      allowAllUnixSockets: false,
      allowLocalBinding: false,
    },
    filesystem: {
      denyRead,
      allowRead,
      allowWrite: process.platform === 'win32'
        ? windowsSandboxAclRoots(writeRoots, home, windowsSandboxAclExclusions(home)) : writeRoots,
      denyWrite: [...new Set([
        ...protectedAgentHomeWriteRoots,
        ...trustedTextNativeArtifactStateRoots(),
        ...trustedProjectExecPolicyDenyWrite(trustedProjectExecPolicyPath),
        ...existingWorkspaceDenyWrites(workspaceRoot),
        ...(linkedGit.gitfile !== undefined ? [linkedGit.gitfile] : []),
        ...normalizedReadOnlyRoots,
      ])],
    },
  };
}

function boundedWindowsWorkspaceDenies(
  config: SandboxRuntimeConfig,
): SandboxRuntimeConfig {
  const writeRoots = config.filesystem.allowWrite.map(canonicalExistingPath);
  return {
    ...config,
    filesystem: {
      ...config.filesystem,
      allowWrite: writeRoots,
      // Existing sensitive roots are guarded once for the dedicated sandbox
      // SID. No glob expansion or child enumeration occurs; explicit denies
      // remain authoritative over any overlapping grant.
      denyRead: config.filesystem.denyRead,
      denyWrite: [...new Set(config.filesystem.denyWrite.map(canonicalExistingPath))].filter((denied) => (
        writeRoots.some((granted) => isInside(granted, denied) || isInside(denied, granted))
      )),
    },
  };
}

export function workspaceShellCommandSandboxConfig(
  workspaceRoot: string,
  shellTempDirectory: string | undefined,
  agentHomeAccess?: AsrtShellAgentHomeAccess,
  filesystemAccess?: AsrtShellSandboxSelection['filesystemAccess'],
  runtimeReadScopes?: readonly string[],
  trustedProjectExecPolicyPath?: string,
  readOnlyRoots?: readonly string[],
): SandboxRuntimeConfig {
  const config = workspaceShellSandboxConfig(
    workspaceRoot,
    shellTempDirectory,
    agentHomeAccess,
    filesystemAccess,
    runtimeReadScopes,
    trustedProjectExecPolicyPath,
    readOnlyRoots,
  );
  return process.platform === 'win32'
    ? boundedWindowsWorkspaceDenies(config)
    : config;
}

export function workspaceShellFilesystemAccessIsRepresentable(
  filesystemAccess: AsrtShellSandboxSelection['filesystemAccess'],
): boolean {
  if (process.platform !== 'win32') return true;
  return (filesystemAccess?.write ?? []).every((candidate) => {
    try {
      realpathSync.native(candidate);
      return true;
    } catch {
      return false;
    }
  });
}

export function normalizedSandboxPaths(
  values: readonly string[] | undefined,
  cwd: string,
): string[] {
  return [...new Set((values ?? []).map((value) => (
    path.resolve(cwd, value)
  )))];
}

export function sdkSandboxEndpoints(network: KodaXSandboxNetworkPolicy): SandboxEndpoint[] {
  if (network.mode !== 'allowlist') return [];
  return network.origins.map((origin) => {
    const url = new URL(origin);
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:')
      || url.username
      || url.password
      || url.pathname !== '/'
      || url.search
      || url.hash
    ) {
      throw new Error(`Sandbox network origin must be an HTTP(S) origin: ${origin}`);
    }
    return {
      host: url.hostname.toLowerCase(),
      port: url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80,
    };
  });
}
