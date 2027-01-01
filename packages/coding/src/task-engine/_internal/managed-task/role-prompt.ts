import { staticText } from '../../../prompts/static-text.js';
/**
 * Role-prompt builder — restored from v0.7.22 task-engine (`createRolePrompt`,
 * FEATURE_079 Slice 8) and adapted for v0.7.26's Runner-driven per-role emit
 * tools.
 *
 * v0.7.22 had a single `emit_managed_protocol` tool; the Runner-driven path
 * uses four role-specific emit tools (`emit_scout_verdict`, `emit_contract`,
 * `emit_handoff`, `emit_verdict`). The only adaptation in this file is
 * `ROLE_EMIT_TOOL_NAMES` — every other prompt section is preserved verbatim
 * from v0.7.22 into the current Worker prompt surface (parallel child-agent
 * rules, evidence strategies, review-task framing, and shared closing rules).
 *
 * Restoring this file during the v0.7.26 parity audit closes the biggest
 * regression found: the Runner-driven `SCOUT_INSTRUCTIONS` / etc constants
 * in `runner-driven.ts` were 10-15 lines of static text; the v0.7.22 prompt
 * was ~480 lines of context-aware guidance. Without this file the LLM did
 * did not receive collaboration guidance for complex tasks (user report),
 * did not receive the decision summary / contract / metadata / verification
 * / tool-policy context, and was not given evidence-strategy guidance per
 * role.
 */

import type {
  KodaXJsonValue,
  KodaXTaskRole,
  KodaXTaskRoutingDecision,
  KodaXTaskToolPolicy,
  KodaXTaskVerificationContract,
} from '../../../types.js';
import { formatShellDefaultHint } from '../../../shell-execution/resolver.js';
import {
  AGENT_CONTROL_TOOLS,
  FS_READ_TOOL_NAMES,
  FS_WRITE_TOOL_NAMES,
  hasAnyToolName,
  REPO_GUIDED_TOOLS,
  SHELL_TOOL_NAMES,
} from '../../../prompts/tool-capabilities.js';
// FEATURE_193 (v0.7.43): MANAGED_TASK_CONTRACT_BLOCK, MANAGED_TASK_VERDICT_BLOCK,
// and isRepoIntelligenceWorkingToolName removed — only used by deleted V1 cases.
import {
  buildWorkerActorCapacityContract,
  buildWorkerReviewFanoutContract,
  buildWorkerRoutingContext,
  buildWorkerStableInstructions,
  EXPLICIT_WORKFLOW_POLICY,
  ULTRA_AGENT_POLICY,
} from '../../../agents/worker-role-prompt.js';
import {
  formatFullSkillSection,
  formatSkillInvocationSummary,
  formatTaskMetadata,
  formatToolPolicy,
  formatVerificationContract,
} from './formatting.js';
import {
  // FEATURE_193 (v0.7.43): inferScoutMutationIntent and isReviewEvidenceTask
  // no longer imported — only used by deleted V1 scout/planner/generator cases.
  type ManagedRolePromptContext,
} from './role-prompt-types.js';

// FEATURE_193 (v0.7.43): ROLE_EMIT_TOOL_NAMES deleted — scout and planner
// roles retired along with their emit tools (emit_scout_verdict,
// emit_contract). Only emit_verdict remains for the evaluator role, referenced
// directly in parse-helpers.ts. The worker role terminates text-only under
// F184/F190 architecture with no emit tool.

// Without a workspace block the Worker does not know the host shell, so these spell out both platforms.
const WORKER_CLOSING_CONTRACT =
  'Preserve any exact machine-readable closing contract requested by the original task.';
const WORKER_ACTOR_RESUME_LANGUAGE_RULE =
  'Language continuity also applies to Actor-event resume summaries: match the primary natural language of the original user request.';
const WORKER_CLOSING_RULE = [
    WORKER_CLOSING_CONTRACT,
    WORKER_ACTOR_RESUME_LANGUAGE_RULE,
    'When running shell commands, or giving command examples for this machine, match the current host OS and shell, because Unix-only tools such as head fail on Windows.',
    // Unscoped, this rule pulled answers about Linux servers and containers toward the Windows host.
    'When the user asks about another system, such as a Linux server, a container or a remote host, write commands for that system.',
  ].join('\n');

