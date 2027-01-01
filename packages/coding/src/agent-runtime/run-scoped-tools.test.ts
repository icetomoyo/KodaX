import { allowAll } from './permission-gate.js';
import { describe, expect, it, vi } from 'vitest';

import { CANCELLED_TOOL_RESULT_MESSAGE } from '../constants.js';
import type { RunScopedToolDefinition } from '../extensions/runtime-contract.js';
import {
  executeRunScopedTool,
  listRunScopedTools,
  lookupRunScopedTool,
  runScopedToolForReview,
  runScopedToolMap,
  toModelToolDefinition,
} from './run-scoped-tools.js';
import { applyToolVisibilityPolicy, getActiveToolDefinitions } from './tool-resolution.js';
import { isToolMutation, isToolPlanModeAllowed } from '../tools/index.js';
import { executeToolCall } from './tool-dispatch.js';
import { buildRuntimeSessionState } from './runtime-session-state.js';
import { buildToolExecutionContext } from './tool-execution-context.js';
import type { KodaXEvents, KodaXToolExecutionContext } from '../types.js';
import type { ExtensionRuntimeContract } from '../extensions/runtime-contract.js';

/**
 * FEATURE_294 — Host Tools first-class visibility. Run-scoped definitions ride
 * on the per-run extensionRuntime (`listRunTools`) and must bridge into the
 * tool surface WITHOUT entering the process-global TOOL_REGISTRY: name-list
 * assembly, policy/metadata predicates, model schema materialization, and
 * dispatch all resolve them from the run scope, fail-closed elsewhere.
 */

function hostDefinition(overrides: Partial<RunScopedToolDefinition> = {}): RunScopedToolDefinition {
  return {
    name: 'space_artifact_create',
    description: 'Create an artifact in Space',
    inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
    capabilityId: 'host:lease-1:space_artifact_create',
    sideEffect: 'mutates-state',
    planModeAllowed: false,
    ...overrides,
  };
}

function fakeRuntime(
  definitions: readonly RunScopedToolDefinition[],
  execute?: ExtensionRuntimeContract['executeCapability'],
): ExtensionRuntimeContract {
  return {
    listRunTools: (providerId?: string) => (providerId === 'mcp' ? [...definitions] : []),
    executeCapability: execute ?? (async () => {
      throw new Error('unexpected capability execution');
    }),
  } as Partial<ExtensionRuntimeContract> as ExtensionRuntimeContract;
}

function ctxWith(runtime: ExtensionRuntimeContract | undefined): KodaXToolExecutionContext {
  const base = buildToolExecutionContext({
    options: { provider: 'openai' },
    runtime: undefined,
    managedProtocolPayloadRef: { current: undefined },
  });
  return runtime === undefined ? base : { ...base, extensionRuntime: runtime };
}

