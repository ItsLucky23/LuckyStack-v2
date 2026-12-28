// packages/mcp/ai/generateAiCapabilities.mjs
//
// Regenerates docs/AI_CAPABILITIES.md — the AI's "before-you-reinvent" lookup.
// For every installed @luckystack/* package, every local helper in
// `src/_functions/`, every component in `src/_components/`, every server-
// function shim in `functions/`, every shared module in `shared/`, AND the
// generated `Functions` injection map, list what exists right now in the
// consumer's repo with regex-extracted callable signatures.
//
// AI sessions MUST re-run this script (`npm run ai:capabilities`) after
// adding a new export to any of those locations, otherwise the next session
// sees stale data and recreates work that already exists.
//
// Pure-Node ESM. No framework imports — this script runs during scaffolding
// and CI before any package build step. Inline safe/safeSync helpers keep
// the [err, result] tuple shape without pulling in @luckystack/core.

import { promises as fs } from "node:fs";
import path from "node:path";

const safe = async (promise) => {
  try { return [null, await promise]; } catch (error) { return [error, null]; }
};

const safeSync = (fn) => {
  try { return [null, fn()]; } catch (error) { return [error, null]; }
};

const readTextFile = async (absPath) => {
  const [err, content] = await safe(fs.readFile(absPath, "utf8"));
  if (err) return null;
  return content;
};

const readJsonFile = async (repoRoot, absPath) => {
  const content = await readTextFile(absPath);
  if (content === null) return null;
  const [parseErr, parsed] = safeSync(() => JSON.parse(content));
  if (parseErr) {
    console.warn(`[ai:capabilities] skip (invalid JSON): ${path.relative(repoRoot, absPath)} — ${parseErr.message}`);
    return null;
  }
  return parsed;
};

const fileExists = async (absPath) => {
  const [err] = await safe(fs.access(absPath));
  return err === null;
};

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

// ---------------------------------------------------------------------------
// Balanced-brace TypeScript object/interface scanner (strings + comments aware)
// ---------------------------------------------------------------------------

//? Advance past a single-quoted, double-quoted, or template string starting at
//? `start` so braces or semicolons inside literal types cannot corrupt depth.
const skipString = (src, start) => {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") { i += 2; continue; }
    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      const close = findMatchingBrace(src, i + 1);
      if (close === -1) return src.length;
      i = close + 1;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return src.length;
};

const skipComment = (src, start) => {
  if (src[start] === "/" && src[start + 1] === "/") {
    const nl = src.indexOf("\n", start + 2);
    return nl === -1 ? src.length : nl + 1;
  }
  if (src[start] === "/" && src[start + 1] === "*") {
    const end = src.indexOf("*/", start + 2);
    return end === -1 ? src.length : end + 2;
  }
  return start;
};

const skipWhitespaceAndComments = (src, start) => {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i += 1; continue; }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) {
      i = skipComment(src, i);
      continue;
    }
    break;
  }
  return i;
};

export const findMatchingBrace = (src, openIdx) => {
  if (src[openIdx] !== "{") return -1;
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i); continue; }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) { i = skipComment(src, i); continue; }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
};

const readQuotedKey = (src, start) => {
  const quote = src[start];
  let out = "";
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) { out += src[i + 1]; i += 2; continue; }
    if (ch === quote) return { key: out, next: i + 1 };
    out += ch;
    i += 1;
  }
  return null;
};

const skipToMemberEnd = (src, start) => {
  let brace = 0;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") { i = skipString(src, i); continue; }
    if (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*")) { i = skipComment(src, i); continue; }
    if (ch === "{") brace += 1;
    else if (ch === "}") { if (brace === 0) break; brace -= 1; }
    else if (ch === "(") paren += 1;
    else if (ch === ")") { if (paren > 0) paren -= 1; }
    else if (ch === "[") bracket += 1;
    else if (ch === "]") { if (bracket > 0) bracket -= 1; }
    else if (ch === "<") angle += 1;
    //? `=>` is an arrow function, never a closing generic angle bracket.
    else if (ch === ">" && src[i - 1] !== "=" && angle > 0) angle -= 1;
    else if ((ch === ";" || ch === ",") && brace === 0 && paren === 0 && bracket === 0 && angle === 0) {
      return i;
    }
    i += 1;
  }
  return i;
};

