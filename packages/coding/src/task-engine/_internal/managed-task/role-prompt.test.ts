import { describe, expect, it } from 'vitest';
import { createRolePrompt } from './role-prompt.js';
import { resolveRoleRuntimeStateContext } from './role-prompts.js';
import {
  buildFallbackRoutingDecision,
  type ReasoningPlan,
} from '../../../reasoning.js';
import type { KodaXRepoRoutingSignals } from '../../../types.js';
import { applyCurrentDiffReviewRoutingFloor } from './review-routing.js';
import type { ManagedRolePromptContext } from './role-prompt-types.js';

const userQuestion = '你底层用的是什么模型？';

function buildContext(
  overrides: Partial<NonNullable<ManagedRolePromptContext['workspace']>> = {},
): ManagedRolePromptContext {
  return {
    originalTask: userQuestion,
    workspace: {
      executionCwd: 'C:\\Works\\GitWorks\\KodaX-author\\KodaX',
      platform: 'win32',
      osRelease: '10.0.19045',
      ...overrides,
    },
  };
}

// FEATURE_193 v0.7.43: callScout renamed to callWorker and role changed from 'scout' to 'worker' (V1 chain retired)
function callWorker(ctx: ManagedRolePromptContext): string {
  const decision = buildFallbackRoutingDecision(userQuestion);
  return createRolePrompt(
    'worker',
    userQuestion,
    decision,
    undefined,
    undefined,
    'kodax/role/worker',
    undefined,
    ctx,
    undefined,
    false,
  );
}

describe('createRolePrompt — runtime identity in workspace section', () => {
  it('presents explicit verification evidence once without losing checks or policy on resume', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const verification = {
      summary: 'Verify the requested repair.',
      requiredEvidence: ['Capture the failing assertion before repair.', 'Record the final test result.'],
      requiredChecks: ['Run the targeted regression suite.'],
      instructions: ['Report checks that could not run.'],
    };
    const before = structuredClone(verification);
    const render = (mode: 'combined' | 'stable' | 'context') => createRolePrompt(
      'worker', 'Continue from the saved milestone.', decision,
      verification, { summary: 'Only edit the authorized fixture.' },
      'root/worker', { checkpoint: 'saved' }, buildContext(), undefined, false, mode,
    );
    for (const mode of ['combined', 'context'] as const) {
      const rendered = render(mode);
      expect(rendered.match(/Required evidence:/g)).toHaveLength(1);
      for (const evidence of verification.requiredEvidence) {
        expect(rendered.split(evidence)).toHaveLength(2);
      }
      expect(rendered).toContain('Verification contract:\nSummary: Verify the requested repair.');
      expect(rendered).toContain('Required checks:\n- Run the targeted regression suite.');
      expect(rendered).toContain('Instructions:\n- Report checks that could not run.');
      expect(rendered).toContain('Only edit the authorized fixture.');
      expect(rendered).toContain('Current round instructions:\nContinue from the saved milestone.');
      expect(rendered).toContain('"checkpoint": "saved"');
    }
    expect(render('stable')).not.toContain('Capture the failing assertion before repair.');
    expect(verification).toEqual(before);
  });

  it('presents each routing fact once while retaining assurance and the current task on resume', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    for (const mode of ['combined', 'context'] as const) {
      const rendered = createRolePrompt(
        'worker', 'Continue from the saved milestone.', decision,
        undefined, undefined, 'kodax/role/worker', undefined,
        buildContext(), undefined, false, mode,
      );
      expect(rendered.match(/(?:^|\n)(?:- )?Work intent:/g)).toHaveLength(1);
      expect(rendered.match(/(?:^|\n)(?:- )?Risk:/g)).toHaveLength(1);
      expect(rendered).toContain(`Assurance intent: ${decision.assuranceIntent ?? 'default'}`);
      expect(rendered).toContain('Current round instructions:\nContinue from the saved milestone.');
    }
  });

  it('guides a restricted Worker using only its available repository tools without losing review scope or fallback', () => {
    const decision = {
      ...buildFallbackRoutingDecision('Review the requested changes.'),
      primaryTask: 'review' as const,
      reviewScale: 'large' as const,
      reviewTarget: 'current-worktree' as const,
    };
    for (const agent of ['kodax/role/worker', 'root/review-child']) {
      for (const availableToolNames of [[], ['read', 'grep', 'module_context']] as const) {
        const ctx = {
          ...buildContext(), availableToolNames,
          actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 0 },
        };
        const render = (mode: 'stable' | 'context') => createRolePrompt(
          'worker', 'Review the requested changes.', decision,
          undefined, undefined, agent, undefined, ctx, undefined, false, mode,
        );
        const firstRequest = `${render('stable')}\n${render('context')}`;
        for (const unavailable of ['changed_scope', 'changed_diff_bundle', 'symbol_context', 'relationship_scan']) {
          expect(firstRequest).not.toContain(`\`${unavailable}`);
        }
        for (const unavailable of ['todo_create', 'todo_update', 'todo_get', 'todo_list', 'spawn_agent', 'wait_agent', 'send_message', 'followup_task', 'interrupt_agent', 'list_agents', 'agent_output']) {
          expect(firstRequest.includes(unavailable), `${agent}: unavailable ${unavailable}`).toBe(false);
        }
        expect(firstRequest).not.toContain('Split a review this broad into read-only Agents');
        expect(firstRequest.includes('`module_context`')).toBe(availableToolNames.length > 0);
        // REVIEW SCOPE is gated on repo/diff/FS-read/shell/skill tools (FEATURE_345 T01).
        expect(firstRequest.includes('requested scope')).toBe(availableToolNames.length > 0);
        // With no repository tools at all, a read/grep fallback would name absent tools.
        expect(firstRequest.includes('read/grep')).toBe(availableToolNames.length > 0);
        expect(firstRequest).toContain('verify the requested result');
        expect(firstRequest).not.toContain('run_workflow');
        expect(resolveRoleRuntimeStateContext(ctx)).toBeUndefined();
      }
    }
  });

  it('emits Provider and Model lines when both are supplied', () => {
    const rendered = callWorker(
      buildContext({ provider: 'ark-coding', model: 'glm-5.2' }),
    );
    expect(rendered).toContain('Provider: ark-coding');
    expect(rendered).toContain('Model: glm-5.2');
  });

  it('places Provider/Model inside the ## Environment block (not elsewhere)', () => {
    const rendered = callWorker(
      buildContext({ provider: 'kimi-code', model: 'kimi-for-coding' }),
    );
    const envIdx = rendered.indexOf('## Environment');
    const providerIdx = rendered.indexOf('Provider: kimi-code');
    const modelIdx = rendered.indexOf('Model: kimi-for-coding');
    const shellIdx = rendered.indexOf('Shell defaults:');
    expect(envIdx).toBeGreaterThanOrEqual(0);
    expect(providerIdx).toBeGreaterThan(envIdx);
    expect(modelIdx).toBeGreaterThan(envIdx);
    // Sanity: runtime fact comes before the shell-defaults guidance,
    // matching the proximity assumption in the role-prompt source.
    expect(providerIdx).toBeLessThan(shellIdx);
    expect(modelIdx).toBeLessThan(shellIdx);
  });

  it('omits Provider line when provider is absent', () => {
    const rendered = callWorker(buildContext({ model: 'glm-5.2' }));
    expect(rendered).not.toMatch(/^Provider:/m);
    expect(rendered).toContain('Model: glm-5.2');
  });

  it('omits Model line when model is absent', () => {
    const rendered = callWorker(buildContext({ provider: 'ark-coding' }));
    expect(rendered).toContain('Provider: ark-coding');
    expect(rendered).not.toMatch(/^Model:/m);
  });

  it('emits neither when workspace lacks both fields (legacy callers unaffected)', () => {
    const rendered = callWorker(buildContext());
    expect(rendered).not.toMatch(/^Provider:/m);
    expect(rendered).not.toMatch(/^Model:/m);
    // Sanity: the rest of the workspace block still renders.
    expect(rendered).toContain('## Environment');
    expect(rendered).toContain('Working Directory:');
    expect(rendered).toContain('Platform: Windows');
  });

  it('keeps Session Scratch Directory in dynamic context while preserving stable discipline', () => {
    const scratchDir = 'C:\\Works\\GitWorks\\KodaX-author\\KodaX\\.agent\\tmp\\sessions\\session-1';
    const ctx = buildContext({ scratchDir });
    const decision = buildFallbackRoutingDecision(userQuestion);
    const render = (mode: 'stable' | 'context') => createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
      mode,
    );
    const rendered = callWorker(ctx);
    const stable = render('stable');
    const dynamic = render('context');

    expect(rendered).toContain(`Session Scratch Directory: ${scratchDir}`);
    expect(stable).not.toContain(scratchDir);
    expect(dynamic).toContain(`Session Scratch Directory: ${scratchDir}`);
    expect(stable).toContain('use the Session Scratch Directory named in Managed Run Context');
    expect(rendered).toContain('Do not write directly in the shared `.agent/tmp/` root.');

    // Sessions without shell or file-write tools omit random Session Scratch Directory,
    // and omitKodaxGuidance omits heuristic Routing decision summary.
    const chatDynamic = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      { ...ctx, availableToolNames: ['read', 'tool_search', 'tool_call'], omitKodaxGuidance: true },
      undefined,
      false,
      'context',
    );
    expect(chatDynamic).not.toContain('Session Scratch Directory:');
    expect(chatDynamic).not.toContain('Routing decision summary');
  });

  // FEATURE_193 v0.7.43: emits identity facts for non-Scout roles (Generator) it deleted (V1 generator role retired)
});

