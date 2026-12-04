import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequestId, ensureKodaXHostClient } from '../dist/sdk-client.js';

// Keep native terminal drivers outside the product dependency graph.
const toolRequire = createRequire(path.join(
  process.env.KODAX_ACCEPTANCE_TOOLS ?? path.join(os.tmpdir(), 'kodax-acceptance-tools'), 'package.json',
));
const pty = toolRequire('node-pty');
const { Terminal } = toolRequire('@xterm/headless');
let Unicode11Addon;
try { ({ Unicode11Addon } = toolRequire('@xterm/addon-unicode11')); }
catch (error) { throw new Error('PTY screen checks require @xterm/addon-unicode11; install the dependencies in FEATURE_298_v0.7.97_TEST_GUIDE.md.', { cause: error }); }
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = await mkdtemp(path.join(os.tmpdir(), 'kodax-repl-acceptance-'));
const results = [];
const sourceEntry = process.argv.includes('--source');
const longHistoryOnly = process.argv.includes('--long-history-only');
const sideChatOnly = process.argv.includes('--side-chat-only');
const queueBoundaryOnly = process.argv.includes('--queue-boundary-only');
const consumerOnly = process.argv.includes('--consumer-only');
const exposureOnly = process.argv.includes('--exposure-only');
const promptScrollOnly = process.argv.includes('--prompt-scroll-only');
const streamingScrollOnly = process.argv.includes('--streaming-scroll-only');
const checkpointResumeOnly = process.argv.includes('--checkpoint-resume-only');
const modelNoticesOnly = process.argv.includes('--model-notices-only');
const streamingTokensOnly = process.argv.includes('--streaming-tokens-only');
process.stdout.write(`Artifacts: ${artifacts}\n`);

function isInkPromptReady(screen) {
  return /(?:^|\n)[│\s]*>\s+(?:Type a message|Ask anything)/m.test(screen)
    || (/(?:^|\n)│\s*>\s/m.test(screen) && /Enter:send/.test(screen));
}

function stripTuiLineChrome(line) {
  return line.trim().replace(/^❯\s+/, '').replace(/\s+\d{2}:\d{2}$/, '').trim();
}