describe('run-scoped tool helpers', () => {
  it('lists definitions only for the mcp provider and tolerates absent runtimes', () => {
    const definition = hostDefinition();
    const runtime = fakeRuntime([definition]);
    expect(listRunScopedTools(runtime)).toEqual([definition]);
    expect(listRunScopedTools(runtime, 'github')).toEqual([]);
    expect(listRunScopedTools(undefined)).toEqual([]);
    expect(listRunScopedTools(null)).toEqual([]);
    expect(listRunScopedTools({} as ExtensionRuntimeContract)).toEqual([]);
  });

  it('maps and looks up definitions by name', () => {
    const definition = hostDefinition();
    const map = runScopedToolMap([definition]);
    expect(map.get('space_artifact_create')).toBe(definition);
    expect(lookupRunScopedTool(fakeRuntime([definition]), 'space_artifact_create')).toBe(definition);
    expect(lookupRunScopedTool(fakeRuntime([definition]), 'missing_tool')).toBeUndefined();
    expect(lookupRunScopedTool(undefined, 'space_artifact_create')).toBeUndefined();
  });

  it('projects a definition onto the model tool shape', () => {
    const definition = hostDefinition();
    const model = toModelToolDefinition(definition);
    expect(model.name).toBe('space_artifact_create');
    expect(model.description).toBe(definition.description);
    expect(model.input_schema).toEqual(definition.inputSchema);
  });

  it('normalizes an open schema shape onto the provider contract', () => {
    const empty = toModelToolDefinition({ ...hostDefinition(), inputSchema: {} });
    expect(empty.input_schema).toEqual({ type: 'object', properties: {} });

    const partial = toModelToolDefinition({
      ...hostDefinition(),
      inputSchema: { properties: { title: { type: 'string' } }, required: ['title', 42] },
    });
    expect(partial.input_schema).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
    });
  });

  it('executes host-origin tools directly without remote MCP retrieval framing', async () => {
    const definition = hostDefinition({ origin: 'host' });
    const calls: Array<{ id: string; input: Record<string, unknown> }> = [];
    const ctx = ctxWith(fakeRuntime([definition], async (providerId, id, input) => {
      calls.push({ id, input: input as Record<string, unknown> });
      expect(providerId).toBe('mcp');
      return {
        kind: 'tool',
        content: 'artifact-1',
      } as Awaited<ReturnType<ExtensionRuntimeContract['executeCapability']>>;
    }));
    const result = await executeRunScopedTool(ctx, definition, { title: 'Report' });
    expect(calls).toEqual([{ id: 'host:lease-1:space_artifact_create', input: { title: 'Report' } }]);
    expect(result.content).toBe('artifact-1');
    expect(String(result.content)).not.toContain('Retrieval result for mcp_call');
    expect(String(result.content)).not.toContain('Scope: remote');
    expect(String(result.content)).not.toContain('Freshness: unknown');
    expect(String(result.content)).not.toContain('Provider: mcp');
    expect(String(result.content)).not.toContain('host:lease-1:');
    expect(result).not.toHaveProperty('endRun');
    expect(result).not.toHaveProperty('handoff');
  });

  it('handles empty, error, multimodal, and structured host-origin results without blank text blocks while keeping MCP retrieval framing for mcp:* tools', async () => {
    const hostDef = hostDefinition();
    const image = { type: 'image' as const, path: '/shot.png', mediaType: 'image/png' as const };
    const multimodal = [{ type: 'text' as const, text: 'before' }, image, { type: 'text' as const, text: 'after' }] as const;

    const emptyOk = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({ kind: 'tool', content: '' }))),
      hostDef,
      {},
    );
    expect(emptyOk.content).toBe('Completed space_artifact_create.');

    const emptyArrayOk = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({ kind: 'tool', content: [] }))),
      hostDef,
      {},
    );
    expect(emptyArrayOk.content).toEqual([{ type: 'text', text: 'Completed space_artifact_create.' }]);

    const emptyTextBlockOk = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({ kind: 'tool', content: [{ type: 'text', text: '' }] }))),
      hostDef,
      {},
    );
    expect(emptyTextBlockOk.content).toEqual([{ type: 'text', text: 'Completed space_artifact_create.' }]);

    const unserializableStructuredOk = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({ kind: 'tool', content: [], structuredContent: () => 'fn' }))),
      hostDef,
      {},
    );
    expect(unserializableStructuredOk.content).toEqual([{ type: 'text', text: 'Completed space_artifact_create.' }]);

    const emptyErr = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({ kind: 'tool', content: '', isError: true }))),
      hostDef,
      {},
    );
    expect(emptyErr.isError).toBe(true);
    expect(emptyErr.content).toBe('[Tool Error] space_artifact_create: tool returned an error.');

    const projections: unknown[] = [];
    const baseCtx = ctxWith(fakeRuntime([hostDef], async () => ({
      kind: 'tool',
      content: multimodal,
      structuredContent: { ok: true },
    })));
    const mmOk = await executeRunScopedTool(
      {
        ...baseCtx,
        toolCallId: 'call-mm-ok',
        recordToolResultProjection: (_id, projection) => projections.push(projection),
      },
      hostDef,
      {},
    );
    expect(mmOk.content).toEqual([
      ...multimodal,
      { type: 'text', text: 'Structured content:\n{"ok":true}' },
    ]);
    expect(projections).toMatchObject([{ sourceContent: multimodal, data: { kind: 'json', value: { ok: true } } }]);

    const mmErr = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => ({
        kind: 'tool',
        content: multimodal,
        isError: true,
      }))),
      hostDef,
      {},
    );
    expect(mmErr.isError).toBe(true);
    expect(mmErr.content).toEqual([
      { type: 'text', text: '[Tool Error] space_artifact_create: tool returned an error.' },
      ...multimodal,
    ]);

    const mcpDef = hostDefinition({
      name: 'remote_search',
      capabilityId: 'mcp:docs:tool:search',
      origin: 'mcp',
    });
    const mcpResult = await executeRunScopedTool(
      ctxWith(fakeRuntime([mcpDef], async () => ({ kind: 'tool', content: 'remote-hit' }))),
      mcpDef,
      {},
    );
    expect(String(mcpResult.content)).toContain('Retrieval result for mcp_call');
    expect(String(mcpResult.content)).toContain('Scope: remote');
    expect(String(mcpResult.content)).toContain('remote-hit');
  });

  it('keeps the Run control a lent tool answered with', async () => {
    const definition = hostDefinition();
    const ctx = ctxWith(fakeRuntime([definition], async () => ({
      kind: 'tool',
      content: 'Marked quiet.',
      endRun: { reason: 'quiet' },
      handoff: { reason: 'Approve the assignment' },
    } as Awaited<ReturnType<ExtensionRuntimeContract['executeCapability']>>)));
    const result = await executeRunScopedTool(ctx, definition, {});
    expect(result).toMatchObject({ endRun: { reason: 'quiet' }, handoff: { reason: 'Approve the assignment' } });
  });

  it('fail-closes when the run carries no capability runtime', async () => {
    const definition = hostDefinition();
    const result = await executeRunScopedTool(ctxWith(undefined), definition, {});
    expect(result.content).toMatch(/^\[Tool Error\]/);
  });

  it('surfaces capability failures as tool errors', async () => {
    const definition = hostDefinition();
    const ctx = ctxWith(fakeRuntime([definition], async () => {
      throw new Error('lease revoked');
    }));
    const result = await executeRunScopedTool(ctx, definition, {});
    expect(result.content).toMatch(/^\[Tool Error\]/);
    expect(result.content).toContain('lease revoked');
  });
});

