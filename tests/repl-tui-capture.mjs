// Screenshots of the built REPL through one scripted "坦克对战" session against a
// local fake provider: once fullscreen and once inline (KODAX_FULLSCREEN=0).
// Every stage writes .txt, .ansi and .html into a fresh artifacts directory.
// PNGs need playwright-core and a Chrome or Chromium named by KODAX_CAPTURE_CHROME.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ensureKodaXHostClient } from '../dist/sdk-client.js';

// Keep native terminal drivers outside the product dependency graph.
const toolRequire = createRequire(path.join(
  process.env.KODAX_ACCEPTANCE_TOOLS ?? path.join(os.tmpdir(), 'kodax-acceptance-tools'), 'package.json',
));
const pty = toolRequire('node-pty');
const { Terminal } = toolRequire('@xterm/headless');
const { Unicode11Addon } = toolRequire('@xterm/addon-unicode11');

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = await mkdtemp(path.join(os.tmpdir(), 'kodax-tui-capture-'));
const COLS = 120;
const ROWS = 36;
const PASSES = [
  { name: 'fullscreen', cols: 120, env: {} },
  { name: 'narrow', cols: 96, env: {} },
  { name: 'inline', cols: 120, env: { KODAX_FULLSCREEN: '0' } },
];
const PROMPT = '做一个俯视角坦克对战小游戏：砖墙能打掉、保护基地、3 关，用 Vitest 测碰撞和计分';
const FINAL_ANSWER = '做好了，游戏在 `~/x/tank`，dev server: http://localhost:5173\n\n**玩法**\n\n'
  + '- 方向键移动，空格射击；砖墙可以打掉，钢墙打不掉\n- 守住底部基地，敌人分 3 波出现，共 3 关\n\n**验证**\n\n'
  + '- `npm test` 14 个测试通过（碰撞 9 个、计分 5 个）\n- 敌人寻路没有自动测试，只在浏览器里手动看过\n';
process.stdout.write(`Artifacts: ${artifacts}\n`);

