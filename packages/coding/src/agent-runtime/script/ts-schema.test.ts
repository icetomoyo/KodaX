import { describe, expect, it } from 'vitest';
import {
  renderScriptToolSignatures,
  validateJsonSchemaInput,
  type JsonSchemaNode,
  type ScriptSignatureLeaf,
} from './ts-schema.js';

describe('renderScriptToolSignatures', () => {
  it('keeps simple input schemas compact inline and renders Promise<Leaf> without outputSchema', () => {
    const leaves: ScriptSignatureLeaf[] = [
      {
        name: 'lookup_record',
        description: 'Look up one record.',
        input_schema: {
          type: 'object',
          properties: {
            key: { type: 'string' },
            limit: { type: 'integer', minimum: 1 },
          },
          required: ['key'],
        },
      },
    ];
    const rendered = renderScriptToolSignatures(leaves);
    expect(rendered.typeDecls).toEqual([]);
    expect(rendered.signatures).toEqual([
      '/** Look up one record. */\ntools["lookup_record"](input: { key: string; /** (min 1) */ limit?: number }): Promise<Leaf>',
    ]);
  });

  it('renders outputSchema into generic Promise<Leaf<T>> with deduplicated named aliases', () => {
    const rectSchema: JsonSchemaNode = {
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['x', 'y', 'width', 'height'],
    };
    const leaves: ScriptSignatureLeaf[] = [
      {
        name: 'ui_find',
        description: 'Find a UI element.',
        sideEffect: 'readonly',
        input_schema: {
          type: 'object',
          properties: {
            selector: { type: 'string', description: 'CSS selector' },
            bounds: rectSchema,
          },
          required: ['selector'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            found: { type: 'boolean' },
            elementId: { type: 'string' },
            bounds: rectSchema,
            children: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  label: { type: 'string' },
                  bounds: rectSchema,
                },
                required: ['id'],
              },
            },
          },
          required: ['found'],
        },
      },
      {
        name: 'ui_click',
        description: 'Click a UI element.',
        sideEffect: 'mutates-network',
        serialScope: 'desktop',
        input_schema: {
          type: 'object',
          properties: {
            target: rectSchema,
          },
          required: ['target'],
        },
        outputSchema: {
          type: 'object',
          properties: {
            clicked: { type: 'boolean' },
            bounds: rectSchema,
          },
          required: ['clicked'],
        },
      },
    ];

    const first = renderScriptToolSignatures(leaves);
    const second = renderScriptToolSignatures(leaves);
    expect(first).toEqual(second);

    const text = [...first.typeDecls, ...first.signatures].join('\n');
    // Shared rectSchema should be extracted once and reused across input/output/sibling tools.
    expect(first.typeDecls.filter((decl) => decl.includes('x: number;'))).toHaveLength(1);
    expect(text).toContain('type UiFindBounds = {');
    expect(text).toContain('tools["ui_find"](input: { /** CSS selector */ selector: string; bounds?: UiFindBounds }): Promise<Leaf<UiFindResult>>');
    expect(text).toContain('tools["ui_click"](input: { target: UiFindBounds }): Promise<Leaf<{ clicked: boolean; bounds?: UiFindBounds }>>');
    expect(text).toContain('Side effect: mutates-network.');
    expect(text).toContain('Serial scope: "desktop"');
  });

  it('degrades overly deep or oversized outputSchema safely without blowing up context', () => {
    let deep: JsonSchemaNode = { type: 'string' };
    for (let i = 0; i < 12; i++) {
      deep = { type: 'object', properties: { nested: deep, label: { type: 'string' } }, required: ['nested'] };
    }
    const hugeProps: Record<string, JsonSchemaNode> = {};
    for (let i = 0; i < 200; i++) {
      hugeProps[`field_${i}`] = { type: 'string', description: 'A very long field description '.repeat(3) };
    }
    const rendered = renderScriptToolSignatures([
      {
        name: 'deep_tool',
        description: 'Deep tool.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: deep,
      },
      {
        name: 'huge_tool',
        description: 'Huge output tool.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: hugeProps },
      },
    ]);
    const joined = [...rendered.typeDecls, ...rendered.signatures].join('\n');
    expect(joined).toContain('tools["deep_tool"](input: Record<string, unknown>): Promise<Leaf<');
    expect(joined).toContain('Record<string, unknown>');
    // Huge outputSchema exceeds budget and degrades cleanly to untyped Leaf.
    expect(joined).toContain('tools["huge_tool"](input: Record<string, unknown>): Promise<Leaf>');
  });

  it('formats multiline object aliases cleanly when fields exceed single-line readability', () => {
    const rendered = renderScriptToolSignatures([
      {
        name: 'submit_form',
        description: 'Submit form values.',
        input_schema: {
          type: 'object',
          properties: {
            formId: { type: 'string', description: 'Unique form identifier' },
            dryRun: { type: 'boolean', default: false },
            retries: { type: 'integer', minimum: 0, maximum: 5 },
            headers: { type: 'object', additionalProperties: { type: 'string' } },
          },
          required: ['formId'],
        },
      },
    ]);
    expect(rendered.typeDecls.some((decl) => decl.startsWith('type SubmitFormInput = {\n  '))).toBe(true);
    expect(rendered.typeDecls.join('\n')).toContain('headers?: Record<string, string>;');
    expect(rendered.signatures[0]).toContain('tools["submit_form"](input: SubmitFormInput): Promise<Leaf>');
  });

  it('resolves local $defs/$ref and allOf intersections with cross-tool alias reuse', () => {
    const pageStateDef: JsonSchemaNode = {
      type: 'object',
      properties: {
        tabId: { type: 'string' },
        url: { type: 'string' },
        title: { type: 'string' },
        focusedElement: { type: 'string' },
      },
      required: ['tabId', 'url', 'title'],
    };
    const rendered = renderScriptToolSignatures([
      {
        name: 'browser_snapshot',
        description: 'Read current page state.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: {
          $defs: { PageState: pageStateDef },
          $ref: '#/$defs/PageState',
        },
      },
      {
        name: 'browser_click',
        description: 'Click an element and return page state.',
        input_schema: {
          definitions: {
            Point: {
              type: 'object',
              properties: { x: { type: 'number' }, y: { type: 'number' } },
              required: ['x', 'y'],
            },
          },
          type: 'object',
          properties: { at: { $ref: '#/definitions/Point' } },
          required: ['at'],
        },
        outputSchema: {
          $defs: { PageState: pageStateDef },
          allOf: [
            { $ref: '#/$defs/PageState' },
            {
              type: 'object',
              properties: { ok: { type: 'boolean' } },
              required: ['ok'],
            },
          ],
        },
      },
      {
        name: 'browser_wait',
        description: 'Wait for condition and return page state.',
        input_schema: { type: 'object', properties: { ms: { type: 'integer' } } },
        outputSchema: {
          $defs: { PageState: pageStateDef },
          allOf: [
            { $ref: '#/$defs/PageState' },
            {
              type: 'object',
              properties: { ok: { type: 'boolean' }, waited: { type: 'boolean' } },
              required: ['ok', 'waited'],
            },
          ],
        },
      },
    ]);

    // PageState should be declared exactly once and reused across all three tools.
    expect(rendered.typeDecls.filter((decl) => decl.includes('tabId: string;'))).toHaveLength(1);
    expect(rendered.typeDecls.some((decl) => decl.startsWith('type PageState = {\n'))).toBe(true);
    expect(rendered.typeDecls.some((decl) => decl.startsWith('type Point = {\n'))).toBe(true);
    expect(rendered.signatures[0]).toContain('tools["browser_snapshot"](input: Record<string, unknown>): Promise<Leaf<PageState>>');
    expect(rendered.signatures[1]).toContain('tools["browser_click"](input: { at: Point }): Promise<Leaf<PageState & { ok: boolean }>>');
    expect(rendered.signatures[2]).toContain('tools["browser_wait"](input: { ms?: number }): Promise<Leaf<PageState & { ok: boolean; waited: boolean }>>');
    expect(rendered.typedLeafCount).toBe(3);
  });

  it('handles recursive or unresolvable $ref and parenthesized union-in-allOf safely', () => {
    const rendered = renderScriptToolSignatures([
      {
        name: 'tree_read',
        description: 'Read a recursive node.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: {
          $defs: {
            Node: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                children: { type: 'array', items: { $ref: '#/$defs/Node' } },
              },
              required: ['id'],
            },
          },
          $ref: '#/$defs/Node',
        },
      },
      {
        name: 'broken_ref',
        description: 'Has unresolvable external ref.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: { $ref: 'https://example.com/schema.json' },
      },
      {
        name: 'union_allof',
        description: 'Combines union with extra property.',
        input_schema: { type: 'object', properties: {} },
        outputSchema: {
          allOf: [
            { anyOf: [{ type: 'string' }, { type: 'number' }] },
            { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
          ],
        },
      },
    ]);

    expect(rendered.typeDecls.some((decl) => decl.startsWith('type Node = {\n') && decl.includes('children?: Array<unknown>;'))).toBe(true);
    expect(rendered.signatures[0]).toContain('Promise<Leaf<Node>>');
    expect(rendered.signatures[1]).toContain('Promise<Leaf>');
    expect(rendered.signatures[2]).toContain('Promise<Leaf<(string | number) & { tag: string }>>');
    expect(rendered.typedLeafCount).toBe(2);
  });
});

