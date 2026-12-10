

export type RuntimeStatusLockOwnerState = "alive" | "gone" | "unknown";

export interface RuntimeStatusLockRecord {
  readonly pid: number;
  readonly createdAt: number;
  readonly token: string;
  readonly processStartIdentity?: string;
  readonly ticket?: number;
}

export interface AbandonedRuntimeLockFile {
  readonly family: string;
  readonly token: string;
  readonly kind: "blocking" | "candidate" | "unpublished";
  readonly fileIdentity?: RuntimeStatusLockFileIdentity;
}

export interface RuntimeStatusLockFileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}
