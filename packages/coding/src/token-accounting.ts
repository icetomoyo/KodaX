import type {
  KodaXContextTokenSnapshot,
  KodaXMessage,
  KodaXTokenUsage,
} from './types.js';
import { estimateTokens } from './tokenizer.js';
import type { EstimateTokensOptions } from '@kodax-ai/agent';
import type { KodaXContextOverflowError } from '@kodax-ai/llm';

/** Minimum local wire token estimate before computing an API calibration ratio (avoids noise on tiny turns). */
const MIN_CALIBRATION_WIRE_TOKENS = 1_000;

/**
 * Compute clamped API-to-local wire token calibration ratio in `[1.0, 2.0]`.
 * Returns `undefined` when inputs are too small or non-finite to calibrate safely.
 */
export function computeWireCalibrationRatio(
  apiInputTokens: number | undefined,
  localEstimatedWireTokens: number,
): number | undefined {
  if (
    typeof apiInputTokens !== 'number'
    || !Number.isFinite(apiInputTokens)
    || apiInputTokens <= 0
    || !Number.isFinite(localEstimatedWireTokens)
    || localEstimatedWireTokens < MIN_CALIBRATION_WIRE_TOKENS
  ) {
    return undefined;
  }
  const ratio = apiInputTokens / localEstimatedWireTokens;
  if (!Number.isFinite(ratio)) return undefined;
  return Math.min(2.0, Math.max(1.0, ratio));
}