function buildWorkerWorkspaceDiscipline(input: {
  readonly knownHost: boolean;
  readonly omitGuidance: boolean;
  readonly hasScratchTools: boolean;
  readonly hasWriteTool: boolean;
  readonly hasShellTools: boolean;
}): string | undefined {
  const { knownHost, omitGuidance, hasScratchTools, hasWriteTool, hasShellTools } = input;
  const includeScratch = !omitGuidance && hasScratchTools;
  if (!includeScratch && !hasWriteTool && !hasShellTools) return undefined;
  if (knownHost) {
    const parts = [
      includeScratch ? staticText("managed-worker.workspace-discipline.known-host.scratch") : undefined,
      hasWriteTool && hasShellTools
        ? staticText("managed-worker.workspace-discipline.known-host.write-shell")
        : hasWriteTool
          ? staticText("managed-worker.workspace-discipline.known-host.write")
          : hasShellTools
            ? staticText("managed-worker.workspace-discipline.known-host.shell-empty-dir")
            : undefined,
      hasShellTools ? staticText("managed-worker.workspace-discipline.known-host.shell-lookup") : undefined,
    ].filter((part): part is string => part !== undefined);
    return `Workspace discipline:\n${parts.join(' ')}`;
  }
  const disciplineBullets = [
    includeScratch ? staticText("managed-worker.workspace-discipline.scratch") : undefined,
    hasWriteTool ? staticText("managed-worker.workspace-discipline.write") : undefined,
    hasShellTools ? staticText("managed-worker.workspace-discipline.empty-dir") : undefined,
  ].filter((line): line is string => line !== undefined);
  const sections = [
    disciplineBullets.length > 0 ? ['Workspace discipline:', ...disciplineBullets].join('\n') : undefined,
    hasShellTools ? staticText("managed-worker.workspace-discipline.cross-platform-shell") : undefined,
  ].filter((section): section is string => section !== undefined);
  return sections.length > 0 ? sections.join('\n\n') : undefined;
}

