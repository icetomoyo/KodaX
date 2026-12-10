import { toClientConfig } from '../client-settings.js';
import {
  createSuggestionBackoffTracker,
  isSuggestionCacheHitSufficient,
  sanitizeNextStepSuggestion,
  SUGGESTION_TIMEOUT_MS,
} from '../next-step-suggestion.js';
import { isSideId } from '../side-chat.js';
import { readRuntimeConfig } from './config-values.js';
import { normalizeError } from './errors.js';
import type { RuntimeRunRecord } from './internal-types.js';
import { resolveEffectiveRuntimeSessionSettings } from './session-settings.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { type KodaXMessage, NEXT_STEP_SUGGESTION_PROMPT, peekLastSessionModelRequest } from '@kodax-ai/coding';
import { runWithProviderRequestAbortSignal, runWithProviderRequestObserver, withProviderRequestCredential } from '@kodax-ai/llm';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import type { createRunInputState } from './run-input-state.js';

interface SuggestionsDependencies {
  readonly inputState: Awaited<ReturnType<typeof createRunInputState>>;
}

export function createRunSuggestions(deps: Pick<RuntimeRunServiceDeps,
  'defaultConfigHome' | 'executionFacts' | 'isClosed' | 'permissions' | 'sessionViews'
  | 'settingsOwner' | 'userInputs'
>, owners: SuggestionsDependencies) {
  const { activeRunBySession, productQueue } = owners.inputState;

  // Any completed Run frees the Session, so queued product inputs continue
  // even when the finished Run was started through a legacy entry. An
  // accepted stop is an explicit user intent: never auto-continue the queue,
  // even when the executor still reports a completed phase — except a stop
  // whose durable reason records a user redirect, which explicitly asked to
  // continue with the retained follow-up input once the old Run settles.
  // Redirect-style steering is T07; plain-stop continuation never happens.
  // The executor Promise fact must also exist: the terminal-callback
  // fallback can settle a Run whose Promise was lost, and starting the
  // next batch then would race the unconfirmed old execution.
  const activeSuggestionControllers = new Map<string, AbortController>();
  const suggestionTracker = createSuggestionBackoffTracker();

  const cancelSessionSuggestionRequest = (sessionId?: string): void => {
    if (sessionId === undefined) {
      for (const controller of activeSuggestionControllers.values()) controller.abort();
      activeSuggestionControllers.clear();
      return;
    }
    const controller = activeSuggestionControllers.get(sessionId);
    if (controller !== undefined) {
      activeSuggestionControllers.delete(sessionId);
      controller.abort();
    }
  };

  const clearSessionSuggestion = (sessionId: string, submittedUserText?: string): void => {
    cancelSessionSuggestionRequest(sessionId);
    const changed = submittedUserText !== undefined
      ? suggestionTracker.onUserInput(sessionId, submittedUserText)
      : suggestionTracker.clear(sessionId);
    if (changed) deps.sessionViews.changed(sessionId, true);
  };

  // Read on every settled Run, so a config.update reaches the next one.
  const isNextStepSuggestionEnabled = (): boolean =>
    toClientConfig(readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json'))).nextStepSuggestion !== false;

  const maybeScheduleNextStepSuggestion = (record: RuntimeRunRecord): void => {
    if (deps.isClosed() || record.independentActorRef !== undefined) return;
    // Read-only peek so a subsequent manual /compact can still reuse the warm prefix.
    const recorded = peekLastSessionModelRequest(record.sessionId);
    if (record.phase !== 'completed' || record.stop !== undefined) return;
    if (record.typedByUser !== true) return;
    if (isSideId(record.sessionId)) return;
    if (record.admittedSessionContext?.runtimeInfo?.temporary === true) return;
    if (!isNextStepSuggestionEnabled()) return;
    if (productQueue.list(record.sessionId).length > 0 || activeRunBySession.has(record.sessionId)) return;

    const runStartedAt = record.startedAt ? Date.parse(record.startedAt) : 0;
    if (!recorded || (Number.isFinite(runStartedAt) && recorded.completedAt < runStartedAt)) return;
    if (!isSuggestionCacheHitSufficient(recorded.usage)) return;

    const sessionId = record.sessionId;
    const runId = record.runId;
    cancelSessionSuggestionRequest(sessionId);
    const controller = new AbortController();
    activeSuggestionControllers.set(sessionId, controller);
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, SUGGESTION_TIMEOUT_MS);
    timeout.unref?.();

    void (async () => {
      try {
        if (controller.signal.aborted || deps.isClosed()) return;
        const [pendingPerms, pendingInputs, settingsSnapshot] = await Promise.all([
          deps.permissions.service.listPending({ sessionId }),
          deps.userInputs.service.listPending({ sessionId }),
          deps.settingsOwner.read(sessionId),
        ]);
        if (controller.signal.aborted || deps.isClosed()) return;
        if (pendingPerms.length > 0 || pendingInputs.length > 0) return;
        const rawConfig = readRuntimeConfig(path.join(deps.defaultConfigHome, 'config.json'));
        const effectiveSettings = resolveEffectiveRuntimeSessionSettings(rawConfig, settingsSnapshot.value);
        if (effectiveSettings.permissionMode === 'plan') return;
        if (productQueue.list(sessionId).length > 0 || activeRunBySession.has(sessionId)) return;
        if (!suggestionTracker.shouldGenerate(sessionId)) return;

        const assistantMessage: KodaXMessage | undefined = recorded.assistantContent.length > 0
          ? { role: 'assistant', content: [...recorded.assistantContent] }
          : undefined;
        const suggestionMessages: KodaXMessage[] = [
          ...recorded.messages,
          ...(assistantMessage ? [assistantMessage] : []),
          { role: 'user', content: NEXT_STEP_SUGGESTION_PROMPT },
        ];
        const suggestionReasoning = recorded.reasoning;
        const suggestionModel = recorded.options.modelOverride ?? recorded.provider.getModel();
        const reasoningCapability = recorded.provider.getReasoningCapability?.(suggestionModel);
        const reasoningExplicitlyOff = suggestionReasoning === false
          || (typeof suggestionReasoning === 'object'
            && (suggestionReasoning.enabled === false || suggestionReasoning.effort === 'none'));
        const reasoningActive = !reasoningExplicitlyOff && (
          suggestionReasoning === true
          || typeof suggestionReasoning === 'object'
          || (reasoningCapability !== undefined && reasoningCapability !== 'none' && reasoningCapability !== 'prompt-only')
        );
        // Keep 160 output tokens when thinking is off; when thinking is active, avoid starving
        // text output or shrinking Anthropic native-budget thinking.budget_tokens (< 1024 -> 400).
        const suggestionMaxOutputTokens = !reasoningActive
          ? 160
          : reasoningCapability === 'native-budget'
            ? recorded.options.maxOutputTokensOverride
            : Math.max(2048, recorded.options.maxOutputTokensOverride ?? 0);
        const operationId = `suggestion_${randomUUID()}`;
        const result = await runWithProviderRequestObserver(
          (fact) => deps.executionFacts.provider(sessionId, { kind: 'operation', operation: 'session.suggestion', operationId }, fact),
          () => runWithProviderRequestAbortSignal(controller.signal, () => withProviderRequestCredential(
            recorded.provider,
            'next_step_suggestion',
            controller.signal,
            (activeSignal) => recorded.provider.stream(
              suggestionMessages,
              [...recorded.tools],
              recorded.system,
              suggestionReasoning,
              {
                ...recorded.options,
                ...(suggestionMaxOutputTokens !== undefined
                  ? { maxOutputTokensOverride: suggestionMaxOutputTokens }
                  : {}),
                messageCacheBreakpoint: recorded.messages.length > 0 ? recorded.messages.length : 'none',
                singleAttempt: true,
                ...(activeSignal !== undefined ? { signal: activeSignal } : {}),
              },
              activeSignal,
            ),
          )),
        );
        if (controller.signal.aborted || deps.isClosed()) return;
        if (productQueue.list(sessionId).length > 0 || activeRunBySession.has(sessionId)) return;
        const rawText = result.textBlocks.map(block => block.text).join('\n');
        const suggestionText = sanitizeNextStepSuggestion(rawText);
        if (!suggestionText) return;
        suggestionTracker.set(sessionId, { text: suggestionText, runId });
        deps.sessionViews.changed(sessionId, true);
      } catch (error: unknown) {
        // Fail open: the input box just stays empty. A newer input or closing cancels on purpose.
        if (timedOut) return;
        const cancelled = controller.signal.aborted || deps.isClosed();
        emitKodaXDiagnostic({
          source: 'runtime.next-step-suggestion',
          level: cancelled ? 'debug' : 'warn',
          message: cancelled ? 'Next-step suggestion was cancelled.' : 'Next-step suggestion generation failed.',
          detail: { sessionId, runId, error: normalizeError(error).message },
        });
      } finally {
        clearTimeout(timeout);
        if (timedOut) {
          emitKodaXDiagnostic({
            source: 'runtime.next-step-suggestion',
            level: 'warn',
            message: `Next-step suggestion timed out after ${SUGGESTION_TIMEOUT_MS} ms.`,
            detail: { sessionId, runId },
          });
        }
        if (activeSuggestionControllers.get(sessionId) === controller) {
          activeSuggestionControllers.delete(sessionId);
        }
      }
    })();
  };
  return {
    maybeScheduleNextStepSuggestion,
    clearSessionSuggestion,
    suggestionTracker,
    cancelSessionSuggestionRequest,
  };
}
