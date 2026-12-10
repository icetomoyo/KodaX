import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hostAssetDirectory } from './installation-layout.js';
import { fileURLToPath } from 'node:url';

import { getAgentConfigHome } from '@kodax-ai/agent';

declare const KODAX_WINDOWS_NATIVE_MANIFEST_JSON: string | undefined;
declare const KODAX_NATIVE_MANIFEST_JSON: string | undefined;
declare const KODAX_NATIVE_MANIFESTS_JSON: string | undefined;

const NATIVE_SCRIPT_HASHES = {
  asrtBroker: 'b0ef25b6284fc6a7fcc57a6fea215e48e2554b6ba8e07c058f7d544224fe4d18',
} as const;
const nativeScripts = new Map<keyof typeof NATIVE_SCRIPT_HASHES, string>();
function nativeScript(key: keyof typeof NATIVE_SCRIPT_HASHES): string {
  const cached = nativeScripts.get(key);
  if (cached !== undefined) return cached;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = process.env.KODAX_BUNDLED === 'true'
    ? [path.join(path.dirname(process.execPath), 'windows-native-scripts.json')]
    : [path.join(here, 'windows-native-scripts.json'), path.join(here, '..', 'windows-native-scripts.json')];
  const scripts = JSON.parse(fs.readFileSync(candidates.find(candidate => fs.existsSync(candidate)) ?? candidates[0]!, 'utf8')) as Record<string, unknown>;
  const text = scripts[key];
  if (typeof text !== 'string' || createHash('sha256').update(text, 'utf8').digest('hex') !== NATIVE_SCRIPT_HASHES[key]) {
    throw new Error('Packaged runtime program is missing or does not match the audited program.');
  }
  nativeScripts.set(key, text); return text;
}

/** Internal Root program data; the historical asset filename is retained. */
export const loadAuditedRuntimeProgram = nativeScript;

export interface WindowsNativeArtifactManifest {
  readonly version: 1;
  readonly platform: 'win32';
  readonly arch: string;
  readonly textTransaction: WindowsNativeArtifactEntry;
  readonly shellSandbox: WindowsNativeArtifactEntry;
  readonly asrtRunner: WindowsAsrtRunnerArtifactEntry;
}

export interface WindowsNativeArtifactEntry {
  readonly file: string;
  readonly protocol: number;
  readonly sha256: string;
}

export interface WindowsAsrtRunnerArtifactEntry {
  readonly file: 'srt-win.exe';
  readonly version: string;
  readonly sha256: string;
}

export type WindowsNativeArtifactKind = 'textTransaction' | 'shellSandbox';
type WindowsProtectedArtifactKind = WindowsNativeArtifactKind | 'asrtRunner';

export interface ResolvedWindowsNativeArtifact {
  readonly path: string;
  readonly entry: WindowsNativeArtifactEntry;
  readonly manifest: WindowsNativeArtifactManifest;
  readonly developmentTrustRoots: readonly string[];
}

export interface ResolveWindowsNativeArtifactOptions {
  /** Resolve the protected copy this sandbox SID may run; omit it for Host-side use. */
  readonly sandboxReadSid?: string;
  readonly untrustedWriteRoots?: readonly string[];
  /** Text transactions check their target separately from mutable development sources. */
  readonly developmentWriteRoots?: readonly string[];
  /** Create a missing protected copy (sandbox use only). */
  readonly provision?: boolean;
}

export interface ResolvedWindowsAsrtRunnerArtifact {
  readonly path: string;
  readonly sha256: string;
  readonly developmentTrustRoots: readonly string[];
}

interface PortableTextArtifactManifest {
  readonly version: 1;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly textTransaction: WindowsNativeArtifactEntry;
}

const MAX_NATIVE_ARTIFACT_BYTES = 64 * 1024 * 1024;
const WINDOWS_NATIVE_CACHE_VERSION = 'v2';

function embeddedNativeManifestText(): string | undefined {
  if (
    typeof KODAX_NATIVE_MANIFESTS_JSON === 'string'
    && KODAX_NATIVE_MANIFESTS_JSON !== ''
  ) {
    const parsed: unknown = JSON.parse(KODAX_NATIVE_MANIFESTS_JSON);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('embedded native manifest map is invalid');
    }
    const value = (parsed as Readonly<Record<string, unknown>>)[
      `${process.platform}-${process.arch}`
    ];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`embedded native manifest is missing for ${process.platform}-${process.arch}`);
    }
    return value;
  }
  if (process.platform === 'win32') {
    return typeof KODAX_WINDOWS_NATIVE_MANIFEST_JSON === 'string'
      && KODAX_WINDOWS_NATIVE_MANIFEST_JSON !== ''
      ? KODAX_WINDOWS_NATIVE_MANIFEST_JSON
      : undefined;
  }
  return typeof KODAX_NATIVE_MANIFEST_JSON === 'string'
    && KODAX_NATIVE_MANIFEST_JSON !== ''
    ? KODAX_NATIVE_MANIFEST_JSON
    : undefined;
}

function physicalElectronArtifactPath(candidate: string): string {
  const resolved = path.resolve(candidate);
  const parsed = path.parse(resolved);
  const components = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean);
  const archiveIndex = components.findIndex(
    (component) => component.toLowerCase() === 'app.asar',
  );
  if (archiveIndex < 0) return resolved;
  const unpackedComponents = [...components];
  unpackedComponents[archiveIndex] = `${components[archiveIndex]!}.unpacked`;
  const unpacked = path.join(parsed.root, ...unpackedComponents);
  return fs.existsSync(unpacked) ? unpacked : resolved;
}