async function waitFor(label, predicate, timeout = 25_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out: ${label}`);
}

// Host facts are read over the v2 Host protocol, as a second client of the Host the REPL started.
function connectHost(homeDir) {
  return ensureKodaXHostClient({ homeDir, client: { name: 'kodax-pty-acceptance', version: '1' } });
}

// A v2 command carries the requestId that names its one intent.
function hostCommand(client, method, params) {
  return client.call(method, { requestId: createRequestId(), ...params });
}

// The Session's own choices; the view's `settings` adds the Host defaults it did not override.
async function sessionSettings(state, sessionId = state.sessionId) {
  return (await state.client.call('session.settings.get', { sessionId })).settings;
}

function updateSettings(state, sessionId, patch) {
  return hostCommand(state.client, 'session.settings.update', { sessionId, patch });
}

async function savedConfig(state) {
  return (await state.client.call('config.get', {})).config;
}

function patchConfig(state, patch) {
  return hostCommand(state.client, 'config.update', { patch });
}

async function readRun(client, runId) {
  return (await client.call('run.get', { runId })).run;
}

// `run.wait` gives up after a minute at most; the Run goes on, so ask again.
async function awaitRun(client, runId) {
  for (;;) {
    try { return (await client.call('run.wait', { runId, timeoutMs: 60_000 })).run; }
    catch (error) { if (error.kodaxCode !== 'timeout') throw error; }
  }
}

async function listSessions(state) {
  return (await state.client.call('session.list', {})).items;
}

async function readLineage(state, sessionId) {
  return state.client.call('session.lineage.get', { sessionId, limit: 1000 });
}

async function reasoningEfforts(state, selection) {
  return (await state.client.call('provider.reasoning.efforts', selection)).items;
}

async function createSession(state, projectRoot, title) {
  return (await hostCommand(state.client, 'session.create', { projectRoot, title })).session;
}

function deleteSession(state, sessionId) {
  return hostCommand(state.client, 'session.delete', { sessionId });
}

function appendNotice(state, text) {
  return hostCommand(state.client, 'session.notice.append', { sessionId: state.sessionId, text });
}

// A setting in effect as the Host reports it: unset is in effect, the stall log may be saved as '1', a fallback chain as a comma list.
async function effectiveControl(state, field) {
  const entry = (await state.client.call('config.get', {})).effective.entries[field];
  const raw = entry?.value;
  const value = field === 'stallLog' ? raw === true || raw === '1'
    : typeof raw === 'string' ? raw.split(',').map(item => item.trim()).filter(Boolean) : raw ?? [];
  return { applied: entry === undefined || entry.applied || !entry.present, value };
}

// v2 keeps no agentMode, thinking or reasoningMode per Session: AMA is the only agent mode and `effort` carries reasoning.
const SESSION_RETIRED_SETTINGS = new Set(['agentMode', 'thinking', 'reasoningMode']);

function openTerminal(homeDir, mode, extraArgs = []) {
  const terminal = new Terminal({ cols: 110, rows: 32, scrollback: 10000, allowProposedApi: true });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'NO_COLOR'));
  const bootstrap = sourceEntry ? ['--max-old-space-size=4096', '--require', path.join(repo, 'scripts/production-env.cjs'),
    '--import', pathToFileURL(path.join(repo, 'node_modules/tsx/dist/loader.mjs')).href,
    path.join(repo, 'src/kodax_bootstrap.ts')] : [path.join(repo, 'scripts/kodax-bin.cjs')];
  const child = pty.spawn(process.execPath, [...bootstrap,
    '--provider', 'acceptance-local', '--model', 'acceptance-model', '--effort', 'off',
    '--agent-mode', 'ama', '--max-iter', '7', ...extraArgs], {
    name: 'xterm-256color', cols: 110, rows: 32, cwd: homeDir,
    env: { ...environment, HOME: homeDir, USERPROFILE: homeDir, KODAX_HOME: path.join(homeDir, '.kodax'),
      KODAX_ACCEPTANCE_KEY: 'local-fixture-only', KODAX_TRACING: '0',
      KODAX_FORCE_INK: '0', KODAX_TUI_RENDERER: 'owned',
      KODAX_FORCE_CLASSIC_REPL: mode === 'classic' ? '1' : '0',
      TERM: 'xterm-256color', CI: 'false', CONTINUOUS_INTEGRATION: 'false', FORCE_COLOR: '1' },
  });
  let raw = '';
  let exited;
  const exit = new Promise(resolve => child.onExit(value => { exited = value; resolve(value); }));
  child.onData(data => { raw += data; terminal.write(data); });
  // Answer terminal cursor/device queries through an actual terminal emulator.
  terminal.onData(data => child.write(data));
  return {
    async resize(columns, rows) { terminal.resize(columns, rows); child.resize(columns, rows); await delay(400); },
    child, exit, get exited() { return exited; },
    cursorLine() {
      const buffer = terminal.buffer.active;
      return buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) ?? '';
    },
    screen() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, i) =>
        buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? '').join('\n');
    },
    // Everything ever written to the terminal. The Ink REPL renders inside the
    // alternate screen buffer, which keeps no scrollback: once a restored
    // transcript outgrows the viewport, the startup banner with the session id
    // is dropped from the emulator buffer and exists only in the raw stream.
    rawText() {
      return raw;
    },
    async save(name) {
      await writeFile(path.join(artifacts, `${mode}-${name}.ansi`), raw);
      await writeFile(path.join(artifacts, `${mode}-${name}.txt`), this.screen());
    },
    async type(text) { child.write(text); await delay(150); },
    async submit(text) { await this.type(text); child.write('\r'); },
    dispose() { if (!exited) child.kill(); terminal.dispose(); },
  };
}

function lastUserText(messages) {
  const last = messages.filter(message => message.role === 'user').at(-1);
  return typeof last?.content === 'string' ? last.content
    : last?.content?.filter(part => part.type === 'text').map(part => part.text).join('\n') ?? '';
}

function respondWithQuestion(response) {
  response.end(`data: ${JSON.stringify({ id: 'acceptance-question', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'acceptance-question', type: 'function',
      function: { name: 'ask_user_question', arguments: JSON.stringify({
        question: 'Which acceptance option?', options: [
          { label: 'Alpha', value: 'alpha' }, { label: 'Beta', value: 'beta' },
        ], allow_custom_input: false,
      }) },
    }] }, finish_reason: 'tool_calls' }],
  })}\n\ndata: [DONE]\n\n`);
}

async function respondToModelRequest(state, request, response) {
  let body = '';
  for await (const chunk of request) body += chunk;
  const data = JSON.parse(body);
  state.requests.push(data);
  const token = lastUserText(data.messages).match(/^(?:\/ah-run\s+)?(ACCEPT_[A-Z_]+)/)?.[1] ?? 'AUXILIARY';
  // Probes use the bounded production budget, while Worker requests inherit
  // the Session's selected effort. Identify probes by their actual input.
  const capabilityProbe = lastUserText(data.messages) === 'ping';
  if ((capabilityProbe || token === 'ACCEPT_CAPABILITY') && data.reasoning_effort === 'high') {
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: `Unsupported value: reasoning_effort '${data.reasoning_effort}'.`,
      type: 'invalid_request_error', param: 'reasoning_effort', code: 'unsupported_value' } }));
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  if (token === 'ACCEPT_STREAM_TOKENS' && data.messages.at(-1).role !== 'tool') {
    const frame = (delta, finish_reason = null) => `data: ${JSON.stringify({
      id: token, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`;
    const argumentsDelta = text => ({ tool_calls: [{ index: 0, function: { arguments: text } }] });
    response.write(frame({ tool_calls: [{ index: 0, id: 'token-input', type: 'function',
      function: { name: 'read', arguments: '{"path":' } }] }));
    state.pending.set('token-arguments', () => response.write(frame(argumentsDelta('"note.txt"}'))));
    state.pending.set('token-finish', () => response.end(frame({}, 'tool_calls') + 'data: [DONE]\n\n'));
    return;
  }
  if ((token === 'ACCEPT_ARCHIVE_EARLY' || token.startsWith('ACCEPT_ARCHIVE_FILL_'))
    && data.messages.at(-1).role !== 'tool') {
    response.write(`data: ${JSON.stringify({ id: token, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { reasoning_content: `THINKING_${token}` }, finish_reason: null }],
    })}\n\n`);
    const calls = token === 'ACCEPT_ARCHIVE_EARLY'
      ? [1, 2].map(index => ({ name: 'bash', input: { command: `echo ACCEPT_OLD_BASH_${index}`,
        description: `Archive Bash ${index}` } }))
      : Array.from({ length: 3 }, (_, index) => ({ name: 'read',
        input: { path: path.join(state.homeDir, `archive-${(token.at(-1).charCodeAt(0) - 65) * 3 + index}.txt`) } }));
    response.end(`data: ${JSON.stringify({ id: token, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: calls.map((call, index) => ({ index,
        id: `${token}-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input) },
      })) }, finish_reason: 'tool_calls' }],
    })}\n\ndata: [DONE]\n\n`);
    return;
  }
  if (token === 'ACCEPT_SIDE_SEND' && data.messages.at(-1).role !== 'tool') {
    response.end('data: ' + JSON.stringify({ id: token, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'side-report', type: 'function',
        function: { name: 'send_to_parent', arguments: JSON.stringify({ text: 'Selected conclusion B' }) },
      }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: [DONE]\n\n');
    return;
  }
  if (token === 'ACCEPT_QUESTION' && data.messages.at(-1).role !== 'tool') {
    respondWithQuestion(response);
    return;
  }
  if (token === 'ACCEPT_TOOL' && data.messages.at(-1).role !== 'tool') {
    response.end(`data: ${JSON.stringify({ id: 'acceptance-tool', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'acceptance-bash', type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command: 'echo ACCEPT_TOOL_RESULT',
          description: 'Display the acceptance result' }) },
      }] }, finish_reason: 'tool_calls' }],
    })}\n\ndata: [DONE]\n\n`);
    return;
  }
  const send = content => response.write(`data: ${JSON.stringify({
    id: 'acceptance', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  })}\n\n`);
  if (token === 'ACCEPT_BOUNDARY_HOLD' && data.messages.at(-1).role !== 'tool') {
    send('BEGIN_ACCEPT_BOUNDARY_HOLD');
    state.pending.set('boundary-tool', () => response.end(`data: ${JSON.stringify({
      id: 'acceptance-boundary', object: 'chat.completion.chunk', choices: [{ index: 0,
        delta: { tool_calls: [{ index: 0, id: 'acceptance-boundary-read', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: path.join(state.homeDir, 'boundary.txt') }) },
        }] }, finish_reason: 'tool_calls' }],
    })}\n\ndata: [DONE]\n\n`));
    return;
  }
  const finish = () => {
    send(` END_${token}`);
    response.end(`data: ${JSON.stringify({ id: 'acceptance', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
    })}\n\ndata: [DONE]\n\n`);
  };
  if (token === 'ACCEPT_CHECKPOINT_HOLD') {
    response.flushHeaders();
    state.pending.set(token, finish);
    return;
  }
  if (token === 'ACCEPT_HOLD_PAINT') {
    send(Array.from({ length: 80 }, (_, index) => index + '\t' + 'BODY_中文 '.repeat(45)).join('\n') + '\n');
  }
  send(token === 'ACCEPT_HOLD_TRANSCRIPT'
    ? 'EARLY_FROZEN_MARKER\n' + 'x'.repeat(10000) + `\nBEGIN_${token}` : `BEGIN_${token}`);
  if (token === 'ACCEPT_HOLD_TRANSCRIPT') {
    state.pending.set('grow', () => send('\nLATE_AFTER_FREEZE_MARKER'));
  }
  if (token.includes('HOLD') || token === 'ACCEPT_BOUNDARY_NEXT') state.pending.set(token, finish);
  else setTimeout(finish, 350);
}

async function setupProvider(state) {
  state.server = createServer((request, response) => {
    if (request.method === 'GET' && request.url === '/__acceptance_health') {
      response.writeHead(204);
      response.end();
      return;
    }
    respondToModelRequest(state, request, response).catch(error => {
      state.providerErrors.push(String(error));
      process.stderr.write(`Fixture provider failed: ${String(error)}\n`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  for (;;) {
    state.server.listen(0, '127.0.0.1');
    await once(state.server, 'listening');
    try {
      const health = await fetch(`http://127.0.0.1:${state.server.address().port}/__acceptance_health`);
      if (health.status !== 204) throw new Error(`Fixture provider health check failed (${health.status}).`);
      break;
    } catch (error) {
      await new Promise((resolve, reject) => state.server.close(closeError => closeError ? reject(closeError) : resolve()));
      // Windows may allocate a port that Fetch blocks before sending HTTP.
      if (error.cause?.message !== 'bad port') throw error;
    }
  }
  await mkdir(path.join(state.homeDir, '.kodax'), { recursive: true });
  await writeFile(path.join(state.homeDir, '.kodax', 'config.json'), JSON.stringify({
    provider: 'acceptance-local', planModeEffort: 'high', customProviders: [
      ['acceptance-local', 'acceptance-model'], ['acceptance-alternate', 'alternate-model'],
    ].map(([name, model]) => ({
      name, protocol: 'openai',
      baseUrl: `http://127.0.0.1:${state.server.address().port}/v1`,
      apiKeyEnv: 'KODAX_ACCEPTANCE_KEY', model,
      reasoning: { efforts: ['low', 'medium', 'high'], default: 'medium' },
      contextWindow: longHistoryOnly ? 262144 : 65536, maxOutputTokens: 1024,
    })),
  }));
}

async function setupHostCommands(state) {
  const configHome = path.join(state.homeDir, '.kodax');
  const extensionPath = path.join(configHome, 'acceptance-commands.mjs');
  state.commandEffectsPath = path.join(state.homeDir, 'command-effects.jsonl');
  // The Host extension alias must keep precedence over a same-name project Skill.
  const conflictingSkillDir = path.join(configHome, 'skills', 'ah-run');
  await mkdir(conflictingSkillDir, { recursive: true });
  await writeFile(path.join(conflictingSkillDir, 'SKILL.md'), [
    '---', 'name: ah-run', 'description: Same-name Skill for command precedence acceptance',
    '---', 'SKILL_ALIAS_MUST_NOT_REPLACE_HOST_COMMAND',
  ].join('\n'));
  await writeFile(extensionPath, `import { appendFile } from 'node:fs/promises';
const effectsPath = ${JSON.stringify(state.commandEffectsPath)};
export default function(api) {
  // The fixture deliberately has no registration in the client process.
  if (process.env.KODAX_DAEMON_SERVE !== '1') return;
  const record = (name, args, context) => appendFile(effectsPath, JSON.stringify({
    name, args, sessionId: context.sessionId, pid: process.pid,
    daemon: process.env.KODAX_DAEMON_SERVE,
  }) + '\\n');
  api.registerCommand({ name: 'acceptance-host-note', aliases: ['ah-note'],
    description: 'Record an acceptance note without a model call',
    handler: async (args, context) => { await record('note', args, context); },
  });
  api.registerCommand({ name: 'acceptance-host-run', aliases: ['ah-run'],
    description: 'Run the acceptance review on the Host',
    handler: async (args, context) => {
      await record('run', args, context);
      return { invocation: { source: 'extension', displayName: 'acceptance-host-run',
        prompt: 'Follow the original acceptance input and retain its exact marker.' } };
    },
  });
}`);
  await mkdir(path.join(configHome, 'integrations'), { recursive: true });
  await writeFile(path.join(configHome, 'integrations', 'extensions.json'),
    JSON.stringify({ version: 1, paths: [extensionPath] }));
}

async function commandEffects(state) {
  try {
    return (await readFile(state.commandEffectsPath, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function assertHostCommandEffects(state, effects) {
  for (const effect of effects) {
    assert.equal(effect.sessionId, state.sessionId);
    assert.equal(effect.daemon, '1', 'Only the independent Host may execute the extension');
    assert.notEqual(effect.pid, state.terminal.child.pid, 'The terminal process must not execute a local extension fallback');
  }
}

async function checkHostCommandNoOutput(state) {
  const beforeRequests = state.requests.length;
  const beforeRuns = state.view.runs.map(run => run.id);
  const catalog = (await state.client.call('command.list', {})).items;
  assert.ok(catalog.some(command => command.name === 'acceptance-host-note'), 'Host must advertise its configured extension');
  await updateSettings(state, state.sessionId, { permissionMode: 'full-access' });
  await state.terminal.submit('/ah-note silent');
  const effects = await waitFor('Host-only no-output extension effect', async () => {
    const entries = await commandEffects(state);
    return entries.length === 1 ? entries : undefined;
  });
  assert.deepEqual(effects.map(({ name, args }) => ({ name, args })), [{ name: 'note', args: ['silent'] }]);
  assertHostCommandEffects(state, effects);
  await delay(500);
  assert.equal((await commandEffects(state)).length, 1, 'No-output commands must execute exactly once');
  assert.equal(state.requests.length, beforeRequests, 'No-output commands must not issue provider requests');
  const run = await waitFor('managed no-output command completes', () =>
    state.view.runs.find(run => !beforeRuns.includes(run.id) && run.phase === 'completed'));
  assert.ok(run, 'FEATURE_299 effectful commands require an owned tool Run, even without a model request');
  const history = await state.client.call('history.read', { sessionId: state.sessionId });
  assert.equal(history.items.filter(item => item.type === 'user' && item.text === '/ah-note silent').length, 1);
}

async function checkHostDiagnosticsAndShell(state) {
  const beforeRequests = state.requests.length;
  await state.terminal.submit('/mcp');
  await waitFor('Host MCP status is visible', () => state.terminal.screen().includes('MCP Status')
    && state.terminal.screen().includes('Servers: 0'));
  await state.terminal.submit('/extensions');
  await waitFor('Host extension diagnostics are visible', () => state.terminal.screen().includes('Extension Runtime:')
    && state.terminal.screen().includes('acceptance-host-note'));
  await state.terminal.submit('!echo MANUAL_TOOL_ACCEPTED');
  await waitFor('manual Shell result comes from the Host', () => state.view.items.some(item =>
    item.type === 'tool' && item.tool?.name === 'bash' && item.tool.status === 'success' && item.text.includes('MANUAL_TOOL_ACCEPTED')));
  await waitFor('manual Shell is shown in the terminal', () => /(?:bash|Ran echo)/i.test(state.terminal.screen())
    && state.terminal.screen().includes('MANUAL_TOOL_ACCEPTED'));
  assert.equal(state.requests.length, beforeRequests, 'Diagnostics and explicit Shell must not request the model');
  assert.equal(state.view.items.filter(item => item.type === 'user' && item.text === '!echo MANUAL_TOOL_ACCEPTED').length, 1);
  await waitFor('manual Shell Run settles', () => !state.view.runs.some(run => ['running', 'waiting_permission', 'queued'].includes(run.phase)));
  await updateSettings(state, state.sessionId, { permissionMode: 'accept-edits' });
}

async function checkHostCommandHelp(state) {
  const beforeRequests = state.requests.length;
  const beforeEffects = await commandEffects(state);
  await state.terminal.submit('/ah-note --help');
  await waitFor('Host-only command help', () => state.terminal.screen().includes('Record an acceptance note'));
  assert.deepEqual(await commandEffects(state), beforeEffects, 'Help must not call the registered handler');
  assert.equal(state.requests.length, beforeRequests, 'Help must not call a provider');
}

async function checkHostCommandRun(state) {
  const commandText = '/ah-run ACCEPT_HOLD_COMMAND';
  await state.terminal.submit(commandText);
  await waitFor('Host command streaming through CLI', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_COMMAND'));
  const commandRunId = await waitFor('existing Host command Run identity', () =>
    state.view.items.some(item => item.type === 'user' && item.text === commandText)
      && state.view.activity?.runId);
  const effects = await commandEffects(state);
  assert.equal(effects.filter(effect => effect.name === 'run').length, 1, 'The invocation handler must execute once');
  assertHostCommandEffects(state, effects);
  assert.equal(state.requests.filter(request => lastUserText(request.messages) === commandText).length, 1,
    'The CLI must follow the admitted Run rather than resubmit its prompt');
  const commandRequest = state.requests.find(request => lastUserText(request.messages) === commandText);
  assert.ok(!JSON.stringify(commandRequest.messages).includes('SKILL_ALIAS_MUST_NOT_REPLACE_HOST_COMMAND'),
    'A same-name project Skill must not replace the registered Host extension alias');
  assert.equal(state.view.items.filter(item => item.type === 'user' && item.text === commandText).length, 1);
  if (state.mode === 'ink') {
    await state.terminal.submit('ACCEPT_HOLD_COMMAND_NEXT');
    const queued = await waitFor('follow-up queued while the command runs', () =>
      state.view.queue.find(input => input.text === 'ACCEPT_HOLD_COMMAND_NEXT'));
    assert.equal(received(state, 'ACCEPT_HOLD_COMMAND_NEXT').length, 0);
    state.pending.get('ACCEPT_HOLD_COMMAND')();
    await waitFor('queued follow-up streams in the command Run', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_COMMAND_NEXT'));
    const delivered = await waitFor('queued input is submitted to the original command Run', async () => {
      const { input } = await state.client.call('input.get', { sessionId: state.sessionId, inputId: queued.id });
      return input.state === 'submitted' ? input : undefined;
    });
    assert.equal(delivered.runId, commandRunId, 'The queued follow-up must remain in the original command Run');
    assert.equal((await readRun(state.client, commandRunId)).phase, 'running');
    assert.equal(state.view.runs.find(run => run.phase === 'running')?.id, commandRunId);
    await waitFor('delivered follow-up leaves the queue', () => !state.view.queue.some(input => input.id === queued.id));
    await state.terminal.type('\x1b\x1b');
    await waitFor('double Esc stops the original command Run during its follow-up', async () =>
      (await readRun(state.client, commandRunId)).phase === 'interrupted');
    await waitFor('Ink prompt after command follow-up stop', () => isInkPromptReady(state.terminal.screen()));
    await delay(300);
  } else {
    state.pending.get('ACCEPT_HOLD_COMMAND')();
    await waitFor('classic command completes', () => state.terminal.screen().includes('END_ACCEPT_HOLD_COMMAND'));
    await waitFor('classic prompt after Host command', () => /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  }
  await state.terminal.submit('ACCEPT_COMMAND_AFTER');
  await waitFor('normal input after Host command', () => state.terminal.screen().includes('END_ACCEPT_COMMAND_AFTER'));
  assert.equal(received(state, 'ACCEPT_COMMAND_AFTER').length, 1);
  assert.equal((await commandEffects(state)).filter(effect => effect.name === 'run').length, 1);
}

function received(state, token) {
  return state.requests.filter(request => lastUserText(request.messages).startsWith(token));
}

async function observeSession(state, sessionId) {
  state.observation?.close();
  state.sessionId = sessionId;
  state.view = undefined;
  state.observation = await state.client.observeSession(sessionId, { onView: next => {
    state.view = next;
    state.views.set(sessionId, next);
    state.runEvents.push({ observedAt: new Date().toISOString(), sessionId,
      runs: next.runs, activity: next.activity, queue: next.queue, interactions: next.interactions });
  } });
  await waitFor('initial Host view', () => state.view);
}

async function saveFacts(state, name) {
  const runs = [];
  for (const view of state.views.values()) {
    for (const run of view.runs) {
      try { runs.push(await readRun(state.client, run.id)); }
      catch (error) { runs.push({ id: run.id, readError: String(error) }); }
    }
  }
  await writeFile(path.join(artifacts, `${state.mode}-${name}-host.json`), JSON.stringify({
    sessionId: state.sessionId, originalSessionId: state.originalSessionId,
    views: Object.fromEntries(state.views), runs, runEvents: state.runEvents,
    providerErrors: state.providerErrors,
  }, null, 2));
}

async function check(state, name, action) {
  state.checkName = name;
  await action(state);
  if (state.view) await waitFor('Host run settlement', () =>
    state.view.runs.every(run => !['accepted', 'queued', 'running'].includes(run.phase)));
  if (state.mode === 'classic' && !state.terminal.exited) {
    await waitFor('readline prompt ready', () => /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  } else if (!state.terminal.exited) {
    await waitFor('Ink prompt ready', () => isInkPromptReady(state.terminal.screen()));
    await delay(300); // Host settlement and the CLI's awaiting input handler render on separate turns.
  }
  assert.deepEqual(state.providerErrors, [], 'Fixture provider must handle every request successfully');
  await state.terminal.save(name);
  await saveFacts(state, name);
  results.push({ mode: state.mode, name, status: 'passed' });
  process.stdout.write(`PASS ${state.mode}: ${name}\n`);
}

async function displayedSessionId(state, previousId) {
  await state.terminal.submit('/status');
  return waitFor('displayed Session identity', () => {
    const text = state.mode === 'ink' ? `${state.terminal.screen()}\n${state.terminal.rawText()}` : state.terminal.screen();
    const id = [...text.matchAll(/(?:Session ID:|(?:\bsession))\s+([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d{8}_\d{6}_[a-z0-9]+)/gi)].at(-1)?.[1];
    return id && id !== previousId ? id : undefined;
  });
}

async function checkStartup(state) {
  await waitFor('interactive ready', () => /acceptance-local|acceptance-model/.test(state.terminal.screen()), 45_000);
  // The banner follows the REPL's own connection, so this joins the Host it started rather than launching one.
  state.client = await connectHost(state.homeDir);
  state.originalSessionId = await displayedSessionId(state);
  assert.equal((await state.client.call('session.get', { sessionId: state.originalSessionId })).session.id, state.originalSessionId);
  assert.equal((await listSessions(state)).length, state.fixtureSessionId ? 1 : 0,
    'Unsubmitted startup drafts must not enter history');
  await observeSession(state, state.originalSessionId);
  await delay(1000);
  await assertSelectedSettings(state);
}

async function assertSelectedSettings(state) {
  const settings = await sessionSettings(state);
  assert.equal(settings.provider, 'acceptance-local');
  assert.equal(settings.model, 'acceptance-model');
  // v2 has no per-Session agentMode to check: AMA is the only mode a v2 Host runs.
  assert.ok(['none', 'off'].includes(settings.effort), 'Explicit effort off reaches Host');
  assert.equal(settings.permissionMode ?? 'accept-edits', 'accept-edits');
  assert.equal(settings.maxIter, 7);
}

// Work mode can change only before the session's first Run.
async function checkWorkModeBeforeFirstRun(state) {
  for (const mode of ['agent', 'script', 'coding']) {
    await state.terminal.submit(`/work-mode ${mode}`);
    await waitFor(`/work-mode ${mode} updates Host`, async () =>
      ((await sessionSettings(state)).workMode ?? 'coding') === mode);
    await delay(400);
  }
}

async function checkProviderCapabilities(state) {
  const selection = { provider: 'acceptance-local', model: 'acceptance-model' };
  const initialRequests = state.requests.length;
  assert.ok((await reasoningEfforts(state, selection)).includes('high'));
  assert.equal(state.requests.length, initialRequests, 'Capability discovery does not probe');
  await state.terminal.submit('/provider probe');
  await waitFor('Host records the rejection in its credential scope', async () => {
    const cache = JSON.parse(await readFile(path.join(state.homeDir, '.kodax', 'capability-cache.json'), 'utf8').catch(error => {
      if (error.code === 'ENOENT') return '{}'; throw error;
    }));
    return Object.entries(cache).some(([key, value]) => key.startsWith('acceptance-local/acceptance-model#') && value.rejected?.includes('high'));
  });
  assert.ok((await reasoningEfforts(state, selection)).includes('high'),
    'Unscoped catalog discovery must not apply one account\'s learned rejection to other accounts');
  await waitFor('probe result presented', () => state.terminal.screen().includes('rejections recorded'));
  const rejectedRequests = state.requests.filter(request => request.reasoning_effort === 'high').length;
  const beforeSecondProbe = state.requests.length;
  await state.terminal.submit('/provider probe');
  await waitFor('explicit second probe retests all candidates', () => state.requests.length >= beforeSecondProbe + 3);
  await waitFor('second probe has finished rendering', () =>
    (state.terminal.screen().match(/rejections recorded/g) ?? []).length === 2);
  assert.equal(state.requests.filter(request => request.reasoning_effort === 'high').length, rejectedRequests + 1,
    'An explicit probe must retest high; only normal generations use the learned rejection cache');
  await state.terminal.submit('/provider forget-capability acceptance-local/acceptance-model');
  await waitFor('Host clear receipt presented', () => state.terminal.screen().includes('Cleared Host learned capability'));
  assert.ok((await reasoningEfforts(state, selection)).includes('high'));
  const savedEffort = (await savedConfig(state)).effort;
  await updateSettings(state, state.sessionId, { effort: 'high' });
  await waitFor('explicit Host effort reaches the terminal view', () => state.view.settings.effort === 'high');
  await state.terminal.submit('ACCEPT_CAPABILITY');
  await waitFor('real execution recovers from effort rejection', () => state.terminal.screen().includes('END_ACCEPT_CAPABILITY'));
  assert.ok(received(state, 'ACCEPT_CAPABILITY').some(request => request.reasoning_effort === 'medium'));
  assert.ok(received(state, 'ACCEPT_CAPABILITY').some(request => request.reasoning_effort === 'high'),
    'The Worker inherits the explicit high effort before the provider rejects it');
  assert.equal((await savedConfig(state)).effort, savedEffort, 'Observed rejection must not overwrite user defaults');
  await updateSettings(state, state.sessionId, { effort: 'off' });
}

async function checkRepoIntelTrace(state) {
  const before = await sessionSettings(state);
  try {
    await state.terminal.submit('/repo-intel mode light');
    await waitFor('light mode observed', () => state.view.settings.repoIntelligenceMode === 'light');
    await state.terminal.submit('/repo-intel trace on');
    await waitFor('trace enabled', () => state.view.settings.repoIntelligenceTrace === true);
    // A continued trivial turn legitimately skips automatic repo work in AMA.
    // Request a real review so the existing module/impact preturn path runs.
    await state.terminal.submit('ACCEPT_REPO_TRACE Review the current repository structure and assess the impact of its changes.');
    await waitFor('trace-enabled reply', () => state.terminal.screen().includes('END_ACCEPT_REPO_TRACE'));
    await waitFor('real engine analysis trace displayed', () => state.terminal.screen().includes('[RepoIntel]')
      && state.view.items.some(item => /\[RepoIntel\] stage=(module|impact|preturn|task-snapshot)/.test(item.text)));
    await waitFor('trace round input ready', () => state.mode === 'ink'
      ? isInkPromptReady(state.terminal.screen()) : /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
    await waitFor('trace round settled', () => state.view.runs.every(run => !['accepted', 'queued', 'running'].includes(run.phase)));
    if (state.mode === 'ink') await delay(300); // Await the input handler as in check().
    const traceIds = () => state.view.items.filter(item => item.text.startsWith('[RepoIntel]')).map(item => item.id);
    const enabledIds = traceIds();
    await state.terminal.submit('/repo-intel trace off');
    await waitFor('trace disabled', () => state.view.settings.repoIntelligenceTrace === false);
    await state.terminal.submit('ACCEPT_TRACE_DISABLED Review the current repository structure and assess the impact of its changes.');
    await waitFor('trace-disabled reply', () => state.terminal.screen().includes('END_ACCEPT_TRACE_DISABLED'));
    assert.deepEqual(traceIds(), enabledIds, 'Disabled trace must not produce further display facts');
  } finally {
    const reset = { repoIntelligenceMode: before.repoIntelligenceMode ?? null,
      repoIntelligenceTrace: before.repoIntelligenceTrace ?? null };
    await updateSettings(state, state.sessionId, reset);
    await patchConfig(state, reset);
  }
}

async function checkHostSettingCommands(state) {
  const savedBefore = await savedConfig(state);
  const settingsBefore = await sessionSettings(state);
  for (const [command, expected] of [
    ['/model acceptance-local/acceptance-model', { provider: 'acceptance-local', model: 'acceptance-model' }],
    ['/effort low', { effort: 'low', reasoningMode: 'auto', thinking: true }],
    ['/reasoning auto', { reasoningMode: 'auto', thinking: true }],
    ['/repo-intel mode off', { repoIntelligenceMode: 'off' }],
    ['/repo-intel trace on', { repoIntelligenceTrace: true }],
  ]) {
    await state.terminal.submit(command);
    await waitFor(`Host saved ${command}`, async () => {
      const saved = await savedConfig(state);
      const settings = await sessionSettings(state);
      return Object.entries(expected).every(([key, value]) => saved[key] === value
        && (SESSION_RETIRED_SETTINGS.has(key) || settings[key] === value));
    });
    await delay(400);
  }
  assert.equal((await savedConfig(state)).effort, undefined);
  assert.equal((await sessionSettings(state)).effort, undefined);
  if (state.mode === 'ink') {
    state.terminal.child.write('\x14');
    await waitFor('Ctrl+T saved through Host', async () => (await savedConfig(state)).effort !== undefined);
    const saved = await savedConfig(state);
    assert.equal((await sessionSettings(state)).effort, saved.effort);
  }
  await delay(400);
  await state.terminal.submit('/thinking auto');
  await waitFor('effort reset settled', async () => (await savedConfig(state)).effort === undefined);
  await delay(400);
  await state.terminal.submit('/repo-intel trace off');
  await waitFor('trace off settled', async () => (await savedConfig(state)).repoIntelligenceTrace === false);
  await updateSettings(state, state.sessionId, { permissionMode: 'plan', effort: 'low' });
  await waitFor('plan mode selection observed', () => state.view.settings.permissionMode === 'plan' && state.view.settings.effort === 'low');
  await delay(400);
  await state.terminal.submit('/effort auto');
  await waitFor('plan effort override cleared', async () => (await sessionSettings(state)).effort === undefined);
  const keys = ['provider', 'model', 'effort', 'reasoningMode', 'thinking', 'permissionMode', 'repoIntelligenceMode', 'repoIntelligenceTrace'];
  await patchConfig(state, Object.fromEntries(keys.map(key => [key, savedBefore[key] ?? null])));
  await updateSettings(state, state.sessionId, Object.fromEntries(keys
    .filter(key => !SESSION_RETIRED_SETTINGS.has(key)).map(key => [key, settingsBefore[key] ?? null])));
}

async function checkHostExecutionControls(state) {
  for (const [command, field, value] of [
    ['/stall-log on', 'stallLog', true], ['/stall-log off', 'stallLog', false],
    ['/fallback acceptance-local', 'fallbackProviders', ['acceptance-local']], ['/fallback off', 'fallbackProviders', []],
  ]) {
    await state.terminal.submit(command);
    await waitFor(`Host applied ${command}`, async () => {
      const effective = await effectiveControl(state, field);
      return effective.applied && JSON.stringify(effective.value) === JSON.stringify(value);
    });
    await delay(400);
  }
}

async function checkHostSessionList(state) {
  const listed = await createSession(state, state.homeDir, 'HOST_LIST_ONLY');
  const other = await createSession(state, artifacts, 'OTHER_PROJECT_HIDDEN');
  try {
    await state.terminal.submit('/sessions');
    await waitFor('Host session list rendered', () => state.terminal.screen().includes('HOST_LIST_ONLY'));
    assert.ok(!state.terminal.screen().includes('OTHER_PROJECT_HIDDEN'));
  } finally { await deleteSession(state, listed.id); await deleteSession(state, other.id); }
}

async function checkHostSessionTransitions(state) {
  const target = await createSession(state, state.homeDir, 'HOST_LOAD_TARGET');
  await updateSettings(state, target.id, {
    provider: 'acceptance-local', model: 'acceptance-model', effort: 'none', maxIter: 13,
  });
  const settings = await sessionSettings(state, target.id);
  await state.terminal.submit(`/load ${target.id}`);
  await waitFor('target loaded', () => state.terminal.screen().includes(target.id));
  await delay(400);
  assert.deepEqual(await sessionSettings(state, target.id), settings);
  await observeSession(state, target.id);
  await updateSettings(state, target.id, { maxIter: 14 });
  await delay(500);
  assert.match(state.terminal.screen(), /Session loaded:/, 'Session switch feedback must survive a Host refresh');
  await state.terminal.submit('ACCEPT_LOADED_HISTORY');
  await waitFor('loaded response', () => state.terminal.screen().includes('END_ACCEPT_LOADED_HISTORY'));
  await waitFor('loaded run settled', () => state.view.runs.every(run => !['accepted', 'queued', 'running', 'waiting_user', 'waiting_agent'].includes(run.phase)));
  await waitFor('loaded prompt ready', () => state.mode === 'ink'
    ? isInkPromptReady(state.terminal.screen()) : /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  await delay(400);
  const lineage = await readLineage(state, target.id);
  const first = lineage.items.find(entry => entry.role === 'user');
  await state.terminal.submit(`/rewind ${first.id}`);
  await waitFor('rewind head', async () => {
    const current = await readLineage(state, target.id);
    let head = current.items.find(entry => entry.id === current.activeEntryId);
    while (head?.type === 'client_notice') head = current.items.find(entry => entry.id === head.parentId);
    return head?.id === first.id;
  });
  if (state.mode === 'ink') await waitFor('rewound history remains visible', () => state.terminal.screen().includes('ACCEPT_LOADED_HISTORY'));
  await delay(400);
  await state.terminal.submit('/tree');
  await waitFor('Host tree rendered', () => state.terminal.screen().includes(first.id.slice(0, 12)));
  await updateSettings(state, target.id, { maxIter: 13 });
  await delay(500);
  assert.match(state.terminal.screen(), /Session Tree:/, 'Tree command feedback must survive a Host refresh');
  state.terminal.dispose();
  await state.terminal.exit;
  state.terminal = openTerminal(state.homeDir, state.mode, ['--resume', target.id, '--repo-intelligence', 'full', '--repo-intelligence-trace']);
  await waitFor('resumed target ready', () => state.terminal.screen().includes(target.id), 45_000);
  await waitFor('explicit flags applied to existing Host', async () => {
    const updated = await sessionSettings(state, target.id);
    return updated.maxIter === 7 && updated.repoIntelligenceMode === 'full' && updated.repoIntelligenceTrace === true;
  });
}

async function checkSettings(state) {
  await state.terminal.submit('/work-mode agent');
  await waitFor('work mode change after the first Run is refused', () => state.terminal.screen().includes('Work mode is fixed after the first run'));
  assert.equal((await sessionSettings(state)).workMode, 'coding');
  // Read complete labels here; narrow/resize rendering is exercised separately.
  if (state.mode === 'ink') await state.terminal.resize(220, 32);
  // Runs have settled in this session, so work mode is locked; switching is tested in checkHostSettingCommands.
  const lockedMode = (await sessionSettings(state)).workMode ?? 'coding';
  await state.terminal.submit(`/work-mode ${lockedMode === 'agent' ? 'coding' : 'agent'}`);
  await waitFor('locked work mode notice', () => state.terminal.screen().includes('Work mode is fixed after the first run'));
  assert.equal((await sessionSettings(state)).workMode ?? 'coding', lockedMode);
  for (const [command, field, expected] of [
    ['/mode plan', 'permissionMode', 'plan'], ['/mode accept-edits', 'permissionMode', 'accept-edits'],
  ]) {
    await state.terminal.submit(command);
    await waitFor(`${command} updates Host`, async () =>
      (await sessionSettings(state))[field] === expected);
    await delay(250);
  }
  await updateSettings(state, state.sessionId, { model: 'peer-model', permissionMode: 'plan' });
  if (state.mode === 'ink') {
    await waitFor('other client settings reach the REPL footer', () => {
      const footer = state.terminal.screen().split('\n').slice(-2).join('\n');
      return footer.includes('peer-model') && /plan/i.test(footer);
    });
  } else {
    await state.terminal.submit('/status');
    await waitFor('other client settings reach classic status', () => {
      const screen = state.terminal.screen();
      return screen.includes('peer-model') && /Permission:\s+plan/.test(screen);
    });
  }
  await delay(500);
  const peerSettings = await sessionSettings(state);
  assert.equal(peerSettings.model, 'peer-model', 'Rendering must not write stale model settings back');
  assert.equal(peerSettings.permissionMode, 'plan', 'Rendering must not write stale permission settings back');
  // /mode also saves the user's default; remove that fixture default to exercise unset policy.
  const configPath = path.join(state.homeDir, '.kodax', 'config.json');
  const profileConfig = JSON.parse(await readFile(configPath, 'utf8'));
  delete profileConfig.permissionMode;
  await writeFile(configPath, JSON.stringify(profileConfig));
  await hostCommand(state.client, 'config.reload', {});
  await updateSettings(state, state.sessionId, { permissionMode: null });
  await waitFor('Host view resolves the built-in permission default', () => state.view.settings.permissionMode === 'accept-edits');
  if (state.mode === 'classic') await state.terminal.submit('/status');
  await waitFor('cleared permission displays the effective Host default', () => {
    const screen = state.terminal.screen();
    return state.mode === 'ink' ? /accept-edits|Edits/i.test(screen.split('\n').slice(-2).join('\n'))
      : /Permission:\s+accept-edits/.test(screen);
  });
  assert.equal((await sessionSettings(state)).permissionMode, undefined);
  await patchConfig(state, { permissionMode: 'accept-edits' });
  await waitFor('Host view resolves the profile permission', () => state.view.settings.permissionMode === 'accept-edits');
  if (state.mode === 'classic') await state.terminal.submit('/status');
  await waitFor('profile permission becomes the effective Host selection', () => {
    const screen = state.terminal.screen();
    return state.mode === 'ink' ? /accept-edits|Edits/i.test(screen.split('\n').slice(-2).join('\n'))
      : /Permission:\s+accept-edits/.test(screen);
  });
  assert.equal((await sessionSettings(state)).permissionMode, undefined,
    'Displaying profile defaults must not persist a Session override');
  await state.terminal.submit('/model /acceptance-model');
  await waitFor('explicit old model selection reaches Host', async () =>
    (await sessionSettings(state)).model === 'acceptance-model');
  await state.terminal.submit('/mode accept-edits');
  await waitFor('explicit permission selection reaches Host', async () =>
    (await sessionSettings(state)).permissionMode === 'accept-edits');
  await assertSelectedSettings(state);
  if (state.mode === 'ink') await state.terminal.resize(110, 32);
}

async function checkPrompt(state) {
  await state.terminal.submit('ACCEPT_HELLO');
  await waitFor('model received prompt', () => received(state, 'ACCEPT_HELLO').length === 1);
  await waitFor('terminal final reply', () => state.terminal.screen().includes('END_ACCEPT_HELLO'));
  assert.equal((await listSessions(state)).length, 1);
  await waitFor('Host saved assistant', () => state.view.items.some(item => item.text.includes('END_ACCEPT_HELLO')));
  if (state.mode === 'ink') {
    for (let sample = 0; sample < 30; sample += 1) {
      assert.ok(state.terminal.screen().split('\n')
        .filter(line => stripTuiLineChrome(line) === 'BEGIN_ACCEPT_HELLO END_ACCEPT_HELLO').length <= 1,
      'The completed reply must not be appended again by the local UI');
      await delay(50);
    }
    const lines = state.terminal.screen().split('\n').map(stripTuiLineChrome);
    assert.equal(lines.filter(line => line === 'ACCEPT_HELLO').length, 1, 'One input must render once');
    assert.equal(lines.filter(line => line === 'BEGIN_ACCEPT_HELLO END_ACCEPT_HELLO').length, 1,
      'One assistant reply must render once after persistence');
    const screen = state.terminal.screen();
    assert.ok(Number.isInteger(state.view.parentContextTokens));
    assert.ok(screen.includes(`${state.view.parentContextTokens} / 66k`) || screen.includes(`${state.view.parentContextTokens}/65.5k`),
      'Idle AMA chrome must show the current parent context against the configured window');
    assert.ok(screen.includes('↓10') || (screen.includes('50→10') && screen.includes('(60)')), 'Run summary must show output token usage');
    assert.equal((await sessionSettings(state)).maxIter, 7);
    assert.ok(!screen.includes('1/7'), 'Idle AMA must not show the retired SA iteration counter');
  }
}

async function checkAmaPresentation(state) {
  await state.terminal.submit('/agent-mode ama');
  await waitFor('AMA selection acknowledged', () => state.terminal.screen().includes('Agent mode: AMA'));
  await delay(300);
  await state.terminal.submit('ACCEPT_HOLD_AMA');
  await waitFor('AMA streaming reply', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_AMA'));
  await delay(300);
  assert.equal(state.terminal.screen().split('\n').filter(line => stripTuiLineChrome(line) === 'ACCEPT_HOLD_AMA').length, 1,
    'AMA must display the submitted user query exactly once');
  assert.equal(received(state, 'ACCEPT_HOLD_AMA')[0].messages
    .filter(message => message.role === 'user' && message.content === 'ACCEPT_HOLD_AMA').length, 1,
  'The provider must receive one canonical AMA query');
  assert.ok(!state.terminal.screen().includes('AMA Worker - Worker analyzing task'),
    'Transient AMA status must not be an extra transcript row');
  state.pending.get('ACCEPT_HOLD_AMA')();
  await waitFor('AMA completed', () => state.view.runs.every(run => run.phase === 'completed'));
  await waitFor('AMA input ready', () => isInkPromptReady(state.terminal.screen()));
  const screen = state.terminal.screen();
  assert.ok(screen.indexOf('BEGIN_ACCEPT_HELLO END_ACCEPT_HELLO') < screen.indexOf('ACCEPT_HOLD_AMA'),
    'The previous answer must remain before the next user query');
  await state.terminal.submit('/work-mode coding');
  await waitFor('Coding selection', async () => (await sessionSettings(state)).workMode === 'coding');
}

async function checkToolPresentation(state) {
  await state.terminal.submit('/agent-mode ama');
  await waitFor('AMA tool selection acknowledged', () => state.terminal.screen().includes('Agent mode: AMA'));
  await delay(300);
  await state.terminal.submit('ACCEPT_TOOL');
  const started = await waitFor('tool completion or permission request', () => {
    const approval = state.view.interactions.find(interaction =>
      interaction.kind === 'permission' && interaction.request?.toolCallId === 'acceptance-bash');
    if (approval) return { approval };
    if (state.terminal.screen().includes('END_ACCEPT_TOOL')) return { completed: true };
  });
  if (started.approval) {
    assert.ok(started.approval.request.inputPreview.includes('echo ACCEPT_TOOL_RESULT'));
    await waitFor('tool permission prompt', () => state.terminal.screen().includes('Execute bash command?'));
    await state.terminal.type('y');
  }
  await waitFor('tool round completed', () => state.terminal.screen().includes('END_ACCEPT_TOOL'));
  await waitFor('tool summary preserves command', () => /(?:cmd=|Ran )echo ACCEPT_TOOL_RESULT/.test(state.terminal.screen()));
  const tool = state.view.items.find(item => item.tool?.callId === 'acceptance-bash');
  assert.equal(tool?.tool.status, 'success');
  assert.ok(tool.text.includes('ACCEPT_TOOL_RESULT'), 'The real tool output must reach the Host view');
  await waitFor('AMA tool round settled', () => state.view.runs.every(run => run.phase === 'completed'));
  assert.equal(state.view.items.filter(item => item.type === 'user' && item.text === 'ACCEPT_TOOL').length, 1);
  assert.equal(state.view.items.filter(item => item.type === 'assistant' && item.text.includes('END_ACCEPT_TOOL')).length, 1);
  await waitFor('AMA tool input ready', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('/work-mode coding');
  await waitFor('Coding selection after tool', async () => (await sessionSettings(state)).workMode === 'coding');
}

async function checkLongInput(state) {
  const payload = state.mode === 'ink'
    ? 'ACCEPT_LONG\n' + 'This line must reach the model intact.\n'.repeat(170) + 'LONG_INPUT_TAIL'
    : 'ACCEPT_LONG\n' + 'Complete original text. '.repeat(130) + '\n' + 'More original text. '.repeat(150) + '\nLONG_INPUT_TAIL';
  if (state.mode === 'ink') {
    await state.terminal.type('\x1b[200~' + payload + '\x1b[201~');
    await delay(1000); // Product paste cooldown must finish before Enter.
    assert.equal(received(state, 'ACCEPT_LONG').length, 0, 'Paste must not submit itself');
    await state.terminal.type('\r');
  } else {
    const lines = payload.split('\n');
    for (const line of lines.slice(0, -1)) {
      await typeClassicLine(state, line + '\\');
      await waitFor('continuation prompt', () => /^\.\.\.\s*$/.test(state.terminal.cursorLine()));
    }
    assert.equal(received(state, 'ACCEPT_LONG').length, 0, 'Continuation must not submit an incomplete input');
    await typeClassicLine(state, lines.at(-1));
  }
  await waitFor('long input reply', () => state.terminal.screen().includes('END_ACCEPT_LONG'));
  assert.equal(received(state, 'ACCEPT_LONG').length, 1);
  const text = lastUserText(received(state, 'ACCEPT_LONG')[0].messages);
  assert.ok(text.replaceAll('\r\n', '\n').includes(payload), 'Model must receive the complete original paste');
}

async function typeClassicLine(state, text) {
  // Readline echoes each character; pace large lines so its console writes settle.
  for (let offset = 0; offset < text.length; offset += 100) {
    state.terminal.child.write(text.slice(offset, offset + 100));
    await delay(20);
  }
  await waitFor('readline text echoed', () => state.terminal.cursorLine().endsWith(text.slice(-30)));
  await state.terminal.type('\r');
}

async function checkQuestion(state) {
  await patchConfig(state, { permissionMode: null });
  await updateSettings(state, state.sessionId, { permissionMode: null });
  await waitFor('question uses the effective Host default', () => state.view.settings.permissionMode === 'accept-edits');
  await state.terminal.submit('ACCEPT_QUESTION');
  await waitFor('Host interaction', () => state.view.interactions.length === 1);
  assert.equal(state.view.interactions[0].kind, 'question', 'Unset product permissions must not add an approval before AskUser');
  await waitFor('terminal question dialog', () => state.terminal.screen().includes('Which acceptance option?'));
  if (state.mode === 'ink') {
    await state.terminal.type('\x1b[B');
    await state.terminal.type('\r');
  } else {
    await waitFor('classic choice prompt', () => state.terminal.screen().includes('Choice (number'));
    await state.terminal.submit('2');
  }
  await waitFor('question answer response', () => state.terminal.screen().includes('END_ACCEPT_QUESTION'));
  const answer = received(state, 'ACCEPT_QUESTION').at(-1).messages.filter(message => message.role === 'tool').at(-1);
  assert.ok(answer?.content.includes('beta'), 'Keyboard selection must return Beta to the model');
  await waitFor('interaction removed', () => state.view.interactions.length === 0);
}

async function checkQueue(state) {
  await state.terminal.submit('ACCEPT_HOLD_QUEUE');
  await waitFor('stream visible before completion', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_QUEUE'));
  await state.terminal.submit('ACCEPT_WITHDRAW');
  await waitFor('Host queued input', () => state.view.queue.length === 1);
  const inputId = state.view.queue[0].id;
  assert.equal(received(state, 'ACCEPT_WITHDRAW').length, 0);
  await state.terminal.type('\x1b[A');
  await waitFor('Host confirms withdrawal', async () =>
    (await state.client.call('input.get', { sessionId: state.sessionId, inputId })).input.state === 'withdrawn');
  await waitFor('withdrawn text restored in editor', () => /^[│\s]*>.*ACCEPT_WITHDRAW/m.test(state.terminal.screen()));
  await state.terminal.type('\x05'); // Ctrl+E moves to the end of the restored draft.
  await state.terminal.type('_EDITED');
  await state.terminal.type('\r');
  await waitFor('edited input requeued', () => state.view.queue.some(input => input.text.includes('ACCEPT_WITHDRAW_EDITED')));
  state.pending.get('ACCEPT_HOLD_QUEUE')();
  await waitFor('edited input executed', () => state.terminal.screen().includes('END_ACCEPT_WITHDRAW_EDITED'));
  assert.equal(received(state, 'ACCEPT_WITHDRAW').length, 1, 'Withdrawn original must never execute');
}

async function checkExternalRunStop(state) {
  const peer = await connectHost(state.homeDir);
  let runId;
  try {
    const accepted = await peer.call('input.submit', { sessionId: state.sessionId,
      requestId: `external-stop-${state.mode}`, text: 'ACCEPT_HOLD_EXTERNAL_STOP' });
    runId = accepted.input.runId;
    assert.ok(runId, 'The second Client must receive an accepted Run');
    await waitFor('external Run displayed', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_EXTERNAL_STOP'));
    await state.terminal.type('\x03');
    await waitFor('external Run stopped by keyboard', async () => {
      const run = await readRun(peer, runId);
      return run.phase === 'interrupted' && run.stop?.confirmed === true;
    });
    assert.equal(received(state, 'ACCEPT_HOLD_EXTERNAL_STOP').length, 1);
    await waitFor('external Stop input ready', () => state.mode === 'ink'
      ? isInkPromptReady(state.terminal.screen()) : /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
    if (state.mode === 'ink') await delay(300);
    await state.terminal.submit('ACCEPT_AFTER_EXTERNAL_STOP');
    await waitFor('input after external Stop', () => state.terminal.screen().includes('END_ACCEPT_AFTER_EXTERNAL_STOP'));
    assert.equal(received(state, 'ACCEPT_AFTER_EXTERNAL_STOP').length, 1);
  } finally {
    try {
      if (runId) { await hostCommand(peer, 'run.stop', { runId }); await awaitRun(peer, runId); }
    } finally { peer.close(); }
  }
}

async function checkStop(state) {
  await state.terminal.submit('ACCEPT_HOLD_STOP');
  await waitFor('stop target stream', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_STOP'));
  const runId = state.view.activity?.runId;
  assert.ok(runId);
  await state.terminal.type('\x03');
  await waitFor('Run cancellation', async () => {
    const run = await readRun(state.client, runId);
    assert.notEqual(run.phase, 'failed', `Ctrl+C must cancel, not fail: ${JSON.stringify(run)}`);
    return run.phase === 'interrupted' && run.stop?.confirmed === true && run.outcome?.status === 'interrupted';
  });
  if (state.mode === 'classic') await waitFor('readline ready after stop', () => /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  await state.terminal.submit('ACCEPT_AFTER_STOP');
  await waitFor('next prompt after stop', () => state.terminal.screen().includes('END_ACCEPT_AFTER_STOP'));
  assert.equal(received(state, 'ACCEPT_AFTER_STOP').length, 1);
  const stoppedInput = state.view.items.findIndex(item => item.type === 'user' && item.text === 'ACCEPT_HOLD_STOP');
  const stoppedOutput = state.view.items.findIndex(item => item.type === 'assistant' && item.text === 'BEGIN_ACCEPT_HOLD_STOP');
  assert.ok(stoppedInput >= 0 && stoppedOutput > stoppedInput,
    'The interrupted reply must remain after its user input in the shared Host view');
  if (state.mode === 'ink') assert.ok(state.terminal.screen().split('\n')
    .filter(line => stripTuiLineChrome(line) === 'ACCEPT_HOLD_STOP').length <= 1,
  'Stopping must not leave duplicate query rows in the terminal');
}

async function checkSideChat(state) {
  await writeFile(path.join(state.homeDir, 'boundary.txt'), 'BOUNDARY_TOOL_COMPLETED');
  await state.terminal.submit('ACCEPT_BOUNDARY_HOLD');
  await waitFor('parent streaming', () => state.pending.has('boundary-tool'));
  const parentRunId = await waitFor('parent Run identity', () => state.view.runs.find(run => run.phase === 'running')?.id);
  try {
    await state.terminal.submit('/btw ACCEPT_SIDE_PRIVATE');
    await waitFor('first private answer in side panel', () => state.terminal.screen().includes('END_ACCEPT_SIDE_PRIVATE'));
    await state.terminal.submit('ACCEPT_SIDE_FOLLOWUP');
    await waitFor('second private answer', () => state.terminal.screen().includes('END_ACCEPT_SIDE_FOLLOWUP'));
    const follow = state.requests.find(r => lastUserText(r.messages) === 'ACCEPT_SIDE_FOLLOWUP');
    assert.ok(JSON.stringify(follow.messages).includes('END_ACCEPT_SIDE_PRIVATE'));
    await state.terminal.submit('ACCEPT_SIDE_SEND');
    await waitFor('side agent reports the delivery', () => state.terminal.screen().includes('END_ACCEPT_SIDE_SEND'));
    await waitFor('the send_to_parent row gives way to its receipt', () => state.terminal.screen().includes('To parent (')
      && !state.terminal.screen().includes('send_to_parent'));
    await waitFor('parent observer sees only the selected queued report', () =>
      state.view.items.some(item => item.text === 'From side chat (queued): Selected conclusion B'));
    assert.equal((await readRun(state.client, parentRunId)).phase, 'running');
    await state.terminal.submit('/side');
    await waitFor('parent focus restored', () => !state.terminal.screen().includes('/side to return'));
  } finally {
    state.pending.get('boundary-tool')?.();
  }
  await waitFor('selected side message reaches the parent provider', () => state.requests.some(r =>
    !r.tools?.some(t => t.function?.name === 'send_to_parent') && lastUserText(r.messages).includes('Selected conclusion B')));
  const parentRequest = state.requests.find(r => lastUserText(r.messages).includes('Selected conclusion B'));
  assert.ok(!JSON.stringify(parentRequest.messages).includes('ACCEPT_SIDE_PRIVATE'));
  await waitFor('original parent run completion', async () => (await readRun(state.client, parentRunId)).phase === 'completed');
  await waitFor('parent delivery receipt', () => state.view.items.some(item => item.text === 'From side chat (delivered): Selected conclusion B'));
  assert.ok(!JSON.stringify(state.view.items).includes('ACCEPT_SIDE_FOLLOWUP'));
}

// An idle parent: the side panel opens on its own, Esc closes it, and the parent never starts a Run.
async function checkSideChatIdleParent(state) {
  const parentRuns = () => state.view.runs.length;
  const before = parentRuns();
  await state.terminal.submit('/btw ACCEPT_SIDE_IDLE');
  await waitFor('idle-parent side answer', () => state.terminal.screen().includes('END_ACCEPT_SIDE_IDLE'));
  assert.ok(state.terminal.screen().includes('/side to return'));
  // While the Run is still finishing, Esc stops it instead of closing the panel.
  await waitFor('side Run finished', () => !state.terminal.screen().includes('Side agent running'));
  await state.terminal.type('');
  await waitFor('Esc closes an idle side panel', () => !state.terminal.screen().includes('/side to return'));
  assert.equal(parentRuns(), before, 'Opening and closing a side chat must not start a parent Run');
  await state.terminal.submit('/side');
  await waitFor('side chat reopens with its history', () => state.terminal.screen().includes('END_ACCEPT_SIDE_IDLE'));
  await state.terminal.submit('/side');
  await waitFor('parent focus restored again', () => !state.terminal.screen().includes('/side to return'));
}

// The parent footer shows the side chat's status without touching the parent transcript or provider
// requests, and /side end discards the chat so the next /side starts from a new one.
async function checkSideChatMarkerAndEnd(state) {
  const sideRequests = () => state.requests.filter(r => JSON.stringify(r.messages).includes('ACCEPT_SIDE_'));
  await state.terminal.submit('/btw ACCEPT_SIDE_HOLD');
  await waitFor('held side reply streaming', () => state.terminal.screen().includes('BEGIN_ACCEPT_SIDE_HOLD'));
  await state.terminal.submit('/side');
  await waitFor('panel closed while the side Run continues', () => !state.terminal.screen().includes('/side to return'));
  await waitFor('running marker in the parent footer', () => state.terminal.screen().includes('Side chat: running'));
  state.pending.get('ACCEPT_SIDE_HOLD')();
  await waitFor('new reply marker in the parent footer', () => state.terminal.screen().includes('Side chat: new reply'));
  assert.ok(!JSON.stringify(state.view.items).includes('Side chat: '), 'The marker must stay out of the parent transcript');
  assert.ok(!state.requests.some(r => JSON.stringify(r.messages).includes('Side chat: ')), 'The marker must stay out of model requests');
  await state.terminal.submit('/side');
  await waitFor('panel reopened', () => state.terminal.screen().includes('/side to return'));
  await waitFor('reply visible after reopening', () => state.terminal.screen().includes('END_ACCEPT_SIDE_HOLD'));
  await state.terminal.submit('/side end');
  await waitFor('side chat ended from its panel', () => !state.terminal.screen().includes('/side to return'));
  await state.terminal.submit('/side ACCEPT_SIDE_AFTER_END');
  await waitFor('answer from the new side chat', () => state.terminal.screen().includes('END_ACCEPT_SIDE_AFTER_END'));
  const fresh = sideRequests().find(r => JSON.stringify(r.messages).includes('ACCEPT_SIDE_AFTER_END'));
  assert.ok(!JSON.stringify(fresh.messages).includes('END_ACCEPT_SIDE_HOLD'), 'A new side chat must not inherit the ended one');
  await waitFor('side Run finished', () => !state.terminal.screen().includes('Side agent running'));
  await state.terminal.submit('/side');
  await waitFor('parent focus restored', () => !state.terminal.screen().includes('/side to return'));
  await state.terminal.submit('/side end');
  await state.terminal.submit('/side end');
  await waitFor('nothing left to end', () => state.terminal.screen().includes('There is no side chat to end.'));
}

async function checkQueueModelBoundary(state) {
  assert.equal(state.mode, 'ink', 'Busy keyboard queue admission is an Ink interaction');
  // The standalone entry has not run the wide settings check used by the full suite.
  await state.terminal.resize(160, 32);
  // A v2 Host runs every Session in AMA; wait for the resized prompt to settle.
  await waitFor('resized Ink prompt ready', () => isInkPromptReady(state.terminal.screen()));
  await writeFile(path.join(state.homeDir, 'boundary.txt'), 'BOUNDARY_TOOL_COMPLETED\n');
  const boundaryRequests = () => state.requests.filter(request =>
    /^ACCEPT_BOUNDARY_(HOLD|NEXT)\b/.test(lastUserText(request.messages)));
  const beforeRequests = boundaryRequests().length;
  await state.terminal.submit('ACCEPT_BOUNDARY_HOLD');
  await waitFor('initial boundary response remains streaming', () => state.terminal.screen().includes('BEGIN_ACCEPT_BOUNDARY_HOLD'));
  const runId = await waitFor('initial boundary Run identity', () => state.view.runs.find(run => run.phase === 'running')?.id);
  await state.terminal.submit('ACCEPT_BOUNDARY_NEXT');
  const queued = await waitFor('busy keyboard input reaches the Host queue', () =>
    state.view.queue.find(input => input.text === 'ACCEPT_BOUNDARY_NEXT'));
  await waitFor('the terminal displays the queued input', () => /(?:\[1\/1\]|❯)\s+ACCEPT_BOUNDARY_NEXT/.test(state.terminal.screen())
    && state.terminal.screen().includes('↑ pull all into editor'));
  assert.equal(boundaryRequests().length, beforeRequests + 1, 'The first provider response must still be held');
  state.pending.get('boundary-tool')();
  const secondRequest = await waitFor('same Run reaches the provider again after its tool', () => boundaryRequests()[beforeRequests + 1]);
  await state.terminal.save('queue-model-boundary');
  await saveFacts(state, 'queue-model-boundary');
  const userMessages = secondRequest.messages.filter(message => message.role === 'user');
  assert.equal((JSON.stringify(userMessages).match(/ACCEPT_BOUNDARY_NEXT/g) ?? []).length, 1,
    'Queued keyboard input must reach the next provider call, before the current Run ends');
  await waitFor('consumed input leaves the Host queue while the response is held', () =>
    !state.view.queue.some(input => input.id === queued.id));
  assert.equal((await readRun(state.client, runId)).phase, 'running', 'The original Run must still own the held response');
  assert.equal(state.view.runs.find(run => run.phase === 'running')?.id, runId,
    'Consuming the queued input must not require starting a continuation Run');
  await waitFor('next provider response streams through the same terminal', () =>
    state.terminal.screen().includes('BEGIN_ACCEPT_BOUNDARY_NEXT'));
  await waitFor('the terminal removes its consumed queue row', () =>
    !state.terminal.screen().includes('[1/1] ACCEPT_BOUNDARY_NEXT')
      && !state.terminal.screen().includes('↑ pull all into editor'));
  await waitFor('AMA keeps the consumed query body in ordinary history', () =>
    state.terminal.screen().split('\n').some(line => stripTuiLineChrome(line) === 'ACCEPT_BOUNDARY_NEXT'));
  await state.terminal.save('queue-model-boundary-consumed');
  await saveFacts(state, 'queue-model-boundary-consumed');
  state.pending.get('ACCEPT_BOUNDARY_NEXT')();
  await waitFor('original boundary Run completes', async () => (await readRun(state.client, runId)).phase === 'completed');
}

async function checkFrozenHistory(state) {
  await state.terminal.submit('ACCEPT_HOLD_HISTORY');
  await waitFor('history test streaming', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_HISTORY'));
  await state.terminal.type('\x0f'); // Ctrl+O opens transcript mode.
  await state.terminal.type('\x06'); // Ctrl+F searches the saved conversation.
  await waitFor('search editor ready', () => state.terminal.screen().includes('Type to search transcript'));
  await state.terminal.type('BEGIN_ACCEPT_HELLO');
  await waitFor('search text displayed', () => state.terminal.screen().includes('BEGIN_ACCEPT_HELLO'));
  await delay(500);
  await state.terminal.save('history-search-query');
  await state.terminal.type('\r');
  await waitFor('old conversation visible', () => state.terminal.screen().includes('BEGIN_ACCEPT_HELLO'));
  await state.terminal.save('history-before-live-update');
  state.pending.get('ACCEPT_HOLD_HISTORY')();
  await waitFor('Host receives new content while browsing', () =>
    state.view.items.some(item => item.text.includes('END_ACCEPT_HOLD_HISTORY')));
  await delay(500);
  await waitFor('Live output must not displace the selected old conversation', () =>
    state.terminal.screen().includes('BEGIN_ACCEPT_HELLO'));
  assert.ok(!state.terminal.screen().includes('END_ACCEPT_HOLD_HISTORY'), 'Browsing must preserve its frozen content');
  await state.terminal.type('\x0f');
  await waitFor('return to live display', () => state.terminal.screen().includes('END_ACCEPT_HOLD_HISTORY'));
}

async function checkNewSession(state) {
  await state.terminal.submit('/new');
  if (state.mode === 'ink') {
    await waitFor('new-session confirmation', () => state.terminal.screen().includes('Start a new session?'));
    assert.equal((await listSessions(state)).length, 1, 'Confirmation must precede creation');
    await state.terminal.type('y');
  }
  const nextId = await displayedSessionId(state, state.originalSessionId);
  assert.equal((await state.client.call('session.get', { sessionId: nextId })).session.id, nextId);
  assert.equal((await listSessions(state)).length, 1, 'Unsubmitted /new drafts must not enter history');
  await observeSession(state, nextId);
  await waitFor('new-session terminal ready', () => state.mode === 'ink'
    ? isInkPromptReady(state.terminal.screen())
    : /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  assert.ok(!state.view.items.some(item => item.type === 'user'), 'New Host view must be empty before input');
  await delay(300);
  await assertSelectedSettings(state);
  await state.terminal.submit('ACCEPT_FRESH');
  await waitFor('fresh-session response', () => state.terminal.screen().includes('END_ACCEPT_FRESH'));
  const request = received(state, 'ACCEPT_FRESH')[0];
  const userTexts = request.messages.filter(message => message.role === 'user')
    .map(message => lastUserText([message]));
  assert.equal(userTexts.length, 2, 'A fresh AMA request contains its managed envelope and one real user prompt');
  assert.match(userTexts[0], /^=== Managed Run Context ===[\s\S]*=== End Managed Run Context ===$/);
  assert.equal(userTexts[1], 'ACCEPT_FRESH', 'New session must contain the submitted prompt exactly once');
  assert.ok(!request.messages.some(message => ['assistant', 'tool'].includes(message.role)),
    'A fresh request must not inherit assistant responses or tool results');
  assert.ok(!JSON.stringify(request.messages).includes('ACCEPT_HELLO'), 'New session must exclude previous conversation');
  assert.equal((await listSessions(state)).length, 2, 'Previous session must remain saved');
  await waitFor('new Host assistant', () => state.view.items.some(item => item.text.includes('END_ACCEPT_FRESH')));
}

async function checkTranscriptKeys(state) {
  await state.terminal.submit('ACCEPT_HOLD_TRANSCRIPT');
  await waitFor('live reply', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TRANSCRIPT'));
  await state.terminal.type('UNSUBMITTED_DRAFT');
  await state.terminal.type('\x0f');
  await waitFor('transcript mode', () => state.terminal.screen().includes('Ctrl+E show all'));
  state.pending.get('grow')();
  await waitFor('Host grows after snapshot', () => state.view.items.some(item => item.text.includes('LATE_AFTER_FREEZE_MARKER')));
  await state.terminal.type('\x1b[D');
  await state.terminal.type('v');
  await delay(600);
  await state.terminal.type('G');
  assert.ok(!state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER'),
    'Expanding a single item must preserve the captured content boundary');
  await state.terminal.type('\x05');
  await waitFor('Ctrl+E expands complete history', () => state.terminal.screen().includes('Ctrl+E collapse'), 5000);
  await waitFor('complete saved history loaded', () => state.terminal.screen().includes('Showing complete saved history'), 5000);
  await state.terminal.save('ctrl-e-expanded');
  assert.ok(state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TRANSCRIPT'), 'Ctrl+E must retain the frozen in-flight reply');
  await state.terminal.type('q');
  await waitFor('draft restored', () => /^[│\s]*>.*UNSUBMITTED_DRAFT/m.test(state.terminal.screen()));
  await state.terminal.type('\x0f');
  await state.terminal.type('/');
  await waitFor('slash opens search', () => state.terminal.screen().includes('Type to search transcript'), 5000);
  await state.terminal.type('EARLY_FROZEN_MARKER');
  await waitFor('frozen reply searchable', () => state.terminal.screen().includes('1/1'), 5000);
  await state.terminal.type('\r');
  await waitFor('search submits selected match', () => !state.terminal.screen().includes('Type to search transcript'));
  await state.terminal.type('q');
  await waitFor('draft restored after search', () => /^[│\s]*>.*UNSUBMITTED_DRAFT/m.test(state.terminal.screen()));
  await state.terminal.type('\x05'); // Prompt Ctrl+E moves to the end of the restored draft.
  await state.terminal.type('\x15');
  state.pending.get('ACCEPT_HOLD_TRANSCRIPT')();
}

async function checkPromptScroll(state) {
  for (let index = 0; index < 24; index += 1) {
    await appendNotice(state, `PROMPT_SCROLL_${index}`);
  }
  await waitFor('ordinary prompt reaches latest notice', () => state.terminal.screen().includes('PROMPT_SCROLL_23'));
  await state.terminal.type('UNSUBMITTED_SCROLL_DRAFT');
  const before = state.terminal.screen();
  await state.terminal.type('\x1b[<64;20;8M');
  await waitFor('ordinary prompt wheel moves history', () => {
    const screen = state.terminal.screen();
    return screen !== before && !screen.includes('PROMPT_SCROLL_23');
  }, 5000);
  assert.ok(!state.terminal.screen().includes('Ctrl+E show all'), 'Wheel scrolling must stay in ordinary prompt mode');
  await state.terminal.type('\x1b[5~');
  await waitFor('ordinary prompt page up reaches older history', () => state.terminal.screen().includes('PROMPT_SCROLL_0'), 5000);
  for (let tick = 0; tick < 40; tick += 1) await state.terminal.type('\x1b[<65;20;8M');
  await waitFor('wheel down returns to latest without End', () => state.terminal.screen().includes('PROMPT_SCROLL_23'), 5000);
  await state.terminal.type('\x1b[F');
  await waitFor('ordinary prompt returns to latest', () => state.terminal.screen().includes('PROMPT_SCROLL_23'), 5000);
  assert.ok(state.terminal.screen().includes('UNSUBMITTED_SCROLL_DRAFT'), 'History scrolling must preserve the draft');
  await state.terminal.type('\x15');
}

async function seedStreamingScrollHistory(state) {
  const { FileSessionStorage } = await import('../dist/sdk-repl.js');
  const storage = new FileSessionStorage({ sessionsDir: path.join(state.homeDir, '.kodax', 'sessions'),
    configHome: path.join(state.homeDir, '.kodax') });
  state.fixtureSessionId = '20261017_000000_scrollprobe';
  await storage.save(state.fixtureSessionId, { title: 'Streaming scroll fixture', gitRoot: state.homeDir,
    messages: Array.from({ length: 90 }, (_, index) => [
      { role: 'user', inputId: `query-${index}`, content: `SAVED_QUERY_${index}`, timestamp: '2026-10-16T00:00:00.000Z' },
      { role: 'assistant', outputId: `reply-${index}`, content: `SAVED_REPLY_${index}\n${'Saved history body '.repeat(25)}`,
        timestamp: '2026-10-16T00:00:01.000Z' },
    ]).flat() });
}

async function checkStreamingPromptScroll(state) {
  await state.terminal.submit('ACCEPT_HOLD_TRANSCRIPT');
  await waitFor('streaming scroll reply', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TRANSCRIPT'));
  const grow = setInterval(() => state.pending.get('grow')?.(), 60);
  const frames = [];
  let reached = false;
  try {
    for (let tick = 0; tick < 240; tick += 1) {
      state.terminal.child.write('\x1b[<64;20;8M');
      await delay(35);
      const screen = state.terminal.screen();
      const queries = [...screen.matchAll(/SAVED_QUERY_(\d+)/g)].map(match => Number(match[1]));
      const banner = screen.includes('AI Coding Agent');
      frames.push({ tick, queries, banner });
      reached = queries.includes(0);
      assert.ok(!banner || queries.length === 0 || reached,
        'Paging must not flash the session banner at the start of an intermediate saved page');
      if (reached) break;
    }
    assert.ok(reached, 'Mouse wheel must reach the original saved query while output continues');
    const body = state.terminal.screen().split('\n').slice(0, 20).join('\n');
    await delay(500);
    assert.equal(state.terminal.screen().split('\n').slice(0, 20).join('\n'), body,
      'Streaming output must preserve the reading position');
  } finally {
    clearInterval(grow);
    state.pending.get('ACCEPT_HOLD_TRANSCRIPT')?.();
    await writeFile(path.join(artifacts, `${state.mode}-streaming-scroll-frames.json`), JSON.stringify(frames, null, 2));
  }
  await waitFor('streaming scroll round settlement', () => state.view.runs.every(run => run.phase === 'completed'));
  for (let tick = 0; tick < 300; tick += 1) {
    state.terminal.child.write('\x1b[<65;20;8M');
    await delay(35);
    if (state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER')) break;
  }
  await state.terminal.save('streaming-scroll-wheel-return');
  await waitFor('long saved history wheel returns to live without End', () =>
    state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER'), 1500);
  assert.ok(!state.terminal.screen().includes('Queue a follow-up'), 'A settled Run must restore the idle prompt');
  for (let tick = 0; tick < 240; tick += 1) {
    state.terminal.child.write('\x1b[<64;20;8M');
    await delay(35);
    if (state.terminal.screen().includes('SAVED_QUERY_0')) break;
  }
  assert.ok(state.terminal.screen().includes('SAVED_QUERY_0'), 'Idle history must remain reachable');
  for (let tick = 0; tick < 300; tick += 1) {
    state.terminal.child.write('\x1b[<65;20;8M');
    await delay(35);
    if (state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER')) break;
  }
  await state.terminal.save('idle-scroll-wheel-return');
  assert.ok(state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER'),
    'Idle long history must return to live with only the mouse wheel');
  await state.terminal.type('\x1b[F');
  assert.equal(received(state, 'ACCEPT_HOLD_TRANSCRIPT').length, 1, 'Browsing must not resubmit the input');
}

async function seedCheckpointResumeHistory(state) {
  const { FileSessionStorage } = await import('../dist/sdk-repl.js');
  const storage = new FileSessionStorage({ sessionsDir: path.join(state.homeDir, '.kodax', 'sessions'),
    configHome: path.join(state.homeDir, '.kodax') });
  state.fixtureSessionId = '20261017_000000_checkpoint';
  const messages = [{ role: 'user', inputId: 'old-query', content: 'ACCEPT_CHECKPOINT_HOLD' }];
  const uiHistory = [];
  for (let index = 0; index < 55; index += 1) {
    messages.push(
      { role: 'assistant', outputId: `saved-output-${index}`, content: [
        { type: 'thinking', thinking: `Saved reasoning ${index}` },
        { type: 'text', text: `CHECKPOINT_SAVED_ANSWER_${index}` },
        { type: 'tool_use', id: `saved-call-${index}`, name: 'read', input: { path: 'fixture.txt' } },
      ] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: `saved-call-${index}`, content: `Saved result ${index}` }] },
    );
    uiHistory.push({ type: 'tool_group', afterInputId: 'old-query', tools: [{ id: `saved-call-${index}`,
      assistantOutputId: `saved-output-${index}`, name: 'read', status: 'success', output: `Saved result ${index}` }] });
  }
  await storage.save(state.fixtureSessionId, { messages, uiHistory, gitRoot: state.homeDir });
}

async function checkCheckpointResumeSubmit(state) {
  await state.terminal.resize(220, 64);
  await waitFor('previous checkpoint round visible', () => state.terminal.screen().includes('CHECKPOINT_SAVED_ANSWER_54'));
  // Paste the original query text after browsing; keep the OS clipboard untouched.
  for (let tick = 0; tick < 100 && !state.terminal.screen().includes('ACCEPT_CHECKPOINT_HOLD'); tick += 1) {
    state.terminal.child.write('\x1b[<64;20;8M');
    await delay(35);
  }
  assert.ok(state.terminal.screen().includes('ACCEPT_CHECKPOINT_HOLD'), 'The original query must remain browsable');
  await state.terminal.type('\x1b[200~ACCEPT_CHECKPOINT_HOLD\x1b[201~');
  await state.terminal.type('\r');
  await waitFor('checkpoint input accepted', () => state.pending.has('ACCEPT_CHECKPOINT_HOLD'));
  try {
    await delay(400);
    await state.terminal.save('checkpoint-new-query');
    assert.ok(state.terminal.screen().includes('CHECKPOINT_SAVED_ANSWER_54'),
      'Submitting from saved history must retain the preceding round instead of displaying only the new query');
    assert.ok(state.view.items.length <= 150 && state.view.items.length > 1, 'The Host window must remain bounded and populated');
    assert.equal(new Set(state.view.items.map(item => item.id)).size, state.view.items.length);
    assert.equal(received(state, 'ACCEPT_CHECKPOINT_HOLD').length, 1, 'Pasting the old query must submit only once');
  } finally { state.pending.get('ACCEPT_CHECKPOINT_HOLD')?.(); }
  await waitFor('checkpoint round settles', () => state.view.runs.every(run => run.phase === 'completed'));
}

async function checkShortPromptScroll(state) {
  await state.terminal.resize(220, 64);
  await appendNotice(state, 'SHORT_HISTORY_BEFORE');
  await waitFor('short history displayed', () => state.terminal.screen().includes('SHORT_HISTORY_BEFORE'));
  await state.terminal.type('\x1b[<64;20;8M');
  await delay(400);
  await appendNotice(state, 'SHORT_HISTORY_AFTER');
  await delay(400);
  assert.ok(!state.terminal.screen().includes('SHORT_HISTORY_AFTER'), 'Reading history must freeze the body');
  await state.terminal.type('\x1b[<65;20;8M');
  await waitFor('wheel down exits a short frozen history without End', () => state.terminal.screen().includes('SHORT_HISTORY_AFTER'), 5000);
  await state.terminal.resize(110, 32);
}

async function checkModelNotices(state) {
  const requestCount = state.requests.length;
  const settingsBefore = await sessionSettings(state);
  await state.terminal.resize(220, 64);
  await state.terminal.submit('/model acceptance-alternate/alternate-model');
  await waitFor('model switch success stays visible', () => state.terminal.screen().includes('[Model: acceptance-alternate/alternate-model] Host default saved; Session applied'), 5000);
  assert.equal((await sessionSettings(state)).provider, 'acceptance-alternate');
  assert.equal((await sessionSettings(state)).model, 'alternate-model');
  await updateSettings(state, state.sessionId, { maxIter: 8 });
  await delay(500);
  assert.match(state.terminal.screen(), /\/model acceptance-alternate\/alternate-model/, 'The submitted command must remain visible after a Host refresh');
  assert.match(state.terminal.screen(), /Host default saved; Session applied/, 'The success message must survive a Host refresh');
  await state.terminal.type('\x14');
  await waitFor('effort shortcut feedback visible', () => state.terminal.screen().includes('Reasoning effort:'), 5000);
  await updateSettings(state, state.sessionId, { maxIter: 10 });
  await delay(500);
  assert.match(state.terminal.screen(), /Reasoning effort:/, 'Settings shortcut feedback must survive a Host refresh');
  await state.terminal.submit('/model');
  await waitFor('model query displayed', () => state.terminal.screen().includes('[configured]'), 5000);
  await updateSettings(state, state.sessionId, { maxIter: 9 });
  await delay(500);
  assert.match(state.terminal.screen(), /\[configured\]/, 'Query output must survive a Host refresh');
  const notices = (await readLineage(state, state.sessionId)).items.filter(entry => entry.type === 'client_notice');
  let observedQuery;
  const peer = await state.client.observeSession(state.sessionId, { onView: view => {
    observedQuery = view.items.find(item => item.text.startsWith('/model\n\n'));
  } });
  try {
    assert.ok(observedQuery?.text.includes('acceptance-alternate * [configured]'), 'A new observer must receive the query and result together');
    assert.ok(notices.some(entry => entry.id === observedQuery.id), 'Query feedback must be saved as client-only lineage');
  } finally { peer.close(); }
  await state.terminal.submit('/model missing-fixture-provider');
  await waitFor('model error displayed', () => state.terminal.screen().includes('Unknown Host provider: missing-fixture-provider'), 5000);
  await updateSettings(state, state.sessionId, { maxIter: settingsBefore.maxIter ?? null });
  await delay(500);
  assert.match(state.terminal.screen(), /Unknown Host provider: missing-fixture-provider/, 'Command errors must survive a Host refresh');
  await state.terminal.submit('/model acceptance-local/acceptance-model');
  await waitFor('model restored', async () => (await sessionSettings(state)).provider === 'acceptance-local');
  await patchConfig(state, { effort: null });
  await updateSettings(state, state.sessionId, { effort: settingsBefore.effort ?? null });
  await delay(500);
  assert.equal(state.requests.length, requestCount, 'Model commands must not invoke a model');
  await state.terminal.submit('ACCEPT_NOTICE_CONTEXT');
  await waitFor('reply after command notices', () => state.terminal.screen().includes('END_ACCEPT_NOTICE_CONTEXT'));
  assert.ok(!JSON.stringify(received(state, 'ACCEPT_NOTICE_CONTEXT')[0].messages).includes('missing-fixture-provider'),
    'Client notices must not become model context');
  await state.terminal.resize(110, 32);
}

async function checkTranscriptPaint(state) {
  await state.terminal.resize(240, 64);
  await state.terminal.submit('/agent-mode ama');
  await waitFor('AMA paint selection acknowledged', () => state.terminal.screen().includes('Agent mode: AMA'));
  await delay(300);
  await state.terminal.submit('ACCEPT_HOLD_PAINT');
  await waitFor('long tabbed reply', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_PAINT'));
  await state.terminal.type('\x0f');
  await waitFor('paint transcript', () => state.terminal.screen().includes('Ctrl+E show all'));
  for (const key of ['\x05', 'g', '/', '\x1b', 'G', '\x05']) {
    await state.terminal.type(key);
    if (key === '/') continue;
    await delay(400);
    const footer = state.terminal.screen().split('\n').slice(-2).map(row => row.trimEnd());
    assert.match(footer[0], /^ Transcript \| PgUp\/PgDn page \| j\/k scroll .* Ctrl\+O\/q\/Esc back$/, 'Transcript help row must be intact after each repaint');
    assert.match(footer[1], /^ ←\/→ enter select mode \| Ctrl\+E (show all|collapse) \| Mouse drag selects text$/, 'Selection help must not contain old transcript text');
    await state.terminal.save('paint-' + key.charCodeAt(0));
  }
  await state.terminal.resize(110, 32);
  await state.terminal.type('q');
  state.pending.get('ACCEPT_HOLD_PAINT')();
  await waitFor('paint round settled', () => state.view.runs.every(run => run.phase === 'completed'));
  await waitFor('paint prompt ready', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('/work-mode coding');
  await waitFor('Coding selection after paint', async () => (await sessionSettings(state)).workMode === 'coding');
}

async function checkExit(state) {
  await state.terminal.submit('/exit');
  await waitFor('CLI exit', () => state.terminal.exited);
  assert.equal(state.terminal.exited.exitCode, 0);
}

async function checkLongHistoryPreviews(state) {
  assert.equal(state.mode, 'ink', 'The long-history screen regression exercises Ink');
  // This fixture exercises display budgets; authorize its controlled local tools explicitly.
  await updateSettings(state, state.sessionId, { permissionMode: 'full-access' });
  await Promise.all(Array.from({ length: 24 }, (_, index) => writeFile(path.join(state.homeDir, `archive-${index}.txt`),
    Array.from({ length: 100 }, (_, line) => `ARCHIVE_${index}_${line} ${'payload '.repeat(16)}`).join('\n'))));
  for (const token of ['ACCEPT_ARCHIVE_EARLY', ...'ABCDEFGH'.split('').map(letter => `ACCEPT_ARCHIVE_FILL_${letter}`)]) {
    await state.terminal.submit(token);
    await waitFor(`${token} completes`, () => state.view.items.some(item => item.text.includes(`END_${token}`)), 45000);
    await waitFor(`${token} settles`, () => state.view.runs.every(run => run.phase === 'completed'));
    await waitFor(`${token} input ready`, () => isInkPromptReady(state.terminal.screen()));
    await delay(300);
  }
  const tools = state.view.items.filter(item => item.tool?.name === 'read');
  assert.equal(tools.length, 24, 'Twenty-four real tool results must reach the Host');
  assert.ok(tools.reduce((sum, item) => sum + Math.min(8192, item.textTotal ?? item.text.length), 0) > 128 * 1024,
    'The fixture must exceed the shared preview budget across distinct items');
  assert.ok(state.view.items.reduce((sum, item) => sum + item.text.length + (item.tool?.inputText?.length ?? 0), 0) <= 128 * 1024,
    'The preview replacement budget must remain bounded at 128 KiB');
  const earlyTool = state.view.items.find(item => item.tool?.callId === 'ACCEPT_ARCHIVE_EARLY-0');
  assert.ok(earlyTool, 'The early Bash item must remain in the 150-item window');
  const fullInput = await state.client.call('item.read', { sessionId: state.sessionId, itemId: earlyTool.id, part: 'input' });
  assert.ok(fullInput.text.includes('ACCEPT_OLD_BASH_1'), 'The full reader proves the old Bash input was retained');
  // Resize the normal live surface to force a complete repaint, without Ctrl+O
  // or readItem hydration that could hide blank previews in the ordinary UI.
  await state.terminal.resize(180, 250);
  await state.terminal.save('long-history-live');
  await saveFacts(state, 'long-history-live');
  const screen = state.terminal.screen();
  assert.ok(screen.split('\n').some(line => stripTuiLineChrome(line) === 'ACCEPT_ARCHIVE_EARLY'),
    'Normal live history must retain the early query body after preview budget saturation');
  for (const text of ['END_ACCEPT_ARCHIVE_EARLY', 'echo ACCEPT_OLD_BASH_1']) {
    assert.ok(screen.includes(text), `Normal live history must retain visible ${text} after preview budget saturation`);
  }
  assert.ok(screen.includes('THINKING_ACCEPT_ARCHIVE_EARLY') || /› Thought/.test(screen),
    'Normal live history must retain the early thinking summary after preview budget saturation');
  assert.ok(earlyTool.tool.inputText?.includes('ACCEPT_OLD_BASH_1'), 'The old Bash input preview must remain nonempty');
  const ranCount = screen.split('\n').filter(line => /^(?:Tools \[|◆ Ran )/.test(line.trim())).length;
  assert.ok(ranCount >= 9, `Each contiguous tool batch must stay visible, preserving the nine round boundaries (saw ${ranCount})`);
}

async function checkResume(state) {
  state.terminal.dispose();
  state.terminal = openTerminal(state.homeDir, state.mode, ['--resume', state.originalSessionId]);
  await observeSession(state, state.originalSessionId);
  await waitFor('resumed terminal ready', () => /acceptance-local|acceptance-model/.test(state.terminal.screen()), 45_000);
  if (state.mode === 'classic') {
    await waitFor('resumed readline ready', () => /^kodax:.*>\s*$/.test(state.terminal.cursorLine()));
  } else await delay(1500);
  await assertSelectedSettings(state);
  await state.terminal.submit('ACCEPT_RESUMED');
  await waitFor('resumed response', () => state.terminal.screen().includes('END_ACCEPT_RESUMED'));
  const request = received(state, 'ACCEPT_RESUMED')[0];
  assert.ok(JSON.stringify(request.messages).includes('ACCEPT_HELLO'), 'Resume must retain prior conversation');
  assert.ok(!JSON.stringify(request.messages).includes('ACCEPT_FRESH'), 'Old session must exclude new-session history');
  assert.equal((await listSessions(state)).length, 2);
}

async function cleanupHost(state) {
  if (!state.client) return;
  try {
    for (const view of state.views.values()) {
      for (const run of view.runs) {
        if (['queued', 'running', 'waiting_user_input', 'waiting_permission', 'waiting_agent', 'recovering'].includes(run.phase)) {
          await hostCommand(state.client, 'run.stop', { runId: run.id });
          await awaitRun(state.client, run.id);
        }
      }
    }
    await hostCommand(state.client, 'host.stop', {});
  } catch (error) {
    results.push({ mode: state.mode, name: 'cleanup', status: 'failed', error: String(error) });
    process.stderr.write(`Cleanup failed (${state.mode}): ${String(error)}\n`);
    process.exitCode = 1;
  } finally {
    state.client.close();
  }
}

async function cleanup(state) {
  state.observation?.close();
  if (state.terminal && !state.terminal.exited) {
    const promptReady = state.mode === 'ink'
      ? isInkPromptReady(state.terminal.screen())
      : /^kodax:.*>\s*$/.test(state.terminal.cursorLine());
    if (promptReady) {
      await state.terminal.submit('/exit');
      await Promise.race([state.terminal.exit, delay(3000)]);
    }
  }
  state.terminal?.dispose();
  if (state.terminal) await state.terminal.exit;
  try { await cleanupHost(state); }
  finally {
    state.server?.closeAllConnections();
    if (state.server?.listening) {
      await new Promise((resolve, reject) => state.server.close(error => error ? reject(error) : resolve()));
    }
    await writeFile(path.join(artifacts, `${state.mode}-requests.json`), JSON.stringify(state.requests, null, 2));
  }
}

async function checkStreamingTokenUnits(state) {
  await writeFile(path.join(state.homeDir, 'note.txt'), 'Token progress fixture');
  await state.terminal.submit('ACCEPT_STREAM_TOKENS');
  await waitFor('tool input spinner token estimate', () => state.terminal.screen().includes('Receiving read (~2 tokens)'));
  assert.doesNotMatch(state.terminal.screen(), /Receiving read[^\n]*chars/);
  await state.terminal.save('streaming-token-first-chunk');
  state.pending.get('token-arguments')(); state.pending.delete('token-arguments');
  if (state.mode === 'ink') {
    await waitFor('cumulative tool input token estimate', () => state.terminal.screen().includes('Receiving read (~5 tokens)'));
    await state.terminal.save('streaming-token-complete-arguments');
  }
  state.pending.get('token-finish')(); state.pending.delete('token-finish');
  await waitFor('tool input round completes', () => state.terminal.screen().includes('END_ACCEPT_STREAM_TOKENS'));
}

async function run(mode) {
  const state = { mode, homeDir: path.join(artifacts, mode), requests: [], pending: new Map(),
    views: new Map(), runEvents: [], providerErrors: [] };
  try {
    await setupProvider(state);
    // The source Host launcher resolves its --import tsx from the project cwd.
    if (sourceEntry) await symlink(path.join(repo, 'node_modules'), path.join(state.homeDir, 'node_modules'), 'junction');
    await setupHostCommands(state);
    if (streamingScrollOnly) await seedStreamingScrollHistory(state);
    if (checkpointResumeOnly) await seedCheckpointResumeHistory(state);
    state.terminal = openTerminal(state.homeDir, mode, state.fixtureSessionId ? ['--resume', state.fixtureSessionId] : []);
    await check(state, 'startup', checkStartup);
    if (!sideChatOnly && !state.fixtureSessionId) await check(state, 'work-mode-before-first-run', checkWorkModeBeforeFirstRun);
    if (sideChatOnly) {
      await check(state, 'concurrent-side-chat-selective-relay', checkSideChat);
      await check(state, 'idle-parent-side-chat', checkSideChatIdleParent);
      await check(state, 'side-chat-marker-and-end', checkSideChatMarkerAndEnd);
      await check(state, 'exit', checkExit);
      return;
    }
    if (mode === 'ink' && !streamingTokensOnly && !checkpointResumeOnly && !streamingScrollOnly && !modelNoticesOnly && !longHistoryOnly && !queueBoundaryOnly && !consumerOnly && !exposureOnly) {
      await check(state, 'short-history-wheel-return-to-live', checkShortPromptScroll);
    }
    if (streamingTokensOnly) {
      await check(state, 'streaming-token-units', checkStreamingTokenUnits);
      await check(state, 'exit', checkExit);
      return;
    }
    if (modelNoticesOnly) {
      await check(state, 'model-command-visible-feedback', checkModelNotices);
      await check(state, 'exit', checkExit);
      return;
    }
    if (streamingScrollOnly) {
      await check(state, 'streaming-prompt-saved-history-scroll', checkStreamingPromptScroll);
      await check(state, 'exit', checkExit);
      return;
    }
    if (checkpointResumeOnly) {
      await check(state, 'checkpoint-resume-browse-paste-submit', checkCheckpointResumeSubmit);
      await check(state, 'exit', checkExit);
      return;
    }
    if (promptScrollOnly) {
      await check(state, 'ordinary-prompt-wheel-and-page-scroll', checkPromptScroll);
      await check(state, 'output-after-scrolled-notices', checkStop);
      await check(state, 'exit', checkExit);
      return;
    }
    if (exposureOnly) {
      await check(state, 'repointel-trace-exposure', checkRepoIntelTrace);
      await check(state, 'external-run-keyboard-stop', checkExternalRunStop);
      await check(state, 'exit', checkExit);
      return;
    }
    await check(state, 'host-provider-capabilities', checkProviderCapabilities);
    await check(state, 'host-setting-commands', checkHostSettingCommands);
    if (mode === 'ink') await check(state, 'model-command-visible-feedback', checkModelNotices);
    await check(state, 'host-execution-controls', checkHostExecutionControls);
    await check(state, 'host-session-list', checkHostSessionList);
    if (consumerOnly) {
      await check(state, 'host-session-transitions', checkHostSessionTransitions);
      await check(state, 'exit', checkExit);
      return;
    }
    if (longHistoryOnly) {
      await check(state, 'long-history-preview-budget', checkLongHistoryPreviews);
      await check(state, 'exit', checkExit);
      return;
    }
    if (queueBoundaryOnly) {
      await check(state, 'busy-queue-next-model-boundary', checkQueueModelBoundary);
      await check(state, 'exit', checkExit);
      return;
    }
    await check(state, 'registered-extension-no-output', checkHostCommandNoOutput);
    await check(state, 'registered-extension-help', checkHostCommandHelp);
    await check(state, 'host-diagnostics-and-manual-shell', checkHostDiagnosticsAndShell);
    await check(state, 'repointel-trace-exposure', checkRepoIntelTrace);
    await check(state, 'prompt-stream-complete', checkPrompt);
    await check(state, 'session-settings-roundtrip', checkSettings);
    if (mode === 'ink') await check(state, 'ama-presentation', checkAmaPresentation);
    if (mode === 'ink') await check(state, 'tool-presentation', checkToolPresentation);
    await check(state, 'multiline-long-input', checkLongInput);
    await check(state, 'question-dialog-roundtrip', checkQuestion);
    if (mode === 'ink') await check(state, 'busy-queue-withdraw-edit', checkQueue);
    if (mode === 'ink') await check(state, 'busy-queue-next-model-boundary', checkQueueModelBoundary);
    if (mode === 'ink') await check(state, 'history-search-frozen-live-view', checkFrozenHistory);
    if (mode === 'ink') await check(state, 'transcript-keyboard-frozen-content-and-draft', checkTranscriptKeys);
    if (mode === 'ink') await check(state, 'transcript-control-character-paint', checkTranscriptPaint);
    if (mode === 'ink') await check(state, 'ordinary-prompt-wheel-and-page-scroll', checkPromptScroll);
    await check(state, 'stop-and-next-input', checkStop);
    await check(state, 'external-run-keyboard-stop', checkExternalRunStop);
    await check(state, 'registered-extension-run-and-follow-up', checkHostCommandRun);
    await check(state, 'new-session-isolation', checkNewSession);
    await check(state, 'exit', checkExit);
    await check(state, 'resume-persisted-session', checkResume);
    await check(state, 'resumed-exit', checkExit);
  } catch (error) {
    await state.terminal?.save('failure');
    await saveFacts(state, 'failure');
    results.push({ mode, name: state.checkName, status: 'failed', error: String(error),
      screen: state.terminal?.screen() });
    throw error;
  } finally {
    await cleanup(state);
  }
}

try {
  const requestedModes = process.argv.slice(2).filter(argument => !['--source', '--side-chat-only', '--long-history-only', '--queue-boundary-only', '--consumer-only', '--exposure-only', '--prompt-scroll-only', '--streaming-scroll-only', '--checkpoint-resume-only', '--model-notices-only', '--streaming-tokens-only'].includes(argument));
  const modes = requestedModes.length ? requestedModes : sideChatOnly || longHistoryOnly || queueBoundaryOnly || promptScrollOnly || streamingScrollOnly || checkpointResumeOnly || modelNoticesOnly ? ['ink'] : ['ink', 'classic'];
  assert.ok(modes.every(mode => ['ink', 'classic'].includes(mode)), 'Modes must be ink or classic');
  for (const mode of modes) await run(mode);
} catch (error) {
  process.stderr.write(`${error.stack ?? String(error)}\n`);
  process.exitCode = 1;
} finally {
  await writeFile(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2));
}
// node-pty 1.1.0 retains ConPTY worker ports after natural child exit on Windows.
// Product exits and Host shutdown are checked above; finish this standalone driver.
process.exit(results.some(result => result.status === 'failed') ? 1 : (process.exitCode ?? 0));
