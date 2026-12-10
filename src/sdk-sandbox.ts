/**
 * SDK subpath entry — `@kodax-ai/kodax/sandbox`.
 *
 * Sandbox is a standalone containment capability. Auto[LLM] uses it for
 * selected shell calls, while SDK embedders can independently run their own
 * commands or scripts with explicit filesystem, network, environment, output,
 * and timeout controls. Doctor never runs setup. Embedders may call activation
 * from their own interactive onboarding surface; ordinary Runtime/daemon calls
 * never elevate automatically.
 */

export {
  KODAX_ASRT_VERSION,
  doctorSandboxExecution as doctorKodaXSandbox,
  prepareSandboxRuntimeForSetup as activateKodaXSandbox,
  runKodaXSandboxed,
  sandboxRuntimeCapability as getKodaXSandboxCapability,
  sandboxSetupGuidance as getKodaXSandboxSetupGuidance,
  setupSandboxRuntime as setupKodaXSandbox,
} from '@kodax-ai/host/internal/sandbox-runtime';

export type {
  KodaXSandboxFilesystemPolicy,
  KodaXSandboxCapability,
  KodaXSandboxNetworkPolicy,
  KodaXSandboxRunInput,
  KodaXSandboxRunResult,
  SandboxRuntimeDoctorResult as KodaXSandboxDoctorResult,
  SandboxSetupOutcome as KodaXSandboxSetupOutcome,
} from '@kodax-ai/host/internal/sandbox-runtime';

export type {
  SandboxSetupErrorCode as KodaXSandboxSetupErrorCode,
  SandboxSetupPhase as KodaXSandboxSetupPhase,
} from '@kodax-ai/host/internal/windows-elevated-setup';