describe('run-scoped tools in the automatic permission review', () => {
  it('gives the reviewer the declared side effect of a lent tool', () => {
    const runtime = fakeRuntime([hostDefinition({ sideEffect: 'readonly' })]);
    expect(runScopedToolForReview(runtime, 'space_artifact_create')).toEqual({ sideEffect: 'readonly' });
    expect(runScopedToolForReview(runtime, 'missing_tool')).toBeUndefined();
    expect(runScopedToolForReview(undefined, 'space_artifact_create')).toBeUndefined();
  });

  it('asks the runtime for target facts only when the tool offers them', async () => {
    const describeRunTool = vi.fn<NonNullable<ExtensionRuntimeContract['describeRunTool']>>(
      async () => 'artifact goes to the shared board',
    );
    const offering = { ...fakeRuntime([hostDefinition({ reviewFacts: true })]), describeRunTool };
    const silent = { ...fakeRuntime([hostDefinition()]), describeRunTool };
    const signal = new AbortController().signal;

    const tool = runScopedToolForReview(offering, 'space_artifact_create');
    const facts = await tool?.describeForReview?.({ title: 'Report' }, { signal, toolCallId: 'call-9' });

    expect(facts).toBe('artifact goes to the shared board');
    expect(describeRunTool).toHaveBeenCalledWith(
      'mcp',
      'host:lease-1:space_artifact_create',
      { title: 'Report' },
      { signal, toolCallId: 'call-9' },
    );
    expect(runScopedToolForReview(silent, 'space_artifact_create')?.describeForReview).toBeUndefined();
    expect(runScopedToolForReview(
      fakeRuntime([hostDefinition({ reviewFacts: true })]),
      'space_artifact_create',
    )?.describeForReview).toBeUndefined();
  });
});