/** Rejection pressure is never recorded as a successful usage sample. */
export function createOverflowContextTokenSnapshot(
  messages: KodaXMessage[], error: KodaXContextOverflowError,
  contextWindow: number, snapshot?: KodaXContextTokenSnapshot,
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  const capacityWindow = Math.min(contextWindow, error.capacity.contextWindow ?? contextWindow);
  const input = error.capacity.inputTokens;
  const relief = Math.max(0, error.requestInputReliefTokens);
  const effectiveIncludeThinking = estimateOptions?.includeThinking ?? snapshot?.includeThinking;
  const resolvedOpts = effectiveIncludeThinking !== undefined
    ? { includeThinking: effectiveIncludeThinking }
    : undefined;
  const currentTokens = error.capacity.inputTokensKind === 'exact' && input !== undefined
    ? input + relief : Math.max(capacityWindow + relief, (input ?? 0) + relief, resolveContextTokenCount(messages, snapshot, resolvedOpts));
  const baselineEstimatedTokens = estimateTokens(messages, resolvedOpts);
  const overflowRatio = error.capacity.inputTokensKind === 'exact'
    ? computeWireCalibrationRatio(input, Math.max(1, baselineEstimatedTokens - relief))
    : undefined;
  const wireCalibrationRatio = overflowRatio ?? snapshot?.wireCalibrationRatio;
  return {
    currentTokens,
    baselineEstimatedTokens,
    ...(wireCalibrationRatio !== undefined ? { wireCalibrationRatio } : {}),
    ...(effectiveIncludeThinking !== undefined ? { includeThinking: effectiveIncludeThinking } : {}),
    source: 'estimate',
    capacityWindow,
  };
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

export function hasValidTokenUsage(
  usage: KodaXTokenUsage | null | undefined,
): usage is KodaXTokenUsage {
  if (!usage) {
    return false;
  }

  if (
    !isFiniteNonNegative(usage.inputTokens) ||
    !isFiniteNonNegative(usage.outputTokens) ||
    !isFiniteNonNegative(usage.totalTokens)
  ) {
    return false;
  }

  if (usage.totalTokens < usage.inputTokens || usage.totalTokens < usage.outputTokens) {
    return false;
  }

  if (usage.cachedReadTokens !== undefined && !isFiniteNonNegative(usage.cachedReadTokens)) {
    return false;
  }

  if (usage.cachedWriteTokens !== undefined && !isFiniteNonNegative(usage.cachedWriteTokens)) {
    return false;
  }

  if (usage.thoughtTokens !== undefined && !isFiniteNonNegative(usage.thoughtTokens)) {
    return false;
  }

  return true;
}

export function createEstimatedContextTokenSnapshot(
  messages: KodaXMessage[],
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  const baselineEstimatedTokens = estimateTokens(messages, estimateOptions);
  return {
    currentTokens: baselineEstimatedTokens,
    baselineEstimatedTokens,
    ...(estimateOptions?.includeThinking !== undefined ? { includeThinking: estimateOptions.includeThinking } : {}),
    source: 'estimate',
  };
}

export function createApiContextTokenSnapshot(
  messages: KodaXMessage[],
  usage: KodaXTokenUsage,
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  const baselineEstimatedTokens = estimateTokens(messages, estimateOptions);
  return {
    currentTokens: usage.inputTokens,
    baselineEstimatedTokens,
    ...(estimateOptions?.includeThinking !== undefined ? { includeThinking: estimateOptions.includeThinking } : {}),
    source: 'api',
    usage,
  };
}

export function createCompletedTurnTokenSnapshot(
  messages: KodaXMessage[],
  usage?: KodaXTokenUsage | null,
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  if (!hasValidTokenUsage(usage)) {
    return createEstimatedContextTokenSnapshot(messages, estimateOptions);
  }

  return {
    currentTokens: usage.totalTokens,
    baselineEstimatedTokens: estimateTokens(messages, estimateOptions),
    ...(estimateOptions?.includeThinking !== undefined ? { includeThinking: estimateOptions.includeThinking } : {}),
    source: 'api',
    usage,
  };
}

export function createContextTokenSnapshot(
  messages: KodaXMessage[],
  usage?: KodaXTokenUsage | null,
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  if (hasValidTokenUsage(usage)) {
    return createApiContextTokenSnapshot(messages, usage, estimateOptions);
  }

  return createEstimatedContextTokenSnapshot(messages, estimateOptions);
}

function resolveSnapshotEstimateOptions(
  snapshot?: KodaXContextTokenSnapshot | null,
  estimateOptions?: EstimateTokensOptions,
): EstimateTokensOptions | undefined {
  if (snapshot?.includeThinking !== undefined) {
    return { includeThinking: snapshot.includeThinking };
  }
  return estimateOptions;
}

export function resolveContextTokenCount(
  messages: KodaXMessage[],
  snapshot?: KodaXContextTokenSnapshot | null,
  estimateOptions?: EstimateTokensOptions,
): number {
  const resolvedOpts = resolveSnapshotEstimateOptions(snapshot, estimateOptions);
  const estimated = estimateTokens(messages, resolvedOpts);

  if (!snapshot) {
    return estimated;
  }

  if (
    !isFiniteNonNegative(snapshot.currentTokens) ||
    !isFiniteNonNegative(snapshot.baselineEstimatedTokens)
  ) {
    return estimated;
  }

  const adjusted = snapshot.currentTokens + (estimated - snapshot.baselineEstimatedTokens);
  if (!Number.isFinite(adjusted) || adjusted < 0) {
    return estimated;
  }

  return Math.round(adjusted);
}

export function rebaseContextTokenSnapshot(
  messages: KodaXMessage[],
  snapshot?: KodaXContextTokenSnapshot | null,
  estimateOptions?: EstimateTokensOptions,
): KodaXContextTokenSnapshot {
  const resolvedOpts = resolveSnapshotEstimateOptions(snapshot, estimateOptions);
  return {
    currentTokens: resolveContextTokenCount(messages, snapshot, resolvedOpts),
    baselineEstimatedTokens: estimateTokens(messages, resolvedOpts),
    ...(snapshot?.wireCalibrationRatio !== undefined
      ? { wireCalibrationRatio: snapshot.wireCalibrationRatio }
      : {}),
    ...(resolvedOpts?.includeThinking !== undefined
      ? { includeThinking: resolvedOpts.includeThinking }
      : {}),
    source: snapshot?.source ?? 'estimate',
    usage: snapshot?.usage,
  };
}

export function recomputeContextTokenSnapshot(
  messages: KodaXMessage[],
  snapshot?: KodaXContextTokenSnapshot | null,
): KodaXContextTokenSnapshot {
  const resolvedOpts = resolveSnapshotEstimateOptions(snapshot);
  const estimated = estimateTokens(messages, resolvedOpts);
  return {
    currentTokens: estimated,
    baselineEstimatedTokens: estimated,
    ...(resolvedOpts?.includeThinking !== undefined
      ? { includeThinking: resolvedOpts.includeThinking }
      : {}),
    source: snapshot?.source ?? 'estimate',
  };
}
