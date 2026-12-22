import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import {
  ROOT_DIR,
  getGeneratedApiSchemasPath,
  getGeneratedSocketTypesPath,
  getServerFunctionDirs,
  getSharedDir,
  getSrcDir,
  isTestDirectory,
  isTestFile,
} from '@luckystack/core';

import { getOrInit } from './internal/mapUtils';
import { isRouteSurfaceFile } from './routeNamingValidation';
import { apiMarkerSegment, syncMarkerSegment } from './routingRules';
import { getServerProgramFiles } from './typeMap/tsApi';

const SUPPORTED_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'];
const DECLARATION_FILE = /\.d\.[cm]?ts$/;

const normalizePath = (value: string): string => path.resolve(value).replaceAll('\\', '/');

const isSupportedScriptFile = (value: string): boolean => {
  return SUPPORTED_EXTENSIONS.some((extension) => value.endsWith(extension));
};

const existsFile = (value: string): boolean => {
  try {
    return fs.existsSync(value) && fs.statSync(value).isFile();
  } catch {
    return false;
  }
};

const existsDirectory = (value: string): boolean => {
  try {
    return fs.existsSync(value) && fs.statSync(value).isDirectory();
  } catch {
    return false;
  }
};

const collectScriptFiles = (dir: string, output: Set<string>, visited = new Set<string>()): void => {
  if (!existsDirectory(dir)) {
    return;
  }

  // Resolve the real path to detect symlink cycles before descending.
  let realDir: string;
  try {
    realDir = fs.realpathSync(dir);
  } catch {
    return;
  }
  if (visited.has(realDir)) return;
  visited.add(realDir);

  //? A branch switch can remove the directory after the check above.
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    // Skip node_modules to avoid crawling installed packages.
    if (entry.name === 'node_modules') continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory() || entry.isSymbolicLink()) {
      if (existsDirectory(fullPath)) {
        collectScriptFiles(fullPath, output, visited);
      }
      continue;
    }

    const normalizedPath = normalizePath(fullPath);
    if (isSupportedScriptFile(normalizedPath)) {
      output.add(normalizedPath);
    }
  }
};

interface ScannedSource extends ScannedImports {
  mtimeMs: number;
  //? The file changes types without being imported: a declaration file, a
  //? `declare global` / `declare module` block, or a script without any import
  //? or export, whose top-level types are global.
  isAmbient: boolean;
}

//? Finds the module name after `from`, `import`, `import(` and `require(`,
//? also with comments in between. Two rules behind its shape:
//?   - It may match inside a string, but must not skip a real import: an extra
//?     edge costs one needless reload, a missing edge leaves a route on old
//?     types without any sign of it.
//?   - Nothing in it spans from the keyword to a far-away quote. A pattern
//?     that did (`import … from`) rescanned the rest of the file for every
//?     `export`, which took seconds on a large file.
const GAP = String.raw`(?:\s|//[^\n]*\n|/\*[^*]*\*+(?:[^/*][^*]*\*+)*/)*`;
const IMPORT_SPECIFIER = new RegExp(String.raw`\b(?:from|import|(import|require)${GAP}\()${GAP}(?:'([^'\n]+)'|"([^"\n]+)"|\x60([^\x60\n]+)\x60)`, 'g');

//? Prose such as `// the id comes from "session"` reads like an import of an
//? unknown module. `* as x from` and `* from` can open a line of a real import.
const COMMENT_BEFORE = /(?:^|\s)\/\/|^\s*(?:\/\*(?!.*\*\/)|\*(?!\/|\s*(?:as\b|$)))/;

//? How far back the text before a match is read. Bounded, because a minified
//? file is one long line that every match would otherwise read again.
const COMMENT_LOOKBACK = 300;

export interface ScannedImports {
  specifiers: string[];
  /**
   * Matches that look like prose in a comment. That is a guess (`' // '` in a
   * string looks the same), so they still count when they name a real file.
   * Only the ones that lead nowhere are ignored: as an unresolved import they
   * would switch "skip the type map" off for everything importing the file.
   */
  possibleProse: string[];
}

export const extractImportSpecifiers = (source: string): ScannedImports => {
  const specifiers = new Set<string>();
  const possibleProse = new Set<string>();
  for (const match of source.matchAll(IMPORT_SPECIFIER)) {
    const [, call, single, double, template] = match;
    //? Only a call takes a template, and a computed one (`./${name}`) names no
    //? file; TypeScript types it as `any`, so no route type can depend on it.
    const specifier = single ?? double ?? (call && !template?.includes('${') ? template : undefined);
    if (!specifier) continue;
    const before = source.slice(Math.max(0, match.index - COMMENT_LOOKBACK), match.index);
    const linePrefix = before.slice(before.lastIndexOf('\n') + 1);
    (COMMENT_BEFORE.test(linePrefix) ? possibleProse : specifiers).add(specifier);
  }
  return { specifiers: [...specifiers], possibleProse: [...possibleProse] };
};

