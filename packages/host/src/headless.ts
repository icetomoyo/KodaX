/** Host configuration, session storage, command discovery and history projections. */
export {
  KODAX_CONFIG_ENV_BINDINGS,
  KODAX_DIR,
  KODAX_VERSION,
  applyConfigEnvironment,
  applyExecutionConfigEnvironment,
  getProviderList,
  getProviderReasoningEffortOptions,
  inspectConfigEnvironmentSource,
  loadConfig,
  prepareRuntimeConfig,
  saveConfig,
} from './common/utils.js';
export { probeProviderReasoningEfforts } from './common/capability-probe.js';
export { listCustomProviders, removeCustomProvider, upsertCustomProvider } from './common/custom-providers.js';
export { CoreConfigReadError, withCoreConfigWriteLock, writeCoreConfigAtomically } from './common/core-config-lock.js';
export {
  getMcpServerConfig, listMcpServers, removeMcpServer, upsertMcpServer, validateMcpServerConfig,
} from './common/mcp-servers.js';
export {
  IntegrationConfigController,
  parseExtensionsIntegrationDocument,
  parseMcpIntegrationDocument,
  readExtensionsIntegration,
  readMcpIntegration,
  resolveIntegrationConfigPath,
  writeIntegrationDocument,
} from './common/integration-config.js';
export type {
  ExtensionsIntegrationDocument, IntegrationConfigSnapshot, IntegrationConfigStatus, McpIntegrationDocument,
} from './common/integration-config.js';

export * from './session/public-api.js';
export { isConversationTurnInput, scanConversationToolPairing } from './session/conversation-history.js';
export { FileSessionStorage, type PreparedSessionAppendBaseline, type PreparedSessionTailDelta } from './session/storage.js';
export { dedupeSessions, type SessionDedupeReport } from './session/dedupe.js';
export { formatSessionTimestamp } from './session/session-recency.js';
export type { SessionPickerItem } from './session/picker-item.js';

export {
  FILE_MODIFICATION_TOOLS,
  computeConfirmTools,
  getPlanModeBlockReason,
  isAlwaysConfirmPath,
  isBashReadCommand,
  isBashReadCommandAutoAllowed,
  isCommandOnProtectedPath,
  normalizePermissionMode,
  replBashPathSignalCollector,
} from './permission/index.js';
export { bootstrapAutoMode } from './permission/auto-mode-bootstrap.js';

export { commandDiscoveryDirs, discoverCommands, listRegisteredCommands } from './commands/inventory.js';
export type { CommandInfo } from './commands/inventory.js';
export {
  buildDisplayName as buildReviewDisplayName,
  buildReviewPrompt,
  buildReviewWorkflowRequest,
  parseReviewInvocation,
} from './commands/review-prompt.js';
export { buildLeanReviewPrompt } from './commands/agents-prompt.js';
export { formatWorkflowAgentDigest, inferWorkflowLocaleFromParts } from './commands/workflow-command-results.js';

export { createRecoveryHistoryItem, createRetryHistoryItem } from './history/retry-history.js';
export { restoreHistoryItemsFromSession } from './history/restore-history.js';
export { formatManagedTaskBreadcrumb } from './history/live-streaming.js';
export { buildManagedLiveEventDrafts } from './history/live-event-drafts.js';
export {
  childActivityId, childActivityLabel, childActivitySource, suppressesChurnOverToolAction, toolActivityDetail,
  truncateChildActivityDetail,
} from './history/child-activity.js';
export type { CreatableHistoryItem } from './history/types.js';
export {
  extractHistorySeedsFromMessage, extractHistorySeedsFromMessages, type HistorySeedSourceMessage, type RestoredHistorySeed,
} from './history/message-utils.js';
export type { RestoreHistoryItemsFromSessionInput } from './history/restore-history.js';
export {
  KODAX_CONFIG_FILE, KODAX_EXAMPLE_CONFIG_FILE, KODAX_INTEGRATION_EXAMPLE_FILES, ensureExampleConfigFiles,
  getConfigTemplate, getGitRoot, resolveRuntimeEffortSelection, resolveRuntimeModelSelection, resolveRuntimeProviderSelection,
} from './common/utils.js';
export { getProviderSetupCatalog, inspectProviderSetupReadiness } from './common/provider-setup.js';
export { migrateLegacyIntegrationConfig, planLegacyIntegrationMigration } from './common/integration-config.js';
