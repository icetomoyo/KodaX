import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { setTimeout as schedule } from 'node:timers';
import type { KodaXToolExecutionContext } from '../types.js';
import { resolveExecutionCwd } from '../runtime-paths.js';
import { withCredentialSearchRoots } from '../permissions/agent-home-policy.js';
import { checkReadablePathEntry, hasReadablePathGuard, resolveRealBaseDir } from './readable-path-guard.js';
import type { KodaXRetrievalItem } from './types.js';

export interface SearchRequest {
  kind: 'glob' | 'grep' | 'code';
  root: string;
  pattern?: string;
  extensions?: readonly string[];
  scanOffset: number;
  limit: number;
  offset?: number;
  mode?: string;
  regex?: RegExp;
  multiline?: boolean;
  before?: number;
  after?: number;
  query?: string;
  caseSensitive?: boolean;
}

export interface SearchPage {
  entries: string[];
  items: KodaXRetrievalItem[];
  matches: number;
  candidates: number;
  scanned: number;
  skipped: number;
  errors: string[];
  more: boolean;
  incomplete?: string;
}

export const ignoredDirectories = ['.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'target', '.next', 'coverage', 'out'];

function workerUrl(): URL {
  if (import.meta.url.endsWith('.ts')) return new URL('./search-worker.ts', import.meta.url);
  const dir = path.dirname(fileURLToPath(import.meta.url));
  if (path.basename(dir) === 'tools') return new URL('./search-worker.js', import.meta.url);
  const dist = process.env.KODAX_BUNDLED === 'true' ? path.dirname(process.execPath)
    : path.basename(dir) === 'chunks' ? path.dirname(dir) : dir;
  return pathToFileURL(path.join(dist, 'search-worker.cjs'));
}

function killSearch(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once('close', resolveOnClose);
    function resolveOnClose(): void { resolve(); }
    if (process.platform === 'win32') {
      execFile(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 500 }, error => {
          if (error && child.exitCode === null) child.kill();
        });
    } else {
      const signal = (name: NodeJS.Signals) => {
        try { process.kill(-pid, name); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') child.kill(name); }
      };
      signal('SIGTERM');
      const force = schedule(() => signal('SIGKILL'), 3000);
      child.once('close', () => clearTimeout(force));
    }
  });
}

/** The parent owns the only subprocess so a wedged regex worker can always be
 * terminated. Pull one chunk at a time, including during slow policy checks. */
export async function search(request: SearchRequest, ctx: KodaXToolExecutionContext): Promise<SearchPage> {
  return hasReadablePathGuard(ctx)
    ? withCredentialSearchRoots(homes => runSearch(request, ctx, ctx.credentialOnlySearch?.() ? homes : []))
    : runSearch(request, ctx, []);
}

async function runSearch(request: SearchRequest, ctx: KodaXToolExecutionContext, homes: readonly string[]): Promise<SearchPage> {
  let page: SearchPage = { entries: [], items: [], matches: 0, candidates: 0, scanned: 0, skipped: 0, errors: [], more: false };
  const { root } = request;
  const guarded = hasReadablePathGuard(ctx);
  const dynamic = guarded && !ctx.credentialOnlySearch;
  const require = createRequire(import.meta.url);
  const url = workerUrl();
  let worker: Worker | undefined;
  let child: ChildProcess | undefined;
  let iterator: AsyncIterator<Buffer> | undefined;
  let exit: Promise<number | null> | undefined;
  const signal = ctx.abortSignal;
  signal?.throwIfAborted();
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  const cancel = () => reject(signal?.reason);
  signal?.addEventListener('abort', cancel, { once: true });
  const timer = schedule(() => { page.incomplete = 'Search timed out'; resolve(); }, 25_000);
  let stopped = false;
  const realRoot = guarded ? resolveRealBaseDir(root) : Promise.resolve(root);
  async function handle(message: { type: string; file: string; page: SearchPage }): Promise<void> {
    if (stopped) return;
    if (message.type === 'done' || message.type === 'progress') {
      page = message.page;
      if (message.type === 'done') resolve();
    } else if (message.type === 'file' || message.type === 'directory') {
      const allowed = await checkReadablePathEntry(ctx, message.file, message.type, message.file === root
        ? { baseDir: resolveExecutionCwd(ctx) } : { baseDir: root, realBaseDir: await realRoot });
      worker?.postMessage(allowed);
    } else if (message.type === 'next') {
      if (!iterator) {
        const args = ['--no-config', '--files', '--null', '--threads', '1', '--no-require-git',
          ...ignoredDirectories.flatMap(dir => ['-g', '!' + dir + '/'])];
        for (const home of homes) {
          const relative = path.relative(root, home).split(path.sep).join('/');
          if (relative.startsWith('..') || path.isAbsolute(relative) || /[*?{}[\]]/.test(relative)) continue;
          const prefix = relative ? '/' + relative : '';
          for (const pattern of ['mcp-tokens/', 'mcp-clients/', 'auth.json', 'auth.json.*', 'auth.json-*']) {
            args.push('-g', '!' + prefix + '/' + pattern);
          }
        }
        // Use an absolute executable, never a workspace-local rg.exe.
        const executable = message.file;
        child = spawn(executable, args, { cwd: root, detached: process.platform !== 'win32',
          windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
        exit = new Promise(resolveExit => {
          child!.once('error', () => resolveExit(null));
          child!.once('close', resolveExit);
        });
        iterator = child.stdout![Symbol.asyncIterator]();
      }
      const chunk = await iterator.next();
      worker?.postMessage(chunk.done ? { exit: await exit } : { chunk: chunk.value });
    }
  }
  try {
    worker = new Worker(`
      const {workerData} = require('node:worker_threads');
      (async () => {
        const mod = workerData.loader
          ? await (await import(workerData.loader)).tsImport(workerData.url, workerData.url)
          : await import(workerData.url);
        await mod.searchWorker();
      })().catch(error => { throw error; });`, {
      eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 96 },
      workerData: { request, dynamic, guarded, homes, ignoredDirectories, url: url.href,
        loader: url.href.endsWith('.ts') ? pathToFileURL(require.resolve('tsx/esm/api')).href : undefined },
    });
    worker.on('message', message => { void handle(message).catch(reject); });
    worker.on('error', reject);
    worker.on('exit', code => reject(new Error(`Search worker exited early (${code}).`)));
    await promise;
    return page;
  } finally {
    stopped = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    await Promise.all([worker?.terminate(), child && killSearch(child)]);
  }
}
