/**
 * KodaX AI - 独立的 LLM 抽象层
 *
 * @description 可被其他项目复用的 LLM Provider 抽象层
 * @module @kodax-ai/llm
 */

// ============== Types ==============
export { reconcileAssistantContent } from './assistant-content.js';
export { retainAnthropicNativeHistory } from './providers/anthropic-native-history.js';
export { projectResponsesMessages } from './providers/responses-messages.js';
export { replayableReasoning, withoutReplayArtifacts } from './providers/reasoning-replay.js';
export { KodaXOpenAIResponsesProvider } from './providers/openai-responses.js';
export { installCliWindowsProcessHelper } from './cli-events/process-tree.js';
export { runWithProviderRequestObserver, runWithAdditionalProviderRequestObserver, runWithProviderRequestAbortSignal, runWithProviderRequestRoute, runWithProviderRequestAttribution } from './provider-request-observation.js';
export type { ProviderRequestObservation } from './provider-request-observation.js';
export type {
  KodaXAssistantBlock,
  KodaXAnthropicHistory,
  KodaXInputTransformation,
  KodaXGenerationSource,
  KodaXImageBlock,
  KodaXVideoBlock,
  KodaXTextBlock,
  KodaXToolUseBlock,
  KodaXToolResultBlock,
  KodaXToolResultContentItem,
  KodaXToolResultTextItem,
  KodaXToolResultImageItem,
  KodaXToolResultVideoItem,
  KodaXImageRetention,
  KodaXThinkingBlock,
  KodaXRedactedThinkingBlock,
  KodaXCacheBoundary,
  KodaXContentBlock,
  KodaXMessage,
  KodaXEphemeralSuffix,
  KodaXTaskResultMetadata,
  KodaXTaskResultSource,
  KodaXTokenUsage,
  KodaXStreamResult,
  KodaXToolDefinition,
  KodaXToolCapabilities,
  KodaXModelDescriptor,
  KodaXProtocolFamily,
  KodaXOpenAICompatMaxOutputTokensField,
  KodaXCustomProviderConfig,
  KodaXProviderConfig,
  KodaXProviderTransport,
  KodaXProviderConversationSemantics,
  KodaXProviderMcpSupport,
  KodaXProviderContextFidelity,
  KodaXProviderToolCallingFidelity,
  KodaXProviderSessionSupport,
  KodaXProviderLongRunningSupport,
  KodaXProviderMultimodalSupport,
  KodaXProviderEvidenceSupport,
  KodaXProviderCapabilityProfile,
  KodaXProviderStreamOptions,
  KodaXProviderRequestMetadata,
  KodaXProviderRequestProjection,
  KodaXResponsesSocket,
  KodaXResponsesSocketFactory,
  KodaXCacheWriteUsage,
  KodaXCacheCapabilities,
  KodaXReasoningCapability,
  KodaXStableEffortIntent,
  KodaXWireReasoningEffort,
  KodaXReasoningEffortRequest,
  KodaXReasoningEffortPreset,
  KodaXReasoningEffortWireStrategy,
  KodaXThinkingWireStrategy,
  KodaXReasoningProfile,
  KodaXReasoningMode,
  KodaXThinkingDepth,
  KodaXTaskType,
  KodaXExecutionMode,
  KodaXRiskLevel,
  KodaXTaskComplexity,
  KodaXTaskWorkIntent,
  KodaXTaskFamily,
  KodaXTaskActionability,
  KodaXExecutionPattern,
  KodaXMutationSurface,
  KodaXAssuranceIntent,
  KodaXHarnessProfile,
  KodaXChildFanoutClass,
  KodaXReviewScale,
  KodaXTaskRoutingDecision,
  KodaXThinkingBudgetMap,
  KodaXTaskBudgetOverrides,
  KodaXReasoningRequest,
  KodaXReasoningResolution,
  KodaXNormalizedReasoningRequest,
  // v0.7.45 FEATURE_216 credential verification surface.
  KodaXVerifyStrategy,
  KodaXVerifyCredentialResult,
  KodaXListModelsResult,
} from './types.js';

