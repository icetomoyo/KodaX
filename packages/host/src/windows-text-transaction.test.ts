import { execFile as execFileCallback } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  assertTrustedTextMutationPolicy,
  toolEdit,
  toolInsertAfterAnchor,
  toolRead,
  toolUndo,
  toolWrite,
  type KodaXToolExecutionContext,
} from '@kodax-ai/coding';
import { toolMultiEdit } from '../../coding/src/tools/multi-edit.js';
import { createContentHashCache } from '../../coding/src/multi-instance/content-hash-cache.js';

import {
  _internalWindowsTextTransaction,
  createTrustedTextMutationHost,
} from './windows-text-transaction.js';
import { trustedTextNativeArtifactStateRoots } from './windows-native-artifacts.js';
import { createTrustedTextApprovals } from './trusted-text-approvals.js';

const windowsIt = process.platform === 'win32' ? it : it.skip;
const posixIt = process.platform === 'win32' ? it.skip : it;
const portableIt = ['win32', 'linux', 'darwin'].includes(process.platform) ? it : it.skip;
const execFile = promisify(execFileCallback);
const authorizeOrdinaryCanonicalTarget = (canonicalTarget: string): void => {
  assertTrustedTextMutationPolicy(canonicalTarget);
};

async function createIntegrationTestRoot(): Promise<string> {
  const base = process.env.KODAX_NATIVE_TEST_TEMP
    ?? process.env.RUNNER_TEMP
    ?? os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  // Canonicalize for macOS runner roots under the /var symbolic link, which
  // the hardened trusted-text agent-home fences reject.
  return fs.mkdtemp(path.join(fsSync.realpathSync.native(base), 'kodax-windows-text-host-'));
}

async function writeFromExternalProcess(target: string, content: string): Promise<void> {
  await execFile(process.execPath, [
    '-e',
    'require("node:fs").writeFileSync(process.argv[1],process.argv[2])',
    target,
    content,
  ]);
}