// FEATURE_193 v0.7.43: FEATURE_107 Generator reasoning discipline describe deleted (V1 generator role retired)

// FEATURE_144 (v0.7.35.1): AMA worker capability-context parity. Each
// role MUST receive the 6 SA-path sections that v0.7.26 FEATURE_084
// dropped during the Runner-driven migration: mcp-capability-context,
// skills-addendum, project-agents (AGENTS.md / CLAUDE.md), tool-
// construction, git-context, project-snapshot.
//
// The runner pre-computes these via `buildCapabilityContextSections()`
// once per AMA entry and threads the joined block onto
// `ManagedRolePromptContext.capabilityContextBlock`. This test asserts
// (a) the block is rendered when present, (b) contract-critical context
// precedes the potentially large block so hard-capping cannot remove the
// task contract first, (c) it is omitted cleanly when absent, and
// (d) the 5 sections that ride on other Runner paths are NOT in this
// block (they would otherwise duplicate).
describe('FEATURE_144 — AMA worker capability-context parity', () => {
  // FEATURE_193 v0.7.43: renderRole role type trimmed from scout|planner|generator to worker (V1 chain retired)
  function renderRole(
    role: 'worker',
    capabilityContextBlock: string | undefined,
    renderMode: 'combined' | 'context' = 'combined',
  ): string {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const base = buildContext({ provider: 'p', model: 'm' });
    const ctx: ManagedRolePromptContext = {
      ...base,
      capabilityContextBlock,
    };
    return createRolePrompt(
      role,
      userQuestion,
      decision,
      undefined,
      undefined,
      `kodax/role/${role}`,
      undefined,
      ctx,
      undefined,
      false,
      renderMode,
    );
  }

  // FEATURE_193 v0.7.43: roles array trimmed from ['scout','planner','generator'] to ['worker'] (V1 chain retired)
  // FEATURE_184 (v0.7.45) Phase C.3: 'evaluator' removed — in-chain Evaluator retired.
  const roles = ['worker'] as const;

  it('keeps stable project rules in System while volatile capability facts stay in context', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      stableCapabilityContextBlock: 'PROJECT_AGENTS_STABLE_RULE',
      capabilityContextBlock: 'MCP_DYNAMIC_FACT',
    };
    const render = (mode: 'stable' | 'context') => createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
      mode,
    );

    expect(render('stable')).toContain('PROJECT_AGENTS_STABLE_RULE');
    expect(render('stable')).not.toContain('MCP_DYNAMIC_FACT');
    expect(render('context')).toContain('MCP_DYNAMIC_FACT');
    expect(render('context')).not.toContain('PROJECT_AGENTS_STABLE_RULE');
  });

  it('partitions every managed Worker field between stable rules and dynamic context', () => {
    const decision = buildFallbackRoutingDecision('ROUND_QUERY_SENTINEL');
    const ctx: ManagedRolePromptContext = {
      originalTask: 'ORIGINAL_QUERY_SENTINEL',
      workspace: {
        executionCwd: 'C:\\STABLE_WORKSPACE_SENTINEL',
        platform: 'win32',
      },
      stableCapabilityContextBlock: 'PROJECT_RULE_SENTINEL',
      capabilityContextBlock: 'DYNAMIC_CAPABILITY_SENTINEL',
      teamModeSection: 'TEAM_STATE_SENTINEL',
      actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 1 },
      skillInvocation: {
        name: 'SKILL_NAME_SENTINEL',
        path: 'skill/sentinel',
        expandedContent: 'SKILL_CONTENT_SENTINEL',
      },
    };
    const render = (mode: 'stable' | 'context') => createRolePrompt(
      'worker',
      'ROUND_QUERY_SENTINEL',
      decision,
      {
        summary: 'VERIFICATION_SENTINEL',
        requiredEvidence: ['EVIDENCE_SENTINEL'],
      },
      {
        summary: 'TOOL_POLICY_SENTINEL',
        allowedTools: ['read'],
      },
      'AGENT_IDENTITY_SENTINEL',
      { metadataSentinel: 'METADATA_SENTINEL' },
      ctx,
      undefined,
      false,
      mode,
    );

    const stable = render('stable');
    const dynamic = render('context');
    for (const marker of [
      'C:\\STABLE_WORKSPACE_SENTINEL',
      'PROJECT_RULE_SENTINEL',
      'AGENT_IDENTITY_SENTINEL',
    ]) {
      expect(stable).toContain(marker);
      expect(dynamic).not.toContain(marker);
    }
    for (const marker of [
      'ROUND_QUERY_SENTINEL',
      'DYNAMIC_CAPABILITY_SENTINEL',
      'TEAM_STATE_SENTINEL',
      'This session runs at most 3 child Agents at a time.',
      'Routing decision summary:',
      'VERIFICATION_SENTINEL',
      'TOOL_POLICY_SENTINEL',
      'METADATA_SENTINEL',
      'SKILL_NAME_SENTINEL',
      'SKILL_CONTENT_SENTINEL',
    ]) {
      expect(dynamic).toContain(marker);
      expect(stable).not.toContain(marker);
    }
    expect(stable).not.toContain('ORIGINAL_QUERY_SENTINEL');
    expect(dynamic.indexOf('VERIFICATION_SENTINEL'))
      .toBeLessThan(dynamic.indexOf('DYNAMIC_CAPABILITY_SENTINEL'));
    expect(dynamic.indexOf('TOOL_POLICY_SENTINEL'))
      .toBeLessThan(dynamic.indexOf('DYNAMIC_CAPABILITY_SENTINEL'));
  });

  it('renders capabilityContextBlock for every role when present', () => {
    const block = [
      '## MCP Capability Provider',
      'Use mcp_search before mcp_call.',
      '',
      '## Project Agents',
      'PROJECT RULE: prefer immutability.',
      '',
      'Working git context here.',
    ].join('\n');
    for (const role of roles) {
      const rendered = renderRole(role, block);
      expect(rendered, `role=${role}`).toContain('## MCP Capability Provider');
      expect(rendered, `role=${role}`).toContain('## Project Agents');
      expect(rendered, `role=${role}`).toContain('PROJECT RULE: prefer immutability.');
      expect(rendered, `role=${role}`).toContain('Working git context here.');
    }
  });

  it('positions the capability block after contract-critical routing context', () => {
    const block = '## MCP Capability Provider\nFROZEN_MCP_MARKER';
    for (const role of roles) {
      const rendered = renderRole(role, block, 'context');
      const capIdx = rendered.indexOf('FROZEN_MCP_MARKER');
      const decisionIdx = rendered.indexOf('Routing decision summary:');
      expect(decisionIdx, `role=${role}: decisionSummary present`).toBeGreaterThanOrEqual(0);
      expect(capIdx, `role=${role}: capability block present`).toBeGreaterThan(decisionIdx);
    }
  });

  it('emits no capability block when undefined (legacy callers unaffected)', () => {
    for (const role of roles) {
      const rendered = renderRole(role, undefined);
      // Workspace + decision summary still present; no orphan blank gap
      // means the filter() chain dropped the undefined entry cleanly.
      expect(rendered).toContain('## Environment');
      expect(rendered).toContain('Routing decision summary:');
      // Sentinel: no MCP / project-agents content leaks in when the
      // parent didn't pre-compute one.
      expect(rendered).not.toContain('## MCP Capability Provider');
    }
  });

  it('emits no capability block when empty / whitespace-only string', () => {
    for (const role of roles) {
      const renderedEmpty = renderRole(role, '');
      const renderedWs = renderRole(role, '   \n\t  \n');
      // Both should match the undefined behavior — whitespace-only blocks
      // would otherwise inject a noisy empty section between workspace
      // and decision summary.
      expect(renderedEmpty).toContain('## Environment');
      expect(renderedWs).toContain('## Environment');
      expect(renderedEmpty).toContain('Routing decision summary:');
      expect(renderedWs).toContain('Routing decision summary:');
    }
  });
});

