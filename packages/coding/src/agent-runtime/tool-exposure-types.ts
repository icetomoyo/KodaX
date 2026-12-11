import type {
  RuntimeContextOptimizationProfile,
  RuntimeContextPressure,
} from './context-budget.js';

export type RuntimeToolExposureMode =
  | 'resident'
  | 'hint'
  | 'bridge'
  | 'native_deferred'
  | 'hidden';

export type RuntimeToolExposureReason =
  | 'profile_off'
  | 'protected_core'
  | 'already_unlocked'
  | 'low_pressure'
  | 'deferred_hint'
  | 'portable_bridge'
  | 'native_deferred'
  | 'bridge_unavailable';

export interface RuntimeToolExposureDecision {
  readonly toolName: string;
  readonly mode: RuntimeToolExposureMode;
  readonly recommendedMode: RuntimeToolExposureMode;
  readonly reason: RuntimeToolExposureReason;
  readonly estimatedTokensBefore: number;
  readonly estimatedTokensAfter: number;
  readonly estimatedTokensIfApplied: number;
  readonly modelVisible: boolean;
}

export interface RuntimeToolExposurePlan {
  readonly contextId?: string;
  readonly contextKind?: 'root' | 'child';
  readonly parentContextId?: string;
  readonly agentId?: string;
  readonly profile: RuntimeContextOptimizationProfile;
  readonly reportOnly: boolean;
  readonly pressure: RuntimeContextPressure;
  readonly bridgeAvailable: boolean;
  readonly nativeDeferredAvailable: boolean;
  readonly decisions: readonly RuntimeToolExposureDecision[];
  readonly modelVisibleToolNames: readonly string[];
  readonly estimatedToolSchemaTokensBefore: number;
  readonly estimatedToolSchemaTokensAfter: number;
  readonly estimatedToolSchemaTokensIfApplied: number;
  readonly estimatedTokensSaved: number;
  readonly estimatedTokensSavedIfApplied: number;
  readonly residentToolCount: number;
  readonly hintedToolCount: number;
  readonly bridgeToolCount: number;
  readonly nativeDeferredToolCount: number;
  readonly hiddenToolCount: number;
}
