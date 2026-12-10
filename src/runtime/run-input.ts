import type { NormalizedRuntimeRunInput, RuntimeArtifactStore, RuntimeRunInputOperation } from './internal-types.js';
import { MAX_RUNTIME_INPUT_PREVIEW_LENGTH, RUNTIME_ARTIFACT_KINDS } from './limits.js';
import type { RuntimeArtifact, RuntimeArtifactKind, RuntimeInput, RuntimeStartRunInput, RuntimeTextInput } from './types.js';
import { isRecord } from './validation.js';
import type {
  KodaXFileInputArtifact,
  KodaXImageInputArtifact,
  KodaXInputArtifact,
  KodaXVideoInputArtifact,
} from '@kodax-ai/coding';

export function normalizeRuntimeRunInput(
  input: RuntimeStartRunInput,
  artifacts: RuntimeArtifactStore,
  operation: RuntimeRunInputOperation,
): NormalizedRuntimeRunInput {
  const invocation: unknown = input.options?.toolInvocation;
  if (invocation !== undefined && (!isRecord(invocation) || typeof invocation.name !== 'string'
    || !invocation.name.trim() || !isRecord(invocation.input))) {
    throw Object.assign(new Error('toolInvocation requires a nonempty tool name and an object input.'),
      { code: 'invalid_argument', denialSource: 'runtime_contract' });
  }
  const items =
    input.input === undefined
      ? []
      : Array.isArray(input.input)
        ? [...input.input]
        : [input.input];
  const textItems = items.filter(
    (item): item is RuntimeTextInput => item.type === "text",
  );
  if (input.prompt !== undefined && textItems.length > 0) {
    throw new Error(
      `${operation} accepts either prompt or text input, not both`,
    );
  }
  if (textItems.length > 1) {
    throw new Error(`${operation} accepts at most one text input item`);
  }
  const prompt = input.prompt ?? textItems[0]?.text;
  if (prompt === undefined) {
    throw new Error(`${operation} requires prompt or text input`);
  }
  return {
    prompt,
    inputArtifacts: items.flatMap((item) =>
      runtimeInputToArtifacts(item, artifacts),
    ),
  };
}

function runtimeInputToArtifacts(
  input: RuntimeInput,
  artifacts: RuntimeArtifactStore,
): KodaXInputArtifact[] {
  if (input.type === "text") return [];
  if (input.type === "artifact_ref") {
    return runtimeArtifactToInputArtifacts(
      artifacts.resolve(input.artifactId),
      input.description,
    );
  }
  if (input.type === "image") {
    const artifact: KodaXImageInputArtifact = {
      kind: "image",
      path: input.path,
      ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
    };
    return [artifact];
  }
  if (input.type === "file") {
    const artifact: KodaXFileInputArtifact = {
      kind: "file",
      path: input.path,
      ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
      ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
    };
    return [artifact];
  }
  if (input.type === "video") {
    const artifact: KodaXVideoInputArtifact = {
      kind: "video",
      path: input.path,
      mediaType: input.mediaType,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.source !== undefined ? { source: input.source } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
    };
    return [artifact];
  }
  const unsupported = input as { readonly type?: unknown };
  throw new Error(
    `Unsupported runtime input type: ${String(unsupported.type)}`,
  );
}

function runtimeArtifactToInputArtifacts(
  artifact: RuntimeArtifact,
  description: string | undefined,
): KodaXInputArtifact[] {
  const resolvedDescription = description ?? artifact.description;
  if (artifact.kind === "image") {
    const inputArtifact: KodaXImageInputArtifact = {
      kind: "image",
      path: artifact.path,
      ...(artifact.mediaType !== undefined
        ? {
            mediaType:
              artifact.mediaType as KodaXImageInputArtifact["mediaType"],
          }
        : {}),
      ...(artifact.source !== undefined ? { source: artifact.source } : {}),
      ...(resolvedDescription !== undefined
        ? { description: resolvedDescription }
        : {}),
    };
    return [inputArtifact];
  }
  if (artifact.kind === "file") {
    const inputArtifact: KodaXFileInputArtifact = {
      kind: "file",
      path: artifact.path,
      ...(artifact.mediaType !== undefined
        ? { mediaType: artifact.mediaType }
        : {}),
      ...(artifact.mimeType !== undefined
        ? { mimeType: artifact.mimeType }
        : {}),
      ...(artifact.name !== undefined ? { name: artifact.name } : {}),
      ...(artifact.source !== undefined ? { source: artifact.source } : {}),
      ...(resolvedDescription !== undefined
        ? { description: resolvedDescription }
        : {}),
    };
    return [inputArtifact];
  }
  if (artifact.kind === "video") {
    const inputArtifact: KodaXVideoInputArtifact = {
      kind: "video",
      path: artifact.path,
      mediaType: (artifact.mediaType ??
        "video/mp4") as KodaXVideoInputArtifact["mediaType"],
      ...(artifact.name !== undefined ? { name: artifact.name } : {}),
      ...(artifact.source !== undefined ? { source: artifact.source } : {}),
      ...(resolvedDescription !== undefined
        ? { description: resolvedDescription }
        : {}),
    };
    return [inputArtifact];
  }
  throw new Error(
    `Unsupported runtime artifact kind: ${String(artifact.kind)}`,
  );
}

export function isRuntimeArtifactKind(kind: unknown): kind is RuntimeArtifactKind {
  return typeof kind === "string" && RUNTIME_ARTIFACT_KINDS.has(kind);
}

export function previewQueuedInput(prompt: string): string {
  return prompt.length <= MAX_RUNTIME_INPUT_PREVIEW_LENGTH
    ? prompt
    : `${prompt.slice(0, MAX_RUNTIME_INPUT_PREVIEW_LENGTH - 1)}…`;
}

/** Retired Run inputs are still accepted, so the caller learns here that they changed nothing. */
export function retiredRunInputWarnings(input: RuntimeStartRunInput): string[] {
  const warnings: string[] = [];
  if (input.mode === "coding") {
    warnings.push("runs.start mode 'coding' is retired and ignored; every root Run uses the managed Worker.");
  }
  if (input.options?.agentMode === "sa") {
    warnings.push("options.agentMode 'sa' is retired and ignored; every root Run uses the managed Worker.");
  }
  return warnings;
}
