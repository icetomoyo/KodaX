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
  registry: AliasRegistry,
  nameHint: string,
  depth: number,
  topLevelRole?: 'Input' | 'Result',
): string {
  const entries = Object.entries(schema.properties ?? {});
  if (entries.length === 0) {
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      const valType = renderType(schema.additionalProperties, registry, `${nameHint}Value`, depth + 1);
      return `Record<string, ${valType}>`;
    }
    return 'Record<string, unknown>';
  }
  if (depth >= MAX_SCHEMA_DEPTH) return 'Record<string, unknown>';

  const required = new Set(schema.required ?? []);
  const fieldParts = entries.map(([key, value]) => {
    const fieldHint = `${nameHint}${toPascalSegment(key)}`;
    const renderedValue = renderType(value, registry, fieldHint, depth + 1);
    const propName = TS_IDENTIFIER.test(key) ? key : JSON.stringify(key);
    const opt = required.has(key) ? '' : '?';
    const doc = schemaDocText(value);
    return { doc, renderedValue, declaration: `${propName}${opt}: ${renderedValue}` };
  });

  const inlineFields = fieldParts.map(({ doc, declaration }) => (doc ? `${doc} ${declaration}` : declaration));
  const inline = `{ ${inlineFields.join('; ')} }`;
  const hasInlineBraces = fieldParts.some(({ renderedValue }) => renderedValue.includes('{'));
  const extractNested = !topLevelRole && (entries.length >= 2 || hasInlineBraces || inline.length > 80);
  const extractTop = Boolean(topLevelRole) && (
    entries.length > MAX_INLINE_OBJECT_FIELDS
    || hasInlineBraces
    || inline.length > MAX_INLINE_OBJECT_LENGTH
  );

  if (!extractNested && !extractTop) {
    return inline;
  }

  const multilineLines = fieldParts.flatMap(({ doc, declaration }) => (
    doc ? [`  ${doc}`, `  ${declaration};`] : [`  ${declaration};`]
  ));
  const body = `{\n${multilineLines.join('\n')}\n}`;
  const aliasName = topLevelRole ? `${nameHint}${topLevelRole}` : nameHint;
  return registerAlias(registry, aliasName, body);
}

function renderType(
  schema: JsonSchemaNode | undefined,
  registry: AliasRegistry,
  nameHint: string,
  depth: number,
  topLevelRole?: 'Input' | 'Result',
): string {
  if (!schema || typeof schema !== 'object') return 'unknown';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(' | ');
  const union = schema.anyOf ?? schema.oneOf;
  if (union && union.length > 0) {
    if (depth >= MAX_SCHEMA_DEPTH) return 'unknown';
    return union.map((branch, index) => renderType(
      branch,
      registry,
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
        const itemType = renderType(schema.items, registry, `${nameHint}Item`, depth + 1);
        return `Array<${itemType}>`;
      }
      case 'object':
        return renderObjectSchema(schema, registry, nameHint, depth, topLevelRole);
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
): { readonly typeDecls: readonly string[]; readonly signatures: readonly string[] } {
  let registry = createAliasRegistry();
  const signatures: string[] = [];

  for (const tool of leaves) {
    const baseName = toPascalSegment(tool.name);
    const inputType = renderType(
      tool.input_schema as JsonSchemaNode | undefined,
      registry,
      baseName,
      0,
      'Input',
    );

    let outputType: string | undefined;
    if (tool.outputSchema && typeof tool.outputSchema === 'object') {
      const staged = cloneAliasRegistry(registry);
      const declsBefore = staged.decls.length;
      const candidate = renderType(
        tool.outputSchema as JsonSchemaNode,
        staged,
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

    const leafReturn = outputType ? `Promise<Leaf<${outputType}>>` : 'Promise<Leaf>';
    signatures.push(`/** ${formatLeafNote(tool)} */\ntools[${JSON.stringify(tool.name)}](input: ${inputType}): ${leafReturn}`);
  }

  return { typeDecls: registry.decls, signatures };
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
