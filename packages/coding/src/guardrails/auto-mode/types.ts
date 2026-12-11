import type { ToolSideEffect } from '../../tools/side-effect.js';
import type { ToolCallSignal } from './signals.js';

export interface AutoModeRulesContext {
  readonly projectRoot: string;
  readonly executionCwd: string;
  readonly signals: readonly ToolCallSignal[];
  /**
   * Whether shell environment aliases such as `%TEMP%` and `$env:TEMP`
   * are known to resolve from this Node process. Runtime shell profiles can
   * rewrite them before execution, so embedders must set this to false when
   * that equivalence cannot be proven.
   */
  readonly trustProcessEnvironmentPathExpansion?: boolean;
  /** Trusted host metadata used when a tool has no path-specific analyzer. */
  readonly toolSideEffect?: ToolSideEffect;
}

export type AutoModePermissionBoundary =
  | 'workspace'
  | 'system-temp'
  | 'agent-home'
  | 'agent-home-readonly'
  | 'outside-workspace'
  | 'protected'
  | 'unresolved';

export interface AutoModePermissionTarget {
  readonly path: string;
  readonly boundary: AutoModePermissionBoundary;
}

export type AutoModePermissionOperation =
  | {
    readonly kind: 'read' | 'write' | 'create' | 'delete';
    readonly target: AutoModePermissionTarget;
    readonly options?: Readonly<Record<string, boolean | number | string>>;
  }
  | {
    readonly kind: 'copy' | 'move' | 'rename';
    readonly source: AutoModePermissionTarget;
    readonly destination: AutoModePermissionTarget;
    readonly options?: Readonly<Record<string, boolean | number | string>>;
  }
  | {
    readonly kind: 'execute' | 'unknown';
    readonly summary: string;
    readonly options?: Readonly<Record<string, boolean | number | string>>;
  };

/** Compact deterministic facts supplied to the permission reviewer. */
export interface AutoModePermissionReview {
  readonly schemaVersion: 1;
  readonly analysis: {
    readonly status: 'complete' | 'incomplete';
    readonly shell: 'powershell' | 'shell' | 'tool';
    readonly binding: 'exact' | 'partial';
    readonly reason?: string;
  };
  readonly operations: readonly AutoModePermissionOperation[];
  readonly risks: readonly string[];
}
