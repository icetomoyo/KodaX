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
// Inline mode leaves the wheel to the terminal's own scrollback, which a PTY cannot drive.
// Windows over SSH downgrades to inline unless KODAX_FULLSCREEN forces fullscreen (isRemoteConptyHost).
const fullscreenEnv = process.env.KODAX_FULLSCREEN;
const remoteConptyHost = process.platform === 'win32'
  && Boolean(process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY)
  && fullscreenEnv !== '1' && fullscreenEnv?.toLowerCase() !== 'true';
const fullscreenShell = fullscreenEnv !== '0' && !remoteConptyHost;
const streamingScrollOnly = process.argv.includes('--streaming-scroll-only');
const checkpointResumeOnly = process.argv.includes('--checkpoint-resume-only');
const modelNoticesOnly = process.argv.includes('--model-notices-only');
const streamingTokensOnly = process.argv.includes('--streaming-tokens-only');
// FEATURE_333 screen steps only.
const f333Only = process.argv.includes('--f333-only');
process.stdout.write(`Artifacts: ${artifacts}\n`);

function isInkPromptReady(screen) {
  return /(?:^|\n)[│\s]*[>❯]\s+(?:Type a message|Ask anything)/m.test(screen)
    || (/(?:^|\n)│\s*[>❯]\s/m.test(screen) && /Enter:send/.test(screen));
}

// The dark theme's band, behind user messages, selected rows and one-frame flashes.
const BAND_BACKGROUND = '\x1b[48;2;34;34;34m';