//? Parse direct `key: valueType` members inside a `{ ... }` TypeScript body.
//? Balanced across nested `{}`, `()`, `[]`, `<>`, strings, and comments so
//? multi-line signatures and nested object types never corrupt sibling paths.
export const parseObjectTypeMembers = (body) => {
  const members = [];
  let i = 0;
  while (i < body.length) {
    i = skipWhitespaceAndComments(body, i);
    while (i < body.length && (body[i] === ";" || body[i] === ",")) {
      i = skipWhitespaceAndComments(body, i + 1);
    }
    if (i >= body.length) break;

    let key = null;
    if (body[i] === "'" || body[i] === '"') {
      const quoted = readQuotedKey(body, i);
      if (!quoted) break;
      key = quoted.key;
      i = quoted.next;
    } else if (/[A-Za-z_$]/.test(body[i])) {
      const start = i;
      while (i < body.length && /[\w$]/.test(body[i])) i += 1;
      key = body.slice(start, i);
      //? Skip `readonly ` modifier before a property name.
      if (key === "readonly") {
        const afterWs = skipWhitespaceAndComments(body, i);
        if (afterWs > i && (body[afterWs] === "'" || body[afterWs] === '"' || /[A-Za-z_$]/.test(body[afterWs]))) {
          i = afterWs;
          if (body[i] === "'" || body[i] === '"') {
            const quoted = readQuotedKey(body, i);
            if (!quoted) break;
            key = quoted.key;
            i = quoted.next;
          } else {
            const kStart = i;
            while (i < body.length && /[\w$]/.test(body[i])) i += 1;
            key = body.slice(kStart, i);
          }
        }
      }
    } else {
      //? Index signatures (`[k: string]: ...`) or call signatures — skip safely.
      i = skipToMemberEnd(body, i);
      if (i < body.length && (body[i] === ";" || body[i] === ",")) i += 1;
      continue;
    }

    i = skipWhitespaceAndComments(body, i);
    if (body[i] === "?") i = skipWhitespaceAndComments(body, i + 1);
    if (body[i] !== ":") {
      i = skipToMemberEnd(body, i);
      if (i < body.length && (body[i] === ";" || body[i] === ",")) i += 1;
      continue;
    }

    i = skipWhitespaceAndComments(body, i + 1);
    const valStart = i;
    const valEnd = skipToMemberEnd(body, i);
    const valueText = body.slice(valStart, valEnd).trim();
    members.push({ key, valueText });
    i = valEnd < body.length && (body[valEnd] === ";" || body[valEnd] === ",") ? valEnd + 1 : valEnd;
  }
  return members;
};

const isPureBraceBlock = (text) =>
  text.startsWith("{") && findMatchingBrace(text, 0) === text.length - 1;

// ---------------------------------------------------------------------------
// Signature extraction — regex-based, lossy by design (no TS compiler dep).
// Captures the shape between `(` and `)` plus the return-type annotation.
// Falls back to the export name alone when a pattern doesn't match cleanly.
// ---------------------------------------------------------------------------

const escapeRegex = (s) => s.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

const trimSig = (s) => s.replaceAll(/\s+/g, " ").trim();

