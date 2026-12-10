import {
  type RuntimeDaemonShutdownVerification,
  type RuntimeDaemonShutdownVerificationInput,
  waitForRuntimeDaemonShutdown as waitForRuntimeDaemonSlotShutdown,
} from '../runtime-daemon/shutdown-verifier.js';
import {
  readRuntimeDaemonLockOwner,
  readRuntimeOwnerPolicy,
  resolveRuntimeDaemonPathsFromConfigHome,
} from '../runtime-daemon/state.js';
import type { RuntimeOwnerState } from './types.js';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Retired owner construction cannot fall back to a private product Runtime. */
export class RuntimeHostMigrationRequiredError extends Error {
  readonly code = "runtime_host_migration_required" as const;

  constructor(message: string) {
    super(message);
    this.name = "RuntimeHostMigrationRequiredError";
  }
}

/** Waits until the given owner of this home's Host has exited. */
export async function waitForRuntimeDaemonShutdown(
  input: RuntimeDaemonShutdownVerificationInput,
): Promise<RuntimeDaemonShutdownVerification> {
  return waitForRuntimeDaemonSlotShutdown(input);
}

function resolveRuntimeDaemonClientLocation(homeDir: string | undefined): {
  readonly homeDir: string;
  readonly configHome: string;
} {
  const resolvedHome = path.resolve(homeDir ?? os.homedir());
  return {
    homeDir: resolvedHome,
    configHome:
      homeDir === undefined
        ? path.resolve(hostInfrastructure.KODAX_DIR)
        : path.join(resolvedHome, ".kodax"),
  };
}

function resolveRuntimeDaemonClientPaths(
  homeDir: string | undefined,
  profile = "default",
) {
  const location = resolveRuntimeDaemonClientLocation(homeDir);
  return {
    ...location,
    paths: resolveRuntimeDaemonPathsFromConfigHome(
      location.configHome,
      profile,
    ),
  };
}

export function getKodaXRuntimeOwnerState(
  input: {
    readonly homeDir?: string;
  } = {},
): RuntimeOwnerState {
  const { paths } = resolveRuntimeDaemonClientPaths(input.homeDir);
  const owner = readRuntimeDaemonLockOwner(paths.lockFile);
  const policy = readRuntimeOwnerPolicy(paths);
  return {
    profile: paths.profile,
    policy: { mode: policy.mode, revision: policy.revision, updatedAt: policy.updatedAt },
    ownerStatus:
      owner !== undefined
        ? "owned"
        : fs.existsSync(paths.lockFile)
          ? "unreadable"
          : "unowned",
    owner: owner === undefined
      ? null
      : {
          runtimeId: owner.runtimeId,
          pid: owner.pid,
          createdAt: owner.createdAt,
          ...(owner.kind === undefined ? {} : { kind: owner.kind }),
          ...(owner.processStartIdentity === undefined
            ? {}
            : { processStartIdentity: owner.processStartIdentity }),
          ...(owner.processContainment === undefined
            ? {}
            : { processContainment: owner.processContainment }),
          ...(owner.supervisorPid === undefined ? {} : { supervisorPid: owner.supervisorPid }),
          ...(owner.supervisorProcessStartIdentity === undefined
            ? {}
            : { supervisorProcessStartIdentity: owner.supervisorProcessStartIdentity }),
          ...(owner.windowsJobName === undefined ? {} : { windowsJobName: owner.windowsJobName }),
          ...(owner.windowsBootIdentity === undefined ? {} : { windowsBootIdentity: owner.windowsBootIdentity }),
        },
  };
}
