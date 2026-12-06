// Tool-mode measurement r5: candidate script_exec descriptions, measured before any product change.
// A variant rewrites the script_exec description of a request the real Runtime built; nothing else changes.
// Results: docs/ADR.md, ADR-101 tool-mode measurement amendment.
import type { KodaXToolDefinition } from '@kodax-ai/llm';
import type { FrozenInput } from './first-turn-eval-support.js';
import type { Arm } from './feature-330-tool-mode-support.js';

export interface Variant { id: string; toolMode: Arm; signatures?: boolean; example?: boolean }
/** Each candidate change is isolated by one pair: example by code_mode vs code_mode_ex and by the two _ts arms, signatures by code_mode_only vs code_mode_only_ts. */
export const VARIANTS: readonly Variant[] = [
  { id: 'direct', toolMode: 'direct' },
  { id: 'code_mode', toolMode: 'code_mode' },
  { id: 'code_mode_ex', toolMode: 'code_mode', example: true },
  { id: 'code_mode_only', toolMode: 'code_mode_only' },
  { id: 'code_mode_only_ts', toolMode: 'code_mode_only', signatures: true },
  { id: 'code_mode_only_ts_ex', toolMode: 'code_mode_only', signatures: true, example: true },
];

const SCHEMA_HEADING = 'Callable contracts (JSON Schema):\n';
const CONTRACT_LINE = /^tools\[("[^"]+")\]\(input\): (\{.*\})$/;

// Generic on purpose: no measured task's tool names, fields or values.
export const EXAMPLE = `Example: page a list, read the details concurrently, write once per item, and return only what the answer needs.
const raw = r => typeof r.sourceContent === "string" ? r.sourceContent : r.content;
let cursor = null; const open = [];
do {
  const page = await tools["list_items"](cursor ? { cursor } : {});
  if (page.isError) return { failed: page.content };
  const body = JSON.parse(raw(page));
  open.push(...body.items.filter(item => item.state === "open").map(item => item.id));
  cursor = body.next_cursor;
} while (cursor);
const details = await Promise.all(open.map(id => tools["get_item"]({ id })));
const late = details.filter(d => !d.isError).map(d => JSON.parse(raw(d))).filter(item => item.days_late > 7);
const sent = [];
for (const item of late) {
  const r = await tools["notify_owner"]({ id: item.id });
  sent.push({ id: item.id, ok: !r.isError, note: r.isError ? r.content : undefined });
}
return { open: open.length, notified: sent };
A call that returned without isError has taken effect, so do not send it again.`;

type Schema = { type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[];
  const?: unknown; anyOf?: Schema[]; oneOf?: Schema[]; description?: string; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; default?: unknown };

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
function doc(schema: Schema): string {
  const bounds = [schema.minimum !== undefined ? `min ${schema.minimum}` : '', schema.maximum !== undefined ? `max ${schema.maximum}` : '',
    schema.minItems !== undefined ? `${schema.minItems}+ items` : '', schema.maxItems !== undefined ? `at most ${schema.maxItems} items` : '',
    schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : ''].filter(Boolean).join(', ');
  const text = [schema.description, bounds && `(${bounds})`].filter(Boolean).join(' ');
  return text ? `/** ${text.replace(/\*\//g, '* /')} */ ` : '';
}

/** JSON Schema to a TypeScript type; constructs the leaf contracts do not use fall back to unknown. */
export function tsType(schema: Schema | undefined): string {
  if (!schema || typeof schema !== 'object') return 'unknown';
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map(value => JSON.stringify(value)).join(' | ');
  const union = schema.anyOf ?? schema.oneOf;
  if (union) return union.map(tsType).join(' | ');
  const types = Array.isArray(schema.type) ? schema.type : [schema.type ?? (schema.properties ? 'object' : undefined)];
  return types.map(type => {
    switch (type) {
      case 'string': case 'boolean': case 'null': return type;
      case 'number': case 'integer': return 'number';
      case 'array': return `Array<${tsType(schema.items)}>`;
      case 'object': {
        const required = new Set(schema.required ?? []);
        const fields = Object.entries(schema.properties ?? {}).map(([key, value]) =>
          `${doc(value)}${IDENTIFIER.test(key) ? key : JSON.stringify(key)}${required.has(key) ? '' : '?'}: ${tsType(value)}`);
        return fields.length ? `{ ${fields.join('; ')} }` : 'Record<string, unknown>';
      }
      default: return 'unknown';
    }
  }).join(' | ');
}

const LEAF_TYPE = 'type Leaf = { content: string; isError: boolean; metadata?: object; sourceContent?: string | unknown[]; data?: { kind: "json"; value: unknown } | { kind: "text"; text: string; lineCount: number; complete: boolean; next?: object } }\n'
  + '  | { result_ref: { callId: number }; isError: boolean };';

function signatures(contracts: readonly KodaXToolDefinition[]): string {
  return `Callable tools (TypeScript signatures; each call resolves to a Leaf):\n${LEAF_TYPE}\n`
    + contracts.map(tool => {
      const effect = (tool as { sideEffect?: string }).sideEffect;
      const note = [tool.description, effect && effect !== 'readonly' ? `Side effect: ${effect}.` : ''].filter(Boolean).join(' ');
      return `/** ${note.replace(/\*\//g, '* /')} */\ntools[${JSON.stringify(tool.name)}](input: ${tsType(tool.input_schema as Schema)}): Promise<Leaf>`;
    }).join('\n');
}

/** The leaf contracts as code_mode_only serializes them; the parse fails loudly if that serialization changes. */
export function parseContracts(description: string): KodaXToolDefinition[] {
  const start = description.indexOf(SCHEMA_HEADING);
  if (start < 0) throw new Error('script_exec description has no JSON Schema contracts');
  return description.slice(start + SCHEMA_HEADING.length).split('\n').map(line => {
    const match = CONTRACT_LINE.exec(line);
    if (!match) throw new Error(`Unparsed contract line: ${line.slice(0, 120)}`);
    const tool = JSON.parse(match[2]!) as KodaXToolDefinition;
    if (tool.name !== JSON.parse(match[1]!)) throw new Error(`Contract name mismatch for ${match[1]}`);
    return tool;
  });
}

export function variantDescription(description: string, variant: Variant): string {
  let next = description;
  if (variant.signatures) {
    const start = description.indexOf(SCHEMA_HEADING);
    next = description.slice(0, start) + signatures(parseContracts(description));
  }
  return variant.example ? `${next}\n${EXAMPLE}` : next;
}

/** The request as the variant's product change would build it; the base arms pass through unchanged. */
export function applyVariant(input: FrozenInput, variant: Variant): FrozenInput {
  if (!variant.signatures && !variant.example) return input;
  let found = false;
  const tools = input.tools.map(tool => {
    if (tool.name !== 'script_exec') return tool;
    found = true;
    return { ...tool, description: variantDescription(tool.description, variant) };
  });
  if (!found) throw new Error(`Variant ${variant.id} found no script_exec tool`);
  return { ...input, tools };
}
