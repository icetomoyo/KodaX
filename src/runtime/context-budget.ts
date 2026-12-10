import { toClientConfig } from '../client-settings.js';
import { resolveExecutionConfig } from '../execution-config.js';
import { capturedSessionDefaults } from './session-settings.js';
import type { RuntimeSessionSettings } from './types.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic, normalizeCompactionConfig, resolveContextWindow } from '@kodax-ai/agent';
import type { ClientContextBudget } from '@kodax-ai/coding/client-contract';
import { resolveProvider } from '@kodax-ai/llm';

export function resolveClientContextBudget(
  config: Readonly<Record<string, unknown>>,
  settings: RuntimeSessionSettings,
  defaultProvider?: string,
  defaultModel?: string,
): ClientContextBudget | undefined {
  const providerName = settings.provider ?? defaultProvider;
  if (providerName === undefined) return undefined;
  try {
    const provider = resolveProvider(providerName);
    const model = settings.model ?? (capturedSessionDefaults(settings) === undefined ? defaultModel : undefined) ?? provider.getModel();
    const raw = isRecord(config.compaction) ? config.compaction : {};
    const compaction = normalizeCompactionConfig({
      ...(typeof raw.contextWindow === 'number' ? { contextWindow: raw.contextWindow } : {}),
      triggerPercent: settings.compactionTriggerPercent
        ?? (typeof raw.triggerPercent === 'number' ? raw.triggerPercent : undefined),
      triggerTokens: settings.compactionTriggerTokens
        ?? (typeof raw.triggerTokens === 'number' ? raw.triggerTokens : undefined),
    });
    return {
      scope: 'parent', provider: providerName, model,
      contextWindow: resolveContextWindow(compaction, provider, model),
      reservedResponseTokens: resolveExecutionConfig(toClientConfig(config)).maxOutputTokens ?? provider.getEffectiveMaxOutputTokens(model),
      compaction: { enabled: true, triggerPercent: compaction.triggerPercent,
        ...(compaction.triggerTokens !== undefined ? { absoluteTriggerTokens: compaction.triggerTokens } : {}) },
    };
  } catch (error: unknown) {
    emitKodaXDiagnostic({ source: 'session.view', level: 'warn', message: 'Effective context budget is unavailable.', detail: error });
    return undefined;
  }
}
