import fs from 'node:fs/promises';
import { readFileSync, unlinkSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import iconv from 'iconv-lite';
import { setAgentConfigHome } from '@kodax-ai/agent';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BASH_CAPTURE_COMPLETE_MARKER,
  BASH_CAPTURE_INCOMPLETE_MARKER,
  appendBashOutputChunk,
  createBashOutputCollector,
  decodeBashOutputBuffer,
  disposeBashOutputCollector,
  finishBashOutputCollector,
  finishBashOutputRecovery,
  readBashCaptureArtifact,
  startBashOutputRecovery,
} from './bash-output-collector.js';
import { TOOL_OUTPUT_DIR_ENV } from './truncate.js';

describe('Bash output collector', () => {
  const tempPaths: string[] = [];

  afterEach(async () => {
    delete process.env[TOOL_OUTPUT_DIR_ENV];
    setAgentConfigHome(undefined);
    await Promise.all(
      tempPaths.splice(0).map((entry) => fs.rm(entry, { recursive: true, force: true })),
    );
  });

  it('drains the asynchronous spool before returning a sealed result', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-async-spool-'));
    tempPaths.push(root);
    const collector = createBashOutputCollector({ configHome: root, spoolThresholdBytes: 1 });
    for (let n = 0; n < 32; n++) appendBashOutputChunk(collector, Buffer.alloc(65536, n));
    const result = finishBashOutputCollector(collector);
    expect(result).toBeInstanceOf(Promise);
    expect((await result).length).toBe(32 * 65536);
  });

  it('returns an explicit recoverable marker instead of throwing when a spool cannot be read', async () => {
    const collector = createBashOutputCollector();
    const missingSpool = join(process.cwd(), `missing-bash-spool-${Date.now()}.output`);
    collector.spoolPath = missingSpool;
    collector.chunks = [Buffer.from('captured-suffix', 'utf-8')];
    collector.memoryBytes = collector.chunks[0]?.length ?? 0;

    const output = (await finishBashOutputCollector(collector)).toString('utf-8');

    expect(output).toContain(BASH_CAPTURE_INCOMPLETE_MARKER);
    expect(output).toContain(missingSpool);
    expect(output).toContain('captured-suffix');
    await disposeBashOutputCollector(collector);
  });

  it('keeps accepting chunks after capture is promoted to a recovery artifact', async () => {
    const collector = createBashOutputCollector();
    appendBashOutputChunk(collector, Buffer.from('before-deadline\n'));
    const recoveryPath = await startBashOutputRecovery(collector);

    appendBashOutputChunk(collector, Buffer.from('after-deadline\n'));
    expect(await finishBashOutputRecovery(collector)).toBe(true);

    const recovered = readFileSync(recoveryPath, 'utf-8');
    expect(recovered).toContain('before-deadline');
    expect(recovered).toContain('after-deadline');
    expect(recovered).toContain(BASH_CAPTURE_COMPLETE_MARKER);
    await disposeBashOutputCollector(collector);
    unlinkSync(recoveryPath);
  });

  it('spools recovery files under explicit configHome rather than global agent home', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-collector-home-'));
    tempPaths.push(root);
    const explicitHome = join(root, 'explicit-home');
    const globalHome = join(root, 'global-home');
    setAgentConfigHome(globalHome);

    const collector = createBashOutputCollector({
      spoolThresholdBytes: 16,
      configHome: explicitHome,
    });
    appendBashOutputChunk(collector, Buffer.from('0123456789abcdef0123456789'));
    const recoveryPath = await startBashOutputRecovery(collector);
    expect(await finishBashOutputRecovery(collector)).toBe(true);
    await disposeBashOutputCollector(collector);

    expect(path.dirname(recoveryPath)).toBe(join(explicitHome, 'tool-results', 'bash-capture'));
    await expect(readBashCaptureArtifact(recoveryPath)).resolves.toEqual({
      content: '0123456789abcdef0123456789',
      complete: true,
    });
  });

  it('spools recovery files into session-scoped bash-capture subdir when sessionId is provided', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-collector-session-'));
    tempPaths.push(root);
    const explicitHome = join(root, 'home');

    const collector = createBashOutputCollector({
      spoolThresholdBytes: 8,
      configHome: explicitHome,
      sessionId: 'sess-42',
    });
    appendBashOutputChunk(collector, Buffer.from('session-scoped-bash-payload'));
    const recoveryPath = await startBashOutputRecovery(collector);
    expect(await finishBashOutputRecovery(collector)).toBe(true);
    await disposeBashOutputCollector(collector);

    expect(path.dirname(recoveryPath)).toBe(join(explicitHome, 'tool-results', 'sess-42', 'bash-capture'));
    await expect(readBashCaptureArtifact(recoveryPath)).resolves.toEqual({
      content: 'session-scoped-bash-payload',
      complete: true,
    });
  });

  it('reads a sealed artifact as UTF-8 even when the body carries replacement characters', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-sealed-utf8-'));
    tempPaths.push(root);
    // A sealed body is already UTF-8; a lone U+FFFD from transcoding must not
    // send the whole file back through the GBK fallback.
    const body = '构建完成 � 警告\n';
    const artifactPath = join(root, 'kodax-bash-sealed.txt');
    await fs.writeFile(artifactPath, Buffer.concat([
      Buffer.from(body, 'utf-8'),
      Buffer.from(`\n[${BASH_CAPTURE_COMPLETE_MARKER}]\n`, 'utf-8'),
    ]));

    await expect(readBashCaptureArtifact(artifactPath)).resolves.toEqual({
      content: body,
      complete: true,
    });
  });

  it('reads sealed capture artifacts with the internal seal stripped while preserving body text', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-read-artifact-'));
    tempPaths.push(root);
    const configHome = join(root, 'home');

    const bodyWithLiteralMarker = `line-1\n[${BASH_CAPTURE_COMPLETE_MARKER}]\nline-2\n`;
    const collector = createBashOutputCollector({ configHome });
    appendBashOutputChunk(collector, Buffer.from(bodyWithLiteralMarker, 'utf-8'));
    const artifactPath = await startBashOutputRecovery(collector);
    expect(await finishBashOutputRecovery(collector)).toBe(true);
    await disposeBashOutputCollector(collector);

    await expect(readBashCaptureArtifact(artifactPath)).resolves.toEqual({
      content: bodyWithLiteralMarker,
      complete: true,
    });

    const emptyCollector = createBashOutputCollector({ configHome });
    const emptyPath = await startBashOutputRecovery(emptyCollector);
    expect(await finishBashOutputRecovery(emptyCollector)).toBe(true);
    await disposeBashOutputCollector(emptyCollector);

    await expect(readBashCaptureArtifact(emptyPath)).resolves.toEqual({
      content: '',
      complete: true,
    });
  });

  it('reports complete=false when an artifact is unsealed or truncated', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-unsealed-'));
    tempPaths.push(root);
    const configHome = join(root, 'home');

    const collector = createBashOutputCollector({ configHome });
    appendBashOutputChunk(
      collector,
      Buffer.from(`partial\n[${BASH_CAPTURE_COMPLETE_MARKER}]\nstill-streaming`, 'utf-8'),
    );
    const artifactPath = await startBashOutputRecovery(collector);

    await expect(readBashCaptureArtifact(artifactPath)).resolves.toEqual({
      content: `partial\n[${BASH_CAPTURE_COMPLETE_MARKER}]\nstill-streaming`,
      complete: false,
    });

    await disposeBashOutputCollector(collector);
  });

  it('preserves valid multi-byte UTF-8 characters split across chunk boundaries without fallback', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-utf8-split-'));
    tempPaths.push(root);
    const configHome = join(root, 'home');
    const text = '前缀-你好世界-🚀-后缀\n';
    const utf8Bytes = Buffer.from(text, 'utf-8');

    const collector = createBashOutputCollector({
      spoolThresholdBytes: 4,
      configHome,
    });
    // Feed 1 byte at a time so every multi-byte UTF-8 character straddles chunk boundaries.
    for (let index = 0; index < utf8Bytes.length; index += 1) {
      appendBashOutputChunk(collector, utf8Bytes.subarray(index, index + 1));
    }
    const artifactPath = await startBashOutputRecovery(collector);
    expect(await finishBashOutputRecovery(collector)).toBe(true);
    await disposeBashOutputCollector(collector);

    const rawOnDisk = await fs.readFile(artifactPath, 'utf-8');
    expect(rawOnDisk).toBe(`${text}\n[${BASH_CAPTURE_COMPLETE_MARKER}]\n`);
    await expect(readBashCaptureArtifact(artifactPath)).resolves.toEqual({
      content: text,
      complete: true,
    });
  });

  it.runIf(process.platform === 'win32')(
    'normalizes Windows GBK spooled output to UTF-8 on disk matching inline decoding',
    async () => {
      const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-gbk-spool-'));
      tempPaths.push(root);
      const configHome = join(root, 'home');

      // Construct an input > 64KB where:
      // 1. An ASCII prefix immediately triggers spooling before any GBK bytes arrive,
      // 2. A 2-byte GBK char sits directly across the 64KB (65536-byte) streaming boundary,
      // 3. Another GBK char is split across consecutive appendBashOutputChunk calls.
      const prefix = 'A'.repeat(65_535);
      const chineseText = '你好世界，Windows GBK 溢出落盘编码一致性测试！\n';
      const expectedText = `${prefix}${chineseText}`;
      const gbkBytes = iconv.encode(expectedText, 'gbk');

      // Confirm inline decode baseline matches expectedText.
      expect(decodeBashOutputBuffer(gbkBytes)).toEqual({
        text: expectedText,
        encodingFallback: true,
      });

      const collector = createBashOutputCollector({
        spoolThresholdBytes: 1024,
        configHome,
      });
      // Chunk 1: pure ASCII > spoolThresholdBytes (spools before GBK is seen)
      appendBashOutputChunk(collector, gbkBytes.subarray(0, 4096));
      // Chunk 2: remaining prefix + first byte of first GBK char (offset 65535..65536)
      appendBashOutputChunk(collector, gbkBytes.subarray(4096, 65_536));
      // Chunk 3: second byte of first GBK char + rest of GBK payload
      appendBashOutputChunk(collector, gbkBytes.subarray(65_536));

      const artifactPath = await startBashOutputRecovery(collector);
      expect(await finishBashOutputRecovery(collector)).toBe(true);
      await disposeBashOutputCollector(collector);

      // File on disk must itself be valid UTF-8 (no U+FFFD replacement chars).
      const onDiskUtf8 = await fs.readFile(artifactPath, 'utf-8');
      expect(onDiskUtf8).not.toContain('\uFFFD');
      expect(onDiskUtf8).toBe(`${expectedText}\n[${BASH_CAPTURE_COMPLETE_MARKER}]\n`);

      // Official reader strips seal and returns identical UTF-8 content.
      await expect(readBashCaptureArtifact(artifactPath)).resolves.toEqual({
        content: expectedText,
        complete: true,
      });
    },
  );

  it('reads combined clean stdout and stderr from a bash-recovery-manifest artifact in the same directory', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-manifest-read-'));
    tempPaths.push(root);
    const configHome = join(root, 'home');

    const stdoutCollector = createBashOutputCollector({ spoolThresholdBytes: 4, configHome });
    const stderrCollector = createBashOutputCollector({ spoolThresholdBytes: 4, configHome });
    appendBashOutputChunk(stdoutCollector, Buffer.from('stdout-body-line\n', 'utf-8'));
    appendBashOutputChunk(stderrCollector, Buffer.from('stderr-body-line\n', 'utf-8'));
    const stdoutPath = await startBashOutputRecovery(stdoutCollector);
    const stderrPath = await startBashOutputRecovery(stderrCollector);
    expect(await finishBashOutputRecovery(stdoutCollector)).toBe(true);
    expect(await finishBashOutputRecovery(stderrCollector)).toBe(true);
    await disposeBashOutputCollector(stdoutCollector);
    await disposeBashOutputCollector(stderrCollector);

    const manifestPath = join(configHome, 'tool-results', 'bash-recovery-manifest-test.txt');
    await fs.writeFile(manifestPath, [
      'Command: test-cmd',
      'Exit: 0',
      `stdout recovery: ${stdoutPath}`,
      `stderr recovery: ${stderrPath}`,
      'Both artifacts are sealed with KODAX_CAPTURE_COMPLETE.',
    ].join('\n'), 'utf-8');

    await expect(readBashCaptureArtifact(manifestPath)).resolves.toEqual({
      content: 'stdout-body-line\n\n[stderr]\nstderr-body-line\n',
      complete: true,
    });
  });

  it('does not follow manifest paths outside the manifest directory', async () => {
    const root = await fs.mkdtemp(join(os.tmpdir(), 'kodax-bash-manifest-guard-'));
    tempPaths.push(root);
    const outsideSecret = join(root, 'secret.txt');
    await fs.writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE', 'utf-8');

    const manifestDir = join(root, 'tool-results');
    await fs.mkdir(manifestDir, { recursive: true });
    const manifestPath = join(manifestDir, 'bash-recovery-manifest-escape.txt');
    const rawManifest = [
      'Command: fake',
      'Exit: 0',
      `stdout recovery: ${outsideSecret}`,
      `stderr recovery: ${outsideSecret}`,
    ].join('\n');
    await fs.writeFile(manifestPath, rawManifest, 'utf-8');

    const result = await readBashCaptureArtifact(manifestPath);
    expect(result.complete).toBe(false);
    expect(result.content).not.toContain('TOP_SECRET_OUTSIDE');

    // Sibling session's bash-capture directory must also be rejected.
    const otherSessionCaptureDir = join(root, 'tool-results', 'sess-other', 'bash-capture');
    await fs.mkdir(otherSessionCaptureDir, { recursive: true });
    const otherCapture = join(otherSessionCaptureDir, 'kodax-bash-sibling.txt');
    await fs.writeFile(otherCapture, `SIBLING_SECRET\n[${BASH_CAPTURE_COMPLETE_MARKER}]\n`, 'utf-8');
    const sessAManifestDir = join(root, 'tool-results', 'sess-a');
    await fs.mkdir(sessAManifestDir, { recursive: true });
    const sessAManifest = join(sessAManifestDir, 'bash-recovery-manifest-cross.txt');
    await fs.writeFile(sessAManifest, `stdout recovery: ${otherCapture}\n`, 'utf-8');

    const crossResult = await readBashCaptureArtifact(sessAManifest);
    expect(crossResult.complete).toBe(false);
    expect(crossResult.content).not.toContain('SIBLING_SECRET');
  });
});
