/** Check emitted, statically resolvable load-time dependencies, including workspace subpaths. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path/posix';
import ts from 'typescript';
import { sdkEntriesFromPackage } from './sdk-entrypoints.mjs';

const sources = new Set();
const entries = new Map();
const workspaceNames = new Map([['@kodax-ai/kodax', '(root)']]);
const declared = new Map();
const layerEdges = new Map();
const owner = file => file.startsWith('packages/') ? file.split('/')[1] : '(root)';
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
  workspaceNames.set(pkg.name, workspace);
  declared.set(dir + '/package.json', Object.keys({
    ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies,
  }));
  for (const [subpath, target] of Object.entries(pkg.exports ?? { '.': pkg.main })) {
    const entry = typeof target === 'string' ? target : target?.import ?? target?.default ?? target?.require;
    if (typeof entry === 'string') {
      entries.set(pkg.name + (subpath === '.' ? '' : subpath.slice(1)), path.join(dir, entry.replace(/^(\.\/)?dist\//, 'src/')));
    }
  }
}
if (existsSync('src')) collect('src');
if (existsSync('package.json')) {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const bundled = sdkEntriesFromPackage(pkg);
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (!target.import) continue;
    const name = pkg.name + (subpath === '.' ? '' : subpath.slice(1));
    const source = subpath.startsWith('./artifacts')
      ? entries.get('@kodax-ai/' + subpath.slice(2))
      : bundled[path.basename(target.import, '.js')];
    if (source) entries.set(name, source);
  }
}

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

// Layer ownership includes type-only and deferred imports, even when they cannot form a load-time cycle.
function recordLayer(file, specifier) {
  const from = owner(file);
  const target = specifier.startsWith('.') ? path.join(path.dirname(file), specifier) : undefined;
  const to = target
    ? owner(target)
    : workspaceNames.get(specifier.match(/^(?:@[^/]+\/)?[^/]+/)?.[0]);
  if (!to || to === from) return;
  if (!layerEdges.has(from)) layerEdges.set(from, new Map());
  layerEdges.get(from).set(to, file);
}

for (const [file, specifiers] of declared) {
  for (const name of specifiers) recordLayer(file, name);
}

// Declared package dependencies and eager source imports both constrain build order.
const packages = new Map([...workspaceNames.values()].map(name => [name, new Set(layerEdges.get(name)?.keys())]));

function dependencies(file) {
  const source = readFileSync(file, 'utf8');
  for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) recordLayer(file, fileName);
  const staticEdges = new Set();
  const sourceAst = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visitStatic(node) {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const target = resolveSource(file, specifier.text);
      if (target && target !== file) staticEdges.add(target);
    }
    ts.forEachChild(node, visitStatic);
  }
  visitStatic(sourceAst);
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
  return { runtime: edges, static: staticEdges };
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

const STATIC_TYPE_ACYCLIC_WORKSPACES = new Set(['coding', 'repl', 'artifacts']);
const graph = new Map();
const staticGraph = new Map();
for (const file of sources) {
  const deps = dependencies(file);
  graph.set(file, deps.runtime);
  if (STATIC_TYPE_ACYCLIC_WORKSPACES.has(owner(file))) {
    staticGraph.set(file, new Set([...deps.static].filter(target => STATIC_TYPE_ACYCLIC_WORKSPACES.has(owner(target)))));
  }
}
for (const [file, edges] of graph) {
  const name = owner(file);
  if (!packages.has(name)) packages.set(name, new Set());
  for (const edge of edges) {
    if (owner(edge) !== name) packages.get(name).add(owner(edge));
  }
}
const runtimeCycles = [...findCycles(graph), ...findCycles(packages)];
const staticTypeCycles = findCycles(staticGraph);
const cycles = [...runtimeCycles, ...staticTypeCycles];
for (const cycle of runtimeCycles) process.stderr.write(cycle.join(' -> ') + '\n');
for (const cycle of staticTypeCycles) process.stderr.write('[static/type] ' + cycle.join(' -> ') + '\n');
process.stdout.write(
  cycles.length + ' cycles across ' + sources.size + ' production modules ('
  + runtimeCycles.length + ' runtime, ' + staticTypeCycles.length + ' static/type in coding/repl/artifacts)\n',
);
if (cycles.length) process.exitCode = 1;

// Follow workspace dependencies from Host so a lower package cannot reintroduce the UI.
const visitedLayers = new Set();
function checkHostLayer(name, trail) {
  if (visitedLayers.has(name)) return;
  visitedLayers.add(name);
  for (const [next, file] of layerEdges.get(name) ?? []) {
    const route = [...trail, next];
    if (next === 'repl' || next === '(root)') {
      process.stderr.write(`Forbidden Host dependency: ${route.join(' -> ')} via ${file}\n`);
      process.exitCode = 1;
    } else {
      checkHostLayer(next, route);
    }
  }
}
checkHostLayer('host', ['host']);
