import { createRuntimeStaleRevisionError } from './errors.js';
import type {
  RuntimeEventBus,
  RuntimePersistence,
  RuntimeSessionSettingsListener,
  RuntimeSessionSettingsOwner,
} from './internal-types.js';
import {
  applySessionSettingsPatch,
  parseRuntimeConfigSessionDefaults,
  SESSION_DEFAULTS_CAPTURED,
  withCanonicalAgentMode,
  withCapturedSessionDefaults,
} from './session-settings.js';
import type { RuntimeSessionSettings, RuntimeSessionSettingsPatch, RuntimeVersionedValue } from './types.js';
import { protectRuntimeWorkflowProject } from './workflow-service.js';
import { isDeepStrictEqual } from 'node:util';

export function createRuntimeSessionSettingsOwner(
  persistence: RuntimePersistence,
  bus: RuntimeEventBus,
  isDraft: (sessionId: string) => boolean,
  readDefaults: () => unknown,
): RuntimeSessionSettingsOwner {
  const current = new Map<
    string,
    RuntimeVersionedValue<RuntimeSessionSettings>
  >();
  const tails = new Map<string, Promise<void>>();
  const listeners = new Set<RuntimeSessionSettingsListener>();
  // The canonical Session is saved before its settings. Keep draft settings
  // authoritative until both writes finish, including concurrent reads/updates.
  const pendingDraftSettings = new Set<string>();

  const initialize = async (sessionId: string, loaded: RuntimeVersionedValue<RuntimeSessionSettings>) => {
    if (SESSION_DEFAULTS_CAPTURED in loaded.value) return loaded;
    const { workMode: _workMode, toolMode: _toolMode, ...defaults } = withCanonicalAgentMode(
      parseRuntimeConfigSessionDefaults(readDefaults()));
    const initialized = { revision: loaded.revision,
      value: withCapturedSessionDefaults({ ...loaded.value }, defaults) };
    if (!pendingDraftSettings.has(sessionId)) await persistence.saveSessionSettingsVersioned(sessionId, initialized);
    return initialized;
  };

  const enqueue = <T>(
    sessionId: string,
    effect: () => Promise<T> | T,
  ): Promise<T> => {
    const previous = tails.get(sessionId) ?? Promise.resolve();
    const result = previous.then(effect);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    tails.set(sessionId, tail);
    void tail.then(() => {
      if (tails.get(sessionId) === tail) tails.delete(sessionId);
    });
    return result;
  };

  const publish = (
    sessionId: string,
    updated: RuntimeVersionedValue<RuntimeSessionSettings>,
    patch: RuntimeSessionSettingsPatch,
  ): void => {
    current.set(sessionId, updated);
    for (const listener of listeners) listener(sessionId, updated, patch);
    bus.emit(
      "session.settings.updated",
      {
        sessionId,
        revision: updated.revision,
        settings: updated.value,
        patch,
      },
      { sessionId, runId: sessionId },
    );
  };

  // Until the first input commits both records, the draft's settings live in this Host.
  const savedOrDraft = (sessionId: string) => pendingDraftSettings.has(sessionId) || isDraft(sessionId)
    ? current.get(sessionId) ?? { revision: 0, value: {} }
    : persistence.loadSessionSettingsVersioned(sessionId);

  return {
    persistCurrent(sessionId) {
      return enqueue(sessionId, async () => {
        if (!pendingDraftSettings.has(sessionId)) return;
        const value = current.get(sessionId);
        if (value) await persistence.saveSessionSettingsVersioned(sessionId, value);
        pendingDraftSettings.delete(sessionId);
      });
    },
    read(sessionId) {
      return enqueue(sessionId, async () => {
        if (isDraft(sessionId)) pendingDraftSettings.add(sessionId);
        const loaded = await initialize(sessionId, savedOrDraft(sessionId));
        current.set(sessionId, loaded);
        return loaded;
      });
    },
    executionCwd(sessionId) {
      return savedOrDraft(sessionId).value.executionCwd;
    },
    peek(sessionId) {
      return current.get(sessionId);
    },
    update(sessionId, patch, expectedRevision, validate) {
      return enqueue(sessionId, async () => {
        if (isDraft(sessionId)) pendingDraftSettings.add(sessionId);
        const loaded = await initialize(sessionId, savedOrDraft(sessionId));
        const settings = applySessionSettingsPatch(loaded.value, patch);
        if (
          expectedRevision !== undefined &&
          loaded.revision !== expectedRevision
        ) {
          // A change already in place, as when it is sent again after it applied, is answered rather than refused.
          if (isDeepStrictEqual(settings, loaded.value)) return loaded;
          throw createRuntimeStaleRevisionError(
            `Session settings revision ${expectedRevision} is stale; current revision is ${loaded.revision}`,
            loaded.revision,
          );
        }
        validate(settings);
        if (patch.executionCwd !== undefined) await protectRuntimeWorkflowProject(settings.executionCwd);
        const updated = { revision: loaded.revision + 1, value: settings };
        if (!pendingDraftSettings.has(sessionId)) await persistence.saveSessionSettingsVersioned(sessionId, updated);
        publish(sessionId, updated, patch);
        return updated;
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return {
        close: () => {
          listeners.delete(listener);
        },
      };
    },
    release(sessionId) {
      pendingDraftSettings.delete(sessionId);
      current.delete(sessionId);
      tails.delete(sessionId);
    },
  };
}
