//? Regenerates docs/ai-graph.json — file/import dependency graph + TypeScript
//? TypeChecker symbol call graph. Source roots are shared with
//? `@luckystack/mcp` via `./graphRoots.json`. TypeScript is resolved from the
//? project root (must provide the JS compiler API; see ADR 0067).

import { promises as fs, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GRAPH_ROOTS = JSON.parse(readFileSync(new URL("./graphRoots.json", import.meta.url), "utf8"));
const GRAPH_ROOT_DIRS = GRAPH_ROOTS.dirs;
const GRAPH_ROOT_FILES = GRAPH_ROOTS.files;

const GOD_NODE_LIMIT = 25;
const SYMBOL_FILE_CAP = 2500;

const safe = async (promise) => {
  try { return [null, await promise]; } catch (error) { return [error, null]; }
};
const safeSync = (fn) => {
  try { return [null, fn()]; } catch (error) { return [error, null]; }
};

const toPosix = (p) => p.replaceAll("\\", "/");

const walkFiles = async (rootDir, predicate) => {
  const out = [];
  const [statErr, stat] = await safe(fs.stat(rootDir));
  if (statErr || !stat.isDirectory()) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const [readErr, entries] = await safe(fs.readdir(current, { withFileTypes: true }));
    if (readErr) continue;
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (entry.isFile() && predicate(entry.name, abs)) out.push(abs);
    }
  }
  return out.sort();
};

const readTextFile = async (absPath) => {
  const [err, content] = await safe(fs.readFile(absPath, "utf8"));
  return err ? null : content;
};

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

const SOURCE_RE = /\.(ts|tsx)$/;
const isSource = (name) => SOURCE_RE.test(name) && !name.endsWith(".d.ts") && !name.endsWith(".generated.ts");

const classify = (id, name) => {
  if (/(^|\/)_api\/[A-Za-z0-9_-]+_v\d+\.ts$/.test(id)) return "api";
  if (/(^|\/)_sync\/[A-Za-z0-9_-]+_(server|client)_v\d+\.ts$/.test(id)) return "sync";
  if (name === "page.tsx") return "page";
  if (id.startsWith("src/_functions/")) return "helper";
  if (id.startsWith("src/_components/")) return "component";
  if (id.startsWith("server/")) return "server";
  if (id.startsWith("shared/")) return "shared";
  if (id.startsWith("functions/")) return "helper";
  if (id.startsWith("luckystack/")) return "framework";
  if (!id.includes("/")) return "config";
  return "other";
};

const routeOf = (id) => {
  if (!id.startsWith("src/")) return null;
  const relSrc = id.slice("src/".length);
  const a = relSrc.match(/^(?:(.*)\/)?_api\/([A-Za-z0-9_-]+)_v(\d+)\.ts$/);
  if (a) return `api/${a[1] ? `${a[1]}/` : ""}${a[2]}/v${a[3]}`;
  const s = relSrc.match(/^(?:(.*)\/)?_sync\/([A-Za-z0-9_-]+)_(server|client)_v(\d+)\.ts$/);
  if (s) return `sync/${s[1] ? `${s[1]}/` : ""}${s[2]}/v${s[4]}`;
  return null;
};

// ---------------------------------------------------------------------------
// Import extraction + resolution
// ---------------------------------------------------------------------------

