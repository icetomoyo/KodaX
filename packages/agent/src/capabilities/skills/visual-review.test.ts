import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { countTokens } from '../../tokenizer.js';
import { formatSkillsSystemPrompt, SkillRegistry } from './skill-registry.js';

describe('built-in visual skills (visual-review & visual-craft)', () => {
  async function loadBuiltinRegistry(): Promise<SkillRegistry> {
    const registry = new SkillRegistry(undefined, {
      projectPaths: [],
      userPaths: [],
      pluginPaths: [],
      builtinPath: fileURLToPath(new URL('./builtin', import.meta.url)),
    });
    await registry.discover();
    return registry;
  }

  it('discovers visual-review with objective Check 0, concrete pixel facts, bounded loop, and Rolling Retention', async () => {
    const registry = await loadBuiltinRegistry();
    expect(registry.get('visual-review')).toMatchObject({
      source: 'builtin',
      userInvocable: true,
      disableModelInvocation: false,
    });
    const skill = await registry.loadFull('visual-review');
    expect(skill.allowedTools).toBeUndefined();

    // Preserved universal evidence workflow
    expect(skill.content).toContain('creation, modification, and review');
    expect(skill.content).toContain('Static');
    expect(skill.content).toContain('Paginated');
    expect(skill.content).toContain('Interactive');
    expect(skill.content).toContain('Temporal');
    expect(skill.content).toContain('unverified');
    expect(skill.content).toContain('actual image content');
    expect(skill.content).toContain('existing permission');

    // T06 strengthened objective verification discipline
    expect(skill.content).toContain('Check 0');
    expect(skill.content).toMatch(/opacity:\s*0/i);
    expect(skill.content).toContain('0 error ≠ ship');
    expect(skill.content).toMatch(/looks (good|clean|normal)/i);
    expect(skill.content).toMatch(/2–3 passes|2-3 passes/i);
    expect(skill.content).toContain('observationId');
    expect(skill.content).toContain('visual_inspect');

    // Strict objectivity & no unauthorized redesign
    expect(skill.content).toContain('Do not invent pixels, constraints or aesthetic preferences');
    expect(skill.content).toMatch(/Preserve existing palette, borders, and layout/i);

    // Compactness guard
    expect(countTokens(skill.content)).toBeLessThan(1200);
  });

  it('discovers compact visual-craft with creation-only scope, defaults-not-bans, anti-slop, de-anchoring, and bounded polish', async () => {
    const registry = await loadBuiltinRegistry();
    const meta = registry.get('visual-craft');
    expect(meta).toMatchObject({
      source: 'builtin',
      userInvocable: true,
      disableModelInvocation: false,
    });

    // Crisp catalog description explicitly excludes bugfix / strict fidelity / objective-only review
    expect(meta!.description).toContain('创建');
    expect(meta!.description).toMatch(/bug|严格还原|客观验收/);
    expect(meta!.description.length).toBeLessThanOrEqual(120);

    const skill = await registry.loadFull('visual-craft');
    expect(skill.allowedTools).toBeUndefined();

    // Scope & defaults, not bans
    expect(skill.content).toMatch(/defaults, not bans/i);
    expect(skill.content).toMatch(/bugfix|strict.*fidelity/i);

    // Surface ladder & anti-slop visual tells
    expect(skill.content).toMatch(/Surface Ladder/i);
    expect(skill.content).toMatch(/card-inside-card|box-in-box/i);
    expect(skill.content).toMatch(/side-stripe/i);
    expect(skill.content).toMatch(/gradient/i);
    expect(skill.content).toMatch(/10%/);
    expect(skill.content).toMatch(/emoji/i);

    // Composition, de-anchoring critique, fresh independent view, bounded polish & handoff
    expect(skill.content).toMatch(/3-second focal point/i);
    expect(skill.content).toMatch(/tabular/i);
    expect(skill.content).toMatch(/de-anchoring/i);
    expect(skill.content).toContain('read_only: true');
    expect(skill.content).toContain('model_hint: "deep"');
    expect(skill.content).toContain('visual-review');
    expect(skill.content).toMatch(/at most 2/i);

    // Compact body & minimal catalog line cost
    expect(countTokens(skill.content)).toBeLessThan(900);
    const catalogLine = formatSkillsSystemPrompt([meta!])
      .split('\n')
      .find((line) => line.startsWith('- visual-craft:'));
    expect(catalogLine).toBeDefined();
    expect(countTokens(catalogLine!)).toBeLessThan(120);
  });
});
