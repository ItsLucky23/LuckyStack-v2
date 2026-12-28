//? Reusable tsx re-exec helper for `luckystack-devkit` subcommands that load
//? consumer TypeScript files (e.g. `.luckystack/templates/templateRules.ts`).
//?
//? CRITICAL: this module must NEVER import `@luckystack/core`, so a plain-Node
//? parent process re-execs immediately without triggering core's env/Redis
//? side effects. Under Bun, TypeScript runs natively in-process; under plain
//? Node >=22.13 we re-invoke the same entrypoint through the project's `tsx`
//? CLI (matching `supervisor.ts`: `node_modules/tsx/dist/cli.mjs` and
//? `--tsconfig tsconfig.server.json` when present).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TSX_ACTIVE_ENV = 'LUCKYSTACK_DEVKIT_TSX_ACTIVE';

const TSX_ARG_PATTERN = /(?:^|[\\/])tsx(?:[\\/]|$)/;

export const isRunningUnderBun = (): boolean => 'Bun' in globalThis;

export const isRunningUnderTsx = (
  execArgv: readonly string[] = process.execArgv,
  env: NodeJS.ProcessEnv = process.env,
): boolean =>
  env[TSX_ACTIVE_ENV] === '1'
  || execArgv.some((arg) => TSX_ARG_PATTERN.test(arg));

const findTsxUpwards = (startDir: string): string | null => {
  let current = path.resolve(startDir);
  let previous = '';
  while (current !== previous) {
    const candidate = path.join(current, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    if (fs.existsSync(candidate)) return candidate;
    previous = current;
    current = path.dirname(current);
  }
  return null;
};

/**
 * Locate the project's `tsx` CLI (`node_modules/tsx/dist/cli.mjs`), checking
 * `cwd` first (same as `supervisor.ts`), then walking up parent directories
 * (hoisted workspaces) and finally relative to this package.
 */
export const resolveTsxCliPath = (cwd: string = process.cwd()): string | null => {
  const local = path.resolve(cwd, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (fs.existsSync(local)) return local;
  const fromCwd = findTsxUpwards(cwd);
  if (fromCwd) return fromCwd;
  return findTsxUpwards(path.dirname(fileURLToPath(import.meta.url)));
};

export interface TsxReexecSpec {
  command: string;
  args: string[];
}

export const buildTsxReexecSpec = ({
  tsxCliPath,
  cwd,
  entryScript,
  argv,
  execPath = process.execPath,
  fileExists = fs.existsSync,
}: {
  tsxCliPath: string;
  cwd: string;
  entryScript: string;
  argv: readonly string[];
  execPath?: string;
  fileExists?: (candidate: string) => boolean;
}): TsxReexecSpec => {
  const tsconfigArgs = fileExists(path.resolve(cwd, 'tsconfig.server.json'))
    ? ['--tsconfig', 'tsconfig.server.json']
    : [];
  return {
    command: execPath,
    args: [tsxCliPath, ...tsconfigArgs, path.resolve(entryScript), ...argv],
  };
};

/**
 * Re-execute the current CLI entry through `tsx` when running under plain Node
 * so consumer TypeScript files can be dynamically imported. Returns `null`
 * when already running under Bun or `tsx` (or when `tsx` is unavailable),
 * allowing execution to continue in-process. When it re-execs, returns the
 * child's exit code so the CLI entrypoint can exit with it.
 */
export const reexecWithTsxIfNeeded = (options: {
  cwd?: string;
  entryScript?: string;
  argv?: readonly string[];
} = {}): number | null => {
  if (isRunningUnderBun() || isRunningUnderTsx()) {
    return null;
  }

  const cwd = path.resolve(options.cwd ?? process.cwd());
  const tsxCliPath = resolveTsxCliPath(cwd);
  if (!tsxCliPath) {
    return null;
  }

  const entryScript = options.entryScript ?? process.argv[1];
  if (!entryScript) {
    return null;
  }

  const argv = options.argv ?? process.argv.slice(2);
  const spec = buildTsxReexecSpec({ tsxCliPath, cwd, entryScript, argv });
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    stdio: 'inherit',
    env: {
      ...process.env,
      [TSX_ACTIVE_ENV]: '1',
    },
  });

  if (result.error) {
    console.error(`[luckystack-devkit] Failed to launch tsx: ${result.error.message}`);
    return 1;
  }

  return result.status ?? 1;
};