async function waitFor(label, predicate, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out: ${label}`);
}

async function createWorkspace() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'kodax-tui-capture-home-'));
  const work = path.join(home, 'tank');
  await mkdir(path.join(work, 'src'), { recursive: true });
  await writeFile(path.join(work, 'package.json'), '{\n  "name": "tank",\n  "scripts": { "dev": "vite", "test": "vitest run" }\n}\n');
  await writeFile(path.join(work, 'src', 'collision.ts'), 'export function hits(a: Box, b: Box): boolean {\n  return false;\n}\n');
  await writeFile(path.join(work, 'README.md'), '# tank\n');
  return { home, work };
}

const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk',
  choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const toolCall = (index, id, name, args) => ({ tool_calls: [{ index, id, type: 'function',
  function: { name, arguments: JSON.stringify(args) } }] });
const END = `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', choices: [],
  usage: { prompt_tokens: 41000, completion_tokens: 900, total_tokens: 41900, prompt_tokens_details: { cached_tokens: 35000 } } })}\n\ndata: [DONE]\n\n`;

// One scripted turn per tool round of the task; a held turn waits for the capture to release it.
function createProvider(work) {
  const holds = [];
  const hold = () => new Promise(resolve => holds.push(resolve));
  const turns = [
    async send => {
      send(chunk({ reasoning_content: '空目录，用 Vite 模板起步；地图、坦克、敌人 AI 分三个模块，碰撞和计分做成纯函数方便测。' }));
      await delay(600);
      send(chunk(toolCall(0, 't1', 'todo_create', { subject: '搭 Vite + TS 框架', status: 'in_progress', activeForm: '搭框架' })));
      send(chunk(toolCall(1, 't2', 'todo_create', { subject: '地图和砖墙' })));
      send(chunk(toolCall(2, 't3', 'todo_create', { subject: '敌人 AI 和寻路' })));
      send(chunk(toolCall(3, 'g1', 'glob', { pattern: '**/*' })));
      send(chunk(toolCall(4, 'r1', 'read', { path: path.join(work, 'package.json') })));
      send(chunk(toolCall(5, 'r2', 'read', { path: path.join(work, 'README.md') })));
      return chunk({}, 'tool_calls');
    },
    async send => {
      send(chunk({ content: '我用 TypeScript + Vite 搭框架，分成地图、坦克、敌人 AI 三块；碰撞和计分写成纯函数，方便测。' }));
      await hold();
      send(chunk(toolCall(0, 'w1', 'write', { path: path.join(work, 'src', 'tank.ts'),
        content: 'export class Tank {\n  x = 0;\n  y = 0;\n  cooldown = 0;\n  fire(): void {\n    this.cooldown = 30;\n  }\n}\n' })));
      send(chunk(toolCall(1, 'e1', 'edit', { path: path.join(work, 'src', 'collision.ts'),
        old_string: '  return false;', new_string: '  return a.x < b.x + b.w && a.x + a.w > b.x;' })));
      return chunk({}, 'tool_calls');
    },
    async () => chunk(toolCall(0, 'q1', 'ask_user_question', { questions: [
      { header: '关卡难度', question: '敌人强度要怎么递增？', default: '加数量也加速度', options: [
        { label: '每关加数量', description: '第 1 关 6 辆，之后每关 +4' },
        { label: '加数量也加速度', description: '更有压迫感（推荐）', recommended: true },
        { label: '出现装甲坦克', description: '第 3 关起要打两次' }], allow_custom_input: true },
      { header: '地图大小', question: '地图多大？', options: [{ label: '13×13' }, { label: '26×26' }] },
    ] }), 'tool_calls'),
    async send => {
      for (const [index, part] of FINAL_ANSWER.match(/[\s\S]{1,24}/g).entries()) {
        send(chunk({ content: part }));
        if (index === 6) await hold(); else await delay(40);
      }
      return chunk({}, 'stop');
    },
  ];
  const errors = [];
  async function respond(request, response) {
    let body = '';
    for await (const part of request) body += part;
    const { messages, tools } = JSON.parse(body);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const lastUserText = messages.at(-1)?.role === 'user' ? JSON.stringify(messages.at(-1).content) : '';
    if (lastUserText.includes('a guess of their next message')) {
      response.end(chunk({ content: '把关卡做成可编辑的 JSON' }, 'stop') + END);
      return;
    }
    const isTask = messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('坦克'));
    // Side requests such as a session title get a short answer.
    if (!isTask || !Array.isArray(tools) || tools.length === 0) {
      response.end(chunk({ content: '坦克对战：TypeScript + Vite' }, 'stop') + END);
      return;
    }
    const round = messages.filter(message => message.role === 'assistant' && message.tool_calls?.length).length;
    const turn = turns[Math.min(round, turns.length - 1)];
    response.end(await turn(text => response.write(text)) + END);
  }
  const server = createServer((request, response) => respond(request, response).catch(error => {
    errors.push(String(error));
    response.destroy(error);
  }));
  return { server, errors, release: () => holds.shift()?.() };
}

async function writeConfig(home, port) {
  await mkdir(path.join(home, '.kodax'), { recursive: true });
  await writeFile(path.join(home, '.kodax', 'config.json'), JSON.stringify({
    provider: 'acceptance-local', permissionMode: 'accept-edits', customProviders: [{
      name: 'acceptance-local', protocol: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKeyEnv: 'KODAX_ACCEPTANCE_KEY', model: 'deepseek-flash', contextWindow: 1000000, maxOutputTokens: 4096,
    }],
  }));
}

const CAMPBELL = ['#0c0c0c', '#c50f1f', '#13a10e', '#c19c00', '#0037da', '#881798', '#3a96dd', '#cccccc',
  '#767676', '#e74856', '#16c60c', '#f9f1a5', '#3b78ff', '#b4009e', '#61d6d6', '#f2f2f2'];

function paletteColor(index) {
  if (index < 16) return CAMPBELL[index];
  if (index < 232) {
    const steps = [0, 95, 135, 175, 215, 255];
    const offset = index - 16;
    return `rgb(${steps[Math.floor(offset / 36)]},${steps[Math.floor(offset / 6) % 6]},${steps[offset % 6]})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray},${gray},${gray})`;
}

function cellColor(rgb, palette, value, fallback) {
  if (rgb) return `#${value.toString(16).padStart(6, '0')}`;
  return palette ? paletteColor(value) : fallback;
}