describe('validateJsonSchemaInput', () => {
  const schema: JsonSchemaNode = {
    type: 'object',
    properties: {
      url: { type: 'string' },
      retries: { type: 'integer', minimum: 0, maximum: 3 },
      mode: { enum: ['fast', 'full'] },
      steps: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          properties: {
            action: { const: 'click' },
            selector: { type: 'string' },
          },
          required: ['action', 'selector'],
          additionalProperties: false,
        },
      },
    },
    required: ['url', 'steps'],
    additionalProperties: false,
  };

  it('accepts valid nested inputs', () => {
    expect(validateJsonSchemaInput(schema, {
      url: 'https://example.com',
      retries: 2,
      mode: 'fast',
      steps: [{ action: 'click', selector: '#go' }],
    })).toBeUndefined();
  });

  it('reports exact field paths for missing, wrong-type, out-of-range, and unexpected fields', () => {
    expect(validateJsonSchemaInput(schema, { steps: [] })).toContain('missing required field "url"');
    expect(validateJsonSchemaInput(schema, { url: 'https://a.test', steps: [] })).toContain('steps: expected at least 1 items');
    expect(validateJsonSchemaInput(schema, {
      url: 'https://a.test',
      steps: [{ action: 'click', selector: 123 }],
    })).toContain('steps[0].selector: expected string, got number');
    expect(validateJsonSchemaInput(schema, {
      url: 'https://a.test',
      retries: 1.5,
      steps: [{ action: 'click', selector: '#ok' }],
    })).toContain('retries: expected integer');
    expect(validateJsonSchemaInput(schema, {
      url: 'https://a.test',
      steps: [{ action: 'click', selector: '#ok', extra: true }],
    })).toContain('steps[0].extra: unexpected field');
  });

  it('fails open on unsupported advanced JSON Schema keywords', () => {
    const advanced: JsonSchemaNode = {
      type: 'object',
      properties: {
        payload: { $ref: '#/$defs/CustomPayload' },
        union: { allOf: [{ type: 'object' }] },
      },
      required: ['payload'],
    };
    expect(validateJsonSchemaInput(advanced, { payload: { anything: 1 }, union: 'raw' })).toBeUndefined();
  });

  it('rejects multi-matching oneOf branches and enforces sibling required/properties alongside anyOf/oneOf', () => {
    const oneOfOverlap: JsonSchemaNode = {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        a: { type: 'string' },
        b: { type: 'string' },
      },
      oneOf: [
        { type: 'object', required: ['a'] },
        { type: 'object', required: ['b'] },
      ],
    };
    expect(validateJsonSchemaInput(oneOfOverlap, { id: '1', a: 'x' })).toBeUndefined();
    // Matches both oneOf branches -> must fail.
    expect(validateJsonSchemaInput(oneOfOverlap, { id: '1', a: 'x', b: 'y' })).toContain('multiple oneOf schemas');
    // Matches oneOf branch, but missing outer sibling required field "id" -> must fail.
    expect(validateJsonSchemaInput(oneOfOverlap, { a: 'x' })).toContain('missing required field "id"');

    const anyOfWithSibling: JsonSchemaNode = {
      type: 'object',
      required: ['kind'],
      properties: { kind: { type: 'string' }, x: { type: 'number' }, y: { type: 'string' } },
      anyOf: [
        { type: 'object', required: ['x'] },
        { type: 'object', required: ['y'] },
      ],
    };
    expect(validateJsonSchemaInput(anyOfWithSibling, { x: 1 })).toContain('missing required field "kind"');
    expect(validateJsonSchemaInput(anyOfWithSibling, { kind: 'ok', x: 'not-a-number' })).toContain('x: expected number, got string');
  });

  it('fails open on oneOf containing nested $ref without falsely rejecting valid inputs, while still enforcing sibling constraints', () => {
    const nestedRefOneOf: JsonSchemaNode = {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string' } },
      oneOf: [
        { type: 'object', properties: { value: { $ref: '#/$defs/IntegerValue' } }, required: ['value'] },
        { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
      ],
    };
    // Valid input must NOT be falsely rejected as matching multiple oneOf branches.
    expect(validateJsonSchemaInput(nestedRefOneOf, { id: '1', value: 'hello' })).toBeUndefined();
    // Sibling required field is still enforced.
    expect(validateJsonSchemaInput(nestedRefOneOf, { value: 'hello' })).toContain('missing required field "id"');

    // If two definite (non-ref) branches both match even with a third $ref branch, oneOf still catches it.
    const twoDefinitePlusRef: JsonSchemaNode = {
      oneOf: [
        { type: 'object', properties: { value: { $ref: '#/$defs/Other' } } },
        { type: 'object', required: ['a'] },
        { type: 'object', required: ['b'] },
      ],
    };
    expect(validateJsonSchemaInput(twoDefinitePlusRef, { a: 1, b: 2 })).toContain('multiple oneOf schemas');
  });
});
