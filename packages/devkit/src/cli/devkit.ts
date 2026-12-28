#!/usr/bin/env node
//? `luckystack-devkit <command>` — single extensible CLI entrypoint for
//? devkit commands.
//?
//? CRITICAL: never import `@luckystack/core` (or modules that import it) at
//? top level. Importing core triggers env loading and opens a Redis handle;
//? subcommands are imported lazily so commands that do not need core stay
//? side-effect-free, fast, and plain-Node re-exec happens before core ever loads.

import fs from 'node:fs';
import path from 'node:path';
import { getThreadBudget, threadEnv } from '../threadBudget';
import { reexecWithTsxIfNeeded } from './reexecWithTsx';

const USAGE = `luckystack-devkit — development and build tooling CLI

Usage:
  luckystack-devkit <command> [args...]

Commands:
  generate-artifacts [preset...]           Generate type maps and server request maps in one pass
  generate-type-maps                       Generate API/sync type maps, schemas and docs
  generate-server-requests [preset...]     Generate server/prod/generatedApis.<preset>.ts
  prisma <args...>                         Run Prisma CLI with resolved env and secret-manager pointers
  run-parallel "[<w>:]<cmd>" ...           Run commands in parallel inside one thread budget
  with-threads [options] <cmd> [args...]   Run one command capped to the thread budget
  scaffold-page <path>                     Create src/<path>/page.tsx using your template rules
  scaffold-test <page>/<name>/<version>    Create a per-route test stub (root routes: <name>/<version>)

Options:
  -h, --help                               Show this help`;

interface CommandSpec {
  run: (args: readonly string[]) => Promise<number>;
  /**
   * Commands that load `@luckystack/core` open an ioredis handle that would
   * keep the event loop alive without an explicit `process.exit()`. Pure-Node
   * commands leave this false so stdout finishes flushing to slow pipes.
   */
  forceExit?: boolean;
}

const isHelpRequest = (args: readonly string[]): boolean =>
  args.length === 1 && (args[0] === '--help' || args[0] === '-h');

const hasRouterConfig = (cwd: string): boolean =>
  fs.existsSync(path.join(cwd, 'services.config.ts'))
  && fs.existsSync(path.join(cwd, 'server', 'config', 'presetLoader.ts'));

//? Cap Go/Rust sub-processes (`typescript-7-api`'s tsgo) to the thread budget
//? without needing an extra `with-threads` wrapper process.
const applyThreadBudgetEnv = (): void => {
  const env = threadEnv(getThreadBudget());
  process.env.LUCKYSTACK_MAX_THREADS = env.LUCKYSTACK_MAX_THREADS;
  process.env.GOMAXPROCS = env.GOMAXPROCS;
  process.env.RAYON_NUM_THREADS = env.RAYON_NUM_THREADS;
};

const COMMANDS: Record<string, CommandSpec> = {
  'generate-artifacts': {
    forceExit: true,
    run: async (args) => {
      if (!isHelpRequest(args)) {
        applyThreadBudgetEnv();
        if (hasRouterConfig(process.cwd())) {
          const reexecStatus = reexecWithTsxIfNeeded();
          if (reexecStatus !== null) return reexecStatus;
        }
      }
      const { runGenerateArtifacts } = await import('./generateArtifacts');
      return runGenerateArtifacts(args);
    },
  },
  'generate-type-maps': {
    forceExit: true,
    run: async (args) => {
      if (!isHelpRequest(args)) applyThreadBudgetEnv();
      const { runGenerateTypeMaps } = await import('./generateTypeMaps');
      return runGenerateTypeMaps(args);
    },
  },
  'generate-server-requests': {
    forceExit: true,
    run: async (args) => {
      if (!isHelpRequest(args)) {
        applyThreadBudgetEnv();
        if (hasRouterConfig(process.cwd())) {
          const reexecStatus = reexecWithTsxIfNeeded();
          if (reexecStatus !== null) return reexecStatus;
        }
      }
      const { runGenerateServerRequests } = await import('./generateServerRequests');
      return runGenerateServerRequests(args);
    },
  },
  prisma: {
    forceExit: true,
    run: async (args) => {
      if (args.length > 0 && fs.existsSync(path.join(process.cwd(), 'config.ts'))) {
        const reexecStatus = reexecWithTsxIfNeeded();
        if (reexecStatus !== null) return reexecStatus;
      }
      const { runPrisma } = await import('./prisma');
      return runPrisma(args);
    },
  },
  'run-parallel': {
    run: async (args) => {
      const { runParallel } = await import('./runParallel');
      return runParallel(args);
    },
  },
  'with-threads': {
    run: async (args) => {
      const { runWithThreads } = await import('./withThreads');
      return runWithThreads(args);
    },
  },
  'scaffold-page': {
    forceExit: true,
    run: async (args) => {
      //? Load consumer TypeScript rules (`.luckystack/templates/templateRules.ts`)
      //? under plain Node by re-execing through the project's tsx CLI before
      //? importing `@luckystack/core` or `templateInjector`.
      if (args[0] !== '--help' && args[0] !== '-h' && args.length > 0) {
        const reexecStatus = reexecWithTsxIfNeeded();
        if (reexecStatus !== null) return reexecStatus;
      }
      const { runScaffoldPage } = await import('./scaffoldPage');
      return runScaffoldPage(args);
    },
  },
  'scaffold-test': {
    run: async (args) => {
      const { runScaffoldTest } = await import('./scaffoldTest');
      return runScaffoldTest(args);
    },
  },
};

const main = async (): Promise<void> => {
  const [command, ...rest] = process.argv.slice(2);

  if (command === '--help' || command === '-h') {
    console.log(USAGE);
    process.exitCode = 0;
    return;
  }

  if (!command || !Object.hasOwn(COMMANDS, command)) {
    if (command) {
      console.error(`[luckystack-devkit] Unknown command: ${command}\n`);
    }
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const spec = COMMANDS[command];
  if (!spec) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }

  const exitCode = await spec.run(rest);
  if (spec.forceExit) {
    process.exit(exitCode);
  }
  process.exitCode = exitCode;
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[luckystack-devkit] fatal: ${message}`);
  process.exit(1);
});