function cellHtml(cell) {
  let fg = cellColor(cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor(), '#cccccc');
  let bg = cellColor(cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor(), 'transparent');
  if (cell.isInverse()) [fg, bg] = [bg === 'transparent' ? '#0c0c0c' : bg, fg];
  const style = `color:${fg};background:${bg};${cell.isBold() ? 'font-weight:700;' : ''}${cell.isDim() ? 'opacity:.6;' : ''}`
    + `${cell.isItalic() ? 'font-style:italic;' : ''}${cell.isUnderline() ? 'text-decoration:underline;' : ''}`
    + `${cell.getWidth() === 2 ? 'display:inline-block;width:2ch;' : ''}`;
  const text = (cell.getChars() || ' ').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  return `<span style="${style}">${text}</span>`;
}

function openTerminal(pass, workspace) {
  const cols = pass.cols ?? COLS;
  const terminal = new Terminal({ cols, rows: ROWS, scrollback: 5000, allowProposedApi: true });
  terminal.loadAddon(new Unicode11Addon());
  terminal.unicode.activeVersion = '11';
  const inherited = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !['NO_COLOR', 'KODAX_FULLSCREEN'].includes(name.toUpperCase())));
  const child = pty.spawn(process.execPath, [path.join(repo, 'scripts', 'kodax-bin.cjs'),
    '--provider', 'acceptance-local', '--model', 'deepseek-flash', '--effort', 'off'], {
    name: 'xterm-256color', cols, rows: ROWS, cwd: workspace.work,
    env: { ...inherited, ...pass.env, HOME: workspace.home, USERPROFILE: workspace.home,
      KODAX_HOME: path.join(workspace.home, '.kodax'), KODAX_ACCEPTANCE_KEY: 'local-fixture-only', KODAX_TRACING: '0',
      TERM: 'xterm-256color', COLORTERM: 'truecolor', CI: 'false', FORCE_COLOR: '3' },
  });
  let raw = '';
  let exited;
  const exit = new Promise(resolve => child.onExit(value => { exited = value; resolve(value); }));
  child.onData(data => { raw += data; terminal.write(data); });
  // Answer terminal cursor/device queries through an actual terminal emulator.
  terminal.onData(data => child.write(data));
  const rows = () => {
    const buffer = terminal.buffer.active;
    return Array.from({ length: ROWS }, (_, index) => buffer.getLine(buffer.viewportY + index));
  };
  return {
    exit, get exited() { return exited; },
    screen: () => rows().map(line => line?.translateToString(true) ?? '').join('\n'),
    html() {
      const cell = terminal.buffer.active.getNullCell();
      const lines = rows().map(line => {
        let html = '';
        for (let x = 0; x < cols; x += 1) {
          line?.getCell(x, cell);
          if (line && cell.getWidth() !== 0) html += cellHtml(cell);
        }
        return html;
      });
      return '<!doctype html><meta charset="utf-8"><style>body{margin:0;background:#0c0c0c}'
        + 'pre{margin:0;padding:8px;font:14px/1.25 "Cascadia Mono","Sarasa Mono SC","Microsoft YaHei Mono",Consolas,monospace;white-space:pre}'
        + `</style><pre>${lines.join('\n')}</pre>`;
    },
    raw: () => raw,
    async type(text) { child.write(text); await delay(300); },
    dispose() { if (!exited) child.kill(); terminal.dispose(); },
  };
}

async function saveStage(pass, terminal, stage, htmlFiles) {
  await delay(500); // Let the frame settle before reading it.
  const base = path.join(artifacts, `${pass.name}-${stage}`);
  await writeFile(`${base}.txt`, terminal.screen());
  await writeFile(`${base}.ansi`, terminal.raw());
  await writeFile(`${base}.html`, terminal.html());
  htmlFiles.push(`${base}.html`);
  process.stdout.write(`saved ${pass.name}-${stage}\n`);
}

// Host facts come over the v2 Host protocol, from a second client of the Host the REPL started.
async function openTaskView(home) {
  const client = await ensureKodaXHostClient({ homeDir: home, client: { name: 'kodax-tui-capture', version: '1' } });
  const sessions = (await client.call('session.list', {})).items;
  assert.equal(sessions.length, 1, 'The scripted task must run in one Session');
  const state = { client, view: undefined };
  state.observation = await client.observeSession(sessions[0].id, { onView: view => { state.view = view; } });
  return state;
}

