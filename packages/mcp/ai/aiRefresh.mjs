// packages/mcp/ai/aiRefresh.mjs
//
// Rebuilds every AI-context artifact under docs/. These artifacts are a LOCAL
// CACHE, not repo content: they are gitignored, because each of them is a
// derived second answer to a question the code already answers, and a committed
// second answer is the one that drifts. With nothing in git there is nothing to
// drift FROM — no drift gate, no hook that stages generated output, no index
// diff in 200 of 411 commits.
//
// The generators are independent (none reads another's output) and each is a
// separate process, so they all run CONCURRENTLY: wall-clock is the slowest
// generator instead of the sum.
//
// Usage:
//   luckystack-ai refresh                rebuild everything
//   luckystack-ai refresh --if-missing   build only artifacts that are absent
//                                        (MCP server boot / framework postinstall:
//                                        a fresh clone gets working MCP lookups,
//                                        and a generator failure degrades the
//                                        tooling instead of breaking startup)
//   luckystack-ai refresh --extra <script[:artifact]>
//                                        also run a project-local generator
//                                        (used by the framework repo for
//                                        scripts/generateAiIndex.mjs)

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const AI_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.join(AI_DIR, "cli.mjs");

//? [luckystack-ai subcommand, the artifact it produces]. Built-in generators
//? run through `cli.mjs <command>` so `cli.mjs` stays the single entry point.
const GENERATORS = [
  ["capabilities", "docs/AI_CAPABILITIES.md"],
  ["project-index", "docs/AI_PROJECT_INDEX.md"],
  ["decisions", "docs/AI_DECISIONS_INDEX.md"],
  ["lessons", "docs/AI_LESSONS_INDEX.md"],
  ["graph", "docs/ai-graph.json"],
];

const safe = async (promise) => {
  try { return [null, await promise]; } catch (error) { return [error, null]; }
};

const exists = async (absPath) => {
  const [err] = await safe(fs.stat(absPath));
  return err === null;
};

//? Parse repeatable `--extra <script[:artifact]>` specs resolved against the
//? project root. A script that does not exist in this project is skipped
//? silently, matching the old optional-generator behaviour.
const parseExtras = (argv, repoRoot) => {
  const extras = [];
  for (let i = 0; i < argv.length; i++) {
    let raw = null;
    if (argv[i] === "--extra" && i + 1 < argv.length) {
      raw = argv[++i];
    } else if (argv[i].startsWith("--extra=")) {
      raw = argv[i].slice("--extra=".length);
    }
    if (!raw) continue;
    const colon = raw.indexOf(":");
    const scriptRel = colon === -1 ? raw : raw.slice(0, colon);
    const artifactRel = colon === -1 ? null : raw.slice(colon + 1) || null;
    extras.push({
      label: scriptRel,
      args: [path.resolve(repoRoot, scriptRel)],
      scriptPath: path.resolve(repoRoot, scriptRel),
      artifactPath: artifactRel ? path.resolve(repoRoot, artifactRel) : null,
    });
  }
  return extras;
};

const runTask = (task, repoRoot) => new Promise((resolve) => {
  const child = spawn(process.execPath, task.args, {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => { out += String(chunk); });
  child.stderr.on("data", (chunk) => { out += String(chunk); });
  child.on("error", (error) => resolve({ label: task.label, ok: false, out: error.message }));
  child.on("close", (code) => resolve({ label: task.label, ok: code === 0, out: out.trim() }));
});

//? Filter a stage down to what should actually run: scripts that exist, minus
//? (under --if-missing) the ones whose artifact is already on disk.
const plan = async (tasks, ifMissing) => {
  const selected = [];
  for (const task of tasks) {
    if (task.scriptPath && !(await exists(task.scriptPath))) continue;
    if (ifMissing && task.artifactPath && await exists(task.artifactPath)) continue;
    selected.push(task);
  }
  return selected;
};

export const run = async (repoRoot = process.cwd(), argv = []) => {
  const ifMissing = argv.includes("--if-missing");
  const tasks = [
    ...parseExtras(argv, repoRoot),
    ...GENERATORS.map(([command, artifact]) => ({
      label: command,
      args: [CLI_PATH, command],
      scriptPath: CLI_PATH,
      artifactPath: path.join(repoRoot, artifact),
    })),
  ];

  const selected = await plan(tasks, ifMissing);
  const results = await Promise.all(selected.map((task) => runTask(task, repoRoot)));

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

  //? Under --if-missing this runs in the background on MCP boot (or framework
  //? postinstall): report the failure loudly but exit 0, because a broken index
  //? is a degraded lookup, not a broken server or install.
  console.error(`[ai:refresh] ${label} rebuilt; failed: ${failed.map((f) => f.label).join(", ")}`);
  return ifMissing ? 0 : 1;
};