export {
  createProviderCredentialLeaseScope,
  currentProviderCredentialLeaseProviders,
  deriveCurrentProviderCredentialLeaseScope,
  getScopedProviderCredential,
  hasProviderCredentialContext,
  hasScopedProviderCredentialAuthority,
  redactScopedProviderCredential,
  redactScopedProviderCredentialContent,
  runWithProviderCredentialLeaseScope,
  runWithProviderCredential,
  runWithoutProviderCredentialScope,
  withProviderRequestCredential,
} from './provider-credential-context.js';
export type {
  ProviderCredentialLeaseAccess,
  ProviderCredentialLeaseScope,
  ProviderCredentialAttribution,
  ProviderCredentialPurpose,
} from './provider-credential-context.js';

// ============== Errors ==============
export {
  KodaXError,
  KodaXProviderError,
  KodaXContextOverflowError,
  KodaXRateLimitError,
  KodaXNetworkError,
  KodaXReasoningEffortRejectedError,
  KodaXToolCallIdError,
  createCallerCallbackTracker,
  isCallerCallbackError,
} from './errors.js';
export type { KodaXProviderErrorMetadata, KodaXContextOverflowFacts, CallerCallbackTracker } from './errors.js';
export { isProviderQuotaError } from './retry/provider-quota.js';
export { serializeProviderCredentialGrant } from './credential-grant.js';
export type { ProviderCredentialGrant } from './credential-grant.js';

// ============== Constants ==============
export {
  KODAX_MAX_TOKENS,
  KODAX_API_MIN_INTERVAL,
  KODAX_CAPPED_MAX_OUTPUT_TOKENS,
  KODAX_ESCALATED_MAX_OUTPUT_TOKENS,
  KODAX_INTERRUPTED_TOOL_RESULT_MARKER,
} from './constants.js';

// ============== Timeout config ==============
export {
  parseTimeoutSecEnvMs,
  resolveLlmTimeoutConfig,
  timeoutSecToMs,
} from './timeouts.js';
export type {
  KodaXLlmTimeoutConfig,
  KodaXResolvedLlmTimeoutConfig,
} from './timeouts.js';

// ============== Capability learning ==============
export {
  addRejectedEffort,
  capabilityCacheKey,
  getRejectedEfforts,
  narrowReasoningProfile,
  removeCacheEntry,
  sanitizeCapabilityCache,
} from './capability-learning.js';
export type {
  CapabilityCache,
  CapabilityCacheEntry,
  CapabilityCacheSource,
} from './capability-learning.js';

// ============== Reasoning ==============
export {
  KODAX_REASONING_MODE_SEQUENCE,
  KODAX_STABLE_EFFORT_INTENTS,
  KODAX_DEFAULT_THINKING_BUDGETS,
  KODAX_REASONING_SAFETY_RESERVE,
  getReasoningCapability,
  isReasoningEnabled,
  normalizeReasoningRequest,
  normalizeReasoningEffortValue,
  mapLegacyReasoningModeToEffortIntent,
  effortToLegacyReasoningMode,
  parseReasoningEffortEnv,
  resolveReasoningEffort,
  resolveReasoningEffortForModelSwitch,
  getDefaultThinkingDepthForMode,
  resolveThinkingBudget,
  clampThinkingBudget,
  mapDepthToOpenAIReasoningEffort,
} from './reasoning.js';

// FEATURE_222 (R6) — canonical host-facing wire-effort resolver.
export { resolveWireEffort } from './wire-effort.js';
export type { ResolveWireEffortInput, ResolvedWireEffort } from './wire-effort.js';

