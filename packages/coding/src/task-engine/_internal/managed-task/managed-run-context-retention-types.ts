import type { KodaXMessage } from '@kodax-ai/llm';

/** One session-scoped part of the Managed Run Context, keyed by capability section id. */
export interface RetainedContextSection {
  readonly id: string;
  readonly content: string;
}

/** Runtime facts the model has already seen in retained envelopes. */
export interface ManagedRunContextEffectiveState {
  readonly runtimeFingerprint: string | undefined;
  readonly sessionSections: readonly RetainedContextSection[];
}

export interface RetainedPlacement {
  /** Number of ordinary messages that precede the managed message. */
  readonly beforeOrdinaryIndex: number;
  readonly message: KodaXMessage;
}

/** What a finished Run leaves behind so the next Run can keep the same wire prefix. */
export interface ManagedRunContextRetentionRecord {
  readonly ordinaryCount: number;
  readonly ordinaryDigest: string;
  readonly placements: readonly RetainedPlacement[];
  readonly effective: ManagedRunContextEffectiveState;
}
