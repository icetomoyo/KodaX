/**
 * @kodax-ai/repl/headless — the parts of the REPL package that work without
 * a terminal: config, integrations, sessions, permissions, command discovery,
 * review prompts and the session history projections. Importing the package
 * root also loads the terminal UI, so code that serves other clients, such as
 * the Host, imports from here.
 */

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

export {
  ConversationPageCacheCapacityError,
  SessionReadError,
  conversationHistoryFromCapture,
  createSessionConversationHistoryRevision,
  createSessionManager,
  emptyConversationEntryChain,
  extendConversationEntryChain,
} from './session/public-api.js';
export { isConversationTurnInput, scanConversationToolPairing } from './session/conversation-history.js';
export type {
  CompactSessionResult,
  DeleteSessionResult,
  FullTranscriptSessionData,
  SessionConversationHistoryData,
  SessionConversationHistoryEntry,
  SessionConversationHistoryIssue,
  SessionConversationHistoryStatus,
  SessionManager,
  SessionReadCapture,
  SessionReadOptions,
  SessionSummary,
  SessionTranscriptEntry,
} from './session/public-api.js';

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
export { bootstrapAutoMode } from './interactive/auto-mode-bootstrap.js';

export { commandDiscoveryDirs, discoverCommands, listRegisteredCommands } from './commands/index.js';
export type { CommandInfo } from './commands/index.js';
export {
  buildDisplayName as buildReviewDisplayName,
  buildReviewPrompt,
  buildReviewWorkflowRequest,
  parseReviewInvocation,
} from './commands/review-command.js';
export { buildLeanReviewPrompt } from './commands/agents-command.js';
export { formatWorkflowAgentDigest, inferWorkflowLocaleFromParts } from './commands/workflow-command-results.js';

export { createRecoveryHistoryItem, createRetryHistoryItem } from './ui/utils/retry-history.js';
export { restoreHistoryItemsFromSession } from './ui/utils/restore-history.js';
export { formatManagedTaskBreadcrumb } from './ui/utils/live-streaming.js';
export { buildManagedLiveEventDrafts } from './ui/InkREPL-live-event-drafts.js';
export {
  childActivityId, childActivityLabel, childActivitySource, suppressesChurnOverToolAction, toolActivityDetail,
  truncateChildActivityDetail,
} from './ui/view-models/child-activity.js';
export type { CreatableHistoryItem } from './ui/types.js';