function artifactDirectories(
  moduleUrl: string,
  usePhysicalElectronArtifacts = false,
): readonly string[] {
  const moduleDirectory = hostAssetDirectory(moduleUrl);
  const nativeDirectory = `win32-${process.arch}`;
  return [...new Set([
    path.join(moduleDirectory, 'native', nativeDirectory),
    path.join(moduleDirectory, '..', 'native', nativeDirectory),
    path.join(moduleDirectory, '..', 'dist', 'native', nativeDirectory),
    path.join(path.dirname(process.execPath), 'vendor', 'kodax-native', nativeDirectory),
  ].map((candidate) => {
    const resolved = path.resolve(candidate);
    return usePhysicalElectronArtifacts ? physicalElectronArtifactPath(resolved) : resolved;
  }))];
}

function manifestObject(text: string): Partial<WindowsNativeArtifactManifest> {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('manifest root is not an object');
  }
  return parsed as Partial<WindowsNativeArtifactManifest>;
}

function assertManifestHeader(manifest: Partial<WindowsNativeArtifactManifest>): void {
  if (
    manifest.version !== 1
    || manifest.platform !== 'win32'
    || manifest.arch !== process.arch
  ) {
    throw new Error('manifest platform, architecture, or version is incompatible');
  }
}

function assertManifestEntry(
  manifest: Partial<WindowsNativeArtifactManifest>,
  kind: WindowsNativeArtifactKind,
): WindowsNativeArtifactEntry {
  const entry = manifest[kind];
  if (
    typeof entry?.file !== 'string'
    || path.basename(entry.file) !== entry.file
    || !Number.isSafeInteger(entry.protocol)
    || !/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')
  ) {
    throw new Error(`manifest ${kind} entry is invalid`);
  }
  return entry;
}

function assertManifestAsrtRunner(
  manifest: Partial<WindowsNativeArtifactManifest>,
): WindowsAsrtRunnerArtifactEntry {
  const entry = manifest.asrtRunner;
  if (
    entry?.file !== 'srt-win.exe'
    || typeof entry.version !== 'string'
    || entry.version === ''
    || !/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')
  ) {
    throw new Error('manifest asrtRunner entry is invalid');
  }
  return entry;
}

function parseManifestText(text: string): WindowsNativeArtifactManifest {
  const manifest = manifestObject(text);
  assertManifestHeader(manifest);
  for (const kind of ['textTransaction', 'shellSandbox'] as const) {
    assertManifestEntry(manifest, kind);
  }
  assertManifestAsrtRunner(manifest);
  return manifest as WindowsNativeArtifactManifest;
}

function parseManifestEntryText(
  text: string,
  kind: WindowsNativeArtifactKind,
): { readonly manifest: WindowsNativeArtifactManifest; readonly entry: WindowsNativeArtifactEntry } {
  const manifest = manifestObject(text);
  assertManifestHeader(manifest);
  const entry = assertManifestEntry(manifest, kind);
  return { manifest: manifest as WindowsNativeArtifactManifest, entry };
}

function sameOrInside(parent: string, candidate: string): boolean {
  const pathApi = process.platform === 'win32' ? path.win32 : path.posix;
  const relative = pathApi.relative(
    pathApi.resolve(parent),
    pathApi.resolve(candidate),
  );
  return relative === '' || (!relative.startsWith('..') && !pathApi.isAbsolute(relative));
}

// Win32 full-path normalization expands 8.3 path components (a TEMP root like
// `C:\Users\RUNNER~1\...` comes back as `...\runneradmin\...`), so two
// strings for the same file can disagree. Compare through the filesystem's
// long-form paths once the destination exists.
function sameRealPath(left: string, right: string): boolean {
  try {
    return fs.realpathSync.native(left).toLowerCase()
      === fs.realpathSync.native(right).toLowerCase();
  } catch {
    return false;
  }
}

function assertDevelopmentSourceIsOutsideWriteRoots(
  directory: string,
  roots: readonly string[],
): void {
  const canonicalDirectory = canonicalExistingPath(directory);
  if (roots.map(canonicalExistingPath).some((root) => (
    sameOrInside(root, canonicalDirectory) || sameOrInside(canonicalDirectory, root)
  ))) {
    throw new Error(
      `native artifact source overlaps a writable Runtime root: ${directory}. `
      + 'Use a production bundle with an embedded native manifest.',
    );
  }
}

function sameFileIdentity(left: fs.Stats, right: fs.Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function readBoundedOrdinaryFile(file: string, requireSingleLink: boolean): Buffer {
  const before = fs.lstatSync(file);
  const invalid = (stat: fs.Stats): boolean => (
    !stat.isFile()
    || stat.isSymbolicLink()
    || (requireSingleLink && stat.nlink !== 1)
    || stat.size > MAX_NATIVE_ARTIFACT_BYTES
  );
  if (invalid(before)) {
    throw new Error(`native artifact is not a bounded ordinary file: ${file}`);
  }
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY);
  try {
    const opened = fs.fstatSync(descriptor);
    const current = fs.lstatSync(file);
    if (invalid(opened) || invalid(current)
      || !sameFileIdentity(before, opened) || !sameFileIdentity(opened, current)) {
      throw new Error(`native artifact is not a stable bounded ordinary file: ${file}`);
    }
    const buffer = Buffer.allocUnsafe(opened.size + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const count = fs.readSync(descriptor, buffer, length, buffer.byteLength - length, null);
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(descriptor);
    if (length !== opened.size || invalid(after) || !sameFileIdentity(opened, after)) {
      throw new Error(`native artifact changed during bounded read: ${file}`);
    }
    return buffer.subarray(0, length);
  } finally {
    fs.closeSync(descriptor);
  }
}

function readHashPinnedArtifact(
  file: string,
  expected: string,
  requireSingleLink: boolean,
): Buffer {
  const bytes = readBoundedOrdinaryFile(file, requireSingleLink);
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected.toLowerCase()) {
    throw new Error(`native artifact hash mismatch: ${file}`);
  }
  return bytes;
}