describe('FEATURE_114 Slice 2 — worker role prompt entry wire', () => {
  function renderWorker(
    overrides: Partial<ManagedRolePromptContext> = {},
  ): string {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      ...overrides,
    };
    return createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
    );
  }

  it('emits the canonical context layers (workspace / decisionSummary / shared closing rule)', () => {
    const rendered = renderWorker();
    expect(rendered).toContain('## Environment');
    expect(rendered).toContain('Working Directory:');
    expect(rendered).toContain('Routing decision summary:');
    expect(rendered).toContain('Workspace discipline:');
    expect(rendered).toContain('Preserve any exact machine-readable closing contract');
  });

  it('decisionSummary is de-harnessed and the Worker self-judges via its execution guidance (ADR-043)', () => {
    const rendered = renderWorker();
    // Semantic routing fields stay (they help; see decisionSummary eval).
    expect(rendered).toContain('Routing decision summary:');
    expect(rendered).toContain('Risk:');
    // The collapsed/vestige harness-tier classification lines were removed (P1.6).
    expect(rendered).not.toContain('Harness:');
    expect(rendered).not.toContain('Topology ceiling:');
    // The Worker self-judges its approach from the static guidance (H3) instead.
    expect(rendered).toContain('EXECUTION, RECOVERY AND DELIVERY');
  });

  it('teaches language continuity across Actor-event resumes', () => {
    const rendered = renderWorker();
    expect(rendered).toContain("On Actor-event resume, retain the original request's language.");
    expect(rendered).toContain("Use the requested language, else the request's primary language, for explanations, progress");
    expect(rendered).toContain('Code, identifiers, paths, commands and quoted evidence keep their source language.');
  });

  it('does NOT route Worker through emit_handoff (FEATURE_190: text-only termination)', () => {
    const rendered = renderWorker();
    expect(rendered).not.toContain('"emit_handoff"');
    expect(rendered).not.toContain('PROTOCOL EMISSION — MUST be in the SAME response');
    expect(rendered).not.toContain('kodax-task-handoff');
    // Sanity: also not the other role-specific emit names.
    expect(rendered).not.toContain('"emit_scout_verdict"');
    expect(rendered).not.toContain('"emit_contract"');
    expect(rendered).not.toContain('"emit_verdict"');
  });

  it('splices buildWorkerInstructions content and canonical Agent policies', () => {
    const rendered = renderWorker();
    // Pinned tokens from `buildWorkerInstructions` — if the entry
    // wire breaks, these disappear and the V2 path silently falls
    // back to a context-only prompt with no planning guidance.
    expect(rendered).toContain('TASK AND PLAN');
    expect(rendered).toContain('TRUST AND SCOPE');
    expect(rendered).toContain('MUTATION DISCIPLINE');
    expect(rendered).toContain('PARALLEL WORK');
    expect(rendered).toContain(
      'Use sub-agents when parallel work would materially improve speed or quality.',
    );
    expect(rendered).toContain(
      'Use `run_workflow` only when the user explicitly requests a Workflow or names a Workflow.',
    );
    expect(rendered).toContain('Consume the following mailbox');
    expect(rendered).toContain('After AgentLimitReached');
    // FEATURE_190 (v0.7.43): legacy `EVALUATOR HANDOFF` replaced by
    // positive text-only termination.
    expect(rendered).toContain('When only running children remain, end with text so Runtime suspends');
    expect(rendered).not.toContain('Sidecar Verifier');
    expect(rendered).not.toContain('EVALUATOR HANDOFF');
    expect(rendered).toContain('You are the Worker — KodaX\'s single primary agent');
  });

  it('no longer threads isResumeAfterReviseFailure into the Worker prompt (retrospective moved to the sidecar reanimate message post-F116)', () => {
    const fresh = renderWorker();
    const resume = renderWorker({ isResumeAfterReviseFailure: true });
    // Neither prompt carries the retrospective now — it rides the Sidecar
    // Verifier's synthetic user message (mapVerifierVerdictToStopHookResult),
    // so the system prompt stays byte-stable across revise cycles for cache reuse.
    expect(fresh).not.toContain('Sidecar Verifier review');
    expect(resume).not.toContain('A previous attempt at this task failed Sidecar Verifier review');
    expect(resume).not.toContain('Evaluator review');
  });

  it('does not leak Scout/Planner/Generator/Evaluator-specific prompt fragments', () => {
    const rendered = renderWorker();
    // FEATURE_106 Scout EMIT TIMING / TRIVIAL-EXEMPTION block belongs
    // only to Scout; would confuse the Worker which emits handoffs.
    expect(rendered).not.toContain('EMIT TIMING (CRITICAL — read this carefully)');
    // Planner contract payload shape is generator-handoff-equivalent
    // for Worker — make sure we did not paste the planner block in.
    expect(rendered).not.toContain('Contract payload shape (pass to emit_contract)');
    // Evaluator verdict shape ditto.
    expect(rendered).not.toContain('Verdict payload shape (pass to emit_verdict)');
  });

  it('renders capability + repo intelligence parity (FEATURE_144 / FEATURE_086 still apply to Worker)', () => {
    const rendered = renderWorker({
      capabilityContextBlock: '## MCP Capability Provider\nFROZEN_MCP_MARKER',
    });
    const envIdx = rendered.indexOf('## Environment');
    const capIdx = rendered.indexOf('FROZEN_MCP_MARKER');
    const decisionIdx = rendered.indexOf('Routing decision summary:');
    expect(envIdx).toBeGreaterThanOrEqual(0);
    expect(capIdx).toBeGreaterThan(envIdx);
    expect(decisionIdx).toBeGreaterThan(capIdx);
  });
});

