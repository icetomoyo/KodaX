import { describe, expect, it } from 'vitest';
import { formatFullSkillSection } from './skill-invocation-format.js';

describe('formatFullSkillSection', () => {
  it('includes the causal no-repeat instruction above the expanded markdown block', () => {
    const rendered = formatFullSkillSection({
      name: 'a2ui',
      path: '/skills/a2ui/SKILL.md',
      expandedContent: '\n# A2UI\nRender declarative JSON UI blocks.\n',
    });

    expect(rendered).toBe([
      'Full expanded skill (authoritative execution reference):',
      'This Skill is already expanded below; follow it without calling `skill` for it again (re-loading duplicates instructions).',
      '```markdown',
      '# A2UI',
      'Render declarative JSON UI blocks.',
      '```',
    ].join('\n'));
  });
});