function readVerifiedArtifact(file: string, expected: string): Buffer {
  return readHashPinnedArtifact(file, expected, true);
}

export function verifyProtectedWindowsNativeArtifactImage(
  file: string,
  expectedSha256: string,
): string {
  readVerifiedArtifact(file, expectedSha256);
  const canonicalRoot = fs.realpathSync.native(windowsNativeArtifactCacheRoot());
  const canonicalFile = fs.realpathSync.native(file);
  if (!sameOrInside(canonicalRoot, canonicalFile)) {
    throw new Error('Protected native artifact escaped its physical cache root.');
  }
  return canonicalFile;
}

export function windowsNativeArtifactCacheRoot(): string {
  const localAppData = process.env.LOCALAPPDATA
    ?? path.join(os.homedir(), 'AppData', 'Local');
  // A profile moved to another drive often reaches %LOCALAPPDATA% through a
  // junction. The cache is anchored at the physical folder; the provisioner
  // still refuses links, foreign owners and open DACLs from there down.
  try {
    return path.join(canonicalExistingPath(localAppData), 'KodaXNativeArtifactsV3');
  } catch (error: unknown) {
    if (isAccessDeniedError(error)) {
      throw cacheAccessDeniedError(
        path.join(path.resolve(localAppData), 'KodaXNativeArtifactsV3'),
        errorMessage(error),
      );
    }
    throw error;
  }
}

export function windowsSandboxControlDirectory(): string {
  return path.join(windowsNativeArtifactCacheRoot(), 'control-v1');
}

export function assertWindowsSandboxControlStateNotDirectlyAccessible(input: {
  readonly allowRead: readonly string[];
  readonly allowWrite: readonly string[];
  readonly denyRead: readonly string[];
  readonly denyWrite: readonly string[];
}): void {
  const cacheRoot = canonicalExistingPath(windowsNativeArtifactCacheRoot());
  const readConflict = input.allowRead.find((root) => {
    const canonical = canonicalExistingPath(root);
    return sameOrInside(cacheRoot, canonical);
  });
  const writeConflict = input.allowWrite.find((root) => {
    const canonical = canonicalExistingPath(root);
    return sameOrInside(cacheRoot, canonical) || sameOrInside(canonical, cacheRoot);
  });
  const allowConflict = readConflict ?? writeConflict;
  if (allowConflict !== undefined) {
    throw new Error(`Windows policy overlaps protected native shell control state: ${allowConflict}`);
  }
  const denyConflict = [...input.denyRead, ...input.denyWrite].find((root) => (
    sameOrInside(cacheRoot, canonicalExistingPath(root))
  ));
  if (denyConflict !== undefined) {
    throw new Error(`Windows deny policy targets protected native shell control state: ${denyConflict}`);
  }
}

export function assertWindowsNativeArtifactStoreNotDirectlyWritable(
  roots: readonly string[],
): void {
  if (roots.length === 0) return;
  const rawCacheRoot = windowsNativeArtifactCacheRoot();
  let cacheRoot: string;
  try {
    cacheRoot = canonicalExistingPath(rawCacheRoot);
  } catch (error: unknown) {
    if (isAccessDeniedError(error)) throw cacheAccessDeniedError(rawCacheRoot, errorMessage(error));
    throw error;
  }
  const conflict = roots.find((root) => {
    const canonical = canonicalExistingPath(root);
    return sameOrInside(cacheRoot, canonical) || sameOrInside(canonical, cacheRoot);
  });
  if (conflict !== undefined) {
    throw new Error(`Windows write policy targets protected native state: ${conflict}`);
  }
}

function unixNativeArtifactCacheRoot(): string {
  return path.join(unixTrustedTextStateRoot(), 'artifacts-v1');
}

export function unixTrustedTextStateRoot(): string {
  return path.join(path.resolve(getAgentConfigHome()), 'native-text-state-v1');
}

export function unixTrustedTextCoordinationRoot(): string {
  const uid = process.geteuid?.();
  if (uid === undefined) {
    throw new Error('Unix trusted text coordination requires an effective user identity');
  }
  const systemTemporaryRoot = process.platform === 'darwin' ? '/private/tmp' : '/tmp';
  return path.join(systemTemporaryRoot, `kodax-native-text-coordination-v1-${uid}`);
}

export function trustedTextNativeArtifactStateRoots(): readonly string[] {
  return process.platform === 'win32'
    ? [windowsNativeArtifactCacheRoot()]
    : [unixTrustedTextStateRoot(), unixTrustedTextCoordinationRoot()];
}

export function assertTrustedTextNativeStateNotDirectlyWritable(
  roots: readonly string[],
): void {
  assertTrustedTextNativeStateNotDirectlyAccessible(roots, 'write');
}

export function assertTrustedTextNativeStateNotDirectlyReadable(
  roots: readonly string[],
): void {
  assertTrustedTextNativeStateNotDirectlyAccessible(roots, 'read');
}

function assertTrustedTextNativeStateNotDirectlyAccessible(
  roots: readonly string[],
  access: 'read' | 'write',
): void {
  const protectedRoots = (process.platform === 'win32'
    ? trustedTextNativeArtifactStateRoots()
    : [ensureUnixTrustedTextStateRoot(), ensureUnixTrustedTextCoordinationRoot()])
    .map(canonicalExistingPath);
  const candidateRoots = roots.map(canonicalExistingPath);
  for (const protectedRoot of protectedRoots) {
    const conflict = candidateRoots.find((root) => (
      sameOrInside(protectedRoot, root) || sameOrInside(root, protectedRoot)
    ));
    if (conflict !== undefined) {
      throw new Error(`Runtime ${access} policy targets protected native text state: ${conflict}`);
    }
  }
}

