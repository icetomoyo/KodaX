import { createRuntimeConflictError } from './errors.js';
import type { RuntimeSessionStopRecord } from './internal-types.js';
import type { RuntimeSessionCancelInput } from './types.js';
import { isRecord } from './validation.js';
import * as fs from 'node:fs';
import path from 'node:path';

export function sessionStopConflict(message: string, denialSource: string): Error {
  return Object.assign(createRuntimeConflictError(message, 0), {
    denialSource, retryable: false, operation: "sessions.cancel",
    data: { denialSource, retryable: false, operation: "sessions.cancel" },
  });
}

export function assertSessionStopBinding(record: RuntimeSessionStopRecord, input: RuntimeSessionCancelInput): void {
  if (record.sessionId !== input.sessionId || record.expectedRunId !== input.expectedRunId
    || record.requestId !== input.requestId) {
    throw sessionStopConflict("Session Stop request identity cannot be rebound", "session_binding");
  }
}

export function readRuntimeSessionStopRecord(file: string): RuntimeSessionStopRecord | undefined {
  if (!fs.existsSync(file)) return undefined;
  let value: unknown;
  try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw sessionStopConflict("Session Stop control record contains invalid JSON", "control_record");
  }
  if (!isRecord(value) || value.version !== 1 || typeof value.sessionId !== "string"
    || typeof value.expectedRunId !== "string" || typeof value.requestId !== "string"
    || typeof value.frontier !== "number" || !Number.isSafeInteger(value.frontier) || value.frontier < 0
    || !Array.isArray(value.runIds) || !value.runIds.length
    || !value.runIds.every((id: unknown) => typeof id === "string") || !isRecord(value.identity)
    || (value.identity.surface !== undefined && typeof value.identity.surface !== "string")
    || (value.identity.profileId !== undefined && typeof value.identity.profileId !== "string")) {
    throw sessionStopConflict("Session Stop control record is invalid", "control_record");
  }
  return value as unknown as RuntimeSessionStopRecord;
}

/** A partially delivered durable Stop still owns every member of its fixed frontier. */
export function assertGenerationOutsideSessionStops(runtimeDir: string, sessionId: string, runIds: readonly string[]): void {
  const directory = path.join(runtimeDir, 'session-stops');
  let files: string[];
  try { files = fs.readdirSync(directory); }
  catch (error) {
    if (isRecord(error) && error.code === 'ENOENT') return;
    throw error;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    const stop = readRuntimeSessionStopRecord(path.join(directory, file));
    if (stop?.sessionId === sessionId && runIds.some(runId => stop.runIds.includes(runId))) {
      throw sessionStopConflict('Generation recovery is blocked by a durable Session Stop.', 'session_stop');
    }
  }
}
