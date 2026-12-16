import path from 'path';
import type { PluginSkillPathEntry } from './types.js';

let nextEntryId = 0;
const pluginSkillEntries = new Map<number, PluginSkillPathEntry>();

function normalizePluginSkillPath(skillPath: string): string {
  const trimmed = skillPath.trim();
  if (!trimmed) {
    throw new Error('Plugin skill path cannot be empty.');
  }
  return path.resolve(trimmed);
}

export function registerPluginSkillPath(
  skillPath: string,
  metadata?: Omit<PluginSkillPathEntry, 'path'>,
): () => void {
  const normalizedPath = normalizePluginSkillPath(skillPath);
  const id = ++nextEntryId;
  const entry: PluginSkillPathEntry = {
    path: normalizedPath,
    ...(metadata?.providerId !== undefined ? { providerId: metadata.providerId } : {}),
    ...(metadata?.loadSource !== undefined ? { loadSource: metadata.loadSource } : {}),
    ...(metadata?.extensionPath !== undefined ? { extensionPath: metadata.extensionPath } : {}),
    ...(metadata?.label !== undefined ? { label: metadata.label } : {}),
    ...(metadata?.registrationGeneration !== undefined
      ? { registrationGeneration: metadata.registrationGeneration }
      : {}),
  };
  pluginSkillEntries.set(id, entry);

  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    pluginSkillEntries.delete(id);
  };
}

export function unregisterPluginSkillPath(skillPath: string): boolean {
  const normalizedPath = normalizePluginSkillPath(skillPath);
  let removed = false;
  for (const [id, entry] of pluginSkillEntries.entries()) {
    if (entry.path === normalizedPath) {
      pluginSkillEntries.delete(id);
      removed = true;
    }
  }
  return removed;
}

export function listPluginSkillPaths(): string[] {
  const seen = new Set<string>();
  for (const entry of pluginSkillEntries.values()) {
    seen.add(entry.path);
  }
  return Array.from(seen.values());
}

export function listPluginSkillPathEntries(): PluginSkillPathEntry[] {
  return Array.from(pluginSkillEntries.values(), (entry) => ({ ...entry }));
}

export function clearPluginSkillPaths(): void {
  pluginSkillEntries.clear();
}
