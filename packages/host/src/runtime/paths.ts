import type { CreateKodaXHostRuntimeOptions } from './types.js';
import path from 'node:path';

/** The `.kodax` directory that holds this Runtime's `runtime/` state. */
export function resolveRuntimeStateHome(options: CreateKodaXHostRuntimeOptions): string {
  if (options.configHome !== undefined) return path.resolve(options.configHome);
  const baseDir = options.homeDir
    ? path.resolve(options.homeDir)
    : options.sessionsDir
      ? path.resolve(options.sessionsDir, "..")
      : process.cwd();
  return path.join(baseDir, ".kodax");
}

export function resolveRuntimeSessionsDir(
  options: Pick<CreateKodaXHostRuntimeOptions, "homeDir" | "configHome" | "sessionsDir">,
): string | undefined {
  if (options.sessionsDir !== undefined) {
    return path.resolve(options.sessionsDir);
  }
  const configHome = resolveRuntimeConfigHome(options);
  return configHome === undefined ? undefined : path.join(configHome, "sessions");
}

/** The data root a Host runtime was given, else the `.kodax` of its `homeDir`. */
export function resolveRuntimeConfigHome(
  options: Pick<CreateKodaXHostRuntimeOptions, "homeDir" | "configHome">,
): string | undefined {
  if (options.configHome !== undefined) return path.resolve(options.configHome);
  if (options.homeDir !== undefined) return path.join(path.resolve(options.homeDir), ".kodax");
  return undefined;
}

function encodeRuntimePathComponent(value: string): string {
  return Buffer.from(value, "utf-8").toString("base64url") || "_";
}
