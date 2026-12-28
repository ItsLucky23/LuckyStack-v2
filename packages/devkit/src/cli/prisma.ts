//? `luckystack-devkit prisma <args...>` — replaces `scripts/prismaWithSecrets.ts`
//? (ADR 0017 / ADR 0096). Runs a Prisma CLI command with the project's env fully
//? resolved — `.env` + `.env.local` via `loadEnvFiles()`, and when `config.ts`
//? sets `secretManager.url`, `@luckystack/secret-manager` resolves pointers
//? (`NAME=BASE_V<n>`) into `process.env` before spawning `prisma`.
//?
//? Unlike the old template script whose secret-manager block was toggled via
//? comments, this command decides at runtime and resolves `@luckystack/secret-manager`
//? from the consumer project root, failing clearly when `secretManager.url` is
//? configured without the package installed.

import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnvFiles, tryCatch, tryCatchSync } from '@luckystack/core';
import { resolveProjectPackageEntry } from '../internal/resolveProjectPackage';

const USAGE = `Usage: luckystack-devkit prisma <args...>

Run the Prisma CLI with project env files and optional @luckystack/secret-manager
pointers resolved into the environment first.`;

interface SecretManagerConfigShape {
  url?: string;
  [key: string]: unknown;
}

interface ProjectConfigModule {
  default?: {
    secretManager?: SecretManagerConfigShape;
  };
}

interface SecretManagerModule {
  initSecretManager: (options: Record<string, unknown>) => Promise<unknown>;
}

const findLocalBinUpwards = (startDir: string, binName: string): string | null => {
  let current = path.resolve(startDir);
  let previous = '';
  while (current !== previous) {
    const candidate = path.join(current, 'node_modules', '.bin', binName);
    if (fs.existsSync(candidate)) return candidate;
    previous = current;
    current = path.dirname(current);
  }
  return null;
};

const resolveOnPath = (
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null => {
  const rawPath = env.PATH ?? env.Path ?? '';
  const dirs = rawPath.split(path.delimiter).filter((dir) => dir.length > 0);
  const exts = platform === 'win32'
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext.length > 0)
    : [''];
  for (const dir of dirs) {
    //? Skip relative PATH entries so cwd cannot hijack binary lookup.
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const lower = path.join(dir, command + ext.toLowerCase());
      if (fs.existsSync(lower)) return lower;
      const upper = path.join(dir, command + ext);
      if (upper !== lower && fs.existsSync(upper)) return upper;
    }
  }
  return null;
};

export const resolvePrismaBinary = (
  cwd: string = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null => {
  const localName = platform === 'win32' ? 'prisma.cmd' : 'prisma';
  return findLocalBinUpwards(cwd, localName) ?? resolveOnPath('prisma', env, platform);
};

//? Quote a single argument for `cmd.exe /d /s /c` with `windowsVerbatimArguments`.
//? Inside double quotes cmd treats `&`, `|`, `<`, `>`, `^`, `(`, `)` and spaces
//? literally; `%` still triggers env expansion unless broken out of quotes with
//? `^%`, and embedded `"` + trailing backslashes follow Win32 CommandLineToArgvW.
export const quoteWindowsCmdArg = (arg: string): string => {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Refusing to pass an argument containing a newline or NUL byte to a Windows .cmd shim.');
  }
  const escaped = arg
    .replaceAll(/(\\*)"/g, String.raw`$1$1\"`)
    .replaceAll(/(\\+)$/g, '$1$1');
  const wrapped = `"${escaped}"`;
  return wrapped.includes('%') ? wrapped.replaceAll('%', '"^%"') : wrapped;
};

//? If `resolved` is a standard `node_modules/.bin/prisma.cmd` shim whose sibling
//? `node_modules/prisma/package.json` exposes a JS entrypoint, run that JS file
//? directly through Node so `cmd.exe` is never invoked at all.
const resolvePrismaNodeScriptFromShim = (
  shimPath: string,
  fileExists: (candidate: string) => boolean = fs.existsSync,
  readFile: (candidate: string) => string = (candidate) => fs.readFileSync(candidate, 'utf8'),
): string | null => {
  const binDir = path.dirname(shimPath);
  if (path.basename(binDir) !== '.bin') return null;
  const prismaPkgJson = path.join(path.dirname(binDir), 'prisma', 'package.json');
  if (!fileExists(prismaPkgJson)) return null;
  const [parseError, pkg] = tryCatchSyncJson(prismaPkgJson, readFile);
  if (parseError || !pkg) return null;
  const binField = pkg.bin;
  const relativeEntry = typeof binField === 'string'
    ? binField
    : (typeof binField === 'object' && binField !== null && typeof (binField as Record<string, unknown>).prisma === 'string'
      ? (binField as Record<string, string>).prisma
      : null);
  if (!relativeEntry) return null;
  const entryPath = path.resolve(path.dirname(prismaPkgJson), relativeEntry);
  return fileExists(entryPath) ? entryPath : null;
};

const tryCatchSyncJson = (
  filePath: string,
  readFile: (candidate: string) => string,
): [Error | null, Record<string, unknown> | null] => {
  try {
    return [null, JSON.parse(readFile(filePath)) as Record<string, unknown>];
  } catch (error) {
    return [error instanceof Error ? error : new Error(String(error)), null];
  }
};

export interface PrismaSpawnSpec {
  command: string;
  args: string[];
  options: Pick<SpawnSyncOptions, 'shell' | 'windowsVerbatimArguments'>;
}

export const buildPrismaSpawnSpec = ({
  resolvedBinary,
  prismaArgs,
  platform = process.platform,
  comspec = process.env.ComSpec ?? 'cmd.exe',
  execPath = process.execPath,
  fileExists = fs.existsSync,
  readFile = (candidate: string) => fs.readFileSync(candidate, 'utf8'),
}: {
  resolvedBinary: string;
  prismaArgs: readonly string[];
  platform?: NodeJS.Platform;
  comspec?: string;
  execPath?: string;
  fileExists?: (candidate: string) => boolean;
  readFile?: (candidate: string) => string;
}): PrismaSpawnSpec => {
  const isWinShim = platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBinary);
  if (!isWinShim) {
    return {
      command: resolvedBinary,
      args: [...prismaArgs],
      options: { shell: false },
    };
  }

  const directScript = resolvePrismaNodeScriptFromShim(resolvedBinary, fileExists, readFile);
  if (directScript) {
    return {
      command: execPath,
      args: [directScript, ...prismaArgs],
      options: { shell: false },
    };
  }

  const quotedBinary = quoteWindowsCmdArg(resolvedBinary);
  const quotedArgs = prismaArgs.map((arg) => quoteWindowsCmdArg(arg));
  const commandLine = [quotedBinary, ...quotedArgs].join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${commandLine}"`],
    options: { shell: false, windowsVerbatimArguments: true },
  };
};

