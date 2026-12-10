import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';

assert.equal(process.platform, 'win32', 'This acceptance check requires Windows.');
const workspace = path.resolve(process.argv[2] ?? process.cwd());
const client = await ensureKodaXHostClient({
  client: { name: 'windows-sandbox-readiness', version: '1.0.0' },
});
const requests = new Set();
let observation;
let sessionId;
let runId;
let timer;
let settled = false;
try {
  const { session } = await client.call('session.create', {
    requestId: randomUUID(),
    draft: true,
    temporary: true,
    title: 'Sandbox Host identity acceptance',
    projectRoot: workspace,
    gitRoot: workspace,
  });
  sessionId = session.id;
  await client.call('session.settings.update', {
    requestId: randomUUID(),
    sessionId,
    patch: { permissionMode: 'accept-edits', executionCwd: workspace },
  });
  observation = await client.observeSession(sessionId, {
    onView: view => {
      for (const interaction of view.interactions) {
        if (interaction.kind !== 'permission' || requests.has(interaction.id)) continue;
        requests.add(interaction.id);
        void client.call('interaction.respond', {
          requestId: randomUUID(),
          interactionId: interaction.id,
          response: { kind: 'permission', decision: { type: requests.size === 1 ? 'allow_once' : 'reject' } },
        }).catch(error => {
          process.stderr.write(`Identity probe permission failed: ${error.message}\n`);
          if (runId) void client.call('run.stop', { requestId: randomUUID(), runId }).catch(stopError => process.stderr.write(`${stopError.message}\n`));
        });
      }
    },
  });
  const started = await client.call('run.tool', {
    requestId: `sandbox-identity-${randomUUID()}`,
    sessionId,
    name: 'bash',
    input: { command: 'whoami', timeout: 20 },
    rawInput: 'whoami',
  });
  runId = started.run.id;
  timer = setTimeout(() => {
    void client.call('run.stop', { requestId: randomUUID(), runId }).catch(error => process.stderr.write(`Identity probe Stop failed: ${error.message}\n`));
  }, 30_000);
  const { run } = await client.call('run.wait', { runId, timeoutMs: 35_000 });
  settled = true;
  assert.equal(run.outcome?.status, 'completed', run.outcome?.error ?? run.outcome?.finalText);
  assert.match(run.outcome?.finalText ?? '', /Exit: 0\r?\n[^\r\n]*\\srt-sandbox(?:\r?\n|$)/i,
    'The existing Host must execute as srt-sandbox; host fallback is not a passing result.');
  process.stdout.write('PASS: existing Host Bash runs as srt-sandbox.\n');
} finally {
  clearTimeout(timer);
  observation?.close();
  try {
    if (runId && !settled) {
      await client.call('run.stop', { requestId: randomUUID(), runId });
      await client.call('run.wait', { runId, timeoutMs: 10_000 });
    } else if (!runId && sessionId) {
      await client.call('session.delete', { requestId: randomUUID(), sessionId });
    }
  } finally { client.close(); }
}