// ============== Providers ==============
export {
  KodaXBaseProvider,
  KodaXAnthropicCompatProvider,
  KodaXOpenAICompatProvider,
  KodaXAcpProvider,
  KODAX_PROVIDERS,
  KODAX_PROVIDER_SNAPSHOTS,
  KODAX_DEFAULT_PROVIDER,
  getProvider,
  getProviderConfiguredCapabilityProfile,
  getProviderConfiguredReasoningCapability,
  normalizeCapabilityProfile,
  isProviderConfigured,
  getProviderModel,
  getProviderModels,
  getProviderList,
  isProviderName,
  createCustomProvider,
  validateCustomProviderConfig,
  registerCustomProviders,
  getCustomProvider,
  getCustomProviderCapabilityProfile,
  getCustomProviderVideoCapabilities,
  getCustomProviderTierModels,
  isCustomProviderName,
  getCustomProviderNames,
  getCustomProviderList,
  getCustomProviderModels,
  registerModelProvider,
  getRuntimeModelProvider,
  isRuntimeModelProviderName,
  getRuntimeModelProviderNames,
  getRuntimeModelProviderCredentialEnvironmentNames,
  clearRuntimeModelProviders,
  resolveProvider,
  isKnownProvider,
  getAvailableProviderNames,
  getProviderCredentialEnvironmentNames,
  // v0.7.43 SDK model-capability exposure (built-in + custom, no API key needed).
  getProviderModelDescriptors,
  getModelCapabilities,
  listBuiltinModelCapabilities,
  getCustomProviderModelDescriptors,
  getCustomModelCapabilities,
  listCustomProviderModelCapabilities,
  resolveProviderModelDescriptors,
  resolveModelCapabilities,
  listAllModelCapabilities,
  // v0.7.45 FEATURE_216 SDK credential verification + model listing.
  verifyProviderCredential,
  listProviderModels,
  runVerifyCredential,
  classifyVerifyError,
} from './providers/index.js';
export type { ProviderName, KodaXModelCapabilities, KodaXCustomProviderVideoCapabilities } from './providers/index.js';
export type {
  VerifyPrimitiveRunner,
  RunVerifyCredentialOpts,
} from './providers/index.js';
export {
  getCodexCliDefaultModel,
  getCodexCliKnownModels,
  getGeminiCliDefaultModel,
  getGeminiCliKnownModels,
} from './providers/cli-bridge-models.js';

// Tool-use input salvage helper. Exposed publicly for custom providers
// that extend KodaXBaseProvider directly (i.e. don't inherit the
// stream() implementation from KodaXAnthropicCompatProvider /
// KodaXOpenAICompatProvider) and therefore need to parse truncated
// `arguments` / `input_json_delta` buffers themselves on
// `stop_reason: max_tokens` / `finish_reason: length`. Same helper
// builtin compat paths use, so behavior stays consistent across
// transports. See `tool-input-parser.ts` JSDoc for the salvage strategy.
export { parseToolInputWithSalvage } from './providers/tool-input-parser.js';

// FEATURE_240 (v0.7.56): provider-neutral consumer-side stopReason classifier.
export { classifyStopReason, isCleanStop } from './stop-reason.js';

// Run-scoped config (concurrency-safe per-run overrides via AsyncLocalStorage).
export {
  runWithScopedConfig,
  getRunScopedConfig,
  resolvePromptCacheDisabled, resolveCacheWarmingMode,
  resolveWorkflowMaxConcurrency,
  isWireSessionId,
  WORKFLOW_MAX_CONCURRENCY_DEFAULT,
  WORKFLOW_MAX_CONCURRENCY_ABSOLUTE,
} from './run-scoped-config.js';
export type { KodaXRunScopedConfig } from './run-scoped-config.js';
export type { KodaXStopClass } from './stop-reason.js';

// ============== Cost Tracking ==============
export { DEFAULT_COST_RATES, getCostRate, getCostRateBasis, calculateCost, calculateCostWithCacheLifetimes } from './cost-rates.js';
export type { CostRate } from './cost-rates.js';
export {
  CACHE_WARMING_IDLE_CONTINUATION_PROBABILITY, CACHE_WARMING_MAX_IDLE_AGE_MS, CACHE_WARMING_MAX_IDLE_REFRESHES,
  CACHE_WARMING_MAX_RUN_AGE_MS, CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
  CACHE_WARMING_OPENAI_RESPONSES_MIN_OUTPUT_TOKENS, cacheRefreshDelayMs, cacheRefreshMaxOutputTokens,
  cacheRefreshPrices, decideCacheWarming, isLocalProviderBaseUrl, promptCacheLifetime, promptCacheLifetimeMs,
  replaysWithOutputCap,
} from './cache-warming.js';
export type {
  CacheRefreshOutputCapSource, CacheRefreshPrices, CacheWarmingBudget, CacheWarmingDecision, CacheWarmingMode,
  CacheWarmingPhase, PromptCacheLifetime,
} from './cache-warming.js';

export {
  createCostTracker,
  recordUsage,
  recordRetry,
  getSummary,
  formatCost,
  formatCostReport,
} from './cost-tracker.js';
export type {
  TokenUsageRecord,
  RetryRecord,
  ProviderCostSummary,
  SessionCostSummary,
  CostTracker,
  CostBasis,
} from './cost-tracker.js';

