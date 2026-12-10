export { providerOAuthStore, migrateProviderOAuthRegistration } from '@kodax-ai/host/internal/provider-oauth-store';
export { inspectStorageRepair, inspectStorageRepairCandidate, applyStorageRepair, confirmStorageRepair } from '@kodax-ai/host/internal/storage-repair';
export type { StorageRepairTarget, StorageRepairPlan, StorageRepairReceipt } from '@kodax-ai/host/internal/storage-repair';
export { loginProviderOAuth } from '@kodax-ai/host/internal/provider-oauth-login';
export type { ProviderOAuthLoginInput } from '@kodax-ai/host/internal/provider-oauth-login';
export { createEncryptedOAuthSessionStore, createWindowsOAuthSessionStore } from '@kodax-ai/host/internal/oauth-session-store';
export type { OAuthSessionSealer } from '@kodax-ai/host/internal/oauth-session-store';
export { createNativeCloudCredentialResolver } from '@kodax-ai/host/internal/native-cloud-credentials';
export { createProviderCredentialAuthorizer } from '@kodax-ai/host/internal/provider-credential-authorizer';
export type { ProviderCredentialSource, ProviderCredentialAuthorizer } from '@kodax-ai/host/internal/provider-credential-authorizer';
export { createProviderCredentialManager } from '@kodax-ai/host/internal/provider-credential-manager';
export type { ProviderCredentialManager, ProviderCredentialStatus } from '@kodax-ai/host/internal/provider-credential-manager';
export { copyKodaXDataRoot, KODAX_DATA_ROOT_COPY_MARKER, KodaXDataRootCopyError } from '@kodax-ai/host/internal/data-root-copy';
export type {
  CopyKodaXDataRootOptions, CopyKodaXDataRootProgress, CopyKodaXDataRootResult, CopyKodaXDataRootSkipped,
  KodaXDataRootCopyErrorCode,
} from '@kodax-ai/host/internal/data-root-copy';
/** A Host in this process, serving its own home to in-memory clients. */
export { createKodaXHost } from '@kodax-ai/host';
export type { CreateKodaXHostOptions, KodaXHost, KodaXHostConnectOptions } from '@kodax-ai/host';
export type { KodaXHostExtension } from '@kodax-ai/host/internal/host-assembly';
/** Public connections to the single product Host. Owner assembly stays internal. */
export { bindOAuthCredentials } from '@kodax-ai/host/internal/oauth-credential-binding';
export type { RuntimeOAuthCredentialBinding } from '@kodax-ai/host/internal/oauth-credential-binding';
export { bindCloudCredentials } from '@kodax-ai/host/internal/cloud-credential-binding';
export type { RuntimeCloudCredentialBinding } from '@kodax-ai/host/internal/cloud-credential-binding';
export {
  RUNTIME_REDIRECT_STOP_REASON,
  RuntimeAutoModeConfigurationError,
  RuntimeHostMigrationRequiredError,
  captureRuntimeSessionDiagnostics,
  getKodaXRuntimeOwnerState,
  handleRuntimePermissionRequest,
  parseRuntimeEvent,
  waitForRuntimeDaemonShutdown,
} from './sdk-runtime.js';

// Contract types for the public ownership, diagnostics, event and permission helpers.
export type {
  KodaXRuntime,
  RuntimeDaemonShutdownVerification, RuntimeDaemonShutdownVerificationInput, RuntimeDaemonShutdownVerificationOwner,
  RuntimeEvent, RuntimeEventParseResult,
  RuntimeOwnerIdentity, RuntimeOwnerPolicyState, RuntimeOwnerState,
  RuntimePermissionPrompt, RuntimePermissionPromptContext, RuntimePermissionPromptResolution, RuntimePermissionRequest,
  RuntimeSessionDiagnostics, RuntimeSessionDiagnosticsInput,
} from './sdk-runtime.js';

// Trusted Main credential brokers and existing Space integration consumers.
export type {
  RuntimeConnectionState, RuntimeDaemonManagementService, RuntimeDaemonManagementState,
  RuntimeDaemonRunService, RuntimeDaemonStartRunInput, RuntimeIntegrationHealth,
  RuntimeRunHandle, RuntimeRunResult, RuntimeRunStatus,
  RuntimeScopedCredentialBroker, RuntimeScopedCredentialRequest,
  RuntimeSession, RuntimeSessionService, RuntimeSessionStatus,
} from './sdk-runtime.js';
