/** Check emitted, statically resolvable load-time dependencies, including workspace subpaths. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path/posix';
import ts from 'typescript';

const sources = new Set();
const entries = new Map();
const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
function collect(dir) {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    const name = path.join(dir, item.name);
    if (item.isDirectory()) {
      if (!['fixtures', '__tests__', '__contract-tests__'].includes(item.name)) collect(name);
    } else if (extensions.includes(path.extname(name)) && !/\.(test|spec|bench|eval|d)\.[^.]+$/.test(name)) {
      sources.add(name);
    }
  }
}

for (const workspace of readdirSync('packages')) {
  const dir = path.join('packages', workspace);
  if (!existsSync(dir + '/src') || !existsSync(dir + '/package.json')) continue;
  collect(dir + '/src');
  const pkg = JSON.parse(readFileSync(dir + '/package.json', 'utf8'));
  for (const [subpath, target] of Object.entries(pkg.exports ?? { '.': pkg.main })) {
    const entry = typeof target === 'string' ? target : target?.import ?? target?.default ?? target?.require;
    if (typeof entry === 'string') {
      entries.set(pkg.name + (subpath === '.' ? '' : subpath.slice(1)), path.join(dir, entry.replace(/^(\.\/)?dist\//, 'src/')));
    }
  }
}
if (existsSync('src')) collect('src');

const patterns = [...entries].filter(([key]) => key.includes('*'))
  .sort(([left], [right]) => right.indexOf('*') - left.indexOf('*'));

function workspaceEntry(specifier) {
  if (entries.has(specifier)) return entries.get(specifier);
  for (const [key, target] of patterns) {
    const [prefix, suffix] = key.split('*');
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix)) {
      const match = specifier.slice(prefix.length, specifier.length - suffix.length);
      return target.replaceAll('*', match);
    }
  }
}

function resolveSource(file, specifier) {
  const target = specifier.startsWith('.') ? path.join(path.dirname(file), specifier) : workspaceEntry(specifier);
  if (!target) return;
  const base = target.replace(/\.[cm]?[jt]sx?$/, '');
  return [target, ...extensions.map(ext => base + ext), ...extensions.map(ext => base + '/index' + ext)]
    .find(candidate => sources.has(candidate));
}

function dependencies(file) {
  const source = readFileSync(file, 'utf8');
  const emitted = /\.[cm]?tsx?$/.test(file) ? ts.transpileModule(source, {
    fileName: file,
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX },
  }).outputText : source;
  const ast = ts.createSourceFile(file, emitted, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edges = new Set();
  function visit(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) specifier = node.arguments[0];
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const target = resolveSource(file, specifier.text);
      if (target) edges.add(target);
    }
    // Ordinary function bodies are deferred. Immediately invoked expressions execute at load.
    if (ts.isFunctionLike(node)) {
      let expression = node;
      while (ts.isParenthesizedExpression(expression.parent)) expression = expression.parent;
      if (!ts.isCallExpression(expression.parent) || expression.parent.expression !== expression) return;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return edges;
}

function findCycles(graph) {
  const visited = new Set();
  const active = new Set();
  const trail = [];
  const cycles = [];
  function walk(node) {
    if (active.has(node)) {
      cycles.push([...trail.slice(trail.indexOf(node)), node]);
      return;
    }
    if (visited.has(node)) return;
    visited.add(node);
    active.add(node);
    trail.push(node);
    for (const next of graph.get(node)) walk(next);
    trail.pop();
    active.delete(node);
  }
  for (const node of graph.keys()) walk(node);
  return cycles;
}

const graph = new Map([...sources].map(file => [file, dependencies(file)]));
const packages = new Map();
const owner = file => file.startsWith('packages/') ? file.split('/')[1] : '(root)';
for (const [file, edges] of graph) {
  const name = owner(file);
  if (!packages.has(name)) packages.set(name, new Set());
  for (const edge of edges) {
    if (owner(edge) !== name) packages.get(name).add(owner(edge));
  }
}
const cycles = [...findCycles(graph), ...findCycles(packages)];
for (const cycle of cycles) process.stderr.write(cycle.join(' -> ') + '\n');
process.stdout.write(cycles.length + ' cycles across ' + sources.size + ' production modules\n');
if (cycles.length) process.exitCode = 1;