// ============== Model Tiers ==============
export {
  normalizeProviderModelTiers,
  resolveModelTier,
} from './model-tiers.js';
export type {
  KodaXModelTier,
  KodaXProviderModelTierConfig,
  KodaXModelTierTarget,
  KodaXModelTiersConfig,
  KodaXModelTierResolutionSource,
  ResolveModelTierInput,
  ResolvedModelTier,
} from './model-tiers.js';

// ============== Side Query (independent one-shot LLM invocation) ==============
export { sideQuery, resolveDefaultSideQueryReasoning, resolveSideQueryMaxOutputTokens } from './side-query.js';
export type {
  SideQueryRequest,
  SideQueryResult,
  SideQueryStopReason,
  SideQueryDiagnostics,
  SideQueryTerminalPhase,
} from './side-query.js';

// ============== Retry-After helper (FEATURE_130, v0.7.36) ==============
// Cross-provider Retry-After header parsing. Used inside the base
// provider's `withRateLimit` path so all built-in provider adapters get
// 4-form coverage (integer seconds / HTTP-date / Anthropic
// `retry-after-ms` / exponential backoff fallback) without touching
// each adapter individually. Re-exported so external consumers (custom
// providers, the REPL spinner, the cost tracker) can read the same
// shape that fires through `KodaXEvents.onRetryAfter`.
export { parseRetryAfter, extractHeadersFromError } from './retry/retry-after.js';
export type {
  ParseRetryAfterOptions,
  RetryAfterResult,
  RetryAfterSource,
} from './retry/retry-after.js';

// FEATURE_116 (v0.7.37) — cache boundary helpers. Producer side
// (`insertCacheBoundary`) is called by prompt assembly; consumer side
// (`lowerCacheBoundaries` / `stripCacheBoundaries`) is called by
// provider base classes during request lowering.
export {
  insertCacheBoundary,
  isCacheBoundary,
  lowerCacheBoundaries,
  stripCacheBoundaries,
} from './cache-control.js';
export type {
  KodaXAnthropicCacheableBlock,
  KodaXCacheLowerMode,
} from './cache-control.js';
export type {
  KodaXRetryAfterEvent,
  KodaXOnRetryAfterCallback,
} from './providers/base.js';

// ============== Capability Provider (absorbed from @kodax-ai/core in v0.7.35.1 FEATURE_142) ==============
// Originally extracted from @kodax-ai/coding/src/extensions/types.ts in FEATURE_082 (v0.7.24).
// Lives in @kodax-ai/llm because CapabilityProvider is the provider-shaped contract
// for data sources (MCP/RAG/custom indexes). The richer extension runtime
// (commands / files / logger) stays in @kodax-ai/coding/src/extensions/.
export type {
  CapabilityExecuteOptions,
  CapabilityReadOptions,
  CapabilityProgressUpdate,
  CapabilityKind,
  CapabilityPromptContextOptions,
  CapabilityProvider,
  CapabilityResult,
  CapabilitySearchFailure,
  CapabilitySearchFreshness,
  CapabilitySearchOptions,
  CapabilitySearchSnapshot,
} from './capability.js';

