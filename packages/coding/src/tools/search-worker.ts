import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import ignore from 'ignore';
import { Minimatch } from 'minimatch';
import type { SearchPage, SearchRequest } from './guarded-glob.js';
import { readBoundedText } from './bounded-text.js';

const { request, guarded, dynamic, homes, ignoredDirectories, url } = workerData as {
  request: SearchRequest; guarded: boolean; dynamic: boolean; homes: string[]; ignoredDirectories: string[]; url: string;
};
const { root, regex, query, caseSensitive = false } = request;
const page: SearchPage = { entries: [], items: [], matches: 0, candidates: 0, scanned: 0, skipped: 0, errors: [], more: false };
const port = parentPort!;
const MAX_ENTRIES = 100_000;
let visited = 0;
let directories = 0;

function ask<T>(type: string, file: string): Promise<T> {
  return new Promise(resolve => { port.once('message', resolve); port.postMessage({ type, file }); });
}

function findRg(): string | undefined {
  const require = createRequire(url);
  try {
    const binary = require('@vscode/ripgrep').rgPath as string;
    if (binary && fs.existsSync(binary)) return binary;
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error; }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir) || path.resolve(dir) === path.resolve(root)) continue;
    const file = path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg');
    if (fs.existsSync(file)) return file;
  }
}

function skip(file: string, error: unknown): void {
  page.skipped++;
  if (page.errors.length < 8) page.errors.push(`${file}: ${String(error)}`.slice(0, 300));
}

// Dynamic policies cannot be compiled to rg globs. Ask before descending,
// including for literal patterns, and never follow directory junctions.
async function* walk(dir: string, parentRules: ((file: string) => boolean)[] = []): AsyncGenerator<string> {
  if (++directories > 4096 || parentRules.length > 128) { page.incomplete = 'Directory limit reached'; return; }
  if (dynamic && dir !== root && !await ask<boolean>('directory', dir)) return;
  const rules = parentRules.slice();
  const ignoreFile = path.join(dir, '.gitignore');
  try {
    const info = fs.lstatSync(ignoreFile, { throwIfNoEntry: false });
    if (info?.isFile() && (!dynamic || await ask<boolean>('file', ignoreFile))) {
      const filter = ignore().add(await readBoundedText(ignoreFile));
      rules.push(file => filter.ignores(path.relative(dir, file).split(path.sep).join('/') + (file.endsWith(path.sep) ? '/' : '')));
    }
    const stream = fs.opendirSync(dir);
    try {
      for (let entry; (entry = stream.readSync());) {
        if (++visited > MAX_ENTRIES) { page.incomplete = 'Entry limit reached'; return; }
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const file = path.join(dir, entry.name);
        if (rules.some(denied => denied(file + (entry.isDirectory() ? path.sep : '')))) continue;
        if (entry.isFile()) yield file;
        else if (entry.isDirectory() && !ignoredDirectories.includes(entry.name)) yield* walk(file, rules);
        if (page.incomplete) return;
      }
    } finally { stream.closeSync(); }
  } catch (error) { skip(dir, error); }
}

async function* files(): AsyncGenerator<string> {
  const rg = !dynamic && findRg();
  if (!rg) { yield* walk(root); return; }
  let pending = '';
  let bytes = 0;
  const decoder = new TextDecoder();
  while (true) {
    const part = await ask<{ chunk?: Uint8Array; exit?: number | null }>('next', rg);
    if (!part.chunk) {
      if (part.exit === null && bytes === 0) yield* walk(root);
      else if (part.exit !== 0 && part.exit !== 1) page.incomplete = 'ripgrep traversal failed';
      return;
    }
    bytes += part.chunk.length;
    if (bytes > 20 * 1024 * 1024) { page.incomplete = 'Path byte limit reached'; return; }
    const paths = (pending + decoder.decode(part.chunk, { stream: true })).split('\0');
    pending = paths.pop()!;
    for (const name of paths) {
      if (++visited > MAX_ENTRIES) { page.incomplete = 'Entry limit reached'; return; }
      const file = path.resolve(root, name);
      const relative = path.relative(root, file);
      if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative)) {
        page.incomplete = 'Invalid ripgrep result path';
        return;
      }
      yield file;
    }
  }
}

function formatContentEntry(
  filePath: string,
  lineNumber: number,
  separator: ':' | '-',
  text: string,
): string {
  const entry = `${filePath}${separator}${lineNumber}${separator} ${text}`;
  if (entry.length <= 500) return entry;
  const hint = `… [line clipped; use read offset=${lineNumber}, then its line_offset cursor]`;
  return entry.slice(0, 500 - hint.length).replace(/[\uD800-\uDBFF]$/, '') + hint;
}

function buildSnippet(line: string, query: string, caseSensitive: boolean): string {
  const haystack = caseSensitive ? line : line.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matchIndex = haystack.indexOf(needle);
  if (matchIndex < 0) {
    return line.trim();
  }
  const start = Math.max(0, matchIndex - 48);
  const end = Math.min(line.length, matchIndex + Math.min(query.length, 350) + 72);
  const snippet = line.slice(start, end).trim();
  return start > 0 ? `...${snippet}` : snippet;
}

