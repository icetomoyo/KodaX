import { describe, expect, it } from 'vitest';

import type { KodaXToolDefinition } from '@kodax-ai/llm';
import { createRuntimeContextBudgetSnapshot } from './context-budget.js';
import {
  applyDeferredToolLoading,
  applyToolExposurePlan,
  collectDeferredToolNames,
  DEFERRED_TOOL_NAME_LIST_MAX_CHARS,
  hasPortableToolBridge,
  planToolExposure,
  selectRuntimeContextOptimizationProfile,
  fitToolSchemasToContext,
} from './tool-exposure-planner.js';
import { getToolDefinition } from '../tools/index.js';
import { registerTool } from '../tools/registry.js';

const readTool: KodaXToolDefinition = {
  name: 'read',
  description: 'Read a file from disk.',
  input_schema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
  },
};

const moduleContextTool: KodaXToolDefinition = {
  name: 'module_context',
  description: 'Long module context description. '.repeat(200),
  input_schema: {
    type: 'object',
    properties: {
      modulePath: {
        type: 'string',
        description: 'Module path.',
      },
    },
    required: ['modulePath'],
  },
};

const webFetchTool: KodaXToolDefinition = {
  name: 'web_fetch',
  description: 'Fetch a URL with safety guidance. '.repeat(200),
  input_schema: {
    type: 'object',
    properties: {
      url: {
        type: 'string',
        description: 'Remote URL.',
      },
    },
    required: ['url'],
  },
};

function bridgeTool(name: string): KodaXToolDefinition {
  return {
    name,
    description: `${name} bridge helper.`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  };
}

function pressureBudget() {
  return createRuntimeContextBudgetSnapshot({
    contextWindow: 16_000,
    systemPrompt: 'large prompt '.repeat(10_000),
    toolDefinitions: [readTool, moduleContextTool, webFetchTool],
    profile: 'report_only',
  });
}