/** Internal Root filesystem policy identity; not re-exported by public SDK entries. */
export function canonicalExistingPath(value: string): string {
  let existingAncestor = path.resolve(value);
  const missingSuffix: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(existingAncestor);
    } catch (error: unknown) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw new Error(`Unable to inspect Runtime filesystem policy root: ${value}`, {
          cause: error,
        });
      }
      const parent = path.dirname(existingAncestor);
      if (parent === existingAncestor) {
        throw new Error(`Runtime filesystem policy root has no existing ancestor: ${value}`);
      }
      missingSuffix.unshift(path.basename(existingAncestor));
      existingAncestor = parent;
      continue;
    }
    try {
      return path.resolve(fs.realpathSync.native(existingAncestor), ...missingSuffix);
    } catch (error: unknown) {
      throw new Error(`Unable to canonicalize Runtime filesystem policy root: ${value}`, {
        cause: error,
      });
    }
  }
}

function portableTextArtifactDirectories(
  moduleUrl: string,
  usePhysicalElectronArtifacts: boolean,
): readonly string[] {
  const moduleDirectory = hostAssetDirectory(moduleUrl);
  const nativeDirectory = `${process.platform}-${process.arch}`;
  return [...new Set([
    path.join(moduleDirectory, 'native', nativeDirectory),
    path.join(moduleDirectory, '..', 'native', nativeDirectory),
    path.join(moduleDirectory, '..', 'dist', 'native', nativeDirectory),
    path.join(path.dirname(process.execPath), 'vendor', 'kodax-native', nativeDirectory),
  ].map((candidate) => {
    const resolved = path.resolve(candidate);
    return usePhysicalElectronArtifacts ? physicalElectronArtifactPath(resolved) : resolved;
  }))];
}

function parsePortableTextManifest(text: string): PortableTextArtifactManifest {
  const parsed: unknown = JSON.parse(text);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('native text manifest root is not an object');
  }
  const manifest = parsed as Partial<PortableTextArtifactManifest>;
  const entry = manifest.textTransaction;
  if (
    manifest.version !== 1
    || manifest.platform !== process.platform
    || manifest.arch !== process.arch
    || typeof entry?.file !== 'string'
    || path.basename(entry.file) !== entry.file
    || !Number.isSafeInteger(entry.protocol)
    || !/^[0-9a-f]{64}$/i.test(entry.sha256 ?? '')
  ) {
    throw new Error('native text manifest is incompatible');
  }
  return manifest as PortableTextArtifactManifest;
}

function assertPrivateUnixDirectory(directory: string): void {
  const stat = fs.lstatSync(directory);
  const effectiveUid = process.geteuid?.();
  if (
    !stat.isDirectory()
    || stat.isSymbolicLink()
    || (effectiveUid !== undefined && stat.uid !== effectiveUid)
    || (stat.mode & 0o077) !== 0
  ) {
    throw new Error(`native text state directory is not private and host-owned: ${directory}`);
  }
}

function ensurePrivateUnixDirectory(directory: string): void {
  const anchor = ensureUnixTrustedTextStateRoot();
  const relative = path.relative(anchor, directory);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('native text artifact escaped its cache root');
  }
  let current = anchor;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      fs.mkdirSync(current, { mode: 0o700 });
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    assertPrivateUnixDirectory(current);
  }
}

export function ensureUnixTrustedTextStateRoot(): string {
  const agentHome = path.resolve(getAgentConfigHome());
  assertNoUnixSymlinkAncestor(agentHome);
  fs.mkdirSync(agentHome, { recursive: true, mode: 0o700 });
  assertNoUnixSymlinkAncestor(agentHome);
  if (fs.realpathSync.native(agentHome) !== agentHome) {
    throw new Error('Agent home must not resolve through a symbolic-link alias');
  }
  const directory = unixTrustedTextStateRoot();
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertPrivateUnixDirectory(directory);
  return fs.realpathSync.native(directory);
}

