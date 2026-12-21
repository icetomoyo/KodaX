import { isDeepStrictEqual } from 'node:util';
import type { KodaXToolDefinition } from '@kodax-ai/llm';

export interface JsonSchemaNode {
  readonly type?: string | readonly string[];
  readonly properties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean | JsonSchemaNode;
  readonly items?: JsonSchemaNode;
  readonly enum?: readonly unknown[];
  readonly const?: unknown;
  readonly anyOf?: readonly JsonSchemaNode[];
  readonly oneOf?: readonly JsonSchemaNode[];
  readonly allOf?: readonly JsonSchemaNode[];
  readonly $ref?: string;
  readonly not?: JsonSchemaNode;
  readonly if?: JsonSchemaNode;
  readonly then?: JsonSchemaNode;
  readonly else?: JsonSchemaNode;
  readonly patternProperties?: Readonly<Record<string, JsonSchemaNode>>;
  readonly description?: string;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly default?: unknown;
  readonly [key: string]: unknown;
}

export interface ScriptSignatureLeaf extends KodaXToolDefinition {
  readonly sideEffect?: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly serialScope?: string;
  readonly requiresSerialExecution?: (input: Record<string, unknown>) => boolean;
}

const TS_IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const MAX_SCHEMA_DEPTH = 6;
const MAX_INLINE_OBJECT_FIELDS = 3;
const MAX_INLINE_OBJECT_LENGTH = 100;
const MAX_NAMED_ALIASES = 64;
const MAX_OUTPUT_SCHEMA_CHARS = 4096;

interface AliasRegistry {
  readonly byBody: Map<string, string>;
  readonly usedNames: Set<string>;
  readonly decls: string[];
}

interface RenderContext {
  readonly registry: AliasRegistry;
  readonly root: JsonSchemaNode | undefined;
  readonly resolvingRefs: Set<string>;
}

function createAliasRegistry(): AliasRegistry {
  return { byBody: new Map(), usedNames: new Set(), decls: [] };
}

function cloneAliasRegistry(source: AliasRegistry): AliasRegistry {
  return {
    byBody: new Map(source.byBody),
    usedNames: new Set(source.usedNames),
    decls: [...source.decls],
  };
}

function resolveLocalJsonPointer(
  root: JsonSchemaNode | undefined,
  ref: string,
): { readonly target: JsonSchemaNode; readonly refName?: string } | undefined {
  if (!root || typeof root !== 'object') return undefined;
  if (ref === '#') return { target: root };
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
  return { target: current as JsonSchemaNode, refName: segments.at(-1) };
}

function hasTopLevelUnion(typeText: string): boolean {
  let braceDepth = 0;
  let angleDepth = 0;
  let parenDepth = 0;
  let inString: '"' | "'" | undefined;
  let escaped = false;
  for (let i = 0; i < typeText.length; i++) {
    const ch = typeText[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === inString) inString = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { inString = ch; continue; }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth -= 1;
    else if (ch === '<') angleDepth += 1;
    else if (ch === '>') angleDepth -= 1;
    else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth -= 1;
    else if (ch === '|' && braceDepth === 0 && angleDepth === 0 && parenDepth === 0) return true;
  }
  return false;
}

function intersectTypes(rawParts: readonly string[]): string {
  const unique: string[] = [];
  for (const part of rawParts) {
    if (part === 'unknown') continue;
    if (!unique.includes(part)) unique.push(part);
  }
  if (unique.length === 0) return 'unknown';
  if (unique.length === 1) return unique[0]!;
  return unique.map((part) => (hasTopLevelUnion(part) ? `(${part})` : part)).join(' & ');
}

function toPascalSegment(raw: string): string {
  const parts = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1));
  const joined = parts.join('');
  if (!joined) return 'Shape';
  return /^[0-9]/.test(joined) ? `T${joined}` : joined;
}

function schemaDocText(schema: JsonSchemaNode): string {
  const bounds = [
    schema.minimum !== undefined ? `min ${schema.minimum}` : '',
    schema.maximum !== undefined ? `max ${schema.maximum}` : '',
    schema.minItems !== undefined ? `${schema.minItems}+ items` : '',
    schema.maxItems !== undefined ? `at most ${schema.maxItems} items` : '',
    schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : '',
  ].filter(Boolean).join(', ');
  const text = [schema.description, bounds && `(${bounds})`].filter(Boolean).join(' ');
  return text ? `/** ${text.replace(/\*\//g, '* /')} */` : '';
}

