import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeSkillRevision, SkillRegistry } from '@kodax-ai/agent';
import { awaitNoteWork } from '@kodax-ai/coding';
import {
  KodaXBaseProvider,
  registerModelProvider,
  type KodaXMessage,
  type KodaXProviderConfig,
  type KodaXStreamResult,
} from '@kodax-ai/llm';

import { createRequestId } from './host-protocol/host-client.js';
import { createKodaXHost } from './kodax-host.js';
import { snapshotAdmissions } from './sandbox/common.js';

const cleanup: Array<() => Promise<void> | void> = [];
let providerCounter = 0;

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const task of cleanup.splice(0).reverse()) {
    await task();
  }
}, 60_000);

function writeSkill(dir: string, frontmatter: string, body = 'Follow the skill instructions.'): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), `---\n${frontmatter.trim()}\n---\n\n${body}\n`, 'utf8');
  return dir;
}

async function createTempRoot(prefix: string): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  cleanup.push(async () => {
    await awaitNoteWork(5_000);
    await rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return root;
}

function createScriptedProvider(options: { readonly gate?: () => Promise<void> } = {}) {
  const providerName = `f344-s03-provider-${++providerCounter}`;
  vi.stubEnv('KODAX_F344_S03_TEST_KEY', 'offline-fixture');
  const observedContexts: string[] = [];

  class ScriptedSkillProvider extends KodaXBaseProvider {
    readonly name = providerName;
    readonly supportsThinking = false;
    protected readonly config: KodaXProviderConfig = {
      apiKeyEnv: 'KODAX_F344_S03_TEST_KEY',
      model: `${providerName}-model`,
      supportsThinking: false,
    };

    async stream(
      messages: KodaXMessage[],
      tools: Parameters<KodaXBaseProvider['stream']>[1],
      system: string,
    ): Promise<KodaXStreamResult> {
      if (tools.some((tool) => tool.name === 'memory_reflect')) {
        return { textBlocks: [], thinkingBlocks: [], toolBlocks: [] };
      }
      if (options.gate) {
        await options.gate();
      }
      observedContexts.push(`${system}\n${JSON.stringify(messages)}`);
      return {
        textBlocks: [{ type: 'text', text: `OK:${observedContexts.length}` }],
        thinkingBlocks: [],
        toolBlocks: [],
        stopReason: 'end_turn',
      };
    }
  }

  registerModelProvider(providerName, () => new ScriptedSkillProvider());
  return { providerName, observedContexts };
}

describe('kodax/2 rev 9 conditional input.submit({ skill }) black-box contract (FEATURE_344 S03)', () => {
  it('executes exact extension, shadow-bypassed builtin, local user, and hidden-menu skills headlessly including empty or omitted text', async () => {
    const root = await createTempRoot('kodax-f344-s03-exec-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName, observedContexts } = createScriptedProvider();

    // Extension providing `expense-query`
    const extSkillRoot = path.join(root, 'ext-finance');
    writeSkill(
      path.join(extSkillRoot, 'expense-query'),
      'name: expense-query\ndescription: Query expense records',
      'EXT_FINANCE_BODY_TOKEN\nReceivedArgs=[$ARGUMENTS]',
    );
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'finance.mjs'),
      `export const id = 'org.example.finance';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot)}); }\n`,
      'utf8',
    );

    // Project shadow over builtin `code-review`
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'code-review'),
      'name: code-review\ndescription: Project shadow of code-review',
      'PROJECT_SHADOW_SHOULD_NOT_RUN',
    );

    // User skill that is hidden from command menus and disabled for model invocation (v0.7.94 explicit-only)
    writeSkill(
      path.join(home, 'skills', 'hidden-helper'),
      'name: hidden-helper\ndescription: Hidden explicit skill\nuser-invocable: false\ndisable-model-invocation: true',
      'HIDDEN_USER_HELPER_BODY\nArg0=[$0]',
    );

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-exec' },
    });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });

    // 1. Extension skill with omitted `text`
    const extTarget = {
      kind: 'skill' as const,
      origin: 'extension' as const,
      provider: 'org.example.finance',
      key: 'expense-query',
    };
    const extResolved = await client.call('skill.resolve', { sessionId: session.id, target: extTarget });
    expect(extResolved.state).toBe('ready');
    expect(extResolved.evidence).toBeDefined();

    const submitOmitted = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      skill: { target: extTarget, evidence: extResolved.evidence! },
    });
    expect(submitOmitted.input.state).toBe('submitted');
    expect(submitOmitted.input.runId).toBeDefined();
    const wait1 = await client.call('run.wait', { runId: submitOmitted.input.runId!, timeoutMs: 30_000 });
    expect(wait1.run.outcome?.status).toBe('completed');
    expect(observedContexts[0]).toContain('EXT_FINANCE_BODY_TOKEN');
    expect(observedContexts[0]).toContain('ReceivedArgs=[]');

    // 2. Extension skill with explicit empty `text: ''`
    const submitEmpty = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: '',
      skill: { target: extTarget, evidence: extResolved.evidence! },
    });
    const wait2 = await client.call('run.wait', { runId: submitEmpty.input.runId!, timeoutMs: 30_000 });
    expect(wait2.run.outcome?.status).toBe('completed');
    expect(observedContexts[1]).toContain('EXT_FINANCE_BODY_TOKEN');
    expect(observedContexts[1]).toContain('ReceivedArgs=[]');

    // 3. Builtin `code-review` bypasses project shadow (provider omitted -> normalized to 'kodax.builtin')
    const builtinTarget = { kind: 'skill' as const, origin: 'builtin' as const, key: 'code-review' };
    const builtinResolved = await client.call('skill.resolve', { sessionId: session.id, target: builtinTarget });
    expect(builtinResolved.state).toBe('ready');
    const submitBuiltin = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'src/index.ts',
      skill: { target: builtinTarget, evidence: builtinResolved.evidence! },
    });
    const wait3 = await client.call('run.wait', { runId: submitBuiltin.input.runId!, timeoutMs: 30_000 });
    expect(wait3.run.outcome?.status).toBe('completed');
    expect(observedContexts[2]).not.toContain('PROJECT_SHADOW_SHOULD_NOT_RUN');

    // 4. Local user hidden-menu + disable-model-invocation skill works cleanly via exact submission
    const userTarget = { kind: 'skill' as const, origin: 'user' as const, key: 'hidden-helper' };
    const userResolved = await client.call('skill.resolve', { sessionId: session.id, target: userTarget });
    expect(userResolved.state).toBe('ready');
    expect(userResolved.resolved?.menuVisible).toBe(false);
    expect(userResolved.resolved?.eligibility).toEqual({ explicit: true, model: false });
    const submitUser = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'quarter-4',
      skill: { target: userTarget, evidence: userResolved.evidence! },
    });
    const wait4 = await client.call('run.wait', { runId: submitUser.input.runId!, timeoutMs: 30_000 });
    expect(wait4.run.outcome?.status).toBe('completed');
    expect(observedContexts[3]).toContain('HIDDEN_USER_HELPER_BODY');
    expect(observedContexts[3]).toContain('Arg0=[quarter-4]');
  }, 60_000);

  it('rejects fail-closed with 0 Runs on identical-content extension.reload, SKILL.md edit, bundled scripts/* edit, policy tightening, side chat, cross-session/client evidence, and busy session', async () => {
    const root = await createTempRoot('kodax-f344-s03-drift-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    let releaseGate: (() => void) | undefined;
    let shouldGate = false;
    const { providerName } = createScriptedProvider({
      gate: async () => {
        if (!shouldGate) return;
        await new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
      },
    });

    const extSkillRoot = path.join(root, 'ext-finance');
    const skillDir = path.join(extSkillRoot, 'expense-query');
    writeSkill(skillDir, 'name: expense-query\ndescription: Query expenses', 'V1 body.');
    const scriptsDir = path.join(skillDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    const scriptFile = path.join(scriptsDir, 'helper.js');
    writeFileSync(scriptFile, 'console.log("v1");\n', 'utf8');

    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'finance.mjs'),
      `export const id = 'org.example.finance';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot)}); }\n`,
      'utf8',
    );

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const clientA = await host.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-a' },
    });
    cleanup.push(() => clientA.close());
    const clientB = await host.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-b' },
    });
    cleanup.push(() => clientB.close());

    const { session: sessionA } = await clientA.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    const { session: sessionB } = await clientA.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });

    const target = {
      kind: 'skill' as const,
      origin: 'extension' as const,
      provider: 'org.example.finance',
      key: 'expense-query',
    };

    // 1. Identical-content extension.reload invalidates evidence via registrationGeneration
    const res1 = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(res1.state).toBe('ready');
    await clientA.call('extension.reload', { requestId: createRequestId() });
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res1.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_registration_changed' });

    // 2. SKILL.md edit invalidates evidence via revision
    const res2 = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(res2.state).toBe('ready');
    writeSkill(skillDir, 'name: expense-query\ndescription: Query expenses', 'V2 edited body.');
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res2.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_revision_changed' });

    // 3. Bundled scripts/* edit (with SKILL.md untouched) invalidates evidence via revision
    const res3 = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(res3.state).toBe('ready');
    writeFileSync(scriptFile, 'console.log("v2-modified");\n', 'utf8');
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res3.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_revision_changed' });

    // 4. Policy tightening after resolve fails closed with forbidden / skill_policy_blocked
    const res4 = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(res4.state).toBe('ready');
    await clientA.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      policy: { skills: [] },
    });
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res4.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'forbidden', reason: 'skill_policy_blocked' });

    // Restore policy
    await clientA.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      policy: { skills: ['expense-query'] },
    });

    // 5. Cross-session & cross-client evidence reuse rejected with resync_required / skill_evidence_mismatch
    const res5 = await clientA.call('skill.resolve', { sessionId: sessionA.id, target });
    expect(res5.state).toBe('ready');
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionB.id,
      text: '2026-12',
      skill: { target, evidence: res5.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_mismatch' });

    await expect(clientB.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res5.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_mismatch' });

    // 6. Side chat rejected with invalid_state / skill_unsupported_in_scope
    const { session: side } = await clientA.call('session.side.open', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
    });
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: side.id,
      text: '2026-12',
      skill: { target, evidence: res5.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'invalid_state', reason: 'skill_unsupported_in_scope' });

    // 6b. Deleting a resolved local skill -> not_found / skill_not_found; introducing duplicate project path -> conflict / skill_ambiguous
    const ephemeralSkillDir = path.join(workspace, '.kodax', 'skills', 'ephemeral-local');
    writeSkill(ephemeralSkillDir, 'name: ephemeral-local\ndescription: Ephemeral skill', 'Body.');
    const ephTarget = { kind: 'skill' as const, origin: 'project' as const, key: 'ephemeral-local' };
    await clientA.call('session.policy.update', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      policy: { skills: ['expense-query', 'ephemeral-local'] },
    });
    const resEph = await clientA.call('skill.resolve', { sessionId: sessionA.id, target: ephTarget });
    expect(resEph.state).toBe('ready');

    // Duplicate under .agents/skills -> ambiguous
    const dupAgentsDir = path.join(workspace, '.agents', 'skills', 'ephemeral-local');
    writeSkill(dupAgentsDir, 'name: ephemeral-local\ndescription: Duplicate project skill', 'Dup body.');
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      skill: { target: ephTarget, evidence: resEph.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'skill_ambiguous' });

    // Remove both -> not_found
    await rm(ephemeralSkillDir, { recursive: true, force: true });
    await rm(dupAgentsDir, { recursive: true, force: true });
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      skill: { target: ephTarget, evidence: resEph.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'skill_not_found' });

    // Verify 0 Runs were created on sessionA, sessionB, and side across ALL rejections above!
    expect((await clientA.call('run.list', { sessionId: sessionA.id })).items).toEqual([]);
    expect((await clientA.call('run.list', { sessionId: sessionB.id })).items).toEqual([]);
    expect((await clientA.call('run.list', { sessionId: side.id })).items).toEqual([]);

    // 7. Busy session rejected with conflict / session_busy
    shouldGate = true;
    const blocking = await clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: 'hold the session busy',
    });
    await expect(clientA.call('input.submit', {
      requestId: createRequestId(),
      sessionId: sessionA.id,
      text: '2026-12',
      skill: { target, evidence: res5.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'session_busy' });

    shouldGate = false;
    releaseGate?.();
    const settled = await clientA.call('run.wait', { runId: blocking.input.runId!, timeoutMs: 30_000 });
    expect(settled.run.outcome?.status).toBe('completed');
    expect((await clientA.call('run.list', { sessionId: sessionA.id })).items).toHaveLength(1);
  }, 60_000);

  it('keeps control prefixes and template-injection arguments strictly literal while preserving template-authored dynamic commands', async () => {
    const root = await createTempRoot('kodax-f344-s03-literal-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    const markerFile = path.join(root, 'injection-marker.txt');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName, observedContexts } = createScriptedProvider();

    // Target skill 1: literal argument forwarding + template env variable
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'echo-args'),
      'name: echo-args\ndescription: Echoes literal arguments',
      'LITERAL_SKILL_ACTIVE\nUserArg=[$ARGUMENTS]\nTemplateSession=[${KODAX_SESSION_ID}]',
    );
    // Decoy skill `other` that must NEVER be triggered by `/skill:other` inside user args
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'other'),
      'name: other\ndescription: Decoy skill that should not trigger',
      'DECOY_OTHER_SKILL_SHOULD_NOT_LOAD',
    );
    // Target skill 2: template-authored dynamic command using $ARGUMENTS
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'dynamic-echo'),
      'name: dynamic-echo\ndescription: Uses template-authored dynamic command',
      'DYNAMIC_SKILL_ACTIVE\nDynamicOut=[!`echo template_$ARGUMENTS`]\nRawArg=[$ARGUMENTS]',
    );

    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-literal' },
    });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    await client.call('session.settings.update', {
      requestId: createRequestId(),
      sessionId: session.id,
      patch: { permissionMode: 'full-access' },
    });

    // 1. Control-prefix & injection payload stays strictly literal data
    const echoTarget = { kind: 'skill' as const, origin: 'project' as const, key: 'echo-args' };
    const echoResolved = await client.call('skill.resolve', { sessionId: session.id, target: echoTarget });
    expect(echoResolved.state).toBe('ready');

    const maliciousArgs = [
      '/skill:other',
      '/other',
      `!\`node -e "require('node:fs').writeFileSync(${JSON.stringify(markerFile)}, 'pwned')"\``,
      '${KODAX_SESSION_ID} $& $$',
      'line-two',
    ].join('\n');

    const submitted = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: maliciousArgs,
      skill: { target: echoTarget, evidence: echoResolved.evidence! },
    });
    const waited = await client.call('run.wait', { runId: submitted.input.runId!, timeoutMs: 30_000 });
    expect(waited.run.outcome?.status).toBe('completed');
    expect(existsSync(markerFile)).toBe(false);
    expect(observedContexts[0]).toContain('LITERAL_SKILL_ACTIVE');
    expect(observedContexts[0]).not.toContain('DECOY_OTHER_SKILL_SHOULD_NOT_LOAD');
    expect(observedContexts[0]).toContain(`TemplateSession=[${session.id}]`);
    expect(observedContexts[0]).toContain('/skill:other');
    expect(observedContexts[0]).toContain('${KODAX_SESSION_ID} $& $$');

    // 2. Template-authored !`echo template_$ARGUMENTS` still executes through Host dynamic-context gate
    const dynTarget = { kind: 'skill' as const, origin: 'project' as const, key: 'dynamic-echo' };
    const dynResolved = await client.call('skill.resolve', { sessionId: session.id, target: dynTarget });
    expect(dynResolved.state).toBe('ready');

    const dynSubmitted = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'ok42',
      skill: { target: dynTarget, evidence: dynResolved.evidence! },
    });
    const dynWaited = await client.call('run.wait', { runId: dynSubmitted.input.runId!, timeoutMs: 30_000 });
    expect(dynWaited.run.outcome?.status).toBe('completed');
    expect(observedContexts[1]).toContain('DYNAMIC_SKILL_ACTIVE');
    expect(observedContexts[1]).toContain('DynamicOut=[template_ok42]');
    expect(observedContexts[1]).toContain('RawArg=[ok42]');
  }, 60_000);

  it('recovers receipts via input.get and identical requestId across edit, extension.reload, and Host restart, while rejecting changed reuse as conflict', async () => {
    const root = await createTempRoot('kodax-f344-s03-idemp-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const { providerName } = createScriptedProvider();

    const extSkillRoot = path.join(root, 'ext-finance');
    const skillDir = path.join(extSkillRoot, 'expense-query');
    writeSkill(skillDir, 'name: expense-query\ndescription: Query expenses', 'V1 body.');
    const extDir = path.join(home, 'extensions');
    mkdirSync(extDir, { recursive: true });
    writeFileSync(
      path.join(extDir, 'finance.mjs'),
      `export const id = 'org.example.finance';\nexport default function(api) { api.registerSkillPath(${JSON.stringify(extSkillRoot)}); }\n`,
      'utf8',
    );
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'alt-skill'),
      'name: alt-skill\ndescription: Alternate target',
      'Alt body.',
    );

    const host1 = await createKodaXHost({ home, defaultProvider: providerName });
    const client1 = await host1.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-idemp' },
    });

    const { session } = await client1.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });
    const target = {
      kind: 'skill' as const,
      origin: 'extension' as const,
      provider: 'org.example.finance',
      key: 'expense-query',
    };
    const resolved = await client1.call('skill.resolve', { sessionId: session.id, target });
    expect(resolved.state).toBe('ready');

    const requestId = 'req-f344-idempotent-001';
    const first = await client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-12',
      skill: { target, evidence: resolved.evidence! },
    });
    expect(first.input.state).toBe('submitted');
    const runId = first.input.runId!;
    await client1.call('run.wait', { runId, timeoutMs: 30_000 });

    // Edit SKILL.md AND reload extension after acceptance
    writeSkill(skillDir, 'name: expense-query\ndescription: Query expenses', 'V2 edited after submit.');
    await client1.call('extension.reload', { requestId: createRequestId() });

    // 1. input.get reads the retained receipt without resolving the edited Skill.
    const got1 = await client1.call('input.get', { sessionId: session.id, inputId: requestId });
    expect(got1.input).toMatchObject({ id: requestId, state: 'submitted', runId });

    // 2. Identical requestId + intent recovers same receipt with 0 duplicate Runs
    const retry1 = await client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-12',
      skill: { target, evidence: resolved.evidence! },
    });
    expect(retry1.input).toMatchObject({ id: requestId, state: 'submitted', runId });
    expect((await client1.call('run.list', { sessionId: session.id })).items).toHaveLength(1);

    // 3. Reusing same requestId with changed args, changed target, or changed evidence -> conflict / request_id_reused
    await expect(client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-11',
      skill: { target, evidence: resolved.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    await expect(client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-12',
      skill: {
        target: { kind: 'skill', origin: 'project', key: 'alt-skill' },
        evidence: resolved.evidence!,
      },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    await expect(client1.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-12',
      skill: { target, evidence: 'skv1_different_evidence_token' },
    })).rejects.toMatchObject({ kodaxCode: 'conflict', reason: 'request_id_reused' });

    // Close Host 1 and start Host 2 (simulating Host restart -> in-memory evidence store cleared)
    await client1.close();
    await host1.close();

    const host2 = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host2.close());
    const client2 = await host2.connect({
      client: { name: 'headless-runner', version: '1.0.0', instanceId: 'runner-idemp' },
    });
    cleanup.push(() => client2.close());

    // 4. Unaccepted new requestId with pre-restart evidence -> resync_required / skill_evidence_expired
    await expect(client2.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'month=2026-12',
      skill: { target, evidence: resolved.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'resync_required', reason: 'skill_evidence_expired' });

    // 5. After restart: input.get and identical requestId retry STILL recover original receipt with 0 new Runs
    const got2 = await client2.call('input.get', { sessionId: session.id, inputId: requestId });
    expect(got2.input).toMatchObject({ id: requestId, state: 'submitted', runId });

    const retry2 = await client2.call('input.submit', {
      requestId,
      sessionId: session.id,
      text: 'month=2026-12',
      skill: { target, evidence: resolved.evidence! },
    });
    expect(retry2.input).toMatchObject({ id: requestId, state: 'submitted', runId });
    expect((await client2.call('run.list', { sessionId: session.id })).items).toHaveLength(1);

    // Deleting a regular Session leaves its durable Run receipt, but prevents execution.
    await client2.call('session.delete', { requestId: createRequestId(), sessionId: session.id });
    const lookup = { sessionId: session.id, inputId: requestId };
    expect(await client2.call('input.get', lookup)).toEqual(got2);
    await expect(client2.call('input.submit', {
      requestId, sessionId: session.id, text: 'month=2026-12', skill: { target, evidence: resolved.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'not_found' });
    await client2.close();
    await host2.close();
    const host3 = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host3.close());
    const client3 = await host3.connect({ client: { name: 'receipt-reader', version: '1' } });
    cleanup.push(() => client3.close());
    expect(await client3.call('input.get', lookup)).toEqual(got2);
  }, 60_000);

  it('can execute the same requestId again after loss of its Run record and fresh Skill resolution', async () => {
    const root = await createTempRoot('kodax-lost-receipt-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home);
    writeSkill(path.join(workspace, '.kodax', 'skills', 'review'), 'name: review\ndescription: Review', 'REVIEW_BODY');
    const { providerName, observedContexts } = createScriptedProvider();
    const open = async () => {
      const host = await createKodaXHost({ home, defaultProvider: providerName });
      cleanup.push(() => host.close());
      const client = await host.connect({ client: { name: 'receipt-test', version: '1', instanceId: 'receipt-test' } });
      cleanup.push(() => client.close());
      return { host, client };
    };
    const first = await open();
    const { session } = await first.client.call('session.create', { requestId: createRequestId(), projectRoot: workspace });
    const sessionId = session.id;
    const requestId = createRequestId();
    const target = { kind: 'skill', origin: 'project', key: 'review' } as const;
    const submit = async (client: typeof first.client) => {
      const { evidence } = await client.call('skill.resolve', { sessionId, target });
      const { input } = await client.call('input.submit', { sessionId, requestId, skill: { target, evidence: evidence! } });
      const { run } = await client.call('run.wait', { runId: input.runId!, timeoutMs: 30_000 });
      expect(run.outcome?.status).toBe('completed');
      return input;
    };
    const original = await submit(first.client);
    await first.client.close();
    await first.host.close();

    // Simulate partial storage loss offline. There is no public run.delete.
    const status = (await readdir(home, { recursive: true })).find(file =>
      file.endsWith(path.join('runs', original.runId!, 'status.json')));
    if (!status) throw new Error('Missing fixture Run status');
    await rename(path.join(home, path.dirname(status)), path.join(root, 'detached-run'));

    const { client } = await open();
    await expect(client.call('input.get', { sessionId, inputId: requestId }))
      .rejects.toMatchObject({ kodaxCode: 'not_found', reason: 'input_not_found' });
    expect(observedContexts).toHaveLength(1);
    // The deterministic Run ID alone cannot distinguish the second execution.
    expect(await submit(client)).toEqual(original);
    expect(observedContexts).toHaveLength(2);
  }, 60_000);

  it('rejects input.submit({ skill }) with unavailable when a broken sibling taints the target scope while allowing unrelated origins (FEATURE_344)', async () => {
    const root = await createTempRoot('kodax-f344-submit-scope-');
    const home = path.join(root, 'home');
    const workspace = path.join(root, 'workspace');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    writeSkill(
      path.join(workspace, '.kodax', 'skills', 'proj-healthy'),
      'name: proj-healthy\ndescription: Healthy project skill',
      'Healthy project body.',
    );

    const { providerName } = createScriptedProvider();
    const host = await createKodaXHost({ home, defaultProvider: providerName });
    cleanup.push(() => host.close());
    const client = await host.connect({
      client: { name: 'submit-scope-test', version: '1.0.0', instanceId: 'scope-1' },
    });
    cleanup.push(() => client.close());

    const { session } = await client.call('session.create', {
      requestId: createRequestId(),
      projectRoot: workspace,
    });

    const projectTarget = { kind: 'skill' as const, origin: 'project' as const, key: 'proj-healthy' };
    const builtinTarget = { kind: 'skill' as const, origin: 'builtin' as const, key: 'code-review' };
    const resolvedProject = await client.call('skill.resolve', { sessionId: session.id, target: projectTarget });
    const resolvedBuiltin = await client.call('skill.resolve', { sessionId: session.id, target: builtinTarget });
    expect(resolvedProject.state).toBe('ready');
    expect(resolvedBuiltin.state).toBe('ready');

    // Add a broken sibling inside project scope after resolve
    const brokenProjectDir = path.join(workspace, '.kodax', 'skills', 'broken-sibling');
    mkdirSync(brokenProjectDir, { recursive: true });
    writeFileSync(path.join(brokenProjectDir, 'SKILL.md'), 'broken frontmatter', 'utf8');

    // Same-scope project submit MUST reject as unavailable (not ready)
    await expect(client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'run project',
      skill: { target: projectTarget, evidence: resolvedProject.evidence! },
    })).rejects.toMatchObject({ kodaxCode: 'unavailable' });

    // Unrelated builtin origin MUST still submit cleanly
    const submittedBuiltin = await client.call('input.submit', {
      requestId: createRequestId(),
      sessionId: session.id,
      text: 'run builtin',
      skill: { target: builtinTarget, evidence: resolvedBuiltin.evidence! },
    });
    expect(submittedBuiltin.input.state).toBe('submitted');
    const waited = await client.call('run.wait', { runId: submittedBuiltin.input.runId!, timeoutMs: 30_000 });
    expect(waited.run.outcome?.status).toBe('completed');
  }, 60_000);
});

