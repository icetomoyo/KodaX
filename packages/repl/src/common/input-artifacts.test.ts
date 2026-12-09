import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  preparePromptInputArtifacts,
  restorePromptInputArtifacts,
} from './input-artifacts.js';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('preparePromptInputArtifacts', () => {
  it('extracts quoted image refs into multimodal message content', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-');
    const imagePath = path.join(cwd, 'design shot.png');
    await writeFile(imagePath, 'fake-image');

    const prepared = preparePromptInputArtifacts(
      'Please review @"design shot.png" and explain the issue.',
      cwd,
    );

    expect(prepared.warnings).toEqual([]);
    expect(prepared.inputArtifacts).toEqual([
      expect.objectContaining({
        kind: 'image',
        path: imagePath,
        mediaType: 'image/png',
        source: 'user-inline',
      }),
    ]);
    expect(prepared.messageContent).toEqual([
      {
        type: 'text',
        // claudecode parity (2026-05-20): no `[Image #N]` anchor is emitted
        // into the user-message text. Models see pure user text + image
        // blocks appended in order. The double space at the `@path` site
        // is acceptable — models tokenize whitespace and treat it as a
        // single delimiter.
        text: 'Please review  and explain the issue.',
      },
      {
        type: 'image',
        path: imagePath,
        mediaType: 'image/png',
      },
    ]);
  });

  it('handles duplicate image refs by emitting a single artifact (no anchors)', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-');
    const imagePath = path.join(cwd, 'statusbar.png');
    await writeFile(imagePath, 'fake-image');

    const prepared = preparePromptInputArtifacts(
      'Compare @statusbar.png with @statusbar.png and summarize the difference.',
      cwd,
    );

    expect(prepared.warnings).toEqual([]);
    expect(prepared.inputArtifacts).toHaveLength(1);
    expect(prepared.messageContent).toEqual([
      {
        type: 'text',
        text: 'Compare  with  and summarize the difference.',
      },
      {
        type: 'image',
        path: imagePath,
        mediaType: 'image/png',
      },
    ]);
  });

  it('ignores non-image refs and emits warnings for missing images', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-');

    const prepared = preparePromptInputArtifacts(
      'Look at @README.md and @missing.png before continuing.',
      cwd,
    );

    expect(prepared.inputArtifacts).toEqual([]);
    expect(prepared.warnings).toEqual([
      `[Image input missing] missing.png was not found from ${cwd}.`,
    ]);
    expect(prepared.messageContent).toBe(
      'Look at @README.md and [Image unavailable] before continuing.',
    );
  });

  it('extracts unquoted and quoted allowlisted video refs into video input artifacts and blocks', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-video-');
    const mp4Path = path.join(cwd, 'demo.mp4');
    const webmPath = path.join(cwd, 'clip.webm');
    const movPath = path.join(cwd, 'my video.mov');
    await writeFile(mp4Path, 'fake-mp4');
    await writeFile(webmPath, 'fake-webm');
    await writeFile(movPath, 'fake-mov');

    const prepared = preparePromptInputArtifacts(
      'Compare @demo.mp4 and @clip.webm and @"my video.mov" carefully.',
      cwd,
    );

    expect(prepared.warnings).toEqual([]);
    expect(prepared.inputArtifacts).toEqual([
      {
        kind: 'video',
        path: mp4Path,
        mediaType: 'video/mp4',
        source: 'user-inline',
        description: 'Attached video demo.mp4',
      },
      {
        kind: 'video',
        path: webmPath,
        mediaType: 'video/webm',
        source: 'user-inline',
        description: 'Attached video clip.webm',
      },
      {
        kind: 'video',
        path: movPath,
        mediaType: 'video/quicktime',
        source: 'user-inline',
        description: 'Attached video my video.mov',
      },
    ]);
    expect(prepared.messageContent).toEqual([
      {
        type: 'text',
        text: 'Compare  and  and  carefully.',
      },
      {
        type: 'video',
        path: mp4Path,
        mediaType: 'video/mp4',
      },
      {
        type: 'video',
        path: webmPath,
        mediaType: 'video/webm',
      },
      {
        type: 'video',
        path: movPath,
        mediaType: 'video/quicktime',
      },
    ]);
  });

  it('recognizes all 10 allowlisted video extensions and never treats .ts/.mts/.cts as video', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-exts-');
    const videoCases: readonly [string, string][] = [
      ['a.mp4', 'video/mp4'],
      ['b.mpeg', 'video/mpeg'],
      ['c.mpg', 'video/mpeg'],
      ['d.mov', 'video/quicktime'],
      ['e.avi', 'video/x-msvideo'],
      ['f.flv', 'video/x-flv'],
      ['g.webm', 'video/webm'],
      ['h.wmv', 'video/x-ms-wmv'],
      ['i.3gp', 'video/3gpp'],
      ['j.3gpp', 'video/3gpp'],
    ];
    for (const [name] of videoCases) {
      await writeFile(path.join(cwd, name), 'fake-video');
    }
    for (const tsFile of ['index.ts', 'module.mts', 'common.cts']) {
      await writeFile(path.join(cwd, tsFile), 'export const x = 1;');
    }

    const prompt = [
      ...videoCases.map(([name]) => `@${name}`),
      '@index.ts',
      '@module.mts',
      '@common.cts',
    ].join(' ');
    const prepared = preparePromptInputArtifacts(prompt, cwd);

    expect(prepared.warnings).toEqual([]);
    expect(prepared.inputArtifacts).toHaveLength(10);
    expect(prepared.inputArtifacts.map((item) => [path.basename(item.path), item.kind, item.mediaType])).toEqual(
      videoCases.map(([name, mediaType]) => [name, 'video', mediaType]),
    );
    expect(prepared.promptText).toContain('@index.ts');
    expect(prepared.promptText).toContain('@module.mts');
    expect(prepared.promptText).toContain('@common.cts');
  });

  it('emits [Video unavailable] and warnings for missing or directory video paths', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-video-missing-');
    await mkdir(path.join(cwd, 'folder.mp4'));

    const prepared = preparePromptInputArtifacts(
      'Inspect @missing.mp4 and @folder.mp4 and @missing.mp4 again.',
      cwd,
    );

    expect(prepared.inputArtifacts).toEqual([]);
    expect(prepared.warnings).toEqual([
      `[Video input missing] missing.mp4 was not found from ${cwd}.`,
      '[Video input skipped] folder.mp4 is not a file.',
    ]);
    expect(prepared.messageContent).toBe(
      'Inspect [Video unavailable] and [Video unavailable] and [Video unavailable] again.',
    );
  });

  it('handles mixed image and video attachments together in order', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-mixed-');
    const imagePath = path.join(cwd, 'img.png');
    const videoPath = path.join(cwd, 'demo.mp4');
    await writeFile(imagePath, 'fake-png');
    await writeFile(videoPath, 'fake-mp4');

    const prepared = preparePromptInputArtifacts(
      'Check @img.png against @demo.mp4 and @demo.mp4 carefully.',
      cwd,
    );

    expect(prepared.warnings).toEqual([]);
    expect(prepared.inputArtifacts).toEqual([
      expect.objectContaining({ kind: 'image', path: imagePath, mediaType: 'image/png' }),
      expect.objectContaining({ kind: 'video', path: videoPath, mediaType: 'video/mp4' }),
    ]);
    expect(prepared.messageContent).toEqual([
      { type: 'text', text: 'Check  against  and  carefully.' },
      { type: 'image', path: imagePath, mediaType: 'image/png' },
      { type: 'video', path: videoPath, mediaType: 'video/mp4' },
    ]);
  });

  it('restores and re-parses recalled video artifacts cleanly', async () => {
    const cwd = await createTempDir('kodax-input-artifacts-restore-video-');
    const videoPath = path.join(cwd, 'recalled clip.mp4');
    const extensionlessVideoPath = path.join(cwd, 'captured-video');
    await writeFile(videoPath, 'fake-mp4');
    await writeFile(extensionlessVideoPath, 'fake-webm');

    const recalledArtifacts = [
      {
        kind: 'video' as const,
        path: videoPath,
        mediaType: 'video/mp4' as const,
        source: 'user-inline' as const,
        description: 'Attached video recalled clip.mp4',
      },
      {
        kind: 'video' as const,
        path: extensionlessVideoPath,
        mediaType: 'video/webm' as const,
        source: 'file-picker' as const,
        description: 'Captured clip',
      },
    ];

    const restored = restorePromptInputArtifacts('Review this recording', recalledArtifacts, cwd);
    expect(restored).toBe(`Review this recording @"${videoPath}" @"${extensionlessVideoPath}"`);
    // Restoring again does not duplicate already-referenced paths.
    expect(restorePromptInputArtifacts(restored, recalledArtifacts, cwd)).toBe(restored);

    const reparsed = preparePromptInputArtifacts(restored, cwd, recalledArtifacts);
    expect(reparsed.warnings).toEqual([]);
    expect(reparsed.inputArtifacts).toEqual(recalledArtifacts);
  });
});