export function ensureUnixTrustedTextCoordinationRoot(): string {
  const directory = unixTrustedTextCoordinationRoot();
  try {
    fs.mkdirSync(directory, { mode: 0o700 });
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  assertPrivateUnixDirectory(directory);
  return fs.realpathSync.native(directory);
}

function assertNoUnixSymlinkAncestor(value: string): void {
  const resolved = path.resolve(value);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const component of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw new Error(`Agent home path contains a symbolic-link ancestor: ${current}`);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function provisionUnixTextArtifact(
  entry: WindowsNativeArtifactEntry,
  bytes: Buffer,
): string {
  const directory = path.join(
    unixNativeArtifactCacheRoot(),
    `${process.platform}-${process.arch}`,
    'textTransaction',
    entry.sha256.toLowerCase(),
  );
  ensurePrivateUnixDirectory(directory);
  const destination = path.join(directory, entry.file);
  if (!fs.existsSync(destination)) {
    const temporary = path.join(directory, `.${process.pid}-${Date.now()}.tmp`);
    let descriptor: number | undefined;
    try {
      descriptor = fs.openSync(
        temporary,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY
          | fs.constants.O_NOFOLLOW,
        0o500,
      );
      let offset = 0;
      while (offset < bytes.length) {
        const written = fs.writeSync(descriptor, bytes, offset, bytes.length - offset, offset);
        if (written === 0) throw new Error('native text artifact write made no progress');
        offset += written;
      }
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      try {
        fs.linkSync(temporary, destination);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      fs.rmSync(temporary, { force: true });
    }
  }
  const stat = fs.lstatSync(destination);
  const effectiveUid = process.geteuid?.();
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || stat.nlink !== 1
    || (effectiveUid !== undefined && stat.uid !== effectiveUid)
    || (stat.mode & 0o777) !== 0o500
  ) {
    throw new Error('protected native text artifact has an unsafe identity or mode');
  }
  readVerifiedArtifact(destination, entry.sha256);
  return fs.realpathSync.native(destination);
}

export function resolveTrustedTextNativeArtifact(
  moduleUrl: string,
  expectedProtocol: number,
  untrustedWriteRoots: readonly string[],
  developmentWriteRoots: readonly string[] = untrustedWriteRoots,
): string {
  assertTrustedTextNativeStateNotDirectlyWritable(untrustedWriteRoots);
  if (process.platform === 'win32') {
    return resolveWindowsNativeArtifact(
      moduleUrl,
      'textTransaction',
      expectedProtocol,
      { untrustedWriteRoots, developmentWriteRoots },
    ).path;
  }
  if (process.platform !== 'linux' && process.platform !== 'darwin') {
    throw new Error(`Trusted text transactions are unavailable on ${process.platform}.`);
  }
  const embedded = embeddedNativeManifestText();
  const diagnostics: string[] = [];
  for (const directory of portableTextArtifactDirectories(moduleUrl, embedded !== undefined)) {
    const manifestPath = path.join(directory, 'manifest.json');
    try {
      assertDevelopmentSourceIsOutsideWriteRoots(
        directory, embedded === undefined ? developmentWriteRoots : untrustedWriteRoots,
      );
      const manifest = parsePortableTextManifest(
        embedded ?? fs.readFileSync(manifestPath, 'utf8'),
      );
      if (manifest.textTransaction.protocol !== expectedProtocol) {
        throw new Error(
          `textTransaction protocol ${manifest.textTransaction.protocol} does not match ${expectedProtocol}`,
        );
      }
      const source = path.join(directory, manifest.textTransaction.file);
      const bytes = readVerifiedArtifact(source, manifest.textTransaction.sha256);
      return provisionUnixTextArtifact(manifest.textTransaction, bytes);
    } catch (error: unknown) {
      diagnostics.push(`${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`A compatible KodaX text transaction artifact is unavailable. ${diagnostics.join(' | ')}`);
}

/**
 * Who may read and execute a protected copy: one sandbox SID, or every local
 * user (the ASRT runner). The Host itself runs shipped images in place.
 */
type ProtectedArtifactReader = { readonly sandboxReadSid: string } | 'local-users';

interface ProtectedArtifact {
  readonly kind: WindowsProtectedArtifactKind;
  readonly entry: Pick<WindowsNativeArtifactEntry, 'file' | 'sha256'>;
  readonly reader: ProtectedArtifactReader;
}

function protectedArtifactDirectory(
  kind: WindowsProtectedArtifactKind,
  sha256: string,
  reader: ProtectedArtifactReader,
): string {
  const accessKey = reader === 'local-users'
    ? 'local-users'
    : `sandbox-${createHash('sha256').update(reader.sandboxReadSid.toUpperCase()).digest('hex').slice(0, 16)}`;
  return path.join(
    windowsNativeArtifactCacheRoot(),
    WINDOWS_NATIVE_CACHE_VERSION,
    `win32-${process.arch}`,
    kind,
    accessKey,
    sha256.toLowerCase(),
  );
}

function protectedArtifactPath(artifact: ProtectedArtifact): string {
  return path.join(
    protectedArtifactDirectory(artifact.kind, artifact.entry.sha256, artifact.reader),
    artifact.entry.file,
  );
}

/**
 * Native component failures that retrying cannot fix: the user or an
 * administrator must act first. Messages lead with `[code]` so the code
 * survives being carried as text, for example through a daemon log.
 */
export const NATIVE_ARTIFACT_ERROR_CODES = [
  'native_artifact_missing',
  'native_artifact_removed_after_provision',
  'native_artifact_provision_access_denied',
  'native_artifact_cache_path_unsupported',
] as const;

export type NativeArtifactErrorCode = typeof NATIVE_ARTIFACT_ERROR_CODES[number];

export class NativeArtifactError extends Error {
  readonly retryable = false;
  constructor(readonly code: NativeArtifactErrorCode, readonly detail: string) {
    super(`[${code}] ${detail}`);
    this.name = 'NativeArtifactError';
  }
}

/** The first native artifact code named in carried error text. */
export function nativeArtifactErrorCodeIn(text: string): NativeArtifactErrorCode | undefined {
  return NATIVE_ARTIFACT_ERROR_CODES.find((code) => text.includes(`[${code}]`));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function artifactRemovedError(artifactPath: string, detail: string): NativeArtifactError {
  return new NativeArtifactError(
    'native_artifact_removed_after_provision',
    `KodaX native artifact ${artifactPath} disappeared right after it was written; `
    + 'security software (for example Windows Defender) likely quarantined it. '
    + `Restore it from quarantine or allow it, then restart KodaX. ${detail}`,
  );
}

function cacheAccessDeniedError(cacheRoot: string, detail: string): NativeArtifactError {
  return new NativeArtifactError(
    'native_artifact_provision_access_denied',
    `Windows denied KodaX access to its native cache ${cacheRoot}. `
    + 'Security software or a folder policy blocks it; allow KodaX there or repair '
    + `the folder permissions, then restart KodaX. ${detail}`,
  );
}

/** Maps the provisioner's classified exit statuses (see artifact_store.rs). */
function nativeProvisionFailure(
  exitCode: number | null,
  artifactPath: string,
  cacheRoot: string,
  detail: string,
): NativeArtifactError | undefined {
  switch (exitCode) {
    case 3:
      return artifactRemovedError(artifactPath, detail);
    case 4:
      return cacheAccessDeniedError(cacheRoot, detail);
    case 5:
      return new NativeArtifactError(
        'native_artifact_cache_path_unsupported',
        `The KodaX native cache ${cacheRoot} must be on a local NTFS or ReFS volume `
        + `with no links inside it. ${detail}`,
      );
    default:
      return undefined;
  }
}

type NativeProvisionerCommand = readonly [executable: string, ...leadingArgs: string[]];
let nativeProvisionerOverride: NativeProvisionerCommand | undefined;

interface ShippedWindowsArtifact {
  readonly directory: string;
  readonly path: string;
  readonly manifest: WindowsNativeArtifactManifest;
  readonly entry: WindowsNativeArtifactEntry;
  readonly bytes: Buffer;
}

function isMissingPathError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? Reflect.get(error, 'code') : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isAccessDeniedError(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? Reflect.get(error, 'code') : undefined;
  if (code === 'EACCES' || code === 'EPERM') return true;
  if (error instanceof Error && 'cause' in error && error.cause !== undefined) {
    return isAccessDeniedError(error.cause);
  }
  return false;
}

/**
 * The hash-verified image this build shipped. Install layouts differ, so
 * several directories are candidates; the ones that do not exist stay out of
 * the error, which then names only what was found and rejected.
 */
function findShippedWindowsArtifact(input: {
  readonly moduleUrl: string;
  readonly kind: WindowsNativeArtifactKind;
  readonly expectedProtocol?: number;
  readonly trustedManifestText: string | undefined;
  readonly sourceWriteRoots: readonly string[];
}): ShippedWindowsArtifact {
  const searched: string[] = [];
  const rejected: string[] = [];
  const directories = artifactDirectories(input.moduleUrl, input.trustedManifestText !== undefined);
  for (const directory of directories) {
    const manifestPath = path.join(directory, 'manifest.json');
    try {
      assertDevelopmentSourceIsOutsideWriteRoots(directory, input.sourceWriteRoots);
      const { manifest, entry } = parseManifestEntryText(
        input.trustedManifestText ?? fs.readFileSync(manifestPath, 'utf8'),
        input.kind,
      );
      if (input.expectedProtocol !== undefined && entry.protocol !== input.expectedProtocol) {
        throw new Error(`${input.kind} protocol ${entry.protocol} does not match ${input.expectedProtocol}`);
      }
      const artifactPath = path.join(directory, entry.file);
      const bytes = readVerifiedArtifact(artifactPath, entry.sha256);
      return { directory, path: artifactPath, manifest, entry, bytes };
    } catch (error: unknown) {
      if (isMissingPathError(error)) searched.push(directory);
      else rejected.push(`${directory}: ${errorMessage(error)}`);
    }
  }
  if (rejected.length > 0) {
    throw new Error(`A compatible KodaX ${input.kind} native artifact is unavailable. ${rejected.join(' | ')}`);
  }
  throw new NativeArtifactError(
    'native_artifact_missing',
    `The KodaX ${input.kind} native artifact is missing from this installation `
    + `(searched ${searched.join(', ')}). Security software may have quarantined it; `
    + 'restore it or reinstall KodaX.',
  );
}

// The provisioner is this build's own hash-verified shell sandbox helper.
// Writing images from a native process keeps script hosts out of the write
// path; security software treats a script that decodes an executable into
// AppData as a dropper.
function resolveWindowsNativeProvisioner(writeRoots: readonly string[]): NativeProvisionerCommand {
  if (nativeProvisionerOverride !== undefined) return nativeProvisionerOverride;
  return [findShippedWindowsArtifact({
    moduleUrl: import.meta.url,
    kind: 'shellSandbox',
    trustedManifestText: embeddedNativeManifestText(),
    sourceWriteRoots: writeRoots,
  }).path];
}

function runWindowsNativeProvisioner(
  args: readonly string[],
  input: string,
  writeRoots: readonly string[],
): SpawnSyncReturns<string> {
  const [executable, ...leadingArgs] = resolveWindowsNativeProvisioner(writeRoots);
  return spawnSync(executable, [...leadingArgs, ...args], {
    input,
    encoding: 'utf8',
    env: process.env,
    shell: false,
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  });
}

function nativeProvisionerFailure(result: SpawnSyncReturns<string>): string {
  return result.error?.message ?? (result.stderr.trim() || `exit ${String(result.status)}`);
}

function runWindowsSandboxControlDirectoryAction(
  action: 'verify' | 'ensure' | 'repair',
): string {
  if (process.platform !== 'win32') {
    throw new Error('KodaX Windows native shell control state is unavailable on this platform.');
  }
  const cacheRoot = windowsNativeArtifactCacheRoot();
  const controlRoot = windowsSandboxControlDirectory();
  const result = runWindowsNativeProvisioner(
    ['__control-directory', action],
    JSON.stringify({ cacheRoot, controlRoot }),
    [],
  );
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(
      `Cannot ${action} protected KodaX native shell control state: ${nativeProvisionerFailure(result)}`,
    );
  }
  if (result.stdout.trim().toLowerCase() !== controlRoot.toLowerCase()
    && !sameRealPath(result.stdout.trim(), controlRoot)) {
    throw new Error('Native shell control verifier returned an unexpected path.');
  }
  const canonicalCache = fs.realpathSync.native(cacheRoot);
  const canonicalControl = fs.realpathSync.native(controlRoot);
  if (!sameOrInside(canonicalCache, canonicalControl)) {
    throw new Error('Native shell control state escaped its physical cache root.');
  }
  return canonicalControl;
}

export function verifyWindowsSandboxControlDirectory(): string {
  return runWindowsSandboxControlDirectoryAction('verify');
}

export function ensureWindowsSandboxControlDirectory(): string {
  return runWindowsSandboxControlDirectoryAction('ensure');
}

export function repairWindowsSandboxControlDirectory(): string {
  return runWindowsSandboxControlDirectoryAction('repair');
}

function provisionProtectedArtifact(input: ProtectedArtifact & {
  readonly bytes: Buffer;
  readonly writeRoots?: readonly string[];
}): string {
  const localUsers = input.reader === 'local-users';
  const sandboxReadSid = input.reader === 'local-users' ? '' : input.reader.sandboxReadSid;
  if (!localUsers && !/^S-\d+(?:-\d+)+$/i.test(sandboxReadSid)) {
    throw new Error('Native artifact sandbox-read SID is invalid.');
  }
  const cacheRoot = windowsNativeArtifactCacheRoot();
  const anchor = path.dirname(cacheRoot);
  const expected = protectedArtifactPath(input);
  const result = runWindowsNativeProvisioner(['__provision-artifact'], JSON.stringify({
    cacheRoot,
    anchor,
    destinationDirectory: path.dirname(expected),
    file: input.entry.file,
    sha256: input.entry.sha256,
    bytes: input.bytes.toString('base64'),
    sandboxReadSid,
    localUsersReadExecute: localUsers,
    allowCreate: true,
  }), input.writeRoots ?? []);
  const classified = result.error === undefined
    ? nativeProvisionFailure(result.status, expected, cacheRoot, result.stderr.trim())
    : undefined;
  if (classified !== undefined) throw classified;
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`Cannot provision protected KodaX native artifact: ${nativeProvisionerFailure(result)}`);
  }
  const destination = result.stdout.trim();
  if (destination.toLowerCase() !== expected.toLowerCase()
    && !sameRealPath(destination, expected)) {
    throw new Error('Native artifact provisioner returned an unexpected path.');
  }
  try {
    readVerifiedArtifact(destination, input.entry.sha256);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw artifactRemovedError(expected, errorMessage(error));
    }
    if (isAccessDeniedError(error)) {
      throw cacheAccessDeniedError(cacheRoot, errorMessage(error));
    }
    throw error;
  }
  const canonicalRoot = fs.realpathSync.native(cacheRoot);
  const canonicalDestination = fs.realpathSync.native(destination);
  if (!sameOrInside(canonicalRoot, canonicalDestination)) {
    throw new Error('Protected native artifact escaped its physical cache root.');
  }
  return canonicalDestination;
}

function verifyOrProvisionProtectedArtifact(input: ProtectedArtifact & {
  readonly bytes: Buffer;
  readonly provision: boolean;
  readonly writeRoots: readonly string[];
}): string {
  const existing = resolveExistingProtectedArtifact(input);
  if (existing !== undefined) return existing;
  if (!input.provision) {
    throw new Error(`Protected KodaX native artifact is not provisioned: ${protectedArtifactPath(input)}`);
  }
  return provisionProtectedArtifact(input);
}

function resolveExistingProtectedArtifact(input: ProtectedArtifact): string | undefined {
  try {
    return verifyProtectedWindowsNativeArtifactImage(protectedArtifactPath(input), input.entry.sha256);
  } catch (error: unknown) {
    if (isMissingPathError(error)) return undefined;
    if (isAccessDeniedError(error)) {
      throw cacheAccessDeniedError(windowsNativeArtifactCacheRoot(), errorMessage(error));
    }
    throw error;
  }
}

export function provisionWindowsAsrtRunner(
  bytes: Buffer,
  expectedSha256: string,
): { readonly path: string; readonly sha256: string } {
  if (process.platform !== 'win32') {
    throw new Error('The protected ASRT Windows runner is unavailable on this platform.');
  }
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_NATIVE_ARTIFACT_BYTES) {
    throw new Error('The ASRT Windows runner has an invalid size.');
  }
  if (!/^[0-9a-f]{64}$/i.test(expectedSha256)) {
    throw new Error('The ASRT Windows runner trusted digest is invalid.');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== expectedSha256.toLowerCase()) {
    throw new Error('The ASRT Windows runner does not match its trusted release digest.');
  }
  const protectedPath = provisionProtectedArtifact({
    kind: 'asrtRunner',
    entry: { file: 'srt-win.exe', sha256 },
    bytes,
    reader: 'local-users',
  });
  return { path: protectedPath, sha256 };
}

export function resolveWindowsAsrtRunnerArtifact(
  moduleUrl: string,
  sourcePath: string,
  expectedVersion: string,
  options: {
    readonly untrustedWriteRoots?: readonly string[];
    readonly provision?: boolean;
  } = {},
): ResolvedWindowsAsrtRunnerArtifact {
  if (process.platform !== 'win32') {
    throw new Error('The protected ASRT Windows runner is unavailable on this platform.');
  }
  assertWindowsNativeArtifactStoreNotDirectlyWritable(options.untrustedWriteRoots ?? []);
  const trustedManifestText = embeddedNativeManifestText();
  const resolvedSourcePath = trustedManifestText === undefined
    ? path.resolve(sourcePath)
    : physicalElectronArtifactPath(sourcePath);
  const sourceDirectory = path.dirname(resolvedSourcePath);
  const candidates = trustedManifestText === undefined
    ? artifactDirectories(moduleUrl).map((directory) => ({
        manifestPath: path.join(directory, 'manifest.json'),
        manifestText: undefined as string | undefined,
        developmentTrustRoots: [directory, sourceDirectory] as readonly string[],
      }))
    : [{
        manifestPath: '<embedded native manifest>',
        manifestText: trustedManifestText,
        developmentTrustRoots: [] as readonly string[],
      }];
  const diagnostics: string[] = [];
  for (const candidate of candidates) {
    try {
      for (const trustRoot of candidate.developmentTrustRoots) {
        assertDevelopmentSourceIsOutsideWriteRoots(
          trustRoot,
          options.untrustedWriteRoots ?? [],
        );
      }
      const embeddedManifest = candidate.manifestText !== undefined;
      const manifest = parseManifestText(candidate.manifestText
        ?? readBoundedOrdinaryFile(candidate.manifestPath, true).toString('utf8'));
      if (manifest.asrtRunner.version !== expectedVersion) {
        throw new Error(
          `asrtRunner version ${manifest.asrtRunner.version} does not match ${expectedVersion}`,
        );
      }
      if (embeddedManifest) {
        const protectedPath = resolveExistingProtectedArtifact({
          kind: 'asrtRunner',
          entry: manifest.asrtRunner,
          reader: 'local-users',
        });
        if (protectedPath !== undefined) {
          return {
            path: protectedPath,
            sha256: manifest.asrtRunner.sha256,
            developmentTrustRoots: [],
          };
        }
      }
      // Package stores may hard-link production source bytes. Only an embedded
      // digest is an immutable trust root; development manifests and sources
      // remain single-link so writable aliases cannot redefine both together.
      const bytes = readHashPinnedArtifact(
        resolvedSourcePath,
        manifest.asrtRunner.sha256,
        !embeddedManifest,
      );
      const protectedRunner = {
        path: verifyOrProvisionProtectedArtifact({
          kind: 'asrtRunner',
          entry: manifest.asrtRunner,
          bytes,
          provision: options.provision !== false,
          reader: 'local-users',
          writeRoots: options.untrustedWriteRoots ?? [],
        }),
        sha256: manifest.asrtRunner.sha256,
      };
      return {
        ...protectedRunner,
        developmentTrustRoots: candidate.developmentTrustRoots,
      };
    } catch (error: unknown) {
      if (error instanceof NativeArtifactError) throw error;
      diagnostics.push(
        `${candidate.manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  throw new Error(
    `A trusted ASRT Windows runner is unavailable. ${diagnostics.join(' | ')}`,
  );
}

export function assertWindowsAsrtRunnerTrustOutsideWriteRoots(
  developmentTrustRoots: readonly string[],
  untrustedWriteRoots: readonly string[],
): void {
  for (const trustRoot of developmentTrustRoots) {
    assertDevelopmentSourceIsOutsideWriteRoots(trustRoot, untrustedWriteRoots);
  }
}

export function resolveWindowsNativeArtifact(
  moduleUrl: string,
  kind: WindowsNativeArtifactKind,
  expectedProtocol: number,
  options: ResolveWindowsNativeArtifactOptions = {},
): ResolvedWindowsNativeArtifact {
  if (process.platform !== 'win32') {
    throw new Error('KodaX Windows native artifacts are unavailable on this platform.');
  }
  const trustedManifestText = embeddedNativeManifestText();
  const sourceWriteRoots = trustedManifestText === undefined
    ? options.developmentWriteRoots ?? options.untrustedWriteRoots ?? []
    : options.untrustedWriteRoots ?? [];
  const findShipped = (): ShippedWindowsArtifact => findShippedWindowsArtifact({
    moduleUrl, kind, expectedProtocol, trustedManifestText, sourceWriteRoots,
  });
  const sandboxReadSid = options.sandboxReadSid;
  if (sandboxReadSid === undefined) {
    // Host-side use runs the shipped image in place. The Host already trusts
    // its install directory (it runs from there), so a %LOCALAPPDATA% copy
    // would add a failure point without adding protection.
    const shipped = findShipped();
    return {
      path: shipped.path,
      entry: shipped.entry,
      manifest: shipped.manifest,
      developmentTrustRoots: trustedManifestText === undefined ? [shipped.directory] : [],
    };
  }
  // The sandbox account may be unable to read the install directory, so it
  // runs a protected copy whose DACL grants it exactly read and execute.
  assertWindowsNativeArtifactStoreNotDirectlyWritable(options.untrustedWriteRoots ?? []);
  if (trustedManifestText !== undefined) {
    const { manifest, entry } = parseManifestEntryText(trustedManifestText, kind);
    const protectedPath = entry.protocol === expectedProtocol
      ? resolveExistingProtectedArtifact({ kind, entry, reader: { sandboxReadSid } })
      : undefined;
    if (protectedPath !== undefined) {
      return { path: protectedPath, entry, manifest, developmentTrustRoots: [] };
    }
  }
  const shipped = findShipped();
  return {
    path: verifyOrProvisionProtectedArtifact({
      kind,
      entry: shipped.entry,
      bytes: shipped.bytes,
      provision: options.provision !== false,
      writeRoots: sourceWriteRoots,
      reader: { sandboxReadSid },
    }),
    entry: shipped.entry,
    manifest: shipped.manifest,
    developmentTrustRoots: trustedManifestText === undefined ? [shipped.directory] : [],
  };
}

export const _internalWindowsNativeArtifacts = {
  nativeScript,
  /** Tests point provisioning at a freshly built helper; undefined restores resolution. */
  setNativeProvisionerForTests(command: NativeProvisionerCommand | undefined): void {
    nativeProvisionerOverride = command;
  },
  resolveWindowsNativeProvisioner,
  assertDevelopmentSourceIsOutsideWriteRoots,
  artifactDirectories,
  physicalElectronArtifactPath,
  parseManifestEntryText,
  assertManifestAsrtRunner,
  parseManifestText,
  protectedArtifactDirectory,
  sameOrInside,
};