// The task panel beside a wide transcript starts at its last border.
function stripTuiLineChrome(line) {
  return line.replace(/\s+│[^│]*$/, '').trim().replace(/^❯\s+/, '').replace(/\s+\d{2}:\d{2}$/, '').trim();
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
    bufferType() {
      return terminal.buffer.active.type;
    },
    // Whether the cell under the text keeps the terminal's own background.
    defaultBackgroundAt(text) {
      const buffer = terminal.buffer.active;
      for (let i = 0; i < terminal.rows; i += 1) {
        const line = buffer.getLine(buffer.viewportY + i);
        const column = line?.translateToString(true).indexOf(text) ?? -1;
        if (column >= 0) return line.getCell(column).isBgDefault();
      }
      return undefined;
    },
    // The main screen with its scrollback, whichever buffer is showing.
    normalText() {
      const buffer = terminal.buffer.normal;
      return Array.from({ length: buffer.length }, (_, i) =>
        buffer.getLine(i)?.translateToString(true) ?? '').join('\n');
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

function respondWithQuestion(response, allowCustomInput = false) {
  response.end(`data: ${JSON.stringify({ id: 'acceptance-question', object: 'chat.completion.chunk',
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'acceptance-question', type: 'function',
      function: { name: 'ask_user_question', arguments: JSON.stringify({
        question: 'Which acceptance option?', options: [
          { label: 'Alpha', value: 'alpha' }, { label: 'Beta', value: 'beta' },
        ], allow_custom_input: allowCustomInput,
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
  if (token === 'ACCEPT_HOLD_TODO' && data.messages.at(-1).role !== 'tool') {
    const calls = [['TODO_ALPHA', 'in_progress'], ['TODO_BETA', 'pending'], ['TODO_GAMMA', 'pending']]
      .map(([subject, status]) => ({ name: 'todo_create', input: { subject, status } }));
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
  if (token === 'ACCEPT_QUESTION_CUSTOM' && data.messages.at(-1).role !== 'tool') {
    respondWithQuestion(response, true);
    return;
  }
  if (token === 'ACCEPT_PANEL_SHELL' && data.messages.at(-1).role !== 'tool') {
    response.end(`data: ${JSON.stringify({ id: 'acceptance-panel-shell', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'acceptance-panel-shell', type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command: 'node -e "setTimeout(() => {}, 12000)"',
          description: 'PANEL_SHELL_WAIT', run_in_background: true }) },
      }] }, finish_reason: 'tool_calls' }],
    })}\n\ndata: [DONE]\n\n`);
    return;
  }
  if (token === 'ACCEPT_EDIT' && data.messages.at(-1).role !== 'tool') {
    response.end(`data: ${JSON.stringify({ id: 'acceptance-edit', object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'acceptance-edit', type: 'function',
        function: { name: 'write', arguments: JSON.stringify({ path: path.join(state.homeDir, 'click-edit.txt'),
          content: 'clicked\n' }) },
      }] }, finish_reason: 'tool_calls' }],
    })}\n\ndata: [DONE]\n\n`);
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
  if (token === 'ACCEPT_MARKDOWN_SEARCH') {
    send('Use the **planner** with `--fast` mode\n');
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
  // A long Chinese description for the narrow completion-list check.
  const chineseSkillDir = path.join(configHome, 'skills', 'mo-zh-probe');
  await mkdir(chineseSkillDir, { recursive: true });
  await writeFile(path.join(chineseSkillDir, 'SKILL.md'), [
    '---', 'name: mo-zh-probe',
    'description: 代码评审。当用户想评审一个分支或工作区改动，或说“review 一下”时使用，输出分级的问题清单。',
    '---', 'MO_ZH_PROBE',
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
  if (state.mode === 'ink' && !state.fixtureSessionId) {
    // The welcome page has no empty-state line; inline it has the hint line (FEATURE_333 V18).
    await waitFor('welcome input ready', () => fullscreenShell || isInkPromptReady(state.terminal.screen()));
    await delay(500);
    const screen = state.terminal.screen();
    await writeFile(path.join(artifacts, `${state.mode}-welcome.txt`), screen);
    assert.ok(!screen.includes('No messages yet'), 'The welcome page must not carry the empty-state line');
    if (!fullscreenShell) assert.match(screen, /Enter:send │/, 'The inline welcome page must show the hint line');
  }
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

// Work mode can change only before the session's first Run. `script` is the retired
// name for coding with its script-only tool mode (FEATURE_330), so it lands as coding.
async function checkWorkModeBeforeFirstRun(state) {
  for (const [selected, expected] of [['agent', { workMode: 'agent' }],
    ['script', { workMode: 'coding', toolMode: 'script' }], ['coding', { workMode: 'coding' }]]) {
    await state.terminal.submit(`/work-mode ${selected}`);
    await waitFor(`/work-mode ${selected} updates Host`, async () => {
      const settings = await sessionSettings(state);
      return (settings.workMode ?? 'coding') === expected.workMode
        && (expected.toolMode === undefined || settings.toolMode === expected.toolMode);
    });
    await delay(400);
  }
  // FEATURE_330 defaults sessions to script toolMode; switch back to direct for
  // the scripted single-tool fixtures (ACCEPT_EDIT, ACCEPT_TOOL, ACCEPT_PANEL_SHELL).
  await state.terminal.submit('/script off');
  await waitFor('/script off updates Host', async () => (await sessionSettings(state)).toolMode === 'direct');
  await delay(400);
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
  // The first refusal is still on screen: wait for a second notice, then for the command to finish.
  const lockedNotices = () => state.terminal.screen().split('\n').filter(line => line.includes('Work mode is fixed after the first run')).length;
  const noticesBefore = lockedNotices();
  await state.terminal.submit(`/work-mode ${lockedMode === 'agent' ? 'coding' : 'agent'}`);
  await waitFor('locked work mode notice', () => lockedNotices() > noticesBefore);
  if (state.mode === 'ink') await waitFor('input ready after the refused work mode', () => isInkPromptReady(state.terminal.screen()), 5000);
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
    // Idle keeps the Run's own reading; the view's dialog-only estimate is the fallback (FEATURE_333 V03).
    const activity = state.view.activity;
    const reading = activity?.parentContextTokens ?? activity?.context?.tokenCount ?? activity?.usage?.totalTokens
      ?? state.view.parentContextTokens;
    assert.ok(Number.isInteger(reading));
    assert.ok(screen.includes(`${reading} / 66k`) || screen.includes(`${reading}/65.5k`),
      'Idle chrome must show the last Run reading against the configured window');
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

async function checkSummaryRowOrder(state) {
  await waitFor('input ready before the summary order turns', () => isInkPromptReady(state.terminal.screen()));
  const lines = () => state.terminal.screen().split('\n');
  const indexOf = (pattern, from = 0) => lines().findIndex((line, index) => index >= from && pattern.test(line));
  const summaryAfter = token => {
    const answer = indexOf(new RegExp(`END_${token}`));
    return answer >= 0 ? indexOf(/Worked for/, answer + 1) : -1;
  };
  for (const token of ['ACCEPT_ORDER_ONE', 'ACCEPT_ORDER_TWO']) {
    await state.terminal.submit(token);
    await waitFor(`${token} summary below its answer`, () => summaryAfter(token) >= 0);
    await waitFor(`${token} input ready`, () => isInkPromptReady(state.terminal.screen()));
  }
  await saveFacts(state, 'summary-order');
  const firstSummary = summaryAfter('ACCEPT_ORDER_ONE');
  const secondQuery = indexOf(/^\W*ACCEPT_ORDER_TWO(?:\s|$)/);
  assert.ok(firstSummary >= 0 && firstSummary < secondQuery,
    'A finished turn keeps its summary under its own answer after the next turn starts');
  assert.ok(summaryAfter('ACCEPT_ORDER_TWO') > secondQuery, 'The latest turn shows its summary under its answer');
}

function contextCellTokens(screen) {
  const match = screen.match(/(\d+(?:\.\d+)?)(k?) ?\/ ?(?:66k|65\.5k)/);
  return match ? Number(match[1]) * (match[2] ? 1000 : 1) : undefined;
}

async function checkContextNumberBasis(state) {
  await waitFor('input ready before the context basis turn', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('ACCEPT_HOLD_CONTEXT');
  await waitFor('context basis Run streams', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_CONTEXT'));
  const running = await waitFor('context number while running', () => contextCellTokens(state.terminal.screen()));
  state.pending.get('ACCEPT_HOLD_CONTEXT')();
  await waitFor('context basis Run ends', () => state.terminal.screen().includes('END_ACCEPT_HOLD_CONTEXT'));
  await waitFor('context basis input ready', () => isInkPromptReady(state.terminal.screen()));
  await waitFor('Host settles the context basis Run', () => state.view.activity?.context?.tokenSource === 'api');
  await delay(300);
  const idle = contextCellTokens(state.terminal.screen());
  const runReading = state.view.activity.context.tokenCount;
  process.stdout.write(`MEASURE ${state.mode}: context running=${running} idle=${idle} run=${runReading} dialog=${state.view.parentContextTokens}\n`);
  // The fake provider reports 50 input tokens, so its reading is far below the
  // running estimate; a real provider counts the same request. What must hold
  // is that idle keeps the Run's reading, not the view's dialog-only estimate.
  assert.equal(idle, runReading, 'Idle chrome keeps the Run\'s last context reading');
  assert.notEqual(runReading, state.view.parentContextTokens, 'The check can tell the two bases apart');
}

// Inline repaints erase the old live block from the cursor's resting row; the
// question card is taller than the input box it replaces (FEATURE_333 V04).
async function checkQuestionCardClean(state) {
  await waitFor('input ready before the question card', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('ACCEPT_QUESTION');
  await waitFor('question card visible', () => state.terminal.screen().includes('Which acceptance option?'));
  await delay(600);
  const open = state.terminal.screen();
  await writeFile(path.join(artifacts, `${state.mode}-question-open.txt`), open);
  const count = (screen, text) => screen.split('\n').filter(line => line.includes(text)).length;
  assert.equal(count(open, 'Which acceptance option?'), 1, 'The card is painted once');
  assert.equal(count(open, 'Type a message'), 0, 'No input box row is left under the card');
  assert.equal(count(open, 'Enter:send') + count(open, 'Enter:queue'), 0, 'No old hint line is left under the card');
  await state.terminal.type('\x1b[B');
  await state.terminal.type('\r');
  await waitFor('question answered', () => state.terminal.screen().includes('END_ACCEPT_QUESTION'));
  await waitFor('input back after the card', () => isInkPromptReady(state.terminal.screen()));
  await delay(400);
  const closed = state.terminal.screen();
  await writeFile(path.join(artifacts, `${state.mode}-question-closed.txt`), closed);
  assert.equal(count(closed, 'Which acceptance option?') + count(closed, 'Esc:cancel'), 0, 'No card row is left after it closes');
  assert.equal(count(closed, 'Type a message'), 1, 'The input box comes back once');
}

// Every typed field shares the prompt's buffer: Home/End and word jumps in the
// prompt, and a question card's custom answer keeps a whole chunk and edits at
// the cursor (FEATURE_333 V07).
async function checkLineFields(state) {
  const promptLine = () => state.terminal.screen().split('\n').find(line => /│\s*[>❯]\s/.test(line)) ?? '';
  await waitFor('input ready before line editing', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.type('alpha beta');
  await waitFor('typed text visible', () => promptLine().includes('alpha beta'));
  await state.terminal.type('\x1b[H');
  await state.terminal.type('X');
  await waitFor('Home moves to the line start', () => promptLine().includes('Xalpha beta'));
  await state.terminal.type('\x1b[F');
  await state.terminal.type('\x1b[1;3D');
  await state.terminal.type('Y');
  await waitFor('End then Alt+Left lands before the last word', () => promptLine().includes('Xalpha Ybeta'));
  await state.terminal.type('\x1b[F');
  await state.terminal.type('\x15');
  await waitFor('input cleared', () => isInkPromptReady(state.terminal.screen()));

  await state.terminal.submit('ACCEPT_QUESTION_CUSTOM');
  await waitFor('question card with a custom answer', () => state.terminal.screen().includes('Which acceptance option?'));
  await state.terminal.type('z');
  await delay(200);
  state.terminal.child.write('自定义答案');
  await waitFor('the whole chunk is kept', () => state.terminal.screen().includes('自定义答案'), 5000);
  await state.terminal.type('\x1b[D');
  await state.terminal.type('的');
  await waitFor('typing lands at the cursor', () => state.terminal.screen().includes('自定义答的案'), 5000);
  await state.terminal.type('\r');
  await waitFor('custom answer response', () => state.terminal.screen().includes('END_ACCEPT_QUESTION_CUSTOM'));
  const answer = received(state, 'ACCEPT_QUESTION_CUSTOM').at(-1).messages.filter(message => message.role === 'tool').at(-1);
  assert.ok(answer?.content.includes('自定义答的案'), 'The edited custom answer reaches the model');
}

// Each completion is one row at 64 columns, Chinese descriptions included (FEATURE_333 V15).
async function checkCompletionList(state) {
  await waitFor('input ready before the completion list', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.resize(64, 32);
  await state.terminal.type('/mo');
  const listRows = () => {
    const lines = state.terminal.screen().split('\n');
    const end = lines.findIndex(line => line.includes('↑↓ select · Tab accept'));
    if (end < 0) return undefined;
    let start = end;
    while (start > 0 && /^[❯ ] \S/.test(lines[start - 1])) start -= 1;
    return { rows: lines.slice(start, end), before: lines[start - 1] ?? '' };
  };
  const list = await waitFor('completion list with the Chinese skill', () => {
    const found = listRows();
    return found?.rows.some(row => row.includes('mo-zh-probe')) ? found : undefined;
  });
  await writeFile(path.join(artifacts, `${state.mode}-completion-list.txt`), state.terminal.screen());
  assert.ok(!/代码评审|输出分级/.test(list.before), 'A description must not spill onto the row above the list');
  for (const row of list.rows) {
    assert.match(row, /^[❯ ] \S+ +\S/, `Each completion keeps its name and description on one row: ${JSON.stringify(row)}`);
  }
  assert.equal(list.rows.filter(row => row.includes('mo-zh-probe')).length, 1, 'The Chinese description must not wrap');
  await state.terminal.type('\x1b');
  await state.terminal.type('\x7f\x7f\x7f');
  await state.terminal.resize(110, 32);
  await waitFor('input ready after the completion list', () => isInkPromptReady(state.terminal.screen()) &&
    !state.terminal.screen().includes('↑↓ select · Tab accept'));
}

// The ? page is an overlay with one column per place keys go to, built for the
// current screen; ? or Esc closes it (FEATURE_333 V16).
async function checkHelpOverlay(state) {
  const helpOpen = () => state.terminal.screen().includes('◆ Shortcuts');
  await waitFor('input ready before the help page', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.type('?');
  await waitFor('help page open', helpOpen);
  const screen = state.terminal.screen();
  await writeFile(path.join(artifacts, `${state.mode}-help-page.txt`), screen);
  const lines = screen.split('\n');
  assert.ok(lines.some(line => /Anywhere {2,}.*Input/.test(line)), 'Anywhere and Input sit side by side');
  assert.equal(lines.some(line => /Messages/.test(line) && /Anywhere/.test(line)), fullscreenShell,
    'Messages is listed only where Tab can select messages');
  assert.match(screen, / · session \S+/, 'The page names the provider and the session');
  assert.doesNotMatch(screen, /[╭╰]/, 'The page replaces the input box');
  await state.terminal.type('?');
  await waitFor('? closes the help page', () => !helpOpen() && isInkPromptReady(state.terminal.screen()));
  await state.terminal.type('?');
  await waitFor('help page open again', helpOpen);
  await state.terminal.type('\x1b');
  await waitFor('Esc closes the help page', () => !helpOpen() && isInkPromptReady(state.terminal.screen()));
}

// The detail view's keys sit on the hint line, and its search previews the
// match as it is shown (FEATURE_333 V17).
async function checkDetailViewSearch(state) {
  const searchOpen = () => /Enter:jump/.test(state.terminal.screen());
  const hintRow = () => state.terminal.screen().split('\n').map(row => row.trimEnd()).filter(Boolean).at(-1) ?? '';
  await waitFor('input ready before detail view', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('ACCEPT_MARKDOWN_SEARCH');
  await waitFor('markdown reply', () => state.terminal.screen().includes('END_ACCEPT_MARKDOWN_SEARCH'));
  // Let the Run settle first; updates that land inside the detail view lead its hint row as "N new updates".
  await waitFor('Run settled before detail view', () => isInkPromptReady(state.terminal.screen()));
  await delay(500);
  await state.terminal.type('\x0f');
  await waitFor('detail view hint line', () => /^ Detail view .*Ctrl\+E:show all.*Esc:back$/.test(hintRow()), 5000);
  assert.ok(!state.terminal.screen().includes('select a message'), 'The old detail footer must be gone');
  await state.terminal.type('/');
  await waitFor('search line open', searchOpen, 5000);
  await state.terminal.type('fast mode');
  await waitFor('one match', () => /\d+\/1$/m.test(state.terminal.screen().split('\n').map(row => row.trimEnd()).join('\n')), 5000);
  const screen = state.terminal.screen();
  await writeFile(path.join(artifacts, `${state.mode}-detail-search.txt`), screen);
  assert.ok(screen.includes('Use the planner with --fast mode'), 'The preview must read as the reply is shown');
  assert.ok(!screen.includes('**planner**'), 'The preview must not carry markdown marks');
  assert.match(hintRow(), /^ Detail view │ ↑↓:match │ Enter:jump │ Esc:close$/);
  await state.terminal.type('\x1b');
  await waitFor('Esc closes the search', () => !searchOpen() && /Esc:back$/.test(hintRow()), 5000);
  await state.terminal.type('q');
  await waitFor('q leaves the detail view', () => isInkPromptReady(state.terminal.screen()));
}

// A running plan shows as the panel or one summary row, never as the old
// `⎿ ☐` list under the activity line (FEATURE_333 V18).
async function checkTodoSummary(state) {
  await waitFor('input ready before todos', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('ACCEPT_HOLD_TODO');
  await waitFor('todos created and Run held', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TODO'), 15_000);
  await delay(800);
  const screen = state.terminal.screen();
  await writeFile(path.join(artifacts, `${state.mode}-todo-summary.txt`), screen);
  assert.ok(!/⎿|☐ TODO_/.test(screen), 'The old todo list must not show under the activity line');
  assert.match(screen, /Tasks 0\/3/, 'The plan shows as a summary (the top bar in fullscreen)');
  if (!fullscreenShell) assert.match(screen, /◆ .*Tasks 0\/3.* · \/tasks/, 'Inline shows the plan as one summary row');
  state.pending.get('ACCEPT_HOLD_TODO')();
  await waitFor('todo Run settled', () => isInkPromptReady(state.terminal.screen()));
}

// Inline, the session list and the task overlay open in an alt-screen popup
// like Ctrl+O, so closing them leaves the main screen's history as it was
// (FEATURE_333 V18).
async function checkInlinePopups(state) {
  const popups = [
    { name: 'detail view', open: () => state.terminal.type('\x0f'), title: /Detail view │/, hint: /Esc:back/, close: '\x0f' },
    { name: 'session list', open: () => state.terminal.type('\x1c'), title: /◆ Sessions · (this project|all projects)/, hint: /Esc:back/ },
    { name: 'task overlay', open: () => state.terminal.submit('/tasks'), title: /◆ Tasks & Background/, hint: /Esc:close/ },
  ];
  for (const popup of popups) {
    await waitFor(`input ready before the ${popup.name}`, () => isInkPromptReady(state.terminal.screen()));
    const before = state.terminal.normalText();
    const marker = 'BEGIN_ACCEPT_HOLD_TODO';
    const count = text => text.split(marker).length - 1;
    await popup.open();
    await waitFor(`${popup.name} open`, () => popup.title.test(state.terminal.screen()));
    await waitFor(`${popup.name} hints`, () => popup.hint.test(state.terminal.screen()), 3000);
    await writeFile(path.join(artifacts, `${state.mode}-popup-${popup.name.replace(' ', '-')}.txt`), state.terminal.screen());
    assert.equal(state.terminal.bufferType(), 'alternate', `The ${popup.name} must open in the alt-screen`);
    await state.terminal.type(popup.close ?? 'q');
    await waitFor(`${popup.name} closed`, () => !popup.title.test(state.terminal.screen())
      && isInkPromptReady(state.terminal.screen()));
    const after = state.terminal.normalText();
    await writeFile(path.join(artifacts, `${state.mode}-popup-${popup.name.replace(' ', '-')}-history.txt`),
      `${before}\n===== after =====\n${after}`);
    assert.equal(state.terminal.bufferType(), 'normal', `Closing the ${popup.name} returns to the main screen`);
    assert.ok(!popup.title.test(after), `The ${popup.name} must not land in the main screen`);
    assert.equal(count(after), count(before), `Closing the ${popup.name} keeps the history as it was`);
  }
}

// Inline, resizing the window neither drops nor repeats the committed history
// (FEATURE_333 V18).
async function checkInlineResize(state) {
  // Each submitted input, in order, as the history shows it.
  // The name alone: a long input rewraps at a new width.
  const counts = () => state.terminal.normalText().split(/\n/)
    .map(line => /^❯ ([A-Z_]+) /.exec(line)?.[1]).filter(Boolean);
  await waitFor('input ready before resizing', () => isInkPromptReady(state.terminal.screen()));
  const before = counts();
  assert.ok(before.length > 1, 'The history holds earlier inputs before resizing');
  for (const [columns, rows] of [[90, 32], [130, 24], [110, 32]]) {
    await state.terminal.resize(columns, rows);
    await delay(600);
    await waitFor(`input ready at ${columns}x${rows}`, () => isInkPromptReady(state.terminal.screen()));
    await writeFile(path.join(artifacts, `${state.mode}-resize-${columns}x${rows}.txt`), state.terminal.normalText());
    assert.deepEqual(counts(), before, `Resizing to ${columns}x${rows} keeps each reply in the history once`);
  }
}

// Every list and overlay shares one key set, and the wheel scrolls the overlay
// under the pointer (FEATURE_333 V09).
async function checkListControls(state) {
  const sessionListOpen = () => /◆ Sessions · (this project|all projects)/.test(state.terminal.screen());
  await waitFor('input ready before list controls', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.type('\x1c');
  await waitFor('session list open', sessionListOpen);
  await state.terminal.type('q');
  await waitFor('q closes the session list', () => !sessionListOpen() && isInkPromptReady(state.terminal.screen()));
  // Ctrl+R resumes from the list, so it opens it and a second press keeps it open (FEATURE_333 V17).
  await state.terminal.type('\x12');
  await waitFor('Ctrl+R opens the session list', sessionListOpen, 5000);
  await state.terminal.type('\x12');
  await delay(300);
  assert.ok(sessionListOpen(), 'A second Ctrl+R must leave the session list open');
  await state.terminal.type('q');
  await waitFor('q closes the list Ctrl+R opened', () => !sessionListOpen() && isInkPromptReady(state.terminal.screen()));
  if (!fullscreenShell) return;

  await state.terminal.resize(110, 14);
  await state.terminal.submit('/changelog');
  const range = () => state.terminal.screen().match(/(\d+)-(\d+)\/(\d+)/);
  const opened = await waitFor('changelog overlay open', range);
  assert.ok(Number(opened[3]) > Number(opened[2]), 'The changelog section must be longer than the view');
  await state.terminal.type('\x1b[<65;20;6M');
  await waitFor('wheel scrolls the overlay', () => range()?.[1] === '4', 5000);
  await state.terminal.type('G');
  await waitFor('G jumps to the end', () => range() && range()[2] === range()[3], 5000);
  await state.terminal.type('g');
  await waitFor('g jumps to the top', () => range()?.[1] === '1', 5000);
  await state.terminal.type('q');
  await waitFor('q closes the overlay', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.resize(110, 32);
}

// Mouse events land on the region under the pointer: the task panel beside
// the transcript, a wheel with a modifier key, and a selection drag held past
// the transcript edge (FEATURE_333 V08). Fullscreen only: inline has no mouse.
async function checkPointerRegions(state) {
  await state.terminal.resize(140, 40);
  await waitFor('input ready before pointer regions', () => isInkPromptReady(state.terminal.screen()));
  await state.terminal.submit('ACCEPT_PANEL_SHELL');
  const started = await waitFor('background shell started or permission request', () => {
    const approval = state.view.interactions.find(interaction =>
      interaction.kind === 'permission' && interaction.request?.toolCallId === 'acceptance-panel-shell');
    if (approval) return { approval };
    if (state.terminal.screen().includes('END_ACCEPT_PANEL_SHELL')) return { completed: true };
  });
  if (started.approval) {
    await waitFor('shell permission prompt', () => state.terminal.screen().includes('Execute bash command?'));
    await state.terminal.type('y');
  }
  await waitFor('panel run completed', () => state.terminal.screen().includes('END_ACCEPT_PANEL_SHELL'));
  await waitFor('panel run settled', () =>
    state.view.runs.every(run => !['accepted', 'queued', 'running', 'waiting_permission'].includes(run.phase)));
  const panelColumn = 125;
  // The panel's Sessions header row; row 1 is the full-width top bar.
  const panelRow = () => state.terminal.screen().split('\n').findIndex(line => line.slice(104).includes('Sessions')) + 1;
  await waitFor('task panel shown beside the transcript', () => panelRow() > 0, 10000);
  for (let index = 0; index < 30; index += 1) await appendNotice(state, `REGION_NOTICE_${index}`);
  await waitFor('transcript reaches the latest notice', () => state.terminal.screen().includes('REGION_NOTICE_29'));

  // A wheel over the panel no longer scrolls the transcript.
  await state.terminal.type(`\x1b[<64;${panelColumn};8M`);
  await delay(400);
  assert.ok(state.terminal.screen().includes('REGION_NOTICE_29') && !state.terminal.screen().includes('Back to live'),
    'A wheel over the panel must not scroll the transcript');

  // Shift+wheel over the transcript is a wheel, not a left press.
  await state.terminal.type('\x1b[<68;20;8M');
  await waitFor('modified wheel scrolls the transcript', () => !state.terminal.screen().includes('REGION_NOTICE_29'), 5000);

  // A drag held below the transcript keeps scrolling toward the latest
  // content without further mouse events.
  await state.terminal.type('\x1b[<0;20;10M');
  await state.terminal.type('\x1b[<32;20;39M');
  await waitFor('edge drag keeps scrolling while held', () => state.terminal.screen().includes('REGION_NOTICE_29'), 5000);
  await state.terminal.type('\x1b[<0;20;39m');
  await state.terminal.type('\x1b[1;5F');
  await delay(300);

  // Output arriving while scrolled up offers "Back to live"; a click on it
  // does what Ctrl+End does (FEATURE_333 V10).
  for (let index = 0; index < 3; index += 1) await state.terminal.type('\x1b[<64;20;8M');
  await waitFor('scrolled away from the latest notice', () => !state.terminal.screen().includes('REGION_NOTICE_29'), 5000);
  await appendNotice(state, 'REGION_NOTICE_LIVE');
  // The pill says how many lines arrived since the view left the bottom (FEATURE_333 V19).
  await waitFor('Back to live offered with the new line count',
    () => /Back to live · \d+ new lines?/.test(state.terminal.screen()), 5000);
  const liveLines = state.terminal.screen().split('\n');
  const liveRow = liveLines.findIndex(line => line.includes('Back to live'));
  const liveColumn = liveLines[liveRow].indexOf('Back to live') + 2;
  await state.terminal.type(`\x1b[<0;${liveColumn};${liveRow + 1}M`);
  await state.terminal.type(`\x1b[<0;${liveColumn};${liveRow + 1}m`);
  await waitFor('Back to live click returns to the latest', () => state.terminal.screen().includes('REGION_NOTICE_LIVE') &&
    !state.terminal.screen().includes('Back to live'), 5000);

  // A click on the panel focuses it instead of selecting the transcript row
  // beside it. The section header has no action of its own.
  const panelLine = (pattern) => state.terminal.screen().split('\n').findIndex(line => pattern.test(line.slice(104))) + 1;
  const panelClick = async (row) => {
    await state.terminal.type(`\x1b[<0;${panelColumn};${row}M`);
    await state.terminal.type(`\x1b[<0;${panelColumn};${row}m`);
  };
  await panelClick(panelLine(/▾ Background/));
  await waitFor('panel focused by the click', () => /\bn\b\W{0,3}new/.test(state.terminal.screen()), 5000);
  assert.ok(!/\bc\b\W{0,3}copy/.test(state.terminal.screen()), 'A panel click must not select the transcript row beside it');
  await state.terminal.type('\x1b');
  await waitFor('Esc returns to the input', () => isInkPromptReady(state.terminal.screen()));
  // Later checks exit the REPL; a background shell still running would ask first.
  await waitFor('background shell finished', () => state.terminal.screen().split('\n')
    .some(line => /✓ node -e "setTimeout/.test(line.slice(104))), 20000);

  // A click on a task row opens it, as Enter does; one on "Sessions" opens the list (FEATURE_333 V10).
  await panelClick(panelLine(/✓ node -e "setTimeout/));
  await waitFor('shell output opened by the click', () => state.terminal.screen().includes('◆ Shell Output'), 5000);
  await state.terminal.type('q');
  await waitFor('shell output closed', () => !state.terminal.screen().includes('◆ Shell Output'), 5000);
  await state.terminal.type('\x1b');
  await waitFor('input ready after the shell output', () => isInkPromptReady(state.terminal.screen()));
  const isSessionListShowing = () => /◆ Sessions · (this project|all projects)/.test(state.terminal.screen());
  await panelClick(panelRow());
  await waitFor('session list opened by the click', isSessionListShowing, 5000);
  // Clicking "+ New" while the session list is open closes the list and reveals the /new confirmation.
  const newRow = panelRow();
  const newLine = state.terminal.screen().split('\n')[newRow - 1] ?? '';
  const newCol = newLine.slice(104).indexOf('+ New');
  assert.ok(newCol >= 0, '"+ New" must appear on the panel header row');
  const clickNewColumn = 104 + newCol + 2;
  await state.terminal.type(`\x1b[<0;${clickNewColumn};${newRow}M`);
  await state.terminal.type(`\x1b[<0;${clickNewColumn};${newRow}m`);
  await waitFor('+ New click closes session list and opens confirmation', () =>
    state.terminal.screen().includes('Start a new session?') && !isSessionListShowing(), 5000);
  // Clicking "Sessions" while a confirmation card is active must not cover the card.
  await panelClick(panelRow());
  await delay(300);
  assert.ok(state.terminal.screen().includes('Start a new session?') && !isSessionListShowing(),
    'Sessions click must not cover an active confirmation card');
  await state.terminal.type('\x1b');
  await waitFor('input ready after cancelling + New confirmation', () => isInkPromptReady(state.terminal.screen()));
  // The shell's end notice rides on the next turn; spend it here so the
  // next check's prompt stays the last user message the model sees.
  await state.terminal.submit('PANEL_SETTLE');
  await waitFor('shell end notice delivered', () => state.requests.some(request =>
    JSON.stringify(request.messages).includes('background-shell-ended')));
  await waitFor('settle turn finished', () => isInkPromptReady(state.terminal.screen()) &&
    state.view.runs.every(run => !['accepted', 'queued', 'running', 'waiting_permission'].includes(run.phase)));
  await state.terminal.resize(110, 32);
}

// A click runs the same action as the key: a hint item presses its key, a card
// option picks it, a completion is accepted (FEATURE_333 V10).
async function checkClickTargets(state) {
  const clickText = async (text, accept = () => true) => {
    const lines = state.terminal.screen().split('\n');
    const row = lines.findIndex(line => line.includes(text) && accept(line));
    assert.ok(row >= 0, `"${text}" must be on screen`);
    const column = lines[row].indexOf(text) + 2;
    await state.terminal.type(`\x1b[<0;${column};${row + 1}M`);
    await state.terminal.type(`\x1b[<0;${column};${row + 1}m`);
  };
  const settled = () => isInkPromptReady(state.terminal.screen()) &&
    state.view.runs.every(run => !['accepted', 'queued', 'running', 'waiting_permission'].includes(run.phase));
  await waitFor('input ready before clicks', settled);

  await state.terminal.submit('ACCEPT_QUESTION');
  await waitFor('question card for the hint click', () => state.terminal.screen().includes('Which acceptance option?'));
  await clickText('Esc:cancel');
  await waitFor('hint click cancels the card', () => state.view.interactions.length === 0 &&
    !state.terminal.screen().includes('Which acceptance option?'), 5000);
  await waitFor('cancelled run settled', settled);

  const asked = received(state, 'ACCEPT_QUESTION').length;
  await state.terminal.submit('ACCEPT_QUESTION');
  await waitFor('question card for the option click', () => state.terminal.screen().includes('Which acceptance option?'));
  await clickText('Beta', line => !line.includes('Which'));
  await waitFor('option click answers the card', () => received(state, 'ACCEPT_QUESTION').slice(asked)
    .some(request => request.messages.filter(message => message.role === 'tool').at(-1)?.content.includes('beta')), 10000);
  await waitFor('answered run settled', settled);

  const promptLine = () => state.terminal.screen().split('\n').find(line => /│\s*[>❯]\s/.test(line)) ?? '';
  await state.terminal.type('/hel');
  await waitFor('completion list shown', () => state.terminal.screen().split('\n')
    .some(line => line.includes('/help') && !/│\s*[>❯]\s/.test(line)), 5000);
  await clickText('/help', line => !/│\s*[>❯]\s/.test(line));
  await waitFor('completion click accepts it', () => promptLine().includes('/help'), 5000);
  await state.terminal.type('\x1b[F');
  await state.terminal.type('\x15');
  await waitFor('input cleared after the completion', () => isInkPromptReady(state.terminal.screen()));

  // A click on the Edited row expands it; one on its file name opens that file's diff.
  await state.terminal.submit('ACCEPT_EDIT');
  const edit = await waitFor('edit ran or asks', () => {
    if (state.view.interactions.some(interaction => interaction.kind === 'permission')) return { approval: true };
    if (state.terminal.screen().includes('END_ACCEPT_EDIT')) return { completed: true };
  });
  if (edit.approval) await state.terminal.type('y');
  await waitFor('edit run settled', () => state.terminal.screen().includes('END_ACCEPT_EDIT') && settled());
  await clickText('Edited 1 file');
  await waitFor('Edited row expanded by the click', () => state.terminal.screen().includes('click-edit.txt'), 5000);
  // A second press one row away inside 500 ms is a double-click (word selection).
  await new Promise(resolve => setTimeout(resolve, 600));
  await clickText('click-edit.txt', line => !line.includes('Edited'));
  await waitFor('file name click opens the diff', () => state.terminal.screen().includes('◆ Diff'), 5000);
  await state.terminal.type('q');
  await waitFor('diff closed', () => !state.terminal.screen().includes('◆ Diff'), 5000);
  await state.terminal.type('\x1b');
  await waitFor('input ready after the diff', () => isInkPromptReady(state.terminal.screen()));
}

// One stray Ctrl+C on an idle session must not exit; the hint line asks for a
// second press, any other key takes it back, and text is cleared first (FEATURE_333 V05).
async function checkCtrlCLadder(state) {
  const armed = () => state.terminal.screen().includes('Ctrl+C:again to exit');
  await waitFor('input ready before the Ctrl+C ladder', () => isInkPromptReady(state.terminal.screen()));
  const beforeArm = state.terminal.rawText().length;
  await state.terminal.type('\x03');
  await waitFor('first Ctrl+C asks for a second', armed);
  // The armed hint line flashes on the band for one beat, then settles (FEATURE_333 V19).
  await delay(500);
  const armWindow = state.terminal.rawText().slice(beforeArm);
  await writeFile(path.join(artifacts, `${state.mode}-ctrl-c-armed-flash.ansi`), armWindow);
  assert.ok(armWindow.includes(BAND_BACKGROUND), 'The armed hint line flashes on the band');
  assert.equal(state.terminal.defaultBackgroundAt('again to exit'), true, 'The flash clears on the next beat');
  await delay(500);
  assert.equal(state.terminal.exited, undefined, 'One Ctrl+C on an idle session must not exit');
  await state.terminal.type('x');
  await waitFor('another key takes the confirmation back', () => !armed() && /│\s*[>❯]\s*x/.test(state.terminal.screen()));
  await state.terminal.type('\x03');
  await waitFor('Ctrl+C clears the text first', () => isInkPromptReady(state.terminal.screen()));
  await delay(300);
  assert.equal(armed(), false, 'Clearing text does not ask to exit');
  await state.terminal.type('\x03');
  await waitFor('Ctrl+C on the empty input asks again', armed);
  await state.terminal.type('\x03');
  await waitFor('second Ctrl+C exits', () => state.terminal.exited);
  assert.equal(state.terminal.exited.exitCode, 0);
}

async function checkKeyRules(state) {
  const permission = async () => (await sessionSettings(state)).permissionMode ?? 'accept-edits';
  await waitFor('input ready before the key rules', () => isInkPromptReady(state.terminal.screen()));
  const transcriptFocused = () => /\bc\b\W{0,3}copy/.test(state.terminal.screen());
  if (fullscreenShell) {
    // Tab only moves focus; Shift+Tab is the permission mode under any focus.
    await state.terminal.type('\t');
    await waitFor('Tab selects a message', transcriptFocused, 5000);
    const before = await permission();
    await state.terminal.type('\x1b[Z');
    await waitFor('Shift+Tab changes the mode with the transcript focused', async () => (await permission()) !== before, 5000);
    assert.ok(transcriptFocused(), 'Shift+Tab must not move focus');
    for (let step = 0; step < 3; step += 1) await state.terminal.type('\x1b[Z');
    await waitFor('four Shift+Tabs come back to the first mode', async () => (await permission()) === before, 5000);
    // Esc goes back one level: the transcript hands focus to the input.
    await state.terminal.type('\x1b');
    await waitFor('Esc returns to the input', () => isInkPromptReady(state.terminal.screen()) && !transcriptFocused(), 5000);
  }
  // A slash command typed during a run is refused, not sent as a message.
  await state.terminal.submit('ACCEPT_HOLD_SLASH');
  await waitFor('held run streaming', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_SLASH'));
  // The hint line follows the state: one Esc asks for a second, a queued message can be taken back.
  await state.terminal.type('\x1b');
  await waitFor('one Esc asks for a second', () => state.terminal.screen().includes('Esc:again to stop'), 2000);
  await waitFor('the second-Esc hint expires', () => !state.terminal.screen().includes('Esc:again to stop'), 3000);
  await state.terminal.submit('ACCEPT_QUEUED_HINT');
  await waitFor('Host queued input', () => state.view.queue.length === 1);
  await waitFor('queued hints', () => /↑:edit queued[\s\S]*Esc:withdraw/.test(state.terminal.screen()), 5000);
  await state.terminal.type('\x1b');
  await waitFor('Esc withdraws the queued input', () => state.view.queue.length === 0, 5000);
  await waitFor('queued hints leave with the queue', () => !state.terminal.screen().includes('Esc:withdraw'), 5000);
  await state.terminal.submit('/status');
  await waitFor('slash command refused mid-run', () => state.terminal.screen().includes('Slash commands cannot be queued'), 5000);
  assert.ok(!state.view.queue.some(input => input.text.includes('/status')), 'The slash command must not be queued');
  state.pending.get('ACCEPT_HOLD_SLASH')();
  await waitFor('held run finished', () => state.terminal.screen().includes('END_ACCEPT_HOLD_SLASH'));
  assert.equal(received(state, '/status').length, 0, 'The model must never see the slash command');
  assert.equal(received(state, 'ACCEPT_QUEUED_HINT').length, 0, 'The withdrawn input must never run');
  if (!isInkPromptReady(state.terminal.screen())) {
    await state.terminal.type('\x1b');
    await delay(100);
    await state.terminal.type('\x1b');
  }
  await waitFor('input ready after the refused command', () => isInkPromptReady(state.terminal.screen()), 5000);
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
  await waitFor('withdrawn text restored in editor', () => /^[│\s]*[>❯].*ACCEPT_WITHDRAW/m.test(state.terminal.screen()));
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
  // Esc follows the ladder: it stops a running side chat before it goes back (FEATURE_333 V18).
  await waitFor('Esc:stop while the side chat runs', () => /Esc:stop/.test(state.terminal.screen()), 3000);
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
  await waitFor('Esc:back once the side chat is idle', () => /Esc:back/.test(state.terminal.screen()) && !/Esc:stop/.test(state.terminal.screen()), 3000);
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
  await waitFor('search editor ready', () => /Enter:jump/.test(state.terminal.screen()));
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
  await waitFor('transcript mode', () => state.terminal.screen().includes('Ctrl+E:show all'));
  state.pending.get('grow')();
  await waitFor('Host grows after snapshot', () => state.view.items.some(item => item.text.includes('LATE_AFTER_FREEZE_MARKER')));
  await state.terminal.type('\x1b[D');
  await state.terminal.type('v');
  await delay(600);
  await state.terminal.type('G');
  assert.ok(!state.terminal.screen().includes('LATE_AFTER_FREEZE_MARKER'),
    'Expanding a single item must preserve the captured content boundary');
  await state.terminal.type('\x05');
  await waitFor('Ctrl+E expands complete history', () => state.terminal.screen().includes('Ctrl+E:collapse'), 5000);
  await waitFor('complete saved history loaded', () => state.terminal.screen().includes('Showing complete saved history'), 5000);
  await state.terminal.save('ctrl-e-expanded');
  assert.ok(state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TRANSCRIPT'), 'Ctrl+E must retain the frozen in-flight reply');
  await state.terminal.type('q');
  await waitFor('draft restored', () => /^[│\s]*[>❯].*UNSUBMITTED_DRAFT/m.test(state.terminal.screen()));
  await state.terminal.type('\x0f');
  await state.terminal.type('/');
  await waitFor('slash opens search', () => /Enter:jump/.test(state.terminal.screen()), 5000);
  await state.terminal.type('EARLY_FROZEN_MARKER');
  await waitFor('frozen reply searchable', () => state.terminal.screen().includes('1/1'), 5000);
  await state.terminal.type('\r');
  await waitFor('search submits selected match', () => !/Enter:jump/.test(state.terminal.screen()));
  await state.terminal.type('q');
  await waitFor('draft restored after search', () => /^[│\s]*[>❯].*UNSUBMITTED_DRAFT/m.test(state.terminal.screen()));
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
  assert.ok(!state.terminal.screen().includes('Ctrl+E:show all'), 'Wheel scrolling must stay in ordinary prompt mode');
  await state.terminal.type('\x1b[5~');
  await waitFor('ordinary prompt page up reaches older history', () => state.terminal.screen().includes('PROMPT_SCROLL_0'), 5000);
  for (let tick = 0; tick < 40; tick += 1) await state.terminal.type('\x1b[<65;20;8M');
  await waitFor('wheel down returns to latest without End', () => state.terminal.screen().includes('PROMPT_SCROLL_23'), 5000);
  await state.terminal.type('\x1b[1;5F');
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
    // The emulator can be read between the writes of one repaint, which shows a
    // frame halfway between two pages. The reading position is the frame that
    // keeps coming back, not any single read.
    const readingPosition = async () => {
      const counts = new Map();
      for (let poll = 0; poll < 24; poll += 1) {
        await delay(25);
        const top = state.terminal.screen().split('\n').slice(0, 20).join('\n');
        const seen = (counts.get(top) ?? 0) + 1;
        counts.set(top, seen);
        if (seen === 8) return top;
      }
      return [...counts].sort((a, b) => b[1] - a[1])[0][0];
    };
    const body = await readingPosition();
    await delay(500);
    assert.equal(await readingPosition(), body,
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
  await state.terminal.type('\x1b[1;5F');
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

// FEATURE_333 V02 — content shorter than the viewport has nothing to scroll to,
// so a wheel tick leaves the view live instead of freezing the body.
async function checkShortPromptScroll(state) {
  await state.terminal.resize(220, 64);
  await appendNotice(state, 'SHORT_HISTORY_BEFORE');
  await waitFor('short history displayed', () => state.terminal.screen().includes('SHORT_HISTORY_BEFORE'));
  await state.terminal.type('\x1b[<64;20;8M');
  await delay(400);
  assert.ok(!state.terminal.screen().includes('Back to live'),
    'A wheel tick on content that fits the viewport must not detach the view');
  await appendNotice(state, 'SHORT_HISTORY_AFTER');
  await waitFor('live output keeps flowing after a wheel tick on short content',
    () => state.terminal.screen().includes('SHORT_HISTORY_AFTER'), 5000);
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
  await waitFor('paint transcript', () => state.terminal.screen().includes('Ctrl+E:show all'));
  for (const key of ['\x05', 'g', '/', '\x1b', 'G', '\x05']) {
    await state.terminal.type(key);
    if (key === '/') continue;
    await delay(400);
    const footer = state.terminal.screen().split('\n').slice(-2).map(row => row.trimEnd());
    await state.terminal.save('paint-' + key.charCodeAt(0));
    assert.match(footer[1], /^ Detail view( │ .*)? │ ↑↓:select │ .*Ctrl\+E:(show all|collapse) │ s:dump │ Esc:back$/, `The detail view hint line must be intact after each repaint (key ${key.charCodeAt(0)}): ${JSON.stringify(footer)}`);
    assert.doesNotMatch(footer[0], /Detail view|select a message/, 'No old transcript footer text may remain above the hint line');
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

// FEATURE_333 V01: the animated terminal title must not cost a screen repaint.
// Measures the raw bytes a working Run writes while nothing but the title ticks.
// FEATURE_333 V19: a growing answer ends in a block cursor; a finished one does not.
async function checkStreamingCursor(state) {
  await state.terminal.submit('ACCEPT_HOLD_CURSOR');
  await waitFor('the growing answer ends in the cursor', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_CURSOR▌'));
  state.pending.get('ACCEPT_HOLD_CURSOR')();
  await waitFor('the finished answer drops the cursor', () => state.terminal.screen().includes('END_ACCEPT_HOLD_CURSOR')
    && !state.terminal.screen().includes('▌'));
}

async function checkTitleRepaintCost(state) {
  await state.terminal.submit('ACCEPT_HOLD_TITLE');
  await waitFor('title-cost Run streams', () => state.terminal.screen().includes('BEGIN_ACCEPT_HOLD_TITLE'));
  await delay(500); // The first working frame paints once; measure the steady state after it.
  const before = state.terminal.rawText().length;
  await delay(2500);
  const window = state.terminal.rawText().slice(before);
  const clearScreens = (window.match(/\x1b\[2J/g) ?? []).length;
  const titleSequences = (window.match(/\x1b\][02];/g) ?? []).length;
  const measurement = { mode: state.mode, fullscreen: fullscreenShell,
    windowMs: 2500, bytes: window.length, clearScreens, titleSequences };
  await writeFile(path.join(artifacts, `${state.mode}-title-repaint-cost.json`), JSON.stringify(measurement, null, 2));
  await writeFile(path.join(artifacts, `${state.mode}-title-repaint-window.ansi`), window);
  process.stdout.write(`MEASURE ${state.mode}: ${JSON.stringify(measurement)}\n`);
  assert.equal(clearScreens, 0, 'A ticking terminal title must never clear the screen');
  state.pending.get('ACCEPT_HOLD_TITLE')();
  await waitFor('title-cost Run completes', () => state.terminal.screen().includes('END_ACCEPT_HOLD_TITLE'));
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
    if (mode === 'ink' && !streamingTokensOnly && !f333Only && !checkpointResumeOnly && !streamingScrollOnly && !modelNoticesOnly && !longHistoryOnly && !queueBoundaryOnly && !consumerOnly && !exposureOnly) {
      await check(state, 'short-history-wheel-stays-live', checkShortPromptScroll);
    }
    if (streamingTokensOnly) {
      await check(state, 'streaming-token-units', checkStreamingTokenUnits);
      await check(state, 'exit', checkExit);
      return;
    }
    if (f333Only) {
      await check(state, 'title-animation-repaint-cost', checkTitleRepaintCost);
      await check(state, 'streaming-cursor', checkStreamingCursor);
      await check(state, 'summary-row-follows-its-answer', checkSummaryRowOrder);
      await check(state, 'context-number-one-basis', checkContextNumberBasis);
      await check(state, 'question-card-replaces-input-cleanly', checkQuestionCardClean);
      await check(state, 'line-fields-share-the-prompt-buffer', checkLineFields);
      await check(state, 'lists-share-one-key-set', checkListControls);
      await check(state, 'completion-list-one-row-each', checkCompletionList);
      await check(state, 'help-page-overlay', checkHelpOverlay);
      await check(state, 'detail-view-hint-line-and-search', checkDetailViewSearch);
      if (fullscreenShell) await check(state, 'clicks-run-the-key-action', checkClickTargets);
      if (fullscreenShell) await check(state, 'pointer-lands-on-its-region', checkPointerRegions);
      await check(state, 'one-registry-key-rules', checkKeyRules);
      await check(state, 'todo-plan-one-summary-row', checkTodoSummary);
      if (!fullscreenShell) await check(state, 'inline-popups-in-alt-screen', checkInlinePopups);
      if (!fullscreenShell) await check(state, 'inline-resize-keeps-history', checkInlineResize);
      await check(state, 'ctrl-c-ladder-exit', checkCtrlCLadder);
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
      if (fullscreenShell) await check(state, 'ordinary-prompt-wheel-and-page-scroll', checkPromptScroll);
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
    if (mode === 'ink') await check(state, 'title-animation-repaint-cost', checkTitleRepaintCost);
    if (mode === 'ink') await check(state, 'streaming-cursor', checkStreamingCursor);
    await check(state, 'session-settings-roundtrip', checkSettings);
    if (mode === 'ink') await check(state, 'ama-presentation', checkAmaPresentation);
    if (mode === 'ink') await check(state, 'tool-presentation', checkToolPresentation);
    if (mode === 'ink') await check(state, 'summary-row-follows-its-answer', checkSummaryRowOrder);
    if (mode === 'ink') await check(state, 'context-number-one-basis', checkContextNumberBasis);
    await check(state, 'multiline-long-input', checkLongInput);
    await check(state, 'question-dialog-roundtrip', checkQuestion);
    if (mode === 'ink') await check(state, 'question-card-replaces-input-cleanly', checkQuestionCardClean);
    if (mode === 'ink') await check(state, 'line-fields-share-the-prompt-buffer', checkLineFields);
    if (mode === 'ink') await check(state, 'lists-share-one-key-set', checkListControls);
    if (mode === 'ink') await check(state, 'completion-list-one-row-each', checkCompletionList);
    if (mode === 'ink') await check(state, 'help-page-overlay', checkHelpOverlay);
    if (mode === 'ink') await check(state, 'detail-view-hint-line-and-search', checkDetailViewSearch);
    if (mode === 'ink') await check(state, 'todo-plan-one-summary-row', checkTodoSummary);
    if (mode === 'ink' && !fullscreenShell) await check(state, 'inline-popups-in-alt-screen', checkInlinePopups);
    if (mode === 'ink' && !fullscreenShell) await check(state, 'inline-resize-keeps-history', checkInlineResize);
    if (mode === 'ink' && fullscreenShell) await check(state, 'clicks-run-the-key-action', checkClickTargets);
    if (mode === 'ink') await check(state, 'one-registry-key-rules', checkKeyRules);
    if (mode === 'ink') await check(state, 'busy-queue-withdraw-edit', checkQueue);
    if (mode === 'ink') await check(state, 'busy-queue-next-model-boundary', checkQueueModelBoundary);
    if (mode === 'ink') await check(state, 'history-search-frozen-live-view', checkFrozenHistory);
    if (mode === 'ink') await check(state, 'transcript-keyboard-frozen-content-and-draft', checkTranscriptKeys);
    if (mode === 'ink') await check(state, 'transcript-control-character-paint', checkTranscriptPaint);
    if (mode === 'ink' && fullscreenShell) await check(state, 'ordinary-prompt-wheel-and-page-scroll', checkPromptScroll);
    await check(state, 'stop-and-next-input', checkStop);
    await check(state, 'external-run-keyboard-stop', checkExternalRunStop);
    await check(state, 'registered-extension-run-and-follow-up', checkHostCommandRun);
    await check(state, 'new-session-isolation', checkNewSession);
    // Last before exit: its background item keeps the task panel shown in later wide checks.
    if (mode === 'ink' && fullscreenShell) await check(state, 'pointer-lands-on-its-region', checkPointerRegions);
    await check(state, mode === 'ink' ? 'ctrl-c-ladder-exit' : 'exit', mode === 'ink' ? checkCtrlCLadder : checkExit);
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
  const requestedModes = process.argv.slice(2).filter(argument => !['--source', '--side-chat-only', '--long-history-only', '--queue-boundary-only', '--consumer-only', '--exposure-only', '--prompt-scroll-only', '--streaming-scroll-only', '--checkpoint-resume-only', '--model-notices-only', '--streaming-tokens-only', '--f333-only'].includes(argument));
  const modes = requestedModes.length ? requestedModes : sideChatOnly || longHistoryOnly || queueBoundaryOnly || promptScrollOnly || streamingScrollOnly || checkpointResumeOnly || modelNoticesOnly || f333Only ? ['ink'] : ['ink', 'classic'];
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
