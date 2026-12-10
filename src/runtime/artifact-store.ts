import { MAX_RUNTIME_ARTIFACT_BYTES } from './limits.js';
import { isRuntimeArtifactKind } from './run-input.js';
import type { RuntimeArtifact, RuntimeArtifactService } from './types.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import path from 'node:path';

export function createRuntimeArtifactStore() {
  const artifacts = new Map<string, RuntimeArtifact>();
  // Registration-time (size, mtime) fingerprint per artifact. Resolve-time
  // re-stat compares against it so run admission reports the reference's
  // actual state — a missing or size/mtime-drifted file rejects instead of
  // silently feeding drifted content (or a wire placeholder) into the Run.
  // Detection is best-effort, not adversarial: a same-size rewrite inside
  // one filesystem mtime tick, and drift after admission but before the
  // provider wire read, still pass. Internal only; never crosses the DTO.
  const fingerprints = new Map<string, { sizeBytes: number; mtimeMs: number }>();

  const resolve = (artifactId: string): RuntimeArtifact => {
    const artifact = artifacts.get(artifactId);
    if (!artifact) {
      throw new Error(`Runtime artifact not found: ${artifactId}`);
    }
    // create/delete maintain artifacts and fingerprints in lockstep, so a
    // resolved artifact always carries a fingerprint.
    const fingerprint = fingerprints.get(artifactId)!;
    let stats: fs.Stats;
    try {
      stats = fs.statSync(artifact.path);
    } catch (error: unknown) {
      throw new Error(
        `Runtime artifact file is no longer readable: ${artifact.path}`,
        { cause: error },
      );
    }
    if (!stats.isFile()) {
      throw new Error(
        `Runtime artifact is no longer a regular file: ${artifact.path}`,
      );
    }
    if (
      stats.size !== fingerprint.sizeBytes
      || stats.mtimeMs !== fingerprint.mtimeMs
    ) {
      throw new Error(
        `Runtime artifact file changed since registration: ${artifact.path}`,
      );
    }
    return artifact;
  };

  const service: RuntimeArtifactService = {
    async create(input) {
      if (!isRuntimeArtifactKind(input.kind)) {
        throw new Error(
          `Unsupported runtime artifact kind: ${String(input.kind)}`,
        );
      }
      const resolvedPath = path.resolve(input.path);
      let stats: fs.Stats;
      try {
        stats = await fs.promises.stat(resolvedPath);
      } catch (error: unknown) {
        throw new Error(
          `Runtime artifact path is not readable: ${resolvedPath}`,
          { cause: error },
        );
      }
      if (!stats.isFile()) {
        throw new Error(
          `Runtime artifact path must be a regular file: ${resolvedPath}`,
        );
      }
      if (stats.size > MAX_RUNTIME_ARTIFACT_BYTES) {
        throw new Error(
          `Runtime artifact exceeds the ${MAX_RUNTIME_ARTIFACT_BYTES}-byte limit: ${resolvedPath}`,
        );
      }
      const id = `art_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      const artifact: RuntimeArtifact = {
        id,
        kind: input.kind,
        path: resolvedPath,
        sizeBytes: stats.size,
        ...(input.mediaType !== undefined
          ? { mediaType: input.mediaType }
          : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.source !== undefined ? { source: input.source } : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        createdAt: new Date().toISOString(),
      };
      artifacts.set(id, artifact);
      fingerprints.set(id, { sizeBytes: stats.size, mtimeMs: stats.mtimeMs });
      return artifact;
    },

    async get(artifactId) {
      return artifacts.get(artifactId);
    },

    async delete(artifactId) {
      fingerprints.delete(artifactId);
      return artifacts.delete(artifactId);
    },
  };

  return {
    service,
    resolve,
  };
}
