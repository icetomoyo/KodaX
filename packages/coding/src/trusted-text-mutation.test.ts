import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  assertTrustedTextMutationPolicy,
  KodaXTrustedTextMutationError,
  sessionReadOnlyRootRefusal,
} from './trusted-text-mutation.js';

describe('assertTrustedTextMutationPolicy readOnlyRoots', () => {
  let root: string;
  let projectRoot: string;
  let wikiDir: string;
  let siblingDir: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'kodax-trusted-text-ro-'));
    projectRoot = path.join(root, 'project');
    wikiDir = path.join(projectRoot, '.agent', 'wiki');
    siblingDir = path.join(projectRoot, '.agent', 'wiki-other');
    mkdirSync(wikiDir, { recursive: true });
    mkdirSync(siblingDir, { recursive: true });
    mkdirSync(path.join(projectRoot, 'src'), { recursive: true });
    writeFileSync(path.join(wikiDir, 'existing.md'), 'original\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([false, true] as const)(
    'hard-denies writes inside readOnlyRoots when fullAccess=%s and ignores approvedRequest',
    (fullAccess) => {
      const existingFile = path.join(wikiDir, 'existing.md');
      const newNestedFile = path.join(wikiDir, 'sub', 'new.md');

      for (const target of [existingFile, newNestedFile]) {
        expect(() => assertTrustedTextMutationPolicy(
          target,
          projectRoot,
          [],
          fullAccess,
          target,
          [wikiDir],
        )).toThrowError(KodaXTrustedTextMutationError);

        try {
          assertTrustedTextMutationPolicy(target, projectRoot, [], fullAccess, target, [wikiDir]);
        } catch (error: unknown) {
          expect(error).toBeInstanceOf(KodaXTrustedTextMutationError);
          const mutationError = error as KodaXTrustedTextMutationError;
          expect(mutationError.code).toBe('text_mutation_policy_denied');
          expect(mutationError.denialSource).toBe('runtime_integrity');
          expect(mutationError.matchedRule).toBe('session_read_only_root');
          expect(mutationError.message).toMatch(/read-only/i);
          expect(mutationError.remediation).toMatch(/readOnlyRoots/i);
        }
      }
    },
  );

  it('denies relative paths resolving into readOnlyRoots via executionCwd', () => {
    expect(() => assertTrustedTextMutationPolicy(
      path.join('.agent', 'wiki', 'existing.md'),
      projectRoot,
      [],
      true,
      undefined,
      [wikiDir],
    )).toThrowError(expect.objectContaining({
      code: 'text_mutation_policy_denied',
      matchedRule: 'session_read_only_root',
    }));
  });

  it('denies writes reaching readOnlyRoots through a directory symlink or junction', () => {
    const linkDir = path.join(projectRoot, 'wiki-link');
    symlinkSync(wikiDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const throughLinkExisting = path.join(linkDir, 'existing.md');
    const throughLinkNew = path.join(linkDir, 'created.md');

    for (const target of [throughLinkExisting, throughLinkNew]) {
      expect(() => assertTrustedTextMutationPolicy(
        target,
        projectRoot,
        [],
        true,
        target,
        [wikiDir],
      )).toThrowError(expect.objectContaining({
        code: 'text_mutation_policy_denied',
        denialSource: 'runtime_integrity',
        matchedRule: 'session_read_only_root',
      }));
    }
  });

  it('denies writes when readOnlyRoot itself is configured via a symlink alias', () => {
    const aliasRoot = path.join(root, 'wiki-alias');
    symlinkSync(wikiDir, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => assertTrustedTextMutationPolicy(
      path.join(wikiDir, 'existing.md'),
      projectRoot,
      [],
      true,
      undefined,
      [aliasRoot],
    )).toThrowError(expect.objectContaining({
      code: 'text_mutation_policy_denied',
      matchedRule: 'session_read_only_root',
    }));
  });

  it('fails closed when a configured readOnlyRoot cannot be resolved or target crosses a broken link', () => {
    const brokenRoot = path.join(root, 'broken-ro');
    symlinkSync(path.join(root, 'missing-target'), brokenRoot, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => assertTrustedTextMutationPolicy(
      path.join(projectRoot, 'src', 'ok.ts'),
      projectRoot,
      [],
      true,
      undefined,
      [brokenRoot],
    )).toThrowError(expect.objectContaining({
      code: 'text_mutation_policy_denied',
      matchedRule: 'session_read_only_root',
    }));

    const brokenTargetDir = path.join(projectRoot, 'broken-link');
    symlinkSync(path.join(wikiDir, 'missing-dir'), brokenTargetDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => assertTrustedTextMutationPolicy(
      path.join(brokenTargetDir, 'file.md'),
      projectRoot,
      [],
      true,
      undefined,
      [wikiDir],
    )).toThrowError(expect.objectContaining({
      code: 'text_mutation_policy_denied',
      matchedRule: 'session_read_only_root',
    }));
  });

  it('allows writes to sibling prefix directories and ordinary workspace files', () => {
    expect(() => assertTrustedTextMutationPolicy(
      path.join(siblingDir, 'ok.md'),
      projectRoot,
      [],
      false,
      undefined,
      [wikiDir],
    )).not.toThrow();
    expect(() => assertTrustedTextMutationPolicy(
      path.join(projectRoot, 'src', 'ok.ts'),
      projectRoot,
      [],
      true,
      undefined,
      [wikiDir],
    )).not.toThrow();
    expect(sessionReadOnlyRootRefusal(path.join(projectRoot, 'src', 'ok.ts'), projectRoot, [wikiDir])).toBeUndefined();
    expect(sessionReadOnlyRootRefusal(path.join(wikiDir, 'existing.md'), projectRoot, [])).toBeUndefined();
  });
});
