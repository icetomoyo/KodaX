import { normalizeError } from './errors.js';
import { isRecord } from './validation.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { type ProposedFileChange, proposeFileChange } from '@kodax-ai/coding';

const PERMISSION_PREVIEW_MAX_LENGTH = 8_192;

export const PERMISSION_PREVIEW_SCAN_MAX_LENGTH = 16_384;

const PERMISSION_PREVIEW_ARRAY_MAX_ITEMS = 16;

const PERMISSION_PREVIEW_FIELD_LIMITS = {
  command: 2_048,
  description: 1_024,
  file_path: 1_024,
  path: 1_024,
  paths: 1_024,
  cwd: 1_024,
  url: 1_024,
  preview: 2_048,
} as const;

const PERMISSION_SENSITIVE_KEY =
  /(?:api[_-]?key|authorization|cookie|credential|password|secret|token)/i;

export function redactPermissionPreviewString(value: string): string {
  return value
    .replace(
      /-----BEGIN ([A-Z0-9][A-Z0-9 _-]{0,63})-----[\s\S]*?(?:-----END \1-----|$)/gi,
      "[REDACTED_PEM]",
    )
    .replace(
      /^([ \t]*(?:api[_-]?key|access[_-]?key|access[_-]?token|auth(?:orization)?[_-]?token|client[_-]?secret|cookie|credential|password|private[_-]?key|refresh[_-]?token|secret|token)\s*:\s*[>|][-+0-9]*[ \t]*\r?\n)(?:(?:[ \t]+[^\r\n]*(?:\r?\n|$)))+/gim,
      "$1  [REDACTED]\n",
    )
    .replace(
      /\b((?=[a-z0-9_]*(?:api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|private[_-]?key|refresh[_-]?token|secret|token))[a-z_][a-z0-9_]*)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /((?:["']?(?:api[_-]?key|access[_-]?key|access[_-]?token|auth(?:orization)?[_-]?token|client[_-]?secret|cookie|credential|password|private[_-]?key|refresh[_-]?token|secret|token)["']?)\s*:\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      '$1"[REDACTED]"',
    )
    .replace(
      /(--(?:(?:api|access|auth|id|refresh)[_-]?(?:key|token)|authorization|client[_-]?secret|password|private[_-]?key|secret|token))(?:=|\s+)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/gi,
      "$1=[REDACTED]",
    )
    .replace(
      /\b((?:proxy-)?authorization|cookie|x-api-key)(\s*:\s*)(?:bearer\s+|basic\s+)?[^\s"';&|]+/gi,
      "$1$2[REDACTED]",
    )
    .replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[REDACTED]@");
}

/** What a file tool would change, for the person asked to approve it. A file that cannot be read leaves the approval without one. */
export async function proposedChange(
  tool: string,
  input: Readonly<Record<string, unknown>>,
  executionCwd: string,
): Promise<ProposedFileChange | undefined> {
  try {
    return await proposeFileChange(tool, input, executionCwd);
  } catch (error: unknown) {
    emitKodaXDiagnostic({
      source: "runtime.permission",
      level: "warn",
      message: `The ${tool} approval goes without a diff: the file could not be read.`,
      detail: normalizeError(error),
    });
    return undefined;
  }
}

export function previewInput(input: Readonly<Record<string, unknown>>): string {
  try {
    return buildPermissionInputPreview(input);
  } catch {
    // Tool inputs may originate in extensions or remote hosts. Proxy traps and
    // exotic descriptors must not crash the permission owner or leak their
    // exception text into a shared request.
    return '{"__truncated":true}';
  }
}

function buildPermissionInputPreview(
  input: Readonly<Record<string, unknown>>,
): string {
  const summary: Record<string, unknown> = {};
  // A preview is intentionally a partial, fixed-field projection. Starting
  // truncated avoids enumerating an attacker-controlled input graph merely to
  // discover omitted keys; work stays bounded to the whitelist below.
  let truncated = true;
  for (const [key, maxLength] of Object.entries(
    PERMISSION_PREVIEW_FIELD_LIMITS,
  )) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !descriptor.enumerable || !("value" in descriptor))
      continue;
    if (PERMISSION_SENSITIVE_KEY.test(key)) {
      summary[key] = "[REDACTED]";
      continue;
    }
    const value = descriptor.value;
    if (typeof value === "string") {
      const scanned = value.slice(0, PERMISSION_PREVIEW_SCAN_MAX_LENGTH);
      const redacted = redactPermissionPreviewString(scanned);
      summary[key] =
        redacted.length <= maxLength
          ? redacted
          : `${redacted.slice(0, Math.max(0, maxLength - 1))}…`;
      truncated ||=
        value.length > scanned.length || redacted.length > maxLength;
      continue;
    }
    if (key === "paths" && Array.isArray(value)) {
      const paths: string[] = [];
      for (const item of value.slice(0, PERMISSION_PREVIEW_ARRAY_MAX_ITEMS)) {
        if (typeof item !== "string") {
          truncated = true;
          continue;
        }
        const scanned = item.slice(0, PERMISSION_PREVIEW_SCAN_MAX_LENGTH);
        const redacted = redactPermissionPreviewString(scanned);
        paths.push(redacted.slice(0, maxLength));
        truncated ||=
          item.length > scanned.length || redacted.length > maxLength;
      }
      truncated ||= value.length > PERMISSION_PREVIEW_ARRAY_MAX_ITEMS;
      summary[key] = paths;
      continue;
    }
    if (
      typeof value === "boolean" ||
      typeof value === "number" ||
      typeof value === "bigint"
    ) {
      summary[key] = typeof value === "bigint" ? value.toString() : value;
      continue;
    }
    truncated = true;
  }
  if (truncated) summary.__truncated = true;
  const summarized = JSON.stringify(summary);
  if (summarized.length <= PERMISSION_PREVIEW_MAX_LENGTH) return summarized;
  return '{"__truncated":true}';
}

export function normalizePermissionInputPreview(inputPreview: string): string {
  if (inputPreview.length > PERMISSION_PREVIEW_SCAN_MAX_LENGTH) {
    return previewInput({
      preview: inputPreview.slice(0, PERMISSION_PREVIEW_SCAN_MAX_LENGTH),
    });
  }
  try {
    const parsed = JSON.parse(inputPreview) as unknown;
    return previewInput(isRecord(parsed) ? parsed : { value: parsed });
  } catch {
    return previewInput({ preview: inputPreview });
  }
}