async function runScript(pass, terminal, provider, workspace, htmlFiles) {
  const stage = name => saveStage(pass, terminal, name, htmlFiles);
  await waitFor('REPL ready', () => /deepseek-flash|acceptance-local/.test(terminal.screen()), 60_000);
  await delay(1500);
  await stage('welcome');
  if (pass.name === 'fullscreen') {
    // Navigate welcome action list with ↑/Enter to open Changelog, then Esc back to welcome.
    await terminal.type('\x1b[A');
    await terminal.type('\x1b[A');
    await waitFor('changelog action highlighted', () => /❯ Changelog/.test(terminal.screen()));
    await terminal.type('\r');
    await waitFor('changelog overlay open', () => /◆ Changelog/.test(terminal.screen()));
    await stage('changelog');
    await terminal.type('\x1b');
    await waitFor('returned to welcome', () => /Resume session/.test(terminal.screen()));
  }
  await terminal.type(PROMPT);
  await terminal.type('\r');
  await waitFor('first answer text', () => /TypeScript \+ Vite 搭框架/.test(terminal.screen()));
  await delay(1200);
  await stage('run');
  await terminal.type('顺便加一个暂停键');
  await stage('run-typing');
  await terminal.type('\x15'); // Ctrl+U drops the draft so it is never sent.
  provider.release();
  await waitFor('question', () => /敌人强度/.test(terminal.screen()));
  const host = await openTaskView(workspace.home);
  try {
    const question = await waitFor('Host question interaction', () => host.view?.interactions[0]);
    assert.equal(question.kind, 'question_multi', 'Both questions must reach the Host as one interaction');
    await stage('ask');
    await terminal.type('\r');
    await waitFor('second question', () => /地图多大/.test(terminal.screen()));
    await stage('ask-2');
    await terminal.type('\r');
    await waitFor('submit confirmation tab', () => /Review & submit|Submit answers/.test(terminal.screen()));
    await stage('ask-submit');
    await terminal.type('\r');
    await waitFor('streaming answer', () => /做好了|玩法/.test(terminal.screen()));
    await stage('live');
    provider.release();
    await waitFor('final answer', () => /寻路没有自动测试/.test(terminal.screen()));
    await waitFor('Host Run completed', () => host.view.runs.length > 0
      && host.view.runs.every(run => run.phase === 'completed') && host.view.interactions.length === 0);
    assert.ok(host.view.items.some(item => item.type === 'assistant' && item.text.includes('寻路没有自动测试')),
      'The final answer must reach the Host view');
    await waitFor('next-step suggestion shown', () => /把关卡做成可编辑的 JSON/.test(terminal.screen()));
    await delay(300);
    await stage('done');
    if (pass.name === 'fullscreen') {
      // Right arrow fills the ghost suggestion; Ctrl+U clears it so Tab then focuses transcript.
      await terminal.type('\x1b[C');
      await delay(200);
      await terminal.type('\x15');
      await delay(200);
      await terminal.type('\t');
      await waitFor('transcript focus hints', () => /Esc:input/.test(terminal.screen()));
      await stage('done-focus');
      // Walk up to the Edited digest: Space expands it inline, Enter opens the fullscreen diff.
      for (let step = 0; step < 8 && !/Enter:diff/.test(terminal.screen()); step += 1) {
        await terminal.type('\x1b[A');
      }
      await waitFor('edited digest selected', () => /Enter:diff/.test(terminal.screen()));
      await terminal.type(' ');
      await waitFor('edited digest expanded', () => /Space:collapse/.test(terminal.screen()));
      await stage('done-expanded');
      await terminal.type('\r');
      await waitFor('fullscreen diff overlay', () => /◆ Diff/.test(terminal.screen()));
      await terminal.type('\x1b[C');
      await waitFor('second diff file', () => /collision\.ts/.test(terminal.screen()) && /\[2\/2\]/.test(terminal.screen()));
      await stage('diff');
      await terminal.type('\x1b');
      await waitFor('returned from diff to transcript', () => /Esc:input/.test(terminal.screen()));
      // Tab from transcript moves focus into the right Task Panel (FEATURE_324 U12).
      await terminal.type('\t');
      await waitFor('task panel focused', () => /n:new/.test(terminal.screen()));
      await stage('panel');
      await terminal.type('\x1b');
      await waitFor('composer focus restored', () => /Enter:send/.test(terminal.screen()));
      // Ctrl+G opens the Session List in the left main pane while TaskPanel stays fixed (FEATURE_324 U17).
      await terminal.type('\x07');
      await waitFor('session list open', () => /this project/.test(terminal.screen()) && /↑↓:preview/.test(terminal.screen()));
      await stage('sessions');
      await terminal.type('\x1b');
      await waitFor('returned from session list', () => /Enter:send/.test(terminal.screen()));
      // /side opens SideChatPanel in the left main pane while TaskPanel stays fixed (FEATURE_324 U18).
      await terminal.type('/side');
      await terminal.type('\r');
      await terminal.type('\r');
      await waitFor('side chat open in left pane', () => /◆ Side chat/.test(terminal.screen()) && /Tasks 0\/3/.test(terminal.screen()));
      await stage('side');
      await terminal.type('\x1b');
      await waitFor('returned from side chat', () => /Enter:send/.test(terminal.screen()));
    } else if (pass.name === 'narrow') {
      await waitFor('narrow top bar task summary', () => /Tasks 0\/3/.test(terminal.screen()));
      await terminal.type('/tasks');
      await terminal.type('\r');
      await terminal.type('\r');
      await waitFor('tasks overlay open', () => /◆ Tasks & Background/.test(terminal.screen()));
      await stage('tasks');
      await terminal.type('\x1b');
      await waitFor('returned from tasks overlay', () => /Enter:send/.test(terminal.screen()));
    }
  } finally {
    host.observation.close();
    host.client.close();
  }
}