// FEATURE_193 v0.7.43: FEATURE_114 Slice 8a Scout TRIVIAL-EXEMPTION boundary pin describe deleted (V1 scout role retired)

describe('createRolePrompt — wait-discipline isolation (FEATURE_155 / FEATURE_184)', () => {
  // FEATURE_193 v0.7.43: loop trimmed from ['scout','planner','generator','worker'] to ['worker'] (V1 chain retired)
  it('CHILD-TASK WAIT DISCIPLINE does NOT appear in Worker prompt', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    for (const role of ['worker'] as const) {
      const rendered = createRolePrompt(
        role,
        userQuestion,
        decision,
        undefined,
        undefined,
        `kodax/role/${role}`,
        undefined,
        buildContext({ provider: 'p', model: 'm' }),
        undefined,
        false,
      );
      expect(rendered, `role=${role}`).not.toContain('CHILD-TASK WAIT DISCIPLINE');
    }
  });
});

describe('FEATURE_125 — teamModeSection wiring across roles', () => {
  const SAMPLE_BLOCK = [
    '=== Other active KodaX sessions ===',
    '',
    'You are not alone — the user has 1 other KodaX session running:',
    '',
    '- pid 42 @ /repo (started 1 min ago)',
    '  Phase: running_tool',
    '  Intent: "refactoring auth"',
  ].join('\n');

  // FEATURE_193 v0.7.43: role type trimmed from scout|planner|generator|worker to worker (V1 chain retired)
  function renderWithTeamBlock(role: 'worker'): string {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      teamModeSection: SAMPLE_BLOCK,
    };
    return createRolePrompt(
      role,
      userQuestion,
      decision,
      undefined,
      undefined,
      `kodax/role/${role}`,
      undefined,
      ctx,
      undefined,
      false,
    );
  }

  // FEATURE_193 v0.7.43: loop trimmed from ['scout','planner','generator','worker'] to ['worker'] (V1 chain retired)
  for (const role of ['worker'] as const) {
    it(`role=${role} includes the team-mode block when supplied`, () => {
      const rendered = renderWithTeamBlock(role);
      expect(rendered).toContain('=== Other active KodaX sessions ===');
      expect(rendered).toContain('pid 42 @ /repo');
      expect(rendered).toContain('Intent: "refactoring auth"');
    });

    it(`role=${role} places the team-mode block in the orientation header (before the original task)`, () => {
      const rendered = renderWithTeamBlock(role);
      const blockIdx = rendered.indexOf('=== Other active KodaX sessions ===');
      const taskIdx = rendered.indexOf('Original user request:');
      expect(blockIdx).toBeGreaterThanOrEqual(0);
      expect(taskIdx).toBeGreaterThanOrEqual(0);
      expect(blockIdx).toBeLessThan(taskIdx);
    });
  }

  // FEATURE_193 v0.7.43: 'scout' → 'worker' (V1 chain retired)
  it('omits the block entirely when teamModeSection is undefined (solo session)', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      buildContext({ provider: 'p', model: 'm' }),
      undefined,
      false,
    );
    expect(rendered).not.toContain('Other active KodaX sessions');
  });

  it('omits the block when teamModeSection is whitespace-only', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      teamModeSection: '   \n  \n',
    };
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
    );
    expect(rendered).not.toContain('Other active KodaX sessions');
  });
});

