//? Rebuilds every AI-context artifact under docs/ in parallel.
//? These artifacts are a local cache (gitignored), not committed content.
//?
//? Usage:
//?   luckystack-ai refresh
//?   luckystack-ai refresh --if-missing
//?   luckystack-ai refresh --extra scripts/generateAiIndex.mjs:docs/AI_QUICK_INDEX.md

import { spawn } from "node:child_process";
import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AI_DIR = path.dirname(fileURLToPath(import.meta.url));

//? [generator filename in packages/mcp/ai/, relative artifact path in project].
const BUILTIN_GENERATORS = [
  ["generateAiCapabilities.mjs", "docs/AI_CAPABILITIES.md"],
  ["generateProjectIndex.mjs", "docs/AI_PROJECT_INDEX.md"],
  ["generateDecisionsIndex.mjs", "docs/AI_DECISIONS_INDEX.md"],
  ["generateLessonsIndex.mjs", "docs/AI_LESSONS_INDEX.md"],
  ["generateGraph.mjs", "docs/ai-graph.json"],
];

const safe = async (promise) => {
  try { return [null, await promise]; } catch (error) { return [error, null]; }
};

const exists = async (absPath) => {
  const [err] = await safe(fs.stat(absPath));
  return err === null;
};

//? Parse `--extra <script[:artifact]>` arguments (may be repeated).
//? Allows the framework repo to include framework-only scripts like
//? `scripts/generateAiIndex.mjs:docs/AI_QUICK_INDEX.md` without shipping them.
const parseExtraSpecs = (argv, repoRoot) => {
  const extras = [];
  for (let i = 0; i < argv.length; i++) {
    let raw = null;
    if (argv[i] === "--extra" && i + 1 < argv.length) {
      raw = argv[++i];
    } else if (argv[i].startsWith("--extra=")) {
      raw = argv[i].slice("--extra=".length);
    }
    if (!raw) continue;
    const colonIdx = raw.indexOf(":");
    const scriptRel = colonIdx === -1 ? raw : raw.slice(0, colonIdx);
    const artifactRel = colonIdx === -1 ? null : raw.slice(colonIdx + 1) || null;
    extras.push({
      label: scriptRel,
      scriptAbs: path.resolve(repoRoot, scriptRel),
      artifactAbs: artifactRel ? path.resolve(repoRoot, artifactRel) : null,
    });
  }
  return extras;
};

const runGenerator = (entry, repoRoot) => new Promise((resolve) => {
  const child = spawn(process.execPath, [entry.scriptAbs], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { out += String(chunk); });
  child.on("error", (error) => resolve({ label: entry.label, ok: false, out: error.message }));
  child.on("close", (code) => resolve({ label: entry.label, ok: code === 0, out: out.trim() }));
});

export const run = async (repoRoot = process.cwd(), argv = []) => {
  const ifMissing = argv.includes("--if-missing");
  const candidates = [
    ...parseExtraSpecs(argv, repoRoot),
    ...BUILTIN_GENERATORS.map(([script, artifact]) => ({
      label: script,
      scriptAbs: path.join(AI_DIR, script),
      artifactAbs: path.join(repoRoot, artifact),
    })),
  ];

  const selected = [];
  for (const entry of candidates) {
    if (!(await exists(entry.scriptAbs))) continue;
    if (ifMissing && entry.artifactAbs && await exists(entry.artifactAbs)) continue;
    selected.push(entry);
  }

  const results = await Promise.all(selected.map((entry) => runGenerator(entry, repoRoot)));

  if (results.length === 0) {
    console.log(ifMissing ? "[ai:refresh] all artifacts present — nothing to build." : "[ai:refresh] no generators found.");
    return 0;
  }

  for (const result of results) {
    if (result.out) console.log(result.out);
  }

  const failed = results.filter((r) => !r.ok);
  const label = `${results.length - failed.length}/${results.length}`;
  if (failed.length === 0) {
    console.log(`[ai:refresh] ${label} artifacts rebuilt.`);
    return 0;
  }

  //? Under --if-missing this runs in the background or during install: report
  //? the failure loudly but exit 0 so degraded indexes never break startup.
  console.error(`[ai:refresh] ${label} rebuilt; failed: ${failed.map((f) => f.label).join(", ")}`);
  return ifMissing ? 0 : 1;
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
  const argv = process.argv.slice(2);
  const [runErr, code] = await safe(run(process.cwd(), argv));
  if (runErr) {
    console.error(`[ai:refresh] fatal: ${runErr.stack ?? runErr.message ?? runErr}`);
    process.exit(argv.includes("--if-missing") ? 0 : 1);
  }
  if (code !== 0) process.exit(code);
}
