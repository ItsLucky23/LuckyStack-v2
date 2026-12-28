#!/usr/bin/env node
//? `luckystack-devkit <command>` — single extensible CLI entrypoint for
//? devkit commands.
//?
//? CRITICAL: never import `@luckystack/core` (or modules that import it) at
//? top level. Importing core triggers env loading and opens a Redis handle;
//? subcommands are imported lazily so commands that do not need core stay
//? side-effect-free and plain-Node re-exec happens before core ever loads.

import { reexecWithTsxIfNeeded } from './reexecWithTsx';

const USAGE = `luckystack-devkit — development tooling CLI

Usage:
  luckystack-devkit <command> [args...]

Commands:
  scaffold-page <path>                     Create src/<path>/page.tsx using your template rules
  scaffold-test <page>/<name>/<version>    Create a per-route test stub (root routes: <name>/<version>)

Options:
  -h, --help                               Show this help`;

type CommandHandler = (args: readonly string[]) => Promise<number>;

const COMMANDS: Record<string, CommandHandler> = {
  'scaffold-page': async (args) => {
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
  'scaffold-test': async (args) => {
    const { runScaffoldTest } = await import('./scaffoldTest');
    return runScaffoldTest(args);
  },
};

const main = async (): Promise<void> => {
  const [command, ...rest] = process.argv.slice(2);

  if (command === '--help' || command === '-h') {
    console.log(USAGE);
    process.exit(0);
  }

  if (!command || !Object.hasOwn(COMMANDS, command)) {
    if (command) {
      console.error(`[luckystack-devkit] Unknown command: ${command}\n`);
    }
    console.error(USAGE);
    process.exit(2);
  }

  const handler = COMMANDS[command];
  if (!handler) {
    console.error(USAGE);
    process.exit(2);
  }

  const exitCode = await handler(rest);
  //? Explicit exit: commands that load `@luckystack/core` open an ioredis
  //? handle that would otherwise keep the event loop alive.
  process.exit(exitCode);
};

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.stack ?? error.message : String(error);
  console.error(`[luckystack-devkit] fatal: ${message}`);
  process.exit(1);
});