//? Try patterns in priority order against the file source. Returns the
//? best-effort callable shape, or just the name if nothing matched.
const extractSignatureForName = (source, name) => {
  const escaped = escapeRegex(name);

  // Arrow function: `export const foo = (args): Ret => …`
  // or `export const foo = async (args): Promise<…> => …`
  // The non-greedy `[^)]*?` doesn't balance nested parens — generic
  // function args (`a: () => boolean`) get truncated. Acceptable.
  const arrow = new RegExp(
    `^\\s*export\\s+(?:const|let)\\s+${escaped}\\s*(?::[^=\\n]+)?\\s*=\\s*(async\\s+)?\\(([^)]*?)\\)\\s*(?::\\s*([^=\\n{]+?))?\\s*=>`,
    "m",
  );
  const arrowMatch = arrow.exec(source);
  if (arrowMatch) {
    const args = trimSig(arrowMatch[2]);
    const ret = arrowMatch[3] ? trimSig(arrowMatch[3]) : "";
    return `${name}(${args})${ret ? `: ${ret}` : ""}`;
  }

  // Function declaration: `export function foo(args): Ret {`
  const fn = new RegExp(
    `^\\s*export\\s+(?:async\\s+)?function\\s*\\*?\\s*${escaped}\\s*(?:<[^>]*>)?\\s*\\(([^)]*?)\\)\\s*(?::\\s*([^\\n{]+?))?\\s*\\{`,
    "m",
  );
  const fnMatch = fn.exec(source);
  if (fnMatch) {
    const args = trimSig(fnMatch[1]);
    const ret = fnMatch[2] ? trimSig(fnMatch[2]) : "";
    return `${name}(${args})${ret ? `: ${ret}` : ""}`;
  }

  // Type / interface / class / enum — render as their declaration kind.
  if (new RegExp(`^\\s*export\\s+type\\s+${escaped}\\b`, "m").test(source)) return `type ${name}`;
  if (new RegExp(`^\\s*export\\s+interface\\s+${escaped}\\b`, "m").test(source)) return `interface ${name}`;
  if (new RegExp(`^\\s*export\\s+class\\s+${escaped}\\b`, "m").test(source)) return `class ${name}`;
  if (new RegExp(`^\\s*export\\s+enum\\s+${escaped}\\b`, "m").test(source)) return `enum ${name}`;

  // `export const foo: SomeType = …`
  const annotated = new RegExp(
    `^\\s*export\\s+(?:const|let)\\s+${escaped}\\s*:\\s*([^=\\n]+?)\\s*=`,
    "m",
  );
  const annotatedMatch = annotated.exec(source);
  if (annotatedMatch) {
    return `${name}: ${trimSig(annotatedMatch[1])}`;
  }

  // `export const foo = { … }` or `[ … ]` — value-shape fallback.
  const lit = new RegExp(`^\\s*export\\s+(?:const|let)\\s+${escaped}\\s*=\\s*(\\{|\\[)`, "m");
  const litMatch = lit.exec(source);
  if (litMatch) return `${name}: ${litMatch[1] === "{" ? "object" : "array"}`;

  return name;
};

const extractDefaultReExportTarget = (source) => {
  // `export { default } from 'path'` — return the path.
  const re = /^\s*export\s+\{[^}]*\bdefault\b[^}]*\}\s+from\s+["']([^"']+)["']/m;
  const m = re.exec(source);
  return m ? m[1] : null;
};

const extractWildcardReExportTarget = (source) => {
  // `export * from 'path'` — return the path. Skipped if `export * as ns`.
  const re = /^\s*export\s+\*\s+from\s+["']([^"']+)["']/m;
  const m = re.exec(source);
  return m ? m[1] : null;
};

const EXPORT_NAME_PATTERNS = [
  /^\s*export\s+const\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+let\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+class\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+type\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+interface\s+([A-Za-z_$][\w$]*)/gm,
  /^\s*export\s+enum\s+([A-Za-z_$][\w$]*)/gm,
];

const DEFAULT_EXPORT_NAME_PATTERNS = [
  /^\s*export\s+default\s+function\s+([A-Za-z_$][\w$]*)/m,
  /^\s*export\s+default\s+class\s+([A-Za-z_$][\w$]*)/m,
];

