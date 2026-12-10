import { toClientConfig } from '../client-settings.js';
import { clearRemovedExecutionConfig } from '../execution-config.js';
import {
  buildRuntimeEffectiveConfigSnapshot,
  patchRuntimeConfig,
  readRuntimeConfig,
  readRuntimeConfigView,
  redactRuntimeConfig,
  registerRuntimeConfiguredCustomProviders,
  sanitizeRuntimeConfigPatch,
  withManagedExtensions,
} from './config-values.js';
import type { RuntimeConfigService } from './types.js';
import { assertPlainObject } from './validation.js';
import { cancelPromptCacheWarming, stopPromptCacheWarming } from '@kodax-ai/coding';
import * as hostInfrastructure from '@kodax-ai/host/headless';
import { prepareRuntimeConfig } from '@kodax-ai/host/headless';

export function createRuntimeConfigService(
  ensureOpen: () => void,
  options: {
    readonly configFile: string | undefined;
    readonly defaultProvider?: string;
    readonly defaultModel?: string;
    readonly onChanged?: () => void;
  },
): RuntimeConfigService {
  const { configFile } = options;
  hostInfrastructure.applyExecutionConfigEnvironment(toClientConfig(readRuntimeConfig(configFile)));
  return {
    async read() {
      ensureOpen();
      return redactRuntimeConfig(readRuntimeConfigView(configFile));
    },

    async readEffective() {
      ensureOpen();
      return buildRuntimeEffectiveConfigSnapshot(options);
    },

    async patch(patch, patchOptions) {
      ensureOpen();
      assertPlainObject(patch, "runtime.config.patch");
      const normalized = sanitizeRuntimeConfigPatch(patch);
      patchRuntimeConfig(configFile, normalized, patchOptions?.expectedRevision);
      clearRemovedExecutionConfig(toClientConfig(readRuntimeConfig(configFile)));
      hostInfrastructure.applyExecutionConfigEnvironment(normalized, true);
      if ('disablePromptCache' in normalized) cancelPromptCacheWarming();
      else if ('cacheWarming' in normalized) stopPromptCacheWarming();
      options.onChanged?.();
      return redactRuntimeConfig(readRuntimeConfigView(configFile));
    },

    async reload() {
      ensureOpen();
      cancelPromptCacheWarming();
      if (configFile !== undefined) {
        registerRuntimeConfiguredCustomProviders(configFile);
        clearRemovedExecutionConfig(toClientConfig(readRuntimeConfig(configFile)));
        hostInfrastructure.applyExecutionConfigEnvironment(toClientConfig(readRuntimeConfig(configFile)));
        options.onChanged?.();
        return {
          ok: true,
          config: redactRuntimeConfig(readRuntimeConfigView(configFile)),
        };
      }
      const config = redactRuntimeConfig(withManagedExtensions(prepareRuntimeConfig() as unknown as Record<string, unknown>, undefined));
      options.onChanged?.();
      return { ok: true, config };
    },
  };
}