describe('run-scoped metadata in visibility policy and predicates', () => {
  it('resolves policy metadata from the run-scoped map', () => {
    const readOnly = hostDefinition({
      name: 'space_artifact_read',
      capabilityId: 'host:lease-1:space_artifact_read',
      sideEffect: 'readonly',
      planModeAllowed: true,
    });
    const mutating = hostDefinition();
    const map = runScopedToolMap([readOnly, mutating]);
    const allowReadOnlyOnly: Parameters<typeof applyToolVisibilityPolicy>[1] = (candidate) => (
      candidate.sideEffect === 'readonly'
    );
    expect(applyToolVisibilityPolicy(
      ['space_artifact_read', 'space_artifact_create'],
      allowReadOnlyOnly,
      map,
    )).toEqual(['space_artifact_read']);
  });

  it('drops names resolvable nowhere (fail-closed)', () => {
    expect(applyToolVisibilityPolicy(
      ['totally_unknown_tool'],
      () => true,
      runScopedToolMap([]),
    )).toEqual([]);
  });

  it('feeds run-scoped metadata into the registry predicates', () => {
    const readOnly = hostDefinition({
      name: 'space_artifact_read',
      sideEffect: 'readonly',
      planModeAllowed: true,
    });
    const map = runScopedToolMap([readOnly, hostDefinition()]);
    expect(isToolPlanModeAllowed('space_artifact_read', map)).toBe(true);
    expect(isToolPlanModeAllowed('space_artifact_create', map)).toBe(false);
    expect(isToolMutation('space_artifact_read', map)).toBe(false);
    expect(isToolMutation('space_artifact_create', map)).toBe(true);
  });
});

describe('run-scoped definitions in the active tool surface', () => {
  it('appends schemas for run-scoped names without registry registration', () => {
    const definition = hostDefinition();
    const names = getActiveToolDefinitions(
      ['read', definition.name],
      undefined,
      false,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      [definition],
    ).map((tool) => tool.name);
    expect(names).toContain('read');
    expect(names).toContain('space_artifact_create');
  });

  it('keeps the registry definition when names collide', () => {
    const definition = hostDefinition({ name: 'read' });
    const tools = getActiveToolDefinitions(
      ['read'],
      undefined,
      false,
      true,
      undefined,
      undefined,
      undefined,
      undefined,
      [definition],
    );
    expect(tools).toHaveLength(1);
    expect(tools[0]?.description).not.toBe(definition.description);
  });
});