describe('Windows trusted text transaction integration', () => {
  let root = '';

  beforeEach(async () => {
    root = await createIntegrationTestRoot();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  });

  windowsIt('Host rejects short-name paths while tools expand short input and write and undo through it', async () => {
    const short = (await execFile('cmd.exe', ['/d', '/c', `for %I in ("${root}") do @echo %~sI`],
      { windowsVerbatimArguments: true, windowsHide: true })).stdout.trim();
    expect(fsSync.realpathSync.native(short)).toBe(fsSync.realpathSync.native(root));
    const target = path.join(short, 'short-path.md');
    await fs.writeFile(target, 'before');
    const host = createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget);
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(), executionCwd: root, gitRoot: root, trustedTextMutationHost: host,
    };
    if (short.toLowerCase() !== fsSync.realpathSync.native(root).toLowerCase()) {
      await expect(host.snapshot({ path: target, createParentDirectories: false })).rejects.toMatchObject({ code: 'text_mutation_unsafe_path' });
    }
    expect(await toolWrite({ path: target, content: 'after' }, ctx)).toContain('File updated');
    expect(await fs.readFile(target, 'utf8')).toBe('after');
    expect(await toolUndo({}, ctx)).toContain('Restored');
    expect(await fs.readFile(target, 'utf8')).toBe('before');
  });

  portableIt.each([
    { name: 'LF', before: '# Heading\nbody\n', anchor: '# Heading', old: '# Heading\n', next: '# Heading\nnew\n', expected: '# Heading\nnew\nbody\n' },
    { name: 'CRLF', before: '# Heading\r\nbody\r\n', anchor: '# Heading', old: '# Heading\r\n', next: '# Heading\r\nnew\r\n', expected: '# Heading\r\nnew\r\nbody\r\n' },
    { name: 'prefix', before: '# Heading (draft)\nbody\n', anchor: '# Heading', old: '# Heading (draft)\n', next: '# Heading (draft)\nnew\n', expected: '# Heading (draft)\nnew\nbody\n' },
    { name: 'Unicode', before: '# “Heading”\nbody\n', anchor: '# "Heading"', old: '# “Heading”\n', next: '# “Heading”\nnew\n', expected: '# “Heading”\nnew\nbody\n' },
  ])('read plus edit covers a small $name insertion with a real Host receipt and undo', async (fixture) => {
    for (const entry of ['anchor', 'edit'] as const) {
      const target = path.join(root, entry + '.md');
      await fs.writeFile(target, fixture.before);
      const ctx: KodaXToolExecutionContext = {
        backups: new Map(), executionCwd: root, gitRoot: root,
        trustedTextMutationHost: createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget),
        contentHashCache: createContentHashCache(),
      };
      expect(await toolRead({ path: target }, ctx)).toContain('body');
      const result = entry === 'anchor'
        ? await toolInsertAfterAnchor({ path: target, anchor: fixture.anchor, content: 'new\n' }, ctx)
        : await toolEdit({ path: target, old_string: fixture.old, new_string: fixture.next }, ctx);
      expect(result).not.toContain('[Tool Error]');
      expect(await fs.readFile(target, 'utf8')).toBe(fixture.expected);
      expect(await toolUndo({}, ctx)).toContain('Restored');
      expect(await fs.readFile(target, 'utf8')).toBe(fixture.before);
    }
  });

  portableIt('keeps ambiguous insertion rejection and unique-context edit recovery without another tool', async () => {
    const target = path.join(root, 'ambiguous.md');
    const before = '# Heading\nfirst\n# Heading\nsecond\n';
    await fs.writeFile(target, before);
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(), executionCwd: root,
      trustedTextMutationHost: createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget),
    };
    expect(await toolInsertAfterAnchor({ path: target, anchor: '# Heading', content: 'new\n' }, ctx)).toContain('ANCHOR_AMBIGUOUS');
    expect(await toolEdit({ path: target, old_string: '# Heading\n', new_string: '# Heading\nnew\n' }, ctx)).toContain('EDIT_AMBIGUOUS');
    expect(await fs.readFile(target, 'utf8')).toBe(before);
    expect(ctx.backups.size).toBe(0);
    expect(await toolEdit({ path: target, old_string: '# Heading\nsecond', new_string: '# Heading\nnew\nsecond' }, ctx)).toContain('File edited');
    expect(await fs.readFile(target, 'utf8')).toBe('# Heading\nfirst\n# Heading\nnew\nsecond\n');
  });

  portableIt('requires fresh-read recovery for edit when an anchor insertion would accept the current snapshot', async () => {
    const before = '# Heading\nbody\n', external = '# Heading\nexternal\n';
    for (const entry of ['anchor', 'edit'] as const) {
      const target = path.join(root, entry + '.md');
      await fs.writeFile(target, before);
      const ctx: KodaXToolExecutionContext = {
        backups: new Map(), executionCwd: root, contentHashCache: createContentHashCache(),
        trustedTextMutationHost: createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget),
      };
      await toolRead({ path: target }, ctx);
      await writeFromExternalProcess(target, external);
      if (entry === 'anchor') {
        expect(await toolInsertAfterAnchor({ path: target, anchor: '# Heading', content: 'new\n' }, ctx)).toContain('Content inserted');
      } else {
        const input = { path: target, old_string: '# Heading\n', new_string: '# Heading\nnew\n' };
        expect(await toolEdit(input, ctx)).toContain('[Tool Error]');
        expect(await fs.readFile(target, 'utf8')).toBe(external);
        await toolRead({ path: target }, ctx);
        expect(await toolEdit(input, ctx)).toContain('File edited');
      }
      expect(await fs.readFile(target, 'utf8')).toBe('# Heading\nnew\nexternal\n');
    }
  });

  portableIt.each(['\n', '\r\n'])('recovers a large append in one atomic edit batch with one undo (EOL=%j)', async (eol) => {
    const target = path.join(root, 'batch-append.md');
    const before = ['# Heading', 'body', ''].join(eol);
    await fs.writeFile(target, before);
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(), executionCwd: root, contentHashCache: createContentHashCache(),
      trustedTextMutationHost: createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget),
    };
    await toolRead({ path: target }, ctx);
    const first = Array.from({ length: 250 }, (_, i) => `added-${i}`).join(eol) + eol;
    const second = Array.from({ length: 250 }, (_, i) => `added-${i + 250}`).join(eol) + eol;
    const rejected = await toolEdit({ path: target, edits: [
      { old_string: '# Heading' + eol, new_string: '# Heading' + eol + first + second },
    ] }, ctx);
    expect(rejected).toContain('EDIT_TOO_LARGE');
    expect(await fs.readFile(target, 'utf8')).toBe(before);
    const edits = [
      { old_string: '# Heading' + eol, new_string: '# Heading' + eol + first },
      { old_string: 'added-249' + eol, new_string: 'added-249' + eol + second },
    ];
    // A later failed anchor must roll back the entire batch, including the first insertion.
    expect(await toolEdit({ path: target, edits: [edits[0],
      { old_string: 'missing-anchor', new_string: second },
    ] }, ctx)).toContain('[Tool Error]');
    expect(await fs.readFile(target, 'utf8')).toBe(before);
    expect(await toolEdit({ path: target, edits }, ctx)).not.toContain('[Tool Error]');
    expect(await fs.readFile(target, 'utf8')).toBe('# Heading' + eol + first + second + 'body' + eol);
    expect(await toolUndo({}, ctx)).toContain('Restored');
    expect(await fs.readFile(target, 'utf8')).toBe(before);
  });

  portableIt('recommends the existing edit batch for large insertions while preserving anchor compatibility', async () => {
    const target = path.join(root, 'large.md');
    await fs.writeFile(target, '# Heading\nbody\n');
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(), executionCwd: root,
      trustedTextMutationHost: createTrustedTextMutationHost(() => [root], authorizeOrdinaryCanonicalTarget),
    };
    const content = 'new\n'.repeat(401);
    const rejected = await toolEdit({ path: target, old_string: '# Heading\n', new_string: '# Heading\n' + content }, ctx);
    expect(rejected).toContain('EDIT_TOO_LARGE');
    expect(rejected).toContain('one edit call');
    expect(rejected).toContain('edits');
    expect(await fs.readFile(target, 'utf8')).toBe('# Heading\nbody\n');
    expect(await toolInsertAfterAnchor({ path: target, anchor: '# Heading', content }, ctx)).toContain('Content inserted');
    expect(await fs.readFile(target, 'utf8')).toBe('# Heading\n' + content + 'body\n');
  });

  portableIt('rejects cold loading development native artifacts from an authorized write root', async () => {
    vi.resetModules();
    const { createTrustedTextMutationHost } = await import('./windows-text-transaction.js');
    const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
    const host = createTrustedTextMutationHost(
      () => [root, repositoryRoot], authorizeOrdinaryCanonicalTarget,
    );
    await expect(host.snapshot({ path: path.join(root, 'index.js'), createParentDirectories: false }))
      .rejects.toThrow(/native artifact source overlaps a writable Runtime root/);
  });

  portableIt.each(['accept-edits', 'auto', 'full-access'] as const)(
    'cold loads pinned %s text tools when write roots include home and installation', async (mode) => {
      vi.resetModules();
      const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
      const platformKey = `${process.platform}-${process.arch}`;
      const manifestPath = path.join(repositoryRoot, 'dist', 'native', platformKey, 'manifest.json');
      vi.stubGlobal('KODAX_NATIVE_MANIFESTS_JSON', JSON.stringify({
        [platformKey]: await fs.readFile(manifestPath, 'utf8'),
      }));
      const { createTrustedTextMutationHost } = await import('./windows-text-transaction.js');
      const target = path.join(root, 'index.js');
      const host = createTrustedTextMutationHost(
        () => [root, repositoryRoot, os.homedir()],
        authorizeOrdinaryCanonicalTarget,
        () => mode === 'full-access',
      );
      const ctx: KodaXToolExecutionContext = {
        backups: new Map(), executionCwd: root, gitRoot: root,
        trustedTextMutationHost: host, resolveShellPermissionMode: () => mode,
      };

      await expect(toolWrite({ path: target, content: 'before' }, ctx)).resolves.toContain('File created');
      await expect(toolEdit({ path: target, old_string: 'before', new_string: 'after' }, ctx))
        .resolves.toContain('File edited');
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('after');
    },
  );

  portableIt('allows a text target when its only authorization root contains native state', async () => {
    const target = path.join(root, 'index.js');
    const host = createTrustedTextMutationHost(
      () => [root], authorizeOrdinaryCanonicalTarget,
    );
    // Load the binding in its normal cache before relocating protected state
    // inside the fixture; Windows cannot remove a directory holding a loaded DLL.
    await host.snapshot({ path: target, createParentDirectories: false });
    vi.stubEnv('LOCALAPPDATA', root);
    vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
    const observed = await host.snapshot({ path: target, createParentDirectories: false });
    await expect(host.commit({ path: target, expectedRevision: observed.revision,
      content: 'after', createParentDirectories: false })).resolves.toMatchObject({ status: 'written' });
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('after');
  });

  portableIt.each([false, true])(
    'protects native state and its aliases at snapshot and commit with Full Access = %s', async (fullAccess) => {
      vi.stubEnv('LOCALAPPDATA', root);
      vi.stubEnv('KODAX_HOME', path.join(root, '.kodax'));
      const [protectedRoot] = trustedTextNativeArtifactStateRoots();
      if (protectedRoot === undefined) throw new Error('expected protected native state');
      await fs.mkdir(path.join(protectedRoot, 'nested'), { recursive: true, mode: 0o700 });
      const alias = path.join(root, 'alias');
      await fs.symlink(protectedRoot, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const host = createTrustedTextMutationHost(
        () => [root], authorizeOrdinaryCanonicalTarget, () => fullAccess,
      );
      for (const directory of [protectedRoot, alias]) {
        const target = path.join(directory, 'nested', 'protected.txt');
        await expect(host.snapshot({ path: target, createParentDirectories: false }))
          .rejects.toThrow(/protected native text state/);
        await expect(host.commit({ path: target, expectedRevision: 'missing:probe',
          content: 'must not write', createParentDirectories: false }))
          .rejects.toThrow(/protected native text state/);
      }
      await expect(fs.readdir(path.join(protectedRoot, 'nested'))).resolves.toEqual([]);
    },
  );

  portableIt('uses Full Access authority for Git metadata, external targets and the project Exec Policy', async () => {
    const workspace = path.join(root, 'workspace');
    const outside = path.join(root, 'external');
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    const protectedPath = path.join(workspace, '.kodax', 'exec-policy.jsonc');
    const host = createTrustedTextMutationHost(() => [workspace],
      (target) => assertTrustedTextMutationPolicy(target, workspace, [protectedPath], true), () => true);
    const ctx: KodaXToolExecutionContext = { backups: new Map(), executionCwd: workspace,
      gitRoot: workspace, trustedTextMutationHost: host, resolveShellPermissionMode: () => 'full-access' };
    for (const target of [path.join(workspace, '.git', 'config'), path.join(outside, 'nested', 'result.txt')]) {
      await expect(toolWrite({ path: target, content: 'authorized' }, ctx)).resolves.toContain('File created');
      await expect(toolEdit({ path: target, old_string: 'authorized', new_string: 'updated' }, ctx)).resolves.toContain('File edited');
      await expect(fs.readFile(target, 'utf8')).resolves.toBe('updated');
    }
    await expect(toolWrite({ path: protectedPath, content: '{}' }, ctx)).resolves.toContain('File created');
  });

  portableIt('admits an approved protected path only through the spelling the user approved', async () => {
    const realParent = path.join(root, 'real-parent');
    const aliasParent = path.join(root, 'alias-parent');
    await fs.mkdir(path.join(realParent, 'workspace'), { recursive: true });
    await fs.symlink(realParent, aliasParent, process.platform === 'win32' ? 'junction' : 'dir');
    const workspace = path.join(aliasParent, 'workspace');
    const protectedPath = path.join(workspace, '.kodax', 'exec-policy.jsonc');
    const unapproved = createTrustedTextMutationHost(() => [workspace],
      (target, approved) => assertTrustedTextMutationPolicy(target, workspace, [protectedPath], false, approved));
    const approved = createTrustedTextMutationHost(() => [workspace],
      (target, request) => assertTrustedTextMutationPolicy(target, workspace, [protectedPath], false, request),
      () => false, () => true);
    const ctx = (host: typeof approved): KodaXToolExecutionContext => ({ backups: new Map(), executionCwd: workspace,
      gitRoot: workspace, trustedTextMutationHost: host, resolveShellPermissionMode: () => 'accept-edits' });

    await expect(toolWrite({ path: protectedPath, content: '{}' }, ctx(unapproved)))
      .rejects.toMatchObject({ code: 'text_mutation_policy_denied' });
    // Another spelling of the same file is a different request than the one approved.
    const realSpelling = path.join(realParent, 'workspace', '.kodax', 'exec-policy.jsonc');
    await expect(toolWrite({ path: realSpelling, content: '{}' }, ctx(approved)))
      .rejects.toMatchObject({ code: 'text_mutation_policy_denied' });
    await expect(fs.stat(path.join(realParent, 'workspace', '.kodax'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(toolWrite({ path: protectedPath, content: '{}' }, ctx(approved))).resolves.toContain('File created');
  });

  portableIt('lets the user undo an approved change outside the workspace', async () => {
    const workspace = path.join(root, 'workspace');
    const target = path.join(root, 'external', 'notes.txt');
    await fs.mkdir(workspace);
    await fs.mkdir(path.dirname(target));
    await fs.writeFile(target, 'before');
    const approvals = createTrustedTextApprovals(workspace, () => true);
    const host = createTrustedTextMutationHost(() => [workspace],
      (canonical, request) => assertTrustedTextMutationPolicy(canonical, workspace, [], false, request),
      () => false, approvals.authorize);
    const backups = new Map<string, string>();
    const ctx = (toolCallId: string): KodaXToolExecutionContext => ({ backups, executionCwd: workspace,
      gitRoot: workspace, trustedTextMutationHost: host, resolveShellPermissionMode: () => 'accept-edits', toolCallId });

    const write = { path: target, content: 'after' };
    approvals.grant({ id: 'write-1', name: 'write', input: write });
    await expect(toolWrite(write, ctx('write-1'))).resolves.toContain('File updated');
    await expect(toolUndo({}, ctx('undo-unapproved'))).rejects.toMatchObject({ code: 'text_mutation_policy_denied' });
    approvals.grant({ id: 'undo-1', name: 'undo', input: {} });
    await expect(toolUndo({}, ctx('undo-1'))).resolves.toContain('Restored');
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('before');
  });

  portableIt('fails closed when a protected path cannot be resolved', async () => {
    const workspace = path.join(root, 'workspace');
    const brokenAlias = path.join(root, 'broken-alias');
    await fs.mkdir(workspace);
    await fs.symlink(path.join(root, 'missing'), brokenAlias, process.platform === 'win32' ? 'junction' : 'dir');

    expect(() => assertTrustedTextMutationPolicy(path.join(workspace, 'ordinary.txt'), workspace, [
      path.join(brokenAlias, '.kodax', 'exec-policy.jsonc'),
    ])).toThrow(/protected KodaX state/);
  });

  portableIt('keeps every controlled text tool usable without consulting a failed shell provider', async () => {
    const failedShellPreparation = vi.fn(async () => {
      throw new Error('injected shell setup failure');
    });

    const target = path.join(root, 'hello.md');
    const host = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(),
      executionCwd: root,
      gitRoot: root,
      trustedTextMutationHost: host,
      shellSandbox: { prepare: failedShellPreparation },
    };

    await expect(toolWrite({ path: target, content: 'hello' }, ctx))
      .resolves.toContain('File created');
    await expect(toolEdit({
      path: target,
      old_string: 'hello',
      new_string: 'after',
    }, ctx)).resolves.toContain('File edited');
    await expect(toolMultiEdit({
      path: target,
      edits: [{ old_string: 'after', new_string: 'anchor' }],
    }, ctx)).resolves.toContain('File edited');
    await expect(toolInsertAfterAnchor({
      path: target,
      anchor: 'anchor',
      content: 'inserted',
    }, ctx)).resolves.toContain('Content inserted');
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('anchor\ninserted');
    await expect(toolUndo({}, ctx)).resolves.toContain('Restored');
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('anchor');
    expect(failedShellPreparation).not.toHaveBeenCalled();
  });

  portableIt('lets only one Runtime commit the same observed revision', async () => {
    const target = path.join(root, 'same.txt');
    await fs.writeFile(target, 'before', 'utf8');
    const first = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const second = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const observed = await first.snapshot({ path: target, createParentDirectories: false });

    const outcomes = await Promise.allSettled([
      first.commit({
        path: target,
        expectedRevision: observed.revision,
        content: 'first',
        createParentDirectories: false,
      }),
      second.commit({
        path: target,
        expectedRevision: observed.revision,
        content: 'second',
        createParentDirectories: false,
      }),
    ]);
    type Outcome = Awaited<ReturnType<typeof first.commit>>;
    const isWritten = (outcome: PromiseSettledResult<Outcome>) => (
      outcome.status === 'fulfilled' && outcome.value.status === 'written'
    );
    expect(outcomes.filter(isWritten)).toHaveLength(1);
    // The loser can begin while the winner is replacing the target, when its
    // path cannot be canonicalized for a moment. It must never be the writer.
    const others = outcomes.filter((outcome) => !isWritten(outcome));
    expect(others).toHaveLength(1);
    expect(others[0]?.status === 'fulfilled' ? others[0].value.status : String(others[0]?.reason))
      .toMatch(/^(stale|Error: Unable to canonicalize Runtime filesystem policy root)/);
  });

  portableIt('returns stale instead of overwriting a shell-side change before CAS', async () => {
    const target = path.join(root, 'shell-race.txt');
    await fs.writeFile(target, 'before', 'utf8');
    const host = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const observed = await host.snapshot({ path: target, createParentDirectories: false });
    await writeFromExternalProcess(target, 'shell-change');

    await expect(host.commit({
      path: target,
      expectedRevision: observed.revision,
      content: 'must-not-overwrite',
      createParentDirectories: false,
    })).resolves.toMatchObject({ status: 'stale' });
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('shell-change');
  });

  it('preserves a complete receipt when native durability is uncertain', () => {
    expect(_internalWindowsTextTransaction.requireWrittenOutcome(
      path.join(root, 'uncertain.txt'),
      'after',
      {
        status: 'committed_uncertain',
        slotId: 'slot:uncertain',
        preContent: 'before',
        preRevision: 'present:r1',
        postRevision: 'present:r2',
        abandonedLock: false,
        message: 'parent-directory durability could not be proven',
      },
    )).toEqual({
      status: 'committed_uncertain',
      before: {
        state: 'present',
        content: 'before',
        revision: 'present:r1',
        slot: 'slot:uncertain',
        canonicalPath: path.join(root, 'uncertain.txt'),
      },
      after: {
        state: 'present',
        content: 'after',
        revision: 'present:r2',
        slot: 'slot:uncertain',
        canonicalPath: path.join(root, 'uncertain.txt'),
      },
      recoveredAbandonedLock: false,
      reason: 'parent-directory durability could not be proven',
    });
  });

  it('rejects the pre-receipt native text protocol', () => {
    expect(() => _internalWindowsTextTransaction.validateNativeBinding({
      textTransactionProtocol: () => 3,
      TrustedTextTransactionRoot: class {
        constructor(_rootPath: string, _stateRoot?: string) {}
        async snapshot(): Promise<never> { throw new Error('not used'); }
        async commit(): Promise<never> { throw new Error('not used'); }
      },
    })).toThrow(/protocol 5/i);
  });

  portableIt('keeps the native undo receipt when an intervening shell write makes it stale', async () => {
    const target = path.join(root, 'undo-shell-race.txt');
    await fs.writeFile(target, 'before', 'utf8');
    const host = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const ctx: KodaXToolExecutionContext = {
      backups: new Map(),
      executionCwd: root,
      gitRoot: root,
      trustedTextMutationHost: host,
    };

    await expect(toolEdit({
      path: target,
      old_string: 'before',
      new_string: 'kodax-edit',
    }, ctx)).resolves.toContain('File edited');
    await writeFromExternalProcess(target, 'shell-change');

    await expect(toolUndo({}, ctx)).rejects.toMatchObject({
      name: 'KodaXTrustedTextMutationError',
      code: 'text_mutation_stale',
    });
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('shell-change');
    expect(ctx.backups.size).toBe(1);

    await fs.writeFile(target, 'kodax-edit', 'utf8');
    await expect(toolUndo({}, ctx)).resolves.toContain('Restored');
    await expect(fs.readFile(target, 'utf8')).resolves.toBe('before');
  });

  portableIt('rejects targets outside the Runtime roots before native I/O', async () => {
    const host = createTrustedTextMutationHost(
      () => [root],
      authorizeOrdinaryCanonicalTarget,
    );
    const outside = path.join(path.dirname(root), 'outside.txt');
    await expect(host.snapshot({
      path: outside,
      createParentDirectories: false,
    })).rejects.toMatchObject({
      name: 'KodaXTrustedTextMutationError',
      code: 'text_mutation_policy_denied',
    });
  });

  posixIt('reauthorizes a canonical receipt path below an aliased write root', async () => {
    const actualParent = path.join(root, 'actual-parent');
    const actualRoot = path.join(actualParent, 'work');
    const aliasParent = path.join(root, 'alias-parent');
    const aliasedRoot = path.join(aliasParent, 'work');
    await fs.mkdir(actualRoot, { recursive: true });
    await fs.symlink(actualParent, aliasParent, 'dir');
    const canonicalRoot = await fs.realpath(actualRoot);
    const canonicalTarget = path.join(canonicalRoot, 'receipt.txt');

    expect(_internalWindowsTextTransaction.authorizeTarget(canonicalTarget, [aliasedRoot])).toEqual({
      canonicalRoot,
      canonicalTarget,
    });
  });

  windowsIt('rejects UNC and device namespaces before any filesystem call', () => {
    const lstat = vi.spyOn(fsSync, 'lstatSync');
    const realpath = vi.spyOn(fsSync.realpathSync, 'native');

    expect(() => _internalWindowsTextTransaction.authorizeTarget(
      String.raw`\\server\share\hello.md`,
      [String.raw`\\server\share`],
    )).toThrow(/UNC|device/i);
    expect(() => _internalWindowsTextTransaction.authorizeTarget(
      String.raw`\\?\C:\work\hello.md`,
      [String.raw`C:\work`],
    )).toThrow(/UNC|device/i);
    expect(() => _internalWindowsTextTransaction.authorizeTarget(
      String.raw`C:\work\hello.md`,
      [String.raw`\\.\C:\work`],
    )).toThrow(/UNC|device/i);

    expect(lstat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
  });

  windowsIt('rechecks canonical policy when an authorized root moves under a sensitive directory', async () => {
    const initialContainer = path.join(root, 'initial');
    const sensitiveContainer = path.join(root, 'protected', '.git');
    const authorizedDirectory = path.join(initialContainer, 'authorized');
    const movedDirectory = path.join(sensitiveContainer, 'authorized');
    const alias = path.join(root, 'alias');
    await fs.mkdir(authorizedDirectory, { recursive: true });
    await fs.mkdir(sensitiveContainer, { recursive: true });
    await fs.symlink(initialContainer, alias, 'junction');

    const lexicalRoot = path.join(alias, 'authorized');
    const target = path.join(lexicalRoot, 'policy.txt');
    await fs.writeFile(target, 'before', 'utf8');
    const authorizedTargets: string[] = [];
    const host = createTrustedTextMutationHost(() => [lexicalRoot], (canonicalTarget) => {
      authorizedTargets.push(canonicalTarget);
      assertTrustedTextMutationPolicy(canonicalTarget, root);
    });
    const observed = await host.snapshot({ path: target, createParentDirectories: false });

    await fs.rename(authorizedDirectory, movedDirectory);
    await fs.unlink(alias);
    await fs.symlink(sensitiveContainer, alias, 'junction');

    await expect(host.commit({
      path: target,
      expectedRevision: observed.revision,
      content: 'must-not-write',
      createParentDirectories: false,
    })).rejects.toMatchObject({
      code: 'text_mutation_policy_denied',
    });
    await expect(fs.readFile(path.join(movedDirectory, 'policy.txt'), 'utf8')).resolves.toBe('before');
    expect(authorizedTargets.some((candidate) => (
      candidate.split(/[\\/]+/).some((component) => component.toLowerCase() === '.git')
    ))).toBe(true);
  });

  it('leaves approvable Agent Home files to the outer permission policy and refuses live Host state', () => {
    const agentHome = path.join(root, 'agent-home');
    vi.stubEnv('KODAX_HOME', agentHome);

    expect(() => assertTrustedTextMutationPolicy(path.join(agentHome, 'config.json')))
      .not.toThrow();
    expect(() => assertTrustedTextMutationPolicy(path.join(agentHome, 'runtime', 'daemon.json')))
      .toThrow(/live KodaX Host state/);
    expect(() => assertTrustedTextMutationPolicy(path.join(agentHome, 'memory-scopes', 'user.md')))
      .toThrow(/memory tool/);
  });

  it('protects an explicitly trusted project Exec Policy until the user approves that path', () => {
    const policyPath = path.join(root, '.kodax', 'exec-policy.jsonc');

    expect(() => assertTrustedTextMutationPolicy(policyPath, root, [policyPath]))
      .toThrow(/protected KodaX state/i);
    expect(() => assertTrustedTextMutationPolicy(policyPath, root, [policyPath], false, policyPath))
      .not.toThrow();
    expect(() => assertTrustedTextMutationPolicy(
      path.join(root, '.kodax', 'config.json'),
      root,
      [policyPath],
    )).not.toThrow();
  });
});

describe('trusted text native binding load failure', () => {
  let root = '';

  beforeEach(async () => {
    root = await createIntegrationTestRoot();
  });

  afterEach(async () => {
    vi.doUnmock('./windows-native-artifacts.js');
    vi.restoreAllMocks();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  // Reopening an object whose first dlopen failed has crashed old glibc
  // loaders (glibc 2.17 segfaulted on the next edit), so a failure is final.
  it('fails later mutations and the doctor probe closed without reopening the binding', async () => {
    const bytes = Buffer.from('not a native addon');
    const bindingDirectory = path.join(root, createHash('sha256').update(bytes).digest('hex'));
    const bindingPath = path.join(bindingDirectory, 'kodax-text-transaction.node');
    await fs.mkdir(bindingDirectory);
    await fs.writeFile(bindingPath, bytes);
    const workspace = path.join(root, 'workspace');
    await fs.mkdir(workspace);
    vi.resetModules();
    vi.doMock('./windows-native-artifacts.js', async (importOriginal) => ({
      ...await importOriginal<typeof import('./windows-native-artifacts.js')>(),
      resolveTrustedTextNativeArtifact: () => bindingPath,
    }));
    const dlopen = vi.spyOn(process, 'dlopen').mockImplementation(() => {
      throw new Error("/lib64/libc.so.6: version `GLIBC_2.28' not found");
    });
    const { createTrustedTextMutationHost, probeTrustedTextNativeBinding } = await import(
      './windows-text-transaction.js'
    );
    const host = createTrustedTextMutationHost(() => [workspace], authorizeOrdinaryCanonicalTarget);
    const target = path.join(workspace, 'notes.txt');

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(host.commit({
        path: target, expectedRevision: 'missing:0', content: 'after', createParentDirectories: false,
      })).rejects.toMatchObject({
        code: 'text_mutation_io_failed',
        message: expect.stringMatching(/not be retried.*GLIBC_2\.28/s),
      });
    }
    expect(probeTrustedTextNativeBinding()).toMatchObject({
      ready: false,
      error: expect.stringContaining('GLIBC_2.28'),
    });
    expect(dlopen).toHaveBeenCalledTimes(1);
    await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
