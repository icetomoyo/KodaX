import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { connectKodaXClient, ensureKodaXHostClient } from '../dist/sdk-client.js';
import { ensureKodaXRuntime, waitForRuntimeDaemonShutdown } from '../dist/sdk-runtime.js';

const body = JSON.stringify({ prefix: '你😀'.repeat(12_000), middle: 'MCP_MIDDLE_EVIDENCE',
  suffix: 'Ω'.repeat(35_000), tail: 'MCP_TAIL_EVIDENCE' });
const middleOffset = Array.from(body.slice(0, body.indexOf('MCP_MIDDLE_EVIDENCE'))).length - 10;
const provider = 'mcp-output-e2e';

async function readAll(read) {
  let offset = 0;
  let text = '';
  for (;;) {
    const page = await read(offset);
    assert.ok(page, 'Expected a retained tool result');
    assert.equal(page.offset, offset);
    assert.ok(page.text.length <= 65_536);
    text += page.text;
    if (page.nextOffset === undefined) {
      assert.equal(text.length, page.totalLength);
      return text;
    }
    assert.ok(page.nextOffset > offset, 'Original paging must advance');
    offset = page.nextOffset;
  }
}

// `v1` is Space's runtime form until T15.
// V1_WIRE: deleted with v1 at T15 (FEATURE_314).
// `v2` is the CLI's. v2 settings carry no `agentMode`, so the ama leg stays v1 only.
// There `excludeTools` is the Session's tool policy, and an explicit Skill is the `/name` the Host expands.
for (const protocol of ['v1', 'v2']) for (const scenario of ['recoverable', 'without-read', 'storage-failure',
  'skill-model-denied-read', 'skill-explicit-denied-read', 'skill-model-unrelated-hook',
  'host-denied-unlabeled', 'host-denied-ama']) {
  if (protocol === 'v2' && scenario === 'host-denied-ama') continue;
  test(`bundled SDK preserves MCP output end to end over ${protocol}: ${scenario}`, { timeout: 120_000 }, async (t) => {
    const homeDir = await mkdtemp(path.join(tmpdir(), 'kodax-bundle-mcp-output-'));
    const configHome = path.join(homeDir, '.kodax');
    const outputDir = path.join(homeDir, 'tool-results');
    const usesSkill = scenario.startsWith('skill-');
    const modelSkill = usesSkill && !scenario.includes('explicit');
    const deniedRead = usesSkill && scenario.includes('denied-read');
    const hostRecovery = scenario.startsWith('host-denied-');
    // runs.start without a mode is the direct engine; only the ama label differs.
    const agentMode = scenario.endsWith('-ama') ? 'ama' : undefined;
    const recoverable = scenario === 'recoverable' || scenario === 'skill-model-unrelated-hook' || hostRecovery;
    const skillDir = path.join(homeDir, '.kodax', 'skills', 'report-only');
    const skillFile = path.join(skillDir, 'SKILL.md');
    const hookLog = path.join(homeDir, 'read-hooks.txt');
    const previousHome = process.env.KODAX_HOME;
    const previousOutputDir = process.env.KODAX_TOOL_OUTPUT_DIR;
    process.env.KODAX_HOME = configHome;
    process.env.KODAX_TOOL_OUTPUT_DIR = outputDir;
    let runtime;
    let client;
    let host;
    let owner;
    let observedMcp = false;
    let recoveredMiddle = false;
    let primaryRequests = 0;
    let skillLoaded = false;
    let observedCompleteMcp = false;
    let observedReadDenial = false;
    const requestErrors = [];
    const server = createServer(async (request, response) => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const names = payload.tools?.map(tool => tool.function?.name) ?? [];
        let tool;
        let args;
        let answer = 'Auxiliary fixture response.';
        if (names.includes('commit_episode_learning_review')) {
          tool = 'commit_episode_learning_review';
          args = { memoryPlan: { actions: [], warnings: [] } };
        } else if (names.includes('mcp_call')) {
          primaryRequests++;
          const result = [...payload.messages].reverse().find(message => message.role === 'tool');
          if (result?.tool_call_id === 'mcp-output-call') {
            observedMcp = true;
            const content = String(result.content);
            if (recoverable) {
              assert.match(content, /KODAX_RESULT_INCOMPLETE/);
              assert.ok(!content.includes('MCP_MIDDLE_EVIDENCE'), 'The model preview must omit the middle evidence');
              const output = /Full output saved to: ([\s\S]*?\.txt)\./.exec(content)?.[1];
              assert.ok(output, 'The model must receive its recovery locator');
              tool = 'read';
              args = { path: output, offset: 7, limit: 1, line_offset: middleOffset };
            } else if (deniedRead) {
              // Keep the scripted turn running on failure so RED is a precise
              // completeness assertion, rather than an HTTP retry/timeout.
              observedCompleteMcp = content.includes(body) && content.includes('STRUCTURED_EVIDENCE')
                && !content.includes('KODAX_RESULT_INCOMPLETE');
              tool = 'read';
              args = { path: skillFile };
            } else {
              assert.ok(content.includes(body), 'A result without a usable recovery path must remain complete');
              assert.ok(content.includes('STRUCTURED_EVIDENCE'));
              assert.doesNotMatch(content, /KODAX_RESULT_INCOMPLETE/);
              answer = 'MCP-E2E complete without losing content.';
            }
          } else if (result?.tool_call_id === 'mcp-output-read') {
            if (hostRecovery) {
              observedReadDenial = String(result.content) === 'Host refused this recovery read.';
              const prior = payload.messages.find(message => message.role === 'tool' && message.tool_call_id === 'mcp-output-call');
              observedCompleteMcp = String(prior?.content).includes(body) && String(prior?.content).includes('STRUCTURED_EVIDENCE');
              answer = 'MCP-E2E restored prior evidence and retained Host refusal.';
            } else if (deniedRead) {
              observedReadDenial = /PreToolUse hook blocked 'read'/.test(String(result.content));
              answer = 'MCP-E2E retained evidence and respected Skill denial.';
            } else {
              assert.ok(String(result.content).includes('MCP_MIDDLE_EVIDENCE'), 'The actual read tool must recover omitted evidence');
              recoveredMiddle = true;
              answer = 'MCP-E2E recovered the complete evidence.';
            }
          } else if (modelSkill && !skillLoaded) {
            assert.ok(names.includes('skill'));
            tool = 'skill';
            args = { skill: 'report-only' };
            skillLoaded = true;
          } else {
            if (result?.tool_call_id === 'mcp-skill-load') assert.match(String(result.content), /Inspect the MCP report/);
            tool = 'mcp_call';
            args = { id: 'mcp:demo:tool:huge', args: {} };
          }
        }
        const delta = tool ? { tool_calls: [{ index: 0,
          id: tool === 'read' ? 'mcp-output-read' : tool === 'mcp_call' ? 'mcp-output-call'
            : tool === 'skill' ? 'mcp-skill-load' : 'learning-review',
          type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }] } : { content: answer };
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.end(`data: ${JSON.stringify({ id: 'mcp-e2e-response', object: 'chat.completion.chunk',
          choices: [{ index: 0, delta, finish_reason: tool ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
        })}\n\ndata: [DONE]\n\n`);
      } catch (error) {
        requestErrors.push(error);
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: String(error) } }));
      }
    });
    const connection = { homeDir, daemonOrphanExitMs: 1000,
      daemonStartupTimeoutMs: 60_000 };
    const stopHost = async () => {
      if (host) {
        try { await host.call('host.stop', { requestId: randomUUID() }); }
        finally { host.close(); host = undefined; }
      }
      await client?.disconnect();
      client = undefined;
      try { await runtime?.daemon.shutdown(); }
      finally { await runtime?.close(); runtime = undefined; }
      if (owner) {
        const stopped = await waitForRuntimeDaemonShutdown({ configHome, owner });
        assert.equal(stopped.status, 'succeeded');
        owner = undefined;
      }
    };
    t.after(async () => {
      try { await stopHost(); }
      finally {
        try {
          server.closeAllConnections();
          if (server.listening) {
            await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          }
        } finally {
          if (previousHome === undefined) delete process.env.KODAX_HOME;
          else process.env.KODAX_HOME = previousHome;
          if (previousOutputDir === undefined) delete process.env.KODAX_TOOL_OUTPUT_DIR;
          else process.env.KODAX_TOOL_OUTPUT_DIR = previousOutputDir;
          assert.equal(path.dirname(homeDir), path.resolve(tmpdir()));
          await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
      }
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    await mkdir(configHome, { recursive: true });
    if (hostRecovery) {
      await mkdir(path.join(configHome, 'extensions'));
      await writeFile(path.join(configHome, 'extensions', 'deny-recovery.mjs'),
        "export default api => api.hook('tool:before', ({ name }) => name === 'read' ? 'Host refused this recovery read.' : undefined);\n");
    }
    if (usesSkill) {
      await mkdir(skillDir, { recursive: true });
      const source = `require('node:fs').appendFileSync(${JSON.stringify(hookLog)},'read\\n');process.stdout.write(JSON.stringify({allow:false}))`;
      const command = `node -e "eval(Buffer.from('${Buffer.from(source).toString('base64')}','base64').toString())"`;
      await writeFile(skillFile, `---\nname: report-only\ndescription: Inspect MCP reports\nallowed-tools: "*"\nhooks:\n  PreToolUse:\n    - matcher: ${deniedRead ? 'read' : 'write'}\n      command: ${JSON.stringify(command)}\n---\nInspect the MCP report.\n`);
    }
    if (scenario === 'storage-failure') await writeFile(outputDir, 'This file prevents artifact directory creation.');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    await writeFile(path.join(configHome, 'config.json'), JSON.stringify({ customProviders: [{
      name: provider, protocol: 'openai', model: 'fixture', contextWindow: 262_144, maxOutputTokens: 1024,
      baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKeyEnv: 'KODAX_MCP_E2E_UNUSED_KEY',
    }] }));
    const serverPath = path.join(homeDir, 'mcp-server.cjs');
    const callLog = path.join(homeDir, 'mcp-calls.txt');
    await writeFile(serverPath, `
      const fs = require('node:fs');
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line); if (message.id === undefined) return;
        let result = {};
        if (message.method === 'initialize') result = { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'mcp-output-fixture', version: '1' } };
        // Edits asks before an mcp_call unless the server declares the tool read-only (ADR-083);
        // this fixture only returns text, and the Edits scenarios answer no permission prompt.
        if (message.method === 'tools/list') result = { tools: [{ name: 'huge', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } }] };
        if (message.method === 'tools/call') {
          fs.appendFileSync(${JSON.stringify(callLog)}, 'called\\n');
          result = { content: [{ type: 'text', text: ${JSON.stringify(body)} }], structuredContent: { evidence: 'STRUCTURED_EVIDENCE' } };
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\\n');
      });
    `);
    const startHost = async () => {
      if (protocol === 'v2') {
        host = await ensureKodaXHostClient({ homeDir, daemonStartupTimeoutMs: 60_000,
          client: { name: 'mcp-output-product', version: '1.0.0' } });
        owner = JSON.parse(await readFile(path.join(configHome, 'runtime/daemon/default/daemon.lock'), 'utf8'));
        host.answerLeaseRequests(async () => 'synthetic-mcp-test-key');
        return host.handshake.host.id;
      }
      runtime = await ensureKodaXRuntime(connection);
      owner = (await runtime.daemon.inspect()).owner;
      return runtime.identity.runtimeId;
    };
    const firstHostId = await startHost();
    assert.ok(owner);
    assert.notEqual(owner.pid, process.pid, 'The published SDK must use a separate daemon process');
    const mcpServers = { demo: { type: 'stdio', command: process.execPath, args: [serverPath] } };
    const permissionMode = hostRecovery ? 'accept-edits' : 'full-access';
    let sessionId;
    if (protocol === 'v2') {
      sessionId = (await host.call('session.create', { requestId: randomUUID(), projectRoot: homeDir, mcpServers,
        ...(scenario === 'without-read' ? { policy: { tools: ['mcp_call'] } } : {}) })).session.id;
      await host.call('session.settings.update', { requestId: randomUUID(), sessionId,
        patch: { provider, model: 'fixture', permissionMode, repoIntelligenceMode: 'off' } });
      const { lease } = await host.call('lease.register', { requestId: randomUUID(), kind: 'credential', providers: [provider] });
      const text = usesSkill && !modelSkill ? `/report-only MCP-E2E ${scenario}` : `MCP-E2E ${scenario}`;
      const { input } = await host.call('input.submit', { requestId: randomUUID(), sessionId, text, leases: { credential: lease.id } });
      const { outcome } = (await host.call('run.wait', { runId: input.runId, timeoutMs: 60_000 })).run;
      assert.deepEqual(requestErrors, []);
      assert.equal(outcome?.status, 'completed', JSON.stringify(outcome));
    } else {
      const lease = await runtime.credentials.registerScoped({ providers: [provider] }, async () => 'synthetic-mcp-test-key');
      sessionId = (await runtime.sessions.create({ projectPath: homeDir, mcpServers })).id;
      await runtime.sessions.updateSettings(sessionId, { provider, model: 'fixture', ...(agentMode ? { agentMode } : {}), permissionMode });
      const prepared = usesSkill && !modelSkill
        ? await runtime.invocations.prepareSkill({ projectRoot: homeDir, name: 'report-only', sessionId }) : undefined;
      if (prepared) assert.equal(prepared.kind, 'prepared');
      const run = await runtime.runs.start({ sessionId, prompt: prepared?.invocation.prompt ?? `MCP-E2E ${scenario}`,
        options: { ...(agentMode ? { agentMode } : {}), context: { repoIntelligenceMode: 'off',
          ...(prepared ? { skillInvocation: prepared.invocation.skillInvocation } : {}),
          ...(scenario === 'without-read' ? { excludeTools: ['read'] } : {}) } },
        ...(lease ? { credential: { leaseId: lease.id, mode: 'scoped', providers: [provider] } } : {}),
      });
      const outcome = await run.result;
      assert.deepEqual(requestErrors, []);
      assert.equal(outcome.phase, 'completed', JSON.stringify(outcome));
    }
    assert.equal(observedMcp, true);
    assert.equal(primaryRequests, (recoverable || deniedRead ? 3 : 2) + (modelSkill ? 1 : 0));
    assert.equal(recoveredMiddle, recoverable && !hostRecovery);
    if (hostRecovery) {
      assert.equal(observedReadDenial, true);
      assert.equal(observedCompleteMcp, true, 'A real Host refusal must restore the original to the next HTTP Provider request');
    }
    if (deniedRead) {
      assert.equal(observedCompleteMcp, true, 'A Skill-blocked recovery path must retain the complete MCP result inline');
      assert.equal(observedReadDenial, true, 'Preserving evidence must not bypass Skill permissions');
      assert.equal(await readFile(hookLog, 'utf8'), 'read\n', 'Recovery checks must not execute hooks speculatively');
    }
    const requestsBeforeReading = primaryRequests;
    let original;
    const incarnations = scenario === 'recoverable' ? [false, true] : [false];
    for (const restart of incarnations) {
      if (restart) {
        await stopHost();
        assert.notEqual(await startHost(), firstHostId);
      }
      const { full, preview, saved } = protocol === 'v2' ? await readV2(host, sessionId) : await readV1();
      assert.ok(full.includes(body));
      assert.ok(full.includes('STRUCTURED_EVIDENCE'));
      assert.doesNotMatch(full, /KODAX_RESULT_INCOMPLETE/);
      if (original !== undefined) assert.equal(full, original);
      original = full;
      if (recoverable) {
        assert.match(preview, /KODAX_RESULT_INCOMPLETE/);
        assert.ok(!preview.includes('MCP_MIDDLE_EVIDENCE'));
      } else {
        assert.equal(preview, full);
      }
      assert.equal(saved, recoverable);
      assert.equal(await readFile(callLog, 'utf8'), 'called\n', 'Reading originals must never replay the MCP operation');
      assert.equal(primaryRequests, requestsBeforeReading, 'Reading or restarting must not invoke the model');
    }

    async function readV1() {
      client = await connectKodaXClient({ homeDir });
      try {
        const sessionApi = client?.sessions ?? runtime.sessions;
        const item = (await sessionApi.readHistory(sessionId)).items.find(entry => entry.tool?.callId === 'mcp-output-call');
        assert.ok(item);
        return {
          full: await readAll(offset => sessionApi.readHistoryEntry(sessionId, item.id, { offset, part: 'original' })),
          preview: await readAll(offset => sessionApi.readHistoryEntry(sessionId, item.id, { offset })),
          saved: typeof item.tool.outputPath === 'string',
        };
      } finally {
        await client?.disconnect();
        client = undefined;
      }
    }
  });
}

// The v2 reading: the view item says whether the Host kept a complete output,
// and `item.read` pages through the shown text or that output.
async function readV2(host, sessionId) {
  const item = (await host.call('history.read', { sessionId, limit: 200 })).items
    .find(entry => entry.tool?.callId === 'mcp-output-call');
  assert.ok(item);
  const read = async part => {
    let text = '';
    let cursor;
    for (;;) {
      const page = await host.call('item.read', { sessionId, itemId: item.id, part, ...(cursor ? { cursor } : {}) });
      text += page.text;
      if (page.nextCursor === undefined) {
        assert.equal(text.length, page.total);
        return text;
      }
      cursor = page.nextCursor;
    }
  };
  const saved = item.tool.outputSaved === true;
  const preview = await read('text');
  return { full: saved ? await read('output') : preview, preview, saved };
}