function registerAlias(registry: AliasRegistry, preferredName: string, body: string): string {
  const existing = registry.byBody.get(body);
  if (existing) return existing;
  if (registry.decls.length >= MAX_NAMED_ALIASES) return body;
  let candidate = preferredName;
  let suffix = 2;
  while (registry.usedNames.has(candidate)) {
    candidate = `${preferredName}${suffix++}`;
  }
  registry.usedNames.add(candidate);
  registry.byBody.set(body, candidate);
  registry.decls.push(`type ${candidate} = ${body};`);
  return candidate;
}

function renderObjectSchema(
  schema: JsonSchemaNode,
  ctx: RenderContext,
  nameHint: string,
  depth: number,
  topLevelRole?: 'Input' | 'Result',
  preferInline = false,
): string {
  const entries = Object.entries(schema.properties ?? {});
  if (entries.length === 0) {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const valType = renderType(schema.additionalProperties, ctx, `${nameHint}Value`, depth + 1);
      return `Record<string, ${valType}>`;
    }
    return 'Record<string, unknown>';
  }
  if (depth >= MAX_SCHEMA_DEPTH) return 'Record<string, unknown>';

  const required = new Set(schema.required ?? []);
  const fieldParts = entries.map(([key, value]) => {
    const fieldHint = `${nameHint}${toPascalSegment(key)}`;
    const renderedValue = renderType(value, ctx, fieldHint, depth + 1);
    const propName = TS_IDENTIFIER.test(key) ? key : JSON.stringify(key);
    const opt = required.has(key) ? '' : '?';
    const doc = schemaDocText(value);
    return { doc, renderedValue, declaration: `${propName}${opt}: ${renderedValue}` };
  });

  const inlineFields = fieldParts.map(({ doc, declaration }) => (doc ? `${doc} ${declaration}` : declaration));
  const inline = `{ ${inlineFields.join('; ')} }`;
  const hasInlineBraces = fieldParts.some(({ renderedValue }) => renderedValue.includes('{'));
  const relaxedInline = Boolean(topLevelRole) || preferInline;
  const shouldExtract = relaxedInline
    ? (entries.length > MAX_INLINE_OBJECT_FIELDS || hasInlineBraces || inline.length > MAX_INLINE_OBJECT_LENGTH)
    : (entries.length >= 2 || hasInlineBraces || inline.length > 80);

  if (!shouldExtract) {
    return inline;
  }

  const multilineLines = fieldParts.flatMap(({ doc, declaration }) => (
    doc ? [`  ${doc}`, `  ${declaration};`] : [`  ${declaration};`]
  ));
  const body = `{\n${multilineLines.join('\n')}\n}`;
  const aliasName = topLevelRole ? `${nameHint}${topLevelRole}` : nameHint;
  return registerAlias(ctx.registry, aliasName, body);
}

function renderRef(
  ref: string,
  ctx: RenderContext,
  nameHint: string,
  depth: number,
): string {
  if (depth >= MAX_SCHEMA_DEPTH || ctx.resolvingRefs.has(ref)) return 'unknown';
  const resolved = resolveLocalJsonPointer(ctx.root, ref);
  if (!resolved) return 'unknown';
  ctx.resolvingRefs.add(ref);
  try {
    const refHint = resolved.refName ? toPascalSegment(resolved.refName) : nameHint;
    return renderType(resolved.target, ctx, refHint, depth + 1);
  } finally {
    ctx.resolvingRefs.delete(ref);
  }
}

