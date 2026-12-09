import { spawnSync } from 'node:child_process';
import { posix, isAbsolute } from 'node:path';
import { performance } from 'node:perf_hooks';
import { digest, validatePath } from './contracts.mjs';
import { sha, requireInput, inventory } from './scheduler.mjs';

export const discoveryLimits = Object.freeze({ files: 2000, fileBytes: 1024 ** 2,
  sourceBytes: 32 * 1024 ** 2, edges: 50_000, milliseconds: 60_000 });
const sourceFile = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const configs = ['tsconfig.json', 'tsconfig.next.json'];
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const queryIndexes = new WeakMap();
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const safePath = (path) => { try { validatePath(path, { write: false }); return true; } catch { return false; } };
const regular = (row) => row?.mode === '100644' || row?.mode === '100755';
const config = (path) => configs.includes(path) || /(^|\/)package\.json$/.test(path);
const compilerConfig = /(^|\/)tsconfig(?:\.[A-Za-z0-9_-]+)*\.json$/;
// Git's inventory can also contain regular documentation and other assets
// with interior spaces. Reuse the strict grammar on a space-mapped spelling,
// but keep the exact Git name for collision and descendant checks.
const inventoryPath = (path) => path.split('/').every((part) => part.trim() === part) &&
  safePath(path.replaceAll(' ', '_'));
const scriptKind = (ts, path) => path.endsWith('.tsx') ? ts.ScriptKind.TSX : path.endsWith('.jsx') ? ts.ScriptKind.JSX :
  /\.[cm]?js$/.test(path) ? ts.ScriptKind.JS : /\.json$/.test(path) ? ts.ScriptKind.JSON : ts.ScriptKind.TS;

function gitReader(directory, deadline) {
  requireInput(typeof directory === 'string' && isAbsolute(directory), 'DISCOVERY_DIRECTORY');
  return (args, limit, input) => {
    const timeout = Math.floor(deadline - performance.now());
    requireInput(timeout > 0, 'DISCOVERY_DEADLINE');
    const result = spawnSync('/usr/bin/git', ['--no-replace-objects', '--no-optional-locks', '-C', directory, ...args], {
      input, timeout, maxBuffer: limit, killSignal: 'SIGKILL', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C',
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' },
    });
    requireInput(!result.error && result.status === 0, 'DISCOVERY_GIT_UNAVAILABLE_OR_LIMIT');
    return result.stdout;
  };
}

function treeRows(raw, maxFiles) {
  const entries = new Map();
  const prefixes = new Map();
  const parts = utf8.decode(raw).split('\0');
  requireInput(parts.pop() === '' && parts.length <= maxFiles, 'DISCOVERY_FILE_LIMIT');
  for (const part of parts) {
    const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40}) +([0-9]+|-)\t([^\n]+)$/.exec(part);
    requireInput(match && inventoryPath(match[5]), 'DISCOVERY_UNSAFE_TREE_PATH');
    const [, mode, , blob, size, path] = match;
    const row = { mode, blob, size: size === '-' ? null : Number(size), addressable: safePath(path) };
    requireInput(row.addressable || regular(row) && !sourceFile.test(path) && !config(path) && !compilerConfig.test(path),
      'DISCOVERY_UNSAFE_TREE_PATH');
    for (let part = path; part !== '.'; part = posix.dirname(part)) {
      const folded = part.toLowerCase();
      const prior = prefixes.get(folded);
      const leaf = part === path;
      requireInput(!prior || (!leaf && !prior.leaf && prior.path === part), 'DISCOVERY_UNSAFE_TREE_PATH');
      prefixes.set(folded, { path: part, leaf });
    }
    entries.set(path, row);
  }
  return { entries, prefixes };
}

function blobBytes(read, rows, maxBytes) {
  if (!rows.size) return new Map();
  const raw = read(['cat-file', '--batch'], maxBytes + rows.size * 96, [...rows.keys()].join('\n') + '\n');
  const blobs = new Map();
  let offset = 0;
  for (const [blob, size] of rows) {
    const header = `${blob} blob ${size}\n`;
    requireInput(raw.toString('ascii', offset, offset + header.length) === header, 'DISCOVERY_BLOB_MISMATCH');
    offset += header.length;
    requireInput(raw[offset + size] === 10, 'DISCOVERY_BLOB_MISMATCH');
    blobs.set(blob, raw.subarray(offset, offset + size));
    offset += size + 1;
  }
  requireInput(offset === raw.length, 'DISCOVERY_BLOB_MISMATCH');
  return blobs;
}

