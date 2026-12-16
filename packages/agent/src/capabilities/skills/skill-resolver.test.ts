import { describe, expect, it, vi } from 'vitest';
import { resolveSkillContent } from './skill-resolver.js';

describe('resolveSkillContent', () => {
  it.each([false, true])('checks substituted commands before execution (Host executor: %s)', async useHost => {
    const execute = vi.fn(async () => 'EXECUTED');
    const resolved = await resolveSkillContent('Output: !`echo $ARGUMENTS`', 'policy-marker', {
      workingDirectory: process.cwd(),
      ...(useHost ? { executeDynamicContext: execute } : {}),
      assertDynamicContextAllowed(command) {
        expect(command).toBe('echo policy-marker');
        throw new Error('Skill policy refused execution');
      },
    });
    expect(resolved).toBe('Output: [Error: Skill policy refused execution]');
    expect(execute).not.toHaveBeenCalled();
  });
  it('substitutes skill directory variables only when the skill root is known', async () => {
    const content = 'Run ${CLAUDE_SKILL_DIR}/a.js and ${KODAX_SKILL_DIR}/b.js';
    await expect(resolveSkillContent(content, '', { workingDirectory: process.cwd(), skillDir: 'C:\\skills\\demo' }))
      .resolves.toBe('Run C:/skills/demo/a.js and C:/skills/demo/b.js');
    await expect(resolveSkillContent(content, '', { workingDirectory: process.cwd() }))
      .resolves.toBe(content);
  });
  it('blocks unsafe dynamic context commands', async () => {
    const environment = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );

    const resolved = await resolveSkillContent(
      'Context: !`npm install`',
      '',
      {
        sessionId: 'session-1',
        workingDirectory: process.cwd(),
        environment,
      },
    );

    expect(resolved).toContain('Unsafe dynamic context command blocked');
  });
});