const extractExports = (source) => {
  const named = new Set();
  for (const pattern of EXPORT_NAME_PATTERNS) {
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(source)) !== null) named.add(match[1]);
  }
  //? `export { a, b as c }` — collect both forms (with or without
  //? `from 'module'`). Wildcard re-exports are skipped.
  const namedReExport = /^\s*export\s+\{([^}]+)\}(?:\s+from\s+["']([^"']+)["'])?/gm;
  let m;
  while ((m = namedReExport.exec(source)) !== null) {
    const specifiers = m[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const spec of specifiers) {
      const exportName = (spec.match(/\bas\s+([A-Za-z_$][\w$]*)/) ?? spec.match(/^([A-Za-z_$][\w$]*)/))?.[1];
      if (exportName && exportName !== "default") named.add(exportName);
    }
  }

  let defaultExport = null;
  for (const pattern of DEFAULT_EXPORT_NAME_PATTERNS) {
    const match = pattern.exec(source);
    if (match) { defaultExport = match[1]; break; }
  }
  if (defaultExport === null && /^\s*export\s+default\b/m.test(source)) {
    defaultExport = "(anonymous)";
  }

  const defaultReExportTarget = extractDefaultReExportTarget(source);
  const wildcardReExportTarget = extractWildcardReExportTarget(source);

  const namedWithSignatures = [...named].sort().map((n) => ({
    name: n,
    signature: extractSignatureForName(source, n),
  }));

  return { named: namedWithSignatures, defaultExport, defaultReExportTarget, wildcardReExportTarget };
};

// ---------------------------------------------------------------------------
// Section builders
// ---------------------------------------------------------------------------

const formatExports = ({ named, defaultExport, defaultReExportTarget, wildcardReExportTarget }) => {
  const parts = [];
  if (wildcardReExportTarget) {
    parts.push(`\`re-export * from ${wildcardReExportTarget}\``);
  }
  if (defaultReExportTarget) {
    parts.push(`\`default: re-export of ${defaultReExportTarget}\``);
  } else if (defaultExport) {
    parts.push(`\`default: ${defaultExport}\``);
  }
  if (named.length > 0) {
    parts.push(named.map(({ signature }) => `\`${signature}\``).join(", "));
  }
  return parts.length === 0 ? "_(no exports)_" : parts.join(" — ");
};

const buildLocalSection = async (repoRoot, relativeDir, title, fileFilter) => {
  const absoluteDir = path.join(repoRoot, relativeDir);
  const files = await walkFiles(absoluteDir, fileFilter);
  if (files.length === 0) {
    return `### ${title}\n\nNone present (\`${relativeDir}/\` is empty or missing).\n`;
  }
  const lines = [`### ${title}`, ""];
  lines.push("| File | Exports |");
  lines.push("| --- | --- |");
  for (const abs of files) {
    const rel = path.relative(repoRoot, abs).replaceAll("\\", "/");
    const source = await readTextFile(abs);
    if (source === null) {
      lines.push(`| \`${rel}\` | _(unreadable)_ |`);
      continue;
    }
    const exportsForFile = extractExports(source);
    lines.push(`| \`${rel}\` | ${formatExports(exportsForFile)} |`);
  }
  lines.push("");
  return lines.join("\n");
};

const findLuckystackPackages = async (repoRoot) => {
  const nodeModulesDir = path.join(repoRoot, "node_modules", "@luckystack");
  const [readErr, entries] = await safe(fs.readdir(nodeModulesDir, { withFileTypes: true }));
  if (readErr) return [];
  return entries
    .filter((e) => e.isDirectory() || e.isSymbolicLink())
    .map((e) => e.name)
    .sort();
};