function renderType(
  schema: JsonSchemaNode | undefined,
  ctx: RenderContext,
  nameHint: string,
  depth: number,
  topLevelRole?: 'Input' | 'Result',
  preferInline = false,
): string {
  if (!schema || typeof schema !== 'object') return 'unknown';

  const intersectionParts: string[] = [];
  if (schema.$ref !== undefined) {
    intersectionParts.push(renderRef(schema.$ref, ctx, nameHint, depth));
  }
  if (schema.allOf && schema.allOf.length > 0) {
    if (depth >= MAX_SCHEMA_DEPTH) return 'unknown';
    for (const [index, branch] of schema.allOf.entries()) {
      const branchHint = schema.allOf.length === 1 ? nameHint : `${nameHint}Part${index + 1}`;
      intersectionParts.push(renderType(branch, ctx, branchHint, depth + 1, undefined, true));
    }
  }
  if (intersectionParts.length > 0) {
    const hasOwnStructure = schema.const !== undefined
      || schema.enum !== undefined
      || (schema.anyOf !== undefined && schema.anyOf.length > 0)
      || (schema.oneOf !== undefined && schema.oneOf.length > 0)
      || (schema.properties !== undefined && Object.keys(schema.properties).length > 0)
      || (schema.additionalProperties !== undefined && typeof schema.additionalProperties === 'object')
      || schema.items !== undefined;
    if (hasOwnStructure) {
      const { $ref: _ref, allOf: _allOf, ...rest } = schema;
      intersectionParts.push(renderType(rest, ctx, nameHint, depth, topLevelRole, true));
    }
    return intersectTypes(intersectionParts);
  }

  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  const union = schema.anyOf ?? schema.oneOf;
  if (union && union.length > 0) {
    if (depth >= MAX_SCHEMA_DEPTH) return 'unknown';
    return union.map((branch, index) => renderType(
      branch,
      ctx,
      union.length === 1 ? nameHint : `${nameHint}Option${index + 1}`,
      depth + 1,
    )).join(' | ');
  }
  const types = Array.isArray(schema.type)
    ? schema.type
    : [schema.type ?? (schema.properties || (schema.additionalProperties && typeof schema.additionalProperties === 'object') ? 'object' : undefined)];
  return types.map((type) => {
    switch (type) {
      case 'string':
      case 'boolean':
      case 'null':
        return type;
      case 'number':
      case 'integer':
        return 'number';
      case 'array': {
        if (depth >= MAX_SCHEMA_DEPTH) return 'Array<unknown>';
        const itemType = renderType(schema.items, ctx, `${nameHint}Item`, depth + 1);
        return `Array<${itemType}>`;
      }
      case 'object':
        return renderObjectSchema(schema, ctx, nameHint, depth, topLevelRole, preferInline);
      default:
        return 'unknown';
    }
  }).join(' | ');
}

function formatLeafNote(tool: ScriptSignatureLeaf): string {
  const parts = [
    tool.description,
    tool.sideEffect && tool.sideEffect !== 'readonly' ? `Side effect: ${tool.sideEffect}.` : '',
    tool.serialScope
      ? `Serial scope: ${JSON.stringify(tool.serialScope)} (runs sequentially within scope; stops remaining same-scope calls in this cell if outcome is unknown or scope-invalidating error occurs).`
      : '',
  ].filter(Boolean);
  return parts.join(' ').replace(/\*\//g, '* /');
}

export function renderScriptToolSignatures(
  leaves: readonly ScriptSignatureLeaf[],
): { readonly typeDecls: readonly string[]; readonly signatures: readonly string[]; readonly typedLeafCount: number } {
  let registry = createAliasRegistry();
  const signatures: string[] = [];
  let typedLeafCount = 0;

  for (const tool of leaves) {
    const baseName = toPascalSegment(tool.name);
    const inputSchema = tool.input_schema as JsonSchemaNode | undefined;
    const inputType = renderType(
      inputSchema,
      { registry, root: inputSchema, resolvingRefs: new Set() },
      baseName,
      0,
      'Input',
    );

    let outputType: string | undefined;
    if (tool.outputSchema && typeof tool.outputSchema === 'object') {
      const staged = cloneAliasRegistry(registry);
      const declsBefore = staged.decls.length;
      const outputSchema = tool.outputSchema as JsonSchemaNode;
      const candidate = renderType(
        outputSchema,
        { registry: staged, root: outputSchema, resolvingRefs: new Set() },
        baseName,
        0,
        'Result',
      );
      const addedChars = staged.decls.slice(declsBefore).reduce((sum, decl) => sum + decl.length, 0) + candidate.length;
      if (candidate !== 'unknown' && addedChars <= MAX_OUTPUT_SCHEMA_CHARS) {
        registry = staged;
        outputType = candidate;
      }
    }

    if (outputType) typedLeafCount += 1;
    const leafReturn = outputType ? `Promise<Leaf<${outputType}>>` : 'Promise<Leaf>';
    signatures.push(`/** ${formatLeafNote(tool)} */\ntools[${JSON.stringify(tool.name)}](input: ${inputType}): ${leafReturn}`);
  }

  return { typeDecls: registry.decls, signatures, typedLeafCount };
}

function hasUnsupportedKeywords(schema: JsonSchemaNode): boolean {
  return schema.$ref !== undefined
    || schema.allOf !== undefined
    || schema.not !== undefined
    || schema.if !== undefined
    || schema.then !== undefined
    || schema.else !== undefined;
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesJsonType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'string': return typeof value === 'string';
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    default: return true;
  }
}

type ValidationOutcome =
  | { readonly kind: 'valid' }
  | { readonly kind: 'inconclusive' }
  | { readonly kind: 'invalid'; readonly error: string };

