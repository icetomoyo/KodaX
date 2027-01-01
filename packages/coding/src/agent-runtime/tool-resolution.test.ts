import { describe, expect, it } from 'vitest';
import {
  getActiveToolDefinitions,
  getRuntimeActiveToolNames,
  hasModelVisibleSkillCatalog,
} from './tool-resolution.js';
import { buildToolExecutionContext } from './tool-execution-context.js';
import { isToolDiscoverable } from '../tools/tool-search.js';
import { buildRunnerAgentChain } from '../task-engine/_internal/managed-task/agent-chain.js';

describe('empty-catalog skill tool hiding (FEATURE_347 E01)', () => {
  it('classifies model-visible skill catalog presence conservatively', () => {
    expect(hasModelVisibleSkillCatalog(undefined)).toBe(true);
    expect(hasModelVisibleSkillCatalog({})).toBe(true);
    expect(hasModelVisibleSkillCatalog({ skillsPrompt: '## Available Skills\n- alpha: demo' })).toBe(true);

    expect(hasModelVisibleSkillCatalog({ skillsPrompt: '' })).toBe(false);
    expect(hasModelVisibleSkillCatalog({ skillsPrompt: '   \n\t ' })).toBe(false);
    expect(hasModelVisibleSkillCatalog({ allowedSkills: [] })).toBe(false);
    expect(hasModelVisibleSkillCatalog({ allowedSkills: [], skillsPrompt: 'stale' })).toBe(false);
    expect(hasModelVisibleSkillCatalog({ allowedSkills: ['disabled-only'], skillsPrompt: '' })).toBe(false);

    // Inspects skillRegistry directly when skillsPrompt is omitted (e.g., spawned child agents or direct callers).
    const makeRegistry = (entries: Array<[string, { disableModelInvocation?: boolean }]>) => ({
      skills: new Map(entries.map(([name, meta]) => [name, {
        name,
        description: 'demo',
        path: `/skills/${name}`,
        skillFilePath: `/skills/${name}/SKILL.md`,
        source: 'project' as const,
        ...meta,
      }])),
      discover: async () => {},
      get: () => undefined,
      loadFull: async () => { throw new Error('unused'); },
      invoke: async () => { throw new Error('unused'); },
    });
    expect(hasModelVisibleSkillCatalog({
      skillRegistry: makeRegistry([['hidden-only', { disableModelInvocation: true }]]),
    })).toBe(false);
    expect(hasModelVisibleSkillCatalog({
      skillRegistry: makeRegistry([
        ['hidden-only', { disableModelInvocation: true }],
        ['visible-one', {}],
      ]),
      allowedSkills: ['hidden-only'],
    })).toBe(false);
    expect(hasModelVisibleSkillCatalog({
      skillRegistry: makeRegistry([
        ['hidden-only', { disableModelInvocation: true }],
        ['visible-one', {}],
      ]),
      allowedSkills: ['visible-one'],
    })).toBe(true);
    // Un-discovered (empty) or incomplete skillRegistry stays conservative (true) so lazy discovery still works.
    expect(hasModelVisibleSkillCatalog({
      skillRegistry: makeRegistry([]),
    })).toBe(true);
    expect(hasModelVisibleSkillCatalog({
      skillRegistry: { ...makeRegistry([['hidden-only', { disableModelInvocation: true }]]), discoveryIncomplete: true },
    })).toBe(true);
  });

  it('omits builtin skill from runtime active names and definitions when hasModelVisibleSkills is false', () => {
    expect(getRuntimeActiveToolNames(['read', 'skill'])).toEqual(['read', 'skill']);
    expect(getRuntimeActiveToolNames(['read', 'skill'], 'off', false, false, false, false, false)).toEqual(['read']);

    const defaultDefs = getActiveToolDefinitions(['read', 'skill'], 'off');
    expect(defaultDefs.map((tool) => tool.name)).toEqual(['read', 'skill']);

    const emptyCatalogDefs = getActiveToolDefinitions(
      ['read', 'skill'],
      'off',
      false,
      false,
      false,
      undefined,
      undefined,
      false,
      undefined,
      false,
      false,
    );
    expect(emptyCatalogDefs.map((tool) => tool.name)).toEqual(['read']);
  });

  it('propagates empty skill catalog through buildToolExecutionContext, isToolDiscoverable, and buildRunnerAgentChain', () => {
    const makeCtx = (context?: { skillsPrompt?: string; allowedSkills?: readonly string[] }) => buildToolExecutionContext({
      options: {
        provider: 'anthropic',
        context,
      },
      runtime: undefined,
      managedProtocolPayloadRef: { current: undefined },
    });

    const unspecifiedCtx = makeCtx(undefined);
    expect(isToolDiscoverable('skill', unspecifiedCtx)).toBe(true);
    expect(buildRunnerAgentChain(unspecifiedCtx).worker.tools?.some((tool) => tool.name === 'skill')).toBe(true);

    const populatedCtx = makeCtx({ skillsPrompt: '## Available Skills\n- alpha: demo' });
    expect(isToolDiscoverable('skill', populatedCtx)).toBe(true);
    expect(buildRunnerAgentChain(populatedCtx).worker.tools?.some((tool) => tool.name === 'skill')).toBe(true);

    const emptyPromptCtx = makeCtx({ skillsPrompt: '' });
    expect(isToolDiscoverable('skill', emptyPromptCtx)).toBe(false);
    expect(buildRunnerAgentChain(emptyPromptCtx).worker.tools?.some((tool) => tool.name === 'skill')).toBe(false);

    const emptyAllowlistCtx = makeCtx({ allowedSkills: [] });
    expect(isToolDiscoverable('skill', emptyAllowlistCtx)).toBe(false);
    expect(buildRunnerAgentChain(emptyAllowlistCtx).worker.tools?.some((tool) => tool.name === 'skill')).toBe(false);
  });
});
