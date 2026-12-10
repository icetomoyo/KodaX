import { assertRuntimeTimeout } from './limits.js';
import type { CreateKodaXHostRuntimeOptions } from './types.js';

export function validateHostOptions(options: CreateKodaXHostRuntimeOptions): void {
  assertRuntimeTimeout(
    "permissionTimeoutMs",
    options.permissionTimeoutMs,
    0,
  );
  assertRuntimeTimeout(
    "userInputTimeoutMs",
    options.userInputTimeoutMs,
    0,
  );
  if (
    options.daemonHostRuntimeId !== undefined &&
    options.sharedDaemonHost !== true
  ) {
    throw new Error(
      "daemonHostRuntimeId is reserved for a claimed shared daemon owner.",
    );
  }
  if (
    options.daemonHostRuntimeId !== undefined &&
    !/^rt_[a-f0-9]{12}$/.test(options.daemonHostRuntimeId)
  ) {
    throw new Error("Invalid shared daemon Runtime owner identity.");
  }
  if (options.mode !== undefined && options.mode !== "embedded") {
    throw new Error(`Unsupported KodaX runtime mode: ${String(options.mode)}`);
  }
}