const VALID: ValidationOutcome = { kind: 'valid' };
const INCONCLUSIVE: ValidationOutcome = { kind: 'inconclusive' };

function validateNode(schema: JsonSchemaNode | undefined, value: unknown, path: string, depth: number): ValidationOutcome {
  if (!schema || typeof schema !== 'object') {
    return VALID;
  }
  if (depth > 16 || hasUnsupportedKeywords(schema)) {
    return INCONCLUSIVE;
  }

  let hasInconclusive = false;
  const label = path || 'input';
  if (schema.const !== undefined && !isDeepStrictEqual(value, schema.const)) {
    return { kind: 'invalid', error: `${label}: expected ${JSON.stringify(schema.const)}` };
  }
  if (schema.enum && !schema.enum.some((candidate) => isDeepStrictEqual(value, candidate))) {
    return { kind: 'invalid', error: `${label}: expected one of ${schema.enum.map((candidate) => JSON.stringify(candidate)).join(', ')}` };
  }

  if (schema.anyOf && schema.anyOf.length > 0) {
    let validCount = 0;
    let inconclusiveCount = 0;
    for (const branch of schema.anyOf) {
      const outcome = validateNode(branch, value, path, depth + 1);
      if (outcome.kind === 'valid') validCount += 1;
      else if (outcome.kind === 'inconclusive') inconclusiveCount += 1;
    }
    if (validCount === 0 && inconclusiveCount === 0) {
      return { kind: 'invalid', error: `${label}: value does not match any allowed schema` };
    }
    if (validCount === 0 && inconclusiveCount > 0) {
      hasInconclusive = true;
    }
  }
  if (schema.oneOf && schema.oneOf.length > 0) {
    let validCount = 0;
    let inconclusiveCount = 0;
    for (const branch of schema.oneOf) {
      const outcome = validateNode(branch, value, path, depth + 1);
      if (outcome.kind === 'valid') validCount += 1;
      else if (outcome.kind === 'inconclusive') inconclusiveCount += 1;
    }
    if (validCount > 1) {
      return { kind: 'invalid', error: `${label}: value matches multiple oneOf schemas (expected exactly 1)` };
    }
    if (inconclusiveCount > 0) {
      // Cannot prove whether an inconclusive branch matches; fail open on oneOf
      // and continue validating sibling constraints.
      hasInconclusive = true;
    } else if (validCount === 0) {
      return { kind: 'invalid', error: `${label}: value does not match any allowed schema` };
    }
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some((type) => matchesJsonType(type, value))) {
      return { kind: 'invalid', error: `${label}: expected ${allowedTypes.join(' | ')}, got ${describeRuntimeType(value)}` };
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      return { kind: 'invalid', error: `${label}: expected >= ${schema.minimum}, got ${value}` };
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      return { kind: 'invalid', error: `${label}: expected <= ${schema.maximum}, got ${value}` };
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      return { kind: 'invalid', error: `${label}: expected at least ${schema.minItems} items, got ${value.length}` };
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      return { kind: 'invalid', error: `${label}: expected at most ${schema.maxItems} items, got ${value.length}` };
    }
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const outcome = validateNode(schema.items, value[i], `${path}[${i}]`, depth + 1);
        if (outcome.kind === 'invalid') return outcome;
        if (outcome.kind === 'inconclusive') hasInconclusive = true;
      }
    }
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(record, key) || record[key] === undefined) {
        const missingPath = path ? `${path}.${key}` : key;
        return { kind: 'invalid', error: `missing required field ${JSON.stringify(missingPath)}` };
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, childValue] of Object.entries(record)) {
      if (childValue === undefined) continue;
      const childPath = path ? `${path}.${key}` : key;
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        const outcome = validateNode(properties[key], childValue, childPath, depth + 1);
        if (outcome.kind === 'invalid') return outcome;
        if (outcome.kind === 'inconclusive') hasInconclusive = true;
      } else if (schema.additionalProperties === false && !schema.patternProperties) {
        return { kind: 'invalid', error: `${childPath}: unexpected field` };
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        const outcome = validateNode(schema.additionalProperties, childValue, childPath, depth + 1);
        if (outcome.kind === 'invalid') return outcome;
        if (outcome.kind === 'inconclusive') hasInconclusive = true;
      }
    }
  }

  return hasInconclusive ? INCONCLUSIVE : VALID;
}

export function validateJsonSchemaInput(schema: JsonSchemaNode | undefined, value: unknown): string | undefined {
  const outcome = validateNode(schema, value, '', 0);
  return outcome.kind === 'invalid' ? outcome.error : undefined;
}
