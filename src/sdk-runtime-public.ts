export { providerOAuthStore, migrateProviderOAuthRegistration } from './provider-oauth-store.js';
export { inspectStorageRepair, inspectStorageRepairCandidate, applyStorageRepair, confirmStorageRepair } from './storage-repair.js';
export type { StorageRepairTarget, StorageRepairPlan, StorageRepairReceipt } from './storage-repair.js';
export { loginProviderOAuth } from './provider-oauth-login.js';
export type { ProviderOAuthLoginInput } from './provider-oauth-login.js';
export { createEncryptedOAuthSessionStore, createWindowsOAuthSessionStore } from './oauth-session-store.js';
export type { OAuthSessionSealer } from './oauth-session-store.js';
export { createNativeCloudCredentialResolver } from './native-cloud-credentials.js';
export { createProviderCredentialAuthorizer } from './provider-credential-authorizer.js';
export type { ProviderCredentialSource, ProviderCredentialAuthorizer } from './provider-credential-authorizer.js';
export { createProviderCredentialManager } from './provider-credential-manager.js';
export type { ProviderCredentialManager, ProviderCredentialStatus } from './provider-credential-manager.js';
export { copyKodaXDataRoot, KODAX_DATA_ROOT_COPY_MARKER, KodaXDataRootCopyError } from './data-root-copy.js';
export type {
  CopyKodaXDataRootOptions, CopyKodaXDataRootProgress, CopyKodaXDataRootResult, CopyKodaXDataRootSkipped,
  KodaXDataRootCopyErrorCode,
} from './data-root-copy.js';
/** A Host in this process, serving its own home to in-memory clients. */
export { createKodaXHost } from './kodax-host.js';
export type { CreateKodaXHostOptions, KodaXHost, KodaXHostConnectOptions } from './kodax-host.js';
export type { KodaXHostExtension } from './host-assembly.js';
/** Public connections to the single product Host. Owner assembly stays internal. */
export { bindOAuthCredentials } from './oauth-credential-binding.js';
export type { RuntimeOAuthCredentialBinding } from './oauth-credential-binding.js';
export { bindCloudCredentials } from './cloud-credential-binding.js';
export type { RuntimeCloudCredentialBinding } from './cloud-credential-binding.js';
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
