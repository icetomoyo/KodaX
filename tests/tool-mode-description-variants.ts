// Tool-mode measurement variants: post-ADR-101 final amendment (v2 TypeScript signatures and concise guidance are shipped in product code).
// A variant passes the shipped request through unchanged unless an optional candidate addendum (e.g. `example`) is enabled.
// Results: docs/ADR.md, ADR-101 tool-mode measurement amendment.
import type { FrozenInput } from './first-turn-eval-support.js';
import type { Arm } from './feature-330-tool-mode-support.js';

export interface Variant { id: string; toolMode: Arm; example?: boolean }

export const VARIANTS: readonly Variant[] = [
  { id: 'direct', toolMode: 'direct' },
  { id: 'script', toolMode: 'script' },
  { id: 'script_ex', toolMode: 'script', example: true },
];

// Generic on purpose: no measured task's tool names, fields or values.
export const EXAMPLE = `Example: page a list, read the details concurrently, write once per item, and return only what the answer needs.
let cursor = null; const open = [];
do {
  const page = await tools["list_items"](cursor ? { cursor } : {});
  if (page.isError) return { failed: page.content };
  const body = page.json();
  open.push(...body.items.filter(item => item.state === "open").map(item => item.id));
  cursor = body.next_cursor;
} while (cursor);
const details = await Promise.all(open.map(id => tools["get_item"]({ id })));
const late = details.filter(d => !d.isError).map(d => d.json()).filter(item => item.days_late > 7);
const sent = [];
for (const item of late) {
  const r = await tools["notify_owner"]({ id: item.id });
  sent.push({ id: item.id, ok: !r.isError, note: r.isError ? r.content : undefined });
}
return { open: open.length, notified: sent };
A call that returned without isError has taken effect, so do not send it again.`;

export function variantDescription(description: string, variant: Variant): string {
  return variant.example ? `${description}\n${EXAMPLE}` : description;
}

/** The request as the variant's product change would build it; base arms pass through unchanged. */
export function applyVariant(input: FrozenInput, variant: Variant): FrozenInput {
  if (!variant.example) return input;
  let found = false;
  const tools = input.tools.map(tool => {
    if (tool.name !== 'script_exec') return tool;
    found = true;
    return { ...tool, description: variantDescription(tool.description, variant) };
  });
  if (!found) throw new Error(`Variant ${variant.id} found no script_exec tool`);
  return { ...input, tools };
}
