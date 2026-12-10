export const KODAX_LEAN_AGENTS_CONTENT = `# KodaX Lean Mode

Before writing code:
1. Do we need to build this at all?
2. Does the codebase already have this?
3. Can stdlib or native platform solve it?
4. Can an existing dependency solve it?
5. Can this be a minimal diff?
6. Only then write code.

Never cut:
- trust-boundary validation
- security checks
- data-loss protection
- accessibility basics
- explicitly requested behavior

After coding:
- explain what was skipped
- say when to add it back
`;

export function buildLeanReviewPrompt(agentsPath: string, content: string): string {
  return [
    `Review and update the target project's AGENTS.md at ${agentsPath}.`,
    '',
    'Goal: ensure the project instructions include KodaX Lean Mode guidance, without duplicating equivalent existing guidance.',
    '',
    'Required behavior:',
    '- First inspect the existing AGENTS.md content and decide whether lean/minimal-diff constraints are already present.',
    '- If equivalent guidance already exists, leave the file unchanged and explain that no change was needed.',
    '- If guidance is missing or partial, edit AGENTS.md with the smallest clear diff that merges the Lean Mode ideas into the existing structure.',
    '- Do not add duplicate headings or repeat bullets that already exist with equivalent meaning.',
    '- Preserve existing project-specific instructions and ordering unless a small local insertion is clearly better.',
    '- Never weaken trust-boundary validation, security checks, data-loss protection, accessibility basics, or explicitly requested behavior.',
    '',
    'Lean Mode guidance to merge when missing:',
    '',
    '```markdown',
    KODAX_LEAN_AGENTS_CONTENT.trimEnd(),
    '```',
    '',
    'Current AGENTS.md content:',
    '',
    '```markdown',
    content,
    '```',
  ].join('\n');
}