let outputBytes = 0;
let offset = request.offset ?? 0;
function emit(entry: string): boolean {
  if (offset > 0) { offset--; return true; }
  outputBytes += Buffer.byteLength(entry) + 1;
  if ((request.limit && page.entries.length >= request.limit) || outputBytes > 50 * 1024) {
    page.more = true;
    return false;
  }
  page.entries.push(entry);
  return true;
}

function matchFile(file: string, content: string): void {
  const mode = request.kind;
  if (mode === 'glob') { emit(file); return; }
  if (query) {
    const needle = caseSensitive ? query : query.toLowerCase();
    if ((caseSensitive ? file : file.toLowerCase()).includes(needle)) {
      page.items.push({ title: file, locator: file, snippet: 'Filename/path match', score: 1, metadata: { matchType: 'path' } });
    }
    let index = 0;
    for (const line of lines(content)) {
      if (page.items.length > request.limit) return;
      index++;
      if (!(caseSensitive ? line : line.toLowerCase()).includes(needle)) continue;
      const title = `${file}:${index}`;
      page.items.push({ title, locator: title, snippet: buildSnippet(line, query, caseSensitive), score: 0.8,
        metadata: { matchType: 'content', line: index } });
    }
    return;
  }
  const before = Math.min(250, request.before ?? 0);
  const after = Math.min(250, request.after ?? 0);
  const history: string[] = [];
  let number = 0, last = 0, until = 0;
  regex!.lastIndex = 0;
  let next = request.multiline ? regex!.exec(content) : null;
  let end = -1, start = 0;
  for (const line of lines(content)) {
    number++;
    if (request.multiline) {
      while (next && next.index <= start + line.length) {
        page.matches++;
        end = Math.max(end, next.index + Math.max(1, next[0].length));
        if (request.mode === 'files_with_matches') { emit(file); return; }
        if (!next[0].length) regex!.lastIndex++;
        next = regex!.exec(content);
      }
    }
    const hit = request.multiline ? end > start : regex!.test(line);
    start += line.length + 1;
    if (hit && !request.multiline) page.matches++;
    if (request.mode === 'count') continue;
    if (hit) {
      if (request.mode === 'files_with_matches') { emit(file); return; }
      if ((before || after) && last && number - before > last + 1 && !emit('--')) return;
      for (const entry of history) if (!emit(entry)) return;
      history.length = 0;
      until = number + after;
    }
    if (number <= until) {
      if (!emit(formatContentEntry(file, number, hit ? ':' : '-', line.trim()))) return;
      last = number;
    } else if (before) {
      history.push(formatContentEntry(file, number, '-', line.trim()));
      if (history.length > before) history.shift();
    }
  }
}

function* lines(content: string): Generator<string> {
  for (let start = 0; start <= content.length;) {
    const end = content.indexOf('\n', start);
    if (end === -1) { yield content.slice(start); return; }
    yield content.slice(start, end);
    start = end + 1;
  }
}

export async function searchWorker(): Promise<void> {
  const stat = fs.statSync(root);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Expected a regular file or directory.');
  const single = stat.isFile();
  let nextProgress = 0;
  const matcher = new Minimatch(path.normalize(request.pattern ?? '**/*').split(path.sep).join('/'), { nonegate: true });
  if (!single && guarded && !await ask<boolean>('directory', root)) {
    port.postMessage({ type: 'done', page });
    return;
  }
  const scanLimit = request.kind === 'glob' ? 250 : 512;
  for await (const file of single ? [root] : files()) {
    if (!single && !matcher.match(path.relative(root, file).split(path.sep).join('/'))) continue;
    if (request.extensions && (!single || request.kind === 'grep') && !request.extensions.includes(path.extname(file).toLowerCase())) continue;
    if (++page.candidates <= request.scanOffset) continue;
    if (page.scanned === scanLimit) {
      page.incomplete = request.kind === 'glob' ? 'File limit reached; narrow path' : `File limit reached; continue with scan_offset=${request.scanOffset + page.scanned} or narrow path`;
      break;
    }
    page.scanned++;
    const precheck = dynamic || (guarded && (single || homes.some(home => !path.relative(home, file).startsWith('..'))));
    if (precheck && !await ask<boolean>('file', file)) continue;
    const previous = { entries: page.entries.length, items: page.items.length, matches: page.matches, offset, outputBytes };
    try {
      matchFile(file, request.kind === 'glob' ? '' : await readBoundedText(file));
    } catch (error) { skip(file, error); continue; }
    if (previous.entries !== page.entries.length || previous.items !== page.items.length || previous.matches !== page.matches) {
      if (guarded && !precheck && !await ask<boolean>('file', file)) {
        page.entries.length = previous.entries;
        page.items.length = previous.items;
        page.matches = previous.matches;
        offset = previous.offset;
        outputBytes = previous.outputBytes;
        page.more = false;
        continue;
      }
      if (performance.now() >= nextProgress) {
        port.postMessage({ type: 'progress', page });
        nextProgress = performance.now() + 50;
      }
    }
    if (page.more || page.items.length > request.limit) break;
  }
  port.postMessage({ type: 'done', page });
}
