/** Embedded Runtime contract for the SDK and the Host. */
export type * from './runtime/types.js';
export { parseRuntimeEvent } from "./runtime-event.js";
export { RuntimeHostMigrationRequiredError, waitForRuntimeDaemonShutdown, getKodaXRuntimeOwnerState } from './runtime/ownership.js';
export { RuntimeAutoModeConfigurationError } from './runtime/errors.js';
export { readHostRuntimeConfig } from './runtime/config-values.js';
export { handleRuntimePermissionRequest } from './runtime/permission-gate.js';
export { captureRuntimeSessionDiagnostics } from './runtime/diagnostics.js';
export {
  RUNTIME_REDIRECT_STOP_REASON,
  RUNTIME_TIME_LIMIT_STOP_REASON,
  RUNTIME_TOKEN_LIMIT_STOP_REASON,
} from './runtime/limits.js';
export { createKodaXHostRuntime } from './runtime/assembly.js';
export { encodeRuntimeTranscriptCursor, decodeRuntimeTranscriptCursor } from './runtime/transcript.js';