describe('tool exposure planner', () => {
  it('recognizes the search and call bridge without requiring a second schema lookup entry', () => {
    expect(hasPortableToolBridge([bridgeTool('tool_search'), bridgeTool('tool_call')])).toBe(true);
    expect(hasPortableToolBridge([bridgeTool('tool_search')])).toBe(false);
    expect(hasPortableToolBridge([bridgeTool('tool_describe'), bridgeTool('tool_call')])).toBe(false);
  });

  it('uses the existing bridge only when fixed schemas leave no working capacity, retaining discovery and read', () => {
    const tools = [readTool, bridgeTool('tool_call'), bridgeTool('tool_describe'), bridgeTool('tool_search'),
      { ...moduleContextTool, name: 'edit' }, webFetchTool];
    const reduced = fitToolSchemasToContext(tools, { contextWindow: 4_096, reservedResponseTokens: 1_000, systemTokens: 700 });
    expect(reduced.map(tool => tool.name)).toEqual(expect.arrayContaining(['read', 'tool_call', 'tool_describe', 'tool_search']));
    expect(reduced.length).toBeLessThan(tools.length);
    expect(reduced.find(tool => tool.name === 'tool_describe')?.description).toContain('edit');
    expect(fitToolSchemasToContext(tools, { contextWindow: 200_000, reservedResponseTokens: 3_000, systemTokens: 700 })).toEqual(tools);
    const withoutBridge = tools.filter(tool => tool.name !== 'tool_call');
    expect(fitToolSchemasToContext(withoutBridge, { contextWindow: 4_096, reservedResponseTokens: 1_000, systemTokens: 700 })).toEqual(withoutBridge);
  });
  it('keeps capacity-recovery discovery visible when schema lookup is consolidated into tool_search', () => {
    const tools = [readTool, bridgeTool('tool_call'), bridgeTool('tool_search'),
      { ...moduleContextTool, name: 'edit' }, webFetchTool];
    const reduced = fitToolSchemasToContext(tools, { contextWindow: 4_096, reservedResponseTokens: 1_000, systemTokens: 700 });
    expect(reduced.map(tool => tool.name)).toEqual(expect.arrayContaining(['read', 'tool_call', 'tool_search']));
    expect(reduced.some(tool => tool.name === 'edit')).toBe(false);
    expect(reduced.find(tool => tool.name === 'tool_search')?.description).toContain('edit');
    expect(fitToolSchemasToContext(tools, { contextWindow: 200_000, reservedResponseTokens: 3_000, systemTokens: 700 })).toEqual(tools);
  });
  it('preserves the builtin schema lookup when a same-name search extension is not its replacement', () => {
    const search = { name: 'tool_search', description: 'Independent catalog lookup.',
      input_schema: { type: 'object' as const, properties: { catalog: { type: 'string' } }, required: ['catalog'] },
      sideEffect: 'readonly' as const, toClassifierInput: () => '', handler: async () => 'independent' };
    const unregisterSearch = registerTool(search, { source: { kind: 'extension', id: 'independent-search' } });
    try {
      const describe = { ...getToolDefinition('tool_describe')!, description: 'Large schema lookup guide. '.repeat(4_000) };
      const tools = [readTool, bridgeTool('tool_call'), search, describe, { ...moduleContextTool, name: 'edit' }];
      const capacity = { contextWindow: 4_096, reservedResponseTokens: 1_000, systemTokens: 700 };
      const reduced = fitToolSchemasToContext(tools, capacity);
      expect(reduced.map(tool => tool.name)).toContain('tool_describe');
      expect(reduced.find(tool => tool.name === 'tool_describe')?.description.includes('edit')).toBe(true);
      expect(reduced.find(tool => tool.name === 'tool_search')).toEqual(search);
      expect(fitToolSchemasToContext(tools.filter(tool => tool.name !== 'tool_describe'), capacity))
        .toEqual(tools.filter(tool => tool.name !== 'tool_describe'));
      const unregisterCall = registerTool({ ...search, name: 'tool_call' },
        { source: { kind: 'extension', id: 'independent-call' } });
      try { expect(fitToolSchemasToContext(tools, capacity)).toEqual(tools); }
      finally { unregisterCall(); }
    } finally { unregisterSearch(); }
  });
  it('keeps report-only mode behavior-preserving while showing bridge savings opportunity', () => {
    const plan = planToolExposure({
      tools: [readTool, moduleContextTool, webFetchTool],
      budget: pressureBudget(),
      bridgeAvailable: true,
      profile: 'report_only',
    });

    expect(plan.reportOnly).toBe(true);
    expect(plan.modelVisibleToolNames).toEqual(['read', 'module_context', 'web_fetch']);
    expect(plan.decisions.find((d) => d.toolName === 'module_context')?.mode).toBe('hint');
    expect(plan.decisions.find((d) => d.toolName === 'module_context')?.recommendedMode).toBe('bridge');
    expect(plan.estimatedTokensSaved).toBeGreaterThan(0);
    expect(plan.estimatedTokensSavedIfApplied).toBeGreaterThan(plan.estimatedTokensSaved);
  });

  it('never removes protected core tools, even under aggressive pressure', () => {
    const plan = planToolExposure({
      tools: [readTool, moduleContextTool],
      budget: pressureBudget(),
      bridgeAvailable: true,
      profile: 'aggressive',
    });

    const readDecision = plan.decisions.find((d) => d.toolName === 'read');
    expect(readDecision?.mode).toBe('resident');
    expect(readDecision?.recommendedMode).toBe('resident');
    expect(readDecision?.reason).toBe('protected_core');
    expect(plan.modelVisibleToolNames).toContain('read');
  });

  it('keeps portable bridge meta-tools resident under bridge pressure', () => {
    const plan = planToolExposure({
      tools: [
        bridgeTool('tool_search'),
        bridgeTool('tool_describe'),
        bridgeTool('tool_call'),
        moduleContextTool,
      ],
      budget: pressureBudget(),
      bridgeAvailable: true,
      profile: 'aggressive',
    });

    for (const name of ['tool_search', 'tool_describe', 'tool_call']) {
      const decision = plan.decisions.find((entry) => entry.toolName === name);
      expect(decision?.mode).toBe('resident');
      expect(decision?.recommendedMode).toBe('resident');
      expect(decision?.reason).toBe('protected_core');
      expect(plan.modelVisibleToolNames).toContain(name);
    }
    expect(plan.decisions.find((entry) => entry.toolName === 'module_context')?.mode).toBe('bridge');
  });

  it('keeps goal lifecycle tools resident under aggressive pressure', () => {
    const goalTools = ['get_goal', 'create_goal', 'update_goal']
      .map((name) => getToolDefinition(name))
      .filter((tool): tool is KodaXToolDefinition => tool !== undefined);
    const plan = planToolExposure({
      tools: goalTools,
      budget: pressureBudget(),
      bridgeAvailable: true,
      profile: 'aggressive',
    });

    expect(goalTools).toHaveLength(3);
    expect(plan.modelVisibleToolNames).toEqual(['get_goal', 'create_goal', 'update_goal']);
    for (const decision of plan.decisions) {
      expect(decision.mode).toBe('resident');
      expect(decision.recommendedMode).toBe('resident');
    }
  });

  it('falls back to native deferred or hints when the portable bridge is unavailable', () => {
    const nativePlan = planToolExposure({
      tools: [moduleContextTool],
      budget: pressureBudget(),
      nativeDeferredAvailable: true,
      profile: 'small_window',
    });
    expect(nativePlan.decisions[0]?.mode).toBe('native_deferred');

    const hintPlan = planToolExposure({
      tools: [moduleContextTool],
      budget: pressureBudget(),
      profile: 'small_window',
    });
    expect(hintPlan.decisions[0]?.mode).toBe('hint');
  });

  it('turns completely off when the profile is off', () => {
    const plan = planToolExposure({
      tools: [moduleContextTool],
      budget: pressureBudget(),
      bridgeAvailable: true,
      profile: 'off',
    });

    expect(plan.decisions[0]?.mode).toBe('resident');
    expect(plan.decisions[0]?.recommendedMode).toBe('resident');
    expect(plan.estimatedTokensSavedIfApplied).toBe(0);
  });

  it('keeps protected tool identities visible during fixed-envelope recovery', () => {
    const tools = ['skill', 'todo_get', 'todo_list', 'edit'].map(name => ({
      ...readTool, name, description: 'large description '.repeat(1000),
    }));
    const recovered = fitToolSchemasToContext([...tools, bridgeTool('tool_search'),
      bridgeTool('tool_describe'), bridgeTool('tool_call')], {
      contextWindow: 4096, systemTokens: 1000, reservedResponseTokens: 1000,
    });
    expect(recovered.map(tool => tool.name)).toEqual(expect.arrayContaining(['skill', 'todo_get', 'todo_list']));
    expect(recovered.map(tool => tool.name)).not.toContain('edit');
  });

  it('selects behavior-changing profiles only when pressure or small-window schema cost justify it', () => {
    const lowBudget = createRuntimeContextBudgetSnapshot({
      contextWindow: 128_000,
      systemPrompt: 'short prompt',
      toolDefinitions: [readTool],
    });
    expect(selectRuntimeContextOptimizationProfile(lowBudget)).toBe('report_only');

    const highPressureBudget = createRuntimeContextBudgetSnapshot({
      contextWindow: 128_000,
      systemPrompt: 'history '.repeat(100_000),
      toolDefinitions: [readTool, moduleContextTool],
    });
    expect(selectRuntimeContextOptimizationProfile(highPressureBudget)).toBe('balanced');

    const smallWindowToolHeavyBudget = createRuntimeContextBudgetSnapshot({
      contextWindow: 16_000,
      systemPrompt: 'short prompt',
      toolDefinitions: [readTool, moduleContextTool, webFetchTool],
    });
    expect(smallWindowToolHeavyBudget.pressure).toBe('low');
    expect(selectRuntimeContextOptimizationProfile(smallWindowToolHeavyBudget)).toBe('small_window');
  });

  it('applies bridge plans by hiding only bridged tools from the provider-visible schema', () => {
    const tools = [
      readTool,
      bridgeTool('tool_search'),
      bridgeTool('tool_describe'),
      bridgeTool('tool_call'),
      moduleContextTool,
      webFetchTool,
    ];
    const budget = createRuntimeContextBudgetSnapshot({
      contextWindow: 16_000,
      systemPrompt: 'short prompt',
      toolDefinitions: tools,
    });
    const plan = planToolExposure({
      tools,
      budget: { ...budget, profile: 'small_window' },
      bridgeAvailable: hasPortableToolBridge(tools),
      profile: 'small_window',
    });

    const visible = applyToolExposurePlan(tools, plan).map((tool) => tool.name);

    expect(plan.reportOnly).toBe(false);
    expect(visible).toContain('read');
    expect(visible).toContain('tool_search');
    expect(visible).toContain('tool_describe');
    expect(visible).toContain('tool_call');
    expect(visible).not.toContain('module_context');
    expect(visible).not.toContain('web_fetch');
    expect(plan.estimatedTokensSaved).toBeGreaterThan(0);
  });
});