export { validateImageBytes } from './image-validation.js';
export type { ImageValidation } from './image-validation.js';
export {
  estimateImageTokens,
  estimateImageTokensForSize,
  prepareHistoryImages,
  prepareValidatedImageBlock,
  setImagePixelCap,
  withPreparedImageHistory,
} from './providers/image-serialization.js';
export { inspectPreparedImage, markPreparedImagesAccepted, reducePreparedImages, unacceptedPreparedImages } from './providers/image-serialization.js';
export { getRejectedImageHash } from './providers/rejected-image.js';
export { getPreparedImageDiagnostic, validateImageBytesInRun, UNSUPPORTED_MODEL_IMAGE_PLACEHOLDER } from './providers/image-serialization.js';
export { MISSING_IMAGE_PLACEHOLDER, UNSUPPORTED_TOOL_RESULT_IMAGE_PLACEHOLDER } from './providers/image-serialization.js';
export {
  DEFAULT_MAX_VIDEO_BYTES,
  UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER,
  MISSING_VIDEO_PLACEHOLDER,
  OVERSIZED_VIDEO_PLACEHOLDER,
  INVALID_VIDEO_PLACEHOLDER,
  collectVideoBlocks,
  detectVideoMediaType,
  prepareVideoBlock,
  prepareVideoFile,
  withPreparedVideoHistory,
  estimateVideoBytes,
  estimateVideoTokens,
  estimateVideoTokensForBytes,
  getPreparedVideoDiagnostic,
  inspectPreparedVideo,
  markPreparedVideosAccepted,
  unacceptedPreparedVideos,
} from './providers/video-serialization.js';
export type {
  KodaXVideoItem,
  PreparedVideo,
  PreparedVideoData,
  PreparedVideoDiagnostic,
} from './providers/video-serialization.js';
export { openOAuthSession, OAuthCredentialError } from './oauth/session.js';
export type { OAuthService, OAuthTokens, OAuthSessionRecord, OAuthSessionStore, OAuthRefreshDriver, OAuthCredentialSession } from './oauth/session.js';
export { createOAuthRefreshDriver } from './oauth/drivers.js';
export { createOAuthProviderConfig } from './oauth/provider-config.js';
export type { KodaXCloudConnection } from './types.js';
export { serializeCloudCredential } from './cloud/credentials.js';
export type { KodaXCloudCredential, KodaXCloudCredentialResolution } from './cloud/credentials.js';
export { createCloudProviderConfig } from './cloud/provider-config.js';
export { createGoogleCacheConnection, createGoogleCache, getGoogleCache, listGoogleCaches, updateGoogleCache, deleteGoogleCache } from './cloud/google-cache.js';
export type { KodaXGoogleCacheConnection, KodaXGoogleCacheReference, KodaXGoogleCacheExpiration, KodaXGoogleCacheRequest } from './types.js';
export type { KodaXCloudProviderInput } from './cloud/provider-config.js';
export { createProviderConnection, listProviderPresets } from './provider-presets.js';
export { refreshProviderModelCatalog, createMemoryModelCatalogStore } from './model-catalog.js';
export type { KodaXModelCatalogApi, KodaXModelCatalogConnection, KodaXCatalogQuote, KodaXCatalogModel, KodaXModelCatalogSnapshot,
  KodaXModelCatalogStore, KodaXRefreshModelCatalogOptions, KodaXRefreshModelCatalogResult } from './model-catalog-types.js';
export type { ProviderChatApi, ProviderPreset } from './provider-presets.js';
export { beginOAuthAuthorization } from './oauth/authorization.js';
export { beginDeviceAuthorization } from './oauth/device.js';
export type { OAuthAuthorization, OAuthLoginInput, OAuthLoginResult } from './oauth/authorization.js';
export type { OAuthDeviceAuthorization } from './oauth/device.js';
export { classify } from './operations/classify.js';
export { generateImages } from './operations/images.js';
export { submitDeferred, fetchDeferred, cancelDeferred, KodaXDeferredOutputError } from './operations/deferred.js';
export { createProviderOperationConnection } from './operations/connections.js';
export type { KodaXOperationConnection, KodaXClassifierApi, KodaXClassifierConnection, KodaXClassificationQuestion,
  KodaXClassificationRequest, KodaXClassificationAnswer, KodaXClassificationResult, KodaXOperationImage, KodaXGeneratedImage,
  KodaXImageConnection, KodaXImageRequest, KodaXImageResult, KodaXDeferredConnection, KodaXDeferredReference,
  KodaXDeferredRequest, KodaXDeferredResult } from './operations/types.js';

export { createFileProviderCredentialStore, createStoredProviderApiKeyReader, CredentialUpdateConflictError, restrictPathToOwner } from './auth-file.js';
export type { ProviderCredentialFileBinding, StoredProviderApiKey, ProviderApiKeyStatus, FileProviderCredentialStore,
  AtomicFileProviderCredentialStore, ProviderApiKeySnapshot, ProviderApiKeyMutation } from './auth-file.js';

export { credentialConnectionFingerprint } from './credential-connection.js';
export type { ProviderCredentialConnection } from './credential-connection.js';
export { createFileProviderCredentialAccess } from './file-credential-access.js';
export type { FileProviderCredentialAccessBinding } from './file-credential-access.js';
export { setAmbientProviderKeySource, type AmbientProviderKeySource } from './ambient-provider-key.js';
