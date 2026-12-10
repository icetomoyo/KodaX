import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Agent } from '@kodax-ai/agent';
import type { KodaXMessage, KodaXToolDefinition } from '@kodax-ai/llm';

import { WORKER_AGENT_NAME } from '../../../packages/coding/src/agents/task-engine-agents.js';
import {
  buildCapabilityContextSections,
  workerStableCapabilityContent,
} from '../../../packages/coding/src/prompts/capability-sections.js';
import {
  createManagedRunContextMessage,
} from '../../../packages/coding/src/task-engine/_internal/managed-task/managed-run-context.js';
import type { ManagedRolePromptContext } from '../../../packages/coding/src/task-engine/_internal/managed-task/role-prompt-types.js';
import {
  resolveRoleInstructions,
  resolveRoleRunContext,
} from '../../../packages/coding/src/task-engine/_internal/managed-task/role-prompts.js';
import type { RunnerChainPromptContext } from '../../../packages/coding/src/task-engine/_internal/managed-task/types.js';
import { markRegistryManagedAgent, projectModelToolDefinition } from '../../../packages/coding/src/tools/model-tool-definition.js';
import { getBuiltinToolDefinition } from '../../../packages/coding/src/tools/registry.js';
import type {
  KodaXTaskRoutingDecision,
  KodaXToolExecutionContext,
} from '../../../packages/coding/src/types.js';
import { MEMORY_TOOL_NAME } from '../../../packages/coding/src/tools/memory.js';
import type { ReadCase } from './read-cases.js';

const VIRTUAL_CWD = '/work/project';
/** The full Todo and collaboration tool set an ordinary root Worker carries. */
const ROOT_TOOLS = ['read', 'write', 'edit', 'bash', 'grep', 'glob',
  'todo_create', 'todo_update', 'todo_list', 'spawn_agent', 'wait_agent',
  'send_message', 'followup_task', 'list_agents', 'agent_output', 'interrupt_agent'];

const DECISION: KodaXTaskRoutingDecision = {
  primaryTask: 'edit',
  workIntent: 'append',
  complexity: 'moderate',
  riskLevel: 'medium',
  harnessProfile: 'PLANNED',
  recommendedMode: 'implementation',
  recommendedThinkingDepth: 'medium',
  confidence: 0.7,
  reason: 'fixture',
  requiresBrainstorm: false,
};

export interface ReadCellInput {
  readonly systemPrompt: string;
  readonly priorMessages: readonly KodaXMessage[];
  readonly userMessage: string;
  readonly tools: readonly KodaXToolDefinition[];
}

function rootAgent(toolNames: readonly string[]): Agent {
  const tools = toolNames.map((name) => {
    const builtin = getBuiltinToolDefinition(name);
    if (builtin === undefined) throw new Error(`builtin tool missing: ${name}`);
    return projectModelToolDefinition(builtin, { kind: 'builtin' });
  });
  const agent: Agent = { name: WORKER_AGENT_NAME, instructions: '', tools };
  markRegistryManagedAgent(agent, {} as KodaXToolExecutionContext);
  return agent;
}

export async function buildWorkerCellInput(
  readCase: Pick<ReadCase, 'history' | 'userMessage'>,
  cwd: string,
  notes: boolean,
): Promise<ReadCellInput> {
  const toolNames = notes ? [...ROOT_TOOLS, MEMORY_TOOL_NAME] : ROOT_TOOLS;
  const sections = await buildCapabilityContextSections({
    provider: 'f306-eval',
    context: { executionCwd: cwd, ...(notes ? {} : { hostMemory: 'off' }) },
  }, false, cwd);
  const routing = sections.find((section) => section.id === 'self-knowledge-routing');
  const stableRouting = routing && workerStableCapabilityContent(routing, toolNames);
  const noteSection = sections.find((section) => section.id === 'memory-notes');
  const agent = rootAgent(toolNames);
  const tools = agent.tools ?? [];
  const availableToolNames = (agent.tools ?? []).map((tool) => tool.name);
  const rolePromptContext: ManagedRolePromptContext = {
    originalTask: readCase.userMessage,
    availableToolNames,
    workspace: { executionCwd: VIRTUAL_CWD, platform: 'linux' },
    ...(noteSection && { capabilityContextBlock: noteSection.content }),
    ...(stableRouting && { stableCapabilityContextBlock: stableRouting }),
  };
  const promptContext: RunnerChainPromptContext = {
    prompt: readCase.userMessage,
    decision: DECISION,
    contextFactory: () => rolePromptContext,
  };
  const systemPrompt = resolveRoleInstructions(
    'worker', WORKER_AGENT_NAME, '', promptContext, undefined, undefined, availableToolNames,
  );
  const context = resolveRoleRunContext(
    'worker', WORKER_AGENT_NAME, promptContext, undefined, rolePromptContext,
  );
  return {
    systemPrompt,
    priorMessages: [
      ...readCase.history,
      ...(context === undefined ? [] : [createManagedRunContextMessage(context)]),
    ],
    userMessage: readCase.userMessage,
    tools,
  };
}

export async function buildNoMemoryCellInput(readCase: ReadCase): Promise<ReadCellInput> {
  const cwd = path.join(os.tmpdir(), 'kodax-eval-fixtures', 'feature-306', `read-${readCase.id}`, 'cwd');
  mkdirSync(cwd, { recursive: true });
  return buildWorkerCellInput(readCase, cwd, false);
}