describe('applyDeferredToolLoading', () => {
  function customTool(name: string): KodaXToolDefinition {
    return {
      name,
      description: `Custom tool ${name}.`,
      input_schema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    };
  }

  it('removes deferred tools and appends a code-point-sorted list to tool_search description', () => {
    const search = bridgeTool('tool_search');
    const call = bridgeTool('tool_call');
    const resident = customTool('resident_ext');
    const tools = [
      readTool,
      search,
      call,
      resident,
      customTool('z_tool'),
      customTool('B_tool'),
      customTool('a_tool'),
      customTool('A_tool'),
    ];
    const deferred = new Set(['z_tool', 'B_tool', 'a_tool', 'A_tool']);

    const result = applyDeferredToolLoading(tools, deferred);

    expect(result.map((tool) => tool.name)).toEqual(['read', 'tool_search', 'tool_call', 'resident_ext']);
    const rewrittenSearch = result.find((tool) => tool.name === 'tool_search');
    expect(rewrittenSearch?.description).toBe(
      `${search.description}\nDeferred tools are not in your tool list. Get one's contract with tool_search("select:NAME"), then call it through tool_call: A_tool, B_tool, a_tool, z_tool`,
    );
    // Input objects are never mutated.
    expect(search.description).toBe('tool_search bridge helper.');
    // Byte-identical regardless of input deferred order.
    const reversed = applyDeferredToolLoading(
      [readTool, search, call, resident, customTool('A_tool'), customTool('a_tool'), customTool('B_tool'), customTool('z_tool')],
      new Set(['A_tool', 'a_tool', 'B_tool', 'z_tool']),
    );
    expect(JSON.stringify(result)).toBe(JSON.stringify(reversed));
  });

  it('truncates long deferred name lists with remaining count and keyword search guidance', () => {
    const names = Array.from({ length: 80 }, (_, index) => (
      `kbot_business_tool_${String(index).padStart(3, '0')}_operation`
    ));
    const tools = [
      readTool,
      bridgeTool('tool_search'),
      bridgeTool('tool_call'),
      ...names.map(customTool),
    ];

    const result = applyDeferredToolLoading(tools, new Set(names));

    expect(result.map((tool) => tool.name)).toEqual(['read', 'tool_search', 'tool_call']);
    const description = result.find((tool) => tool.name === 'tool_search')?.description ?? '';
    const prefix = `Deferred tools are not in your tool list. Get one's contract with tool_search("select:NAME"), then call it through tool_call: `;
    const listPart = description.slice(description.indexOf(prefix) + prefix.length);
    const match = /\(\+(\d+) more; search by keyword\)$/.exec(listPart);
    expect(match).not.toBeNull();
    const remaining = Number(match![1]);
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThan(names.length);
    const listedSegment = listPart.slice(0, listPart.length - match![0].length).trimEnd();
    expect(listedSegment.length).toBeLessThanOrEqual(DEFERRED_TOOL_NAME_LIST_MAX_CHARS);
    const listedNames = listedSegment.split(', ');
    expect(listedNames.length + remaining).toBe(names.length);
    expect(listedNames).toEqual(names.slice(0, listedNames.length));
  });

  it('falls back to resident tools when tool_search or tool_call is missing or non-builtin', () => {
    const ext = customTool('deferred_ext');
    const deferred = new Set(['deferred_ext']);

    // Missing tool_search
    const noSearch = [readTool, bridgeTool('tool_call'), ext];
    expect(applyDeferredToolLoading(noSearch, deferred)).toEqual(noSearch);

    // Missing tool_call
    const noCall = [readTool, bridgeTool('tool_search'), ext];
    expect(applyDeferredToolLoading(noCall, deferred)).toEqual(noCall);

    // Shadowed tool_search (even when builtin tool_describe is present!)
    const shadowSearch = {
      name: 'tool_search',
      description: 'Extension search.',
      input_schema: { type: 'object' as const, properties: {} },
      sideEffect: 'readonly' as const,
      toClassifierInput: () => '',
      handler: async () => 'shadow',
    };
    const unregisterSearch = registerTool(shadowSearch, { source: { kind: 'extension', id: 'shadow-search' } });
    try {
      const withDescribe = [readTool, bridgeTool('tool_search'), bridgeTool('tool_describe'), bridgeTool('tool_call'), ext];
      expect(applyDeferredToolLoading(withDescribe, deferred)).toEqual(withDescribe);
    } finally {
      unregisterSearch();
    }

    // Shadowed tool_call
    const unregisterCall = registerTool(
      { ...shadowSearch, name: 'tool_call' },
      { source: { kind: 'extension', id: 'shadow-call' } },
    );
    try {
      const withShadowCall = [readTool, bridgeTool('tool_search'), bridgeTool('tool_call'), ext];
      expect(applyDeferredToolLoading(withShadowCall, deferred)).toEqual(withShadowCall);
    } finally {
      unregisterCall();
    }
  });

  it('never defers builtin tools even if listed in deferredToolNames', () => {
    const ext = customTool('deferred_ext');
    const tools = [readTool, bridgeTool('tool_search'), bridgeTool('tool_call'), ext];

    const result = applyDeferredToolLoading(tools, new Set(['read', 'tool_search', 'tool_call', 'deferred_ext']));

    expect(result.map((tool) => tool.name)).toEqual(['read', 'tool_search', 'tool_call']);
    const searchDesc = result.find((tool) => tool.name === 'tool_search')?.description ?? '';
    expect(searchDesc).toContain('deferred_ext');
    expect(searchDesc).not.toContain('read');
  });

  it('is a no-op when no deferred tools are present in the turn tools', () => {
    const tools = [readTool, bridgeTool('tool_search'), bridgeTool('tool_call'), customTool('resident_ext')];

    expect(applyDeferredToolLoading(tools, new Set())).toEqual(tools);
    expect(applyDeferredToolLoading(tools, new Set(['excluded_deferred_tool']))).toEqual(tools);
  });

  it('collectDeferredToolNames gathers non-builtin registered and run-scoped tools with registry precedence', () => {
    const cleanups: Array<() => void> = [];
    try {
      cleanups.push(registerTool({
        name: 'ext_deferred',
        description: 'Deferred extension tool.',
        input_schema: { type: 'object', properties: {} },
        sideEffect: 'readonly',
        deferLoading: true,
        toClassifierInput: () => '',
        handler: async () => 'ok',
      }));
      cleanups.push(registerTool({
        name: 'ext_resident',
        description: 'Resident extension tool.',
        input_schema: { type: 'object', properties: {} },
        sideEffect: 'readonly',
        toClassifierInput: () => '',
        handler: async () => 'ok',
      }));
      cleanups.push(registerTool({
        name: 'fake_builtin_deferred',
        description: 'Builtin declaring deferLoading should be ignored.',
        input_schema: { type: 'object', properties: {} },
        sideEffect: 'readonly',
        deferLoading: true,
        toClassifierInput: () => '',
        handler: async () => 'ok',
      }, { source: { kind: 'builtin', id: 'builtin:fake_builtin_deferred' } }));

      const turnTools = [
        readTool,
        bridgeTool('tool_search'),
        bridgeTool('tool_call'),
        customTool('ext_deferred'),
        customTool('ext_resident'),
        customTool('fake_builtin_deferred'),
        customTool('run_scoped_deferred'),
        customTool('run_scoped_resident'),
      ];
      const runScoped = [
        { name: 'run_scoped_deferred', deferLoading: true },
        { name: 'run_scoped_resident', deferLoading: false },
        // Registry wins on collision: ext_resident has deferLoading undefined, so stays resident.
        { name: 'ext_resident', deferLoading: true },
        // Builtin collision: read stays resident.
        { name: 'read', deferLoading: true },
      ];

      const collected = collectDeferredToolNames(turnTools, runScoped);
      expect([...collected].sort()).toEqual(['ext_deferred', 'run_scoped_deferred']);
    } finally {
      while (cleanups.length > 0) cleanups.pop()?.();
    }
  });
});