const resolveSecretsFromProjectConfig = async (cwd: string): Promise<number | null> => {
  const configPath = path.resolve(cwd, 'config.ts');
  if (!fs.existsSync(configPath)) return null;

  const [configError, configModule] = await tryCatch(
    () => import(pathToFileURL(configPath).href) as Promise<ProjectConfigModule>,
  );
  if (configError || !configModule) {
    console.error(`[luckystack-devkit prisma] Failed to load config.ts: ${configError?.message ?? 'unknown error'}`);
    return 1;
  }

  const secretManagerConfig = configModule.default?.secretManager;
  if (!secretManagerConfig?.url) return null;

  //? Resolve from the consumer project root (not from @luckystack/devkit) so
  //? missing installs fail loudly even in symlinked monorepo/workspace layouts,
  //? and ESM-only `exports` maps resolve cleanly.
  const secretManagerEntry = resolveProjectPackageEntry(cwd, '@luckystack/secret-manager', '.');
  if (!secretManagerEntry) {
    console.error(
      `[luckystack-devkit prisma] secretManager.url is set in config.ts, but \`@luckystack/secret-manager\` is not installed.\n`
      + 'Install it with `npx luckystack add secret-manager` or unset LUCKYSTACK_SECRET_MANAGER_URL.',
    );
    return 1;
  }

  const [smError] = await tryCatch(async () => {
    const sm = (await import(pathToFileURL(secretManagerEntry).href)) as SecretManagerModule;
    await sm.initSecretManager({ ...secretManagerConfig, source: 'remote' });
  });
  if (smError) {
    console.error(`[luckystack-devkit prisma] Failed to resolve secrets: ${smError.message}`);
    return 1;
  }
  return null;
};

export const runPrisma = async (
  args: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> => {
  if (args.length === 0) {
    console.error(USAGE);
    return 2;
  }

  loadEnvFiles();

  const secretErrorExit = await resolveSecretsFromProjectConfig(cwd);
  if (secretErrorExit !== null) return secretErrorExit;

  const resolvedBinary = resolvePrismaBinary(cwd);
  if (!resolvedBinary) {
    console.error('[luckystack-devkit prisma] Could not find the `prisma` binary in node_modules/.bin or PATH.');
    return 1;
  }

  const [specError, spec] = tryCatchSync(() => buildPrismaSpawnSpec({ resolvedBinary, prismaArgs: args }));
  if (specError || !spec) {
    console.error(`[luckystack-devkit prisma] ${specError?.message ?? 'Invalid arguments'}`);
    return 1;
  }

  const result = spawnSync(spec.command, spec.args, {
    cwd,
    stdio: 'inherit',
    env: process.env,
    ...spec.options,
  });
  if (result.error) {
    console.error(`[luckystack-devkit prisma] ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
};
