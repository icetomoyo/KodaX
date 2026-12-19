import { describe, expect, it } from 'vitest';
import { resolveWorkMode } from '@kodax-ai/coding';

import { executionToolPolicyCeiling } from './execution-profile.js';
import { SessionPolicy, TaskVerification } from './host-protocol/session.js';
import type { RuntimeKodaXOptions } from './embedded-runtime.js';
import { applySessionPolicy, parseRunOptions, parseSessionPolicy, sessionPolicyLimits } from './session-policy.js';

const tool = (name: string) => ({ name, sideEffect: 'readonly' as const, planModeAllowed: true });

describe('reading a Session policy', () => {
  it('keeps what it enforces and reads an empty policy as none', () => {
    const policy = {
      tools: ['read', 'grep', 'read'],
      mcpServers: ['github', 'linear', 'github'],
      skills: ['review', 'deploy', 'review'],
      skillExecution: { dynamicContext: false, hooks: false },
      budget: { maxIter: 12, maxDurationMs: 60_000, maxTokens: 50_000, wrapUpOnLastIter: true },
      agentProfile: { name: 'Clerk', instructions: 'You are the release clerk.' },
      prompt: { kodaxGuidance: 'omit', context: [{ key: 'tone', kind: 'rule', text: 'Answer in one sentence.' }] },
      interactions: 'reject',
      defaultSkill: { name: 'contract-review' },
      verification: {
        summary: 'Every claim cites a source.',
        rubricFamily: 'partner-research',
        criteria: [{ id: 'sources', label: 'Sources', description: 'Each claim has a link.', threshold: 80, weight: 1 }],
        runtime: { startupCommand: 'npm run dev', baseUrl: 'http://localhost:3000' },
      },
    };
    expect(parseSessionPolicy(policy)).toEqual({
      ...policy,
      tools: ['read', 'grep'],
      mcpServers: ['github', 'linear'],
      skills: ['review', 'deploy'],
    });
    expect(parseSessionPolicy({ interactions: 'wait' })).toEqual({ interactions: 'wait' });
    expect(parseSessionPolicy({ tools: [] })).toEqual({ tools: [] });
    expect(parseSessionPolicy({ mcpServers: [] })).toEqual({ mcpServers: [] });
    expect(parseSessionPolicy({ skills: [] })).toEqual({ skills: [] });
    expect(parseSessionPolicy({ skillExecution: { dynamicContext: true } })).toEqual({ skillExecution: { dynamicContext: true } });
    expect(parseSessionPolicy({ skillExecution: { hooks: false } })).toEqual({ skillExecution: { hooks: false } });
    expect(parseSessionPolicy({ skillExecution: {} })).toBeUndefined();
    expect(parseSessionPolicy(undefined)).toBeUndefined();
    expect(parseSessionPolicy({})).toBeUndefined();
    expect(parseSessionPolicy({ budget: {} })).toBeUndefined();
  });

  it.each([
    ['a policy that is not an object', ['read']],
    ['a field it does not know', { leases: [] }],
    ['a tool without a name', { tools: ['read', ' '] }],
    ['tools that are not a list', { tools: 'read' }],
    ['mcpServers that are not a list', { mcpServers: 'github' }],
    ['an MCP server without a name', { mcpServers: ['github', ' '] }],
    ['more than 128 MCP servers', { mcpServers: Array.from({ length: 129 }, (_, i) => `s${i}`) }],
    ['an MCP server name past 256 characters', { mcpServers: ['x'.repeat(257)] }],
    ['skills that are not a list', { skills: 'review' }],
    ['a skill without a name', { skills: ['review', ''] }],
    ['more than 256 skills', { skills: Array.from({ length: 257 }, (_, i) => `sk${i}`) }],
    ['a skill name past 256 characters', { skills: ['x'.repeat(257)] }],
    ['skillExecution that is not an object', { skillExecution: false }],
    ['a skillExecution field it does not know', { skillExecution: { dynamicContext: false, scripts: false } }],
    ['a non-boolean skillExecution.dynamicContext', { skillExecution: { dynamicContext: 'no' } }],
    ['a non-boolean skillExecution.hooks', { skillExecution: { hooks: 0 } }],
    ['a token budget, which no Run enforces yet', { budget: { tokenBudget: 1000 } }],
    ['a token limit below one', { budget: { maxTokens: 0 } }],
    ['a negative token limit', { budget: { maxTokens: -10 } }],
    ['a token limit that is not a whole number', { budget: { maxTokens: 100.5 } }],
    ['a non-number token limit', { budget: { maxTokens: '1000' } }],
    ['a non-boolean wrapUpOnLastIter', { budget: { wrapUpOnLastIter: 'yes' } }],
    ['an iteration limit below one', { budget: { maxIter: 0 } }],
    ['an iteration limit that is not a whole number', { budget: { maxIter: 1.5 } }],
    ['a time limit below one millisecond', { budget: { maxDurationMs: 0 } }],
    ['a token limit below one', { budget: { maxTokens: 0 } }],
    ['a non-boolean wrapUpOnLastIter', { budget: { wrapUpOnLastIter: 1 } }],
    ['a time limit no timer can hold', { budget: { maxDurationMs: 2 ** 31 } }],
    ['a persona with a verification contract', { agentProfile: { name: 'Clerk', verification: {} } }],
    ['a persona field that is not text', { agentProfile: { name: 7 } }],
    ['a malformed application prompt', { prompt: { context: [{ key: 'Tone', kind: 'rule', text: 'x' }] } }],
    ['ephemeral entries on Session policy prompt', { prompt: { ephemeral: [{ key: 'screen', text: 'V1' }] } }],
    ['an empty ephemeral list on Session policy prompt', { prompt: { ephemeral: [] } }],
    ['a way to treat questions it does not know', { interactions: 'ask' }],
    ['a default Skill that is not an object', { defaultSkill: 'contract-review' }],
    ['a default Skill without a name', { defaultSkill: { name: ' ' } }],
    ['a default Skill field it does not know', { defaultSkill: { name: 'contract-review', version: '2' } }],
    ['a default Skill name with a line break', { defaultSkill: { name: 'contract\nreview' } }],
    ['a default Skill name longer than any Skill has', { defaultSkill: { name: 'x'.repeat(129) } }],
    ['a verification contract that is not an object', { verification: 'cite sources' }],
    ['a verification field it does not know', { verification: { summary: 'x', strict: true } }],
    ['a rubric family it does not know', { verification: { rubricFamily: 'vibes' } }],
    ['a verification criterion without a threshold', { verification: { criteria: [{ id: 'a', label: 'A', description: 'A', weight: 1 }] } }],
  ])('refuses %s', (_what, value) => {
    expect(() => parseSessionPolicy(value)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });
});

describe('the hand-written verification check', () => {
  // The CLI starts without zod, so the Host checks a verification contract by hand.
  // These cases keep it accepting and refusing what the protocol schema does.
  const full = {
    summary: 's',
    instructions: ['i'],
    requiredEvidence: ['e'],
    requiredChecks: ['c'],
    capabilityHints: [{ kind: 'skill', name: 'n', details: 'd' }],
    rubricFamily: 'frontend',
    criteria: [{ id: 'a', label: 'A', description: 'D', threshold: 0.8, weight: 2, requiredEvidence: ['e'] }],
    runtime: {
      startupCommand: 'npm run dev', cwd: '/app', env: { PORT: '3000' }, readySignal: 'ready',
      baseUrl: 'http://localhost:3000', uiFlows: ['u'], apiChecks: ['a'], dbChecks: ['d'], fixtures: ['f'],
    },
  };

  it('covers every field the protocol schema has', () => {
    const shape = TaskVerification.shape;
    expect(Object.keys(full).sort()).toEqual(Object.keys(shape).sort());
    expect(Object.keys(full.runtime).sort()).toEqual(Object.keys(shape.runtime.unwrap().shape).sort());
    expect(Object.keys(full.criteria[0]!).sort()).toEqual(Object.keys(shape.criteria.unwrap().element.shape).sort());
    expect(Object.keys(full.capabilityHints[0]!).sort())
      .toEqual(Object.keys(shape.capabilityHints.unwrap().element.shape).sort());
  });

  const long = (length: number): string => 'x'.repeat(length);
  it.each([
    ['every field', full],
    ['nothing', {}],
    ['text at its limit', { summary: long(4000) }],
    ['text past its limit', { summary: long(4001) }],
    ['a list at its limit', { instructions: Array.from({ length: 64 }, () => 'i') }],
    ['a list past its limit', { instructions: Array.from({ length: 65 }, () => 'i') }],
    ['a list entry past its limit', { requiredChecks: [long(4001)] }],
    ['a list entry that is not text', { requiredEvidence: [1] }],
    ['a list that is not a list', { requiredEvidence: 'links' }],
    ['a hint kind it does not know', { capabilityHints: [{ kind: 'agent', name: 'n' }] }],
    ['a hint without a name', { capabilityHints: [{ kind: 'tool' }] }],
    ['a hint name past its limit', { capabilityHints: [{ kind: 'tool', name: long(257) }] }],
    ['a hint field it does not know', { capabilityHints: [{ kind: 'tool', name: 'n', when: 'x' }] }],
    ['a rubric family it does not know', { rubricFamily: 'vibes' }],
    ['a criterion id past its limit', { criteria: [{ ...full.criteria[0], id: long(129) }] }],
    ['a criterion threshold that is text', { criteria: [{ ...full.criteria[0], threshold: '80' }] }],
    ['a criterion threshold that is not finite', { criteria: [{ ...full.criteria[0], threshold: Infinity }] }],
    ['a criterion without a weight', { criteria: [{ id: 'a', label: 'A', description: 'D', threshold: 1 }] }],
    ['a runtime field it does not know', { runtime: { port: 3000 } }],
    ['a runtime cwd past its limit', { runtime: { cwd: long(4097) } }],
    ['an env value that is not text', { runtime: { env: { PORT: 3000 } } }],
    ['an env name past its limit', { runtime: { env: { [long(257)]: 'x' } } }],
    ['an env that is a list', { runtime: { env: ['PORT=3000'] } }],
    ['a runtime that is not an object', { runtime: 'npm run dev' }],
    ['a field left undefined', { summary: undefined }],
  ])('agrees with the protocol schema on %s', (_what, verification) => {
    const expected = TaskVerification.safeParse(verification).success;
    const read = (): unknown => parseSessionPolicy({ verification });
    if (expected) expect(read).not.toThrow();
    else expect(read).toThrow(expect.objectContaining({ code: 'invalid_params', message: expect.stringContaining('verification') }));
  });

  it('names the field it refuses', () => {
    expect(() => parseSessionPolicy({ verification: { criteria: [{ ...full.criteria[0], weight: 'x' }] } }))
      .toThrow('verification.criteria.0.weight');
  });

  it('keeps a copy of the contract it accepts', () => {
    const verification = { summary: 's', runtime: { env: { PORT: '3000' } } };
    const read = parseSessionPolicy({ verification })!.verification!;
    expect(read).toEqual(verification);
    expect(read.runtime!.env).not.toBe(verification.runtime.env);
  });
});

describe('reading the options of one Run', () => {
  it('keeps limits and application prompt entries, and reads none as none', () => {
    const options = {
      budget: { maxIter: 2, maxDurationMs: 30_000, maxTokens: 4_000, wrapUpOnLastIter: true },
      prompt: {
        context: [{ key: 'order', kind: 'reference', text: 'Order 42 shipped on Friday.' }],
        ephemeral: [{ key: 'screen', text: 'Page: Billing' }],
      },
    };
    expect(parseRunOptions(options)).toEqual(options);
    expect(parseRunOptions(undefined)).toBeUndefined();
    expect(parseRunOptions({ budget: {} })).toBeUndefined();
  });

  it.each([
    ['options that are not an object', 'fast'],
    ['tools, which only the Session fixes', { tools: ['read'] }],
    ['a persona, which only the Session fixes', { agentProfile: { name: 'Clerk' } }],
    ['whether a person is asked, which only the Session fixes', { interactions: 'reject' }],
    ['a time limit below one millisecond', { budget: { maxDurationMs: 0 } }],
    ['a token limit below one', { budget: { maxTokens: 0 } }],
    ['a non-boolean wrapUpOnLastIter', { budget: { wrapUpOnLastIter: 1 } }],
    ['a malformed application prompt', { prompt: { context: [{ key: 'Tone', kind: 'rule', text: 'x' }] } }],
    ['a malformed ephemeral entry on Run options', { prompt: { ephemeral: [{ key: 'screen', kind: 'rule', text: 'x' }] } }],
  ])('refuses %s', (_what, value) => {
    expect(() => parseRunOptions(value)).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  it('says that it is the options of a Run it refuses', () => {
    expect(() => parseRunOptions({ budget: { maxIter: 0 } })).toThrow(/^Invalid Run options: budget\.maxIter/);
    expect(() => parseSessionPolicy({ budget: { maxIter: 0 } })).toThrow(/^Invalid Session policy: budget\.maxIter/);
  });

  it('is bound before the policy of the Session, so the entries of the Session stay in front', () => {
    const tone = { key: 'tone', kind: 'rule' as const, text: 'Answer in one sentence.' };
    const order = { key: 'order', kind: 'reference' as const, text: 'Order 42 shipped on Friday.' };
    const run = applySessionPolicy({ maxIter: 30 }, parseRunOptions({ budget: { maxIter: 9, maxDurationMs: 5_000 }, prompt: { context: [order] } }));
    const bound = applySessionPolicy(run, { budget: { maxIter: 4, maxDurationMs: 60_000 }, prompt: { context: [tone] } });
    expect(bound).toMatchObject({ maxIter: 4, maxDurationMs: 5_000, context: { prompt: { context: [tone, order] } } });
  });
});

describe('binding a Run to its Session policy', () => {
  it('leaves a Run of a Session without a policy as it is', () => {
    const options: RuntimeKodaXOptions = { maxIter: 5 };
    expect(applySessionPolicy(options, undefined)).toBe(options);
  });

  it('narrows the tools to what both the Session and the Run allow', () => {
    const bound = applySessionPolicy({
      executionToolCeiling: { tools: ['read', 'bash'] },
      context: { toolVisibilityPolicy: candidate => candidate.name !== 'grep' },
    }, { tools: ['read', 'grep'] });
    const visible = bound.context!.toolVisibilityPolicy!;
    expect(['read', 'grep', 'bash', 'write'].filter(name => visible(tool(name)))).toEqual(['read']);
    expect(bound.executionToolCeiling).toEqual({ tools: ['read'] });
  });

  it('writes the tool limit so that a Run continued after a restart is still bound by it', () => {
    const bound = applySessionPolicy({}, { tools: ['read'] });
    expect(executionToolPolicyCeiling(bound.context!.toolVisibilityPolicy)).toEqual({ tools: ['read'] });
  });

  it('keeps the work mode the Run had without the policy', () => {
    const policy = { tools: ['read'], agentProfile: { name: 'Clerk' } };
    expect(resolveWorkMode(applySessionPolicy({ workMode: 'agent' }, policy))).toBe('agent');
    // This Run was in the coding mode because of what it brought itself.
    const coding = applySessionPolicy({ workMode: 'agent', context: { systemPromptOverride: 'Be brief.' } }, policy);
    expect(resolveWorkMode(coding)).toBe('coding');
  });

  it('takes the lower iteration limit', () => {
    expect(applySessionPolicy({}, { budget: { maxIter: 8 } }).maxIter).toBe(8);
    expect(applySessionPolicy({ maxIter: 3 }, { budget: { maxIter: 8 } }).maxIter).toBe(3);
    expect(applySessionPolicy({ maxIter: 30 }, { budget: { maxIter: 8 } }).maxIter).toBe(8);
  });

  it('takes the shorter time limit', () => {
    expect(applySessionPolicy({}, { budget: { maxDurationMs: 60_000 } }).maxDurationMs).toBe(60_000);
    expect(applySessionPolicy({ maxDurationMs: 5_000 }, { budget: { maxDurationMs: 60_000 } }).maxDurationMs).toBe(5_000);
    expect(applySessionPolicy({ maxDurationMs: 90_000 }, { budget: { maxDurationMs: 60_000 } }).maxDurationMs).toBe(60_000);
    expect(applySessionPolicy({ maxDurationMs: 5_000 }, { tools: ['read'] }).maxDurationMs).toBe(5_000);
  });

  it('takes the lower token limit', () => {
    expect(applySessionPolicy({}, { budget: { maxTokens: 10_000 } }).maxTokens).toBe(10_000);
    expect(applySessionPolicy({ maxTokens: 2_000 }, { budget: { maxTokens: 10_000 } }).maxTokens).toBe(2_000);
    expect(applySessionPolicy({ maxTokens: 25_000 }, { budget: { maxTokens: 10_000 } }).maxTokens).toBe(10_000);
    expect(applySessionPolicy({ maxTokens: 2_000 }, { tools: ['read'] }).maxTokens).toBe(2_000);
  });

  it('narrows wrapUpOnLastIter monotonically so true cannot be disabled by a Run', () => {
    expect(applySessionPolicy({}, { budget: { wrapUpOnLastIter: true } }).wrapUpOnLastIter).toBe(true);
    expect(applySessionPolicy({ wrapUpOnLastIter: false }, { budget: { wrapUpOnLastIter: true } }).wrapUpOnLastIter).toBe(true);
    expect(applySessionPolicy({ wrapUpOnLastIter: true }, { budget: { wrapUpOnLastIter: false } }).wrapUpOnLastIter).toBe(true);
    expect(applySessionPolicy({ wrapUpOnLastIter: false }, { budget: { wrapUpOnLastIter: false } }).wrapUpOnLastIter).toBe(false);
    expect(applySessionPolicy({}, { budget: { wrapUpOnLastIter: false } }).wrapUpOnLastIter).toBe(false);
    expect(applySessionPolicy({ wrapUpOnLastIter: true }, { tools: ['read'] }).wrapUpOnLastIter).toBe(true);
  });

  it('tells a Run not to wait for a person when the Session does not', () => {
    expect(applySessionPolicy({}, { interactions: 'reject' }).interactions).toBe('reject');
    expect(applySessionPolicy({}, { interactions: 'wait' })).not.toHaveProperty('interactions');
    expect(applySessionPolicy({}, { tools: ['read'] })).not.toHaveProperty('interactions');
  });

  it('gives every Run the persona of the Session', () => {
    const bound = applySessionPolicy(
      { context: { agentProfile: { name: 'Someone else' } } },
      { agentProfile: { name: 'Clerk', instructions: 'You are the release clerk.' } },
    );
    expect(bound.context!.agentProfile).toEqual({ name: 'Clerk', instructions: 'You are the release clerk.' });
  });

  it('holds every Run to the verification contract of the Session', () => {
    const verification = { summary: 'Every claim cites a source.', requiredEvidence: ['links'] };
    const bound = applySessionPolicy({ context: { taskVerification: { summary: 'Anything goes.' } } }, { verification });
    expect(bound.context!.taskVerification).toEqual(verification);
    expect(bound.context!.taskVerification).not.toBe(verification);
    expect(applySessionPolicy({}, { tools: ['read'] }).context).not.toHaveProperty('taskVerification');
  });

  it('lets a continued Run keep the verification contract it started with', () => {
    expect(sessionPolicyLimits({ verification: { summary: 'Every claim cites a source.' }, budget: { maxIter: 3 } }))
      .toEqual({ budget: { maxIter: 3 } });
  });

  it('puts the application prompt of the Session before what the Run adds', () => {
    const tone = { key: 'tone', kind: 'rule' as const, text: 'Answer in one sentence.' };
    const order = { key: 'order', kind: 'reference' as const, text: 'Order 42 shipped on Friday.' };
    const policy = { prompt: { kodaxGuidance: 'omit' as const, context: [tone] } };

    const bound = applySessionPolicy({ context: { prompt: { kodaxGuidance: 'keep', context: [order] } } }, policy);
    expect(bound.context!.prompt).toEqual({ kodaxGuidance: 'omit', context: [tone, order] });
    // A Run that is continued already carries what the Session gave it.
    expect(applySessionPolicy(bound, policy).context!.prompt).toEqual({ kodaxGuidance: 'omit', context: [tone, order] });
    expect(applySessionPolicy({}, policy).context!.prompt).toEqual({ kodaxGuidance: 'omit', context: [tone] });
  });

  it('forwards per-Run ephemeral entries through joinPrompts without mutating Session policy', () => {
    const tone = { key: 'tone', kind: 'rule' as const, text: 'Answer in one sentence.' };
    const screen = { key: 'screen', text: 'Active tab: Invoices' };
    const sessionPolicy = { prompt: { kodaxGuidance: 'omit' as const, context: [tone] } };

    // 1. Run has ephemeral only, Session has no prompt.
    const runOnly = applySessionPolicy({}, parseRunOptions({ prompt: { ephemeral: [screen] } }));
    expect(runOnly.context?.prompt).toEqual({ ephemeral: [screen] });

    // 2. Session has policy.prompt, Run adds ephemeral.
    const joined = applySessionPolicy(runOnly, sessionPolicy);
    expect(joined.context?.prompt).toEqual({
      kodaxGuidance: 'omit',
      context: [tone],
      ephemeral: [screen],
    });
    expect(sessionPolicy.prompt).toEqual({ kodaxGuidance: 'omit', context: [tone] });
    expect('ephemeral' in sessionPolicy.prompt).toBe(false);
  });

  it('refuses a Run that restates an entry of the Session differently', () => {
    const policy = { prompt: { context: [{ key: 'tone', kind: 'rule' as const, text: 'Answer in one sentence.' }] } };
    expect(() => applySessionPolicy(
      { context: { prompt: { context: [{ key: 'tone', kind: 'rule', text: 'Answer at length.' }] } } }, policy,
    )).toThrow(expect.objectContaining({ code: 'invalid_params' }));
  });

  it('agrees with the protocol SessionPolicy schema on mcpServers, skills, and skillExecution', () => {
    expect(SessionPolicy.safeParse({
      mcpServers: ['github', 'linear'],
      skills: ['review'],
      skillExecution: { dynamicContext: false, hooks: false },
    }).success).toBe(true);
    expect(SessionPolicy.safeParse({ mcpServers: [], skills: [] }).success).toBe(true);
    expect(SessionPolicy.safeParse({ mcpServers: Array.from({ length: 129 }, (_, i) => `s${i}`) }).success).toBe(false);
    expect(SessionPolicy.safeParse({ skills: Array.from({ length: 257 }, (_, i) => `k${i}`) }).success).toBe(false);
    expect(SessionPolicy.safeParse({ skillExecution: { unknownFlag: false } }).success).toBe(false);
  });

  it('narrows mcpServers and skills strictly by intersection and preserves empty allowlists', () => {
    const first = applySessionPolicy({}, { mcpServers: ['github', 'linear'], skills: ['review', 'deploy'] });
    expect(first.context?.allowedMcpServers).toEqual(['github', 'linear']);
    expect(first.context?.allowedSkills).toEqual(['review', 'deploy']);

    // Child/outer narrowing intersects; cannot widen to include 'slack' or 'triage'.
    const narrowed = applySessionPolicy(first, { mcpServers: ['linear', 'slack'], skills: ['deploy', 'triage'] });
    expect(narrowed.context?.allowedMcpServers).toEqual(['linear']);
    expect(narrowed.context?.allowedSkills).toEqual(['deploy']);

    // Omitting the field keeps the existing allowlist.
    const unchanged = applySessionPolicy(narrowed, { budget: { maxIter: 5 } });
    expect(unchanged.context?.allowedMcpServers).toEqual(['linear']);
    expect(unchanged.context?.allowedSkills).toEqual(['deploy']);

    // Empty allowlist blocks everything and cannot be widened back.
    const blocked = applySessionPolicy(narrowed, { mcpServers: [], skills: [] });
    expect(blocked.context?.allowedMcpServers).toEqual([]);
    expect(blocked.context?.allowedSkills).toEqual([]);
    const cannotWiden = applySessionPolicy(blocked, { mcpServers: ['linear'], skills: ['deploy'] });
    expect(cannotWiden.context?.allowedMcpServers).toEqual([]);
    expect(cannotWiden.context?.allowedSkills).toEqual([]);
  });

  it('narrows skillExecution flags so false always wins and wires dynamicContext: false into skillDynamicContext', () => {
    const disabled = applySessionPolicy({}, { skillExecution: { dynamicContext: false, hooks: false } });
    expect(disabled.context?.skillExecution).toEqual({ dynamicContext: false, hooks: false });
    expect(disabled.skillDynamicContext).toEqual({ disable: true });

    // A later layer setting true or omitting cannot widen false back to true.
    const attemptedWiden = applySessionPolicy(disabled, { skillExecution: { dynamicContext: true, hooks: true } });
    expect(attemptedWiden.context?.skillExecution).toEqual({ dynamicContext: false, hooks: false });
    expect(attemptedWiden.skillDynamicContext).toEqual({ disable: true });

    // Existing skillDynamicContext.disable: true cannot be widened by skillExecution.dynamicContext: true.
    const preDisabled = applySessionPolicy(
      { skillDynamicContext: { disable: true } },
      { skillExecution: { dynamicContext: true, hooks: false } },
    );
    expect(preDisabled.context?.skillExecution).toEqual({ dynamicContext: false, hooks: false });
    expect(preDisabled.skillDynamicContext).toEqual({ disable: true });

    // Setting dynamicContext: true alone does not disable skillDynamicContext.
    const enabled = applySessionPolicy({}, { skillExecution: { dynamicContext: true, hooks: true } });
    expect(enabled.context?.skillExecution).toEqual({ dynamicContext: true, hooks: true });
    expect(enabled.skillDynamicContext).toBeUndefined();
  });

  it('includes mcpServers, skills, skillExecution, allowBackgroundShell, allowPrivateNetwork, and maxBashTimeoutSeconds in sessionPolicyLimits for continued runs', () => {
    expect(sessionPolicyLimits({
      tools: ['read'],
      mcpServers: ['github'],
      skills: ['review'],
      skillExecution: { dynamicContext: false, hooks: false },
      allowBackgroundShell: false,
      allowPrivateNetwork: false,
      maxBashTimeoutSeconds: 600,
      budget: { maxIter: 4 },
      verification: { summary: 'keep original' },
    })).toEqual({
      tools: ['read'],
      mcpServers: ['github'],
      skills: ['review'],
      skillExecution: { dynamicContext: false, hooks: false },
      allowBackgroundShell: false,
      allowPrivateNetwork: false,
      maxBashTimeoutSeconds: 600,
      budget: { maxIter: 4 },
    });
  });

  it('parses and narrows allowBackgroundShell so false always wins', () => {
    expect(parseSessionPolicy({ allowBackgroundShell: false })).toEqual({ allowBackgroundShell: false });
    expect(parseSessionPolicy({ allowBackgroundShell: true })).toEqual({ allowBackgroundShell: true });
    expect(() => parseSessionPolicy({ allowBackgroundShell: 'no' })).toThrow(/allowBackgroundShell must be a boolean/);

    const disabled = applySessionPolicy({}, { allowBackgroundShell: false });
    expect(disabled.context?.allowBackgroundShell).toBe(false);

    const attemptedWiden = applySessionPolicy(disabled, { allowBackgroundShell: true });
    expect(attemptedWiden.context?.allowBackgroundShell).toBe(false);

    const preDisabled = applySessionPolicy(
      { context: { allowBackgroundShell: false } },
      { allowBackgroundShell: true },
    );
    expect(preDisabled.context?.allowBackgroundShell).toBe(false);
  });

  it('parses and narrows allowPrivateNetwork monotonically so false always wins', () => {
    expect(parseSessionPolicy({ allowPrivateNetwork: false })).toEqual({ allowPrivateNetwork: false });
    expect(parseSessionPolicy({ allowPrivateNetwork: true })).toEqual({ allowPrivateNetwork: true });
    expect(() => parseSessionPolicy({ allowPrivateNetwork: 'no' })).toThrow(/allowPrivateNetwork must be a boolean/);
    expect(SessionPolicy.safeParse({ allowPrivateNetwork: false }).success).toBe(true);
    expect(SessionPolicy.safeParse({ allowPrivateNetwork: true }).success).toBe(true);
    expect(SessionPolicy.safeParse({ allowPrivateNetwork: 'no' }).success).toBe(false);

    const disabled = applySessionPolicy({}, { allowPrivateNetwork: false });
    expect(disabled.context?.allowPrivateNetwork).toBe(false);

    const attemptedWiden = applySessionPolicy(disabled, { allowPrivateNetwork: true });
    expect(attemptedWiden.context?.allowPrivateNetwork).toBe(false);

    const preDisabled = applySessionPolicy(
      { context: { allowPrivateNetwork: false } },
      { allowPrivateNetwork: true },
    );
    expect(preDisabled.context?.allowPrivateNetwork).toBe(false);

    const preserved = applySessionPolicy(disabled, { budget: { maxIter: 5 } });
    expect(preserved.context?.allowPrivateNetwork).toBe(false);
  });

  it('parses, validates (1..3600 integer), and narrows maxBashTimeoutSeconds monotonically', () => {
    for (const valid of [1, 30, 300, 600, 3600]) {
      expect(parseSessionPolicy({ maxBashTimeoutSeconds: valid })).toEqual({ maxBashTimeoutSeconds: valid });
      expect(SessionPolicy.safeParse({ maxBashTimeoutSeconds: valid }).success).toBe(true);
    }
    for (const bad of [0, -1, 3601, 12.5, '60', Number.NaN, Number.POSITIVE_INFINITY, null]) {
      expect(() => parseSessionPolicy({ maxBashTimeoutSeconds: bad })).toThrow(/maxBashTimeoutSeconds/);
      try {
        parseSessionPolicy({ maxBashTimeoutSeconds: bad });
      } catch (error) {
        expect((error as { code?: string }).code).toBe('invalid_params');
      }
      expect(SessionPolicy.safeParse({ maxBashTimeoutSeconds: bad }).success).toBe(false);
    }

    const widenedFromDefault = applySessionPolicy({}, { maxBashTimeoutSeconds: 900 });
    expect(widenedFromDefault.context?.maxBashTimeoutSeconds).toBe(900);

    const narrowedBelowDefault = applySessionPolicy({}, { maxBashTimeoutSeconds: 30 });
    expect(narrowedBelowDefault.context?.maxBashTimeoutSeconds).toBe(30);

    const narrowedFurther = applySessionPolicy(widenedFromDefault, { maxBashTimeoutSeconds: 120 });
    expect(narrowedFurther.context?.maxBashTimeoutSeconds).toBe(120);

    const attemptedWiden = applySessionPolicy(narrowedFurther, { maxBashTimeoutSeconds: 900 });
    expect(attemptedWiden.context?.maxBashTimeoutSeconds).toBe(120);

    const hostBounded = applySessionPolicy(
      { context: { maxBashTimeoutSeconds: 180 } },
      { maxBashTimeoutSeconds: 600 },
    );
    expect(hostBounded.context?.maxBashTimeoutSeconds).toBe(180);

    const preserved = applySessionPolicy(narrowedFurther, { budget: { maxIter: 5 } });
    expect(preserved.context?.maxBashTimeoutSeconds).toBe(120);

    const omitted = applySessionPolicy({}, { budget: { maxIter: 5 } });
    expect(omitted.context?.maxBashTimeoutSeconds).toBeUndefined();
  });
});