function extract(ts, kind, bytes, budget, deadline) {
  const refs = [];
  const emit = (kind, expression, node, symbols = []) => {
    requireInput(refs.length < budget, 'DISCOVERY_EDGE_LIMIT');
    refs.push({ kind, specifier: expression && ts.isStringLiteralLike(expression) ? expression.text : null,
      symbols, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
  };
  const file = ts.createSourceFile('source', utf8.decode(bytes), ts.ScriptTarget.Latest, true, kind);
  if (file.parseDiagnostics.length) return [{ kind: 'parse', specifier: null, symbols: [],
    line: file.getLineAndCharacterOfPosition(file.parseDiagnostics[0].start ?? 0).line + 1 }];
  const simple = (node) => node?.text ?? '*';
  const names = (binding) => binding?.elements ? binding.elements.map((item) => simple(item.propertyName ?? item.name)) :
    [simple(binding?.name)];
  const visit = (node) => {
    requireInput(performance.now() < deadline, 'DISCOVERY_DEADLINE');
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      if (clause?.name || !bindings || !ts.isNamedImports(bindings)) {
        emit(clause?.isTypeOnly ? 'type_import' : 'import', node.moduleSpecifier, node,
          clause?.name ? ['default', ...(bindings && ts.isNamespaceImport(bindings) ? ['*'] : [])] : names(bindings));
      }
      if (bindings && ts.isNamedImports(bindings)) for (const item of bindings.elements) {
        emit(clause.isTypeOnly || item.isTypeOnly ? 'type_import' : 'import', node.moduleSpecifier, item,
          [simple(item.propertyName ?? item.name)]);
      }
      if (bindings && ts.isNamedImports(bindings) && bindings.elements.length === 0 && !clause?.name) {
        emit('import', node.moduleSpecifier, node);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const clause = node.exportClause;
      if (clause && ts.isNamedExports(clause) && clause.elements.length) for (const item of clause.elements) {
        emit(node.isTypeOnly || item.isTypeOnly ? 'type_export' : 'export', node.moduleSpecifier, item,
          [simple(item.propertyName ?? item.name)]);
      } else emit(node.isTypeOnly ? 'type_export' : 'export', node.moduleSpecifier, node, names(clause));
    } else if (ts.isImportTypeNode(node)) {
      emit('import_type_expression', ts.isLiteralTypeNode(node.argument) ? node.argument.literal : null, node,
        [node.qualifier?.getText(file) ?? '*']);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      emit('require', node.moduleReference.expression, node);
    } else if (ts.isCallExpression(node)) {
      const target = node.expression;
      if (target.kind === ts.SyntaxKind.ImportKeyword) emit('dynamic_import', node.arguments[0], node);
      if ((ts.isIdentifier(target) && target.text === 'require') ||
          (ts.isPropertyAccessExpression(target) && ['require.resolve', 'module.require'].includes(target.getText(file)))) {
        emit('require', node.arguments[0], node);
      }
    } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL' &&
      node.arguments?.[1]?.getText(file) === 'import.meta.url') {
      emit('url', node.arguments[0], node);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return refs;
}

function resolver(ts, entries, configText) {
  const directories = new Set(['/']);
  for (const path of entries.keys()) {
    for (let dir = posix.dirname('/' + path); !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir);
  }
  const host = {
    fileExists: (path) => {
      const row = entries.get(path.slice(1));
      return row?.addressable && regular(row) || false;
    },
    readFile: (path) => configText.get(path.slice(1)),
    directoryExists: (path) => directories.has(path),
    getCurrentDirectory: () => '/',
    useCaseSensitiveFileNames: true,
  };
  const options = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, allowJs: true, resolveJsonModule: true };
  const cache = ts.createModuleResolutionCache('/', (path) => path, options);
  const formats = new Map();
  const sourceFormat = (from) => {
    if (/\.(?:mjs|mts)$/.test(from)) return ts.ModuleKind.ESNext;
    if (/\.(?:cjs|cts)$/.test(from)) return ts.ModuleKind.CommonJS;
    const directory = posix.dirname('/' + from);
    if (formats.has(directory)) return formats.get(directory);
    let result = ts.ModuleKind.CommonJS;
    for (let dir = directory; ; dir = posix.dirname(dir)) {
      const text = configText.get(posix.join(dir, 'package.json').slice(1));
      if (text !== undefined) {
        try { if (JSON.parse(text).type === 'module') result = ts.ModuleKind.ESNext; }
        catch { result = null; }
        break;
      }
      if (dir === '/') break;
    }
    formats.set(directory, result);
    return result;
  };
  return (from, specifier, kind) => {
    if (!specifier.startsWith('./') && !specifier.startsWith('../')) return { gap: 'external_or_alias' };
    const parts = [...posix.dirname(from).split('/').filter((part) => part !== '.')];
    for (const segment of specifier.split('/')) {
      if (segment === '..') {
        if (!parts.length) return { gap: 'unsafe_reference' };
        parts.pop();
      } else if (segment !== '.') parts.push(segment);
    }
    const exact = parts.join('/');
    if (!safePath(exact)) return { gap: 'unsafe_reference' };
    if (entries.has(exact) && !regular(entries.get(exact))) return { gap: 'nonregular_reference' };
    if (kind === 'url') return regular(entries.get(exact)) ? { to: exact } : { gap: 'unresolved_internal' };
    // TS uses NodeNext extension substitution. Runtime URLs above use exact bytes.
    const mode = kind === 'require' ? ts.ModuleKind.CommonJS : kind === 'dynamic_import' ? ts.ModuleKind.ESNext : sourceFormat(from);
    if (mode === null) return { gap: 'ambiguous_internal' };
    const candidate = ts.resolveModuleName(specifier, '/' + from,
      options, host, cache, undefined, mode).resolvedModule?.resolvedFileName?.slice(1);
    if (candidate && entries.get(candidate)?.addressable && regular(entries.get(candidate))) return { to: candidate };
    return { gap: 'unresolved_internal' };
  };
}

// Reviewer process cache. Keep one graph and reuse only syntax extraction across
// tree changes. Resolution always runs against the new tracked inventory.
export function createScopeDiscovery() {
  let latest;
  let extracted = new Map();
  return async function discover({ directory, commit, tree }, { verify, limits = discoveryLimits } = {}) {
    try {
      requireInput(sha(commit) && sha(tree) && verify?.('reviewed_discovery_tree', { commit, tree }) === true,
        'DISCOVERY_PIN_UNVERIFIED');
      requireInput(process.versions.node.split('.')[0] === '22', 'NODE_22_UNAVAILABLE');
      for (const [name, ceiling] of Object.entries(discoveryLimits)) {
        requireInput(Number.isSafeInteger(limits[name]) && limits[name] > 0 && limits[name] <= ceiling, 'DISCOVERY_INVALID_LIMIT');
      }
      const deadline = performance.now() + limits.milliseconds;
      const { default: ts } = await import('typescript').catch(() => { throw new Error('TYPESCRIPT_UNAVAILABLE'); });
      const read = gitReader(directory, deadline);
      requireInput(read(['cat-file', '-t', commit], 32).toString('ascii') === 'commit\n', 'DISCOVERY_COMMIT_REQUIRED');
      const revision = read(['cat-file', 'commit', commit], 128 * 1024).toString('ascii');
      requireInput(revision.startsWith(`tree ${tree}\n`), 'DISCOVERY_TREE_MISMATCH');
      const identity = digest({ tree, parser: ts.version, resolver: 'gf07-nodenext-v2', limits });
      if (latest?.identity === identity) return { status: latest.status, commit, graph: latest };
      const { entries, prefixes } = treeRows(read(['ls-tree', '-r', '-l', '-z', '--full-tree', tree], limits.files * 340 + 1), limits.files);
      const eligible = [...entries].filter(([path, row]) => regular(row) && (sourceFile.test(path) || config(path)));
      const wanted = new Map();
      let bytes = 0;
      for (const [path, row] of eligible) {
        requireInput(Number.isSafeInteger(row.size) && row.size <= limits.fileBytes, 'DISCOVERY_BLOB_LIMIT');
        bytes += row.size;
        requireInput(bytes <= limits.sourceBytes, 'DISCOVERY_SOURCE_LIMIT');
        if (config(path) || !extracted.has(`${ts.version}:${scriptKind(ts, path)}:${row.blob}`)) wanted.set(row.blob, row.size);
      }
      const contents = blobBytes(read, wanted, limits.sourceBytes);
      const configText = new Map(eligible.filter(([path]) => config(path)).map(([path, row]) => [path, utf8.decode(contents.get(row.blob))]));
      const resolve = resolver(ts, entries, configText);
      const forward = new Map();
      const reverse = new Map();
      const nextExtraction = new Map();
      const incomplete = new Set();
      let count = 0;
      const append = (index, path, neighbor, edge, fits) => {
        if (!index.has(path)) index.set(path, { edges: [], groups: new Map(), oversized: 0 });
        const adjacency = index.get(path);
        adjacency.edges.push(edge);
        if (!fits) {
          adjacency.oversized++;
          return;
        }
        // Keep references to the original occurrences in tracked traversal order.
        if (!adjacency.groups.has(neighbor)) adjacency.groups.set(neighbor, []);
        adjacency.groups.get(neighbor).push(edge);
      };
      const add = (from, row, occurrence, result) => {
        requireInput(++count <= limits.edges, 'DISCOVERY_EDGE_LIMIT');
        const edge = { from, blob: row.blob, ...occurrence, ...result };
        const fits = !(edge.specifier?.length > 240 || edge.symbols.some((symbol) => symbol.length > 240));
        append(forward, from, result.to, edge, fits);
        if (result.to) append(reverse, result.to, from, edge, fits);
        else incomplete.add(result.gap);
      };
      for (const [path, row] of entries) {
        if (!regular(row)) add(path, row, { kind: 'tracked_entry', line: 1, symbols: [], specifier: null }, { gap: 'nonregular_entry' });
      }
      for (const [path, row] of eligible) {
        requireInput(performance.now() < deadline, 'DISCOVERY_DEADLINE');
        if (config(path)) {
          const parsed = ts.parseConfigFileTextToJson(path, configText.get(path));
          const options = parsed.config?.compilerOptions ?? {};
          if (parsed.error || (!/package\.json$/.test(path) && (['paths', 'baseUrl', 'rootDirs', 'moduleSuffixes', 'customConditions']
            .some((name) => options[name] !== undefined) || ['module', 'moduleResolution'].some((name) =>
            options[name] !== undefined && String(options[name]).toLowerCase() !== 'nodenext') ||
            (parsed.config?.extends && parsed.config.extends !== './tsconfig.json')))) {
            add(path, row, { kind: 'configuration', line: 1, symbols: [], specifier: null }, { gap: 'unsupported_configuration' });
          }
          continue;
        }
        const kind = scriptKind(ts, path);
        const id = `${ts.version}:${kind}:${row.blob}`;
        const refs = nextExtraction.get(id) ?? extracted.get(id) ?? extract(ts, kind, contents.get(row.blob), limits.edges - count, deadline);
        nextExtraction.set(id, refs);
        for (const occurrence of refs) {
          requireInput(performance.now() < deadline, 'DISCOVERY_DEADLINE');
          add(path, row, occurrence, occurrence.kind === 'parse' ? { gap: 'parse' } : occurrence.specifier === null ?
            { gap: 'nonliteral' } : resolve(path, occurrence.specifier, occurrence.kind));
        }
      }
      const status = incomplete.size ? 'PARTIAL' : 'INDEXED';
      // Expose reads and copies, keeping cached indexes private to this tree.
      latest = Object.freeze({ identity, tree, status, files: entries.size, bytes, edges: count,
        gaps: Object.freeze([...incomplete].sort()), path: (path) => {
          const row = entries.get(path);
          return row ? { ...row, regular: regular(row) } : null;
        }, descendants: (path) => [...entries.keys()].filter((name) => name.startsWith(path + '/')),
        aliases: (path) => {
          for (let part = path; part !== '.'; part = posix.dirname(part)) {
            const prefix = prefixes.get(part.toLowerCase());
            if (prefix && prefix.path !== part) return true;
            if (part !== path && entries.has(part)) return true;
          }
          return false;
        },
        edgesAt: (path, direction) => structuredClone((direction === 'reverse' ? reverse : forward).get(path)?.edges ?? []) });
      queryIndexes.set(latest, { forward, reverse });
      extracted = nextExtraction;
      return { status, commit, graph: latest };
    } catch (error) {
      const code = error?.message;
      return { status: ['NODE_22_UNAVAILABLE', 'TYPESCRIPT_UNAVAILABLE'].includes(code) ? 'UNAVAILABLE' : 'HELD',
        reason: /^(DISCOVERY_[A-Z_]+|NODE_22_UNAVAILABLE|TYPESCRIPT_UNAVAILABLE)$/.test(code) ? code : 'DISCOVERY_READ_OR_PARSE_REFUSED' };
    }
  };
}

function* roundRobin(iterators) {
  while (iterators.length) {
    const pending = [];
    for (const iterator of iterators) {
      const { value, done } = iterator.next();
      if (done) continue;
      pending.push(iterator);
      yield value;
    }
    iterators = pending;
  }
}

function* neighbors(row) {
  for (const [path, occurrences] of row.adjacency?.groups ?? []) {
    if (path !== undefined) yield { row, path, occurrences };
  }
}

function* evidence(row, occurrences, start) {
  for (let i = start; i < occurrences.length; i++) yield { row, edge: occurrences[i] };
}

export function queryScope(index, { commit, tree, roots, direction, maxPaths = 128, maxEdges = 256 }) {
  requireInput(index.graph && index.commit === commit && index.graph.tree === tree, 'DISCOVERY_STALE_GRAPH');
  requireInput(['forward', 'reverse'].includes(direction) && inventory(roots, (root) =>
    safePath(root?.path) && index.graph.path(root.path)?.regular && ['entry', 'dispatch', 'registry', 'alternative'].includes(root.kind), 32) &&
    roots.length > 0 && Number.isSafeInteger(maxPaths) && maxPaths >= roots.length && maxPaths <= 256 &&
    Number.isSafeInteger(maxEdges) && maxEdges > 0 && maxEdges <= 256, 'DISCOVERY_QUERY_INPUT');
  roots = roots.map(({ path, kind }) => ({ path, kind })).sort((a, b) =>
    compareText(a.path, b.path) || compareText(a.kind, b.kind));
  const adjacencyIndex = queryIndexes.get(index.graph)[direction];
  const paths = new Set();
  const queue = [];
  const remaining = [];
  const edges = [];
  const gaps = new Set(index.graph.gaps);
  const admitPath = (path) => {
    paths.add(path);
    const adjacency = adjacencyIndex.get(path);
    const row = { adjacency, emitted: 0, pathLimit: 0 };
    queue.push(row);
    const unresolved = adjacency?.groups.get(undefined);
    if (unresolved) remaining.push(evidence(row, unresolved, 0));
  };
  const admitEdge = (row, edge) => {
    edges.push(edge);
    row.emitted++;
  };
  for (const { path } of roots) if (!paths.has(path)) admitPath(path);

  // Give each path in the current breadth-first layer a turn before expanding
  // the next layer. Defer repeated occurrences and unresolved edges.
  for (let start = 0; start < queue.length && edges.length < maxEdges;) {
    const end = queue.length;
    for (const { row, path, occurrences } of roundRobin(queue.slice(start, end).map(neighbors))) {
      if (!paths.has(path)) {
        if (paths.size === maxPaths) {
          row.pathLimit += occurrences.length;
          continue;
        }
        admitPath(path);
      }
      admitEdge(row, occurrences[0]);
      if (occurrences.length > 1) remaining.push(evidence(row, occurrences, 1));
      if (edges.length === maxEdges) break;
    }
    start = end;
  }
  if (edges.length < maxEdges) for (const { row, edge } of roundRobin(remaining)) {
    admitEdge(row, edge);
    if (edges.length === maxEdges) break;
  }
  const omitted = queue.flatMap(({ adjacency, emitted, pathLimit }, pathIndex) => {
    if (!adjacency || adjacency.edges.length === emitted) return [];
    const { oversized } = adjacency;
    return [{ pathIndex, oversized, pathLimit, edgeLimit: adjacency.edges.length - emitted - pathLimit - oversized }];
  });
  if (omitted.length) gaps.add('query_limit');
  return { status: gaps.size ? 'PARTIAL' : 'INDEXED', commit, tree, index: index.graph.identity,
    roots, direction, paths: [...paths], edges: structuredClone(edges), gaps: [...gaps].sort(), omitted };
}