const extractImportSources = (src) => {
  const out = new Set();
  const re = /(?:import|export)\s+(?:type\s+)?(?:[^'"\n]*?\s+from\s+)?['"]([^'"\n]+)['"]/g;
  const dyn = /import\(\s*['"]([^'"\n]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) out.add(m[1]);
  while ((m = dyn.exec(src)) !== null) out.add(m[1]);
  return [...out];
};

const ALIAS_ROOTS = GRAPH_ROOT_DIRS.map((d) => `${d}/`);

const resolveTarget = (importerRel, spec, fileSet) => {
  let baseNoExt = null;
  if (spec.startsWith(".")) {
    const importerDir = path.posix.dirname(importerRel);
    baseNoExt = toPosix(path.posix.normalize(path.posix.join(importerDir, spec)));
    if (baseNoExt.startsWith("..")) return null;
  } else if (spec === "config") {
    baseNoExt = "config";
  } else if (spec.startsWith("@/")) {
    baseNoExt = `src/${spec.slice("@/".length)}`;
  } else if (ALIAS_ROOTS.some((root) => spec.startsWith(root))) {
    baseNoExt = spec;
  } else {
    return null;
  }
  baseNoExt = baseNoExt.replace(/\.(tsx?|jsx?|mjs)$/, "");
  for (const cand of [`${baseNoExt}.ts`, `${baseNoExt}.tsx`, `${baseNoExt}/index.ts`, `${baseNoExt}/index.tsx`]) {
    if (fileSet.has(cand)) return cand;
  }
  return null;
};

// ---------------------------------------------------------------------------
// Symbol-level call graph (project-root TypeScript JS API — ADR 0067)
// ---------------------------------------------------------------------------

//? Resolve `typescript` from the target project root rather than from
//? `@luckystack/mcp`'s own node_modules so the consumer's TypeScript 6 JS API
//? is used (TypeScript 7 has no JS compiler API).
const loadProjectTypeScript = (repoRoot) => {
  const projectRequire = createRequire(path.join(repoRoot, "package.json"));
  const [err, ts] = safeSync(() => projectRequire("typescript"));
  if (err || !ts) {
    console.error(
      `[ai:graph] symbol pass skipped: could not resolve \`typescript\` from ${repoRoot}. `
      + "Install TypeScript with the JavaScript compiler API (e.g. `typescript` aliased to `@typescript/typescript6`, see ADR 0067) to enable symbol call edges (import-level graph still emitted).",
    );
    return null;
  }
  if (typeof ts.createProgram !== "function" || typeof ts.findConfigFile !== "function") {
    console.error(
      `[ai:graph] symbol pass skipped: resolved \`typescript\` in ${repoRoot} does not expose the JavaScript compiler API (createProgram). `
      + "TypeScript 7 has no JS API; keep `typescript` aliased to TypeScript 6 for compiler-API tools (import-level graph still emitted).",
    );
    return null;
  }
  return ts;
};

const buildProgram = (ts, repoRoot, absFiles) => {
  const configPath =
    ts.findConfigFile(repoRoot, ts.sys.fileExists, "tsconfig.json") ??
    ts.findConfigFile(repoRoot, ts.sys.fileExists, "tsconfig.server.json");
  if (!configPath) return null;
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) return null;
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
  if (absFiles.length === 0) return null;
  return ts.createProgram(absFiles, parsed.options);
};

const projectIdOf = (repoRoot, fileName) => {
  const rel = toPosix(path.relative(repoRoot, fileName));
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  if (rel.includes("node_modules/") || rel.endsWith(".d.ts") || rel.includes(".generated.")) return null;
  return rel;
};

const namedScopeOf = (ts, node) => {
  if (ts.isFunctionDeclaration(node) && node.name) return { name: node.name.text, kind: "function" };
  if ((ts.isMethodDeclaration(node) || ts.isFunctionExpression(node)) && node.name && ts.isIdentifier(node.name)) {
    return { name: node.name.text, kind: "method" };
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return { name: node.name.text, kind: "function" };
  }
  if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
    return { name: node.name.text, kind: "method" };
  }
  return null;
};

const resolveCallee = (ts, expr, checker) => {
  let sym = checker.getSymbolAtLocation(expr);
  if (!sym && ts.isPropertyAccessExpression(expr)) sym = checker.getSymbolAtLocation(expr.name);
  if (!sym) return null;
  if (sym.flags & ts.SymbolFlags.Alias) {
    try { sym = checker.getAliasedSymbol(sym); } catch { /* keep original */ }
  }
  const decl = sym.declarations?.[0];
  if (!decl) return null;
  return { file: decl.getSourceFile().fileName, name: sym.getName() };
};

const collectSymbolGraph = (repoRoot, fileSet, absFiles) => {
  const ts = loadProjectTypeScript(repoRoot);
  if (!ts) return null;

  let program;
  try { program = buildProgram(ts, repoRoot, absFiles); } catch { return null; }
  if (!program) return null;

  const projectFileCount = program.getSourceFiles().filter((sf) => projectIdOf(repoRoot, sf.fileName) !== null).length;
  if (projectFileCount > SYMBOL_FILE_CAP) {
    console.error(`[ai:graph] symbol pass skipped: ${projectFileCount} in-project files > cap ${SYMBOL_FILE_CAP} (import-level graph still emitted).`);
    return null;
  }
  const checker = program.getTypeChecker();

  const symbols = new Map();
  const addSymbol = (file, name, kind) => {
    const id = `${file}::${name}`;
    if (!symbols.has(id)) symbols.set(id, { id, file, name, kind });
    return id;
  };
  const callEdgeSet = new Set();

  for (const sf of program.getSourceFiles()) {
    if (sf.isDeclarationFile) continue;
    const callerFile = projectIdOf(repoRoot, sf.fileName);
    if (!callerFile || !fileSet.has(callerFile)) continue;
    const walk = (node, callerId) => {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const target = resolveCallee(ts, node.expression, checker);
        if (target) {
          const calleeFile = projectIdOf(repoRoot, target.file);
          if (calleeFile && fileSet.has(calleeFile)) {
            const calleeId = addSymbol(calleeFile, target.name, "fn");
            if (calleeId !== callerId) callEdgeSet.add(`${callerId}\n${calleeId}`);
          }
        }
      }
      const named = namedScopeOf(ts, node);
      const childCaller = named ? addSymbol(callerFile, named.name, named.kind) : callerId;
      ts.forEachChild(node, (c) => walk(c, childCaller));
    };
    walk(sf, addSymbol(callerFile, "<module>", "module"));
  }

  const symbolList = [...symbols.values()].sort((a, b) => a.id.localeCompare(b.id));
  const callEdges = [...callEdgeSet].map((k) => {
    const [from, to] = k.split("\n");
    return { from, to };
  }).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  return { symbols: symbolList, callEdges };
};

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