const isAmbientSource = (filePath: string, source: string): boolean =>
  DECLARATION_FILE.test(filePath)
  || /\bdeclare\s+(?:global|module)\b/.test(source)
  || (source.trim() !== '' && !/\b(?:import|export)\b/.test(source));

//? Reverse-dependency lookups happen on every save round. Re-reading every
//? file per round adds tens of ms of synchronous IO, so cache per file by
//? mtime: unchanged files reuse the prior scan.
const scanCache = new Map<string, ScannedSource>();

const scanSource = (filePath: string): ScannedSource => {
  try {
    const { mtimeMs } = fs.statSync(filePath);
    const cached = scanCache.get(filePath);
    if (cached?.mtimeMs === mtimeMs) return cached;

    const source = fs.readFileSync(filePath, 'utf8');
    const scanned: ScannedSource = {
      mtimeMs,
      ...extractImportSpecifiers(source),
      isAmbient: isAmbientSource(filePath, source),
    };
    scanCache.set(filePath, scanned);
    return scanned;
  } catch {
    scanCache.delete(filePath);
    return { mtimeMs: 0, specifiers: [], possibleProse: [], isAmbient: false };
  }
};

export const invalidateGraphForFile = (absolutePath: string): void => {
  scanCache.delete(normalizePath(absolutePath));
};

//? Every file an extensionless import can mean, TypeScript sources first. ESM
//? style `./x.js` names the `./x.ts` next to it.
const resolutionCandidates = (basePath: string): string[] => {
  const suffixes = [...SUPPORTED_EXTENSIONS, '.d.ts'];
  return [
    basePath.replace(/\.([cm]?)js$/, '.$1ts'),
    basePath.replace(/\.jsx?$/, '.tsx'),
    basePath,
    ...suffixes.map((suffix) => `${basePath}${suffix}`),
    ...suffixes.map((suffix) => `${basePath}/index${suffix}`),
  ];
};