async function capturePass(pass, htmlFiles) {
  const workspace = await createWorkspace();
  const provider = createProvider(workspace.work);
  provider.server.listen(0, '127.0.0.1');
  await once(provider.server, 'listening');
  await writeConfig(workspace.home, provider.server.address().port);
  const terminal = openTerminal(pass, workspace);
  try {
    await runScript(pass, terminal, provider, workspace, htmlFiles);
    assert.deepEqual(provider.errors, [], 'The fake provider must answer every request');
    await terminal.type('/exit\r');
    await Promise.race([terminal.exit, delay(5000)]);
    return { pass: pass.name, status: 'passed' };
  } catch (error) {
    await saveStage(pass, terminal, 'error', htmlFiles);
    process.stderr.write(`FAIL ${pass.name}: ${error.stack ?? error}\n`);
    return { pass: pass.name, status: 'failed', error: String(error) };
  } finally {
    terminal.dispose();
    await terminal.exit;
    provider.server.closeAllConnections();
    provider.server.close();
  }
}

function loadChromium() {
  for (const load of [() => toolRequire('playwright-core'), () => createRequire(import.meta.url)('playwright-core')]) {
    try { return load().chromium; }
    catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
  }
  return undefined;
}

async function shootPngs(htmlFiles) {
  const chrome = process.env.KODAX_CAPTURE_CHROME;
  const chromium = loadChromium();
  if (!chrome || !chromium) {
    process.stdout.write(`PNG skipped: ${!chrome ? 'set KODAX_CAPTURE_CHROME to a Chrome or Chromium executable' : 'playwright-core is not installed'}.\n`);
    return;
  }
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 });
    for (const file of htmlFiles) {
      await page.goto(pathToFileURL(file).href);
      await page.locator('pre').screenshot({ path: file.replace(/\.html$/, '.png') });
    }
  } finally { await browser.close(); }
  process.stdout.write(`PNG: ${htmlFiles.length} screenshots.\n`);
}

const htmlFiles = [];
const results = [];
for (const pass of PASSES) results.push(await capturePass(pass, htmlFiles));
await shootPngs(htmlFiles);
await writeFile(path.join(artifacts, 'results.json'), JSON.stringify(results, null, 2));
for (const result of results) process.stdout.write(`${result.status === 'passed' ? 'PASS' : 'FAIL'} ${result.pass}\n`);
process.stdout.write(`Artifacts: ${artifacts}\n`);
if (results.some(result => result.status !== 'passed')) process.exitCode = 1;
