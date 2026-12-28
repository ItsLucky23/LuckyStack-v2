#!/usr/bin/env node
//? `luckystack-ai <command>` — zero-SDK CLI for LuckyStack's AI-context
//? generators. Plain Node ESM shipped as-is in @luckystack/mcp (no build step,
//? no @modelcontextprotocol/sdk import) so both consumers and CI jobs without
//? an MCP server can run it directly.

import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

export const runCli = async (argv = process.argv.slice(2), repoRoot = process.cwd()) => {
  const [command, ...rest] = argv;
  if (command === "--help" || command === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (!command || !Object.hasOwn(COMMANDS, command)) {
    if (command) console.error(`[luckystack-ai] unknown command: ${command}\n`);
    console.error(USAGE);
    return 2;
  }

  const mod = await import(COMMANDS[command]);
  const code = await mod.run(repoRoot, rest);
  return typeof code === "number" ? code : 0;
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
  const code = await runCli();
  if (code !== 0) process.exit(code);
}