/**
 * Build the system prompt for a single managed-task role.
 *
 * Adapted from v0.7.22 `createRolePrompt`. The `workerId` parameter is kept
 * on the signature for upstream call-site stability even though the body
 * does not read it.
 *
 * `task-context` renders the per-task part of the run context only. It follows
 * retained envelopes, so Session scratch, Actor capacity and Team state stay
 * with the changed-only runtime refresh instead of repeating every Run.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export type ManagedRolePromptRenderMode = 'combined' | 'stable' | 'context' | 'task-context';

export function createRolePrompt(
  role: KodaXTaskRole,
  prompt: string,
  decision: KodaXTaskRoutingDecision,
  verification: KodaXTaskVerificationContract | undefined,
  toolPolicy: KodaXTaskToolPolicy | undefined,
  agent: string,
  metadata: Record<string, KodaXJsonValue> | undefined,
  rolePromptContext: ManagedRolePromptContext | undefined,
  workerId?: string,
  isTerminalAuthority = false,
  renderMode: ManagedRolePromptRenderMode = 'combined',
): string {
  void workerId;
  // FEATURE_193 (v0.7.43): isTerminalAuthority was used by the deleted
  // generator case. Kept on signature for call-site stability.
  void isTerminalAuthority;
  const originalTask = rolePromptContext?.originalTask || prompt;
  // Issue 119: For post-Scout roles (generator/planner/evaluator), `decision.mutationSurface`
  // is a stale pre-Scout regex heuristic. Show it only to Scout — downstream workers get
  // scope cues from Scout's own scope/reviewFilesOrAreas via the handoff.
  // decisionSummary carries the SEMANTIC routing fields the Worker still
  // benefits from (an eval showed Risk/assurance-intent help floor models
  // orient a review task). The `Harness:` (constant 'H0_DIRECT') + `Topology
  // ceiling:` (V1 vestige) lines were dropped — they were the ADR-033
  // classification-table residue and an eval confirmed removing them is
  // behaviour-neutral (the harness tier collapsed; see ADR-043 Phase 2).
  // An application persona replaces KodaX's identity wording and default working style.
  const omitGuidance = rolePromptContext?.omitKodaxGuidance === true;
  const neutralIdentity = omitGuidance || rolePromptContext?.neutralIdentity === true;
  const decisionSummary = omitGuidance ? undefined : buildWorkerRoutingContext(decision, neutralIdentity);


  // v0.7.26 NEW-1 — inject the workspace environment at prompt head.
  // Without this block, managed workers guess paths (e.g.
  // `cd /d/user/kodax/workspace` when the real cwd is
  // `C:\Works\GitWorks\...`).
  const availableToolNames = rolePromptContext?.availableToolNames;
  const hasShellTools = hasAnyToolName(availableToolNames, SHELL_TOOL_NAMES);
  const hasWriteTool = hasAnyToolName(availableToolNames, ['write']);
  const hasFileTools = hasAnyToolName(availableToolNames, FS_READ_TOOL_NAMES)
    || hasAnyToolName(availableToolNames, FS_WRITE_TOOL_NAMES);
  const hasWorkspaceTools = hasShellTools || hasFileTools;
  const hasScratchTools = hasShellTools || hasAnyToolName(availableToolNames, FS_WRITE_TOOL_NAMES);
  const hasActorTools = hasAnyToolName(availableToolNames, AGENT_CONTROL_TOOLS);

  const workspace = rolePromptContext?.workspace;
  const workspaceLines = workspace
    ? [
      hasWorkspaceTools ? `Working Directory: ${workspace.executionCwd}` : undefined,
      hasWorkspaceTools && workspace.gitRoot && workspace.gitRoot !== workspace.executionCwd
        ? `Git Root: ${workspace.gitRoot}`
        : undefined,
      hasWorkspaceTools
        ? `Platform: ${
          workspace.platform === 'win32'
            ? 'Windows'
            : workspace.platform === 'darwin'
              ? 'macOS'
              : workspace.platform
        }${workspace.osRelease ? ` (${workspace.osRelease})` : ''}`
        : undefined,
      // Runtime fact — without it the Worker and its children have no
      // provider / model context, causing the LLM to fall back on pretraining
      // identity (e.g. GLM-5.1 self-reporting as Claude). Preflight
      // (2026-04, ark-coding/glm-5.1) confirmed two lines here flip the
      // answer from "I'm Claude" to "I'm GLM-5.1".
      workspace.provider ? `Provider: ${workspace.provider}` : undefined,
      workspace.model ? `Model: ${workspace.model}` : undefined,
      hasShellTools ? formatShellDefaultHint(workspace.platform, workspace.shellKind) : undefined,
      hasWorkspaceTools
        ? 'All relative paths you emit in tool calls (read/write/edit/bash) resolve against the Working Directory above. Do NOT `cd` into invented paths or assume a different cwd.'
        : undefined,
    ].filter((line): line is string => Boolean(line))
    : [];
  const workspaceSection = workspaceLines.length > 0
    ? ['## Environment', ...workspaceLines].join('\n')
    : undefined;
  const workspaceRunContextSection = workspace?.scratchDir && hasScratchTools
    ? [
      '## Session Environment',
      `Session Scratch Directory: ${workspace.scratchDir}`,
    ].join('\n')
    : undefined;

  // v0.7.35.1 FEATURE_144 — capability-context sections (MCP, project
  // rules, git, snapshot, skills, tool construction). Pre-computed parent-side so each per-role
  // invocation reuses the same MCP / AGENTS.md / git / project-snapshot
  // / tool-construction / skills truth. See
  // `ManagedRolePromptContext.capabilityContextBlock` JSDoc for the
  // exact 6 sections this string covers and why the other 7 are
  // intentionally NOT included here.
  const capabilityContextSection = rolePromptContext?.capabilityContextBlock?.trim()
    ? rolePromptContext.capabilityContextBlock
    : undefined;
  // Rules sit with the task contract so the hard cap never sheds them; references sit with the evidence.
  const applicationRulesSection = rolePromptContext?.applicationRules?.trim() || undefined;
  const applicationReferencesSection = rolePromptContext?.applicationReferences?.trim() || undefined;
  const stableCapabilityContextSection =
    rolePromptContext?.stableCapabilityContextBlock?.trim()
      ? rolePromptContext.stableCapabilityContextBlock
      : undefined;

  // Harness LLM-judgment refactor (H3): the Worker no longer receives the
  // router-injected `plan.promptOverlay` (EXECUTION_MODE / HARNESS_PROFILE
  // overlays + [Task Routing] classification dump). Those are replaced by the
  // static EXECUTION GUIDANCE block in `buildWorkerInstructions`, which the
  // Worker self-applies. 5-alias panel confirmed behavioural parity + a
  // shorter prompt. See docs/harness-llm-judgment-design.md §2.1/§2.3.

  // FEATURE_125 v0.7.41 — "Other active KodaX sessions" block. Rendered
  // by the runner-driven adapter once per LLM round (sibling state can
  // change between rounds, so this is NOT in the stable prefix).
  // Empty/omitted means no live siblings; section is dropped from the
  // composition via the trailing `.filter(Boolean)`.
  const teamModeSection = rolePromptContext?.teamModeSection?.trim()
    ? rolePromptContext.teamModeSection
    : undefined;

  // v0.7.26 fix — without the scratch-file discipline (tmp-directory rule,
  // mkdir warning, cross-platform notes), workers wrote scratch files to the
  // project root / system tmp instead of `.agent/tmp/`. This shared block is
  // prepended to every role's prompt.
  // The workspace block states the host shell, so the dense rules drop the per-platform command table.
  const sharedWorkerDiscipline = buildWorkerWorkspaceDiscipline({
    knownHost: Boolean(workspace),
    omitGuidance,
    hasScratchTools,
    hasWriteTool,
    hasShellTools,
  });
  const sharedClosingRule = hasShellTools
    ? (workspace ? staticText("managed-worker.closing.known-host") : WORKER_CLOSING_RULE)
    : (!workspace && hasActorTools
      ? [WORKER_CLOSING_CONTRACT, WORKER_ACTOR_RESUME_LANGUAGE_RULE].join('\n')
      : WORKER_CLOSING_CONTRACT);
  const originalTaskSection = `Original user request:\n${originalTask}`;
  const roundInstructionSection = prompt !== originalTask
    ? `Current round instructions:\n${prompt}`
    : undefined;

  // Explicit evidence belongs to the verification block below. The former
  // preview task contract only repeated that same array; it supplied no
  // independent summary, success criteria, or constraints.
  const metadataSection = formatTaskMetadata(metadata);
  const verificationSection = formatVerificationContract(verification);
  const toolPolicySection = formatToolPolicy(toolPolicy);
  const agentSection = neutralIdentity ? undefined : `Assigned native agent identity: ${agent}`;
  const skillInvocation = rolePromptContext?.skillInvocation;
  // The skill map and same-role summaries came from the retired Scout chain and
  // are never populated now; their sections and the Scout/Evaluator wording went with them.
  const generatorSkillSection = skillInvocation
    ? [
      formatSkillInvocationSummary(skillInvocation, rolePromptContext?.skillExecutionArtifactPath),
      'You own execution. Treat the expanded skill below as the authoritative execution reference.',
      formatFullSkillSection(skillInvocation),
    ].join('\n\n')
    : undefined;
  // FEATURE_193 (v0.7.43): reviewLikeTask, reviewPresentationRule,
  // repoWorkingToolsEnabled, diffPagingToolsEnabled deleted — only used by
  // V1 scout/planner/generator cases.
  const parallelBatchGuidance = omitGuidance ? undefined : [
    'When multiple read-only tool calls are independent, emit them in the same response so parallel mode can run them together.',
    'Only serialize tool calls when a later call depends on an earlier result.',
    'Keep parallel batches focused: prefer a few narrow grep/read/diff calls over many tiny sequential probes.',
  ].join('\n');
  // FEATURE_193 (v0.7.43): scoutReviewEvidenceGuidance, plannerReviewEvidenceGuidance,
  // generatorReviewEvidenceGuidance, h1GeneratorExecutionGuidance, h1MutationIntent,
  // h1MutationGuardance deleted — all V1 scout/planner/generator-only helpers.
  // Also: inferScoutMutationIntent and isReviewEvidenceTask imports are no longer needed
  // (see role-prompt-types.ts — those exports remain for external consumers if any).
  // FEATURE_193 (v0.7.43): case 'scout', case 'planner', case 'generator'
  // deleted — V1 chain roles retired. Only case 'worker', case 'evaluator'
  // (via default pass-through), and case 'direct' remain.
  switch (role) {
    case 'worker': {
      // FEATURE_114 v0.7.36 — AMA Harness V2 single-loop primary agent.
      // Combines the canonical Worker fragments (decisional + plan-first +
      // mutation + dispatch + handoff fragments) with the same
      // workspace / capability / overlay / decisionSummary / contract /
      // metadata / verification / tool-policy context layers the legacy
      // Worker prompt uses, so the V2 path doesn't lose any FEATURE_144
      // (capability-context) or
      // FEATURE_086 (repo-intelligence) parity gains. Skill section
      // mirrors Generator (skillMap + full skill expansion) — Worker
      // both plans and executes, so it needs the planner-style map AND
      // the generator-style execution surface.
      const workerSkillSection = generatorSkillSection;
      const actorCapacityContract = buildWorkerActorCapacityContract(
        rolePromptContext?.actorCapacity,
        rolePromptContext?.availableToolNames,
      );
      const reviewFanoutContract = omitGuidance
        && !hasAnyToolName(rolePromptContext?.availableToolNames, REPO_GUIDED_TOOLS)
        ? undefined
        : buildWorkerReviewFanoutContract(
            decision,
            rolePromptContext?.availableToolNames,
          );
      const workerInstructions = buildWorkerStableInstructions(rolePromptContext?.availableToolNames, omitGuidance);
      // Follows spawn_agent like the PARALLEL WORK block, so an application persona keeps it too.
      const collaborationPolicy = rolePromptContext?.availableToolNames === undefined
        || rolePromptContext.availableToolNames.includes('spawn_agent') ? ULTRA_AGENT_POLICY : undefined;
      const workflowPolicy = rolePromptContext?.availableToolNames === undefined
        || rolePromptContext.availableToolNames.includes('run_workflow') ? EXPLICIT_WORKFLOW_POLICY : undefined;
      if (renderMode === 'stable') {
        return [
          workspaceSection,
          agentSection,
          stableCapabilityContextSection,
          parallelBatchGuidance,
          collaborationPolicy,
          workflowPolicy,
          workerInstructions,
          sharedWorkerDiscipline,
          sharedClosingRule,
        ].filter((section): section is string => Boolean(section)).join('\n\n');
      }
      if (renderMode === 'context' || renderMode === 'task-context') {
        const runtimeState = renderMode === 'context';
        // Keep contract-critical fragments first. The aggregate hard cap may
        // shed bulky repository/capability evidence, but never before the
        // current task, verification, tool policy, and selected Skill.
        return [
          runtimeState ? workspaceRunContextSection : undefined,
          runtimeState ? actorCapacityContract : undefined,
          reviewFanoutContract,
          decisionSummary,
          verificationSection,
          toolPolicySection,
          workerSkillSection,
          applicationRulesSection,
          roundInstructionSection,
          metadataSection,
          runtimeState ? teamModeSection : undefined,
          applicationReferencesSection,
          capabilityContextSection,
        ].filter((section): section is string => Boolean(section)).join('\n\n');
      }
      return [
        actorCapacityContract,
        reviewFanoutContract,
        // Worker is its own role announcement, but we still emit the
        // canonical decisionSummary + originalTask / agent / contract
        // sections so the LLM sees the same machine-readable context
        // the legacy roles get.
        workspaceSection,
        workspaceRunContextSection,
        applicationReferencesSection,
        capabilityContextSection,
        teamModeSection,
        decisionSummary,
        originalTaskSection,
        applicationRulesSection,
        roundInstructionSection,
        agentSection,
        metadataSection,
        verificationSection,
        toolPolicySection,
        parallelBatchGuidance,
        workerSkillSection,
        collaborationPolicy,
        workflowPolicy,
        // The standalone Worker fragment (plan-first contract + scope
        // commitment + mutation discipline + dispatch RULE A/B/C +
        // handoff rules) lives here between context blocks and the shared
        // closing rules.
        workerInstructions,
        sharedWorkerDiscipline,
        sharedClosingRule,
      ].filter((section): section is string => Boolean(section)).join('\n\n');
    }
    case 'direct':
    default:
      return prompt;
  }
}