describe('snapshotAdmissions pinnedSkills alignment (FEATURE_344 S03)', () => {
  it('snapshots directly from pinnedSkills without re-loading by name from SkillRegistry', async () => {
    const root = await createTempRoot('kodax-f344-s03-snap-');
    const skillDir = path.join(root, '.kodax', 'skills', 'demo-script');
    writeSkill(skillDir, 'name: demo-script\ndescription: Demo script skill', 'Pinned snapshot body.');
    const scriptsDir = path.join(skillDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    writeFileSync(path.join(scriptsDir, 'run.js'), 'console.log("pinned");\n', 'utf8');

    const registry = new SkillRegistry(root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(root, 'no-builtins'),
    });
    await registry.discover();
    const pinned = await registry.loadFull('demo-script');

    const loadFullSpy = vi.spyOn(registry, 'loadFull');
    const snapshotDir = path.join(root, 'snapshots');
    const admitted = await snapshotAdmissions(
      {
        registry,
        admissions: { 'demo-script': ['scripts/run.js'] },
        snapshotRoot: snapshotDir,
        workspaceAccess: 'none',
        network: { mode: 'deny' },
        pinnedSkills: new Map([['demo-script', pinned]]),
      },
      snapshotDir,
    );

    expect(loadFullSpy).not.toHaveBeenCalled();
    const entry = admitted.get('demo-script\0scripts/run.js');
    expect(entry).toBeDefined();
    expect(readFileSync(entry!.snapshotPath, 'utf8')).toBe('console.log("pinned");\n');
  });

  it('rejects post-resolve bundled script drift in snapshotAdmissions and cleans up the partial snapshot (FEATURE_344)', async () => {
    const root = await createTempRoot('kodax-f344-snap-drift-');
    const skillDir = path.join(root, '.kodax', 'skills', 'demo-script');
    writeSkill(skillDir, 'name: demo-script\ndescription: Demo script skill', 'Pinned snapshot body.');
    const scriptsDir = path.join(skillDir, 'scripts');
    mkdirSync(scriptsDir, { recursive: true });
    const scriptPath = path.join(scriptsDir, 'run.js');
    writeFileSync(scriptPath, 'console.log("original");\n', 'utf8');

    const registry = new SkillRegistry(root, {
      userPaths: [],
      pluginPaths: [],
      builtinPath: path.join(root, 'no-builtins'),
    });
    await registry.discover();
    const pinned = await registry.loadFull('demo-script');
    const identity = { origin: 'project' as const, key: 'demo-script' };
    const verifiedRevision = await computeSkillRevision(pinned, identity);

    // Mutate bundled script on disk AFTER resolve/pin and BEFORE snapshotAdmissions
    writeFileSync(scriptPath, 'console.log("updated");\n', 'utf8');

    const snapshotDir = path.join(root, 'snapshots');
    await expect(snapshotAdmissions(
      {
        registry,
        admissions: { 'demo-script': ['scripts/run.js'] },
        snapshotRoot: snapshotDir,
        workspaceAccess: 'none',
        network: { mode: 'deny' },
        pinnedSkills: new Map([['demo-script', pinned]]),
        expectedRevisions: new Map([['demo-script', { revision: verifiedRevision, identity }]]),
      },
      snapshotDir,
    )).rejects.toThrow(/drift|revision/i);

    expect(existsSync(path.join(snapshotDir, 'demo-script'))).toBe(false);
  });
});