const buildPackagesSection = async (repoRoot) => {
  const names = await findLuckystackPackages(repoRoot);
  if (names.length === 0) {
    return `### Installed \`@luckystack/*\` packages\n\nNone detected in \`node_modules/@luckystack/\`. Either you are outside an installed project, or no framework packages are installed yet.\n`;
  }
  const lines = [`### Installed \`@luckystack/*\` packages`, ""];
  lines.push("Each package's AGENTS.md explains its design; the export inventory below is derived from source, not maintained in prose.");
  lines.push("");
  lines.push("| Package | Version | One-liner | Design guide |");
  lines.push("| --- | --- | --- | --- |");
  for (const name of names) {
    const packageDir = path.join(repoRoot, "node_modules", "@luckystack", name);
    const pkg = await readJsonFile(repoRoot, path.join(packageDir, "package.json"));
    const version = pkg?.version ?? "?";
    const description = (pkg?.description ?? "").replaceAll("|", "\\|").trim() || "_(no description)_";
    const aiIndexPath = path.join(packageDir, "AGENTS.md");
    const indexLink = (await fileExists(aiIndexPath))
      ? `[AGENTS.md](../node_modules/@luckystack/${name}/AGENTS.md)`
      : "—";
    lines.push(`| \`@luckystack/${name}\` | ${version} | ${description} | ${indexLink} |`);
  }
  lines.push("");
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// Functions injection map — parse src/_sockets/apiTypes.generated.ts
// ---------------------------------------------------------------------------

export const parseFunctionsInterface = (source) => {
  const match = /\bexport\s+interface\s+Functions\s*\{/.exec(source);
  if (!match) return [];
  const openIdx = match.index + match[0].length - 1;
  const closeIdx = findMatchingBrace(source, openIdx);
  if (closeIdx === -1) return [];
  const body = source.slice(openIdx + 1, closeIdx);

  const walk = (blockBody, prefix) => {
    const out = [];
    for (const { key, valueText } of parseObjectTypeMembers(blockBody)) {
      if (isPureBraceBlock(valueText)) {
        const inner = valueText.slice(1, -1);
        const nested = walk(inner, [...prefix, key]);
        if (nested.length > 0) {
          out.push(...nested);
          continue;
        }
      }
      out.push({ path: [...prefix, key], signature: trimSig(valueText) });
    }
    return out;
  };

  return walk(body, []);
};

const buildFunctionsMapSection = async (source) => {
  if (source === null) {
    return `### Server-injected \`functions.*\` map\n\nNo \`src/_sockets/apiTypes.generated.ts\` found. Run \`npm run generateArtifacts\` first, then regenerate this snapshot.\n`;
  }
  const entries = parseFunctionsInterface(source);
  if (entries.length === 0) {
    return `### Server-injected \`functions.*\` map\n\nThe generated \`Functions\` interface is empty.\n`;
  }
  const lines = [`### Server-injected \`functions.*\` map`, ""];
  lines.push("Every entry below is callable inside an API or sync handler's `main({ data, user, functions })` parameter. Sourced from the `Functions` interface in `src/_sockets/apiTypes.generated.ts` — regenerate it via `npm run generateArtifacts` whenever you add or rename a function in `functions/` or `shared/`.");
  lines.push("");
  lines.push("| Access path | Signature |");
  lines.push("| --- | --- |");
  for (const entry of entries) {
    const accessPath = `functions.${entry.path.join(".")}`;
    const sig = entry.signature.replaceAll("|", "\\|");
    lines.push(`| \`${accessPath}\` | \`${sig}\` |`);
  }
  lines.push("");
  return lines.join("\n");
};

// ---------------------------------------------------------------------------
// API + Sync route maps — parse _ProjectApiTypeMap / _ProjectSyncTypeMap
// ---------------------------------------------------------------------------

//? Walks `type _ProjectXTypeMap = { <page>: { <name>: { <version>: { …meta… } } } };`
//? and returns `[{ page, name, version, body, fields }]` rows. Uses balanced
//? braces so single/double/bare keys (e.g. `'reset-password'` or `"reset-password"`)
//? and arbitrary indentation parse identically without matching nested fields.
export const parseRouteMap = (source, typeAliasName) => {
  const reTypeAlias = new RegExp(`\\btype\\s+${escapeRegex(typeAliasName)}\\s*=\\s*\\{`);
  const aliasMatch = reTypeAlias.exec(source);
  if (!aliasMatch) return [];
  const openIdx = aliasMatch.index + aliasMatch[0].length - 1;
  const closeIdx = findMatchingBrace(source, openIdx);
  if (closeIdx === -1) return [];
  const rootBody = source.slice(openIdx + 1, closeIdx);

  const rows = [];
  for (const pageEntry of parseObjectTypeMembers(rootBody)) {
    if (!isPureBraceBlock(pageEntry.valueText)) continue;
    const pageBody = pageEntry.valueText.slice(1, -1);
    for (const nameEntry of parseObjectTypeMembers(pageBody)) {
      if (!isPureBraceBlock(nameEntry.valueText)) continue;
      const nameBody = nameEntry.valueText.slice(1, -1);
      for (const versionEntry of parseObjectTypeMembers(nameBody)) {
        if (!isPureBraceBlock(versionEntry.valueText)) continue;
        const leafBody = versionEntry.valueText.slice(1, -1);
        const fields = new Map();
        for (const member of parseObjectTypeMembers(leafBody)) {
          fields.set(member.key, member.valueText);
        }
        rows.push({
          page: pageEntry.key,
          name: nameEntry.key,
          version: versionEntry.key,
          body: leafBody,
          fields,
        });
      }
    }
  }
  return rows;
};

const stripQuotes = (raw) => raw.replace(/^['"]|['"]$/g, "");

//? Stream slots come in two shapes: `stream: never;` and a typed object block
//? `stream: { … }`. Returns `true` for any typed stream, `false` for `never`
//? or absent.
const hasTypedStreamField = (fields, fieldName) => {
  const val = fields.get(fieldName);
  return val !== undefined && val !== "never";
};

//? Detect whether a per-route business-logic test stub exists alongside
//? the route source. Looks for `<name>_v<N>.tests.ts` in `_api/` and
//? `<name>_server_v<N>.tests.ts` in `_sync/`. Path-aware so nested pages
//? like `admin/users/_api/...` resolve correctly; root-level routes appear
//? under `system` in `_ProjectApiTypeMap` and fall back to `src/_api/`.
const hasTestFile = async (repoRoot, kind, page, name, version) => {
  const subdir = kind === "api" ? "_api" : "_sync";
  const filename = kind === "api" ? `${name}_${version}.tests.ts` : `${name}_server_${version}.tests.ts`;
  if (await fileExists(path.join(repoRoot, "src", page, subdir, filename))) return true;
  if (page === "system") {
    return await fileExists(path.join(repoRoot, "src", subdir, filename));
  }
  return false;
};

const buildApiRoutesSection = async (repoRoot, source) => {
  const rows = parseRouteMap(source, "_ProjectApiTypeMap");
  if (rows.length === 0) {
    return `### API routes (\`_api/\`)\n\nNo project API routes detected in the generated type map.\n`;
  }
  const lines = [`### API routes (\`_api/\`)`, ""];
  lines.push("Every typed API route in this project. Sourced from `_ProjectApiTypeMap` in `src/_sockets/apiTypes.generated.ts`. Files live at `src/<page>/_api/<name>_v<version>.ts`. Check here **before** authoring a new endpoint — the route might already exist. The `Tests` column shows whether a per-route business-logic test stub exists (`npm run scaffold:test <route>` to create one).");
  lines.push("");
  lines.push("| Route | Method | Rate limit | Has stream | Tests |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const row of rows) {
    const method = stripQuotes(row.fields.get("method") ?? "?");
    const rateLimit = row.fields.get("rateLimit") ?? "?";
    const hasStream = hasTypedStreamField(row.fields, "stream") ? "yes" : "—";
    const tests = (await hasTestFile(repoRoot, "api", row.page, row.name, row.version)) ? "✓" : "—";
    lines.push(`| \`${row.page}/${row.name}/${row.version}\` | ${method} | ${rateLimit} | ${hasStream} | ${tests} |`);
  }
  lines.push("");
  return lines.join("\n");
};

const buildSyncRoutesSection = async (repoRoot, source) => {
  const rows = parseRouteMap(source, "_ProjectSyncTypeMap");
  if (rows.length === 0) {
    return `### Sync routes (\`_sync/\`)\n\nNo project sync routes detected in the generated type map.\n`;
  }
  const lines = [`### Sync routes (\`_sync/\`)`, ""];
  lines.push("Every typed sync route in this project. Sourced from `_ProjectSyncTypeMap` in `src/_sockets/apiTypes.generated.ts`. Files live at `src/<page>/_sync/<name>_server_v<version>.ts` (+ optional `_client_v<version>.ts`). The `Tests` column shows whether a per-route business-logic test stub exists.");
  lines.push("");
  lines.push("| Route | Server stream | Client stream | Tests |");
  lines.push("| --- | --- | --- | --- |");
  for (const row of rows) {
    const ss = hasTypedStreamField(row.fields, "serverStream") ? "yes" : "—";
    const cs = hasTypedStreamField(row.fields, "clientStream") ? "yes" : "—";
    const tests = (await hasTestFile(repoRoot, "sync", row.page, row.name, row.version)) ? "✓" : "—";
    lines.push(`| \`${row.page}/${row.name}/${row.version}\` | ${ss} | ${cs} | ${tests} |`);
  }
  lines.push("");
  return lines.join("\n");
};

const buildRoutesSection = async (repoRoot, source) => {
  if (source === null) {
    return `### Routes\n\nNo \`src/_sockets/apiTypes.generated.ts\` found. Run \`npm run generateArtifacts\` first, then regenerate this snapshot.\n`;
  }
  return `${await buildApiRoutesSection(repoRoot, source)}\n${await buildSyncRoutesSection(repoRoot, source)}`;
};

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

const buildDocument = async (repoRoot) => {
  const generatedTypesSource = await readTextFile(path.join(repoRoot, "src", "_sockets", "apiTypes.generated.ts"));
  const packagesSection = await buildPackagesSection(repoRoot);
  const routesSection = await buildRoutesSection(repoRoot, generatedTypesSource);
  const functionsInjectionSection = await buildFunctionsMapSection(generatedTypesSource);
  const rootFunctionsSection = await buildLocalSection(
    repoRoot,
    "functions",
    "Server-function shims in `functions/` (source for the injection map)",
    (name) => name.endsWith(".ts") && !name.endsWith(".d.ts"),
  );
  const sharedSection = await buildLocalSection(
    repoRoot,
    "shared",
    "Shared modules in `shared/` (also fed into the injection map)",
    (name) => name.endsWith(".ts") && !name.endsWith(".d.ts"),
  );
  const localFunctionsSection = await buildLocalSection(
    repoRoot,
    "src/_functions",
    "Client helpers in `src/_functions/`",
    (name) => name.endsWith(".ts") && !name.endsWith(".d.ts"),
  );
  const componentsSection = await buildLocalSection(
    repoRoot,
    "src/_components",
    "Local components in `src/_components/`",
    (name) => name.endsWith(".tsx"),
  );

  return [
    "# AI Capability Snapshot",
    "",
    "> Auto-generated by `luckystack-ai capabilities` (`@luckystack/mcp`) — regenerate via `npm run ai:capabilities`. **Do NOT edit this file by hand** — change the generator instead.",
    "",
    "> AI sessions: consult this file **before** authoring any new helper, util, component, cross-cutting module, OR API/sync endpoint. If a capability already exists here, use it. If it would exist in a not-yet-installed `@luckystack/*` package (see `docs/PACKAGE_OVERVIEW.md`), propose the install instead of reimplementing.",
    "",
    "> Regenerate after adding any export to `functions/`, `shared/`, `src/_functions/`, or `src/_components/`, adding/renaming an API or sync route, installing/upgrading a `@luckystack/*` package, or after running `npm run generateArtifacts` (the `functions.*` map and route tables mirror the generated `apiTypes.generated.ts`).",
    "",
    "## Lookup",
    "",
    packagesSection,
    routesSection,
    functionsInjectionSection,
    rootFunctionsSection,
    sharedSection,
    localFunctionsSection,
    componentsSection,
  ].join("\n");
};

export const run = async (repoRoot = process.cwd()) => {
  const outputFile = path.join(repoRoot, "docs", "AI_CAPABILITIES.md");
  const document = await buildDocument(repoRoot);
  const [mkErr] = await safe(fs.mkdir(path.dirname(outputFile), { recursive: true }));
  if (mkErr) {
    console.error(`[ai:capabilities] FAILED to ensure docs directory: ${mkErr.message}`);
    return 1;
  }
  const [writeErr] = await safe(fs.writeFile(outputFile, document, "utf8"));
  if (writeErr) {
    console.error(`[ai:capabilities] FAILED to write ${outputFile}: ${writeErr.message}`);
    return 1;
  }
  console.log(`[ai:capabilities] generated docs/AI_CAPABILITIES.md`);
  return 0;
};
