//? Report-only staleness check for hand-written docs carrying
//? `<!-- @covers path1, path2 -->`. Always exits 0. Pure-Node ESM.

import { promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const safe = async (promise) => { try { return [null, await promise]; } catch (e) { return [e, null]; } };
const safeSync = (fn) => { try { return [null, fn()]; } catch (e) { return [e, null]; } };
const toPosix = (p) => p.replaceAll("\\", "/");

const loadThreshold = async (repoRoot) => {
  const [err, raw] = await safe(fs.readFile(path.join(repoRoot, "luckystack.ai.json"), "utf8"));
  if (err) return 5;
  const [, parsed] = safeSync(() => JSON.parse(raw));
  const t = parsed?.docs?.stalenessThreshold;
  return Number.isInteger(t) && t >= 0 ? t : 5;
};

const git = (repoRoot, args) => {
  try {
    return execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {
    return null;
  }
};

const lastCommit = (repoRoot, relPath) => {
  const out = git(repoRoot, ["log", "-1", "--format=%H %ct", "--", relPath]);
  if (!out) return null;
  const [hash, ct] = out.split(/\s+/);
  return hash ? { hash, ct: Number(ct) } : null;
};

const commitsSince = (repoRoot, sinceHash, paths) => {
  const out = git(repoRoot, ["rev-list", "--count", `${sinceHash}..HEAD`, "--", ...paths]);
  return out === null ? null : Number(out);
};

const COVERS_RE = /<!--\s*@covers\s+([^>]+?)\s*-->/;

const collectDocs = async (repoRoot) => {
  const out = [];
  const walk = async (dir) => {
    const [, entries] = await safe(fs.readdir(dir, { withFileTypes: true }));
    if (!entries) return;
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        await walk(full);
      } else if (e.name.endsWith(".md")) {
        out.push(full);
      }
    }
  };
  await walk(path.join(repoRoot, "docs"));
  const [, pkgs] = await safe(fs.readdir(path.join(repoRoot, "packages"), { withFileTypes: true }));
  for (const p of pkgs ?? []) {
    if (p.isDirectory()) out.push(path.join(repoRoot, "packages", p.name, "AGENTS.md"));
  }
  return out;
};

const parseCovers = (src) => {
  const head = src.split(/\r?\n/).slice(0, 40).join("\n");
  const m = head.match(COVERS_RE);
  if (!m) return null;
  return m[1]
    .split(",")
    .map((s) => s.trim().replace(/\/\*+$/, "").replace(/\/+$/, ""))
    .filter(Boolean);
};

export const run = async (repoRoot = process.cwd()) => {
  const threshold = await loadThreshold(repoRoot);
  const docs = await collectDocs(repoRoot);
  const reports = [];
  let wired = 0;

  for (const abs of docs) {
    const [, src] = await safe(fs.readFile(abs, "utf8"));
    if (!src) continue;
    const covers = parseCovers(src);
    if (!covers || covers.length === 0) continue;
    wired++;
    const rel = toPosix(path.relative(repoRoot, abs));
    const docCommit = lastCommit(repoRoot, rel);
    if (!docCommit) continue;
    const behind = commitsSince(repoRoot, docCommit.hash, covers);
    if (behind === null) continue;
    if (behind >= threshold && behind > 0) {
      reports.push({ rel, behind, covers });
    }
  }

  if (wired === 0) {
    console.log("[ai:doc-staleness] no docs carry an `<!-- @covers … -->` marker yet — nothing to check.");
    console.log("[ai:doc-staleness] wire a hand-written doc to the code it describes to enable the nudge.");
    return 0;
  }
  if (reports.length === 0) {
    console.log(`[ai:doc-staleness] ${wired} wired doc(s) checked — all within ${threshold} commit(s) of their code.`);
    return 0;
  }

  reports.sort((a, b) => b.behind - a.behind);
  console.log(`[ai:doc-staleness] ${reports.length} of ${wired} wired doc(s) may be STALE (threshold ${threshold} commits):\n`);
  for (const r of reports) {
    console.log(`  [STALE] ${r.rel}`);
    console.log(`          ${r.behind} commit(s) to covered code since this doc was last updated`);
    console.log(`          covers: ${r.covers.join(", ")}`);
  }
  console.log("\n  Report-only — review whether the doc still matches the code, then update + commit it.");
  console.log("  Tune the threshold via `docs.stalenessThreshold` in luckystack.ai.json.");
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
  const [runErr] = await safe(run(process.cwd()));
  if (runErr) {
    safeSync(() => console.error(`[ai:doc-staleness] fatal: ${runErr.stack ?? runErr.message ?? runErr}`));
  }
}