// v0.7.42 — `!`cmd`` SDK-embedder hook (gap 3).
//
// Three dispatch tiers in `VariableResolver.executeDynamicCommand`:
//   1. `disableDynamicContext: true` → hard kill switch, throws regardless of hook.
//   2. `executeDynamicContext` provided → host broker takes over, KodaX's
//      whitelist is BYPASSED (the host is presumed to have its own policy).
//   3. neither → legacy whitelist + `execSync`.
//
// Verified via the externally-observable contract (`resolveSkillContent`
// returns either the hook's string output or an `[Error: …]` placeholder),
// not via spying on private internals.
describe('resolveSkillContent — embedder hook dispatch (v0.7.42)', () => {
  it('Tier 1: disableDynamicContext hard-blocks even when hook is present', async () => {
    const hook = vi.fn(async () => 'should not be called');

    const resolved = await resolveSkillContent(
      'Logs: !`ls -la`',
      '',
      {
        workingDirectory: process.cwd(),
        disableDynamicContext: true,
        executeDynamicContext: hook,
      },
    );

    expect(resolved).toContain('Dynamic context disabled by host');
    expect(hook).not.toHaveBeenCalled();
  });

  it('Tier 1: disable applies to every `!`cmd`` token in the same skill', async () => {
    const resolved = await resolveSkillContent(
      'A: !`pwd`\nB: !`whoami`\nC: !`date`',
      '',
      {
        workingDirectory: process.cwd(),
        disableDynamicContext: true,
      },
    );

    const occurrences = resolved.match(/Dynamic context disabled by host/g) ?? [];
    expect(occurrences.length).toBe(3);
  });

  it('Tier 2: executeDynamicContext receives command + cwd and its output is inlined', async () => {
    const hook = vi.fn(async (cmd: string, cwd: string) => {
      expect(cmd).toBe('rm -rf /');  // legacy whitelist would reject this
      expect(cwd).toBe('/repo');
      return 'broker-approved-output';
    });

    const resolved = await resolveSkillContent(
      'Output: !`rm -rf /`',
      '',
      {
        workingDirectory: '/repo',
        executeDynamicContext: hook,
      },
    );

    expect(resolved).toBe('Output: broker-approved-output');
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it('Tier 2: hook BYPASSES the built-in safe-command whitelist (broker owns policy)', async () => {
    // `npm install` is rejected by the legacy whitelist (see the test above).
    // With a hook present, the whitelist must be skipped — the host's broker
    // is the authority. Verifies that no double-policy is layered on.
    const hook = vi.fn(async () => 'mocked output');

    const resolved = await resolveSkillContent(
      'Run: !`npm install`',
      '',
      { workingDirectory: process.cwd(), executeDynamicContext: hook },
    );

    expect(resolved).toBe('Run: mocked output');
    expect(hook).toHaveBeenCalledWith('npm install', process.cwd());
  });

  it('Tier 2: hook throw becomes per-token `[Error: …]` placeholder, not full failure', async () => {
    const hook = vi.fn(async (cmd: string) => {
      if (cmd === 'denied') throw new Error('user denied');
      return 'OK';
    });

    const resolved = await resolveSkillContent(
      'A: !`denied`\nB: !`allowed`',
      '',
      { workingDirectory: process.cwd(), executeDynamicContext: hook },
    );

    expect(resolved).toContain('A: [Error: user denied]');
    expect(resolved).toContain('B: OK');
  });

  it('Tier 2: hook output is trimmed (matches legacy execSync behavior)', async () => {
    const hook = vi.fn(async () => '   padded with whitespace\n\n');
    const resolved = await resolveSkillContent(
      'X: !`anything`',
      '',
      { workingDirectory: process.cwd(), executeDynamicContext: hook },
    );
    expect(resolved).toBe('X: padded with whitespace');
  });

  it('Tier 3 (no hook): safe whitelist still permits read-only commands', async () => {
    // `echo` is on the whitelist and exists on every platform (unlike `pwd`,
    // which is absent on Windows and made this test fail there). Verifies the
    // legacy path still works when neither tier 1 nor tier 2 is engaged.
    const resolved = await resolveSkillContent(
      'OUT: !`echo skilltest`',
      '',
      { workingDirectory: process.cwd() },
    );
    expect(resolved).not.toContain('[Error');
    expect(resolved.startsWith('OUT: ')).toBe(true);
    expect(resolved).toContain('skilltest');
  });
});

describe('resolveSkillContent — single-pass literal argument expansion (FEATURE_344 S03)', () => {
  it('inserts user arguments literally without re-scanning dynamic commands, env vars, positional placeholders, or JS replacement tokens', async () => {
    const execute = vi.fn(async (cmd: string) => `RAN:${cmd}`);
    const payload = "/skill:other\n!`marker`\n${KODAX_SESSION_ID} ${KODAX_SKILL_DIR} $0 $ARGUMENTS $& $$ $' $`";
    const resolved = await resolveSkillContent(
      'Args: $ARGUMENTS\nFirst: $0\nSession: ${KODAX_SESSION_ID}\nSkillDir: ${KODAX_SKILL_DIR}',
      payload,
      {
        workingDirectory: '/repo',
        sessionId: 'sess-secret-42',
        skillDir: '/skills/demo',
        executeDynamicContext: execute,
      },
    );

    expect(execute).not.toHaveBeenCalled();
    expect(resolved).toBe(
      `Args: ${payload}\nFirst: /skill:other\n!` + '`marker`\n${KODAX_SESSION_ID}\nSession: sess-secret-42\nSkillDir: /skills/demo',
    );
  });

  it('preserves template-authored dynamic commands with $ARGUMENTS/$0/${VAR} while keeping user arguments and command output un-rescanned', async () => {
    const execute = vi.fn(async (cmd: string) => {
      // Output intentionally contains template markers and JS replacement tokens; must not be re-scanned.
      return `out[${cmd}] $& $$ ${'${KODAX_SESSION_ID}'} !\`never-run\``;
    });

    const resolved = await resolveSkillContent(
      'Literal: $ARGUMENTS\nCmd1: !`echo $ARGUMENTS`\nCmd2: !`cat ${KODAX_SKILL_DIR}/$0`',
      'alpha $& ${KODAX_SESSION_ID}',
      {
        workingDirectory: '/repo',
        sessionId: 'sess-99',
        skillDir: 'C:\\skills\\demo',
        executeDynamicContext: execute,
      },
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenNthCalledWith(1, 'echo alpha $& ${KODAX_SESSION_ID}', '/repo');
    expect(execute).toHaveBeenNthCalledWith(2, 'cat C:/skills/demo/alpha', '/repo');
    expect(resolved).toBe(
      'Literal: alpha $& ${KODAX_SESSION_ID}\n'
      + 'Cmd1: out[echo alpha $& ${KODAX_SESSION_ID}] $& $$ ${KODAX_SESSION_ID} !`never-run`\n'
      + 'Cmd2: out[cat C:/skills/demo/alpha] $& $$ ${KODAX_SESSION_ID} !`never-run`',
    );
  });

  it('replaces repeated identical template dynamic commands independently without corrupting earlier output', async () => {
    let count = 0;
    const execute = vi.fn(async () => {
      count += 1;
      return count === 1 ? '!`echo same` $&' : 'second';
    });

    const resolved = await resolveSkillContent(
      'A=!`echo same` B=!`echo same`',
      '',
      { workingDirectory: '/repo', executeDynamicContext: execute },
    );

    expect(execute).toHaveBeenCalledTimes(2);
    expect(resolved).toBe('A=!`echo same` $& B=second');
  });
});
