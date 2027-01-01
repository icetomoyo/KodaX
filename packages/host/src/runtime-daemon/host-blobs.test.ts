import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { addKodaXDiagnosticSink, type KodaXDiagnostic } from '@kodax-ai/agent';
import { sessionVisualMediaDirectory } from '@kodax-ai/agent/media';
import { afterEach, describe, expect, it } from 'vitest';

import { createHostBlobStore, type HostBlobLimits } from './host-blobs.js';

const LIMITS: HostBlobLimits = { blobChunkBytes: 4, maxBlobBytes: 16, blobQuotaBytes: 24 };

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map(home => rm(home, { recursive: true, force: true })));
});

async function store(limits: HostBlobLimits = LIMITS) {
  const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-blobs-'));
  homes.push(sessionsDir);
  return { sessionsDir, blobs: createHostBlobStore({ sessionsDir, limits }) };
}

function facts(text: string) {
  const bytes = Buffer.from(text);
  return { bytes, mediaType: 'image/png', byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Writes `bytes` from `from` on, one chunk at a time, as a client does. */
async function upload(blobs: ReturnType<typeof createHostBlobStore>, sessionId: string, blobId: string, bytes: Buffer, from = 0) {
  let received = from;
  while (received < bytes.length) {
    ({ received } = await blobs.write(sessionId, blobId, received, bytes.subarray(received, received + LIMITS.blobChunkBytes)));
  }
  return blobs.commit(sessionId, blobId);
}

describe('the blobs a Host keeps for its Sessions', () => {
  it('takes an upload in chunks, keeps it with the Session, and reads it back in chunks', async () => {
    const { sessionsDir, blobs } = await store();
    const image = facts('ten bytes!');

    const { blobId, received } = await blobs.begin('session-1', image);
    expect(received).toBe(0);
    const ref = await upload(blobs, 'session-1', blobId, image.bytes);
    expect(ref).toEqual({ blobId, mediaType: 'image/png', byteLength: 10, sha256: image.sha256 });

    const { path: file, mediaType } = await blobs.file('session-1', blobId);
    expect(mediaType).toBe('image/png');
    // Inside the Session's media directory, which goes with the Session.
    expect(path.relative(sessionVisualMediaDirectory(sessionsDir, 'session-1'), file).startsWith('..')).toBe(false);

    const first = await blobs.read('session-1', blobId, 0);
    expect(first).toMatchObject({ ref, data: Buffer.from('ten ') });
    const last = await blobs.read('session-1', blobId, 8);
    expect(last.data).toEqual(Buffer.from('s!'));
  });

  it('answers bytes the Session already holds as received, and resumes an upload where it stopped', async () => {
    const { blobs } = await store();
    const image = facts('ten bytes!');
    const { blobId } = await blobs.begin('session-1', image);
    await blobs.write('session-1', blobId, 0, image.bytes.subarray(0, 4));

    // The client lost its place: beginning again says where to go on from.
    expect(await blobs.begin('session-1', image)).toEqual({ blobId, received: 4 });
    await upload(blobs, 'session-1', blobId, image.bytes, 4);

    expect(await blobs.begin('session-1', image)).toEqual({ blobId, received: 10 });
    await expect(blobs.commit('session-1', blobId)).resolves.toMatchObject({ byteLength: 10 });
    // Another Session holds its own copy.
    expect(await blobs.begin('session-2', image)).toMatchObject({ received: 0 });
  });

  it('accepts a chunk again, and refuses one that skips ahead, runs past the length or is too big', async () => {
    const { blobs } = await store();
    const image = facts('ten bytes!');
    const { blobId } = await blobs.begin('session-1', image);
    await blobs.write('session-1', blobId, 0, image.bytes.subarray(0, 4));

    expect(await blobs.write('session-1', blobId, 0, image.bytes.subarray(0, 4))).toEqual({ received: 4 });
    await expect(blobs.write('session-1', blobId, 8, image.bytes.subarray(8)))
      .rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'blob_offset_mismatch' });
    await expect(blobs.write('session-1', blobId, 8, Buffer.from('abc')))
      .rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'blob_offset_mismatch' });
    await expect(blobs.write('session-1', blobId, 4, Buffer.from('12345')))
      .rejects.toMatchObject({ kodaxCode: 'limit_exceeded', reason: 'blob_chunk_too_large' });
    await blobs.write('session-1', blobId, 4, image.bytes.subarray(4, 8));
    await expect(blobs.write('session-1', blobId, 8, Buffer.from('abc')))
      .rejects.toMatchObject({ kodaxCode: 'invalid_params', reason: 'blob_too_long' });
    // An overlap writes only what the Host does not have yet.
    expect(await blobs.write('session-1', blobId, 6, image.bytes.subarray(6, 10))).toEqual({ received: 10 });
    await expect(blobs.commit('session-1', blobId)).resolves.toMatchObject({ sha256: image.sha256 });
  });

  it('ends an upload whose bytes do not match, and keeps one that is not finished', async () => {
    const { blobs } = await store();
    const image = facts('ten bytes!');
    const { blobId } = await blobs.begin('session-1', image);
    await blobs.write('session-1', blobId, 0, Buffer.from('ten '));
    await expect(blobs.commit('session-1', blobId)).rejects.toMatchObject({ kodaxCode: 'invalid_state', reason: 'blob_incomplete' });

    await expect(upload(blobs, 'session-1', blobId, Buffer.from('ten BYTES!'), 4)).rejects.toMatchObject({ kodaxCode: 'invalid_params', reason: 'blob_hash_mismatch' });
    expect(await blobs.begin('session-1', image)).toEqual({ blobId, received: 0 });
  }, 10_000);

  it('refuses a blob over the size limit, and one that would pass the quota of all Sessions together', async () => {
    const { blobs } = await store();
    await expect(blobs.begin('session-1', facts('seventeen bytes!!'))).rejects.toMatchObject({
      kodaxCode: 'limit_exceeded', reason: 'blob_too_large',
    });
    const first = facts('sixteen bytes!!!');
    await upload(blobs, 'session-1', (await blobs.begin('session-1', first)).blobId, first.bytes);
    // An open upload counts at the length it declared.
    await blobs.begin('session-2', facts('four'));
    await expect(blobs.begin('session-3', facts('five!'))).rejects.toMatchObject({
      kodaxCode: 'limit_exceeded', reason: 'blob_quota_exceeded',
    });
    // Bytes already held cost nothing more.
    await expect(blobs.begin('session-1', first)).resolves.toMatchObject({ received: 16 });
  });

  it('knows nothing of a blob another Session holds, or one never uploaded', async () => {
    const { blobs } = await store();
    const image = facts('ten bytes!');
    const { blobId } = await blobs.begin('session-1', image);
    await expect(blobs.file('session-1', blobId)).rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'blob_not_found' });
    const ref = await upload(blobs, 'session-1', blobId, image.bytes);

    for (const attempt of [
      () => blobs.file('session-2', ref.blobId),
      () => blobs.read('session-2', ref.blobId, 0),
      () => blobs.write('session-2', ref.blobId, 0, image.bytes.subarray(0, 4)),
      () => blobs.commit('session-1', 'b_nope'),
      () => blobs.read('session-1', '../../etc/passwd', 0),
    ]) await expect(attempt()).rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'blob_not_found' });
    await expect(blobs.read('session-1', ref.blobId, 11)).rejects.toMatchObject({ kodaxCode: 'invalid_params' });
  });

  it('removes uploads left unfinished and blobs left unused for a day, and keeps what was used since', async () => {
    const { sessionsDir, blobs } = await store({ ...LIMITS, blobQuotaBytes: 1024 });
    const committed = async (text: string) => {
      const blob = facts(text);
      return upload(blobs, 'session-1', (await blobs.begin('session-1', blob)).blobId, blob.bytes);
    };
    const unused = await committed('idle');
    const read = await committed('read');
    const submitted = await committed('sent');
    const begun = await committed('again');
    const stale = facts('stale');
    const { blobId } = await blobs.begin('session-1', stale);
    await blobs.begin('session-2', facts('fresh'));
    const directory = path.join(sessionVisualMediaDirectory(sessionsDir, 'session-1'), 'blobs');
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const name of await readdir(directory)) await utimes(path.join(directory, name), dayAgo, dayAgo);
    await blobs.read('session-1', read.blobId, 0);
    await blobs.file('session-1', submitted.blobId);
    await blobs.begin('session-1', facts('again'));

    expect(await blobs.sweep()).toBe(2);
    expect(await blobs.begin('session-1', stale)).toEqual({ blobId, received: 0 });
    expect(await blobs.begin('session-1', facts('idle'))).toEqual({ blobId: unused.blobId, received: 0 });
    for (const kept of [read, submitted, begun]) {
      await expect(blobs.file('session-1', kept.blobId)).resolves.toMatchObject({ mediaType: 'image/png' });
    }
    expect((await stat(directory)).isDirectory()).toBe(true);
  });

  it('isolates ephemeral blobs from durable blobs, sweeps expired orphans while sparing live references, and purges all on startup/shutdown', async () => {
    const referenced = new Set<string>();
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-ephemeral-blobs-'));
    homes.push(sessionsDir);
    const blobs = createHostBlobStore({
      sessionsDir,
      limits: { ...LIMITS, blobQuotaBytes: 4096 },
      unusedEphemeralBlobMs: 1_000,
      isEphemeralReferenced: (sessionId, blobId) => referenced.has(`${sessionId}:${blobId}`),
    });

    // Reject non-image ephemeral uploads.
    await expect(blobs.begin('session-1', {
      mediaType: 'application/pdf',
      byteLength: 4,
      sha256: facts('pdf!').sha256,
      ephemeral: true,
    })).rejects.toMatchObject({ kodaxCode: 'invalid_params', reason: 'attachment_not_image' });

    // Same bytes uploaded as durable AND ephemeral get isolated IDs and directories.
    const same = facts('same bytes');
    const durableBegin = await blobs.begin('session-1', same);
    const ephemeralBegin = await blobs.begin('session-1', { ...same, ephemeral: true });
    expect(durableBegin.blobId).toMatch(/^b_/);
    expect(ephemeralBegin.blobId).toMatch(/^be_/);
    expect(durableBegin.blobId).not.toBe(ephemeralBegin.blobId);

    await upload(blobs, 'session-1', durableBegin.blobId, same.bytes);
    await upload(blobs, 'session-1', ephemeralBegin.blobId, same.bytes);
    const durableFile = await blobs.file('session-1', durableBegin.blobId);
    const ephemeralFile = await blobs.file('session-1', ephemeralBegin.blobId);
    expect(durableFile.ephemeral).toBe(false);
    expect(ephemeralFile.ephemeral).toBe(true);
    expect(durableFile.path).not.toBe(ephemeralFile.path);

    // Removing the ephemeral copy leaves the durable copy intact.
    expect(await blobs.removeEphemeral('session-1', ephemeralBegin.blobId)).toBe(true);
    await expect(blobs.file('session-1', ephemeralBegin.blobId)).rejects.toMatchObject({ kodaxCode: 'not_found' });
    await expect(blobs.file('session-1', durableBegin.blobId)).resolves.toMatchObject({ ephemeral: false });

    // Sweep removes expired unreferenced ephemeral blobs & abandoned .part uploads while sparing live references.
    const live = facts('live-img!');
    const orphan = facts('orphan-im');
    const abandoned = facts('part-only');
    const liveBegin = await blobs.begin('session-1', { ...live, ephemeral: true });
    const orphanBegin = await blobs.begin('session-1', { ...orphan, ephemeral: true });
    const abandonedBegin = await blobs.begin('session-1', { ...abandoned, ephemeral: true });
    await upload(blobs, 'session-1', liveBegin.blobId, live.bytes);
    await upload(blobs, 'session-1', orphanBegin.blobId, orphan.bytes);
    await blobs.write('session-1', abandonedBegin.blobId, 0, abandoned.bytes.subarray(0, 4));
    referenced.add(`session-1:${liveBegin.blobId}`);

    const ephemeralDir = path.join(sessionVisualMediaDirectory(sessionsDir, 'session-1'), 'ephemeral');
    const expired = new Date(Date.now() - 60_000);
    for (const name of await readdir(ephemeralDir)) {
      await utimes(path.join(ephemeralDir, name), expired, expired);
    }

    expect(await blobs.sweep()).toBe(2);
    await expect(blobs.file('session-1', liveBegin.blobId)).resolves.toMatchObject({ ephemeral: true });
    await expect(blobs.file('session-1', orphanBegin.blobId)).rejects.toMatchObject({ kodaxCode: 'not_found' });
    expect(await blobs.begin('session-1', { ...abandoned, ephemeral: true })).toMatchObject({ received: 0 });

    // purgeAllEphemeral clears every ephemeral blob (live + recreated abandoned.part) while preserving durable blobs.
    expect(await blobs.purgeAllEphemeral()).toBe(2);
    await expect(blobs.file('session-1', liveBegin.blobId)).rejects.toMatchObject({ kodaxCode: 'not_found' });
    await expect(blobs.file('session-1', durableBegin.blobId)).resolves.toMatchObject({ ephemeral: false });
  });

  it('sweepEphemeral cleans expired unreferenced ephemeral blobs without touching durable blobs', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-ephemeral-sweep-only-'));
    homes.push(sessionsDir);
    const blobs = createHostBlobStore({
      sessionsDir,
      limits: { ...LIMITS, blobQuotaBytes: 4096 },
      unusedEphemeralBlobMs: 1_000,
    });

    const durable = facts('durable!!');
    const eph = facts('ephemeral');
    const dBegin = await blobs.begin('session-1', durable);
    const eBegin = await blobs.begin('session-1', { ...eph, ephemeral: true });
    await upload(blobs, 'session-1', dBegin.blobId, durable.bytes);
    await upload(blobs, 'session-1', eBegin.blobId, eph.bytes);

    const mediaDir = sessionVisualMediaDirectory(sessionsDir, 'session-1');
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const sub of ['blobs', 'ephemeral']) {
      const dir = path.join(mediaDir, sub);
      for (const name of await readdir(dir)) {
        await utimes(path.join(dir, name), dayAgo, dayAgo);
      }
    }

    expect(await blobs.sweepEphemeral()).toBe(1);
    await expect(blobs.file('session-1', eBegin.blobId)).rejects.toMatchObject({ kodaxCode: 'not_found' });
    await expect(blobs.file('session-1', dBegin.blobId)).resolves.toMatchObject({ ephemeral: false });
  });

  it('preserves metadata if data deletion fails and self-heals orphaned data files on repeated blob.begin + commit', async () => {
    const { sessionsDir, blobs } = await store({ ...LIMITS, blobQuotaBytes: 4096 });
    const img = facts('same-frame');
    const first = await blobs.begin('session-1', { ...img, ephemeral: true });
    await upload(blobs, 'session-1', first.blobId, img.bytes);

    const ephDir = path.join(sessionVisualMediaDirectory(sessionsDir, 'session-1'), 'ephemeral');
    const dataPath = path.join(ephDir, img.sha256);
    const metaPath = `${dataPath}.json`;

    // 1. If data deletion fails (simulated by an undeletable directory at dataPath), metadata is NOT deleted first.
    await rm(dataPath, { force: true });
    await mkdir(dataPath);
    await expect(blobs.removeEphemeral('session-1', first.blobId)).rejects.toThrow();
    expect((await stat(metaPath)).isFile()).toBe(true);
    await rm(dataPath, { recursive: true, force: true });
    await writeFile(dataPath, img.bytes);

    // 2. If metadata was somehow lost while intact data survives, blob.begin self-heals metadata so commit succeeds.
    await rm(metaPath, { force: true });
    const healed = await blobs.begin('session-1', { ...img, ephemeral: true });
    expect(healed).toEqual({ blobId: first.blobId, received: img.byteLength });
    await expect(blobs.commit('session-1', first.blobId)).resolves.toMatchObject({
      blobId: first.blobId,
      sha256: img.sha256,
    });

    // 3. If metadata was lost AND surviving data is corrupted, blob.begin resets cleanly to received: 0.
    await rm(metaPath, { force: true });
    await writeFile(dataPath, Buffer.from('corrupt'));
    const reset = await blobs.begin('session-1', { ...img, ephemeral: true });
    expect(reset).toEqual({ blobId: first.blobId, received: 0 });
    await expect(upload(blobs, 'session-1', first.blobId, img.bytes)).resolves.toMatchObject({
      blobId: first.blobId,
      sha256: img.sha256,
    });
  });

  it('isolates per-file deletion failures during sweepEphemeral and purgeAllEphemeral without leaking paths or SHA-256 in diagnostics', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-ephemeral-isolation-'));
    homes.push(sessionsDir);
    const blobs = createHostBlobStore({
      sessionsDir,
      limits: { ...LIMITS, blobQuotaBytes: Number.MAX_SAFE_INTEGER },
      unusedEphemeralBlobMs: 1_000,
    });

    const a = facts('frame-aaa');
    const b = facts('frame-bbb');
    const c = facts('frame-ccc');
    const [ba, bb, bc] = await Promise.all([
      blobs.begin('session-1', { ...a, ephemeral: true }),
      blobs.begin('session-1', { ...b, ephemeral: true }),
      blobs.begin('session-1', { ...c, ephemeral: true }),
    ]);
    await upload(blobs, 'session-1', ba.blobId, a.bytes);
    await upload(blobs, 'session-1', bb.blobId, b.bytes);
    await upload(blobs, 'session-1', bc.blobId, c.bytes);

    const ephDir = path.join(sessionVisualMediaDirectory(sessionsDir, 'session-1'), 'ephemeral');
    // The fake directory can itself consume 4096 bytes on Linux, so leave quota unrestricted here.
    // Pick the lexicographically first data file to simulate a stuck/EBUSY file blocking the start of readdir.
    const sortedShas = [a.sha256, b.sha256, c.sha256].sort();
    const stuckSha = sortedShas[0]!;
    const stuckPath = path.join(ephDir, stuckSha);
    await rm(stuckPath, { force: true });
    await mkdir(stuckPath);

    const expired = new Date(Date.now() - 60_000);
    for (const name of await readdir(ephDir)) {
      await utimes(path.join(ephDir, name), expired, expired);
    }

    const diagnostics: KodaXDiagnostic[] = [];
    const restore = addKodaXDiagnosticSink((diag) => { diagnostics.push(diag); });
    try {
      // Sweep MUST still delete the other 2 expired blobs instead of aborting on the first failure.
      expect(await blobs.sweepEphemeral()).toBe(2);
      const remaining = (await readdir(ephDir)).filter((n) => !n.endsWith('.json'));
      expect(remaining).toEqual([stuckSha]);

      // Diagnostic MUST be emitted AND must never leak filesystem path or blob SHA-256.
      const sweepDiags = diagnostics.filter((d) => d.source === 'runtime.ephemeral-blobs' && d.level === 'warn');
      expect(sweepDiags.length).toBeGreaterThanOrEqual(1);
      const serialized = JSON.stringify(sweepDiags);
      expect(serialized).toContain('sweep_ephemeral');
      expect(serialized).not.toContain(stuckSha);
      expect(serialized).not.toContain(sessionsDir);
      expect(serialized).not.toContain(stuckPath);

      // purgeAllEphemeral also isolates failures across remaining files without leaking paths/hashes.
      const d = facts('frame-ddd');
      const bd = await blobs.begin('session-1', { ...d, ephemeral: true });
      await upload(blobs, 'session-1', bd.blobId, d.bytes);
      diagnostics.length = 0;
      expect(await blobs.purgeAllEphemeral()).toBe(1);
      await expect(blobs.file('session-1', bd.blobId)).rejects.toMatchObject({ kodaxCode: 'not_found' });
      const purgeDiags = diagnostics.filter((d) => d.source === 'runtime.ephemeral-blobs' && d.level === 'warn');
      expect(purgeDiags.length).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(purgeDiags)).not.toContain(stuckSha);
      expect(JSON.stringify(purgeDiags)).not.toContain(sessionsDir);
    } finally {
      restore();
      await rm(stuckPath, { recursive: true, force: true });
    }
  });

  it('preserves metadata and quota accounting when purgeAllEphemeral fails to delete an in-progress .part file, while removing true orphan .json files', async () => {
    const sessionsDir = await mkdtemp(path.join(tmpdir(), 'kodax-ephemeral-purge-quota-'));
    homes.push(sessionsDir);
    // Quota = 16 bytes; a 12-byte stuck .part leaves only 4 bytes free.
    const blobs = createHostBlobStore({
      sessionsDir,
      limits: { blobChunkBytes: 4, maxBlobBytes: 16, blobQuotaBytes: 16 },
    });

    const partial = facts('twelve-bytes');
    const began = await blobs.begin('session-1', { ...partial, ephemeral: true });
    expect(began.received).toBe(0);

    const ephDir = path.join(sessionVisualMediaDirectory(sessionsDir, 'session-1'), 'ephemeral');
    const partPath = path.join(ephDir, `${partial.sha256}.part`);
    const metaPath = path.join(ephDir, `${partial.sha256}.json`);
    const orphanMetaPath = path.join(ephDir, `${'0'.repeat(64)}.json`);
    await writeFile(orphanMetaPath, JSON.stringify({ mediaType: 'image/png', byteLength: 4, sessionId: 'session-1' }));

    // Replace .part with an undeletable directory to simulate Windows EBUSY during startup purge.
    await rm(partPath, { force: true });
    await mkdir(partPath);
    try {
      await blobs.purgeAllEphemeral();
      // Stuck .part's metadata MUST survive, while the truly orphaned .json is cleaned up.
      expect((await stat(metaPath)).isFile()).toBe(true);
      await expect(stat(orphanMetaPath)).rejects.toMatchObject({ code: 'ENOENT' });

      // Quota accounting MUST still count the 12-byte stuck .part -> a new 5-byte upload exceeds 16-byte quota.
      await expect(blobs.begin('session-1', { ...facts('five!'), ephemeral: true }))
        .rejects.toMatchObject({ kodaxCode: 'limit_exceeded', reason: 'blob_quota_exceeded' });
    } finally {
      await rm(partPath, { recursive: true, force: true });
    }
  });
});
