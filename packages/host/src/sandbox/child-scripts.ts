import { ELECTRON_NODE_ENV_SCRUB_IMPORT, ELECTRON_RUN_AS_NODE_ENV } from '@kodax-ai/agent';

export const ELECTRON_NODE_ENV_SCRUB_IMPORT_LITERAL = JSON.stringify(ELECTRON_NODE_ENV_SCRUB_IMPORT);

export const ELECTRON_RUN_AS_NODE_ENV_LITERAL = JSON.stringify(ELECTRON_RUN_AS_NODE_ENV);

const TARGET_ARGV_BOOTSTRAP = String.raw`
const { spawn } = require('node:child_process');
const { writeSync } = require('node:fs');
const input = JSON.parse(Buffer.from(process.argv[2], 'base64').toString('utf8'));
const childEnv = { ...process.env };
for (const name of Object.keys(childEnv)) {
  if (name.toLowerCase() === 'electron_run_as_node') delete childEnv[name];
}
if (input.electronRunAsNode === true) childEnv.ELECTRON_RUN_AS_NODE = '1';
const child = spawn(input.command, input.args, {
  cwd: input.cwd,
  env: childEnv,
  shell: false,
  stdio: ['inherit', 'inherit', 'pipe'],
  windowsHide: true,
  windowsVerbatimArguments: input.windowsVerbatimArguments === true,
});
const stop = (signal) => child.kill(signal);
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));
child.once('spawn', () => {
  writeSync(2, input.targetStartedMarker);
  child.stderr.pipe(process.stderr);
});
child.once('error', (error) => {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.exitCode = signal ? 1 : code ?? 1;
});
`;

export const TARGET_ARGV_LOADER = "eval(Buffer.from(process.argv[1],'base64').toString('utf8'))";

export const TARGET_ARGV_BOOTSTRAP_BASE64 = Buffer.from(
  TARGET_ARGV_BOOTSTRAP,
  'utf8',
).toString('base64');

export const WINDOWS_STANDALONE_BROKER_GATE_SOURCE = String.raw`
const { spawn } = require('node:child_process');
const { createWriteStream } = require('node:fs');
const { readFile, rm } = require('node:fs/promises');
const readline = require('node:readline');
const input = readline.createInterface({ input: process.stdin, terminal: false });
input.once('line', async (gate) => {
  input.close();
  if (gate !== 'go') { process.exitCode = 125; return; }
  const launchFile = process.argv[1];
  const launch = JSON.parse(await readFile(launchFile, 'utf8'));
  await rm(launchFile, { force: true });
  const child = spawn(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    shell: false,
    stdio: launch.controlPipe === true
      ? ['pipe', 'pipe', 'pipe', 'pipe']
      : ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  if (launch.controlPipe === true && child.stdio[3]) {
    child.stdio[3].pipe(createWriteStream(null, { fd: 3, autoClose: false }));
  }
  child.once('error', (error) => {
    process.stderr.write(String(error?.message ?? error));
    process.exitCode = 1;
  });
  child.once('close', (code) => { process.exitCode = Number.isInteger(code) ? code : 1; });
});
`;