//? Stands in for "some project file we could not find". Everything that
//? depends on it is treated as affected by every change.
const UNRESOLVED_IMPORT = '<unresolved import>';
const MODULE_NAME = /^[\w@~#$][\w@~#$./-]*$/;

//? One resolver per graph build: many files import the same modules, so both
//? lookups are answered once.
const createImportResolver = (knownFiles: ReadonlySet<string>) => {
  const filesByBase = new Map<string, string | undefined>();
  const packagesByName = new Map<string, boolean>();
  //? The scaffold's aliases for the configured dirs. Every other alias it ships
  //? (`config`, `server/*`, `luckystack/*`, a renamed srcDir) is a root path.
  const aliasedDirs = new Map([['src', getSrcDir()], ['@', getSrcDir()], ['shared', getSharedDir()]]);
  const packageDirs = createRequire(path.join(ROOT_DIR, 'package.json')).resolve.paths('x') ?? [];

  const resolveBase = (base: string): string | undefined => {
    const basePath = normalizePath(base);
    if (!filesByBase.has(basePath)) {
      const candidates = resolutionCandidates(basePath);
      filesByBase.set(basePath, candidates.find((file) => knownFiles.has(file)) ?? candidates.find((file) => existsFile(file)));
    }
    return filesByBase.get(basePath);
  };

  const isInstalledPackage = (specifier: string): boolean => {
    const name = specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    return getOrInit(packagesByName, name, () => {
      const typesName = `@types/${name.replace(/^@/, '').replace('/', '__')}`;
      return packageDirs.some((dir) => existsDirectory(path.join(dir, name)) || existsDirectory(path.join(dir, typesName)));
    });
  };

  //? Null for a package: installed code does not import the project back.
  return (importerPath: string, specifier: string): string | null => {
    if (isBuiltin(specifier)) return null;
    if (/^\.\.?(?:\/|$)/.test(specifier)) {
      return resolveBase(path.resolve(path.dirname(importerPath), specifier)) ?? UNRESOLVED_IMPORT;
    }

    const [alias = '', ...rest] = specifier.split('/');
    const aliasedDir = aliasedDirs.get(alias);
    const projectFile = (aliasedDir && resolveBase(path.join(aliasedDir, ...rest)))
      ?? resolveBase(path.join(ROOT_DIR, specifier));
    if (projectFile) return projectFile;

    //? Neither a file nor a package: probably an alias from the project's own
    //? tsconfig. Not knowing its target only costs an extra type generation.
    //? Other text (`')'`, a URL) is a string that happened to match, not a name.
    return isInstalledPackage(specifier) || !MODULE_NAME.test(specifier) ? null : UNRESOLVED_IMPORT;
  };
};

//? Honours the configured srcDir and route markers like the rest of devkit,
//? checked on the srcDir-relative path. A helper or test under a marker is
//? not a route; the walk continues through it to the routes that import it.
const isRouteFile = (filePath: string): boolean => {
  const relative = path.relative(getSrcDir(), filePath).replaceAll('\\', '/');
  if (relative.startsWith('..') || path.isAbsolute(relative)) return false;
  const markerPath = `/${relative}`;
  return (markerPath.includes(apiMarkerSegment()) || markerPath.includes(syncMarkerSegment()))
    && isRouteSurfaceFile(markerPath);
};

const isInside = (filePath: string, dir: string): boolean => filePath.startsWith(`${normalizePath(dir)}/`);

/** A test file, or any file in a `__tests__` / `__mocks__` folder of the project. */
export const isTestPath = (filePath: string): boolean =>
  isTestFile(filePath) || path.relative(ROOT_DIR, filePath).split(/[/\\]/).some((segment) => isTestDirectory(segment));

const isServerFunctionFile = (filePath: string): boolean =>
  getServerFunctionDirs().some((dir) => isInside(filePath, dir)) && !isTestPath(filePath);

//? What the generator starts from.
const feedsTypeMap = (filePath: string): boolean => isRouteFile(filePath) || isServerFunctionFile(filePath);

const collectProjectFiles = (): Set<string> => {
  const files = new Set<string>();
  for (const dir of [getSrcDir(), getSharedDir(), ...getServerFunctionDirs()]) {
    collectScriptFiles(dir, files);
  }
  return files;
};

/**
 * Whether one of `readFiles` changed or disappeared since `timeMs`, or a script
 * in the watched dirs was written, which may be a new file.
 */
export const hasSourceChangedSince = (timeMs: number, readFiles: Iterable<string>): boolean =>
  [...readFiles, ...collectProjectFiles()].some(
    (file) => (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Infinity) >= timeMs,
  );

//? Maps each file to the files that import it. Starts from the watched dirs and
//? follows imports out of them, so a route that reaches a file only through
//? `server/` or `config.ts` is linked to it as well.
const buildReverseDependencies = (files: Set<string>): Map<string, Set<string>> => {
  const reverseDependencies = new Map<string, Set<string>>();
  const resolveImport = createImportResolver(files);
  //? Devkit's own outputs import from nearly every module and are imported by
  //? nearly every route. Following them would link everything to everything.
  const ownOutputs = new Set([getGeneratedSocketTypesPath(), getGeneratedApiSchemasPath()].map((file) => normalizePath(file)));

  //? A Set visits entries added during iteration, so files found outside the
  //? watched dirs get their own imports read too.
  for (const filePath of files) {
    //? Nothing generated is built from a test, and its fixtures hold imports
    //? that lead nowhere.
    if (ownOutputs.has(filePath) || isTestPath(filePath)) continue;
    const { specifiers, possibleProse } = scanSource(filePath);
    const importedFiles = [
      ...specifiers.map((specifier) => resolveImport(filePath, specifier)),
      ...possibleProse.map((specifier) => resolveImport(filePath, specifier)).filter((file) => file !== UNRESOLVED_IMPORT),
    ];
    for (const importedFile of importedFiles) {
      if (!importedFile) continue;
      getOrInit(reverseDependencies, importedFile, () => new Set<string>()).add(filePath);
      if (isSupportedScriptFile(importedFile)) files.add(importedFile);
    }
  }

  return reverseDependencies;
};

const collectDependents = (startPaths: string[], reverseDependencies: Map<string, Set<string>>): Set<string> => {
  const reached = new Set(startPaths);
  for (const filePath of reached) {
    for (const importer of reverseDependencies.get(filePath) ?? []) reached.add(importer);
  }
  return reached;
};

export interface AffectedTargets {
  /** Route files that import a changed file, directly or through other files. */
  routes: Set<string>;
  /**
   * Whether the generated types can differ after this change. False only when
   * the last server Program did not read the file and no route or server
   * function imports it; every case that cannot be decided counts as true.
   */
  typeMapAffected: boolean;
}

/** Looks up everything one save burst affects, with a single graph build. */
export const findAffectedTargets = (changedFilePaths: Iterable<string>): AffectedTargets => {
  const changedFiles = [...changedFilePaths].map((file) => normalizePath(file));
  const files = collectProjectFiles();
  const reverseDependencies = buildReverseDependencies(files);
  const dependents = collectDependents(changedFiles, reverseDependencies);

  //? The Program's own file list covers every way a type can reach a route,
  //? such as a global declaration under `server/` or an alias this graph does
  //? not know. The graph adds what that list cannot have yet: files that are
  //? new, or that something started to import after the Program was built.
  const programFiles = getServerProgramFiles();
  const typeMapAffected =
    !programFiles
    || changedFiles.some((file) =>
      programFiles.has(file)
      //? Deleted, or outside the dirs we read: its old content is unknown.
      || !files.has(file)
      //? Project config types reach every route through module augmentation.
      || file.endsWith('/config.ts')
      || scanSource(file).isAmbient)
    || [...dependents, ...collectDependents([UNRESOLVED_IMPORT], reverseDependencies)].some((file) => feedsTypeMap(file) || programFiles.has(file));

  return { routes: new Set([...dependents].filter((file) => isRouteFile(file))), typeMapAffected };
};
