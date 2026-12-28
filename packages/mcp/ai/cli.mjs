#!/usr/bin/env node
//? `luckystack-ai <command>` — single executable entry point for LuckyStack's
//? AI-context generators. Plain Node ESM shipped as-is in @luckystack/mcp (no
//? build step, no @modelcontextprotocol/sdk import) so both consumers and CI
//? jobs without an install can run it directly.

const USAGE = [
  "Usage: luckystack-ai <command> [options]",
  "",
  "Commands:",
  "  refresh [--if-missing] [--extra <script[:artifact]>]  Rebuild all AI-context artifacts in parallel",
  "  capabilities                                          Regenerate docs/AI_CAPABILITIES.md",
  "  project-index                                         Regenerate docs/AI_PROJECT_INDEX.md",
  "  decisions                                             Regenerate docs/AI_DECISIONS_INDEX.md",
  "  lessons                                               Regenerate docs/AI_LESSONS_INDEX.md",
  "  graph                                                 Regenerate docs/ai-graph.json",
  "  doc-staleness                                         Check hand-written docs with @covers markers",
].join("\n");

const COMMANDS = {
  refresh: "./aiRefresh.mjs",
  capabilities: "./generateAiCapabilities.mjs",
  "project-index": "./generateProjectIndex.mjs",
  decisions: "./generateDecisionsIndex.mjs",
  lessons: "./generateLessonsIndex.mjs",
  graph: "./generateGraph.mjs",
  "doc-staleness": "./checkDocStaleness.mjs",
};

const argv = process.argv.slice(2);
const [command, ...rest] = argv;

if (command === "--help" || command === "-h") {
  console.log(USAGE);
  process.exit(0);
}

if (!command || !Object.hasOwn(COMMANDS, command)) {
  if (command) console.error(`[luckystack-ai] unknown command: ${command}\n`);
  console.error(USAGE);
  process.exit(2);
}

//? `doc-staleness` is always report-only, and `refresh --if-missing` runs in
//? background boot / postinstall contexts where a degraded index must never
//? fail startup or installation.
const softExit =
  command === "doc-staleness" ||
  (command === "refresh" && rest.includes("--if-missing"));

try {
  const mod = await import(COMMANDS[command]);
  const code = await mod.run(process.cwd(), rest);
  if (typeof code === "number" && code !== 0) {
    process.exit(softExit ? 0 : code);
  }
} catch (error) {
  console.error(`[luckystack-ai] fatal (${command}): ${error?.stack ?? error?.message ?? error}`);
  process.exit(softExit ? 0 : 1);
}
