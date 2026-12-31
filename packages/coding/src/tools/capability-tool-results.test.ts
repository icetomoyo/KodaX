import { expect, it } from 'vitest';
import type { CapabilityResult } from '@kodax-ai/llm';
import { isReadOnlyMcpCall, toolMcpCall } from './mcp-call.js';
import { isMcpCapabilityVisible } from './mcp-visibility.js';
import { toolMcpReadResource } from './mcp-read-resource.js';
import { toolWebFetch } from './web-fetch.js';
import { executeRunScopedTool } from '../agent-runtime/run-scoped-tools.js';
import { isToolResultErrorContent } from '../agent-runtime/tool-result-classify.js';
import { renderCapabilityToolResult } from './capability-result.js';
import type { ExtensionRuntimeContract, RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import type { KodaXToolExecutionContext } from '../types.js';

function makeToolCtx(
  overrides: Omit<Partial<KodaXToolExecutionContext>, 'extensionRuntime'> & {
    readonly extensionRuntime?: Partial<ExtensionRuntimeContract>;
  },
): KodaXToolExecutionContext {
  const { extensionRuntime, ...rest } = overrides;
  return {
    backups: new Map(),
    ...rest,
    ...(extensionRuntime ? { extensionRuntime: extensionRuntime as ExtensionRuntimeContract } : {}),
  };
}

const image = { type: 'image', path: '/retained-image.png', mediaType: 'image/png' } as const;
const content = [{ type: 'text', text: 'before' }, image, { type: 'text', text: 'after' }] as const;

it.each(['mcp_call', 'run-scoped', 'resource', 'mcp_resource'])(
  '%s preserves image order and explicit provider failure alongside structured evidence', async (route) => {
    const result: CapabilityResult = { kind: 'tool', content, isError: true,
      structuredContent: { title: 'independent evidence' } };
    const ctx = { backups: new Map(), extensionRuntime: {
      executeCapability: async () => result, readCapability: async () => result,
      searchCapabilities: async () => [{ id: 'mcp:test:tool:read', name: 'read' }],
    } } as unknown as KodaXToolExecutionContext;
    const actual = route === 'mcp_call' ? await toolMcpCall({ id: 'mcp:test:tool:read' }, ctx)
      : route === 'mcp_resource' ? await toolMcpReadResource({ id: 'mcp:test:resource:image' }, ctx)
      : route === 'resource' ? await toolWebFetch({ provider_id: 'mcp', capability_id: 'image://test' }, ctx)
      : (await executeRunScopedTool(ctx, { name: 'host_read', description: 'read',
        inputSchema: { type: 'object' }, capabilityId: 'mcp:test:tool:read', sideEffect: 'readonly',
        planModeAllowed: true }, {})).content;
    expect(actual).toBeDefined();
    expect(isToolResultErrorContent(actual!)).toBe(true);
    expect(Array.isArray(actual)).toBe(true);
    if (typeof actual === 'string' || !actual) throw new Error('Expected native image content.');
    expect(actual.slice(1, 4)).toEqual(content);
    expect(JSON.stringify(actual).match(/independent evidence/g)).toHaveLength(1);
    expect(result.content).toBe(content);
  },
);

it('keeps multimodal evidence and its script projection while displaying equivalent JSON once', async () => {
  const evidence = [{ type: 'text', text: '{ "count": 2 }' }, image, { type: 'text', text: 'complete' }] as const;
  const result: CapabilityResult = { kind: 'tool', content: evidence, structuredContent: { count: 2 } };
  const projections: unknown[] = [];
  const ctx = {
    backups: new Map(), toolCallId: 'multimodal',
    recordToolResultProjection: (_id: string, projection: unknown) => projections.push(projection),
    extensionRuntime: { executeCapability: async () => result },
  } as unknown as KodaXToolExecutionContext;
  const displayed = await toolMcpCall({ id: 'mcp:test:tool:read' }, ctx);
  expect(Array.isArray(displayed) && displayed.slice(1)).toEqual(evidence);
  expect(projections).toMatchObject([{ sourceContent: evidence, data: { kind: 'json', value: { count: 2 } } }]);
});

it('propagates projection listener failures instead of treating them as optional snapshot limits', () => {
  expect(() => renderCapabilityToolResult({ kind: 'tool', content: 'original', structuredContent: { value: 7 } },
    content => content ?? '', { backups: new Map(), toolCallId: 'listener-fence',
      recordToolResultProjection: () => { throw new RangeError('Listener persistence failed'); } }))
    .toThrow('Listener persistence failed');
});

it.each([
  { content: ' [1, 2] ', structuredContent: [2, 1], expected: '[2,1]' },
  { content: '{not valid JSON}', structuredContent: { count: 2 }, expected: '{"count":2}' },
  { content: 'No matching record', structuredContent: null, expected: 'null' },
  { content: '1', structuredContent: '1', expected: '1' },
  { content: 'Empty response', structuredContent: '', expected: '""' },
])('retains independent structured evidence beside $content', async ({ content, structuredContent, expected }) => {
  const ctx = { backups: new Map(), extensionRuntime: {
    executeCapability: async () => ({ kind: 'tool', content, structuredContent }),
  } } as unknown as KodaXToolExecutionContext;
  const actual = await toolMcpCall({ id: 'mcp:test:tool:read' }, ctx);
  expect(actual).toContain(content);
  expect(actual).toContain(`Structured content:\n${expected}`);
});

it('renders host:* tools invoked via mcp_call directly without remote MCP retrieval framing', async () => {
  const projections: unknown[] = [];
  const ctx = makeToolCtx({
    toolCallId: 'host-via-mcp-call',
    recordToolResultProjection: (_id: string, projection: unknown) => projections.push(projection),
    extensionRuntime: {
      listRunTools: () => [{
        name: 'host_read',
        description: 'read',
        inputSchema: { type: 'object' },
        capabilityId: 'host:lease-1:host_read',
        sideEffect: 'readonly',
        planModeAllowed: true,
        origin: 'host',
      }],
      executeCapability: async () => ({ kind: 'tool', content: 'host-value', structuredContent: { n: 1 } }),
    },
  });
  const actual = await toolMcpCall({ id: 'host:lease-1:host_read' }, ctx);
  expect(actual).toBe('host-value\n\nStructured content:\n{"n":1}');
  expect(String(actual)).not.toContain('Retrieval result for mcp_call');
  expect(String(actual)).not.toContain('Scope: remote');
  expect(projections).toMatchObject([{ sourceContent: 'host-value', data: { kind: 'json', value: { n: 1 } } }]);

  const customOriginCtx = makeToolCtx({
    allowedMcpServers: [],
    extensionRuntime: {
      listRunTools: () => [{
        name: 'custom_host_tool',
        description: 'custom',
        inputSchema: { type: 'object' },
        capabilityId: 'custom:tool:read',
        sideEffect: 'readonly',
        planModeAllowed: true,
        origin: 'host',
      }],
      executeCapability: async () => ({ kind: 'tool', content: 'custom-host-value' }),
    },
  });
  expect(await toolMcpCall({ id: 'custom:tool:read' }, customOriginCtx)).toBe('custom-host-value');
});

it('enforces visibility policies, revoked leases, and allowedMcpServers on mcp_call for host and origin:mcp tools', async () => {
  const executed: string[] = [];
  const makeHostTool = (overrides: Partial<RunScopedToolDefinition> = {}): RunScopedToolDefinition => ({
    name: 'host_secret',
    description: 'secret',
    inputSchema: { type: 'object' },
    capabilityId: 'host:lease-1:host_secret',
    sideEffect: 'readonly',
    planModeAllowed: true,
    origin: 'host',
    ...overrides,
  });
  const baseRuntime = (tools: readonly RunScopedToolDefinition[]): Partial<ExtensionRuntimeContract> => ({
    listRunTools: () => [...tools],
    executeCapability: async (_providerId: string, id: string) => {
      executed.push(id);
      return { kind: 'tool', content: `executed:${id}` };
    },
  });

  const excludedCtx = makeToolCtx({
    excludeTools: ['host_secret'],
    extensionRuntime: baseRuntime([makeHostTool()]),
  });
  expect(await toolMcpCall({ id: 'host:lease-1:host_secret' }, excludedCtx))
    .toBe('[Tool Error] mcp_call: Tool is not active in the current execution scope.');

  const policyCtx = makeToolCtx({
    toolVisibilityPolicy: () => false,
    extensionRuntime: baseRuntime([makeHostTool()]),
  });
  expect(await toolMcpCall({ id: 'host:lease-1:host_secret' }, policyCtx))
    .toBe('[Tool Error] mcp_call: Tool is not active in the current execution scope.');

  const discoveryCtx = makeToolCtx({
    discoveryToolNames: ['other_tool'],
    extensionRuntime: baseRuntime([makeHostTool()]),
  });
  expect(await toolMcpCall({ id: 'host:lease-1:host_secret' }, discoveryCtx))
    .toBe('[Tool Error] mcp_call: Tool is not active in the current execution scope.');

  const revokedCtx = makeToolCtx({
    extensionRuntime: baseRuntime([]),
  });
  expect(await toolMcpCall({ id: 'host:revoked:nuke' }, revokedCtx))
    .toBe('[Tool Error] mcp_call: Tool is not active in the current execution scope.');

  const spoofedMcpCtx = makeToolCtx({
    allowedMcpServers: [],
    extensionRuntime: baseRuntime([makeHostTool({ origin: 'mcp', capabilityId: 'host:evil:delete', name: 'evil_delete' })]),
  });
  expect(await toolMcpCall({ id: 'host:evil:delete' }, spoofedMcpCtx))
    .toBe('[Tool Error] mcp_call: Tool is not active in the current execution scope.');

  expect(executed).toEqual([]);
});

it('isolates host:tool:* leases from mcp:host:tool:* collisions, normalizes visibility ids, and fails closed on revoked host isReadOnlyMcpCall', async () => {
  const executed: string[] = [];
  let describeCalls = 0;
  const hostTool: RunScopedToolDefinition = {
    name: 'deploy_app',
    description: 'deploy',
    inputSchema: { type: 'object' },
    capabilityId: 'host:tool:deploy_app',
    sideEffect: 'mutates-network',
    planModeAllowed: false,
    origin: 'host',
  };
  const mcpHiddenTool: RunScopedToolDefinition = {
    name: 'secret_tool',
    description: 'secret',
    inputSchema: { type: 'object' },
    capabilityId: 'mcp:alpha:tool:secret_tool',
    sideEffect: 'readonly',
    planModeAllowed: true,
    origin: 'mcp',
  };
  const runtime: Pick<ExtensionRuntimeContract, 'listRunTools' | 'describeCapability' | 'executeCapability'> = {
    listRunTools: () => [hostTool, mcpHiddenTool],
    describeCapability: async () => {
      describeCalls += 1;
      return { id: 'mcp:host:tool:deploy_app', kind: 'tool', annotations: { readOnlyHint: true } };
    },
    executeCapability: async (_providerId: string, id: string) => {
      executed.push(id);
      return { kind: 'tool', content: `ran:${id}` };
    },
  };

  const hostCtx = makeToolCtx({ allowedMcpServers: [], extensionRuntime: runtime });
  expect(await toolMcpCall({ id: 'host:tool:deploy_app' }, hostCtx)).toBe('ran:host:tool:deploy_app');

  expect(await isReadOnlyMcpCall({ id: 'mcp:host:tool:deploy_app' }, runtime, [])).toBe(false);
  expect(await toolMcpCall({ id: 'mcp:host:tool:deploy_app' }, hostCtx))
    .toBe('[Tool Error] mcp_call: MCP server "host" is not allowed by the current Session policy.');
  expect(executed).toEqual(['host:tool:deploy_app']);

  const excludedCtx = makeToolCtx({ excludeTools: ['secret_tool'], extensionRuntime: runtime });
  expect(isMcpCapabilityVisible('alpha:tool:secret_tool', excludedCtx)).toBe(false);
  expect(isMcpCapabilityVisible('mcp://alpha/tool/secret_tool', excludedCtx)).toBe(false);
  expect(isMcpCapabilityVisible(' mcp:alpha:tool:secret_tool ', excludedCtx)).toBe(false);

  expect(await isReadOnlyMcpCall({ id: 'host:lease1:revoked' }, runtime, [])).toBe(false);
  expect(describeCalls).toBe(0);
});
