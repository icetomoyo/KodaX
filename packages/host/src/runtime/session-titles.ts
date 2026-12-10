import { toClientConfig } from '../client-settings.js';
import { buildFirstTurnTitlePrompt, resolveTitleModelSelection, sanitizeSessionTitle, TITLE_TIMEOUT_MS } from '../session-title.js';
import { isSideId } from '../side-chat.js';
import { readRuntimeConfig } from './config-values.js';
import { normalizeError } from './errors.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { KODAX_DEFAULT_PROVIDER, type KodaXSessionData, SESSION_TITLE_SYSTEM_PROMPT } from '@kodax-ai/coding';
import {
  resolveDefaultSideQueryReasoning,
  resolveProvider,
  resolveSideQueryMaxOutputTokens,
  runWithProviderRequestAbortSignal,
  runWithProviderRequestObserver,
  withProviderRequestCredential,
} from '@kodax-ai/llm';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RuntimeSessionServiceDeps } from './session-service-deps.js';

export function createSessionTitles(deps: Pick<RuntimeSessionServiceDeps,
  'configHome' | 'executionFacts' | 'hostDefault' | 'manager' | 'sessionListChanged' | 'sessionViews'
  | 'settingsOwner'
>) {
  const {
    configHome,
    executionFacts,
    hostDefault,
    manager,
    sessionListChanged,
    sessionViews,
    settingsOwner,
  } = deps;

  const attemptedAutoTitles = new Set<string>();
  const activeTitleControllers = new Map<string, AbortController>();
  const activeTitleTasks = new Set<Promise<void>>();
  let closingTitles = false;

  const cancelSessionTitleGeneration = (sessionId: string): void => {
    const controller = activeTitleControllers.get(sessionId);
    if (controller !== undefined) {
      activeTitleControllers.delete(sessionId);
      controller.abort();
    }
  };

  const generateSessionTitleWithModel = async (
    sessionId: string,
    data: KodaXSessionData,
    promptText: string,
    signal: AbortSignal,
    operation: 'session.title' | 'session.rename',
  ): Promise<string> => {
    const settings = (await settingsOwner.read(sessionId)).value;
    const rawConfig = readRuntimeConfig(path.join(configHome, 'config.json'));
    const clientConfig = toClientConfig(rawConfig);
    const configProvider = typeof clientConfig.provider === 'string' ? clientConfig.provider : undefined;
    const configModel = typeof clientConfig.model === 'string' ? clientConfig.model : undefined;
    const currentProvider = settings.provider ?? data.runtimeInfo?.provider ?? configProvider ?? hostDefault.provider ?? KODAX_DEFAULT_PROVIDER;
    const currentModel = settings.model ?? (currentProvider === data.runtimeInfo?.provider
      ? data.runtimeInfo.model
      : currentProvider === configProvider
        ? configModel
        : currentProvider === hostDefault.provider ? hostDefault.model : undefined);
    const selection = resolveTitleModelSelection({
      currentProvider,
      currentModel,
      configFastProvider: typeof clientConfig.fastProvider === 'string' ? clientConfig.fastProvider : undefined,
      configFastModel: typeof clientConfig.fastModel === 'string' ? clientConfig.fastModel : undefined,
    });
    const provider = resolveProvider(selection.provider);
    const titleModel = selection.model ?? provider.getModel();
    const reasoningProfile = provider.getReasoningProfile?.(titleModel);
    const titleReasoning = resolveDefaultSideQueryReasoning(reasoningProfile) ?? false;
    const titleMaxOutputTokens = resolveSideQueryMaxOutputTokens(
      128,
      reasoningProfile,
      typeof titleReasoning === 'boolean' ? undefined : titleReasoning,
      true,
    ) ?? 128;
    const operationId = `${operation}_${randomUUID()}`;
    const result = await runWithProviderRequestObserver(
      (fact) => executionFacts.provider(sessionId, { kind: 'operation', operation, operationId }, fact),
      () => runWithProviderRequestAbortSignal(signal, () => withProviderRequestCredential(
        provider,
        'utility',
        signal,
        (activeSignal) => provider.stream(
          [{ role: 'user', content: promptText }],
          [],
          SESSION_TITLE_SYSTEM_PROMPT,
          titleReasoning,
          {
            ...(selection.model !== undefined ? { modelOverride: selection.model } : {}),
            maxOutputTokensOverride: titleMaxOutputTokens,
            cacheRetention: 'none',
            messageCacheBreakpoint: 'none',
            singleAttempt: true,
            ...(activeSignal !== undefined ? { signal: activeSignal } : {}),
          },
          activeSignal,
        ),
      )),
    );
    const rawText = result.textBlocks.map(block => block.text).join('\n');
    return sanitizeSessionTitle(rawText);
  };

  const scheduleAutoTitle = (sessionId: string, userText: string): void => {
    // The Vitest setup sets this so a scripted test Provider sees only the requests its test makes.
    if (process.env.KODAX_INTERNAL_TEST_AUTO_TITLE_OFF === '1') return;
    if (toClientConfig(readRuntimeConfig(path.join(configHome, 'config.json'))).autoTitle === false) return;
    if (closingTitles || isSideId(sessionId) || attemptedAutoTitles.has(sessionId)) return;
    if (!userText.trim()) return;
    attemptedAutoTitles.add(sessionId);
    const controller = new AbortController();
    activeTitleControllers.set(sessionId, controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, TITLE_TIMEOUT_MS);
    timeout.unref?.();
    const task = (async () => {
      try {
        const data = await manager.loadSession(sessionId);
        if (data === null) return;
        if (data.scope === 'managed-task-worker' || data.runtimeInfo?.temporary === true) return;
        if ((data.runtimeInfo?.titleSource ?? 'first_input') !== 'first_input') return;
        const promptText = buildFirstTurnTitlePrompt(userText);
        const generated = await generateSessionTitleWithModel(sessionId, data, promptText, controller.signal, 'session.title');
        if (!generated || controller.signal.aborted || closingTitles) return;
        const mutateTitle = manager.storage.mutateTitle;
        if (mutateTitle === undefined) return;
        const outcome = await mutateTitle.call(manager.storage, sessionId, (current) => (
          current.titleSource === 'first_input'
            ? { title: generated, titleSource: 'generated' }
            : undefined
        ));
        if (outcome.updated) {
          sessionViews.changed(sessionId, true);
          sessionListChanged();
        }
      } catch (error: unknown) {
        // Fail open: the first-input title stays. Closing the Host cancels on purpose.
        if (timedOut) return;
        const cancelled = controller.signal.aborted || closingTitles;
        emitKodaXDiagnostic({
          source: 'runtime.session-title',
          level: cancelled ? 'debug' : 'warn',
          message: cancelled ? 'Automatic session title was cancelled.' : 'Automatic session title generation failed; keeping first-input title.',
          detail: { sessionId, error: normalizeError(error).message },
        });
      } finally {
        clearTimeout(timeout);
        if (timedOut) {
          emitKodaXDiagnostic({
            source: 'runtime.session-title',
            level: 'warn',
            message: `Automatic session title timed out after ${TITLE_TIMEOUT_MS} ms; keeping first-input title.`,
            detail: { sessionId },
          });
        }
        if (activeTitleControllers.get(sessionId) === controller) {
          activeTitleControllers.delete(sessionId);
        }
      }
    })();
    activeTitleTasks.add(task);
    void task.finally(() => { activeTitleTasks.delete(task); });
  };
  return {
    beginClose() {
      closingTitles = true;
      for (const controller of activeTitleControllers.values()) controller.abort();
      activeTitleControllers.clear();
    },
    drain: () => Promise.allSettled([...activeTitleTasks]),
    cancelSessionTitleGeneration,
    generateSessionTitleWithModel,
    attemptedAutoTitles,
    scheduleAutoTitle,
  };
}