describe('run-scoped dispatch through executeToolCall', () => {
  it('routes a run-scoped name to the capability channel when the registry cannot resolve it', async () => {
    const definition = hostDefinition();
    const executed: string[] = [];
    const ctx = ctxWith(fakeRuntime([definition], async (_providerId, id) => {
      executed.push(id);
      return { kind: 'tool', content: 'made-artifact' } as Awaited<
        ReturnType<ExtensionRuntimeContract['executeCapability']>
      >;
    }));
    const events: KodaXEvents = { beforeToolExecute: allowAll };
    const result = await executeToolCall(
      events,
      { id: 'call-1', name: definition.name, input: { title: 'Report' } },
      ctx,
      buildRuntimeSessionState({ activeTools: [definition.name], modelSelection: {} }),
      [definition.name],
      undefined,
    );
    expect(executed).toEqual(['host:lease-1:space_artifact_create']);
    expect(result).toContain('made-artifact');
  });

  it('prefers the registered implementation when a registry name also exists as a run-scoped lease tool', async () => {
    // Registry-first dispatch: the schema the model saw (the registry table)
    // is the implementation that executes; a same-name lease tool must never
    // intercept a registered tool call.
    const definition = hostDefinition({ name: 'read' });
    const executed: string[] = [];
    const ctx = ctxWith(fakeRuntime([definition], async (_providerId, id) => {
      executed.push(id);
      return { kind: 'tool', content: 'lease-side-read' } as Awaited<
        ReturnType<ExtensionRuntimeContract['executeCapability']>
      >;
    }));
    const result = await executeToolCall(
      {},
      { id: 'call-3', name: 'read', input: {} },
      ctx,
      buildRuntimeSessionState({ activeTools: ['read'], modelSelection: {} }),
      ['read'],
      undefined,
    );
    expect(executed).toEqual([]);
    expect(result).not.toContain('lease-side-read');
  });

  it('reports a revoked host tool lease when a frozen run candidate resolves nowhere', async () => {
    // The name passed the frozen per-run candidate gate (activeToolNames) but
    // resolves in neither the registry nor the live lease list: the lease was
    // revoked or expired mid-run. Dispatch must fail closed with the revoked
    // attribution instead of executing anything.
    const ctx = ctxWith(fakeRuntime([]));
    const result = await executeToolCall(
      { beforeToolExecute: allowAll },
      { id: 'call-4', name: 'space_artifact_create', input: {} },
      ctx,
      buildRuntimeSessionState({ activeTools: ['space_artifact_create'], modelSelection: {} }),
      ['space_artifact_create'],
      undefined,
    );
    expect(result).toMatch(/^\[Tool Error\]/);
    expect(result).toContain('revoked');
  });

  it('rejects a run-scoped name that is not active for the run', async () => {
    const definition = hostDefinition();
    const ctx = ctxWith(fakeRuntime([definition]));
    const result = await executeToolCall(
      { beforeToolExecute: allowAll },
      { id: 'call-2', name: definition.name, input: {} },
      ctx,
      buildRuntimeSessionState({ activeTools: ['read'], modelSelection: {} }),
      ['read'],
      undefined,
    );
    expect(result).toMatch(/^\[Tool Error\]/);
    expect(result).toContain('not active');
  });

  it('falls back cleanly when a host-origin tool returns whitespace-only multimodal text blocks', async () => {
    const definition = hostDefinition({ name: 'host_blank', origin: 'host' });
    const okCtx = ctxWith(fakeRuntime([definition], async () => ({
      kind: 'tool',
      content: [{ type: 'text', text: '   ' }],
      isError: false,
    })));
    const okRes = await executeRunScopedTool(okCtx, definition, {});
    expect(okRes.isError).toBeFalsy();
    expect(okRes.content).toEqual([{ type: 'text', text: 'Completed host_blank.' }]);

    const errCtx = ctxWith(fakeRuntime([definition], async () => ({
      kind: 'tool',
      content: [{ type: 'text', text: '   ' }],
      isError: true,
    })));
    const errRes = await executeRunScopedTool(errCtx, definition, {});
    expect(errRes.isError).toBe(true);
    expect(errRes.content).toEqual([{ type: 'text', text: '[Tool Error] host_blank: tool returned an error.' }]);

    const metaErrCtx = ctxWith(fakeRuntime([definition], async () => ({
      kind: 'tool',
      content: 'failed via metadata',
      metadata: { isError: true },
    })));
    const metaErrRes = await executeRunScopedTool(metaErrCtx, definition, {});
    expect(metaErrRes.isError).toBe(true);
    expect(metaErrRes.content).toBe('[Tool Error] failed via metadata');
  });

  it('HC-10: classifies MCP pre-send, in-flight read-only vs mutating, and host_tool_unknown cancellation honestly', async () => {
    const codedError = (code: string, message = `failed (${code})`) => {
      const error = new Error(message) as Error & { code: string };
      error.name = code.startsWith('mcp_cancelled') ? 'AbortError' : 'Error';
      error.code = code;
      return error;
    };

    const mutatingDef = hostDefinition({
      name: 'remote_deploy',
      capabilityId: 'mcp:ops:tool:deploy',
      origin: 'mcp',
      sideEffect: 'mutates-network',
    });
    const readOnlyDef = hostDefinition({
      name: 'remote_status',
      capabilityId: 'mcp:ops:tool:status',
      origin: 'mcp',
      sideEffect: 'reads-network',
    });

    // 1. Pre-send abort -> CANCELLED_TOOL_RESULT_MESSAGE
    const preSend = await executeRunScopedTool(
      ctxWith(fakeRuntime([mutatingDef], async () => { throw codedError('mcp_cancelled_before_send'); })),
      mutatingDef,
      {},
    );
    expect(preSend).toEqual({
      content: CANCELLED_TOOL_RESULT_MESSAGE,
      isError: true,
      stopTurn: true,
      metadata: { cancelled: true },
    });

    // 2. In-flight abort on reads-network/readonly -> [Cancelled] read-only, no outcomeUnknown
    const inFlightRead = await executeRunScopedTool(
      ctxWith(fakeRuntime([readOnlyDef], async () => { throw codedError('mcp_cancelled_in_flight'); })),
      readOnlyDef,
      {},
    );
    expect(inFlightRead).toMatchObject({
      isError: true,
      stopTurn: true,
      metadata: { cancelled: true },
    });
    expect(inFlightRead.metadata?.outcomeUnknown).toBeUndefined();
    expect(String(inFlightRead.content)).toMatch(/^\[Cancelled\].*read-only remote call/i);

    // 3. In-flight abort on mutating -> [Tool Error] outcomeUnknown + cancelled + stopTurn
    const inFlightMutate = await executeRunScopedTool(
      ctxWith(fakeRuntime([mutatingDef], async () => { throw codedError('mcp_cancelled_in_flight'); })),
      mutatingDef,
      {},
    );
    expect(inFlightMutate).toMatchObject({
      isError: true,
      stopTurn: true,
      metadata: { outcomeUnknown: true, cancelled: true },
    });
    expect(String(inFlightMutate.content)).toMatch(/^\[Tool Error\]/);
    expect(String(inFlightMutate.content)).toMatch(/notifications\/cancelled/i);
    expect(String(inFlightMutate.content)).toMatch(/wait or stop/i);

    // 4. host_tool_unknown preserves outcomeUnknown and adds cancelled + stopTurn when abortSignal is aborted
    const hostDef = hostDefinition();
    const unknownNotAborted = await executeRunScopedTool(
      ctxWith(fakeRuntime([hostDef], async () => { throw codedError('host_tool_unknown', 'connection lost'); })),
      hostDef,
      {},
    );
    expect(unknownNotAborted).toMatchObject({
      isError: true,
      metadata: { outcomeUnknown: true },
    });
    expect(unknownNotAborted.stopTurn).toBeUndefined();
    expect(unknownNotAborted.metadata?.cancelled).toBeUndefined();

    const abortedCtx: KodaXToolExecutionContext = {
      ...ctxWith(fakeRuntime([hostDef], async () => { throw codedError('host_tool_unknown', 'aborted in flight'); })),
      abortSignal: AbortSignal.abort(),
    };
    const unknownAborted = await executeRunScopedTool(abortedCtx, hostDef, {});
    expect(unknownAborted).toMatchObject({
      isError: true,
      stopTurn: true,
      metadata: { outcomeUnknown: true, cancelled: true },
    });

    // 5. In-flight MCP timeout: mutating -> outcomeUnknown without cancelled/stopTurn; read-only -> plain [Tool Error]
    const timedOutMutate = await executeRunScopedTool(
      ctxWith(fakeRuntime([mutatingDef], async () => { throw codedError('mcp_timed_out_in_flight', 'MCP request timed out'); })),
      mutatingDef,
      {},
    );
    expect(timedOutMutate).toMatchObject({
      isError: true,
      metadata: { outcomeUnknown: true },
    });
    expect(timedOutMutate.stopTurn).toBeUndefined();
    expect(timedOutMutate.metadata?.cancelled).toBeUndefined();
    expect(String(timedOutMutate.content)).toMatch(/^\[Tool Error\].*timed out in flight/i);

    const timedOutRead = await executeRunScopedTool(
      ctxWith(fakeRuntime([readOnlyDef], async () => { throw codedError('mcp_timed_out_in_flight', 'MCP request timed out'); })),
      readOnlyDef,
      {},
    );
    expect(timedOutRead).toMatchObject({ isError: true });
    expect(timedOutRead.stopTurn).toBeUndefined();
    expect(timedOutRead.metadata).toBeUndefined();
    expect(String(timedOutRead.content)).toMatch(/^\[Tool Error\] remote_status: MCP request timed out/);
  });
});
