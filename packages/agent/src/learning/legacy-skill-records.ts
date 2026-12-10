import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface LegacySkillRecord {
  readonly slug: string;
  readonly scope: { readonly tenantHash: string; readonly projectHash: string };
  readonly artifact: { readonly fingerprint: string; readonly relativePath: string };
}

export async function readApprovedSkillRecords(root: string): Promise<readonly LegacySkillRecord[]> {
  const files = [...await listJsonFiles(join(root, 'capabilities'))];
  const projects = join(root, 'projects');
  for (const tenant of await listDirectories(projects)) {
    for (const project of await listDirectories(join(projects, tenant))) {
      files.push(...await listJsonFiles(join(projects, tenant, project, 'capabilities')));
    }
  }
  const records = await Promise.all(files.map(async file => {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    return readApprovedRecord(value, file);
  }));
  return records.filter(record => record !== undefined);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFileError(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function readApprovedRecord(value: unknown, filePath: string): LegacySkillRecord | undefined {
  if (!isRecord(value)
    || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    || typeof value.capabilityId !== 'string'
    || typeof value.displayName !== 'string'
    || typeof value.slug !== 'string'
    || typeof value.revision !== 'number'
    || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string'
    || !isRecord(value.source)
    || (value.schemaVersion === 2 && !isValidV2Capability(value))) {
    throw new Error(`invalid capability record in ${filePath}`);
  }
  if (value.schemaVersion !== 2 || value.lifecycle !== 'active_learned') return undefined;
  return value as unknown as LegacySkillRecord;
}

function isValidV2Capability(value: Record<string, unknown>): boolean {
  if (value.carrier !== 'skill'
    || !isRecord(value.scope)
    || !isRecord(value.artifact)
    || !isRecord(value.provenance)
    || !isRecord(value.canary)) return false;
  const scope = value.scope;
  const artifact = value.artifact;
  const provenance = value.provenance;
  const canary = value.canary;
  return [scope.configHomeHash, scope.tenantHash, scope.projectHash]
    .every((item) => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item))
    && artifact.kind === 'skill_markdown'
    && typeof artifact.relativePath === 'string'
    && typeof artifact.fingerprint === 'string'
    && /^[a-f0-9]{64}$/.test(artifact.fingerprint)
    && Number.isSafeInteger(artifact.contentRevision)
    && ['jobId', 'inputHash', 'decisionId', 'actionId']
      .every((key) => typeof provenance[key] === 'string')
    && canary.maxInvocations === 3
    && Number.isSafeInteger(canary.invocationCount)
    && Number.isSafeInteger(canary.verifiedSuccesses)
    && Number.isSafeInteger(canary.credibleNegatives)
    && (canary.binding === undefined || isValidCanaryBinding(canary.binding))
    && Array.isArray(canary.invocations)
    && canary.invocations.every(isValidCanaryInvocation);
}

function isValidCanaryBinding(value: unknown): boolean {
  return isRecord(value)
    && typeof value.bindingId === 'string'
    && typeof value.ownerSessionRef === 'string'
    && isValidTimestamp(value.expiresAt);
}

function isValidCanaryInvocation(value: unknown): boolean {
  if (!isRecord(value)
    || typeof value.invocationId !== 'string'
    || typeof value.bindingId !== 'string'
    || !['pending', 'verified_success', 'credible_negative', 'inconclusive']
      .includes(String(value.status))
    || !Array.isArray(value.evidenceRefs)
    || !value.evidenceRefs.every((ref) => typeof ref === 'string')
    || !isValidTimestamp(value.invokedAt)
    || (value.usageSessionHash !== undefined
      && (typeof value.usageSessionHash !== 'string'
        || !/^[a-f0-9]{64}$/.test(value.usageSessionHash)))
    || (value.artifactRevision !== undefined && !Number.isSafeInteger(value.artifactRevision))
    || (value.artifactFingerprint !== undefined
      && (typeof value.artifactFingerprint !== 'string'
        || !/^[a-f0-9]{64}$/.test(value.artifactFingerprint)))) {
    return false;
  }
  return value.status === 'pending'
    ? value.completedAt === undefined
    : isValidTimestamp(value.completedAt);
}

function isValidTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

async function listJsonFiles(dirPath: string): Promise<readonly string[]> {
  try {
    return (await readdir(dirPath))
      .filter((entry) => entry.endsWith('.json'))
      .sort()
      .map((entry) => join(dirPath, entry));
  } catch (error) {
    if (isFileError(error, 'ENOENT')) return [];
    throw error;
  }
}

async function listDirectories(dirPath: string): Promise<readonly string[]> {
  try {
    return (await readdir(dirPath, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isFileError(error, 'ENOENT')) return [];
    throw error;
  }
}