const collectSourceFiles = async (repoRoot) => {
  const found = [];
  for (const dir of GRAPH_ROOT_DIRS) {
    found.push(...await walkFiles(path.join(repoRoot, dir), (name) => isSource(name)));
  }
  for (const file of GRAPH_ROOT_FILES) {
    const abs = path.join(repoRoot, file);
    const [err, stat] = await safe(fs.stat(abs));
    if (!err && stat.isFile()) found.push(abs);
  }
  return [...new Set(found)].sort();
};

const build = async (repoRoot) => {
  const absFiles = await collectSourceFiles(repoRoot);
  const nodes = absFiles.map((abs) => {
    const rel = toPosix(path.relative(repoRoot, abs));
    return { id: rel, kind: classify(rel, path.basename(abs)), route: routeOf(rel) };
  }).sort((a, b) => a.id.localeCompare(b.id));
  const fileSet = new Set(nodes.map((n) => n.id));

  const edgeSet = new Set();
  const forward = new Map();
  const reverse = new Map();
  for (const id of fileSet) { forward.set(id, new Set()); reverse.set(id, new Set()); }

  for (const abs of absFiles) {
    const importerRel = toPosix(path.relative(repoRoot, abs));
    const src = await readTextFile(abs);
    if (src === null) continue;
    for (const spec of extractImportSources(src)) {
      const target = resolveTarget(importerRel, spec, fileSet);
      if (!target || target === importerRel) continue;
      const key = `${importerRel}\n${target}`;
      if (edgeSet.has(key)) continue;
      edgeSet.add(key);
      forward.get(importerRel).add(target);
      reverse.get(target).add(importerRel);
    }
  }

  const edges = [...edgeSet].map((k) => {
    const [from, to] = k.split("\n");
    return { from, to };
  }).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  const memo = new Map();
  const dependentsOf = (id, stack = new Set()) => {
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return new Set();
    stack.add(id);
    const acc = new Set();
    for (const importer of reverse.get(id) ?? []) {
      acc.add(importer);
      for (const t of dependentsOf(importer, stack)) acc.add(t);
    }
    stack.delete(id);
    memo.set(id, acc);
    return acc;
  };

  const godNodes = nodes
    .map((n) => ({ id: n.id, kind: n.kind, dependents: dependentsOf(n.id).size, directDependents: (reverse.get(n.id) ?? new Set()).size }))
    .filter((g) => g.dependents > 0)
    .sort((a, b) => b.dependents - a.dependents || a.id.localeCompare(b.id))
    .slice(0, GOD_NODE_LIMIT);

  const symbolGraph = collectSymbolGraph(repoRoot, fileSet, absFiles);

  return {
    version: 3,
    roots: { dirs: GRAPH_ROOT_DIRS, files: GRAPH_ROOT_FILES },
    note: "Dependency graph, ids relative to the REPO root (src/, server/, shared/, functions/, luckystack/, config.ts). File level: edges are importer->imported. Symbol level: callEdges are function->function calls; <module> = file top-level scope. Transitive closures (blastRadius, symbolBlastRadius) are NOT stored — @luckystack/mcp derives them from edges/callEdges on load. functions.* injection-proxy / dynamic-import / interface-typed calls are intentionally not resolved. See docs/decisions/0002,0004,0006,0046.",
    counts: {
      nodes: nodes.length,
      edges: edges.length,
      symbols: symbolGraph?.symbols.length ?? 0,
      callEdges: symbolGraph?.callEdges.length ?? 0,
    },
    nodes,
    edges,
    godNodes,
    symbols: symbolGraph?.symbols ?? [],
    callEdges: symbolGraph?.callEdges ?? [],
  };
};

export const run = async (repoRoot = process.cwd()) => {
  const outputFile = path.join(repoRoot, "docs", "ai-graph.json");
  const graph = await build(repoRoot);
  const json = `${JSON.stringify(graph, null, 2)}\n`;

  const [mkErr] = await safe(fs.mkdir(path.dirname(outputFile), { recursive: true }));
  if (mkErr) { console.error(`[ai:graph] failed to ensure docs directory: ${mkErr.message}`); return 1; }
  const [writeErr] = await safe(fs.writeFile(outputFile, json, "utf8"));
  if (writeErr) { console.error(`[ai:graph] failed to write ${outputFile}: ${writeErr.message}`); return 1; }

  console.log(`[ai:graph] generated ${toPosix(path.relative(repoRoot, outputFile))} (${graph.counts.nodes} files, ${graph.counts.edges} import-edges, ${graph.counts.symbols} symbols, ${graph.counts.callEdges} call-edges, ${graph.godNodes.length} god-nodes)`);
  return 0;
};

const isDirectRun = () => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  }
};

if (isDirectRun()) {
  const [runErr, code] = await safe(run(process.cwd()));
  if (runErr) {
    safeSync(() => console.error(`[ai:graph] fatal: ${runErr.stack ?? runErr.message ?? runErr}`));
    process.exit(1);
  }
  if (code !== 0) process.exit(code);
}
