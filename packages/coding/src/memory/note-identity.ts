import { createHash } from 'node:crypto';
import path from 'node:path';

import { getAgentConfigPath, tryGitRemote, type MemoryContextIdentity } from '@kodax-ai/agent';
import type { KodaXOptions } from '../types.js';

/** Derive the local project identity used by the on-disk memory converter. */
export function deriveCodingMemoryIdentityFromRoot(
  configHome: string,
  cwd: string,
): MemoryContextIdentity {
  const canonicalCwd = path.resolve(cwd).toLowerCase();
  const remote = tryGitRemote(cwd)?.trim();
  const projectId = remote === undefined
    ? `local:${canonicalCwd}`
    : canonicalMemoryProjectId(remote);
  return {
    configHome,
    tenantId: `local:${configHome}`,
    userId: `local:${configHome}`,
    workspaceId: canonicalCwd,
    agentId: 'kodax-coding',
    projectId,
    sessionId: 'runtime-memory-service',
  };
}

/**
 * True for an identity {@link deriveCodingMemoryIdentityFromRoot} made for this machine,
 * rather than an identity the Host supplied for its own tenant.
 */
export function isLocalMemoryIdentity(identity: MemoryContextIdentity): boolean {
  return identity.configHome !== undefined && identity.tenantId === `local:${identity.configHome}`;
}

export function deriveCodingMemoryIdentity(
  options: KodaXOptions,
  cwd: string,
  sessionId: string,
): MemoryContextIdentity {
  const base = deriveCodingMemoryIdentityFromRoot(
    options.context?.configHome ?? getAgentConfigPath(),
    cwd,
  );
  const workspaceId = options.context?.repoRoutingSignals?.workspaceRoot
    ?? options.context?.gitRoot
    ?? base.workspaceId;
  return {
    ...base,
    workspaceId,
    agentId: options.context?.agentProfile?.id ?? 'kodax-coding',
    sessionId,
  };
}

export function canonicalMemoryProjectId(remoteUrl: string): string {
  const value = remoteUrl.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'file:' && !parsed.hostname) {
        // The legacy mapper kept the local spelling, including localhost and spaces.
        const localPath = value.slice('file:'.length).replace(/[?#].*$/, '');
        return canonicalRemoteIdentity('file', localPath);
      }
      if (parsed.hostname.length > 0 && parsed.pathname.length > 1) {
        return canonicalRemoteIdentity(
          `${parsed.hostname.toLowerCase()}${parsed.port.length > 0 ? `:${parsed.port}` : ''}`,
          parsed.pathname,
        );
      }
    } catch {
      // Invalid remotes remain scope-stable without persisting their raw bytes.
    }
  } else {
    const scp = value.match(/^(?:[^@/:]+@)?([^:/]+):(.+)$/);
    if (scp !== null) return canonicalRemoteIdentity(scp[1]!, scp[2]!);
  }
  return `remote-hash:${createHash('sha256').update(value, 'utf8').digest('hex')}`;
}

function canonicalRemoteIdentity(host: string, repositoryPath: string): string {
  const repository = repositoryPath
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  return `remote:${host.toLowerCase()}/${repository}`;
}