describe('F270 — explicit Workflow activation policy', () => {
  function renderWorker(
    overrides: Partial<ManagedRolePromptContext> = {},
  ): string {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      ...overrides,
    };
    return createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
    );
  }

  it('exposes proactive Agent collaboration without complexity-driven Workflow orchestration', () => {
    const rendered = renderWorker();
    expect(rendered).toContain(
      'Use sub-agents when parallel work would materially improve speed or quality.',
    );
    expect(rendered).toContain(
      'Use `run_workflow` only when the user explicitly requests a Workflow or names a Workflow.',
    );
    expect(rendered).not.toContain('ORCHESTRATION DEFAULT');
    expect(rendered).not.toContain('PLAN-TIME COMMITMENT');
    expect(rendered).not.toContain('dispatch_child_task');
  });

  it('teaches Actor completion and capacity recovery semantics', () => {
    const rendered = renderWorker({
      actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 1 },
    });
    expect(rendered).toContain('<agent-completed path="..." turn_id="..." state="completed">');
    // The wake-acknowledgement shape lives in the wait_agent description.
    expect(rendered).toContain('agent_output is only for missing terminal Actor/Turn structured results/artifact metadata, never completion polling');
    expect(rendered).toContain('never retry while full');
    expect(rendered).toMatch(/^ACTOR CAPACITY:/);
    expect(rendered).toContain('This session runs at most 3 child Agents at a time.');
    expect(rendered).toContain('A `spawn_agent` call made when no child slot is free is rejected');
    expect(rendered).not.toMatch(/emit at most|No child slot is free/);
  });

  it('places a broad-review fan-out decision beside current Actor capacity', () => {
    const decision = {
      ...buildFallbackRoutingDecision(userQuestion),
      primaryTask: 'review' as const,
      complexity: 'complex' as const,
      reviewScale: 'massive' as const,
      reviewTarget: 'compare-range' as const,
      needsIndependentQA: true,
    };
    const ctx: ManagedRolePromptContext = {
      ...buildContext({ provider: 'p', model: 'm' }),
      actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 0 },
    };
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      ctx,
      undefined,
      false,
      'context',
    );

    expect(rendered).toContain('Review scale: massive');
    expect(rendered).toContain('Review target: compare-range');
    expect(rendered).toContain('Independent QA needed: yes');
    expect(rendered).toContain('REVIEW BREADTH:');
    expect(rendered.indexOf('ACTOR CAPACITY')).toBeLessThan(
      rendered.indexOf('REVIEW BREADTH'),
    );
    expect(rendered.indexOf('REVIEW BREADTH')).toBeLessThan(
      rendered.indexOf('Primary task:'),
    );
  });

  it.each([
    ['Review this change set for merge blockers.', 'current-worktree'],
    ['Audit the diff for merge blockers.', 'current-worktree'],
    ['Review diff for merge blockers.', 'current-worktree'],
    ['Review the changed files for merge blockers.', 'current-worktree'],
    ['请审查当前改动中的合并阻塞问题。', 'current-worktree'],
    ['请审查当前变更中的合并阻塞问题。', 'current-worktree'],
    ['请看下当前改动中的合并阻塞问题。', 'current-worktree'],
    ['请对比 v0.7.76 到 v0.7.79 的变更并审查合并阻塞问题。', 'compare-range'],
    ['Review 38aa0dfb^..HEAD for merge blockers.', 'compare-range'],
    ['Audit v0.7.76...v0.7.79 for merge blockers.', 'compare-range'],
    ['Please review the latest changes in the current code.', 'current-worktree'],
  ] as const)(
    'routes the natural review request "%s" into the review-breadth prompt',
    (prompt, expectedTarget) => {
      const repoSignals: KodaXRepoRoutingSignals = {
        changedFileCount: 45,
        changedLineCount: 6_500,
        addedLineCount: 3_800,
        deletedLineCount: 2_700,
        touchedModuleCount: 6,
        changedModules: ['agent', 'coding', 'repl'],
        crossModule: true,
        reviewScale: 'massive',
        riskHints: [],
        plannerBias: false,
        investigationBias: false,
        lowConfidence: false,
      };
      const initialPlan: ReasoningPlan = {
        effort: 'medium',
        decision: buildFallbackRoutingDecision(prompt),
        promptOverlay: '',
      };
      const routed = applyCurrentDiffReviewRoutingFloor(
        initialPlan,
        prompt,
        repoSignals,
      );
      const rendered = createRolePrompt(
        'worker',
        prompt,
        routed.plan.decision,
        undefined,
        undefined,
        'kodax/role/worker',
        undefined,
        {
          ...buildContext({ provider: 'p', model: 'm' }),
          originalTask: prompt,
          actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 0 },
        },
        undefined,
        false,
        'context',
      );

      expect(routed.reviewTarget).toBe(expectedTarget);
      expect(routed.plan.decision.primaryTask).toBe('review');
      expect(rendered).toContain(`Review target: ${expectedTarget}`);
      expect(rendered).toContain('REVIEW BREADTH:');
      expect(rendered).toContain('call `changed_scope` once and split the review from its file groups');
    },
  );

  it.each([
    'Fix the diff renderer bug across the changed modules.',
    'Analyze the diff renderer bug across the changed modules.',
    'Check the current parser bug before implementing the fix.',
  ])('does not turn the implementation task "%s" into a review', (prompt) => {
    const routed = applyCurrentDiffReviewRoutingFloor(
      {
        effort: 'medium',
        decision: buildFallbackRoutingDecision(prompt),
        promptOverlay: '',
      },
      prompt,
      {
        changedFileCount: 45,
        changedLineCount: 6_500,
        addedLineCount: 3_800,
        deletedLineCount: 2_700,
        touchedModuleCount: 6,
        changedModules: ['agent', 'coding', 'repl'],
        crossModule: true,
        reviewScale: 'massive',
        riskHints: [],
        plannerBias: false,
        investigationBias: false,
        lowConfidence: false,
      },
    );

    expect(routed.plan.decision.primaryTask).toBe('bugfix');
    expect(routed.plan.decision.routingNotes ?? []).not.toContainEqual(expect.stringContaining('Diff-driven review surface'));
  });

  it.each([
    'Review the null check in src/auth.ts',
    '帮我开个PR',
    'Open a PR for this fix',
  ])('keeps the narrow request "%s" free of review-breadth guidance in a large dirty worktree', (prompt) => {
    const repoSignals: KodaXRepoRoutingSignals = {
      changedFileCount: 45,
      changedLineCount: 6_500,
      addedLineCount: 3_800,
      deletedLineCount: 2_700,
      touchedModuleCount: 6,
      changedModules: ['agent', 'coding', 'repl'],
      crossModule: true,
      reviewScale: 'massive',
      suggestedComplexity: 'systemic',
      riskHints: [],
      plannerBias: true,
      investigationBias: false,
      lowConfidence: false,
    };
    const routed = applyCurrentDiffReviewRoutingFloor(
      { effort: 'medium', decision: buildFallbackRoutingDecision(prompt, undefined, { repoSignals }), promptOverlay: '' },
      prompt,
      repoSignals,
    );
    const rendered = createRolePrompt(
      'worker', prompt, routed.plan.decision, undefined, undefined, 'kodax/role/worker', undefined,
      {
        ...buildContext({ provider: 'p', model: 'm' }),
        originalTask: prompt,
        actorCapacity: { maxConcurrentThreads: 4, activeNonRootTurns: 0 },
      },
      undefined, false, 'context',
    );

    expect(rendered).not.toContain('REVIEW BREADTH');
    expect(rendered).not.toContain('Review scale: massive');
  });

  it.each([
    'Audit range checks in the parser.',
    'Review workspace architecture.',
    '审查并比较变更检测算法。',
    '审查并比较 React 与 Vue 的实现。',
    '审查从 React 到 Vue 的迁移方案。',
  ])('does not mistake the general review "%s" for a Git diff review', (prompt) => {
    const routed = applyCurrentDiffReviewRoutingFloor(
      {
        effort: 'medium',
        decision: buildFallbackRoutingDecision(prompt),
        promptOverlay: '',
      },
      prompt,
      {
        changedFileCount: 45,
        changedLineCount: 6_500,
        addedLineCount: 3_800,
        deletedLineCount: 2_700,
        touchedModuleCount: 6,
        changedModules: ['agent', 'coding', 'repl'],
        crossModule: true,
        reviewScale: 'massive',
        riskHints: [],
        plannerBias: false,
        investigationBias: false,
        lowConfidence: false,
      },
    );

    expect(routed.reviewTarget).toBe('general');
    expect(routed.plan.decision.routingNotes ?? []).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining('Diff-driven review surface'),
      ]),
    );
  });

  it('injects one capacity-aware broad-review contract in combined mode', () => {
    const decision = {
      ...buildFallbackRoutingDecision(userQuestion),
      primaryTask: 'review' as const,
      complexity: 'systemic' as const,
      reviewScale: 'massive' as const,
      reviewTarget: 'general' as const,
    };
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        ...buildContext({ provider: 'p', model: 'm' }),
        actorCapacity: { maxConcurrentThreads: 2, activeNonRootTurns: 0 },
      },
    );

    expect(rendered.match(/REVIEW BREADTH:/g)).toHaveLength(1);
    expect(rendered).toContain('Split a review this broad into read-only Agents');
    expect(rendered).not.toContain('No child slot is free');
  });
});

