import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export interface LegacySkillRecord {
  readonly slug: string;
  readonly scope: { readonly tenantHash: string; readonly projectHash: string };
  readonly artifact: { readonly fingerprint: string; readonly relativePath: string };
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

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
  return records.filter((record): record is LegacySkillRecord => record !== undefined);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isFileError(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

function readApprovedRecord(value: unknown, filePath: string): LegacySkillRecord | undefined {
  if (!isRecord(value)
    || (value.schemaVersion !== 1 && value.schemaVersion !== 2)
    || typeof value.slug !== 'string') {
    throw new Error(`invalid capability record in ${filePath}`);
  }
  if (value.schemaVersion !== 2 || value.lifecycle !== 'active_learned') return undefined;
  if (value.carrier !== 'skill' || !isRecord(value.scope) || !isRecord(value.artifact)) {
    throw new Error(`invalid capability record in ${filePath}`);
  }
  const { tenantHash, projectHash } = value.scope;
  const { kind, relativePath, fingerprint } = value.artifact;
  if (typeof tenantHash !== 'string' || !SHA256_HEX.test(tenantHash)
    || typeof projectHash !== 'string' || !SHA256_HEX.test(projectHash)
    || kind !== 'skill_markdown'
    || typeof relativePath !== 'string'
    || typeof fingerprint !== 'string' || !SHA256_HEX.test(fingerprint)) {
    throw new Error(`invalid capability record in ${filePath}`);
  }
  return {
    slug: value.slug,
    scope: { tenantHash, projectHash },
    artifact: { fingerprint, relativePath },
  };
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
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (isFileError(error, 'ENOENT')) return [];
    throw error;
  }
}
