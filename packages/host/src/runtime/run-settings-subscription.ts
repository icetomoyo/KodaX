import { readRuntimeConfig } from './config-values.js';
import { isActiveRunPhase } from './run-state.js';
import { resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunQueue } from './run-queue.js';

interface SettingsDependencies {
  readonly queue: ReturnType<typeof createRunQueue>;
}

export function createRunSettingsSubscription(deps: Pick<RuntimeRunServiceDeps,
  'defaultConfigHome' | 'defaultProvider' | 'runs' | 'settingsOwner'
>, owners: SettingsDependencies) {
  const { publishRunUpdate } = owners.queue;

  const settingsSubscription = deps.settingsOwner.subscribe(
    (sessionId, current, patch) => {
      const config = readRuntimeConfig(path.join(deps.defaultConfigHome, "config.json"));
      for (const record of deps.runs.values()) {
        if (
          record.sessionId !== sessionId ||
          (record.phase !== "queued" && !isActiveRunPhase(record.phase))
        )
          continue;
        const settings = resolveEffectiveRuntimeSessionSettings(config, current.value, record.productSession === true);
        const priorSelection = JSON.stringify([record.provider, record.model, record.reasoning,
          record.start?.options.effort, record.start?.options.thinking]);
        // Low-level queued Runs have already captured model selection. Product
        // inputs do not create a Run until consumption, when settings are read.
        if (record.phase !== "queued" && "provider" in patch) {
          record.provider = settings.provider ?? deps.defaultProvider ?? record.provider;
          record.sessionControl?.setProvider(record.provider);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, provider: record.provider };
          if (record.start) record.start = { ...record.start, options: { ...record.start.options, provider: record.provider } };
        }
        if (record.phase !== "queued" && "model" in patch) {
          record.model = settings.model;
          record.sessionControl?.setModel(record.model);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, model: record.model };
          if (record.start) {
            record.start.options.model = record.model;
            record.start.options.modelOverride = record.model;
          }
        }
        if (record.phase !== "queued" && ("reasoningMode" in patch || "effort" in patch || "thinking" in patch
          || "permissionMode" in patch || "planModeEffort" in patch)) {
          record.reasoning = settings.reasoningMode;
          const reasoning = { effort: settings.effort, thinking: settings.thinking };
          record.sessionControl?.setReasoning(record.reasoning, reasoning);
          record.contextRecoverySelection = { ...record.contextRecoverySelection, reasoning: record.reasoning };
          if (record.start) Object.assign(record.start.options, reasoning, { reasoningMode: record.reasoning });
        }
        // rc.1 fix: text-mutation approvals are keyed to the permission
        // mode that granted them; a mode change revokes them.
        if (record.permissionMode !== settings.permissionMode) record.trustedTextApprovals?.clear();
        record.permissionMode = settings.permissionMode;
        record.autoModeClassifierModel = settings.autoModeClassifierModel;
        publishRunUpdate(record);
        if (priorSelection !== JSON.stringify([record.provider, record.model, record.reasoning,
          record.start?.options.effort, record.start?.options.thinking])) {
          record.contextRecoveryRevision = (record.contextRecoveryRevision ?? 0) + 1;
          record.resumeContextCapacity?.();
        }
      }
    },
  );
  return { settingsSubscription };
}