describe('FEATURE_345 T01 — tool-capability-gated role prompt', () => {
  it('omits workspace paths, shell defaults, workspace discipline, and OS/shell closing rules for custom-only tool sets while preserving Provider/Model and trust contract', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        originalTask: userQuestion,
        omitKodaxGuidance: true,
        availableToolNames: ['lookup_active_tab', 'notify_user'],
        workspace: {
          executionCwd: 'C:\\Works\\Repo',
          gitRoot: 'C:\\Works\\GitRoot',
          platform: 'win32',
          osRelease: '10.0.19045',
          provider: 'ark-coding',
          model: 'glm-5.2',
          scratchDir: 'C:\\Works\\Repo\\.agent\\tmp\\sessions\\s1',
        },
      },
      undefined,
      false,
      'stable',
    );

    expect(rendered).toContain('## Environment');
    expect(rendered).toContain('Provider: ark-coding');
    expect(rendered).toContain('Model: glm-5.2');
    expect(rendered).toContain('MANAGED RUN CONTEXT TRUST:');
    expect(rendered).toContain('Preserve any exact machine-readable closing contract requested by the original task.');

    for (const absent of [
      'Working Directory:',
      'Git Root:',
      'Platform:',
      'Shell defaults:',
      'All relative paths',
      'Workspace discipline:',
      'mkdir',
      'REVIEW SCOPE:',
      'live descendants',
      'Match host OS/shell',
      'When running shell commands',
    ]) {
      expect(rendered, `should omit "${absent}"`).not.toContain(absent);
    }
  });

  it('omits the entire ## Environment section when no workspace tools and no Provider/Model are present', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const rendered = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        originalTask: userQuestion,
        omitKodaxGuidance: true,
        availableToolNames: [],
        workspace: {
          executionCwd: '/fixture',
          platform: 'linux',
        },
      },
      undefined,
      false,
      'stable',
    );

    expect(rendered).not.toContain('## Environment');
    expect(rendered).not.toContain('Working Directory:');
    expect(rendered).not.toContain('Platform:');
    expect(rendered).toContain('Preserve any exact machine-readable closing contract requested by the original task.');
  });

  it('retains REVIEW SCOPE under keep and omits generic REVIEW SCOPE under omit for read-only code review tools (ADR-112 amendment / FEATURE_347 E01)', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const baseContext = {
      originalTask: userQuestion,
      availableToolNames: ['read', 'grep'] as readonly string[],
      workspace: {
        executionCwd: '/fixture/repo',
        platform: 'linux' as const,
        provider: 'anthropic',
        model: 'claude-sonnet',
      },
    };
    const renderedKeep = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      { ...baseContext, omitKodaxGuidance: false },
      undefined,
      false,
      'stable',
    );
    expect(renderedKeep).toContain('Working Directory: /fixture/repo');
    expect(renderedKeep).toContain('REVIEW SCOPE:');
    expect(renderedKeep).not.toContain('Shell defaults:');
    expect(renderedKeep).not.toContain('Workspace discipline:');
    expect(renderedKeep).not.toContain('live descendants');

    const renderedOmit = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      { ...baseContext, omitKodaxGuidance: true },
      undefined,
      false,
      'stable',
    );
    expect(renderedOmit).toContain('## Environment');
    expect(renderedOmit).toContain('Working Directory: /fixture/repo');
    expect(renderedOmit).toContain('Platform: linux');
    expect(renderedOmit).toContain('Provider: anthropic');
    expect(renderedOmit).toContain('Model: claude-sonnet');
    expect(renderedOmit).toContain('All relative paths');
    expect(renderedOmit).toContain('Preserve any exact machine-readable closing contract requested by the original task.');
    expect(renderedOmit).not.toContain('REVIEW SCOPE:');
    expect(renderedOmit).not.toContain('Shell defaults:');
    expect(renderedOmit).not.toContain('Workspace discipline:');
    expect(renderedOmit).not.toContain('Match host OS/shell');
    expect(renderedOmit).not.toContain('live descendants');
  });

  it('splits Workspace discipline cleanly by omitGuidance, write, and bash capabilities (FEATURE_347 E01)', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const knownHost = { executionCwd: '/fixture/repo', platform: 'linux' as const };
    const renderStable = (
      availableToolNames: readonly string[] | undefined,
      omitKodaxGuidance: boolean,
      workspace?: { executionCwd: string; platform: 'linux' },
    ) => createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      { originalTask: userQuestion, availableToolNames, omitKodaxGuidance, workspace },
      undefined,
      false,
      'stable',
    );

    // KBot-style omit + bash/read/grep/glob/skill on known host: no scratch guidance, no write-creates-parents, no REVIEW SCOPE, keeps shell safety.
    const omitBash = renderStable(['bash', 'read', 'grep', 'glob', 'skill'], true, knownHost);
    expect(omitBash).toContain('Workspace discipline:');
    expect(omitBash).toContain('host mkdir');
    expect(omitBash).toContain('If command lookup fails, use the host shell equivalent.');
    expect(omitBash).not.toContain('Helper scripts / scratch files');
    expect(omitBash).not.toContain('write creates parents');
    expect(omitBash).not.toContain('REVIEW SCOPE:');

    // keep + bash-only on known host: keeps scratch guidance and shell safety, omits write-creates-parents.
    const keepBash = renderStable(['bash'], false, knownHost);
    expect(keepBash).toContain('Helper scripts / scratch files are a last resort.');
    expect(keepBash).toContain('If command lookup fails, use the host shell equivalent.');
    expect(keepBash).not.toContain('write creates parents');

    // omit + write-only on known host: keeps write-creates-parents, omits scratch guidance and shell safety.
    const omitWrite = renderStable(['write'], true, knownHost);
    expect(omitWrite).toContain('Workspace discipline:');
    expect(omitWrite).toContain('write creates parents; do not mkdir first.');
    expect(omitWrite).not.toContain('Helper scripts / scratch files');
    expect(omitWrite).not.toContain('host mkdir');
    expect(omitWrite).not.toContain('host shell equivalent');

    // omit + edit-only: omits Workspace discipline completely on both known and unknown hosts.
    expect(renderStable(['edit'], true, knownHost)).not.toContain('Workspace discipline:');
    expect(renderStable(['edit'], true, undefined)).not.toContain('Workspace discipline:');

    // Unknown host + omit + bash-only: omits scratch guidance and write bullet, keeps empty-dir and cross-platform shell table.
    const omitBashUnknownHost = renderStable(['bash'], true, undefined);
    expect(omitBashUnknownHost).toContain('Workspace discipline:');
    expect(omitBashUnknownHost).toContain('If you truly need an empty directory:');
    expect(omitBashUnknownHost).toContain('Cross-platform shell:');
    expect(omitBashUnknownHost).not.toContain('Helper scripts / scratch files');
    expect(omitBashUnknownHost).not.toContain('The `write` tool creates parent directories');

    // Unknown host + omit + write-only: keeps write bullet, omits scratch guidance, empty-dir, and cross-platform shell table.
    const omitWriteUnknownHost = renderStable(['write'], true, undefined);
    expect(omitWriteUnknownHost).toContain('Workspace discipline:');
    expect(omitWriteUnknownHost).toContain('The `write` tool creates parent directories');
    expect(omitWriteUnknownHost).not.toContain('Helper scripts / scratch files');
    expect(omitWriteUnknownHost).not.toContain('If you truly need an empty directory:');
    expect(omitWriteUnknownHost).not.toContain('Cross-platform shell:');

    // Systemic review prompt on non-workspace custom tools omits REVIEW BREADTH in context mode.
    const systemicReviewDecision = {
      ...decision,
      primaryTask: 'review' as const,
      complexity: 'systemic' as const,
      reviewTarget: 'general' as const,
    };
    const customContext = createRolePrompt(
      'worker',
      'review the system-wide security feature',
      systemicReviewDecision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        originalTask: 'review the system-wide security feature',
        availableToolNames: ['lookup_active_tab', 'notify_user'],
        omitKodaxGuidance: true,
      },
      undefined,
      false,
      'context',
    );
    expect(customContext).not.toContain('REVIEW BREADTH:');
    expect(customContext).not.toContain('repository-wide review');
  });

  it('retains Actor-event resume language continuity in closing rule only when no workspace and actor tools are present without shell tools', () => {
    const decision = buildFallbackRoutingDecision(userQuestion);
    const withActor = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        originalTask: userQuestion,
        omitKodaxGuidance: true,
        availableToolNames: ['spawn_agent'],
      },
      undefined,
      false,
      'stable',
    );
    expect(withActor).toContain('Preserve any exact machine-readable closing contract requested by the original task.');
    expect(withActor).toContain('Language continuity also applies to Actor-event resume summaries');
    expect(withActor).not.toContain('When running shell commands');

    const withoutActor = createRolePrompt(
      'worker',
      userQuestion,
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        originalTask: userQuestion,
        omitKodaxGuidance: true,
        availableToolNames: ['lookup_active_tab'],
      },
      undefined,
      false,
      'stable',
    );
    expect(withoutActor).toContain('Preserve any exact machine-readable closing contract requested by the original task.');
    expect(withoutActor).not.toContain('Language continuity also applies to Actor-event resume summaries');
    expect(withoutActor).not.toContain('When running shell commands');
  });

  it('emits the already-expanded no-repeat rule in workerSkillSection only when skillInvocation is present', () => {
    const decision = buildFallbackRoutingDecision('/a2ui render sales dashboard');
    const noRepeatSentence = 'This Skill is already expanded below; follow it without calling `skill` for it again (re-loading duplicates instructions).';
    const withSkill = createRolePrompt(
      'worker',
      '/a2ui render sales dashboard',
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        ...buildContext(),
        originalTask: '/a2ui render sales dashboard',
        skillInvocation: {
          name: 'a2ui',
          path: '/skills/a2ui/SKILL.md',
          arguments: 'render sales dashboard',
          expandedContent: '# A2UI\nEmit declarative UI.',
        },
      },
      undefined,
      false,
      'context',
    );
    expect(withSkill).toContain('Active skill invocation:');
    expect(withSkill).toContain(noRepeatSentence);

    const withoutSkill = createRolePrompt(
      'worker',
      'Answer a plain question.',
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      buildContext(),
      undefined,
      false,
      'context',
    );
    expect(withoutSkill).not.toContain('Active skill invocation:');
    expect(withoutSkill).not.toContain(noRepeatSentence);
  });

  it('omits REVIEW BREADTH under kodaxGuidance omit when only generic tools are present, while keeping it for keep mode or explicit repo tools', () => {
    const decision = {
      ...buildFallbackRoutingDecision('Please review the security architecture of this desktop workflow'),
      primaryTask: 'review' as const,
      complexity: 'systemic' as const,
    };
    const renderContext = (availableToolNames: readonly string[], omitGuidance: boolean) => createRolePrompt(
      'worker',
      'Please review the security architecture of this desktop workflow',
      decision,
      undefined,
      undefined,
      'kodax/role/worker',
      undefined,
      {
        ...buildContext({ provider: 'p', model: 'm' }),
        availableToolNames,
        omitKodaxGuidance: omitGuidance,
      },
      undefined,
      false,
      'context',
    );

    const omitGeneric = renderContext(['bash', 'read', 'grep', 'glob', 'skill'], true);
    expect(omitGeneric).not.toContain('REVIEW BREADTH:');
    expect(omitGeneric).not.toContain('dirty-worktree');

    const omitRepo = renderContext(['read', 'changed_diff'], true);
    expect(omitRepo).toContain('REVIEW BREADTH:');

    const keepGeneric = renderContext(['bash', 'read', 'grep', 'glob'], false);
    expect(keepGeneric).toContain('REVIEW BREADTH:');
  });
});
